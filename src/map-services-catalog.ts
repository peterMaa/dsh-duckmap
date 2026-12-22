/**
 * 在线地图服务目录（纯逻辑，零 Node 内置依赖，host 与 client 共用）。
 *
 * 发布源（Provider）：
 * - amap     高德（Web 服务 Key + 高德地图、高德影像）
 * - tianditu 天地图（tk 密钥 + 矢量/影像开关 + 天地图矢量、天地图影像）
 * - esri     Esri（免 Key + Esri影像、Esri地形图、Esri街道图）
 * - carto    CartoDB（API Key + Dark Matter / Positron / Voyager 及 No Labels 底图）
 * - openstreetmap OpenStreetMap 三种矢量底图（OSM Liberty / Positron / Bright，免 Key）
 * - tile3d   3D Tiles（Cesium Ion Token + Google Maps API Key）
 * - custom   自定义（用户自建 XYZ / WMTS / WMS / Style 地图服务，不保留全局常驻叠加开关）
 *
 * 内置 OpenStreetMap 三种开源矢量底图（OSM Liberty / Positron / Bright）归入 openstreetmap 发布源。
 */
import {
  AMAP_ATTRIBUTION,
  AMAP_IMG_LABEL_TILES,
  AMAP_IMG_TILES,
  AMAP_VEC_TILES,
  CARTO_ATTRIBUTION,
  ESRI_IMAGERY_ATTRIBUTION,
  ESRI_STREET_ATTRIBUTION,
  ESRI_TOPO_ATTRIBUTION,
  ESRI_VECTOR_ATTRIBUTION,
  OPENFREEMAP_ATTRIBUTION,
  TIANDITU_ATTRIBUTION,
  TIANDITU_CIA_TILES,
  TIANDITU_CVA_TILES,
  TIANDITU_IMG_TILES,
  TIANDITU_VEC_TILES,
  type BaseMapCrs,
  type BaseMapDef,
} from './basemaps.js'
import type { OverlayService } from './webgis-services.js'

export type MapServiceProvider = 'amap' | 'carto' | 'tianditu' | 'esri' | 'openstreetmap' | 'tile3d' | 'custom'
export type CatalogProvider = 'amap' | 'carto' | 'tianditu' | 'esri' | 'openstreetmap' | 'openfreemap' | 'custom'
export type CustomServiceKind = 'xyz' | 'wmts' | 'wms' | 'style'

export interface CustomMapService {
  id: string
  name: string
  category: '矢量' | '影像'
  kind: CustomServiceKind
  url: string
  labelUrl?: string
  crs: BaseMapCrs
  tileSize?: number
  attribution?: string
}

export interface CatalogMapService {
  id: string
  name: string
  /** 英文名称：设置页列表按英文首字母排序使用。 / English name used to sort settings lists alphabetically. */
  nameEn?: string
  provider: CatalogProvider
  category: '矢量' | '影像'
  kind: 'raster' | 'style'
  protocol?: CustomServiceKind
  url: string
  labelUrl?: string
  crs: BaseMapCrs
  tileSize?: number
  attribution?: string
  builtin?: boolean
  requiresTiandituKey?: boolean
  requiresCartoKey?: boolean
}

export const ESRI_IMAGERY_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
export const ESRI_TOPO_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}'
export const ESRI_STREET_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}'
export const OPENFREEMAP_LIBERTY_STYLE = 'https://tiles.openfreemap.org/styles/liberty'
export const OPENFREEMAP_POSITRON_STYLE = 'https://tiles.openfreemap.org/styles/positron'
export const OPENFREEMAP_BRIGHT_STYLE = 'https://tiles.openfreemap.org/styles/bright'

/** CartoDB 底图光栅瓦片（`?key={cartoKey}` 由 CartoDB API Key 填充）。 / CartoDB raster basemap tiles (`?key={cartoKey}` filled with the CartoDB API key). */
export const CARTO_DARK_MATTER_TILES = 'https://basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png?key={cartoKey}'
export const CARTO_DARK_MATTER_NOLABELS_TILES = 'https://basemaps.cartocdn.com/dark_nolabels/{z}/{x}/{y}.png?key={cartoKey}'
export const CARTO_POSITRON_TILES = 'https://basemaps.cartocdn.com/light_all/{z}/{x}/{y}.png?key={cartoKey}'
export const CARTO_POSITRON_NOLABELS_TILES = 'https://basemaps.cartocdn.com/light_nolabels/{z}/{x}/{y}.png?key={cartoKey}'
export const CARTO_VOYAGER_TILES = 'https://basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png?key={cartoKey}'
export const CARTO_VOYAGER_NOLABELS_TILES = 'https://basemaps.cartocdn.com/rastertiles/voyager_nolabels/{z}/{x}/{y}.png?key={cartoKey}'

/** CartoDB 矢量样式（MapLibre GL style，免 Key）与 Esri 公开矢量样式。 / CartoDB vector styles (MapLibre GL style, keyless) and Esri public vector style. */
export const CARTO_DARK_MATTER_VECTOR_STYLE = 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json'
export const CARTO_DARK_MATTER_NOLABELS_VECTOR_STYLE = 'https://basemaps.cartocdn.com/gl/dark-matter-nolabels-gl-style/style.json'
export const CARTO_POSITRON_VECTOR_STYLE = 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json'
export const CARTO_POSITRON_NOLABELS_VECTOR_STYLE = 'https://basemaps.cartocdn.com/gl/positron-nolabels-gl-style/style.json'
export const CARTO_VOYAGER_VECTOR_STYLE = 'https://basemaps.cartocdn.com/gl/voyager-gl-style/style.json'
export const CARTO_VOYAGER_NOLABELS_VECTOR_STYLE = 'https://basemaps.cartocdn.com/gl/voyager-nolabels-gl-style/style.json'
export const ESRI_VECTOR_STYLE = 'https://basemaps.arcgis.com/arcgis/rest/services/World_Basemap_v2/VectorTileServer/resources/styles/root.json'


/** 内置在线地图服务目录（只读）。 / Built-in online map service catalog (read-only). */
export const BUILTIN_MAP_SERVICES: CatalogMapService[] = [
  {
    id: 'default',
    name: '高德地图',
    nameEn: 'Amap Map',
    provider: 'amap',
    category: '矢量',
    kind: 'raster',
    protocol: 'xyz',
    url: AMAP_VEC_TILES,
    crs: 'GCJ02',
    tileSize: 256,
    attribution: AMAP_ATTRIBUTION,
    builtin: true,
  },
  {
    id: 'amap-img',
    name: '高德影像',
    nameEn: 'Amap Imagery',
    provider: 'amap',
    category: '影像',
    kind: 'raster',
    protocol: 'xyz',
    url: AMAP_IMG_TILES,
    labelUrl: AMAP_IMG_LABEL_TILES,
    crs: 'GCJ02',
    tileSize: 256,
    attribution: AMAP_ATTRIBUTION,
    builtin: true,
  },
  {
    id: 'tianditu-vec',
    name: '天地图',
    nameEn: 'Tianditu Vector',
    provider: 'tianditu',
    category: '矢量',
    kind: 'raster',
    protocol: 'xyz',
    url: TIANDITU_VEC_TILES,
    labelUrl: TIANDITU_CVA_TILES,
    crs: 'WGS84',
    tileSize: 256,
    attribution: TIANDITU_ATTRIBUTION,
    builtin: true,
    requiresTiandituKey: true,
  },
  {
    id: 'tianditu-img',
    name: '天地图影像',
    nameEn: 'Tianditu Imagery',
    provider: 'tianditu',
    category: '影像',
    kind: 'raster',
    protocol: 'xyz',
    url: TIANDITU_IMG_TILES,
    labelUrl: TIANDITU_CIA_TILES,
    crs: 'WGS84',
    tileSize: 256,
    attribution: TIANDITU_ATTRIBUTION,
    builtin: true,
    requiresTiandituKey: true,
  },
  {
    id: 'carto-dark-matter',
    name: 'Dark Matter',
    nameEn: 'Dark Matter',
    provider: 'carto',
    category: '矢量',
    kind: 'raster',
    protocol: 'xyz',
    url: CARTO_DARK_MATTER_TILES,
    crs: 'WGS84',
    tileSize: 256,
    attribution: CARTO_ATTRIBUTION,
    builtin: true,
    requiresCartoKey: true,
  },
  {
    id: 'carto-dark-matter-nolabels',
    name: 'Dark Matter No Labels',
    nameEn: 'Dark Matter No Labels',
    provider: 'carto',
    category: '矢量',
    kind: 'raster',
    protocol: 'xyz',
    url: CARTO_DARK_MATTER_NOLABELS_TILES,
    crs: 'WGS84',
    tileSize: 256,
    attribution: CARTO_ATTRIBUTION,
    builtin: true,
    requiresCartoKey: true,
  },
  {
    id: 'carto-positron',
    name: 'Positron',
    nameEn: 'Positron',
    provider: 'carto',
    category: '矢量',
    kind: 'raster',
    protocol: 'xyz',
    url: CARTO_POSITRON_TILES,
    crs: 'WGS84',
    tileSize: 256,
    attribution: CARTO_ATTRIBUTION,
    builtin: true,
    requiresCartoKey: true,
  },
  {
    id: 'carto-positron-nolabels',
    name: 'Positron No Labels',
    nameEn: 'Positron No Labels',
    provider: 'carto',
    category: '矢量',
    kind: 'raster',
    protocol: 'xyz',
    url: CARTO_POSITRON_NOLABELS_TILES,
    crs: 'WGS84',
    tileSize: 256,
    attribution: CARTO_ATTRIBUTION,
    builtin: true,
    requiresCartoKey: true,
  },
  {
    id: 'carto-voyager',
    name: 'Voyager',
    nameEn: 'Voyager',
    provider: 'carto',
    category: '矢量',
    kind: 'raster',
    protocol: 'xyz',
    url: CARTO_VOYAGER_TILES,
    crs: 'WGS84',
    tileSize: 256,
    attribution: CARTO_ATTRIBUTION,
    builtin: true,
    requiresCartoKey: true,
  },
  {
    id: 'carto-voyager-nolabels',
    name: 'Voyager No Labels',
    nameEn: 'Voyager No Labels',
    provider: 'carto',
    category: '矢量',
    kind: 'raster',
    protocol: 'xyz',
    url: CARTO_VOYAGER_NOLABELS_TILES,
    crs: 'WGS84',
    tileSize: 256,
    attribution: CARTO_ATTRIBUTION,
    builtin: true,
    requiresCartoKey: true,
  },
  {
    id: 'carto-dark-matter-vector',
    name: 'Dark Matter Vector',
    nameEn: 'Dark Matter Vector',
    provider: 'carto',
    category: '矢量',
    kind: 'style',
    protocol: 'style',
    url: CARTO_DARK_MATTER_VECTOR_STYLE,
    crs: 'WGS84',
    attribution: CARTO_ATTRIBUTION,
    builtin: true,
  },
  {
    id: 'carto-dark-matter-nolabels-vector',
    name: 'Dark Matter Vector No Labels',
    nameEn: 'Dark Matter Vector No Labels',
    provider: 'carto',
    category: '矢量',
    kind: 'style',
    protocol: 'style',
    url: CARTO_DARK_MATTER_NOLABELS_VECTOR_STYLE,
    crs: 'WGS84',
    attribution: CARTO_ATTRIBUTION,
    builtin: true,
  },
  {
    id: 'carto-positron-vector',
    name: 'Positron Vector',
    nameEn: 'Positron Vector',
    provider: 'carto',
    category: '矢量',
    kind: 'style',
    protocol: 'style',
    url: CARTO_POSITRON_VECTOR_STYLE,
    crs: 'WGS84',
    attribution: CARTO_ATTRIBUTION,
    builtin: true,
  },
  {
    id: 'carto-positron-nolabels-vector',
    name: 'Positron Vector No Labels',
    nameEn: 'Positron Vector No Labels',
    provider: 'carto',
    category: '矢量',
    kind: 'style',
    protocol: 'style',
    url: CARTO_POSITRON_NOLABELS_VECTOR_STYLE,
    crs: 'WGS84',
    attribution: CARTO_ATTRIBUTION,
    builtin: true,
  },
  {
    id: 'carto-voyager-vector',
    name: 'Voyager Vector',
    nameEn: 'Voyager Vector',
    provider: 'carto',
    category: '矢量',
    kind: 'style',
    protocol: 'style',
    url: CARTO_VOYAGER_VECTOR_STYLE,
    crs: 'WGS84',
    attribution: CARTO_ATTRIBUTION,
    builtin: true,
  },
  {
    id: 'carto-voyager-nolabels-vector',
    name: 'Voyager Vector No Labels',
    nameEn: 'Voyager Vector No Labels',
    provider: 'carto',
    category: '矢量',
    kind: 'style',
    protocol: 'style',
    url: CARTO_VOYAGER_NOLABELS_VECTOR_STYLE,
    crs: 'WGS84',
    attribution: CARTO_ATTRIBUTION,
    builtin: true,
  },
  {
    id: 'esri-imagery',
    name: 'Esri影像',
    nameEn: 'Esri Imagery',
    provider: 'esri',
    category: '影像',
    kind: 'raster',
    protocol: 'xyz',
    url: ESRI_IMAGERY_TILES,
    crs: 'WGS84',
    tileSize: 256,
    attribution: ESRI_IMAGERY_ATTRIBUTION,
    builtin: true,
  },
  {
    id: 'esri-topo',
    name: 'Esri地形图',
    nameEn: 'Esri Topo',
    provider: 'esri',
    category: '矢量',
    kind: 'raster',
    protocol: 'xyz',
    url: ESRI_TOPO_TILES,
    crs: 'WGS84',
    tileSize: 256,
    attribution: ESRI_TOPO_ATTRIBUTION,
    builtin: true,
  },
  {
    id: 'esri-street',
    name: 'Esri街道图',
    nameEn: 'Esri Street',
    provider: 'esri',
    category: '矢量',
    kind: 'raster',
    protocol: 'xyz',
    url: ESRI_STREET_TILES,
    crs: 'WGS84',
    tileSize: 256,
    attribution: ESRI_STREET_ATTRIBUTION,
    builtin: true,
  },
  {
    id: 'esri-vector',
    name: 'Esri Vector',
    nameEn: 'Esri Vector',
    provider: 'esri',
    category: '矢量',
    kind: 'style',
    protocol: 'style',
    url: ESRI_VECTOR_STYLE,
    crs: 'WGS84',
    attribution: ESRI_VECTOR_ATTRIBUTION,
    builtin: true,
  },
  {
    id: 'openfreemap-liberty',
    name: 'OSM Liberty',
    nameEn: 'OSM Liberty',
    provider: 'openstreetmap',
    category: '矢量',
    kind: 'style',
    protocol: 'style',
    url: OPENFREEMAP_LIBERTY_STYLE,
    crs: 'WGS84',
    attribution: OPENFREEMAP_ATTRIBUTION,
    builtin: true,
  },
  {
    id: 'openfreemap-positron',
    name: 'OSM Positron',
    nameEn: 'OSM Positron',
    provider: 'openstreetmap',
    category: '矢量',
    kind: 'style',
    protocol: 'style',
    url: OPENFREEMAP_POSITRON_STYLE,
    crs: 'WGS84',
    attribution: OPENFREEMAP_ATTRIBUTION,
    builtin: true,
  },
  {
    id: 'openfreemap-bright',
    name: 'OSM Bright',
    nameEn: 'OSM Bright',
    provider: 'openstreetmap',
    category: '矢量',
    kind: 'style',
    protocol: 'style',
    url: OPENFREEMAP_BRIGHT_STYLE,
    crs: 'WGS84',
    attribution: OPENFREEMAP_ATTRIBUTION,
    builtin: true,
  },
]

const CUSTOM_KINDS = new Set<string>(['xyz', 'wmts', 'wms', 'style'])
const BUILTIN_IDS = new Set<string>(BUILTIN_MAP_SERVICES.map((s) => s.id))

export function nextCustomServiceId(): string {
  return `cs_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
}

function isHttpUrl(u: string): boolean {
  return /^https?:\/\/\S+/i.test(u)
}

/** 校验并归一化一条自定义地图服务。 / Validate and normalize one custom map service. */
export function validateCustomMapService(
  input: unknown,
): { ok: true; service: CustomMapService } | { ok: false; message: string } {
  const raw = (input ?? {}) as Record<string, unknown>
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 120) : ''
  if (!name) return { ok: false, message: '服务名称不能为空' }

  const kindRaw = typeof raw.kind === 'string' ? raw.kind.trim().toLowerCase() : 'xyz'
  if (!CUSTOM_KINDS.has(kindRaw)) {
    return { ok: false, message: '服务类型仅支持 xyz / wmts / wms / style' }
  }
  const kind = kindRaw as CustomServiceKind

  const url = typeof raw.url === 'string' ? raw.url.trim().slice(0, 2000) : ''
  if (!url) return { ok: false, message: '服务 URL 不能为空' }
  if (!isHttpUrl(url)) return { ok: false, message: '服务 URL 必须以 http:// 或 https:// 开头' }

  const labelUrl = typeof raw.labelUrl === 'string' && raw.labelUrl.trim()
    ? raw.labelUrl.trim().slice(0, 2000)
    : undefined
  if (labelUrl && !isHttpUrl(labelUrl)) {
    return { ok: false, message: '注记 URL 必须以 http:// 或 https:// 开头' }
  }

  const category: '矢量' | '影像' = raw.category === '影像' ? '影像' : '矢量'
  const crs: BaseMapCrs = raw.crs === 'GCJ02'
    ? 'GCJ02'
    : raw.crs === 'WGS84'
      ? 'WGS84'
      : (/autonavi\.com|amap\.com/i.test(url) ? 'GCJ02' : 'WGS84')

  let tileSize: number | undefined
  if (raw.tileSize !== undefined && raw.tileSize !== '' && raw.tileSize !== null) {
    const n = Number(raw.tileSize)
    if (!Number.isInteger(n) || n < 128 || n > 512) {
      return { ok: false, message: 'tileSize 需为 128–512 的整数' }
    }
    tileSize = n
  }

  const attribution = typeof raw.attribution === 'string' && raw.attribution.trim()
    ? raw.attribution.trim().slice(0, 200)
    : undefined

  const rawId = typeof raw.id === 'string' ? raw.id.trim().slice(0, 80) : ''
  const id = rawId && !BUILTIN_IDS.has(rawId) ? rawId : nextCustomServiceId()

  return {
    ok: true,
    service: {
      id,
      name,
      category,
      kind,
      url,
      ...(labelUrl ? { labelUrl } : {}),
      crs,
      ...(tileSize !== undefined ? { tileSize } : {}),
      ...(attribution ? { attribution } : {}),
    },
  }
}

export function parseCustomMapServices(raw: string): CustomMapService[] {
  try {
    const parsed = JSON.parse(raw) as { customServices?: unknown; services?: unknown }
    const list = Array.isArray(parsed?.customServices)
      ? parsed.customServices
      : Array.isArray(parsed?.services)
        ? parsed.services
        : []
    const out: CustomMapService[] = []
    const seen = new Set<string>()
    for (const item of list) {
      const v = validateCustomMapService(item)
      if (!v.ok || seen.has(v.service.id)) continue
      seen.add(v.service.id)
      out.push(v.service)
    }
    return out
  } catch {
    return []
  }
}

export function upsertCustomMapService(list: CustomMapService[], svc: CustomMapService): CustomMapService[] {
  const idx = list.findIndex((x) => x.id === svc.id)
  if (idx < 0) return [...list, svc]
  const next = list.slice()
  next[idx] = svc
  return next
}

export function removeCustomMapService(list: CustomMapService[], id: string): CustomMapService[] {
  return list.filter((x) => x.id !== id)
}

/** 将旧版 `~/.dsh/webgis-services.json` 中的叠加服务无损迁移为自定义在线地图服务。 / Losslessly migrate overlay services from a legacy `~/.dsh/webgis-services.json` into custom online map services. */
export function migrateOverlayToCustomServices(overlays: OverlayService[]): CustomMapService[] {
  const out: CustomMapService[] = []
  const seen = new Set<string>()
  for (const ov of overlays) {
    const v = validateCustomMapService({
      id: ov.id,
      name: ov.name,
      kind: ov.kind,
      url: ov.url,
      tileSize: ov.tileSize,
      category: /影像|卫星|imagery|sat/i.test(ov.name) ? '影像' : '矢量',
    })
    if (v.ok && !seen.has(v.service.id)) {
      seen.add(v.service.id)
      out.push(v.service)
    }
  }
  return out
}

export function customToCatalogService(s: CustomMapService): CatalogMapService {
  return {
    id: s.id,
    name: s.name,
    provider: 'custom',
    category: s.category,
    kind: s.kind === 'style' ? 'style' : 'raster',
    protocol: s.kind,
    url: s.url,
    ...(s.labelUrl ? { labelUrl: s.labelUrl } : {}),
    crs: s.crs,
    ...(s.tileSize !== undefined ? { tileSize: s.tileSize } : { tileSize: 256 }),
    ...(s.attribution ? { attribution: s.attribution } : {}),
    builtin: false,
  }
}

export function catalogServiceToBaseMapDef(s: CatalogMapService): BaseMapDef {
  return {
    id: s.id,
    name: s.name,
    category: s.category,
    kind: s.kind,
    url: s.url,
    ...(s.labelUrl ? { labelUrl: s.labelUrl } : {}),
    crs: s.crs,
    ...(s.tileSize !== undefined ? { tileSize: s.tileSize } : {}),
    ...(s.attribution ? { attribution: s.attribution } : {}),
  }
}

/** 构建完整在线地图服务目录（内置服务 + 自定义服务）。 / Build the full online map service catalog (built-in services + custom services). */
export function buildFullServiceCatalog(
  customServices: CustomMapService[],
  opts?: { tiandituVector?: boolean; tiandituImagery?: boolean },
): CatalogMapService[] {
  const tdtVec = opts?.tiandituVector ?? true
  const tdtImg = opts?.tiandituImagery ?? true
  const builtins = BUILTIN_MAP_SERVICES.filter((s) => (
    (s.id !== 'tianditu-vec' || tdtVec)
    && (s.id !== 'tianditu-img' || tdtImg)
  ))
  return [...builtins, ...customServices.map(customToCatalogService)]
}

/** 构造一条用于连通性测试的具体请求 URL（替换瓦片/BBOX/密钥占位符）。 / Build a concrete request URL for a connectivity test (substitutes tile/BBOX/key placeholders). */
export function sampleTileUrlForTest(url: string, kind: CustomServiceKind, tiandituKey = '', cartoKey = ''): string {
  let out = url
    .replaceAll('{tk}', encodeURIComponent(tiandituKey))
    .replaceAll('{cartoKey}', encodeURIComponent(cartoKey))
  if (kind === 'style') return out
  out = out
    .replaceAll('{z}', '3')
    .replaceAll('{x}', '6')
    .replaceAll('{y}', '3')
    .replaceAll('{quadkey}', '132')
    .replaceAll('{bbox-epsg-3857}', '12523442.714243278,4383204.949985146,13149614.849955442,5009377.085697312')
  return out
}
