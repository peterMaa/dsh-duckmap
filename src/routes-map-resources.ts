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
import { tile3dView } from './tile3d-config.js'
import {
  BUILTIN_MAP_SERVICES,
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
      if (url.includes('{tk}') && !tdtKey) {
        return void json(res, { ok: false, message: '需先配置天地图密钥（tk）才能测试该服务' })
      }
      const targetUrl = sampleTileUrlForTest(url, kind, tdtKey)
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
