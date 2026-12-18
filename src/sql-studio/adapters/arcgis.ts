/**
 * ArcGIS FeatureServer 适配器：服务/图层元数据探测、query 视口分页（f=geojson 优先，f=json esriJSON 回退）。
 * ArcGIS FeatureServer adapter: service/layer metadata probe, viewport query paging (f=geojson preferred, f=json esriJSON fallback).
 */
import type { Geometry, Position } from 'geojson'
import { StudioError } from '../errors.js'
import {
  STUDIO_ARCGIS_MAX_PAGE_SIZE,
  STUDIO_CAPABILITIES_MAX_BYTES,
  STUDIO_DESCRIBE_MAX_BYTES,
  STUDIO_SERVICE_MAX_RESPONSE_BYTES,
} from '../limits.js'
import type { FetchedFeatures, ProbeResult, SqlServiceField } from '../types.js'
import {
  type AdapterContext,
  GEOJSON_CONTENT_TYPES,
  fetchText,
  formatBbox,
  inferFieldsFromProperties,
  isRecord,
  isValidGeometry,
  mapEsriFieldType,
  mergeFields,
  normalizeServiceUrl,
  setUrlParams,
} from './common.js'

export interface ArcgisLayerMeta {
  layerUrl: string
  objectIdField?: string
  maxRecordCount?: number
  supportedQueryFormats?: string
  capabilities?: string
  geometryType?: string
  name?: string
  fields: SqlServiceField[]
}

function stripF(url: string): string {
  const u = new URL(url)
  u.hash = ''
  u.searchParams.delete('f')
  return u.toString()
}

/** 拆解 ArcGIS 服务/图层 URL，返回规范化的服务根与可选图层号。 */
export function parseArcgisUrl(rawUrl: string): { serviceUrl: string; layerIdFromUrl?: string; serverKind: 'FeatureServer' | 'MapServer' | null } | null {
  let url: string
  try {
    url = normalizeServiceUrl(rawUrl)
  } catch {
    return null
  }
  const u = new URL(url)
  const path = u.pathname.replace(/\/+$/, '')
  const m = /\/(FeatureServer|MapServer)(?:\/(\d+))?$/i.exec(path)
  if (!m) return null
  const serverKind = m[1]!.toLowerCase() === 'featureserver' ? 'FeatureServer' : 'MapServer'
  const layerIdFromUrl = m[2]
  const servicePath = path.slice(0, m.index) + '/' + m[1]
  const service = new URL(u.toString())
  service.pathname = servicePath
  return { serviceUrl: stripF(service.toString()), layerIdFromUrl, serverKind }
}

export function arcgisLayerUrl(serviceUrl: string, layerId: string | number): string {
  const base = stripF(serviceUrl).replace(/\/+$/, '')
  return `${base}/${encodeURIComponent(String(layerId))}`
}

function mapArcgisGeometryType(gt: unknown): string | undefined {
  if (typeof gt !== 'string' || !gt) return undefined
  return gt.replace(/^esriGeometry/i, '')
}

/** 解析 ArcGIS 服务级或图层级元数据 JSON → ProbeResult；无法识别返回 null。 */
export function parseArcgisProbe(json: unknown, urlInfo: { layerIdFromUrl?: string; serverKind: 'FeatureServer' | 'MapServer' }): ProbeResult | null {
  if (!isRecord(json)) return null
  if (isRecord(json.error)) return null
  const warnings: string[] = []
  if (urlInfo.serverKind === 'MapServer') {
    warnings.push('MapServer 仅在其支持 Query 时按 FeatureServer 同构处理')
  }
  if (Array.isArray(json.layers)) {
    const layers = []
    for (const raw of json.layers) {
      if (!isRecord(raw)) continue
      const id = raw.id != null ? String(raw.id) : ''
      if (!id) continue
      const title = typeof raw.name === 'string' && raw.name ? raw.name : `Layer ${id}`
      layers.push({
        id,
        title,
        geometryType: mapArcgisGeometryType(raw.geometryType),
        queryable: typeof raw.queryable === 'boolean' ? raw.queryable : undefined,
      })
    }
    return { kind: 'arcgis-featureserver', layers, ...(warnings.length > 0 ? { warnings } : {}) }
  }
  if (Array.isArray(json.fields)) {
    const id = json.id != null ? String(json.id) : (urlInfo.layerIdFromUrl ?? '0')
    const title = typeof json.name === 'string' && json.name ? json.name : `Layer ${id}`
    const layers = [{
      id,
      title,
      geometryType: mapArcgisGeometryType(json.geometryType),
    }]
    return { kind: 'arcgis-featureserver', layers, ...(warnings.length > 0 ? { warnings } : {}) }
  }
  if (json.type === 'Feature Layer' || json.type === 'Table') {
    const id = json.id != null ? String(json.id) : (urlInfo.layerIdFromUrl ?? '0')
    return {
      kind: 'arcgis-featureserver',
      layers: [{ id, title: typeof json.name === 'string' ? json.name : `Layer ${id}`, geometryType: mapArcgisGeometryType(json.geometryType) }],
      ...(warnings.length > 0 ? { warnings } : {}),
    }
  }
  return null
}

/** 探测 ArcGIS FeatureServer；非 ArcGIS 响应或路径不符返回 null。 */
export async function probeArcgis(ctx: AdapterContext, rawUrl: string, opts: { timeoutMs?: number } = {}): Promise<ProbeResult | null> {
  const url = normalizeServiceUrl(rawUrl)
  const info = parseArcgisUrl(url)
  if (!info) return null
  const target = setUrlParams(url, { f: 'json' })
  const { text } = await fetchText(ctx, target, {
    maxBytes: STUDIO_CAPABILITIES_MAX_BYTES,
    timeoutMs: opts.timeoutMs ?? 8000,
    allowedContentTypes: [...GEOJSON_CONTENT_TYPES],
    what: 'ArcGIS 元数据',
  })
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return null
  }
  if (isRecord(json) && isRecord(json.error)) return null
  return parseArcgisProbe(json, { layerIdFromUrl: info.layerIdFromUrl, serverKind: info.serverKind! })
}

/** 解析图层元数据 JSON → 字段 + 查询元信息。 */
export function parseArcgisLayerMeta(json: unknown, layerUrl: string): ArcgisLayerMeta {
  if (!isRecord(json)) throw new StudioError('SERVICE_PARSE_ERROR', 'ArcGIS 图层元数据不是对象', 400)
  if (isRecord(json.error)) {
    const msg = typeof json.error.message === 'string' ? json.error.message : '未知错误'
    throw new StudioError('SERVICE_HTTP_ERROR', `ArcGIS 返回错误：${msg}`, 502)
  }
  const capabilities = typeof json.capabilities === 'string' ? json.capabilities : undefined
  if (capabilities && !/query/i.test(capabilities)) {
    throw new StudioError('SERVICE_UNSUPPORTED', '该 ArcGIS 图层不支持 Query 查询', 400)
  }
  const fields: SqlServiceField[] = []
  for (const raw of Array.isArray(json.fields) ? json.fields : []) {
    if (!isRecord(raw)) continue
    const name = typeof raw.name === 'string' ? raw.name : ''
    const type = typeof raw.type === 'string' ? raw.type : ''
    if (!name) continue
    if (/esriFieldTypeGeometry/i.test(type)) continue
    fields.push({ name, type: mapEsriFieldType(type), sourceType: type })
  }
  const maxRecordCountRaw = json.maxRecordCount
  const maxRecordCount = typeof maxRecordCountRaw === 'number' && Number.isFinite(maxRecordCountRaw) && maxRecordCountRaw > 0
    ? Math.min(Math.floor(maxRecordCountRaw), STUDIO_ARCGIS_MAX_PAGE_SIZE)
    : undefined
  return {
    layerUrl,
    ...(typeof json.objectIdField === 'string' && json.objectIdField ? { objectIdField: json.objectIdField } : {}),
    ...(maxRecordCount !== undefined ? { maxRecordCount } : {}),
    ...(typeof json.supportedQueryFormats === 'string' ? { supportedQueryFormats: json.supportedQueryFormats } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(typeof json.geometryType === 'string' ? { geometryType: json.geometryType } : {}),
    ...(typeof json.name === 'string' ? { name: json.name } : {}),
    fields,
  }
}

/** 抓取图层元数据（services/add 重新校验，不信任客户端字段）。 */
export async function describeArcgisLayer(
  ctx: AdapterContext,
  params: { layerUrl: string; timeoutMs?: number },
): Promise<ArcgisLayerMeta> {
  const target = setUrlParams(params.layerUrl, { f: 'json' })
  const { text } = await fetchText(ctx, target, {
    maxBytes: STUDIO_DESCRIBE_MAX_BYTES,
    timeoutMs: params.timeoutMs ?? 15_000,
    allowedContentTypes: [...GEOJSON_CONTENT_TYPES],
    what: 'ArcGIS 图层元数据',
  })
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new StudioError('SERVICE_PARSE_ERROR', 'ArcGIS 图层元数据不是合法 JSON', 400)
  }
  return parseArcgisLayerMeta(json, params.layerUrl)
}

// ---------------------------------------------------------------------------
// esriJSON → GeoJSON
// ---------------------------------------------------------------------------

function signedArea(ring: Position[]): number {
  let area = 0
  for (let i = 0; i < ring.length - 1; i++) {
    const a = ring[i]!
    const b = ring[i + 1]!
    area += a[0]! * b[1]! - b[0]! * a[1]!
  }
  return area / 2
}

function ringFromCoords(raw: unknown): Position[] | null {
  if (!Array.isArray(raw)) return null
  const pts: Position[] = []
  for (const p of raw) {
    if (!Array.isArray(p) || p.length < 2) continue
    const x = Number(p[0])
    const y = Number(p[1])
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue
    pts.push([x, y])
  }
  if (pts.length < 3) return null
  // 环闭合
  const first = pts[0]!
  const last = pts[pts.length - 1]!
  if (first[0] !== last[0] || first[1] !== last[1]) pts.push([first[0]!, first[1]!])
  return pts.length >= 4 ? pts : null
}

function pathFromCoords(raw: unknown): Position[] | null {
  if (!Array.isArray(raw)) return null
  const pts: Position[] = []
  for (const p of raw) {
    if (!Array.isArray(p) || p.length < 2) continue
    const x = Number(p[0])
    const y = Number(p[1])
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue
    pts.push([x, y])
  }
  return pts.length >= 2 ? pts : null
}

/** esriJSON 几何 → GeoJSON Geometry。 */
export function esriGeometryToGeoJson(geom: unknown): Geometry | null {
  if (!isRecord(geom)) return null
  const x = Number(geom.x)
  const y = Number(geom.y)
  if (geom.x !== undefined && geom.y !== undefined && Number.isFinite(x) && Number.isFinite(y)) {
    return { type: 'Point', coordinates: [x, y] }
  }
  if (Array.isArray(geom.points)) {
    const pts: Position[] = []
    for (const p of geom.points) {
      if (!Array.isArray(p) || p.length < 2) continue
      const px = Number(p[0])
      const py = Number(p[1])
      if (Number.isFinite(px) && Number.isFinite(py)) pts.push([px, py])
    }
    if (pts.length > 0) return { type: 'MultiPoint', coordinates: pts }
  }
  if (Array.isArray(geom.paths)) {
    const lines: Position[][] = []
    for (const path of geom.paths) {
      const line = pathFromCoords(path)
      if (line) lines.push(line)
    }
    if (lines.length === 1) return { type: 'LineString', coordinates: lines[0]! }
    if (lines.length > 1) return { type: 'MultiLineString', coordinates: lines }
    return null
  }
  if (Array.isArray(geom.rings)) {
    const polygons: Position[][][] = []
    let current: Position[][] | null = null
    for (const rawRing of geom.rings) {
      const ring = ringFromCoords(rawRing)
      if (!ring) continue
      const area = signedArea(ring)
      // ArcGIS：外环顺时针（负面积），洞逆时针（正面积）
      const isOuter = area < 0
      if (isOuter || !current) {
        // GeoJSON 建议外环逆时针（正面积）
        const outer = area < 0 ? [...ring].reverse() : ring
        current = [outer]
        polygons.push(current)
      } else {
        // 洞：GeoJSON 建议顺时针（负面积）
        const hole = area > 0 ? [...ring].reverse() : ring
        current.push(hole)
      }
    }
    if (polygons.length === 1) return { type: 'Polygon', coordinates: polygons[0]! }
    if (polygons.length > 1) return { type: 'MultiPolygon', coordinates: polygons }
  }
  return null
}

export interface ArcgisFetchParams {
  layerUrl: string
  rowCap: number
  bbox: [number, number, number, number]
  deadline: number
  fieldsHint?: SqlServiceField[]
  meta?: Pick<ArcgisLayerMeta, 'objectIdField' | 'maxRecordCount' | 'supportedQueryFormats' | 'capabilities' | 'geometryType'>
  timeoutMs?: number
}

export interface ArcgisFetchResult extends FetchedFeatures {
  formatUsed: 'geojson' | 'json'
}

function arcgisQueryParams(
  params: ArcgisFetchParams,
  fmt: 'geojson' | 'json',
  offset: number,
  count: number,
): Record<string, string> {
  const q: Record<string, string> = {
    where: '1=1',
    geometry: formatBbox(params.bbox),
    geometryType: 'esriGeometryEnvelope',
    inSR: '4326',
    outSR: '4326',
    spatialRel: 'esriSpatialRelIntersects',
    outFields: '*',
    returnGeometry: 'true',
    f: fmt,
    resultRecordCount: String(count),
  }
  if (offset > 0) q.resultOffset = String(offset)
  return q
}

function convertArcAttrs(attrs: Record<string, unknown>, dateFields: Set<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(attrs)) {
    if (dateFields.has(k.toLowerCase()) && typeof v === 'number' && Number.isFinite(v)) {
      const d = new Date(v)
      out[k] = Number.isNaN(d.getTime()) ? v : d.toISOString()
    } else {
      out[k] = v
    }
  }
  return out
}

function normalizeGeoJsonArcFeature(raw: unknown): { properties: Record<string, unknown>; geometry: Geometry | null } {
  if (!isRecord(raw)) return { properties: {}, geometry: null }
  const props = isRecord(raw.properties) ? { ...raw.properties } : {}
  const geom = isValidGeometry(raw.geometry) ? raw.geometry : null
  return { properties: props, geometry: geom }
}

async function arcgisFetchFormat(
  ctx: AdapterContext,
  params: ArcgisFetchParams,
  fmt: 'geojson' | 'json',
): Promise<ArcgisFetchResult> {
  const layerUrl = stripF(params.layerUrl).replace(/\/+$/, '')
  const queryBase = `${layerUrl}/query`
  const serverPage = params.meta?.maxRecordCount && params.meta.maxRecordCount > 0 ? params.meta.maxRecordCount : 1000
  const pageSize = Math.max(1, Math.min(serverPage, STUDIO_ARCGIS_MAX_PAGE_SIZE, params.rowCap))
  const oidField = params.meta?.objectIdField
  const dateFields = new Set<string>()
  for (const f of params.fieldsHint ?? []) {
    if (f.sourceType && /esriFieldTypeDate/i.test(f.sourceType)) dateFields.add(f.name.toLowerCase())
  }
  const collected: Array<{ properties: Record<string, unknown>; geometry: Geometry | null }> = []
  const seenOids = new Set<string>()
  let offset = 0
  let pagesFetched = 0
  let truncatedReason: FetchedFeatures['truncatedReason']
  const warnings: string[] = []
  let lastFirstSig = ''

  for (let page = 0; page < 500; page++) {
    if (collected.length >= params.rowCap) {
      truncatedReason = truncatedReason ?? 'rowCap'
      break
    }
    const now = ctx.now()
    if (now >= params.deadline) {
      if (collected.length === 0) throw new StudioError('SERVICE_TIMEOUT', '加载超过总时限', 504)
      truncatedReason = truncatedReason ?? 'timeout'
      warnings.push('加载达到总时限，已返回已获取的部分要素')
      break
    }
    const remaining = params.rowCap - collected.length
    const count = Math.min(pageSize, remaining)
    const q = arcgisQueryParams(params, fmt, offset, count)
    let url = setUrlParams(queryBase, q)
    const timeoutMs = Math.min(params.timeoutMs ?? 15_000, Math.max(1, params.deadline - now))
    let text: string
    try {
      if (url.length > 1800) {
        // 长 URL 走 POST（application/x-www-form-urlencoded），仍经 SSRF 防护的 fetchData
        const body = new URLSearchParams(q).toString()
        url = queryBase
        const res = await fetchText(ctx, url, {
          maxBytes: STUDIO_SERVICE_MAX_RESPONSE_BYTES,
          timeoutMs,
          allowedContentTypes: [...GEOJSON_CONTENT_TYPES],
          method: 'POST',
          body,
          what: 'ArcGIS query',
        })
        text = res.text
      } else {
        const res = await fetchText(ctx, url, {
          maxBytes: STUDIO_SERVICE_MAX_RESPONSE_BYTES,
          timeoutMs,
          allowedContentTypes: [...GEOJSON_CONTENT_TYPES],
          what: 'ArcGIS query',
        })
        text = res.text
      }
    } catch (err) {
      if (offset > 0) {
        truncatedReason = truncatedReason ?? (err instanceof StudioError && err.code === 'SERVICE_TIMEOUT' ? 'timeout' : 'pagingUnsupported')
        warnings.push(`ArcGIS 分页请求中断，已返回前 ${collected.length} 条`)
        break
      }
      throw err
    }
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      if (offset > 0) {
        truncatedReason = truncatedReason ?? 'pagingUnsupported'
        warnings.push('ArcGIS 分页响应不是合法 JSON，已停止翻页')
        break
      }
      throw new StudioError('SERVICE_PARSE_ERROR', 'ArcGIS query 响应不是合法 JSON', 400)
    }
    if (isRecord(json) && isRecord(json.error)) {
      const msg = typeof json.error.message === 'string' ? json.error.message : '未知错误'
      const err = new StudioError('SERVICE_HTTP_ERROR', `ArcGIS 返回错误：${msg}`, 502)
      if (offset === 0) throw err
      truncatedReason = truncatedReason ?? 'pagingUnsupported'
      warnings.push(`ArcGIS 分页返回错误：${msg}`)
      break
    }
    if (!isRecord(json) || !Array.isArray(json.features)) {
      const err = new StudioError('SERVICE_PARSE_ERROR', 'ArcGIS query 响应缺少 features 数组', 400)
      if (offset === 0) throw err
      truncatedReason = truncatedReason ?? 'pagingUnsupported'
      warnings.push('ArcGIS 分页响应缺少 features 数组，已停止翻页')
      break
    }
    pagesFetched++
    let pageFeatures: Array<{ properties: Record<string, unknown>; geometry: Geometry | null }> = []
    let rids: Array<string | undefined> = []
    if (json.type === 'FeatureCollection') {
      // f=geojson 响应
      pageFeatures = json.features.map(normalizeGeoJsonArcFeature)
      if (oidField) {
        rids = pageFeatures.map((f) => {
          const v = f.properties[oidField]
          return v === undefined || v === null ? undefined : String(v)
        })
      }
    } else {
      // esriJSON（f=json 回退，或服务无视 f=geojson 仍返回 esriJSON）
      if (fmt === 'geojson') {
        // 服务忽略 geojson 参数返回 esriJSON：仍可解析
      }
      if (isRecord(json.spatialReference)) {
        const wkid = json.spatialReference.wkid ?? json.spatialReference.latestWkid
        if (wkid !== undefined && Number(wkid) !== 4326) {
          throw new StudioError('SERVICE_UNSUPPORTED_CRS', `ArcGIS 响应坐标系 wkid=${String(wkid)} 不受支持（仅支持 WGS84/4326）`, 400)
        }
      }
      const dateSet = new Set<string>()
      for (const k of dateFields) dateSet.add(k)
      for (const raw of json.features) {
        if (!isRecord(raw)) continue
        const attrs = isRecord(raw.attributes) ? raw.attributes : {}
        pageFeatures.push({
          properties: convertArcAttrs(attrs, dateSet),
          geometry: esriGeometryToGeoJson(raw.geometry),
        })
        if (oidField && attrs[oidField] !== undefined && attrs[oidField] !== null) rids.push(String(attrs[oidField]))
        else rids.push(undefined)
      }
    }
    if (pageFeatures.length === 0) break
    // 分页重复检测（OID 优先）
    if (offset > 0) {
      const firstOid = rids[0]
      if (firstOid !== undefined && seenOids.has(firstOid)) {
        truncatedReason = truncatedReason ?? 'pagingUnsupported'
        warnings.push('ArcGIS 服务分页偏移未生效（检测到重复 OID），仅加载已获取结果')
        break
      }
      const firstSig = JSON.stringify([pageFeatures[0]!.properties, pageFeatures[0]!.geometry]).slice(0, 4096)
      if (firstOid === undefined && firstSig && firstSig === lastFirstSig) {
        truncatedReason = truncatedReason ?? 'pagingUnsupported'
        warnings.push('ArcGIS 服务分页偏移未生效（返回重复要素），仅加载已获取结果')
        break
      }
      lastFirstSig = firstSig
    } else {
      lastFirstSig = JSON.stringify([pageFeatures[0]!.properties, pageFeatures[0]!.geometry]).slice(0, 4096)
    }
    // 过滤本页内/跨页重复 OID
    const fresh: Array<{ properties: Record<string, unknown>; geometry: Geometry | null }> = []
    for (let i = 0; i < pageFeatures.length; i++) {
      const rid = rids[i]
      if (rid !== undefined) {
        if (seenOids.has(rid)) continue
        seenOids.add(rid)
      }
      fresh.push(pageFeatures[i]!)
    }
    if (fresh.length === 0) break
    const room = params.rowCap - collected.length
    if (fresh.length > room) {
      collected.push(...fresh.slice(0, room))
      truncatedReason = 'rowCap'
      break
    }
    collected.push(...fresh)
    if (collected.length >= params.rowCap) {
      truncatedReason = 'rowCap'
      break
    }
    const exceeded = json.exceededTransferLimit === true
    const gotFullPage = pageFeatures.length >= count
    if (!exceeded && !gotFullPage) break
    offset += pageFeatures.length
  }

  const fields = mergeFields(params.fieldsHint, inferFieldsFromProperties(collected.map((f) => f.properties)))
  return {
    fields,
    features: collected,
    totalReturned: collected.length,
    ...(truncatedReason ? { truncatedReason } : {}),
    pagesFetched,
    ...(warnings.length > 0 ? { warnings } : {}),
    formatUsed: fmt,
  }
}

/**
 * ArcGIS FeatureServer 视口抓取：支持 geojson 时优先 f=geojson，失败或显式不支持时回退 f=json（esriJSON）。
 */
export async function arcgisFetchFeatures(ctx: AdapterContext, params: ArcgisFetchParams): Promise<ArcgisFetchResult> {
  const formatsSupported = (params.meta?.supportedQueryFormats ?? '').toLowerCase()
  const geoJsonSupported = formatsSupported === '' ? true : formatsSupported.includes('geojson')
  const formats: Array<'geojson' | 'json'> = geoJsonSupported ? ['geojson', 'json'] : ['json']
  let lastErr: unknown = null
  for (let i = 0; i < formats.length; i++) {
    const fmt = formats[i]!
    try {
      return await arcgisFetchFormat(ctx, params, fmt)
    } catch (err) {
      lastErr = err
      if (err instanceof StudioError && (err.code === 'SSRF_BLOCKED' || err.code === 'INVALID_URL' || err.code === 'SERVICE_TIMEOUT' || err.code === 'SERVICE_UNSUPPORTED_CRS')) {
        throw err
      }
      // 仅当还有下一个格式候选时回退
      if (i === formats.length - 1) throw err
    }
  }
  if (lastErr instanceof StudioError) throw lastErr
  throw new StudioError('SERVICE_PARSE_ERROR', `ArcGIS 查询失败：${lastErr instanceof Error ? lastErr.message : String(lastErr)}`, 400)
}
