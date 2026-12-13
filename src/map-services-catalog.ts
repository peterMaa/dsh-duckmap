/**
 * 在线地图服务目录（纯逻辑，零 Node 内置依赖，host 与 client 共用）。
 *
 * 发布源（Provider）：
 * - amap     高德（Web 服务 Key + 高德地图、高德影像）
 * - tianditu 天地图（tk 密钥 + 矢量/影像开关 + 天地图矢量、天地图影像）
 * - esri     Esri（免 Key + Esri影像、Esri地形图、Esri街道图）
 * - tile3d   3D Tiles（Cesium Ion Token + Google Maps API Key）
 * - custom   自定义（用户自建 XYZ / WMTS / WMS / Style 地图服务，不保留全局常驻叠加开关）
 *
 * 内置开源底图 OSM Liberty（openfreemap）同步收编进完整服务目录，供基础底图默认方案与用户方案拖入复用。
 */
import {
  AMAP_IMG_LABEL_TILES,
  AMAP_IMG_TILES,
  AMAP_VEC_TILES,
  TIANDITU_CIA_TILES,
  TIANDITU_CVA_TILES,
  TIANDITU_IMG_TILES,
  TIANDITU_VEC_TILES,
  type BaseMapCrs,
  type BaseMapDef,
} from './basemaps.js'
import type { OverlayService } from './webgis-services.js'

export type MapServiceProvider = 'amap' | 'tianditu' | 'esri' | 'tile3d' | 'custom'
export type CatalogProvider = 'amap' | 'tianditu' | 'esri' | 'openfreemap' | 'custom'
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
}

export const ESRI_IMAGERY_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
export const ESRI_TOPO_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}'
export const ESRI_STREET_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}'
export const OPENFREEMAP_LIBERTY_STYLE = 'https://tiles.openfreemap.org/styles/liberty'

/** 内置在线地图服务目录（只读）。 / Built-in online map service catalog (read-only). */
export const BUILTIN_MAP_SERVICES: CatalogMapService[] = [
  {
    id: 'default',
    name: '高德地图',
    provider: 'amap',
    category: '矢量',
    kind: 'raster',
    protocol: 'xyz',
    url: AMAP_VEC_TILES,
    crs: 'GCJ02',
    tileSize: 256,
    attribution: '© 高德地图',
    builtin: true,
  },
  {
    id: 'amap-img',
    name: '高德影像',
    provider: 'amap',
    category: '影像',
    kind: 'raster',
    protocol: 'xyz',
    url: AMAP_IMG_TILES,
    labelUrl: AMAP_IMG_LABEL_TILES,
    crs: 'GCJ02',
    tileSize: 256,
    attribution: '© 高德地图',
    builtin: true,
  },
  {
    id: 'tianditu-vec',
    name: '天地图',
    provider: 'tianditu',
    category: '矢量',
    kind: 'raster',
    protocol: 'xyz',
    url: TIANDITU_VEC_TILES,
    labelUrl: TIANDITU_CVA_TILES,
    crs: 'WGS84',
    tileSize: 256,
    attribution: '© 天地图',
    builtin: true,
    requiresTiandituKey: true,
  },
  {
    id: 'tianditu-img',
    name: '天地图影像',
    provider: 'tianditu',
    category: '影像',
    kind: 'raster',
    protocol: 'xyz',
    url: TIANDITU_IMG_TILES,
    labelUrl: TIANDITU_CIA_TILES,
    crs: 'WGS84',
    tileSize: 256,
    attribution: '© 天地图',
    builtin: true,
    requiresTiandituKey: true,
  },
  {
    id: 'esri-imagery',
    name: 'Esri影像',
    provider: 'esri',
    category: '影像',
    kind: 'raster',
    protocol: 'xyz',
    url: ESRI_IMAGERY_TILES,
    crs: 'WGS84',
    tileSize: 256,
    attribution: '© Esri',
    builtin: true,
  },
  {
    id: 'esri-topo',
    name: 'Esri地形图',
    provider: 'esri',
    category: '矢量',
    kind: 'raster',
    protocol: 'xyz',
    url: ESRI_TOPO_TILES,
    crs: 'WGS84',
    tileSize: 256,
    attribution: '© Esri',
    builtin: true,
  },
  {
    id: 'esri-street',
    name: 'Esri街道图',
    provider: 'esri',
    category: '矢量',
    kind: 'raster',
    protocol: 'xyz',
    url: ESRI_STREET_TILES,
    crs: 'WGS84',
    tileSize: 256,
    attribution: '© Esri',
    builtin: true,
  },
  {
    id: 'openfreemap-liberty',
    name: 'OSM Liberty',
    provider: 'openfreemap',
    category: '矢量',
    kind: 'style',
    protocol: 'style',
    url: OPENFREEMAP_LIBERTY_STYLE,
    crs: 'WGS84',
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
export function sampleTileUrlForTest(url: string, kind: CustomServiceKind, tiandituKey = ''): string {
  let out = url.replaceAll('{tk}', encodeURIComponent(tiandituKey))
  if (kind === 'style') return out
  out = out
    .replaceAll('{z}', '3')
    .replaceAll('{x}', '6')
    .replaceAll('{y}', '3')
    .replaceAll('{quadkey}', '132')
    .replaceAll('{bbox-epsg-3857}', '12523442.714243278,4383204.949985146,13149614.849955442,5009377.085697312')
  return out
}
