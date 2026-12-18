/**
 * 统一格式探测/规划/加载模型（formats 层公共类型）。
 * Unified format inspect / planning / loading models (shared types for the formats layer).
 */
import type { BBox, FeatureCollection } from 'geojson'
import type { GeomFamily } from '../duckdb/sampling.js'
import type { DuckGeomSpec, VectorMetaLayer } from '../duckdb/types.js'
import type { TileMetadata } from '../tiles/types.js'

export type FormatId =
  | 'mbtiles' | 'pmtiles' | 'gpkg' | 'geoparquet' | 'fgb' | 'kml' | 'kmz' | 'gpx'
  | 'topojson' | 'geojsonl' | 'tab' | 'mif' | 'gdb'
  | 'csv' | 'xlsx' | 'shp' | 'zip' | 'geojson' | 'trips' | 'rgis'

export type SourceKind = 'vector-layers' | 'raster-tiles' | 'vector-tiles' | 'table' | 'unknown'

export type LayerSubKind = 'vector' | 'raster-tile' | 'vector-tile' | 'raster' | 'table'

export interface LayerCandidate {
  /** 文件内稳定标识：GPKG/GDB 的图层名；TopoJSON object 名；GPX waypoints/tracks/routes；MVT source-layer 名；单层格式为文件名去扩展名（或 'layer0'）。 */
  name: string
  title?: string
  geometryType?: string
  featureCount?: number
  fieldCount?: number
  fields?: string[]
  crs?: string
  spatial: boolean
  subKind?: LayerSubKind
  note?: string
}

export interface GeoParquetInfoSummary {
  version?: string
  primaryColumn: string
  encoding: string
  geometryTypes: string[]
  /** 规范化 CRS 显示值（缺省 OGC:CRS84 → EPSG:4326）。 / Normalized CRS label (default OGC:CRS84 -> EPSG:4326). */
  crs: string
  /** 'declared' | 'default' | 'none' | 'unknown' */
  crsKind: 'declared' | 'default' | 'none' | 'unknown'
  crsRaw?: unknown
  crsWarning?: string
  /** 保留 geo 元数据中的 bbox 供 v0.4 视口裁剪衔接。 / Preserved geo bbox for v0.4 viewport pruning. */
  bbox?: [number, number, number, number]
  /** 保留 geo 元数据中的 covering（bbox 列信息）。 / Preserved covering metadata. */
  covering?: { bbox?: { xmin?: string[]; ymin?: string[]; xmax?: string[]; ymax?: string[] }; [k: string]: unknown }
  missingGeoMetadata?: boolean
}

export interface InspectResult {
  ok: true
  format: FormatId
  kind: SourceKind
  fileName: string
  /** 解析后的绝对路径（本地）/ 临时文件路径。 / Resolved absolute path (local) or temp file path. */
  sourcePath: string
  runId: string
  layerCount: number
  effectiveSpatialLayers: number
  exceedsThreshold: boolean
  threshold: number
  layers: LayerCandidate[]
  tile?: TileMetadata
  geoParquet?: GeoParquetInfoSummary
  warnings?: string[]
  /** 需要用户/调用方选层（effectiveSpatialLayers > threshold 且来源没有单一默认选择）。 / Whether explicit selection is needed. */
  needsSelection?: boolean
  /** 非空间/跳过项说明。 / Skipped non-spatial entries. */
  skipped?: Array<{ name: string; reason: string }>
}

export interface InspectHttpResult extends InspectResult {
  status: 'ready' | 'needs_selection'
}

export interface SelectRequest {
  layer?: string
  layers?: string[]
}

export interface ResolvedSelection {
  /** 选中的候选层名（已按候选匹配校验）。 / Selected candidate names validated against candidates. */
  names: string[]
  /** 调用方是否显式指定了 layer/layers。 / Whether the caller explicitly requested a selection. */
  explicit: boolean
  skipped: Array<{ name: string; reason: string }>
}

/** 单层成功加载的结果（供 route/tool 汇总成 LayerSummary）。 / Per-layer load outcome. */
export interface LoadedLayerPayload {
  candidate: LayerCandidate
  data: {
    totalCount: number
    geojson: FeatureCollection
    duckTable?: string
    duckCoords?: { lon: string; lat: string }
    duckGeom?: DuckGeomSpec
    families?: GeomFamily[]
    small: boolean
    materialized: boolean
    note: string
    fullBbox?: BBox | null
    warnings?: string[]
    crsInfo?: unknown
  }
  title?: string
}

export interface LoadedTilePayload {
  candidate: LayerCandidate
  tile: import('../tiles/types.js').TileLayerSpec
}

export type VectorMetaLayerAlias = VectorMetaLayer
