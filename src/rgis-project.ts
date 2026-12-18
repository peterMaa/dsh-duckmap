/**
 * RustGIS (.rgis / .rgisx / .rgispkg) 工程文件双向编解码器。
 * Bidirectional codec for RustGIS (.rgis / .rgisx / .rgispkg) project files.
 *
 * 严格对齐 RustGIS Format 2 规范（schema/project.schema.json、crates/engine/src/project.rs、
 * crates/map/src/lib.rs、crates/map/src/symbology.rs）：
 * Strictly aligned with RustGIS Format 2 specification:
 * - .rgis / .rgisx：单 UTF-8 JSON 文档； / Single UTF-8 JSON document;
 * - .rgispkg：ZIP 归档容器（内含 .rgis 工程 JSON 及外部大图层/附属文件）； / ZIP archive container (with .rgis project JSON and external large layers/sidecar files);
 * - 图层叠放顺序：RustGIS index 0 在最顶层 ↔ DSH-DuckMap 数组末尾在最顶层（导入导出双向反转）； / Layer z-order: RustGIS index 0 is topmost ↔ DSH-DuckMap array end is topmost (reversed on import/export);
 * - 分级专题断点：RustGIS Graduated.breaks 存 k 个每级上界 ↔ DSH-DuckMap ThematicSpec.breaks 存 k-1 个内部分界点； / Graduated breaks: RustGIS stores k upper bounds ↔ DSH-DuckMap stores k-1 internal break points;
 * - 混合几何：导出时按 Point / Polyline / Polygon 自动拆分（无几何属性行写入 Project.tables）； / Mixed geometry: split by Point / Polyline / Polygon on export (geometryless rows go to Project.tables);
 * - 凭据安全：导出自动剥离瓦片 URL 中的私有密钥参数与 Basic Auth；本地导入拒绝 ../ 路径穿越。 / Credential safety: strip secret query params & Basic Auth from tile URLs on export; reject ../ path traversal on local import.
 */
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath } from 'node:path'
import { tmpdir } from 'node:os'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { bbox as turfBbox } from '@turf/bbox'
import { toWgs84 } from '@turf/projection'
import type { BBox, Feature, FeatureCollection, Geometry, Position } from 'geojson'
import { AMAP_VEC_TILES, BASE_MAPS, isGcj02Basemap, needsTiandituKey, type BaseMapCrs } from './basemaps.js'
import { appendLayer, makeResultLayer, makeTileLayer, normalizeFC, RESULT_COLORS, type GisLayer, type LayerReloadSource } from './geo-processing.js'
import { attachTileLayerRef, registerTileArchive, vectorSublayersFromMetadata, type RegisteredTileArchive } from './tiles/archive-manager.js'
import type { TileFormat, TileKind, TileLayerSpec, TileProvider, VectorTileGeometryKind, VectorTileSublayer } from './tiles/types.js'
import type { FormatId } from './formats/types.js'
import { colorForSublayerId } from './tile-style.js'
import { inspectSource, isRegistryFormat, loadSelectedLayers } from './formats/registry.js'
import {
  defaultVisualStyle, isRgisZipBytes, labelSizeFromPx, labelSizePx, sanitizeChartSymbol, sanitizeVisualStyle,
  type ChartSymbolSpec, type LayerVisualStyle,
} from './map-style-presets.js'
import { NO_DATA_COLOR, numericValue, type ClassifyMethod, type ThematicSpec } from './thematic.js'
import { normalizeLayerWhere } from './where-expr.js'
import { upsertService, type OverlayService } from './webgis-services.js'
import { readServices, writeServices } from './webgis-services-io.js'
import type { NavigateIntent, SessionBasemapSpec, WebgisState } from './session-state.js'
import {
  buildGeomExpr, DUCK_RID, geometryRowsToGeoJSON, getDuckDb, quoteIdent, rowsToGeoJSON,
  type DuckDbEngine,
} from './duckdb.js'
import { loadCsvTextAsync, loadDataset, parseShapefileBuffer } from './dataset-load.js'
import { stripBom } from './text-utils.js'

/** 当前写入的 RustGIS 工程格式版本。 / RustGIS project format version written on export. */
export const RGIS_FORMAT = 2
/** 当前支持读取的最高格式版本。 / Maximum RustGIS project format version supported for reading. */
export const RGIS_READ_FORMAT = 2
/** RustGIS 单层内嵌要素数阈值：超过 10 万行的未物化 DuckDB 图层在自动模式下升级为 .rgispkg。 / Per-layer embedded feature threshold: unmaterialized DuckDB layers over 100k rows upgrade to .rgispkg in auto mode. */
export const RGIS_EMBED_LIMIT = 100_000
/** 单工程文件读取安全上限（256 MiB，对齐 Web 护栏）。 / Maximum project file size limit for safe reading (256 MiB, aligned with web guardrails). */
export const RGIS_MAX_BYTES = 256 * 1024 * 1024
/** 识别 .rgis / .rgisx / .rgispkg 后缀。 / Regex matching .rgis / .rgisx / .rgispkg file extensions. */
export const RGIS_EXT_RE = /\.(rgis|rgisx|rgispkg)$/i

export function isRgisFileName(nameOrPath: string): boolean {
  const clean = nameOrPath.split(/[?#]/)[0]?.trim() ?? ''
  return RGIS_EXT_RE.test(clean)
}

/** 探测 ZIP 字节流是否包含 `.rgis` / `.rgisx` 工程文件（用于区分工程压缩包 `.zip` 与 Shapefile `.zip`）。 / Detect whether a ZIP byte buffer contains a `.rgis` / `.rgisx` project file (distinguishes project `.zip` from Shapefile `.zip`). */
export function isRgisZipBuffer(buf: Uint8Array | Buffer): boolean {
  const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  if (isRgisZipBytes(u8)) return true
  if (!isZipBuffer(u8)) return false
  try {
    const entries = unzipSync(u8)
    return Object.keys(entries).some((k) => !k.startsWith('__MACOSX/') && /\.(rgis|rgisx)$/i.test(k))
  } catch {
    return false
  }
}

/** 当前支持的 RustGIS Format 2 能力名集合（已知能力可正常解析或安全降级提示；未知能力拒绝打开）。 / Supported RustGIS Format 2 capability names (known capabilities parse or degrade gracefully; unknown capabilities are rejected). */
export const SUPPORTED_RGIS_CAPABILITIES = new Set<string>([
  'project-crs',
  'crs-wkt',
  'native-coordinates',
  'tile-resampling',
  'classified-point-size',
  'normalized-legend-urls',
  'table-export-order',
  'tabulate-intersection-unit',
  'tabulate-intersection-empty-zones',
  'slope-percent',
  'dggs-system',
  'zarr-window',
  'blank-paper',
  'picture-markers',
  'svg-markers',
  'field-origin',
  'field-generation',
  'field-package',
  'field-conflicts',
  'offline-map-area-id',
  'label-guide',
  'label-weight',
  'label-clearance',
  'label-duplicates',
  'graticule-mgrs',
  'graticule-on-top',
  'graticule-color',
  'shaded-relief-effects',
  'shaded-relief-light',
  'shaded-relief-shadow-softness',
  'terrain-block',
  'terrain-block-shape',
  'terrain-block-polygon',
  'terrain-water',
  'terrain-water-shore',
  'terrain-block-water',
  'terrain-block-water-bed',
  'terrain-block-walls-layer',
  'terrain-block-walls-top',
  'layout-element-background',
  'layout-element-ink',
  'layout-element-wrap',
  'layout-text-block',
  'layout-text-size',
  'layout-text-statistics',
  'layout-chart-data',
  'layout-chart-look',
  'layout-chart-classes',
  'layout-chart-stack',
  'layout-chart-facing',
  'layout-chart-outline',
  'layout-frame-border',
  'layout-section',
  'layout-profile',
  'layout-legend-fit',
  'layout-legend-class-labels',
  'layout-legend-counts',
  'layout-legend-order',
  'layout-scale-bar-details',
  'layout-page-color',
  'layout-publication-parts',
  'layout-publication-legend',
])

// ---- RustGIS 协议类型（精简强类型） / RustGIS protocol types (compact strongly-typed definitions) ----

export interface RgisCoord {
  x: number
  y: number
}

export type RgisCrs =
  | 'LonLat'
  | 'WebMercator'
  | { Epsg: number }
  | { Proj: { label: string; proj4: string; wkt?: string | null } }

export type RgisGeometryType = 'Point' | 'Polyline' | 'Polygon' | 'None'
export type RgisFieldType = 'Integer' | 'Double' | 'Text' | 'Boolean' | 'Date' | 'DateTime'

export interface RgisField {
  name: string
  ty: RgisFieldType
  alias?: string | null
}

export type RgisValue =
  | 'Null'
  | { Int: number }
  | { Float: number }
  | { Text: string }
  | { Bool: boolean }
  | { Date: unknown }
  | { DateTime: unknown }

export type RgisGeometry =
  | { Point: RgisCoord }
  | { MultiPoint: RgisCoord[] }
  | { Line: RgisCoord[][] }
  | { Polygon: RgisCoord[][][] }

export interface RgisFeature {
  id: number
  geometry?: RgisGeometry | null
  attrs: RgisValue[]
}

export interface RgisDataset {
  name: string
  geometry_type: RgisGeometryType
  fields: RgisField[]
  features: RgisFeature[]
  crs?: RgisCrs | null
  held_in?: RgisCrs | null
  source?: string | null
}

export interface RgisSymbol {
  fill: [number, number, number, number]
  stroke: [number, number, number, number]
  stroke_width: number
  size: number
  marker: string | Record<string, unknown>
}

export type RgisRenderer =
  | { Single: RgisSymbol }
  | {
      Unique: {
        field: string
        classes: Array<[string, RgisSymbol]>
        other: RgisSymbol
        ramp: string
        class_labels?: Record<string, string>
        other_label?: string | null
      }
    }
  | {
      Graduated: {
        field: string
        breaks: number[]
        symbols: RgisSymbol[]
        ramp: string
        method: string
        min: number
        classes?: number
        class_labels?: Record<string, string>
      }
    }
  | {
      Proportional: {
        field: string
        base: RgisSymbol
        min_size: number
        max_size: number
        min: number
        max: number
      }
    }

export interface RgisCamera {
  center: RgisCoord
  res: number
  bearing: number
  pitch: number
}

export interface RgisTileLayer {
  id?: string
  name: string
  kind?: string
  url: string
  visible?: boolean
  tile_size?: number
}

/** 持久化到 .rgis 的本地离线瓦片图层元数据（不含 token / archiveId / urlTemplate 等会话能力凭据）。 / Persisted local offline tile layer metadata in .rgis (no token/archiveId/urlTemplate session credentials). */
export interface RgisTilePersisted {
  provider: TileProvider
  tileKind: TileKind
  format: TileFormat
  tileSize?: number
  bounds?: [number, number, number, number]
  minzoom?: number
  maxzoom?: number
  title?: string
  attribution?: string
  description?: string
  opacity?: number
  sublayers?: VectorTileSublayer[]
  sourcePath?: string
  sourceGroup?: { id: string; fileName: string; format: string }
}

export interface RgisLayer {
  id: number
  name: string
  visible: boolean
  dataset: RgisDataset
  renderer: RgisRenderer
  labels?: Record<string, unknown>
  transparency?: number
  min_scale?: number | null
  max_scale?: number | null
  definition_query?: string | null
  selection?: number[]
  expanded?: boolean
  selectable?: boolean
  graphics?: boolean
  blend?: string
  mask?: string | null
  display_filters?: unknown[]
  aggregation?: unknown | null
  extrusion?: unknown | null
  priority?: number
  geometry_rev?: number
  source?: { path?: string; [k: string]: unknown } | string | null
  /** DuckMap 扩展视觉样式（RustGIS 桌面端自动忽略，DuckMap 双向无损还原 8 套预设与循环色板）。 / DuckMap extended visual style (ignored by RustGIS Desktop; losslessly round-trips 8 presets and palettes in DuckMap). */
  dsh_style?: LayerVisualStyle
  /** DuckMap 扩展叠加图表符号（饼形/条形）。 / DuckMap extended overlay chart symbol (pie/bar). */
  dsh_chart?: ChartSymbolSpec
  /** DuckMap 扩展：是否在出图图例中显示（RustGIS 桌面端自动忽略）。 / DuckMap extension: whether to show in exported map legend (ignored by RustGIS Desktop). */
  dsh_show_legend?: boolean
  /** DuckMap 扩展：可见范围 min/max zoom（RustGIS 桌面端自动忽略）。 / DuckMap extension: visible min/max zoom range (ignored by RustGIS Desktop). */
  dsh_zoom_range?: { min?: number; max?: number }
  /** DuckMap 扩展：定义查询 SQL WHERE 表达式（RustGIS 桌面端自动忽略）。 / DuckMap extension: definition query SQL WHERE expression (ignored by RustGIS Desktop). */
  dsh_where?: string
  /** DuckMap 扩展：数据库源图层的重载来源（数据源编号 + 表名，不含连接地址和账号密码；RustGIS 桌面端自动忽略）。 / DuckMap extension: reload source for DB-backed layers (source ID + table name without credentials; ignored by RustGIS Desktop). */
  dsh_reload?: unknown
  /** DuckMap 扩展：矢量层整体不透明度 0.05~1（RustGIS 桌面端自动忽略）。 / DuckMap extension: overall vector layer opacity 0.05~1 (ignored by RustGIS Desktop). */
  dsh_opacity?: number
  /** DuckMap 扩展：聚合显示开关（RustGIS 桌面端自动忽略）。 / DuckMap extension: clustering toggle (ignored by RustGIS Desktop). */
  dsh_cluster?: boolean
  /** DuckMap 扩展：聚合显示重合值（米；RustGIS 桌面端自动忽略）。 / DuckMap extension: cluster coincidence tolerance in meters (ignored by RustGIS Desktop). */
  dsh_cluster_tolerance?: number
  /** DuckMap 扩展：本地离线瓦片图层元数据与来源路径（不含令牌；RustGIS 桌面端自动忽略）。 / DuckMap extension: local offline tile layer metadata + source path (no token; ignored by RustGIS Desktop). */
  dsh_tile?: RgisTilePersisted
}

export interface RgisMap {
  name: string
  layers: RgisLayer[]
  basemap?: string
  tiles?: RgisTileLayer[]
  camera?: RgisCamera
  bookmarks?: unknown[]
  graticule?: boolean
  projection?: string
  popup_mode?: string
  label_display?: Record<string, unknown>
  editing?: Record<string, unknown>
  swipe?: unknown | null
  view?: Record<string, unknown>
  animation?: unknown[]
  next_layer_id?: number
}

export interface RgisTable extends RgisDataset {
  id: number
}

/** 写入 metadata.dsh.basemap 的底图元信息（URL 均已脱敏，天地图保留 `{tk}` 占位；RustGIS 桌面端自动忽略）。 / Basemap metadata written to metadata.dsh.basemap (URLs sanitized, Tianditu retains `{tk}` placeholder; ignored by RustGIS Desktop). */
export interface RgisBasemapMeta {
  id: string
  name?: string
  kind?: 'raster' | 'style'
  url?: string
  labelUrl?: string
  crs?: BaseMapCrs
  tileSize?: number
}

export interface RgisLayerGroupMeta {
  id: string
  name: string
  collapsed?: boolean
  layerNames: string[]
}

/** DSH 扩展元数据：工程来自哪个会话、何时保存、使用哪套底图与图层分组（RustGIS 忽略未知字段）。 / DSH extended metadata: origin session, save timestamp, basemap, and layer groups (RustGIS ignores unknown fields). */
export interface RgisDshMetadata {
  savedAt?: string
  sessionId?: string
  sessionName?: string
  app?: string
  appVersion?: string
  basemap?: RgisBasemapMeta
  layerGroups?: RgisLayerGroupMeta[]
}

export interface RgisProjectDoc {
  format: number
  requires?: string[] | null
  name: string
  /** DSH 扩展：保存时间与会话来源（RustGIS 桌面端可忽略）。 / DSH extension: save timestamp and session origin (ignorable by RustGIS Desktop). */
  metadata?: { dsh?: RgisDshMetadata } | null
  coordinate_system?: RgisCrs | null
  crs_from_first_layer?: boolean
  maps: RgisMap[]
  active_map: number
  tables?: RgisTable[]
  next_table_id?: number
  gp_history?: unknown[]
  layouts?: unknown[]
  folders?: string[]
  styles?: unknown[]
  ramps?: unknown[]
  tasks?: unknown[]
  gp_env?: { extent: unknown | null; cell_size: number | null }
  models?: unknown[]
  workspaces?: unknown[]
  link_views?: boolean
  jobs?: unknown[]
  offline_areas?: unknown[]
  reports?: unknown[]
  presentations?: unknown[]
  notebooks?: unknown[]
  dl_models?: unknown[]
  shared?: unknown[]
  data_stores?: unknown[]
}

// ---- 坐标 / 相机换算 / Coordinate & camera conversions ----

const EARTH_HALF_CIRCUMFERENCE = 20037508.342789244
const EARTH_RADIUS = 6378137
const EQUATOR_RES_Z0 = 156543.03392804097

export function lngLatToMercator(lng: number, lat: number): RgisCoord {
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat))
  const x = (lng * EARTH_HALF_CIRCUMFERENCE) / 180
  const rad = (clampedLat * Math.PI) / 180
  const y = Math.log(Math.tan(Math.PI / 4 + rad / 2)) * EARTH_RADIUS
  return { x, y }
}

export function mercatorToLngLat(x: number, y: number): [number, number] {
  const lng = (x / EARTH_HALF_CIRCUMFERENCE) * 180
  const lat = ((2 * Math.atan(Math.exp(y / EARTH_RADIUS)) - Math.PI / 2) * 180) / Math.PI
  return [
    Math.max(-180, Math.min(180, lng)),
    Math.max(-85.05112878, Math.min(85.05112878, lat)),
  ]
}

export function cameraToNavigate(
  camera: RgisCamera | undefined | null,
  projection?: string,
): { lng: number; lat: number; zoom: number } | null {
  if (!camera?.center) return null
  const { x, y } = camera.center
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  const isLonLat = projection === 'LonLat' || projection === 'Equirectangular'
  const [lng, lat] = isLonLat && Math.abs(x) <= 180 && Math.abs(y) <= 90
    ? [x, y]
    : mercatorToLngLat(x, y)
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null
  const res = Number(camera.res)
  let zoom = 5
  if (Number.isFinite(res) && res > 0) {
    const cosLat = Math.max(0.05, Math.cos((lat * Math.PI) / 180))
    const rawZoom = Math.log2((EQUATOR_RES_Z0 * cosLat) / res)
    if (Number.isFinite(rawZoom)) zoom = Math.max(0, Math.min(22, Number(rawZoom.toFixed(2))))
  }
  return { lng, lat, zoom }
}

export function bboxToCamera(
  bbox: BBox | null,
  viewport?: { lng: number; lat: number; zoom?: number } | null,
): RgisCamera {
  if (viewport && Number.isFinite(viewport.lng) && Number.isFinite(viewport.lat)) {
    const center = lngLatToMercator(viewport.lng, viewport.lat)
    const zoom = Number.isFinite(viewport.zoom) ? Math.max(0, Math.min(22, Number(viewport.zoom))) : 10
    const cosLat = Math.max(0.05, Math.cos((viewport.lat * Math.PI) / 180))
    const res = (EQUATOR_RES_Z0 * cosLat) / 2 ** zoom
    return { center, res, bearing: 0, pitch: 0 }
  }
  if (bbox && bbox.length >= 4 && bbox.slice(0, 4).every(Number.isFinite)) {
    const [w, s, e, n] = bbox as [number, number, number, number]
    const cx = (w + e) / 2
    const cy = (s + n) / 2
    const center = lngLatToMercator(cx, cy)
    const sw = lngLatToMercator(w, s)
    const ne = lngLatToMercator(e, n)
    const span = Math.max(Math.abs(ne.x - sw.x), Math.abs(ne.y - sw.y), 1000)
    const res = Math.max(1, span / 800)
    return { center, res, bearing: 0, pitch: 0 }
  }
  const center = lngLatToMercator(104, 35)
  return { center, res: 8000, bearing: 0, pitch: 0 }
}

// ---- 颜色与色带映射 / Color & ramp mappings ----

export function hexToRgba(hex: string | undefined, alpha = 255): [number, number, number, number] {
  const clean = (hex ?? '').trim().replace(/^#/, '')
  const full = clean.length === 3
    ? clean.split('').map((c) => c + c).join('')
    : clean.length >= 6 ? clean.slice(0, 6) : ''
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return [59, 130, 246, Math.max(0, Math.min(255, Math.round(alpha)))]
  const r = parseInt(full.slice(0, 2), 16)
  const g = parseInt(full.slice(2, 4), 16)
  const b = parseInt(full.slice(4, 6), 16)
  return [r, g, b, Math.max(0, Math.min(255, Math.round(alpha)))]
}

export function rgbaToHex(rgba: unknown, fallback = '#3b82f6'): string {
  if (typeof rgba === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(rgba.trim())) return rgba.trim().slice(0, 7)
  if (Array.isArray(rgba) && rgba.length >= 3) {
    const [r, g, b] = rgba.map((v) => Math.max(0, Math.min(255, Math.round(Number(v) || 0))))
    const hex = (n: number): string => n.toString(16).padStart(2, '0')
    return `#${hex(r!)}${hex(g!)}${hex(b!)}`
  }
  return fallback
}

function shadeRgba(c: [number, number, number, number], factor: number): [number, number, number, number] {
  return [
    Math.max(0, Math.min(255, Math.round(c[0] * factor))),
    Math.max(0, Math.min(255, Math.round(c[1] * factor))),
    Math.max(0, Math.min(255, Math.round(c[2] * factor))),
    255,
  ]
}

/**
 * RustGIS `ColorRamp` 官方枚举中的安全 unit 变体（排除可能带载荷的 `Matplotlib`/`Custom`）。
 * 导出 `.rgis` 时 `renderer.Graduated.ramp` / `renderer.Unique.ramp` 必须严格落在此集合内，
 * 否则 RustGIS serde 反序列化会报 `unknown variant ... expected one of Ember, Lagoon, ...`。
 * Safe unit variants of the official RustGIS `ColorRamp` enum (excluding payload-carrying `Matplotlib`/`Custom`).
 * Exported `Graduated.ramp` / `Unique.ramp` must stay within this set so RustGIS serde deserialization succeeds.
 */
export const RGIS_SAFE_UNIT_RAMPS = new Set<string>([
  'Ember', 'Lagoon', 'Forest', 'Dusk', 'Thermal', 'Diverging', 'Greys', 'Harbour',
  'Terrain', 'Aurora', 'Viridis', 'Plasma', 'Inferno', 'Magma', 'Cividis', 'Batlow',
  'Turbo', 'Haline', 'Vik', 'Roma', 'Balance', 'Oleron', 'Topo', 'Deep',
])

const RAMP_TO_RGIS: Record<string, string> = {
  // 8 套连续色带 → RustGIS 语义一致的内置 ColorRamp / 8 continuous ramps → semantically matching built-in RustGIS ColorRamp
  ylorrd: 'Ember',
  gnbu: 'Lagoon',
  ylgn: 'Forest',
  purples: 'Dusk',
  bluered: 'Thermal',
  greys: 'Greys',
  turbo: 'Turbo',
  viridis: 'Viridis',
  // 既有专题色带兼容映射 / Legacy thematic ramp compatibility mappings
  blues: 'Lagoon',
  greens: 'Forest',
  oranges: 'Ember',
  reds: 'Inferno',
  spectral: 'Diverging',
  set2: 'Aurora',
}

/** 将任意内部色带名归一化为 RustGIS 合法的 ColorRamp unit 变体（杜绝 unknown variant 报错）。 / Normalize any internal ramp name to a valid RustGIS ColorRamp unit variant (prevents unknown variant errors). */
export function toRgisRamp(raw: string | undefined, fallback: 'Ember' | 'Aurora' = 'Ember'): string {
  const key = (raw ?? '').trim()
  if (!key) return fallback
  if (RGIS_SAFE_UNIT_RAMPS.has(key)) return key
  const mapped = RAMP_TO_RGIS[key.toLowerCase()]
  if (mapped && RGIS_SAFE_UNIT_RAMPS.has(mapped)) return mapped
  // 大小写不敏感匹配 RustGIS 官方变体名 / Case-insensitive match against official RustGIS variant names
  const exactCi = [...RGIS_SAFE_UNIT_RAMPS].find((v) => v.toLowerCase() === key.toLowerCase())
  return exactCi ?? fallback
}

const RAMP_FROM_RGIS: Record<string, string> = {
  // RustGIS 官方 ColorRamp 变体 / Official RustGIS ColorRamp variants
  ember: 'ylorrd',
  lagoon: 'gnbu',
  forest: 'ylgn',
  dusk: 'purples',
  thermal: 'bluered',
  diverging: 'spectral',
  greys: 'greys',
  harbour: 'gnbu',
  terrain: 'ylgn',
  aurora: 'set2',
  viridis: 'viridis',
  plasma: 'purples',
  inferno: 'ylorrd',
  magma: 'ylorrd',
  cividis: 'viridis',
  batlow: 'viridis',
  turbo: 'turbo',
  haline: 'gnbu',
  vik: 'bluered',
  roma: 'bluered',
  balance: 'bluered',
  oleron: 'ylgn',
  topo: 'ylgn',
  deep: 'gnbu',
  // 兼容旧版导出/ColorBrewer 别名 / Compatible with legacy exports and ColorBrewer aliases
  blues: 'blues',
  greens: 'greens',
  oranges: 'oranges',
  reds: 'reds',
  purples: 'purples',
  spectral: 'spectral',
  set2: 'set2',
  ylorrd: 'ylorrd',
  gnbu: 'gnbu',
  ylgn: 'ylgn',
  rdylbu: 'bluered',
  bluered: 'bluered',
}

const METHOD_TO_RGIS: Record<ClassifyMethod, string> = {
  jenks: 'NaturalBreaks',
  quantile: 'Quantile',
  equal: 'EqualInterval',
  manual: 'Manual',
  category: 'Manual',
}

function methodFromRgis(raw: string | undefined): ClassifyMethod {
  switch ((raw ?? '').toLowerCase()) {
    case 'naturalbreaks':
    case 'natural_breaks':
    case 'jenks':
      return 'jenks'
    case 'quantile':
      return 'quantile'
    case 'equalinterval':
    case 'equal_interval':
      return 'equal'
    default:
      return 'manual'
  }
}

function makeRgisSymbol(
  geomType: RgisGeometryType,
  fillHex: string,
  strokeHex?: string,
  pointRadius?: number,
  strokeWidth?: number,
  fillAlpha?: number,
  strokeAlpha = 255,
): RgisSymbol {
  const base = hexToRgba(fillHex, fillAlpha ?? 255)
  const sAlpha = Math.max(0, Math.min(255, Math.round(strokeAlpha)))
  if (geomType === 'Point') {
    const stroke = strokeHex
      ? hexToRgba(strokeHex, sAlpha)
      : ([255, 255, 255, sAlpha] as [number, number, number, number])
    return {
      fill: base,
      stroke,
      stroke_width: strokeWidth ?? 1.0,
      size: pointRadius != null ? Math.max(1, pointRadius * 2) : 10.0,
      marker: 'Circle',
    }
  }
  if (geomType === 'Polyline') {
    const stroke = hexToRgba(strokeHex ?? fillHex, sAlpha)
    return {
      fill: stroke,
      stroke,
      stroke_width: strokeWidth ?? 2.0,
      size: 0.0,
      marker: 'Circle',
    }
  }
  const stroke = strokeHex ? hexToRgba(strokeHex, sAlpha) : shadeRgba(base, 0.65)
  return {
    fill: [base[0], base[1], base[2], fillAlpha ?? 180],
    stroke: [stroke[0], stroke[1], stroke[2], sAlpha],
    stroke_width: strokeWidth ?? 1.0,
    size: 0.0,
    marker: 'Circle',
  }
}

function symbolShownHex(sym: RgisSymbol | undefined, geomType: RgisGeometryType, fallback: string): string {
  if (!sym) return fallback
  if (geomType === 'Polyline') return rgbaToHex(sym.stroke, fallback)
  const alpha = Array.isArray(sym.fill) ? Number(sym.fill[3] ?? 255) : 255
  return alpha === 0 ? rgbaToHex(sym.stroke, fallback) : rgbaToHex(sym.fill, fallback)
}

// ---- CRS / 几何 / 字段 / 值转换 / CRS, geometry, field & value conversions ----

function isMercatorCrs(crs: RgisCrs | null | undefined): boolean {
  if (!crs) return false
  if (crs === 'WebMercator') return true
  if (typeof crs === 'object' && 'Epsg' in crs && crs.Epsg === 3857) return true
  return false
}

function isLonLatCrs(crs: RgisCrs | null | undefined): boolean {
  if (!crs) return true
  if (crs === 'LonLat') return true
  if (typeof crs === 'object' && 'Epsg' in crs && (crs.Epsg === 4326 || crs.Epsg === 4490)) return true
  return false
}

function coordToPosition(c: RgisCoord, mercator: boolean): Position | null {
  if (!c || !Number.isFinite(c.x) || !Number.isFinite(c.y)) return null
  if (mercator) return mercatorToLngLat(c.x, c.y)
  return [c.x, c.y]
}

function ensureClosedRing(ring: Position[]): Position[] {
  if (ring.length < 3) return ring
  const first = ring[0]!
  const last = ring[ring.length - 1]!
  if (first[0] === last[0] && first[1] === last[1]) return ring
  return [...ring, [first[0]!, first[1]!]]
}

export function rgisGeometryToGeoJson(
  geom: RgisGeometry | null | undefined,
  crs?: RgisCrs | null,
): Geometry | null {
  if (!geom || typeof geom !== 'object') return null
  const mercator = isMercatorCrs(crs)
  if ('Point' in geom && geom.Point) {
    const pos = coordToPosition(geom.Point, mercator)
    return pos ? { type: 'Point', coordinates: pos } : null
  }
  if ('MultiPoint' in geom && Array.isArray(geom.MultiPoint)) {
    const coords = geom.MultiPoint.map((c) => coordToPosition(c, mercator)).filter((p): p is Position => p !== null)
    return coords.length > 0 ? { type: 'MultiPoint', coordinates: coords } : null
  }
  if ('Line' in geom && Array.isArray(geom.Line)) {
    const parts = geom.Line
      .map((part) => part.map((c) => coordToPosition(c, mercator)).filter((p): p is Position => p !== null))
      .filter((p) => p.length >= 2)
    if (parts.length === 0) return null
    if (parts.length === 1) return { type: 'LineString', coordinates: parts[0]! }
    return { type: 'MultiLineString', coordinates: parts }
  }
  if ('Polygon' in geom && Array.isArray(geom.Polygon)) {
    const polys = geom.Polygon
      .map((poly) =>
        poly
          .map((ring) => {
            const pts = ring.map((c) => coordToPosition(c, mercator)).filter((p): p is Position => p !== null)
            return pts.length >= 3 ? ensureClosedRing(pts) : null
          })
          .filter((r): r is Position[] => r !== null),
      )
      .filter((p) => p.length > 0)
    if (polys.length === 0) return null
    if (polys.length === 1) return { type: 'Polygon', coordinates: polys[0]! }
    return { type: 'MultiPolygon', coordinates: polys }
  }
  return null
}

function posToCoord(pos: Position): RgisCoord {
  return { x: Number(pos[0] ?? 0), y: Number(pos[1] ?? 0) }
}

export function geoJsonToRgisGeometry(geom: Geometry | null | undefined): {
  family: RgisGeometryType
  geometry: RgisGeometry | null
} {
  if (!geom) return { family: 'None', geometry: null }
  switch (geom.type) {
    case 'Point':
      return { family: 'Point', geometry: { Point: posToCoord(geom.coordinates) } }
    case 'MultiPoint':
      return { family: 'Point', geometry: { MultiPoint: geom.coordinates.map(posToCoord) } }
    case 'LineString':
      return { family: 'Polyline', geometry: { Line: [geom.coordinates.map(posToCoord)] } }
    case 'MultiLineString':
      return { family: 'Polyline', geometry: { Line: geom.coordinates.map((l) => l.map(posToCoord)) } }
    case 'Polygon':
      return { family: 'Polygon', geometry: { Polygon: [geom.coordinates.map((r) => r.map(posToCoord))] } }
    case 'MultiPolygon':
      return { family: 'Polygon', geometry: { Polygon: geom.coordinates.map((p) => p.map((r) => r.map(posToCoord))) } }
    default:
      return { family: 'None', geometry: null }
  }
}

export function rgisValueToJs(val: unknown): unknown {
  if (val == null || val === 'Null') return null
  if (typeof val !== 'object') return val
  const rec = val as Record<string, unknown>
  if ('Int' in rec) return rec.Int
  if ('Float' in rec) return rec.Float
  if ('Text' in rec) return rec.Text
  if ('Bool' in rec) return rec.Bool
  if ('Date' in rec) {
    const d = rec.Date
    if (typeof d === 'string') return d
    if (d && typeof d === 'object') {
      const o = d as { year?: number; month?: number; day?: number }
      if (o.year != null && o.month != null && o.day != null) {
        return `${String(o.year).padStart(4, '0')}-${String(o.month).padStart(2, '0')}-${String(o.day).padStart(2, '0')}`
      }
    }
    return JSON.stringify(d)
  }
  if ('DateTime' in rec) {
    return typeof rec.DateTime === 'string' ? rec.DateTime : JSON.stringify(rec.DateTime)
  }
  return JSON.stringify(val)
}

function inferFields(features: Feature[]): RgisField[] {
  const order: string[] = []
  const types = new Map<string, Set<string>>()
  for (const f of features) {
    const props = f.properties ?? {}
    for (const [k, v] of Object.entries(props)) {
      if (!types.has(k)) {
        types.set(k, new Set())
        order.push(k)
      }
      if (v == null) continue
      const set = types.get(k)!
      if (typeof v === 'boolean') set.add('bool')
      else if (typeof v === 'number' && Number.isFinite(v)) set.add(Number.isInteger(v) ? 'int' : 'float')
      else set.add('text')
    }
  }
  return order.map((name) => {
    const set = types.get(name)!
    let ty: RgisFieldType = 'Text'
    if (set.size === 1 && set.has('bool')) ty = 'Boolean'
    else if (set.size === 1 && set.has('int')) ty = 'Integer'
    else if (set.size > 0 && [...set].every((t) => t === 'int' || t === 'float')) ty = 'Double'
    return { name, ty, alias: null }
  })
}

function jsToRgisValue(val: unknown, ty: RgisFieldType): RgisValue {
  if (val == null) return 'Null'
  if (ty === 'Boolean') return typeof val === 'boolean' ? { Bool: val } : { Bool: Boolean(val) }
  if (ty === 'Integer') {
    const n = typeof val === 'number' ? val : Number(val)
    return Number.isFinite(n) ? { Int: Math.trunc(n) } : 'Null'
  }
  if (ty === 'Double') {
    const n = typeof val === 'number' ? val : Number(val)
    return Number.isFinite(n) ? { Float: n } : 'Null'
  }
  if (typeof val === 'string') return { Text: val }
  if (typeof val === 'number' || typeof val === 'boolean') return { Text: String(val) }
  return { Text: JSON.stringify(val) }
}

// ---- 安全与脱敏 / Security & credential sanitization ----

const SECRET_QUERY_KEYS = new Set([
  'tk', 'key', 'apikey', 'api_key', 'token', 'access_token', 'password', 'pwd', 'secret', 'signature', 'sig',
])

/** 剥离瓦片服务 URL 中的私有密钥参数与 Basic Auth，防止导出 .rgis 时泄露凭据。 / Strip private key query params and Basic Auth from tile service URLs to prevent credential leaks on .rgis export. */
export function sanitizeTileUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) return ''
  try {
    // 保护模板占位 {z}/{x}/{y}/{bbox-epsg-3857} 不被 URL 编码破坏 / Preserve template placeholders {z}/{x}/{y}/{bbox-epsg-3857} from URL-encoding
    const placeholders: string[] = []
    const masked = trimmed.replace(/\{[^}]+\}/g, (m) => {
      const idx = placeholders.push(m) - 1
      return `__RGIS_PH_${idx}__`
    })
    const u = new URL(masked)
    u.username = ''
    u.password = ''
    for (const k of [...u.searchParams.keys()]) {
      if (SECRET_QUERY_KEYS.has(k.toLowerCase())) {
        u.searchParams.delete(k)
      }
    }
    let out = u.toString()
    placeholders.forEach((ph, idx) => {
      out = out.replace(`__RGIS_PH_${idx}__`, ph)
    })
    return out
  } catch {
    return trimmed.replace(/([?&])(tk|key|apikey|api_key|token|access_token|password|secret)=[^&]*/gi, '$1')
  }
}

/**
 * 脱敏底图 URL：剥离 Basic Auth 与常规私有密钥参数；
 * 天地图服务（或原有 `{tk}` 占位）将 `tk` 规范化为 `{tk}` 占位模板，既不泄露密钥又保留重开还原能力。
 * Sanitize basemap URL: strip Basic Auth and private secret query params;
 * normalize Tianditu `tk` to `{tk}` placeholder so keys never leak while preserving reload capability.
 */
export function sanitizeBasemapUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) return ''
  try {
    const placeholders: string[] = []
    const masked = trimmed.replace(/\{[^}]+\}/g, (m) => {
      const idx = placeholders.push(m) - 1
      return `__RGIS_PH_${idx}__`
    })
    const u = new URL(masked)
    const isTianditu = /tianditu\.gov\.cn/i.test(u.hostname)
    u.username = ''
    u.password = ''
    let needTkPlaceholder = false
    for (const k of [...u.searchParams.keys()]) {
      const lower = k.toLowerCase()
      if (!SECRET_QUERY_KEYS.has(lower)) continue
      const val = u.searchParams.get(k) ?? ''
      const restoredVal = val.replace(/__RGIS_PH_(\d+)__/g, (_, i) => placeholders[Number(i)] ?? '')
      if (lower === 'tk' && (isTianditu || restoredVal === '{tk}')) {
        u.searchParams.set(k, '__RGIS_TK_PH__')
        needTkPlaceholder = true
      } else {
        u.searchParams.delete(k)
      }
    }
    let out = u.toString()
    placeholders.forEach((ph, idx) => {
      out = out.replace(`__RGIS_PH_${idx}__`, ph)
    })
    if (needTkPlaceholder) {
      out = out.replace(/__RGIS_TK_PH__/g, '{tk}')
    }
    return out
  } catch {
    return trimmed
      .replace(/([?&]tk=)[^&]*/gi, '$1{tk}')
      .replace(/([?&])(key|apikey|api_key|token|access_token|password|pwd|secret|signature|sig)=[^&]*/gi, '$1')
  }
}

/** 归一化底图配置为可持久化至 metadata.dsh.basemap 的脱敏结构。 / Normalize basemap config into a sanitized structure suitable for persisting in metadata.dsh.basemap. */
export function buildRgisBasemapMeta(
  input: RgisBasemapMeta | SessionBasemapSpec | null | undefined,
  defaultBaseTileUrl?: string,
): RgisBasemapMeta | undefined {
  if (!input || typeof input.id !== 'string' || !input.id.trim()) return undefined
  const id = input.id.trim()
  const builtin = BASE_MAPS.find((b) => b.id === id)
  if (builtin) {
    // 天地图内置底图：始终写入含 {tk} 占位的官方模板 URL，杜绝真实密钥落盘 / Built-in Tianditu basemap: always write official template URL with {tk} placeholder to prevent raw key persistence
    if (needsTiandituKey(builtin)) {
      return {
        id: builtin.id,
        name: input.name?.trim() || builtin.name,
        kind: builtin.kind,
        url: builtin.url,
        ...(builtin.labelUrl ? { labelUrl: builtin.labelUrl } : {}),
        crs: builtin.crs ?? 'WGS84',
        ...(builtin.tileSize ? { tileSize: builtin.tileSize } : {}),
      }
    }
    const rawUrl = builtin.id === 'default'
      ? (input.url?.trim() || defaultBaseTileUrl?.trim() || AMAP_VEC_TILES)
      : (input.url?.trim() || builtin.url)
    const cleanUrl = sanitizeBasemapUrl(rawUrl)
    const rawLabel = input.labelUrl?.trim() || builtin.labelUrl
    const cleanLabel = rawLabel ? sanitizeBasemapUrl(rawLabel) : undefined
    const crs: BaseMapCrs = input.crs === 'GCJ02' || input.crs === 'WGS84'
      ? input.crs
      : (isGcj02Basemap(builtin, cleanUrl) ? 'GCJ02' : 'WGS84')
    const tileSize = typeof input.tileSize === 'number' && input.tileSize >= 128 && input.tileSize <= 512
      ? input.tileSize
      : builtin.tileSize
    return {
      id: builtin.id,
      name: input.name?.trim() || builtin.name,
      kind: input.kind === 'style' || input.kind === 'raster' ? input.kind : builtin.kind,
      ...(cleanUrl ? { url: cleanUrl } : {}),
      ...(cleanLabel ? { labelUrl: cleanLabel } : {}),
      crs,
      ...(tileSize ? { tileSize } : {}),
    }
  }

  // 自定义/外部底图：要求合法 http(s) URL 并脱敏 / Custom or external basemap: require valid http(s) URL and sanitize
  const cleanUrl = typeof input.url === 'string' ? sanitizeBasemapUrl(input.url) : ''
  if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) return undefined
  const cleanLabel = typeof input.labelUrl === 'string' && input.labelUrl.trim()
    ? sanitizeBasemapUrl(input.labelUrl)
    : undefined
  const kind: 'raster' | 'style' = input.kind === 'style' ? 'style' : 'raster'
  const crs: BaseMapCrs = input.crs === 'GCJ02' ? 'GCJ02' : 'WGS84'
  const tileSize = typeof input.tileSize === 'number' && input.tileSize >= 128 && input.tileSize <= 512
    ? input.tileSize
    : undefined
  return {
    id,
    ...(input.name?.trim() ? { name: input.name.trim() } : {}),
    kind,
    url: cleanUrl,
    ...(cleanLabel && /^https?:\/\//i.test(cleanLabel) ? { labelUrl: cleanLabel } : {}),
    crs,
    ...(tileSize ? { tileSize } : {}),
  }
}

/** 校验并解析本地外部数据相对路径，严防 ../ 越界读取工程目录外的文件。 / Validate and resolve local relative external data path, blocking ../ traversal outside project directory. */
export function resolveSafeExternalPath(baseDir: string, relOrAbs: string): string | null {
  const cleaned = relOrAbs.trim()
  if (!cleaned || /^https?:\/\//i.test(cleaned)) return null
  if (isAbsolute(cleaned) || /^[a-zA-Z]:[\\/]/.test(cleaned)) return null
  const root = resolvePath(baseDir)
  const target = resolvePath(root, cleaned)
  const rel = relative(root, target)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
  return target
}

// ---- 格式头校验 / Format header validation ----

export function checkRgisHeader(doc: Record<string, unknown>, strictCapabilities = true): void {
  const rawFmt = doc.format
  if (rawFmt !== undefined) {
    if (typeof rawFmt !== 'number' || !Number.isInteger(rawFmt) || rawFmt < 0) {
      throw new Error('无效的 .rgis 文件：format 字段必须为非负整数')
    }
    if (rawFmt > RGIS_READ_FORMAT) {
      throw new Error(`该 .rgis 工程由更新版本的 RustGIS 保存（format ${rawFmt}），当前最高支持 format ${RGIS_READ_FORMAT}`)
    }
  }
  const req = doc.requires
  if (req != null) {
    if (!Array.isArray(req) || !req.every((x) => typeof x === 'string')) {
      throw new Error('无效的 .rgis 文件：requires 字段必须为字符串数组')
    }
    if (strictCapabilities) {
      const unknown = [...new Set(req.filter((cap) => !SUPPORTED_RGIS_CAPABILITIES.has(cap)))]
      if (unknown.length > 0) {
        throw new Error(`该 .rgis 工程依赖未知扩展能力（${unknown.join('、')}），为防数据丢失已拒绝打开`)
      }
    }
  }
  if (!Array.isArray(doc.maps)) {
    throw new Error('无效的 .rgis 文件：缺少 maps 数组')
  }
}

// ---- 导入（.rgis / .rgisx / .rgispkg → DSH-DuckMap 结构） / Import (.rgis / .rgisx / .rgispkg → DSH-DuckMap structures) ----

export interface RgisImportOptions {
  /** 工程文件所在宿主机目录（用于解析本地相对路径流式图层）。 / Host directory of the project file (for resolving local relative streaming layer paths). */
  baseDir?: string
  /** 指定导入哪一张地图（默认取 active_map）。 / Zero-based index of the map to import (defaults to active_map). */
  mapIndex?: number
  /** 按地图名称选择导入的地图。 / Select map to import by name. */
  mapName?: string
  /** 是否严格校验 requires 能力列表（默认 true）。 / Whether to strictly validate the `requires` capability list (default true). */
  strictCapabilities?: boolean
  /** 高德 Key（仅当工程含无坐标表需空间化时使用）。 / Amap API key (used only when geocoding coordinate-free tables). */
  amapKey?: string
}

export interface ParsedRgisLayer {
  name: string
  geojson: FeatureCollection
  visible: boolean
  color: string
  fillColor?: string
  pointRadius?: number
  pointStrokeWidth?: number
  thematic?: ThematicSpec
  visualStyle?: LayerVisualStyle
  chartSymbol?: ChartSymbolSpec
  selectable?: boolean
  showLegend?: boolean
  zoomRange?: { min?: number; max?: number }
  where?: string
  opacity?: number
  /** 可重新加载的数据来源（dsh_reload 还原；仅数据库源图层）。 / Reloadable data source (restored from dsh_reload; DB-backed layers only). */
  reload?: LayerReloadSource
  /** 聚合显示开关（dsh_cluster 还原；未记录时由重合点检测决定默认值）。 / Clustering toggle (restored from dsh_cluster; defaults via coincident-point detection if omitted). */
  cluster?: boolean
  /** 聚合显示重合值（米）。 / Cluster coincidence tolerance in meters. */
  clusterTolerance?: number
  /** 本地离线瓦片图层持久化元数据（.rgis 导入；materialize 时重新签发令牌）。 / Persisted local offline tile metadata (.rgis import; token re-issued during materialize). */
  tile?: RgisTilePersisted
}

export interface ParsedRgisProject {
  projectName: string
  mapName: string
  format: number
  layers: ParsedRgisLayer[]
  overlayServices: Omit<OverlayService, 'id'>[]
  navigate: { lng: number; lat: number; zoom: number } | null
  tableCount: number
  notices: string[]
  /** 工程里记录的 DSH 扩展元数据（无则 undefined）。 / DSH extended metadata recorded in the project (undefined if absent). */
  dsh?: RgisDshMetadata
  /** 工程里记录的 DuckMap 底图元信息（自 metadata.dsh.basemap 解析；无则 undefined）。 / DuckMap basemap metadata parsed from metadata.dsh.basemap (undefined if absent). */
  basemap?: RgisBasemapMeta
}

function isZipBuffer(buf: Uint8Array): boolean {
  return buf.byteLength >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04
}

/**
 * 解析工程里的重载来源（dsh_reload）：只接受数据库源这一种，且必须有数据源编号和表名；其余情况返回 undefined。
 * 凭据不从这里读取，加载时按数据源编号在本机配置里解析。
 * Parse layer reload source (dsh_reload) from project: only accepts DB sources with valid sourceId and table;
 * credentials are never stored here and are resolved locally by sourceId on reload.
 */
function rgisReloadOf(raw: unknown): LayerReloadSource | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  if (r.kind !== 'db' || typeof r.sourceId !== 'string' || !r.sourceId || typeof r.table !== 'string' || !r.table) return undefined
  return {
    kind: 'db',
    sourceId: r.sourceId,
    table: r.table,
    ...(typeof r.geometryColumn === 'string' && r.geometryColumn ? { geometryColumn: r.geometryColumn } : {}),
    ...(typeof r.sridOverride === 'number' && Number.isInteger(r.sridOverride) && r.sridOverride > 0 ? { sridOverride: r.sridOverride } : {}),
  }
}

/** 将 RustGIS Renderer 转为 DSH-DuckMap 图层样式与专题配色。 / Convert a RustGIS Renderer into DSH-DuckMap layer styling and thematic spec. */
function applyRgisRenderer(
  renderer: RgisRenderer | undefined,
  geomType: RgisGeometryType,
  fc: FeatureCollection,
  colorIndex: number,
  notices: string[],
  layerName: string,
): Pick<ParsedRgisLayer, 'color' | 'fillColor' | 'pointRadius' | 'pointStrokeWidth' | 'thematic'> {
  const fallback = RESULT_COLORS[colorIndex % RESULT_COLORS.length]!
  if (!renderer || typeof renderer !== 'object') return { color: fallback }

  if ('Single' in renderer && renderer.Single) {
    const sym = renderer.Single
    const mainHex = symbolShownHex(sym, geomType, fallback)
    const strokeHex = rgbaToHex(sym.stroke, mainHex)
    const out: Pick<ParsedRgisLayer, 'color' | 'fillColor' | 'pointRadius' | 'pointStrokeWidth'> = {
      color: geomType === 'Polyline' ? strokeHex : mainHex,
    }
    if (geomType !== 'Polyline') out.fillColor = mainHex
    if (geomType === 'Point' && Number.isFinite(sym.size) && sym.size > 0) {
      out.pointRadius = Math.max(1, Number((sym.size / 2).toFixed(2)))
    }
    if (Number.isFinite(sym.stroke_width) && sym.stroke_width > 0) {
      out.pointStrokeWidth = Number(sym.stroke_width.toFixed(2))
    }
    return out
  }

  if ('Graduated' in renderer && renderer.Graduated) {
    const g = renderer.Graduated
    const symbols = Array.isArray(g.symbols) ? g.symbols : []
    const colors = symbols.map((s) => symbolShownHex(s, geomType, fallback))
    const rawBreaks = Array.isArray(g.breaks) ? g.breaks.filter(Number.isFinite) : []
    // RustGIS breaks 有 k 个上界，DSH-DuckMap ThematicSpec.breaks 存 k-1 个内部分界点 / RustGIS breaks has k upper bounds; DSH-DuckMap ThematicSpec.breaks stores k-1 internal break points
    const internalBreaks = colors.length > 1
      ? rawBreaks.slice(0, colors.length - 1)
      : []
    let missing = 0
    for (const f of fc.features) {
      if (!Number.isFinite(numericValue(f.properties?.[g.field]))) missing++
    }
    const method = methodFromRgis(g.method)
    if (method === 'manual' && g.method && !['Manual', 'manual'].includes(g.method)) {
      notices.push(`图层「${layerName}」的分级方法 ${g.method} 已按自定义断点（manual）无损保留`)
    }
    const ramp = RAMP_FROM_RGIS[(g.ramp ?? '').toLowerCase()] ?? 'ylorrd'
    const firstSym = symbols[0]
    const maxVal = rawBreaks.length >= colors.length ? rawBreaks[colors.length - 1] : undefined
    const thematic: ThematicSpec = {
      field: g.field,
      method,
      colors: colors.length > 0 ? colors : [fallback],
      breaks: internalBreaks,
      missing,
      ramp,
      ...(Number.isFinite(g.min) ? { min: g.min } : {}),
      ...(maxVal !== undefined && Number.isFinite(maxVal) ? { max: maxVal } : {}),
    }
    return {
      color: colors[Math.floor(colors.length / 2)] ?? fallback,
      ...(geomType === 'Point' && firstSym?.size ? { pointRadius: Math.max(1, Number((firstSym.size / 2).toFixed(2))) } : {}),
      ...(firstSym?.stroke_width ? { pointStrokeWidth: Number(firstSym.stroke_width.toFixed(2)) } : {}),
      thematic,
    }
  }

  if ('Unique' in renderer && renderer.Unique) {
    const u = renderer.Unique
    const entries = Array.isArray(u.classes) ? u.classes : []
    const categories: string[] = []
    const colors: string[] = []
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length < 2) continue
      categories.push(String(entry[0]))
      colors.push(symbolShownHex(entry[1], geomType, fallback))
    }
    let missing = 0
    for (const f of fc.features) {
      const v = f.properties?.[u.field]
      if (v == null || v === '') missing++
    }
    const ramp = RAMP_FROM_RGIS[(u.ramp ?? '').toLowerCase()] ?? 'set2'
    const thematic: ThematicSpec = {
      field: u.field,
      method: 'category',
      colors: colors.length > 0 ? colors : [fallback],
      breaks: [],
      categories,
      missing,
      ramp,
    }
    return {
      color: colors[0] ?? fallback,
      thematic,
    }
  }

  if ('Proportional' in renderer && renderer.Proportional) {
    const p = renderer.Proportional
    const mainHex = symbolShownHex(p.base, geomType, fallback)
    const avgRadius = Number((((p.min_size + p.max_size) / 2) / 2).toFixed(2))
    notices.push(`图层「${layerName}」的连续比例符号（Proportional）已降级为单色样式`)
    return {
      color: mainHex,
      fillColor: mainHex,
      pointRadius: Math.max(2, avgRadius || 5),
    }
  }

  return { color: fallback }
}

const TILE_PROVIDERS = new Set<TileProvider>(['mbtiles', 'pmtiles'])
const TILE_FORMATS = new Set<TileFormat>(['png', 'jpg', 'webp', 'pbf'])
const TILE_GEOM_KINDS = new Set<VectorTileGeometryKind>(['point', 'line', 'polygon', 'mixed', 'unknown'])

function rgisFiniteNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function rgisTileZoom(v: unknown): number | undefined {
  const n = rgisFiniteNumber(v)
  if (n === undefined || n < 0 || n > 30) return undefined
  return Math.round(n)
}

/** 解析并净化 .rgis 中持久化的瓦片图层元数据（防御恶意/损坏字段）。 / Parse and sanitize persisted tile metadata in .rgis. */
export function parseRgisTilePersisted(raw: unknown): RgisTilePersisted | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  const provider = r.provider as TileProvider
  if (!TILE_PROVIDERS.has(provider)) return undefined
  const tileKind = r.tileKind as TileKind
  if (tileKind !== 'raster' && tileKind !== 'vector') return undefined
  const format = r.format as TileFormat
  if (!TILE_FORMATS.has(format)) return undefined
  const out: RgisTilePersisted = { provider, tileKind, format }
  const tileSize = rgisFiniteNumber(r.tileSize)
  if (tileSize !== undefined && tileSize >= 128 && tileSize <= 1024) out.tileSize = Math.round(tileSize)
  if (Array.isArray(r.bounds) && r.bounds.length === 4 && r.bounds.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    out.bounds = [r.bounds[0] as number, r.bounds[1] as number, r.bounds[2] as number, r.bounds[3] as number]
  }
  const minzoom = rgisTileZoom(r.minzoom)
  if (minzoom !== undefined) out.minzoom = minzoom
  const maxzoom = rgisTileZoom(r.maxzoom)
  if (maxzoom !== undefined) out.maxzoom = maxzoom
  for (const k of ['title', 'attribution', 'description'] as const) {
    const v = r[k]
    if (typeof v === 'string' && v.trim()) out[k] = v.trim().slice(0, 500)
  }
  const opacity = rgisFiniteNumber(r.opacity)
  if (opacity !== undefined) out.opacity = Math.max(0.05, Math.min(1, opacity))
  if (Array.isArray(r.sublayers)) {
    const sublayers: VectorTileSublayer[] = []
    const seen = new Set<string>()
    for (const item of r.sublayers) {
      if (!item || typeof item !== 'object') continue
      const sl = item as Record<string, unknown>
      if (typeof sl.id !== 'string' || !sl.id.trim() || seen.has(sl.id)) continue
      seen.add(sl.id)
      const geometryType = TILE_GEOM_KINDS.has(sl.geometryType as VectorTileGeometryKind)
        ? (sl.geometryType as VectorTileGeometryKind)
        : 'unknown'
      const entry: VectorTileSublayer = {
        id: sl.id,
        geometryType,
        visible: sl.visible !== false,
      }
      if (typeof sl.label === 'string' && sl.label.trim()) entry.label = sl.label.trim().slice(0, 200)
      if (Array.isArray(sl.fields)) {
        entry.fields = sl.fields.filter((f): f is string => typeof f === 'string').slice(0, 40)
      }
      const slOpacity = rgisFiniteNumber(sl.opacity)
      if (slOpacity !== undefined) entry.opacity = Math.max(0.05, Math.min(1, slOpacity))
      if (typeof sl.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(sl.color)) entry.color = sl.color
      const slMin = rgisTileZoom(sl.minzoom)
      if (slMin !== undefined) entry.minzoom = slMin
      const slMax = rgisTileZoom(sl.maxzoom)
      if (slMax !== undefined) entry.maxzoom = slMax
      sublayers.push(entry)
    }
    if (sublayers.length > 0) out.sublayers = sublayers
  }
  if (typeof r.sourcePath === 'string' && r.sourcePath.trim()) out.sourcePath = r.sourcePath.trim()
  if (r.sourceGroup && typeof r.sourceGroup === 'object' && !Array.isArray(r.sourceGroup)) {
    const g = r.sourceGroup as Record<string, unknown>
    if (typeof g.id === 'string' && typeof g.fileName === 'string' && typeof g.format === 'string') {
      out.sourceGroup = { id: g.id, fileName: g.fileName, format: g.format }
    }
  }
  return out
}

/** 由持久化元数据构造下发给客户端的瓦片规格；reg 为空时返回不可用占位（token/urlTemplate 为空）。 / Build tile spec from persisted metadata; without reg returns an unavailable placeholder. */
function buildTileSpecFromPersisted(meta: RgisTilePersisted, name: string, reg?: RegisteredTileArchive): TileLayerSpec {
  const md = reg?.metadata
  const tileKind = md?.tileKind ?? meta.tileKind
  const format = md?.format ?? meta.format
  let sublayers: VectorTileSublayer[] | undefined
  if (tileKind === 'vector') {
    if (meta.sublayers && meta.sublayers.length > 0) {
      sublayers = meta.sublayers.map((sl) => ({
        ...sl,
        visible: sl.visible !== false,
        color: sl.color ?? colorForSublayerId(sl.id),
      }))
    } else if (md) {
      sublayers = vectorSublayersFromMetadata(md, null)
    } else {
      sublayers = []
    }
  }
  const bounds = meta.bounds ?? md?.bounds
  const minzoom = meta.minzoom ?? md?.minzoom
  const maxzoom = meta.maxzoom ?? md?.maxzoom
  const attribution = meta.attribution ?? md?.attribution
  const description = meta.description ?? md?.description
  return {
    provider: meta.provider,
    tileKind,
    archiveId: reg?.archiveId ?? '',
    token: reg?.token ?? '',
    urlTemplate: reg?.urlTemplate ?? '',
    format,
    tileSize: md?.tileSize ?? meta.tileSize ?? (tileKind === 'vector' ? 512 : 256),
    ...(bounds ? { bounds } : {}),
    ...(minzoom !== undefined ? { minzoom } : {}),
    ...(maxzoom !== undefined ? { maxzoom } : {}),
    scheme: 'xyz',
    title: meta.title ?? md?.name ?? name,
    ...(attribution ? { attribution } : {}),
    ...(description ? { description } : {}),
    opacity: meta.opacity ?? 1,
    ...(sublayers ? { sublayers } : {}),
    ...(meta.sourcePath ? { sourcePath: meta.sourcePath } : {}),
  }
}

/** 将外部引用（ZIP 包内或本地文件）经统一 formats 管道加载为 FeatureCollection。 / Load an external reference through the unified formats pipeline. */
async function loadExternalViaFormats(
  sourcePath: string,
  displayPath: string,
  fileName: string,
  opts: { ownsSource?: boolean } = {},
): Promise<FeatureCollection | null> {
  const engine = getDuckDb()
  const { inspect } = await inspectSource(engine, sourcePath, {
    persistPlan: false,
    fileName,
    displayPath,
    sourceKind: opts.ownsSource ? 'upload' : 'local',
  })
  if (inspect.kind !== 'vector-layers') return null
  const spatial = inspect.layers.filter((l) => l.spatial)
  const chosen = spatial.slice(0, inspect.threshold).map((l) => l.name)
  const loaded = await loadSelectedLayers(engine, {
    inspect,
    realPath: inspect.sourcePath,
    fileName: inspect.fileName,
    displayPath,
    ...(opts.ownsSource ? { ownsSource: true } : {}),
  }, { ...(chosen.length > 0 ? { layers: chosen } : {}) })
  const features: Feature[] = []
  try {
    for (const lr of loaded.layers) {
      if (lr.kind === 'vector') {
        features.push(...lr.data.geojson.features)
      }
    }
  } finally {
    for (const lr of loaded.layers) {
      if (lr.kind === 'vector' && lr.data.duckTable) {
        await engine.dropTable(lr.data.duckTable).catch(() => {})
      }
    }
  }
  return { type: 'FeatureCollection', features }
}

/** 从 ZIP 包内或本地目录加载外部引用的矢量/CSV 文件。 / Load externally referenced vector/CSV files from ZIP archive entries or local base directory. */
async function loadExternalLayerSource(
  sourcePath: string,
  zipFiles: Record<string, Uint8Array> | null,
  baseDir: string | undefined,
  amapKey: string,
  notices: string[],
  layerName: string,
): Promise<FeatureCollection | null> {
  const norm = sourcePath.replace(/\\/g, '/').replace(/^\.\//, '')
  if (zipFiles) {
    const entryKey = Object.keys(zipFiles).find((k) => k === norm || k.endsWith(`/${norm}`))
    if (entryKey && zipFiles[entryKey]) {
      const bytes = zipFiles[entryKey]!
      const ext = entryKey.toLowerCase().match(/\.(geojson|json|csv|shp|zip)$/)?.[1]
      if (ext === 'geojson' || ext === 'json') {
        return normalizeFC(JSON.parse(stripBom(strFromU8(bytes))) as never)
      }
      if (ext === 'csv') {
        const csvRes = await loadCsvTextAsync(strFromU8(bytes), { amapKey })
        return normalizeFC(csvRes.geojson as never)
      }
      if (ext === 'shp' || ext === 'zip') {
        return normalizeFC(await parseShapefileBuffer(Buffer.from(bytes), ext) as never)
      }
      // 其余空间格式（.gpkg / .fgb / .parquet / .kml / .gpx / .geojsonl 等）落临时文件后交统一 formats 管道，必要时回退 loadDataset / Write other spatial formats to a temp file and use the unified formats pipeline, falling back to loadDataset
      const tmp = await mkdtemp(join(tmpdir(), 'dsh-duckmap-rgispkg-'))
      try {
        const tmpFile = join(tmp, basename(entryKey))
        await writeFile(tmpFile, bytes)
        try {
          const viaFormats = await loadExternalViaFormats(tmpFile, entryKey, basename(entryKey), { ownsSource: false })
          if (viaFormats) return normalizeFC(viaFormats as never)
        } catch (fmtErr) {
          try {
            const ds = await loadDataset(tmpFile, { amapKey })
            return normalizeFC(ds.geojson as never)
          } catch {
            throw fmtErr
          }
        }
        const ds = await loadDataset(tmpFile, { amapKey })
        return normalizeFC(ds.geojson as never)
      } finally {
        await rm(tmp, { recursive: true, force: true }).catch(() => {})
      }
    }
  }
  if (baseDir) {
    const safePath = resolveSafeExternalPath(baseDir, sourcePath)
    if (!safePath) {
      notices.push(`图层「${layerName}」引用的外部路径「${sourcePath}」越出工程目录或不可达，已跳过外部读取`)
      return null
    }
    if (!existsSync(safePath)) {
      notices.push(`图层「${layerName}」引用的外部文件不存在：${sourcePath}`)
      return null
    }
    try {
      const viaFormats = await loadExternalViaFormats(safePath, sourcePath, basename(safePath), { ownsSource: false })
      if (viaFormats) return normalizeFC(viaFormats as never)
    } catch (fmtErr) {
      try {
        const ds = await loadDataset(safePath, { amapKey })
        return normalizeFC(ds.geojson as never)
      } catch {
        throw fmtErr
      }
    }
    const ds = await loadDataset(safePath, { amapKey })
    return normalizeFC(ds.geojson as never)
  }
  notices.push(`图层「${layerName}」为外部流式路径（${sourcePath}），请通过本地打开或 .rgispkg 离线包加载完整数据`)
  return null
}

/** 解析 .rgis / .rgisx / .rgispkg 内容为标准化的 DSH-DuckMap 导入结构。 / Parse .rgis / .rgisx / .rgispkg bytes or text into normalized DSH-DuckMap import structures. */
export async function parseRgisProject(
  input: Uint8Array | Buffer | string,
  opts: RgisImportOptions = {},
): Promise<ParsedRgisProject> {
  const rawBytes = typeof input === 'string' ? strToU8(input) : new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  if (rawBytes.byteLength > RGIS_MAX_BYTES) {
    throw new Error(`工程文件过大（超过 ${Math.round(RGIS_MAX_BYTES / 1024 / 1024)} MiB 上限）`)
  }

  let jsonText = ''
  let zipFiles: Record<string, Uint8Array> | null = null
  if (isZipBuffer(rawBytes)) {
    zipFiles = unzipSync(rawBytes)
    const rgisEntry = Object.keys(zipFiles).find((k) => /\.(rgis|rgisx)$/i.test(k) && !k.startsWith('__MACOSX/'))
    if (!rgisEntry || !zipFiles[rgisEntry]) {
      throw new Error('无效的 .rgispkg 离线包：压缩包内未找到 .rgis 工程文件')
    }
    jsonText = stripBom(strFromU8(zipFiles[rgisEntry]!))
  } else {
    jsonText = stripBom(typeof input === 'string' ? input : strFromU8(rawBytes))
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch (err) {
    throw new Error(`解析 .rgis JSON 失败：${err instanceof Error ? err.message : String(err)}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('无效的 .rgis 文件：根节点必须为 JSON 对象')
  }

  const doc = parsed as Record<string, unknown>
  checkRgisHeader(doc, opts.strictCapabilities !== false)

  const project = doc as unknown as RgisProjectDoc
  const maps = Array.isArray(project.maps) ? project.maps : []
  const notices: string[] = []
  let mapIdx = typeof project.active_map === 'number' && project.active_map >= 0 && project.active_map < maps.length
    ? project.active_map
    : 0
  if (typeof opts.mapName === 'string' && opts.mapName.trim()) {
    const found = maps.findIndex((m) => m?.name === opts.mapName!.trim())
    if (found >= 0) mapIdx = found
    else notices.push(`工程中未找到名为「${opts.mapName}」的地图，已改为加载当前激活地图`)
  } else if (typeof opts.mapIndex === 'number' && opts.mapIndex >= 0 && opts.mapIndex < maps.length) {
    mapIdx = opts.mapIndex
  }
  if (maps.length > 1) {
    notices.push(`工程包含 ${maps.length} 张地图，本次加载「${maps[mapIdx]?.name || `Map ${mapIdx + 1}`}」`)
  }

  const targetMap = maps[mapIdx] ?? { name: 'Map', layers: [] }
  const rgisLayers = Array.isArray(targetMap.layers) ? targetMap.layers : []
  // 关键：RustGIS index 0 在最顶层；DSH-DuckMap 数组末尾在最顶层，因此反转顺序！ / Crucial: RustGIS index 0 is topmost while DSH-DuckMap array end is topmost, so reverse the order!
  const orderedLayers = [...rgisLayers].reverse()
  const outLayers: ParsedRgisLayer[] = []

  for (let i = 0; i < orderedLayers.length; i++) {
    const rl = orderedLayers[i]
    if (!rl || typeof rl !== 'object') continue
    const layerName = (typeof rl.name === 'string' && rl.name.trim()) ? rl.name.trim() : `图层 ${i + 1}`
    const ds = rl.dataset
    const crs = ds?.held_in ?? ds?.crs ?? null
    const externalPath =
      (typeof rl.source === 'string' ? rl.source : rl.source && typeof rl.source === 'object' ? rl.source.path : undefined)
      ?? (typeof ds?.source === 'string' ? ds.source : undefined)

    // 本地离线瓦片图层：只恢复持久化元数据与来源路径（不含令牌），materialize 时重新签发令牌 / Local offline tile layer: restore persisted metadata + source path (no token); token re-issued in materialize
    const tileMeta = parseRgisTilePersisted((rl as unknown as { dsh_tile?: unknown }).dsh_tile)
    if (tileMeta) {
      if (typeof tileMeta.sourcePath === 'string' && !isAbsolute(tileMeta.sourcePath) && opts.baseDir) {
        const resolvedTilePath = resolveSafeExternalPath(opts.baseDir, tileMeta.sourcePath)
        if (resolvedTilePath) tileMeta.sourcePath = resolvedTilePath
      }
      const tileColor = tileMeta.sublayers?.find((sl) => sl.color)?.color ?? RESULT_COLORS[outLayers.length % RESULT_COLORS.length]!
      outLayers.push({
        name: layerName,
        geojson: { type: 'FeatureCollection', features: [] },
        visible: rl.visible !== false,
        color: tileColor,
        tile: tileMeta,
        ...(rl.dsh_zoom_range && typeof rl.dsh_zoom_range === 'object' ? { zoomRange: rl.dsh_zoom_range } : {}),
        ...(typeof rl.dsh_opacity === 'number' && Number.isFinite(rl.dsh_opacity)
          ? { opacity: Math.max(0.05, Math.min(1, rl.dsh_opacity)) }
          : {}),
        ...(rl.selectable === false ? { selectable: false } : {}),
        ...(rl.dsh_show_legend === false ? { showLegend: false } : {}),
      })
      continue
    }

    let fc: FeatureCollection = { type: 'FeatureCollection', features: [] }
    const rawFeats = Array.isArray(ds?.features) ? ds.features : []
    if (rawFeats.length > 0) {
      if (!isLonLatCrs(crs) && !isMercatorCrs(crs)) {
        notices.push(`图层「${layerName}」声明了自定义投影坐标（${JSON.stringify(crs)}），未配置重投影参数，坐标已原样保留`)
      }
      const fields = Array.isArray(ds.fields) ? ds.fields : []
      const features: Feature[] = []
      for (const rf of rawFeats) {
        if (!rf || typeof rf !== 'object') continue
        const geom = rgisGeometryToGeoJson(rf.geometry, crs)
        if (!geom) continue
        const properties: Record<string, unknown> = {}
        const attrs = Array.isArray(rf.attrs) ? rf.attrs : []
        for (let fi = 0; fi < fields.length; fi++) {
          const fname = fields[fi]?.name
          if (!fname) continue
          properties[fname] = rgisValueToJs(attrs[fi])
        }
        features.push({
          type: 'Feature',
          ...(rf.id != null ? { id: rf.id } : {}),
          geometry: geom,
          properties,
        })
      }
      fc = { type: 'FeatureCollection', features }
    } else if (externalPath) {
      const extFc = await loadExternalLayerSource(
        externalPath,
        zipFiles,
        opts.baseDir,
        opts.amapKey ?? '',
        notices,
        layerName,
      )
      if (extFc) fc = extFc
    }

    if (fc.features.length === 0 && !externalPath) continue
    const geomType: RgisGeometryType = ds?.geometry_type ?? 'Point'
    const style = applyRgisRenderer(rl.renderer, geomType, fc, i, notices, layerName)
    const visualStyle = extractRgisVisualStyle(rl, style)
    const chartSymbol = rl.dsh_chart ? sanitizeChartSymbol(rl.dsh_chart) ?? undefined : undefined
    outLayers.push({
      name: layerName,
      geojson: fc,
      visible: rl.visible !== false,
      ...style,
      ...(visualStyle ? { visualStyle } : {}),
      ...(chartSymbol ? { chartSymbol } : {}),
      ...(rl.selectable === false ? { selectable: false } : {}),
      ...(rl.dsh_show_legend === false ? { showLegend: false } : {}),
      ...(rl.dsh_zoom_range && typeof rl.dsh_zoom_range === 'object' ? { zoomRange: rl.dsh_zoom_range } : {}),
      ...(typeof rl.dsh_where === 'string' && rl.dsh_where.trim() ? { where: rl.dsh_where } : {}),
      ...(() => { const reload = rgisReloadOf(rl.dsh_reload); return reload ? { reload } : {} })(),
      ...(typeof rl.dsh_opacity === 'number' && Number.isFinite(rl.dsh_opacity)
        ? { opacity: Math.max(0.05, Math.min(1, rl.dsh_opacity)) }
        : {}),
      ...(typeof rl.dsh_cluster === 'boolean' ? { cluster: rl.dsh_cluster } : {}),
      ...(typeof rl.dsh_cluster_tolerance === 'number' && Number.isFinite(rl.dsh_cluster_tolerance) && rl.dsh_cluster_tolerance > 0
        ? { clusterTolerance: Math.max(1, Math.min(10_000, Math.round(rl.dsh_cluster_tolerance))) }
        : {}),
    })
  }

  // 解析叠加瓦片服务（过滤非法/无 URL 条目） / Parse overlay tile services (filter out invalid/URL-less entries)
  const overlayServices: Omit<OverlayService, 'id'>[] = []
  const rgisTiles = Array.isArray(targetMap.tiles) ? targetMap.tiles : []
  for (const tile of rgisTiles) {
    if (!tile || typeof tile.url !== 'string' || !/^https?:\/\//i.test(tile.url.trim())) continue
    const rawKind = (tile.kind ?? 'raster').toLowerCase()
    const kind: OverlayService['kind'] = rawKind === 'wms' ? 'wms' : rawKind === 'wmts' ? 'wmts' : 'xyz'
    overlayServices.push({
      name: (typeof tile.name === 'string' && tile.name.trim()) ? tile.name.trim() : 'RustGIS Tile',
      kind,
      url: tile.url.trim(),
      ...(typeof tile.tile_size === 'number' && tile.tile_size >= 128 && tile.tile_size <= 512
        ? { tileSize: tile.tile_size }
        : {}),
      visible: tile.visible !== false,
    })
  }

  // 独立无几何表提示 / Add notice for standalone geometryless attribute tables
  const tables = Array.isArray(project.tables) ? project.tables : []
  if (tables.length > 0) {
    notices.push(`工程含 ${tables.length} 张独立属性表（tables），无空间几何未直接绘制到地图`)
  }

  // 相机转换 / Convert camera to map navigation viewport
  const navigate = cameraToNavigate(targetMap.camera, targetMap.projection)

  // DSH 扩展元数据（RustGIS 忽略；缺失/损坏时按无处理） / DSH extended metadata (ignored by RustGIS; treated as absent if missing/malformed)
  const metaRaw = (project as unknown as Record<string, unknown>).metadata
  const dshRaw = metaRaw && typeof metaRaw === 'object' ? (metaRaw as { dsh?: unknown }).dsh : undefined
  let dsh: RgisDshMetadata | undefined
  let basemap: RgisBasemapMeta | undefined
  if (dshRaw && typeof dshRaw === 'object') {
    const m = dshRaw as Record<string, unknown>
    if (m.basemap && typeof m.basemap === 'object' && !Array.isArray(m.basemap)) {
      const bm = m.basemap as Record<string, unknown>
      if (typeof bm.id === 'string' && bm.id.trim()) {
        basemap = buildRgisBasemapMeta({
          id: bm.id.trim(),
          ...(typeof bm.name === 'string' && bm.name.trim() ? { name: bm.name.trim() } : {}),
          ...(bm.kind === 'raster' || bm.kind === 'style' ? { kind: bm.kind } : {}),
          ...(typeof bm.url === 'string' && bm.url.trim() ? { url: bm.url.trim() } : {}),
          ...(typeof bm.labelUrl === 'string' && bm.labelUrl.trim() ? { labelUrl: bm.labelUrl.trim() } : {}),
          ...(bm.crs === 'GCJ02' || bm.crs === 'WGS84' ? { crs: bm.crs } : {}),
          ...(typeof bm.tileSize === 'number' && Number.isFinite(bm.tileSize) ? { tileSize: bm.tileSize } : {}),
        })
      }
    }
    let layerGroups: RgisLayerGroupMeta[] | undefined
    if (Array.isArray(m.layerGroups)) {
      const parsedGroups: RgisLayerGroupMeta[] = []
      for (const item of m.layerGroups) {
        if (!item || typeof item !== 'object') continue
        const g = item as Record<string, unknown>
        const id = typeof g.id === 'string' && g.id.trim() ? g.id.trim() : ''
        const name = typeof g.name === 'string' && g.name.trim() ? g.name.trim() : ''
        const layerNames = Array.isArray(g.layerNames)
          ? g.layerNames.filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
          : []
        if (id && name) {
          parsedGroups.push({ id, name, collapsed: g.collapsed === true, layerNames })
        }
      }
      if (parsedGroups.length > 0) layerGroups = parsedGroups
    }
    dsh = {
      ...(typeof m.savedAt === 'string' ? { savedAt: m.savedAt } : {}),
      ...(typeof m.sessionId === 'string' ? { sessionId: m.sessionId } : {}),
      ...(typeof m.sessionName === 'string' ? { sessionName: m.sessionName } : {}),
      ...(typeof m.app === 'string' ? { app: m.app } : {}),
      ...(typeof m.appVersion === 'string' ? { appVersion: m.appVersion } : {}),
      ...(basemap ? { basemap } : {}),
      ...(layerGroups ? { layerGroups } : {}),
    }
  }

  return {
    projectName: (typeof project.name === 'string' && project.name.trim()) ? project.name.trim() : 'RustGIS Project',
    mapName: (typeof targetMap.name === 'string' && targetMap.name.trim()) ? targetMap.name.trim() : 'Map',
    format: typeof project.format === 'number' ? project.format : 1,
    layers: outLayers,
    overlayServices,
    navigate,
    tableCount: tables.length,
    notices,
    ...(dsh === undefined ? {} : { dsh }),
    ...(basemap === undefined ? {} : { basemap }),
  }
}

// ---- 导出（DSH-DuckMap WebgisState → .rgis / .rgispkg） / Export (DSH-DuckMap WebgisState → .rgis / .rgispkg) ----

/**
 * 是否需要自动升级为 .rgispkg 离线包：
 * 当会话内存在未物化（materialized === false）且总行数超过 10 万的 DuckDB 大图层时返回 true。
 * Whether to auto-upgrade export format to a .rgispkg offline package:
 * returns true when any unmaterialized DuckDB layer exceeds 100k total rows.
 */
export function shouldExportAsRgisPkg(layers: readonly GisLayer[]): boolean {
  return layers.some((l) => l.materialized === false && (l.totalCount ?? l.featureCount) > RGIS_EMBED_LIMIT)
}

export interface RgisExportOptions {
  projectName?: string
  mapName?: string
  /**
   * 导出格式： / Export format:
   * - `auto`：存在 >10 万行未物化 DuckDB 大图层时自动升级 `.rgispkg`，否则输出单文件 `.rgis`； / Auto-upgrade to `.rgispkg` if >100k-row unmaterialized DuckDB layers exist, else single `.rgis`;
   * - `rgis`：单文件 `.rgis` JSON； / Single-file `.rgis` JSON;
   * - `rgispkg`：RustGIS 离线工程包（ZIP 容器）； / RustGIS offline project package (ZIP container);
   * - `zip`：便携式工程压缩包（在工作目录 `temp/` 下组装 `data/` 全部图层数据文件 + `<name>.rgis` 后打包 `.zip`）。 / Portable project ZIP assembling `data/` layer files + `<name>.rgis` under `temp/`.
   */
  format?: 'auto' | 'rgis' | 'rgispkg' | 'zip' | 'workspace'
  /** 外部数据子目录名（缺省 'data'；保存到工作目录时为 '<项目名>_data'）。 / External data subdirectory name (defaults to 'data'). */
  dataDirName?: string
  /** 会话工作目录（`format='zip'` 时在其下 `temp/` 临时目录组装 `data/` 与 `.rgis`，打包后自动清理）。 / Session working directory (for staging `temp/` during `format='zip'` export). */
  workDir?: string
  /** 客户端当前地图视口（优先级高于图层合围推算）。 / Current client map viewport (takes precedence over layer union bbox). */
  viewport?: { lng: number; lat: number; zoom?: number } | null
  /** 需要写入 map.tiles 的自定义叠加服务列表（自动脱敏密钥）。 / Custom overlay services written to map.tiles (credentials auto-sanitized). */
  overlayServices?: OverlayService[]
  /** 可选传入 DuckDB 引擎（便于测试与物化）。 / Optional DuckDB engine instance (for testing and layer materialization). */
  duckEngine?: DuckDbEngine
  /** 保存来源会话（写入 metadata.dsh）。 / Origin session info written to metadata.dsh. */
  session?: { id?: string; name?: string }
  /**
   * 写入 metadata.dsh.basemap 的底图规格： / Basemap spec written to metadata.dsh.basemap:
   * - 传入对象时优先使用； / Use provided object if given;
   * - 省略（undefined）时读取 `state.basemap`，若仍为空则默认写入 `default` 底图； / Fallback to `state.basemap` or `'default'` when undefined;
   * - 显式传 `null` 时不写入底图字段。 / Omit basemap metadata when explicitly `null`.
   */
  basemap?: RgisBasemapMeta | SessionBasemapSpec | null
  /** 宿主配置的默认底图瓦片 URL（用于解析 `id === 'default'` 的实际瓦片模板与坐标系）。 / Host-configured default base tile URL (for resolving `id === 'default'` template & CRS). */
  baseTileUrl?: string
  /** 保存时间（测试可注入；缺省为当前时间）。 / Save timestamp (injectable for tests; defaults to current time). */
  now?: Date
}

/** 由工程元数据构造「引用原会话」预填提示；同会话或未知来源返回 null。 / Build a pre-filled "reference origin session" prompt from project metadata; returns null for same or unknown session. */
export function buildSessionReferencePrompt(
  origin: RgisDshMetadata | undefined,
  currentSessionId: string | undefined,
  seq: number,
): { seq: number; text: string; sessionId: string } | null {
  if (!origin?.sessionId || origin.sessionId === currentSessionId) return null
  const b64 = Buffer.from(origin.sessionId, 'utf8').toString('base64url')
  const label = (origin.sessionName?.trim() || origin.sessionId).replace(/[[\]]/g, ' ')
  return {
    seq,
    text: `@[${label}](dsh-session:${b64}) 原会话参考背景和地图数据已加载，请继续吧`,
    sessionId: origin.sessionId,
  }
}

export interface SerializedRgisProject {
  format: 'rgis' | 'rgispkg' | 'zip' | 'workspace'
  projectName: string
  rgisJson: string
  pkgBytes?: Uint8Array
  /** 随工程导出的外部数据文件字节表（仅 `format='workspace'` 时返回供直接落盘）。 / External data file byte map exported with project (returned for direct disk write when `format='workspace'`). */
  dataEntries?: Record<string, Uint8Array>
  /** 随工程打包/落盘的数据文件相对路径清单（`data/...` 或 `<项目名>_data/...`）。 / Relative paths of data files packaged or written alongside the project. */
  dataFiles?: string[]
  layerCount: number
  tableCount: number
  notices: string[]
}

export interface SavedWorkspaceRgisProject {
  projectName: string
  /** 单文件夹目录名（`<safeProject>_duckmap`）。 / Self-contained folder name (`<safeProject>_duckmap`). */
  projectDirName: string
  /** 单文件夹完整路径（`<workDir>/<safeProject>_duckmap`）。 / Full path to the self-contained project folder. */
  projectDir: string
  rgisFileName: string
  dataDirName: string
  rgisPath: string
  dataDir: string
  dataFiles: string[]
  layerCount: number
  tableCount: number
  notices: string[]
  message: string
}

/** 从 DuckDB 内存表全量物化为 FeatureCollection（仅用于 ≤ 10 万行表）。 / Materialize full FeatureCollection from an in-memory DuckDB table (only for tables ≤ 100k rows). */
async function materializeDuckLayer(layer: GisLayer, engine: DuckDbEngine): Promise<FeatureCollection | null> {
  if (!layer.duckTable) return null
  try {
    if (layer.duckCoords) {
      const rows = await engine.run(`SELECT * FROM ${layer.duckTable}`)
      return rowsToGeoJSON(rows, layer.duckCoords.lon, layer.duckCoords.lat)
    }
    if (layer.duckGeom) {
      const desc = await engine.describe(layer.duckTable)
      const attrCols = desc
        .map((c) => c.name)
        .filter((c) => c !== layer.duckGeom!.column && c !== DUCK_RID)
      const gExpr = buildGeomExpr(layer.duckGeom.column, layer.duckGeom.format, layer.duckGeom.sourceCrs)
      const selectCols = [...attrCols.map(quoteIdent), `ST_AsGeoJSON(${gExpr}) AS __geometry`].join(', ')
      const rows = await engine.run(`SELECT ${selectCols} FROM ${layer.duckTable}`)
      return geometryRowsToGeoJSON(rows, attrCols)
    }
  } catch {
    return null
  }
  return null
}

/** 将超 10 万行 DuckDB 大表导出为 ZIP 包内文件字节（优先 CSV，几何表用 GeoJSON）。 / Export >100k-row DuckDB table as archive entry bytes (CSV for coord tables, GeoJSON for geometry tables). */
async function exportBigDuckLayerBytes(
  layer: GisLayer,
  engine: DuckDbEngine,
  safeBase: string,
): Promise<{ relPath: string; bytes: Uint8Array } | null> {
  if (!layer.duckTable) return null
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-duckmap-pkg-export-'))
  try {
    if (layer.duckCoords) {
      const desc = await engine.describe(layer.duckTable)
      const cols = desc.map((c) => c.name).filter((c) => c !== DUCK_RID).map(quoteIdent).join(', ')
      const outPath = join(tmp, `${safeBase}.csv`).replace(/\\/g, '/')
      await engine.exec(`COPY (SELECT ${cols} FROM ${layer.duckTable}) TO '${outPath.replace(/'/g, "''")}' (HEADER, DELIMITER ',')`)
      const buf = await readFile(outPath)
      return { relPath: `data/${safeBase}.csv`, bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) }
    }
    if (layer.duckGeom) {
      const outPath = join(tmp, `${safeBase}.geojson`).replace(/\\/g, '/')
      const desc = await engine.describe(layer.duckTable)
      const attrCols = desc.map((c) => c.name).filter((c) => c !== layer.duckGeom!.column && c !== DUCK_RID)
      const gExpr = buildGeomExpr(layer.duckGeom.column, layer.duckGeom.format, layer.duckGeom.sourceCrs)
      const selectCols = [...attrCols.map(quoteIdent), `${gExpr} AS geom`].join(', ')
      await engine.exec(
        `COPY (SELECT ${selectCols} FROM ${layer.duckTable}) TO '${outPath.replace(/'/g, "''")}' WITH (FORMAT GDAL, DRIVER 'GeoJSON')`,
      )
      const buf = await readFile(outPath)
      return { relPath: `data/${safeBase}.geojson`, bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) }
    }
  } catch {
    return null
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {})
  }
  return null
}

function layerToRgisRenderer(
  layer: GisLayer,
  geomType: RgisGeometryType,
  features: Feature[],
): RgisRenderer {
  const th = layer.thematic
  if (th) {
    if (th.method === 'category' && Array.isArray(th.categories) && th.categories.length > 0) {
      const classes: Array<[string, RgisSymbol]> = th.categories.map((cat, idx) => [
        cat,
        makeRgisSymbol(geomType, th.colors[idx] ?? layer.color, undefined, layer.pointRadius, layer.pointStrokeWidth),
      ])
      return {
        Unique: {
          field: th.field,
          classes,
          other: makeRgisSymbol(geomType, NO_DATA_COLOR, undefined, layer.pointRadius, layer.pointStrokeWidth),
          ramp: toRgisRamp(th.ramp, 'Aurora'),
        },
      }
    }
    if (th.colors.length > 0) {
      const vals = features
        .map((f) => numericValue(f.properties?.[th.field]))
        .filter(Number.isFinite)
      const minVal = vals.length > 0 ? Math.min(...vals) : (th.breaks[0] ?? 0)
      const maxVal = vals.length > 0
        ? Math.max(...vals)
        : (th.breaks.length > 0 ? th.breaks[th.breaks.length - 1]! : minVal)
      // DSH-DuckMap 有 k-1 个分界点，RustGIS Graduated 需要 k 个每级上界 / DSH-DuckMap stores k-1 break points; RustGIS Graduated expects k per-class upper bounds
      const rgisBreaks = [...th.breaks, Math.max(maxVal, th.breaks[th.breaks.length - 1] ?? maxVal)]
      const symbols = th.colors.map((c) =>
        makeRgisSymbol(geomType, c, undefined, layer.pointRadius, layer.pointStrokeWidth),
      )
      return {
        Graduated: {
          field: th.field,
          breaks: rgisBreaks.slice(0, symbols.length),
          symbols,
          ramp: toRgisRamp(th.ramp, 'Ember'),
          method: METHOD_TO_RGIS[th.method] ?? 'NaturalBreaks',
          min: minVal,
          classes: symbols.length,
        },
      }
    }
  }
  const vs = layer.visualStyle
  const fillHex = vs?.fillColor ?? layer.fillColor ?? layer.color
  const strokeHex = vs?.strokeColor ?? (layer.fillColor ? layer.color : undefined)
  const strokeWidth = vs?.strokeWidth ?? layer.pointStrokeWidth
  const fillAlpha = vs ? Math.round(vs.fillOpacity * 255) : undefined
  const strokeAlpha = vs && vs.showBorder === false ? 0 : 255
  return {
    Single: makeRgisSymbol(geomType, fillHex, strokeHex, layer.pointRadius, strokeWidth, fillAlpha, strokeAlpha),
  }
}

/** 聚合显示扩展字段：cluster 开关 + 重合值（未开启且未配置过重合值时不写，导入端按重合点检测取默认）。 / Clustering extension fields: cluster toggle + tolerance (omitted if disabled and unconfigured). */
function buildRgisClusterExtras(layer: GisLayer): Pick<RgisLayer, 'dsh_cluster' | 'dsh_cluster_tolerance'> {
  if (!layer.cluster && !layer.clusterTolerance) return {}
  return {
    dsh_cluster: layer.cluster,
    ...(layer.clusterTolerance ? { dsh_cluster_tolerance: layer.clusterTolerance } : {}),
  }
}

/** 将图层 visualStyle / chartSymbol 映射为 RustGIS 标准 labels 对象、transparency（0..100）及扩展字段。 / Map layer visualStyle / chartSymbol to standard RustGIS labels, transparency (0..100), and DSH extension fields. */
function buildRgisLayerVisualExtras(layer: GisLayer): Pick<RgisLayer, 'transparency' | 'labels' | 'dsh_style' | 'dsh_chart'> {
  const vs = layer.visualStyle
  const cs = layer.chartSymbol
  if (!vs && !cs) return { transparency: 0 }
  const transparency = vs ? Math.max(0, Math.min(100, Math.round((1 - vs.fillOpacity) * 100))) : 0
  const labels = vs && vs.showLabels && vs.labelField
    ? {
        enabled: true,
        field: vs.labelField,
        size: labelSizePx(vs.labelSize),
        color: hexToRgba(vs.labelColor, 255),
        halo: true,
        bold: false,
        min_scale: null,
        max_scale: null,
        closest: null,
        farthest: null,
        placement: 'Auto',
      }
    : undefined
  return {
    transparency,
    ...(labels ? { labels } : {}),
    ...(vs ? { dsh_style: vs } : {}),
    ...(cs ? { dsh_chart: cs } : {}),
  }
}

/** 从 RustGIS 图层（dsh_style 或标准 transparency / labels / Single 符号）还原 DuckMap visualStyle。 / Restore DuckMap visualStyle from a RustGIS layer (via dsh_style or standard transparency / labels / Single symbol). */
function extractRgisVisualStyle(
  rl: RgisLayer,
  style: Pick<ParsedRgisLayer, 'color' | 'fillColor' | 'pointStrokeWidth'>,
): LayerVisualStyle | undefined {
  if (rl.dsh_style && typeof rl.dsh_style === 'object') {
    const clean = sanitizeVisualStyle(rl.dsh_style, {
      strokeColor: style.color,
      fillColor: style.fillColor ?? style.color,
      strokeWidth: style.pointStrokeWidth,
    })
    if (clean) return clean
  }
  const labelsRaw = rl.labels && typeof rl.labels === 'object' ? rl.labels : null
  const labelsEnabled = labelsRaw?.enabled === true
  const hasTransparency = typeof rl.transparency === 'number' && Number.isFinite(rl.transparency) && rl.transparency > 0
  const singleSym = rl.renderer && typeof rl.renderer === 'object' && 'Single' in rl.renderer ? rl.renderer.Single : undefined
  const strokeHidden = Array.isArray(singleSym?.stroke) && Number(singleSym.stroke[3] ?? 255) === 0
  if (!labelsEnabled && !hasTransparency && !strokeHidden) return undefined

  const base = defaultVisualStyle({
    strokeColor: singleSym ? rgbaToHex(singleSym.stroke, style.color) : style.color,
    fillColor: style.fillColor ?? style.color,
    strokeWidth: style.pointStrokeWidth,
  })
  const fillOpacity = hasTransparency
    ? Math.max(0, Math.min(1, Number((1 - rl.transparency! / 100).toFixed(2))))
    : Array.isArray(singleSym?.fill) && Number.isFinite(singleSym.fill[3])
      ? Math.max(0, Math.min(1, Number((singleSym.fill[3]! / 255).toFixed(2))))
      : base.fillOpacity
  const labelField = typeof labelsRaw?.field === 'string' && labelsRaw.field.trim() ? labelsRaw.field.trim() : undefined
  const labelSize = typeof labelsRaw?.size === 'number' ? labelSizeFromPx(labelsRaw.size) : base.labelSize
  const labelColor = labelsRaw?.color ? rgbaToHex(labelsRaw.color, base.labelColor) : base.labelColor
  const labelHaloColor = labelsRaw?.halo_color ? rgbaToHex(labelsRaw.halo_color, base.labelHaloColor ?? '#ffffff') : base.labelHaloColor
  return {
    ...base,
    presetId: 'custom',
    showBorder: !strokeHidden,
    showLabels: labelsEnabled,
    labelSize,
    ...(labelField ? { labelField } : {}),
    fillOpacity,
    labelColor,
    labelHaloColor,
  }
}

function buildRgisDataset(name: string, family: RgisGeometryType, features: Feature[]): RgisDataset {
  const fields = inferFields(features)
  const rgisFeatures: RgisFeature[] = features.map((f, idx) => {
    const conv = geoJsonToRgisGeometry(f.geometry)
    const attrs = fields.map((fld) => jsToRgisValue(f.properties?.[fld.name], fld.ty))
    const rawId = typeof f.id === 'number' && Number.isInteger(f.id) && f.id >= 0 ? f.id : idx + 1
    return {
      id: rawId,
      ...(conv.geometry ? { geometry: conv.geometry } : {}),
      attrs,
    }
  })
  return {
    name,
    geometry_type: family,
    fields,
    features: rgisFeatures,
    crs: 'LonLat',
  }
}

function unionBboxes(layers: readonly GisLayer[]): BBox | null {
  let w = Infinity
  let s = Infinity
  let e = -Infinity
  let n = -Infinity
  let any = false
  for (const l of layers) {
    const bb = l.bbox ?? (l.geojson.features.length > 0 ? turfBbox(l.geojson) : null)
    if (!bb || bb.length < 4 || !bb.slice(0, 4).every(Number.isFinite)) continue
    if (bb[0] < w) w = bb[0]
    if (bb[1] < s) s = bb[1]
    if (bb[2] > e) e = bb[2]
    if (bb[3] > n) n = bb[3]
    any = true
  }
  return any ? [w, s, e, n] : null
}

function sanitizeFileSegment(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '')
  return cleaned.slice(0, 64) || fallback
}

/** 将当前 DSH-DuckMap 会话状态序列化为符合 RustGIS Format 2 的 .rgis JSON（或 .rgispkg / 便携式 .zip 压缩包）。 / Serialize current DSH-DuckMap session state to RustGIS Format 2 .rgis JSON (or .rgispkg / portable .zip archive). */
export async function serializeRgisProject(
  state: Pick<WebgisState, 'layers' | 'navigate'> & { basemap?: SessionBasemapSpec | null; layerGroups?: WebgisState['layerGroups'] },
  opts: RgisExportOptions = {},
): Promise<SerializedRgisProject> {
  const projectName = (opts.projectName ?? '').trim() || 'DuckMap Project'
  const mapName = (opts.mapName ?? '').trim() || 'Map'
  const requestedFormat = opts.format ?? 'auto'
  const effectiveFormat: 'rgis' | 'rgispkg' | 'zip' | 'workspace' = requestedFormat === 'auto'
    ? (shouldExportAsRgisPkg(state.layers) ? 'rgispkg' : 'rgis')
    : requestedFormat
  const isArchive = effectiveFormat === 'rgispkg' || effectiveFormat === 'zip' || effectiveFormat === 'workspace'
  const emitAllDataFiles = effectiveFormat === 'zip' || effectiveFormat === 'workspace'
  const dataPrefix = sanitizeFileSegment(opts.dataDirName ?? 'data', 'data')

  const notices: string[] = []
  const pkgEntries: Record<string, Uint8Array> = {}
  const usedDataNames = new Set<string>()
  const allocDataRelPath = (baseHint: string, ext: string): string => {
    const cleanBase = sanitizeFileSegment(baseHint, 'layer')
    let candidate = `${dataPrefix}/${cleanBase}.${ext}`
    let seq = 2
    while (usedDataNames.has(candidate.toLowerCase())) {
      candidate = `${dataPrefix}/${cleanBase}_${seq++}.${ext}`
    }
    usedDataNames.add(candidate.toLowerCase())
    return candidate
  }

  const rgisLayers: RgisLayer[] = []
  const tables: RgisTable[] = []
  let nextLayerId = 1
  let nextTableId = 1

  // 关键：DSH-DuckMap 数组末尾在最顶层；RustGIS index 0 在最顶层，因此反转顺序！ / Crucial: DSH-DuckMap array end is topmost while RustGIS index 0 is topmost, so reverse the order!
  const topToBottom = [...state.layers].reverse()
  const engine = opts.duckEngine ?? (topToBottom.some((l) => l.duckTable) ? getDuckDb() : null)

  for (const layer of topToBottom) {
    // 本地离线瓦片图层：只序列化元数据与 sourcePath（绝不含 token/archiveId/urlTemplate）；归档包不内嵌瓦片文件 / Local offline tile layer: serialize metadata + sourcePath only (never token/archiveId/urlTemplate); archives do not embed tile files
    if (layer.mode === 'tile' && layer.tile) {
      const t = layer.tile
      const persisted: RgisTilePersisted = {
        provider: t.provider,
        tileKind: t.tileKind,
        format: t.format,
        ...(Number.isFinite(t.tileSize) ? { tileSize: t.tileSize } : {}),
        ...(t.bounds ? { bounds: [t.bounds[0], t.bounds[1], t.bounds[2], t.bounds[3]] } : {}),
        ...(t.minzoom !== undefined ? { minzoom: t.minzoom } : {}),
        ...(t.maxzoom !== undefined ? { maxzoom: t.maxzoom } : {}),
        ...(t.title ? { title: t.title } : {}),
        ...(t.attribution ? { attribution: t.attribution } : {}),
        ...(t.description ? { description: t.description } : {}),
        ...(t.opacity !== undefined ? { opacity: t.opacity } : {}),
        ...(t.sublayers && t.sublayers.length > 0
          ? {
              sublayers: t.sublayers.map((sl) => ({
                id: sl.id,
                geometryType: sl.geometryType,
                visible: sl.visible !== false,
                ...(sl.label ? { label: sl.label } : {}),
                ...(sl.fields && sl.fields.length > 0 ? { fields: [...sl.fields] } : {}),
                ...(sl.color ? { color: sl.color } : {}),
                ...(sl.opacity !== undefined ? { opacity: sl.opacity } : {}),
                ...(sl.minzoom !== undefined ? { minzoom: sl.minzoom } : {}),
                ...(sl.maxzoom !== undefined ? { maxzoom: sl.maxzoom } : {}),
              })),
            }
          : {}),
        ...(t.sourcePath ? { sourcePath: t.sourcePath } : {}),
        ...(layer.sourceGroup
          ? { sourceGroup: { id: layer.sourceGroup.id, fileName: layer.sourceGroup.fileName, format: layer.sourceGroup.format } }
          : {}),
      }
      if (!persisted.sourcePath) {
        notices.push(`瓦片图层「${layer.name}」未记录本地来源路径，重开工程后无法自动重连，请重新加载源文件`)
      } else if (isArchive) {
        notices.push(`瓦片图层「${layer.name}」未内嵌瓦片归档（MBTiles/PMTiles 体积较大），已记录来源路径「${persisted.sourcePath}」，重开时需本机该路径有效`)
      }
      const tileRenderer: RgisRenderer = {
        Single: {
          fill: [59, 130, 246, 255],
          stroke: [255, 255, 255, 255],
          stroke_width: 1,
          size: 6,
          marker: 'circle',
        },
      }
      rgisLayers.push({
        id: nextLayerId++,
        name: layer.name,
        visible: layer.visible,
        dataset: {
          name: layer.name,
          geometry_type: 'None',
          fields: [],
          features: [],
          crs: 'LonLat',
          source: persisted.sourcePath ?? null,
        },
        renderer: tileRenderer,
        expanded: true,
        selectable: layer.selectable !== false,
        graphics: false,
        blend: 'Normal',
        priority: 0,
        geometry_rev: 0,
        ...(layer.showLegend === false ? { dsh_show_legend: false } : {}),
        ...(layer.zoomRange ? { dsh_zoom_range: layer.zoomRange } : {}),
        ...(t.opacity != null && t.opacity < 1 ? { dsh_opacity: t.opacity } : {}),
        dsh_tile: persisted,
      })
      continue
    }
    const totalRows = layer.totalCount ?? layer.featureCount
    const isUnmaterializedBig = layer.materialized === false && totalRows > RGIS_EMBED_LIMIT && !!layer.duckTable

    // 情况 1：>10 万行未物化 DuckDB 大图层 + 归档模式（.rgispkg / .zip）→ 导出包内 data/ 数据文件并相对路径引用 / Case 1: >100k-row unmaterialized DuckDB layer in archive mode → export to data/ inside package and reference by relative path
    if (isUnmaterializedBig && isArchive && engine) {
      const safeBase = sanitizeFileSegment(`${layer.id}_${layer.name}`, layer.id)
      const exported = await exportBigDuckLayerBytes(layer, engine, safeBase)
      if (exported) {
        const ext = exported.relPath.endsWith('.csv') ? 'csv' : 'geojson'
        const relPath = allocDataRelPath(layer.name || safeBase, ext)
        pkgEntries[relPath] = exported.bytes
        const familyHint: RgisGeometryType = layer.geometryTypes.some((g) => g.includes('Polygon'))
          ? 'Polygon'
          : layer.geometryTypes.some((g) => g.includes('Line'))
            ? 'Polyline'
            : 'Point'
        rgisLayers.push({
          id: nextLayerId++,
          name: layer.name,
          visible: layer.visible,
          dataset: {
            name: layer.name,
            geometry_type: familyHint,
            fields: [],
            features: [],
            crs: 'LonLat',
            source: relPath,
          },
          renderer: layerToRgisRenderer(layer, familyHint, layer.geojson.features),
          ...buildRgisLayerVisualExtras(layer),
          expanded: true,
          selectable: layer.selectable !== false,
          graphics: false,
          blend: 'Normal',
          priority: 0,
          geometry_rev: 0,
          ...(layer.showLegend === false ? { dsh_show_legend: false } : {}),
          ...(layer.zoomRange ? { dsh_zoom_range: layer.zoomRange } : {}),
          ...(layer.where ? { dsh_where: layer.where } : {}),
          ...(layer.reload ? { dsh_reload: layer.reload } : {}),
          ...(layer.opacity != null && layer.opacity < 1 ? { dsh_opacity: layer.opacity } : {}),
          ...buildRgisClusterExtras(layer),
        })
        notices.push(`大图层「${layer.name}」（${totalRows} 行）已完整打包至 ${relPath}`)
        continue
      }
      notices.push(`大图层「${layer.name}」导出全量数据失败，已回退内嵌抽样要素（${layer.geojson.features.length} / ${totalRows}）`)
    }

    // 情况 2：≤10 万行未物化 DuckDB 图层 → 全量物化写入 .rgis / Case 2: ≤100k-row unmaterialized DuckDB layer → materialize in full into .rgis
    let sourceFc = layer.geojson
    if (layer.materialized === false && layer.duckTable && engine && totalRows <= RGIS_EMBED_LIMIT) {
      const mat = await materializeDuckLayer(layer, engine)
      if (mat && mat.features.length > 0) sourceFc = mat
    } else if (isUnmaterializedBig) {
      notices.push(`大图层「${layer.name}」为抽样导出（${sourceFc.features.length} / ${totalRows} 行）；如需完整数据请导出 .zip 或 .rgispkg`)
    }

    // 按几何大族分组（RustGIS 每层只能单一 geometry_type；无几何行归入 Project.tables） / Group by geometry family (RustGIS requires a single geometry_type per layer; geometryless rows go to Project.tables)
    const byFamily: Record<'Point' | 'Polyline' | 'Polygon', Feature[]> = {
      Point: [],
      Polyline: [],
      Polygon: [],
    }
    const noGeom: Feature[] = []
    for (const f of sourceFc.features) {
      const { family } = geoJsonToRgisGeometry(f.geometry)
      if (family === 'None') noGeom.push(f)
      else byFamily[family].push(f)
    }

    const activeFamilies = (['Point', 'Polyline', 'Polygon'] as const).filter((k) => byFamily[k].length > 0)
    const familySuffix: Record<'Point' | 'Polyline' | 'Polygon', string> = {
      Point: '点',
      Polyline: '线',
      Polygon: '面',
    }

    if (activeFamilies.length > 1) {
      notices.push(`混合几何图层「${layer.name}」已按 RustGIS 规范拆分为 ${activeFamilies.length} 个单一几何图层`)
    }

    for (const fam of activeFamilies) {
      const subName = activeFamilies.length > 1 ? `${layer.name}（${familySuffix[fam]}）` : layer.name
      const subFeatures = byFamily[fam]
      const dataset = buildRgisDataset(subName, fam, subFeatures)
      // 便携式 .zip / 工作目录保存模式（方案 A）：所有图层标准化导出为 <dataPrefix>/<name>.geojson，
      // 在 dataset.source 写入相对路径并保留 dataset.features 内嵌要素，确保 RustGIS 桌面端与 DuckMap 均可无损打开！
      // Portable .zip / workspace mode: export each layer to <dataPrefix>/<name>.geojson, set dataset.source, and retain inline features for dual compatibility.
      if (emitAllDataFiles) {
        const relPath = allocDataRelPath(subName, 'geojson')
        const fcJson = JSON.stringify({ type: 'FeatureCollection', features: subFeatures })
        pkgEntries[relPath] = strToU8(fcJson)
        dataset.source = relPath
      }
      rgisLayers.push({
        id: nextLayerId++,
        name: subName,
        visible: layer.visible,
        dataset,
        renderer: layerToRgisRenderer(layer, fam, subFeatures),
        ...buildRgisLayerVisualExtras(layer),
        expanded: true,
        selectable: layer.selectable !== false,
        graphics: false,
        blend: 'Normal',
        priority: 0,
        geometry_rev: 0,
        ...(layer.showLegend === false ? { dsh_show_legend: false } : {}),
        ...(layer.zoomRange ? { dsh_zoom_range: layer.zoomRange } : {}),
        ...(layer.where ? { dsh_where: layer.where } : {}),
        ...(layer.reload ? { dsh_reload: layer.reload } : {}),
        ...(layer.opacity != null && layer.opacity < 1 ? { dsh_opacity: layer.opacity } : {}),
        ...buildRgisClusterExtras(layer),
      })
    }

    if (noGeom.length > 0) {
      tables.push({
        id: nextTableId++,
        ...buildRgisDataset(activeFamilies.length > 0 ? `${layer.name}（属性表）` : layer.name, 'None', noGeom),
      })
    }
  }

  // 叠加服务（脱敏后写入 map.tiles） / Overlay tile services (sanitized before writing to map.tiles)
  const tiles: RgisTileLayer[] = []
  for (const svc of opts.overlayServices ?? []) {
    const cleanUrl = sanitizeTileUrl(svc.url)
    if (!cleanUrl) continue
    tiles.push({
      id: svc.id,
      name: svc.name,
      kind: svc.kind === 'wms' ? 'wms' : svc.kind === 'wmts' ? 'wmts' : 'raster',
      url: cleanUrl,
      visible: svc.visible,
      ...(svc.tileSize ? { tile_size: svc.tileSize } : {}),
    })
  }

  const bbox = unionBboxes(state.layers)
  const camera = bboxToCamera(bbox, opts.viewport ?? state.navigate ?? null)
  // 底图仅写入 metadata.dsh.basemap（maps[0].basemap 严格保持 RustGIS 合法枚举 'Paper'，不污染 maps[0].tiles） / Write basemap only to metadata.dsh.basemap (keep maps[0].basemap as valid RustGIS enum 'Paper' without polluting maps[0].tiles)
  const basemapSource = opts.basemap !== undefined ? opts.basemap : (state.basemap ?? { id: 'default' })
  const basemapMeta = buildRgisBasemapMeta(basemapSource, opts.baseTileUrl)

  const layerGroupsMeta: RgisLayerGroupMeta[] = (state.layerGroups ?? []).map((g) => ({
    id: g.id,
    name: g.name,
    collapsed: g.collapsed === true,
    layerNames: state.layers.filter((l) => l.groupId === g.id).map((l) => l.name),
  }))

  const doc: RgisProjectDoc = {
    format: RGIS_FORMAT,
    requires: ['project-crs'],
    name: projectName,
    metadata: {
      dsh: {
        savedAt: (opts.now ?? new Date()).toISOString(),
        ...(opts.session?.id ? { sessionId: opts.session.id } : {}),
        ...(opts.session?.name ? { sessionName: opts.session.name } : {}),
        app: 'dsh-duckmap',
        appVersion: '0.3.1',
        ...(basemapMeta ? { basemap: basemapMeta } : {}),
        ...(layerGroupsMeta.length > 0 ? { layerGroups: layerGroupsMeta } : {}),
      },
    },
    coordinate_system: 'LonLat',
    maps: [
      {
        name: mapName,
        layers: rgisLayers,
        basemap: 'Paper',
        ...(tiles.length > 0 ? { tiles } : {}),
        camera,
        bookmarks: [],
        graticule: true,
        projection: 'WebMercator',
        popup_mode: 'Topmost',
        next_layer_id: nextLayerId,
      },
    ],
    active_map: 0,
    tables,
    next_table_id: nextTableId,
    gp_history: [],
    layouts: [],
    folders: [],
    styles: [],
    ramps: [],
    tasks: [],
    gp_env: { extent: null, cell_size: null },
    models: [],
    workspaces: [],
    link_views: false,
    jobs: [],
    offline_areas: [],
    reports: [],
    presentations: [],
    notebooks: [],
    dl_models: [],
    shared: [],
    data_stores: [],
  }

  const rgisJson = JSON.stringify(doc, null, 2)
  if (effectiveFormat === 'workspace') {
    return {
      format: 'workspace',
      projectName,
      rgisJson,
      dataEntries: pkgEntries,
      dataFiles: Object.keys(pkgEntries),
      layerCount: rgisLayers.length,
      tableCount: tables.length,
      notices,
    }
  }
  if (effectiveFormat === 'zip') {
    const safeProject = sanitizeFileSegment(projectName, 'project')
    const rgisRelPath = `${safeProject}.rgis`
    const dataFiles = Object.keys(pkgEntries)
    // 在会话工作目录的 temp/ 下建独立临时组装目录（<workDir>/temp/duckmap-export-xxx/data/ + <project>.rgis），
    // 若 workDir 不可写则自动回退系统 tmpdir；落盘后打包为 .zip 并在 finally 中彻底清理。
    // Stage export files in <workDir>/temp/duckmap-export-xxx/ (falling back to OS tmpdir if unwritable), zip, and clean up in finally.
    let usedWorkTemp = false
    let tempParent = tmpdir()
    if (opts.workDir) {
      const candidate = join(opts.workDir, 'temp')
      try {
        await mkdir(candidate, { recursive: true })
        tempParent = candidate
        usedWorkTemp = true
      } catch {
        tempParent = tmpdir()
      }
    }
    const stageDir = await mkdtemp(join(tempParent, 'duckmap-export-'))
    try {
      const dataDir = join(stageDir, 'data')
      await mkdir(dataDir, { recursive: true })
      const stagedEntries: Record<string, Uint8Array> = {}
      for (const [relPath, bytes] of Object.entries(pkgEntries)) {
        const diskPath = join(stageDir, relPath)
        await mkdir(dirname(diskPath), { recursive: true })
        await writeFile(diskPath, bytes)
        const diskBuf = await readFile(diskPath)
        stagedEntries[relPath] = new Uint8Array(diskBuf.buffer, diskBuf.byteOffset, diskBuf.byteLength)
      }
      const rgisDiskPath = join(stageDir, rgisRelPath)
      await writeFile(rgisDiskPath, rgisJson, 'utf8')
      const rgisDiskBuf = await readFile(rgisDiskPath)
      stagedEntries[rgisRelPath] = new Uint8Array(rgisDiskBuf.buffer, rgisDiskBuf.byteOffset, rgisDiskBuf.byteLength)
      const pkgBytes = zipSync(stagedEntries, { level: 6 })
      return {
        format: 'zip',
        projectName,
        rgisJson,
        pkgBytes,
        dataFiles,
        layerCount: rgisLayers.length,
        tableCount: tables.length,
        notices,
      }
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {})
      if (usedWorkTemp) {
        // 若 work/temp 目录已空则一并清理，保持工作空间整洁 / Remove workDir/temp if empty to keep workspace clean
        await rmdir(tempParent).catch(() => {})
      }
    }
  }
  if (effectiveFormat === 'rgispkg') {
    const safeProject = sanitizeFileSegment(projectName, 'project')
    const dataFiles = Object.keys(pkgEntries)
    pkgEntries[`${safeProject}.rgis`] = strToU8(rgisJson)
    const pkgBytes = zipSync(pkgEntries, { level: 6 })
    return {
      format: 'rgispkg',
      projectName,
      rgisJson,
      pkgBytes,
      dataFiles,
      layerCount: rgisLayers.length,
      tableCount: tables.length,
      notices,
    }
  }

  return {
    format: 'rgis',
    projectName,
    rgisJson,
    layerCount: rgisLayers.length,
    tableCount: tables.length,
    notices,
  }
}

/**
 * 一键保存工程到当前工作区目录（单文件夹自包含结构）：
 * 在 `workDir` 下创建 `<safeProject>_duckmap/` 目录，内部写入：
 * - `<safeProject>_duckmap/<safeProject>.rgis`
 * - `<safeProject>_duckmap/data/<图层>.geojson`（覆盖保存前先清理旧 `data/` 避免已删图层残留）
 * 且 `.rgis` 中各图层 `dataset.source` 为相对路径 `data/<图层>.geojson`。
 * Save project directly to workspace directory as a self-contained `<safeProject>_duckmap/` folder
 * containing `<safeProject>.rgis` and `data/<layer>.geojson` (cleaning old `data/` first on overwrite).
 */
export async function saveRgisProjectToWorkspace(
  state: Pick<WebgisState, 'layers' | 'navigate'> & { basemap?: SessionBasemapSpec | null; layerGroups?: WebgisState['layerGroups'] },
  workDir: string,
  opts: Omit<RgisExportOptions, 'format' | 'dataDirName' | 'workDir'> = {},
): Promise<SavedWorkspaceRgisProject> {
  const rawName = (opts.projectName ?? '').trim() || 'DuckMap项目'
  const safeProject = sanitizeFileSegment(rawName, 'DuckMap_Project')
  const projectDirName = `${safeProject}_duckmap`
  const projectDir = join(workDir, projectDirName)
  const dataDirName = 'data'
  const rgisFileName = `${safeProject}.rgis`

  const serialized = await serializeRgisProject(state, {
    ...opts,
    projectName: rawName,
    format: 'workspace',
    dataDirName,
  })

  await mkdir(projectDir, { recursive: true })
  const dataDir = join(projectDir, dataDirName)
  // 覆盖保存时先清理旧 data/，防止先前已删除图层残留孤立文件 / Clean previous data/ before overwriting to avoid orphaned files from deleted layers
  await rm(dataDir, { recursive: true, force: true })
  await mkdir(dataDir, { recursive: true })

  const dataFiles: string[] = []
  for (const [relPath, bytes] of Object.entries(serialized.dataEntries ?? {})) {
    const dest = join(projectDir, relPath)
    await mkdir(dirname(dest), { recursive: true })
    await writeFile(dest, bytes)
    dataFiles.push(relPath)
  }

  const rgisPath = join(projectDir, rgisFileName)
  await writeFile(rgisPath, serialized.rgisJson, 'utf8')

  // 提示里写用户输入的名称；目录和文件名经过文件名字符清理，与输入不同时说明实际使用的名字 / Report user-supplied name in message; note sanitized folder/file name if characters were replaced
  const savedWhere = `${projectDir}（${rgisFileName} 及 ${dataDirName}/，共 ${serialized.layerCount} 个图层）`
  const message = safeProject === rawName
    ? `已保存「${rawName}」至 ${savedWhere}`
    : `已保存「${rawName}」至 ${savedWhere}；名称含文件名不支持的内容，目录和文件名使用「${safeProject}」`
  return {
    projectName: safeProject,
    projectDirName,
    projectDir,
    rgisFileName,
    dataDirName,
    rgisPath,
    dataDir,
    dataFiles,
    layerCount: serialized.layerCount,
    tableCount: serialized.tableCount,
    notices: serialized.notices,
    message,
  }
}

/** 构造适用于会话态的导入图层列表（大图层自动走 DuckDB + Arrow 管道）。 / Build session GisLayer list from parsed project (routing large layers through DuckDB + Arrow). */
export async function materializeImportedRgisLayers(
  parsed: ParsedRgisProject,
  allocId: () => string,
  ingestBig?: (fc: FeatureCollection) => Promise<{
    geojson: FeatureCollection
    duckTable: string
    duckGeom: { column: string; format: 'geometry' | 'wkb' | 'wkt'; sourceCrs: string | null }
    totalCount: number
    families?: string[]
    fullBbox?: BBox | null
  } | null>,
): Promise<GisLayer[]> {
  const out: GisLayer[] = []
  for (const item of parsed.layers) {
    if (item.tile) {
      const meta = item.tile
      let reg: RegisteredTileArchive | undefined
      if (!meta.sourcePath) {
        parsed.notices.push(`瓦片图层「${item.name}」未记录本地来源路径，已保留占位；请重新加载源文件（MBTiles/PMTiles）`)
      } else if (!existsSync(meta.sourcePath)) {
        parsed.notices.push(`瓦片图层「${item.name}」的来源文件不存在：${meta.sourcePath}，已保留占位；请重新加载源文件`)
      } else {
        try {
          reg = await registerTileArchive({ provider: meta.provider, sourcePath: meta.sourcePath })
        } catch (err) {
          parsed.notices.push(`瓦片图层「${item.name}」重新打开失败（${err instanceof Error ? err.message : String(err)}），已保留占位；请重新加载源文件`)
        }
      }
      const spec = buildTileSpecFromPersisted(meta, item.name, reg)
      const tileLayer = makeTileLayer({
        id: allocId(),
        name: item.name,
        tile: spec,
        ...(meta.sourceGroup ? { sourceGroup: { id: meta.sourceGroup.id, fileName: meta.sourceGroup.fileName, format: meta.sourceGroup.format as FormatId } } : {}),
      })
      if (reg) attachTileLayerRef(spec.token, tileLayer.id)
      tileLayer.visible = item.visible
      if (item.color) tileLayer.color = item.color
      if (item.selectable === false) tileLayer.selectable = false
      if (item.showLegend === false) tileLayer.showLegend = false
      if (item.zoomRange) tileLayer.zoomRange = item.zoomRange
      if (item.opacity != null) tileLayer.opacity = item.opacity
      out.push(tileLayer)
      continue
    }
    let big: Awaited<ReturnType<NonNullable<typeof ingestBig>>> = null
    if (ingestBig && item.geojson.features.length > RGIS_EMBED_LIMIT) {
      try {
        big = await ingestBig(item.geojson)
      } catch {
        big = null
      }
    }
    const layer = makeResultLayer({
      id: allocId(),
      name: item.name,
      geojson: big?.geojson ?? item.geojson,
      source: 'rgis',
      color: item.color,
      ...(big
        ? {
            duckTable: big.duckTable,
            duckGeom: big.duckGeom,
            totalCount: big.totalCount,
            families: big.families,
            fullBbox: big.fullBbox,
          }
        : {}),
    })
    layer.visible = item.visible
    if (item.fillColor) layer.fillColor = item.fillColor
    if (item.pointRadius != null) layer.pointRadius = item.pointRadius
    if (item.pointStrokeWidth != null) layer.pointStrokeWidth = item.pointStrokeWidth
    if (item.thematic) layer.thematic = item.thematic
    if (item.visualStyle) layer.visualStyle = item.visualStyle
    if (item.chartSymbol) layer.chartSymbol = item.chartSymbol
    if (item.selectable === false) layer.selectable = false
    if (item.showLegend === false) layer.showLegend = false
    if (item.zoomRange) layer.zoomRange = item.zoomRange
    // 查询条件为空或等于全选条件（1=1）时不保存，与缺省值一致 / Omit where filter when empty or equal to match-all (1=1)
    const layerWhere = normalizeLayerWhere(item.where)
    if (layerWhere) layer.where = layerWhere
    if (item.reload) layer.reload = { ...item.reload }
    if (item.opacity != null) layer.opacity = item.opacity
    // 聚合显示：工程记录了开关就按记录还原（false 也要覆盖自动检测的默认值）；重合值一并还原 / Restore explicit cluster toggle (even false overrides auto-detection) and tolerance
    if (typeof item.cluster === 'boolean') layer.cluster = item.cluster
    if (item.clusterTolerance != null) layer.clusterTolerance = item.clusterTolerance
    out.push(layer)
  }
  return out
}

export type RgisImportMode = 'replace' | 'merge'

export type RgisIngestBigFn = (fc: FeatureCollection) => Promise<{
  geojson: FeatureCollection
  duckTable: string
  duckGeom: { column: string; format: 'geometry' | 'wkb' | 'wkt'; sourceCrs: string | null }
  totalCount: number
  families?: string[]
  fullBbox?: BBox | null
} | null>

export interface ApplyRgisDeps {
  seqs: { importSeq: number; navigateSeq: number; basemapSeq?: number }
  dropLayerResources: (layer: GisLayer) => void
  servicesFile?: string
  bumpActivateGis?: (sessionId?: string) => void
  ingestBig?: RgisIngestBigFn
  /** 工程文件名（可带目录）。打开后地图按它命名（去掉目录和后缀）；缺省且为替换模式时恢复为未保存。 / Project file path/name used to derive mapName (reset to null on replace when omitted). */
  fileName?: string
}

/** 工程文件名 → 地图名称：去掉目录和工程后缀（.rgis / .rgisx / .rgispkg / 工程 .zip）。 / Derive map name from project filename by stripping directory and project extension. */
export function mapNameOfProjectFile(fileName: string): string {
  return basename(fileName).replace(/\.(rgis|rgisx|rgispkg|zip)$/i, '').trim()
}

export interface ApplyRgisResult {
  projectName: string
  mapName: string
  mode: RgisImportMode
  layerIds: string[]
  layerCount: number
  totalFeatures: number
  overlayAdded: number
  basemap?: RgisBasemapMeta
  notices: string[]
  message: string
}

/** 将已解析的 .rgis 工程应用到目标会话态（支持 replace 清空重开 / merge 追加合并）。 / Apply a parsed .rgis project to session state (supports 'replace' clear-and-open or 'merge' append). */
export async function applyRgisProjectToState(
  parsed: ParsedRgisProject,
  state: WebgisState,
  sessionId: string | undefined,
  mode: RgisImportMode,
  deps: ApplyRgisDeps,
): Promise<ApplyRgisResult> {
  if (mode === 'replace') {
    for (const oldLayer of state.layers) {
      deps.dropLayerResources(oldLayer)
    }
    state.dataset = null
    state.layers = []
    state.pick = null
  }

  const newLayers = await materializeImportedRgisLayers(
    parsed,
    () => `rgis_${++deps.seqs.importSeq}`,
    deps.ingestBig,
  )
  state.layers = newLayers.reduce((acc, l) => appendLayer(acc, l), state.layers)
  // 地图名称：跟随打开的工程文件名；替换模式下没有文件名时恢复为未保存 / Set mapName from opened project filename; reset to null in replace mode if no filename
  if (deps.fileName) state.mapName = mapNameOfProjectFile(deps.fileName) || null
  else if (mode === 'replace') state.mapName = null

  if (parsed.navigate) {
    state.navigate = {
      id: ++deps.seqs.navigateSeq,
      lng: parsed.navigate.lng,
      lat: parsed.navigate.lat,
      zoom: parsed.navigate.zoom,
    }
  }

  // replace 模式恢复工程记录的底图；merge 模式保留当前会话底图不变 / Restore project basemap in replace mode; keep current session basemap in merge mode
  let restoredBasemap: RgisBasemapMeta | undefined
  if (mode === 'replace' && parsed.basemap) {
    const prevSeq = state.basemap?.seq ?? 0
    const nextSeq = deps.seqs.basemapSeq !== undefined
      ? Math.max(deps.seqs.basemapSeq + 1, prevSeq + 1)
      : prevSeq + 1
    if (deps.seqs.basemapSeq !== undefined) deps.seqs.basemapSeq = nextSeq
    state.basemap = {
      seq: nextSeq,
      ...parsed.basemap,
      source: 'project',
    }
    restoredBasemap = parsed.basemap
  }

  let overlayAdded = 0
  if (deps.servicesFile && parsed.overlayServices.length > 0) {
    try {
      let current = await readServices(deps.servicesFile)
      const existingUrls = new Set(current.map((s) => s.url))
      for (const svc of parsed.overlayServices) {
        if (existingUrls.has(svc.url)) continue
        current = upsertService(current, { ...svc, id: '' })
        existingUrls.add(svc.url)
        overlayAdded++
      }
      if (overlayAdded > 0) await writeServices(current, deps.servicesFile)
    } catch {
      // 叠加服务写入失败不阻断工程加载 / Do not block project import if persisting overlay services fails
    }
  }

  // 还原图层分组（metadata.dsh.layerGroups，RustGIS 忽略；replace 清旧分组，merge 追加不冲突分组） / Restore layer groups from metadata.dsh.layerGroups (clear old groups on replace, append non-conflicting groups on merge)
  if (mode === 'replace') {
    state.layerGroups = []
  }
  const savedGroups = parsed.dsh?.layerGroups ?? []
  if (savedGroups.length > 0) {
    const existingIds = new Set(state.layerGroups.map((g) => g.id))
    for (const g of savedGroups) {
      const gid = existingIds.has(g.id) ? `${g.id}_${Date.now().toString(36)}` : g.id
      existingIds.add(gid)
      state.layerGroups = [...state.layerGroups, { id: gid, name: g.name, collapsed: g.collapsed === true }]
      const nameSet = new Set(g.layerNames)
      for (const nl of newLayers) {
        if (nameSet.has(nl.name)) nl.groupId = gid
      }
    }
  }

  deps.bumpActivateGis?.(sessionId)

  const totalFeatures = newLayers.reduce((sum, l) => sum + (l.totalCount ?? l.featureCount), 0)
  const modeLabel = mode === 'replace' ? '清空并重新打开' : '追加到当前地图'
  const extraParts: string[] = []
  if (overlayAdded > 0) extraParts.push(`叠加瓦片 ${overlayAdded} 个`)
  if (parsed.notices.length > 0) extraParts.push(parsed.notices.join('；'))
  const suffix = extraParts.length > 0 ? `（${extraParts.join('；')}）` : ''
  const message = `已${modeLabel}工程「${parsed.projectName}」：${newLayers.length} 个图层，共 ${totalFeatures} 个要素${suffix}`

  return {
    projectName: parsed.projectName,
    mapName: parsed.mapName,
    mode,
    layerIds: newLayers.map((l) => l.id),
    layerCount: newLayers.length,
    totalFeatures,
    overlayAdded,
    ...(restoredBasemap ? { basemap: restoredBasemap } : {}),
    notices: parsed.notices,
    message,
  }
}

// 供 TypeScript 检查使用 toWgs84 辅助函数（可用于自定义 EPSG:3857 几何批处理） / Helper wrapping toWgs84 for batch EPSG:3857 geometry reprojection
export function reprojectMercatorFeatureCollection(fc: FeatureCollection): FeatureCollection {
  return toWgs84(fc)
}
