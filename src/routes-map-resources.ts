/**
 * 全局地图资源 HTTP 路由：
 * Global map resource HTTP routes:
 * - GET  /webgis/map-services
 * - POST /webgis/map-services/custom
 * - POST /webgis/map-services/custom/remove
 * - POST /webgis/map-services/test
 * - GET  /webgis/basemap-schemes
 * - POST /webgis/basemap-schemes
 * - POST /webgis/basemap-schemes/activate
 * - POST /webgis/basemap-schemes/remove
 */
import { json, jsonError, readBody } from './http-utils.js'
import { amapView } from './amap-config.js'
import { tiandituView } from './tianditu-config.js'
import { cartoView } from './carto-config.js'
import { tile3dView } from './tile3d-config.js'
import {
  BUILTIN_MAP_SERVICES,
  ESRI_VECTOR_STYLE,
  buildFullServiceCatalog,
  removeCustomMapService,
  sampleTileUrlForTest,
  upsertCustomMapService,
  validateCustomMapService,
  type CustomServiceKind,
} from './map-services-catalog.js'
import {
  DEFAULT_SCHEME_ID,
  removeBasemapScheme,
  resolveActiveSchemeBaseMaps,
  setActiveBasemapScheme,
  upsertBasemapScheme,
  validateBasemapSchemeInput,
} from './basemap-schemes.js'
import {
  readBasemapSchemes,
  readCustomMapServices,
  writeBasemapSchemes,
  writeCustomMapServices,
} from './map-resources-io.js'
import type { RouteApi, RouteHandler } from './route-shared.js'

async function loadCatalog(api: RouteApi) {
  const customServices = await readCustomMapServices(api.mapServicesFile, api.servicesFile)
  api.customServicesCache.set(customServices)
  const tdt = api.effectiveTianditu()
  const catalog = buildFullServiceCatalog(customServices, {
    tiandituVector: tdt.vector,
    tiandituImagery: tdt.imagery,
  })
  return { customServices, catalog, tdt }
}

export const handleMapServicesGet: RouteHandler = async (_req, res, _url, _pathname, _sessionId, _state, api) => {
  const { customServices, catalog, tdt } = await loadCatalog(api)
  json(res, {
    providers: {
      amap: amapView(api.effectiveAmap()),
      tianditu: tiandituView(tdt),
      carto: cartoView(api.effectiveCarto()),
      tile3d: tile3dView(api.effectiveTile3D()),
    },
    builtinServices: BUILTIN_MAP_SERVICES,
    customServices,
    catalog,
  })
}

export const handleMapServicesCustomPost: RouteHandler = (req, res, _url, _pathname, _sessionId, _state, api) => {
  return void (async () => {
    try {
      const raw = await readBody(req, 32 * 1024)
      const data = JSON.parse(raw) as Record<string, unknown>
      const v = validateCustomMapService(data)
      if (!v.ok) return void jsonError(res, 400, v.message)
      const cur = await readCustomMapServices(api.mapServicesFile, api.servicesFile)
      const next = upsertCustomMapService(cur, v.service)
      await writeCustomMapServices(next, api.mapServicesFile)
      api.customServicesCache.set(next)
      const tdt = api.effectiveTianditu()
      json(res, {
        ok: true,
        service: v.service,
        customServices: next,
        catalog: buildFullServiceCatalog(next, { tiandituVector: tdt.vector, tiandituImagery: tdt.imagery }),
      })
    } catch (err) {
      jsonError(res, 400, err instanceof Error ? err.message : '请求体无效')
    }
  })()
}

export const handleMapServicesCustomRemove: RouteHandler = (req, res, _url, _pathname, _sessionId, _state, api) => {
  return void (async () => {
    try {
      const raw = await readBody(req, 8 * 1024)
      const data = JSON.parse(raw) as { id?: unknown }
      const id = typeof data.id === 'string' ? data.id.trim() : ''
      if (!id) return void jsonError(res, 400, '缺少服务 id')
      const cur = await readCustomMapServices(api.mapServicesFile, api.servicesFile)
      const next = removeCustomMapService(cur, id)
      await writeCustomMapServices(next, api.mapServicesFile)
      api.customServicesCache.set(next)
      const tdt = api.effectiveTianditu()
      json(res, {
        ok: true,
        customServices: next,
        catalog: buildFullServiceCatalog(next, { tiandituVector: tdt.vector, tiandituImagery: tdt.imagery }),
      })
    } catch (err) {
      jsonError(res, 400, err instanceof Error ? err.message : '请求体无效')
    }
  })()
}

export const handleMapServicesTest: RouteHandler = (req, res, _url, _pathname, _sessionId, _state, api) => {
  return void (async () => {
    try {
      const raw = await readBody(req, 16 * 1024)
      const data = JSON.parse(raw) as { url?: unknown; kind?: unknown }
      const url = typeof data.url === 'string' ? data.url.trim() : ''
      if (!url || !/^https?:\/\/\S+/i.test(url)) {
        return void jsonError(res, 400, '请输入合法的 http(s) 服务地址')
      }
      const kindRaw = typeof data.kind === 'string' ? data.kind.trim().toLowerCase() : 'xyz'
      const kind: CustomServiceKind =
        kindRaw === 'wms' || kindRaw === 'wmts' || kindRaw === 'style' ? kindRaw : 'xyz'
      const tdtKey = api.effectiveTianditu().key
      const cartoKey = api.effectiveCarto().key
      if (url.includes('{tk}') && !tdtKey) {
        return void json(res, { ok: false, message: '需先配置天地图密钥（tk）才能测试该服务' })
      }
      if (url.includes('{cartoKey}') && !cartoKey) {
        return void json(res, { ok: false, message: '需先配置 CartoDB API Key 才能测试该服务' })
      }
      const targetUrl = sampleTileUrlForTest(url, kind, tdtKey, cartoKey)
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), 6500)
      try {
        const resp = await fetch(targetUrl, {
          method: 'GET',
          signal: ac.signal,
          headers: { 'user-agent': 'DuckMap/0.3' },
        })
        const ct = resp.headers.get('content-type') ?? ''
        if (!resp.ok) {
          return void json(res, { ok: false, status: resp.status, message: `HTTP ${resp.status}` })
        }
        if (kind === 'style') {
          const text = await resp.text()
          try {
            const parsed = JSON.parse(text) as { version?: unknown }
            if (!parsed || typeof parsed !== 'object') throw new Error('非合法样式 JSON')
          } catch {
            return void json(res, { ok: false, status: resp.status, message: '返回的不是合法 MapLibre 样式 JSON' })
          }
          return void json(res, { ok: true, status: resp.status, message: '样式服务连通正常' })
        }
        const okCt = /image\/|octet-stream|x-protobuf|vnd\.mapbox-vector-tile/i.test(ct)
        if (!okCt && /text\/html|xml|json/i.test(ct)) {
          return void json(res, { ok: false, status: resp.status, message: `响应类型非瓦片图片（${ct || 'unknown'}）` })
        }
        json(res, { ok: true, status: resp.status, message: `连通正常（HTTP ${resp.status}${ct ? `, ${ct.split(';')[0]}` : ''}）` })
      } finally {
        clearTimeout(timer)
      }
    } catch (err) {
      const msg = err instanceof Error
        ? (err.name === 'AbortError' ? '连接超时（6.5s）' : err.message)
        : '测试失败'
      json(res, { ok: false, message: msg })
    }
  })()
}


let esriVectorStyleCache: { at: number; data: unknown } | null = null
const ESRI_VECTOR_STYLE_TTL_MS = 5 * 60 * 1000

function resolveStyleUrl(u: string, baseUrl: string): string {
  try {
    return new URL(u, baseUrl).href.replace(/%7B/gi, '{').replace(/%7D/gi, '}')
  } catch {
    return u
  }
}

function resolveRelativeStyleUrls(style: Record<string, unknown>, baseUrl: string): Record<string, unknown> {
  const resolve = (u: unknown): unknown => {
    if (typeof u !== 'string' || !u) return u
    if (/^(https?:|data:|blob:|mapbox:)/i.test(u)) return u
    return resolveStyleUrl(u, baseUrl)
  }
  const out: Record<string, unknown> = { ...style }
  if (typeof out.glyphs === 'string') out.glyphs = resolve(out.glyphs)
  if (typeof out.sprite === 'string') out.sprite = resolve(out.sprite)
  else if (Array.isArray(out.sprite)) {
    out.sprite = out.sprite.map((item) => (
      item && typeof item === 'object'
        ? { ...(item as Record<string, unknown>), url: resolve((item as Record<string, unknown>).url) }
        : item
    ))
  }
  if (out.sources && typeof out.sources === 'object') {
    const sources: Record<string, unknown> = {}
    for (const [id, val] of Object.entries(out.sources as Record<string, unknown>)) {
      if (val && typeof val === 'object') {
        const src: Record<string, unknown> = { ...(val as Record<string, unknown>) }
        if (typeof src.url === 'string') src.url = resolve(src.url)
        if (Array.isArray(src.tiles)) src.tiles = src.tiles.map(resolve)
        sources[id] = src
      } else {
        sources[id] = val
      }
    }
    out.sources = sources
  }
  return out
}

/** 把 Esri TileJSON 内联进 source（ArcGIS TileJSON 缺 tilejson/minzoom/vector_layers，相对 tiles 无法直接给 MapLibre 用）。 / Inline Esri TileJSON into the source (ArcGIS TileJSON lacks standard fields and relative tile paths). */
async function inlineEsriTileJson(style: Record<string, unknown>): Promise<void> {
  const sources = style.sources as Record<string, unknown> | undefined
  const src = sources?.esri
  if (!src || typeof src !== 'object' || typeof (src as Record<string, unknown>).url !== 'string') return
  const target = src as Record<string, unknown>
  const tilejsonUrl = target.url as string
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 12000)
  try {
    const resp = await fetch(tilejsonUrl, { method: 'GET', signal: ac.signal, headers: { 'user-agent': 'DuckMap/0.3' } })
    if (!resp.ok) return
    const meta = await resp.json() as Record<string, unknown>
    const tiles = Array.isArray(meta.tiles)
      ? meta.tiles.filter((t): t is string => typeof t === 'string').map((t) => resolveStyleUrl(t, tilejsonUrl))
      : []
    if (tiles.length === 0) return
    delete target.url
    target.tiles = tiles
    target.minzoom = 0
    target.maxzoom = typeof meta.maxzoom === 'number' ? meta.maxzoom : 22
    if (typeof meta.copyrightText === 'string' && !target.attribution) target.attribution = meta.copyrightText
  } catch {
    // 保留 url 兜底 / keep source url as fallback
  } finally {
    clearTimeout(timer)
  }
}

/** 代理并改写 Esri 公开矢量样式，解决其 style JSON 中相对路径与 TileJSON 无法被 MapLibre 直接解析的问题。 / Proxy & rewrite the Esri public vector style so relative assets and TileJSON resolve in MapLibre. */
export const handleEsriVectorStyle: RouteHandler = async (_req, res, _url, _pathname, _sessionId, _state, _api) => {
  try {
    if (!esriVectorStyleCache || Date.now() - esriVectorStyleCache.at > ESRI_VECTOR_STYLE_TTL_MS) {
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), 12000)
      try {
        const resp = await fetch(ESRI_VECTOR_STYLE, {
          method: 'GET',
          signal: ac.signal,
          headers: { 'user-agent': 'DuckMap/0.3' },
        })
        if (!resp.ok) return void jsonError(res, 502, `Esri 矢量样式加载失败（HTTP ${resp.status}）`)
        const parsed = await resp.json() as Record<string, unknown>
        if (!parsed || typeof parsed !== 'object') return void jsonError(res, 502, 'Esri 矢量样式格式无效')
        // 丢弃 visibility:none 的隐藏图层（约 579 层），降低 916 层样式在 MapLibre 中的解析/渲染负担。 / Drop hidden (visibility:none) layers (~579) to cut parse/render cost of the 916-layer style.
        if (Array.isArray(parsed.layers)) {
          parsed.layers = parsed.layers.filter((layer) => {
            if (!layer || typeof layer !== 'object') return false
            const layout = (layer as Record<string, unknown>).layout
            return !(layout && typeof layout === 'object' && (layout as Record<string, unknown>).visibility === 'none')
          })
        }
        const rewritten = resolveRelativeStyleUrls(parsed, ESRI_VECTOR_STYLE)
        await inlineEsriTileJson(rewritten)
        esriVectorStyleCache = { at: Date.now(), data: rewritten }
      } finally {
        clearTimeout(timer)
      }
    }
    if (res.headersSent || res.writableEnded) return
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=300',
    })
    res.end(JSON.stringify(esriVectorStyleCache.data))
  } catch (err) {
    const msg = err instanceof Error && err.name === 'AbortError'
      ? '连接 Esri 样式服务超时'
      : (err instanceof Error ? err.message : 'Esri 矢量样式加载失败')
    jsonError(res, 502, msg)
  }
}

export const handleBasemapSchemesGet: RouteHandler = async (_req, res, _url, _pathname, _sessionId, _state, api) => {
  const { catalog } = await loadCatalog(api)
  const schemesState = await readBasemapSchemes(api.basemapSchemesFile)
  api.basemapSchemesCache.set(schemesState)
  const resolved = resolveActiveSchemeBaseMaps(schemesState, catalog)
  json(res, {
    activeSchemeId: schemesState.activeSchemeId,
    schemes: schemesState.schemes,
    activeResolved: resolved,
    catalog,
  })
}

export const handleBasemapSchemesPost: RouteHandler = (req, res, _url, _pathname, _sessionId, _state, api) => {
  return void (async () => {
    try {
      const raw = await readBody(req, 32 * 1024)
      const data = JSON.parse(raw) as Record<string, unknown>
      const { catalog } = await loadCatalog(api)
      const validIds = new Set<string>([
        ...BUILTIN_MAP_SERVICES.map((s) => s.id),
        ...catalog.map((s) => s.id),
      ])
      const v = validateBasemapSchemeInput(data, validIds)
      if (!v.ok) return void jsonError(res, 400, v.message)
      let schemesState = await readBasemapSchemes(api.basemapSchemesFile)
      schemesState = upsertBasemapScheme(schemesState, v.scheme)
      if (data.activate === true) {
        schemesState = setActiveBasemapScheme(schemesState, v.scheme.id)
      }
      await writeBasemapSchemes(schemesState, api.basemapSchemesFile)
      api.basemapSchemesCache.set(schemesState)
      json(res, {
        ok: true,
        scheme: v.scheme,
        activeSchemeId: schemesState.activeSchemeId,
        schemes: schemesState.schemes,
      })
    } catch (err) {
      jsonError(res, 400, err instanceof Error ? err.message : '请求体无效')
    }
  })()
}

export const handleBasemapSchemesActivate: RouteHandler = (req, res, _url, _pathname, _sessionId, _state, api) => {
  return void (async () => {
    try {
      const raw = await readBody(req, 8 * 1024)
      const data = JSON.parse(raw) as { id?: unknown }
      const id = typeof data.id === 'string' ? data.id.trim() : ''
      if (!id) return void jsonError(res, 400, '缺少方案 id')
      const cur = await readBasemapSchemes(api.basemapSchemesFile)
      if (!cur.schemes.some((s) => s.id === id)) {
        return void jsonError(res, 404, '未找到指定底图方案')
      }
      const next = setActiveBasemapScheme(cur, id)
      await writeBasemapSchemes(next, api.basemapSchemesFile)
      api.basemapSchemesCache.set(next)
      json(res, { ok: true, activeSchemeId: next.activeSchemeId, schemes: next.schemes })
    } catch (err) {
      jsonError(res, 400, err instanceof Error ? err.message : '请求体无效')
    }
  })()
}

export const handleBasemapSchemesRemove: RouteHandler = (req, res, _url, _pathname, _sessionId, _state, api) => {
  return void (async () => {
    try {
      const raw = await readBody(req, 8 * 1024)
      const data = JSON.parse(raw) as { id?: unknown }
      const id = typeof data.id === 'string' ? data.id.trim() : ''
      if (!id) return void jsonError(res, 400, '缺少方案 id')
      if (id === DEFAULT_SCHEME_ID) return void jsonError(res, 400, '默认方案不可删除')
      const cur = await readBasemapSchemes(api.basemapSchemesFile)
      const next = removeBasemapScheme(cur, id)
      await writeBasemapSchemes(next, api.basemapSchemesFile)
      api.basemapSchemesCache.set(next)
      json(res, { ok: true, activeSchemeId: next.activeSchemeId, schemes: next.schemes })
    } catch (err) {
      jsonError(res, 400, err instanceof Error ? err.message : '请求体无效')
    }
  })()
}
