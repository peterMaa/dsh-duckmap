/**
 * WMS 适配器（诚实边界：仅 GetFeatureInfo 点查，不提供整表 SQL/缓存表）。
 * WMS adapter (honest boundary: GetFeatureInfo point query only; no full-table SQL / cache table).
 */
import { StudioError } from '../errors.js'
import {
  STUDIO_CAPABILITIES_MAX_BYTES,
  STUDIO_SERVICE_REQUEST_TIMEOUT_MS,
  STUDIO_WMS_MAX_FEATURES,
  STUDIO_WMS_TEXT_MAX_BYTES,
} from '../limits.js'
import type { ProbeLayer, ProbeResult, SqlOnlineService, StudioWmsQueryBody, StudioWmsQueryResponse } from '../types.js'
import {
  type AdapterContext,
  XML_CONTENT_TYPES,
  fetchText,
  htmlToPlainText,
  isRecord,
  normalizeServiceUrl,
  setUrlParams,
} from './common.js'
import { asArray, isNode, nodeAttr, nodeText, parseXmlTree, type XmlNode } from './gml.js'

function parseWmsBbox(node: XmlNode): [number, number, number, number] | undefined {
  if (isNode(node.EX_GeographicBoundingBox)) {
    const b = node.EX_GeographicBoundingBox
    if (isNode(b)) {
      const w = Number(nodeText(b.westBoundLongitude))
      const s = Number(nodeText(b.southBoundLatitude))
      const e = Number(nodeText(b.eastBoundLongitude))
      const n = Number(nodeText(b.northBoundLatitude))
      if ([w, s, e, n].every((x) => Number.isFinite(x)) && w < e && s < n) return [w, s, e, n]
    }
  }
  if (isNode(node.LatLonBoundingBox)) {
    const b = node.LatLonBoundingBox
    if (isNode(b)) {
      const w = Number(nodeAttr(b, 'minx'))
      const s = Number(nodeAttr(b, 'miny'))
      const e = Number(nodeAttr(b, 'maxx'))
      const n = Number(nodeAttr(b, 'maxy'))
      if ([w, s, e, n].every((x) => Number.isFinite(x)) && w < e && s < n) return [w, s, e, n]
    }
  }
  return undefined
}

/** 解析 WMS Capabilities（1.3.0 / 1.1.1）→ ProbeResult；非 WMS 根节点返回 null。 */
export function parseWmsCapabilities(xml: string): ProbeResult | null {
  let root: XmlNode
  try {
    root = parseXmlTree(xml)
  } catch {
    return null
  }
  const capKey = 'WMS_Capabilities' in root ? 'WMS_Capabilities' : ('WMT_MS_Capabilities' in root ? 'WMT_MS_Capabilities' : null)
  if (!capKey) {
    // ServiceExceptionReport
    if ('ServiceExceptionReport' in root) {
      const report = root.ServiceExceptionReport
      const texts: string[] = []
      const walkExc = (v: unknown): void => {
        if (Array.isArray(v)) { for (const x of v) walkExc(x); return }
        if (isNode(v)) {
          for (const [k, val] of Object.entries(v)) {
            if (k === 'ServiceException') {
              for (const item of asArray(val)) {
                const t = nodeText(item)
                if (t) texts.push(t)
              }
            } else if (typeof val === 'object') walkExc(val)
          }
        }
      }
      walkExc(report)
      if (texts.length > 0) throw new StudioError('PROBE_FAILED', `WMS 返回异常：${texts.join('; ')}`, 400)
    }
    return null
  }
  const cap = root[capKey]
  if (!isNode(cap)) return null
  const version = nodeAttr(cap, 'version') || undefined
  const capability = asArray(cap.Capability)[0]
  const rootLayer = isNode(capability) ? asArray((capability as XmlNode).Layer)[0] : undefined
  if (!isNode(rootLayer)) {
    return { kind: 'wms', ...(version ? { version } : {}), layers: [] }
  }
  const layers: ProbeLayer[] = []
  interface Inherit {
    queryable: boolean
    crsList: string[]
    bbox?: [number, number, number, number]
  }
  const walk = (node: unknown, inherited: Inherit, depth: number): void => {
    if (!isNode(node) || depth > 32) return
    const qAttr = nodeAttr(node, 'queryable')
    const queryable = qAttr === '' ? inherited.queryable : (qAttr === '1' || qAttr.toLowerCase() === 'true')
    const ownCrs = [...asArray(node.CRS), ...asArray(node.SRS)].map((c) => nodeText(c).trim()).filter(Boolean)
    const crsList = ownCrs.length > 0 ? [...new Set([...inherited.crsList, ...ownCrs])] : inherited.crsList
    const bbox = parseWmsBbox(node) ?? inherited.bbox
    const name = nodeText(node.Name).trim()
    if (name) {
      const title = nodeText(node.Title).trim() || name
      const crs3857 = crsList.find((c) => /3857|900913/i.test(c))
      layers.push({
        id: name,
        title,
        queryable,
        ...(crs3857 ? { crs: crs3857 } : crsList[0] ? { crs: crsList[0] } : {}),
        wms: {
          queryable,
          ...(crsList.length > 0 ? { crsList } : {}),
          ...(bbox ? { bbox } : {}),
        },
      })
    }
    for (const child of asArray(node.Layer)) {
      walk(child, { queryable, crsList, ...(bbox ? { bbox } : {}) }, depth + 1)
    }
  }
  walk(rootLayer, { queryable: false, crsList: [] }, 0)
  return { kind: 'wms', ...(version ? { version } : {}), layers }
}

function buildWmsCapabilitiesUrl(url: string, version: string): string {
  if (/[?&]request=getcapabilities/i.test(url)) {
    const hasVersion = /[?&]version=/i.test(url)
    return setUrlParams(url, {
      service: 'WMS',
      ...(hasVersion ? {} : { version }),
    }, false)
  }
  return setUrlParams(url, { service: 'WMS', request: 'GetCapabilities', version }, false)
}

/** 探测 WMS Capabilities（默认 1.3.0，失败/非 WMS 再尝试 1.1.1）；非 WMS 响应返回 null。 */
export async function probeWms(
  ctx: AdapterContext,
  rawUrl: string,
  opts: { version?: string; timeoutMs?: number } = {},
): Promise<ProbeResult | null> {
  const url = normalizeServiceUrl(rawUrl)
  const versions = opts.version ? [opts.version] : ['1.3.0', '1.1.1']
  let lastErr: unknown = null
  for (const version of versions) {
    const target = buildWmsCapabilitiesUrl(url, version)
    try {
      const { text } = await fetchText(ctx, target, {
        maxBytes: STUDIO_CAPABILITIES_MAX_BYTES,
        timeoutMs: opts.timeoutMs ?? 8000,
        allowedContentTypes: [...XML_CONTENT_TYPES, 'text/plain'],
        what: 'WMS GetCapabilities',
      })
      const trimmed = text.trim()
      if (!trimmed.startsWith('<')) continue
      const parsed = parseWmsCapabilities(trimmed)
      if (parsed) return parsed
    } catch (err) {
      lastErr = err
      if (err instanceof StudioError && (err.code === 'SSRF_BLOCKED' || err.code === 'INVALID_URL' || err.code === 'SERVICE_TIMEOUT')) {
        throw err
      }
      // 尝试下一版本
    }
  }
  if (lastErr instanceof StudioError && lastErr.code === 'PROBE_FAILED') throw lastErr
  return null
}

function validateWmsPointQuery(
  service: SqlOnlineService,
  body: StudioWmsQueryBody,
): { viewport: [number, number, number, number]; width: number; height: number; x: number; y: number } {
  if (!service.wmsOnly || !service.wms?.queryable) {
    throw new StudioError('SERVICE_NOT_QUERYABLE', '该 WMS 图层未声明 queryable=1，无法点查', 400)
  }
  const vp = body.mapViewport3857
  if (!Array.isArray(vp) || vp.length !== 4 || vp.some((n) => typeof n !== 'number' || !Number.isFinite(n))) {
    throw new StudioError('INVALID_POINT', 'mapViewport3857 必须是 4 个有限数值', 400)
  }
  const [minx, miny, maxx, maxy] = vp as [number, number, number, number]
  if (!(minx < maxx) || !(miny < maxy)) {
    throw new StudioError('INVALID_POINT', 'mapViewport3857 包络无效', 400)
  }
  const width = Math.round(Number(body.width))
  const height = Math.round(Number(body.height))
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) {
    throw new StudioError('INVALID_POINT', 'width/height 必须为正整数', 400)
  }
  const w = Math.min(4096, width)
  const h = Math.min(4096, height)
  const px = Number(body.pixel?.x)
  const py = Number(body.pixel?.y)
  if (!Number.isFinite(px) || !Number.isFinite(py) || px < 0 || py < 0 || px >= body.width || py >= body.height) {
    throw new StudioError('INVALID_POINT', '点击像素坐标超出地图视口范围', 400)
  }
  const x = Math.max(0, Math.min(w - 1, Math.floor(px * (w / body.width))))
  const y = Math.max(0, Math.min(h - 1, Math.floor(py * (h / body.height))))
  return { viewport: [minx, miny, maxx, maxy], width: w, height: h, x, y }
}

/** 构造 WMS GetFeatureInfo 请求 URL（1.3.0 使用 I/J + CRS；1.1.1 使用 X/Y + SRS）。 */
export function buildWmsGetFeatureInfoUrl(
  service: Pick<SqlOnlineService, 'url' | 'version' | 'layerId' | 'wmsOnly' | 'wms'>,
  body: StudioWmsQueryBody,
  infoFormat: string,
): string {
  const { viewport, width, height, x, y } = validateWmsPointQuery(service as SqlOnlineService, body)
  const version = service.version || '1.3.0'
  const is13 = version.startsWith('1.3')
  const base = normalizeServiceUrl(service.url)
  // 去掉可能残留的 WMS 请求参数
  let u: URL
  try {
    u = new URL(base)
  } catch {
    throw new StudioError('INVALID_URL', 'WMS 服务 URL 不合法', 400)
  }
  const keep = new URLSearchParams()
  for (const [k, v] of u.searchParams.entries()) {
    const lower = k.toLowerCase()
    if (['service', 'request', 'version', 'layers', 'query_layers', 'styles', 'crs', 'srs', 'bbox', 'width', 'height', 'i', 'j', 'x', 'y', 'info_format', 'feature_count', 'format'].includes(lower)) continue
    keep.append(k, v)
  }
  const params = new URLSearchParams(keep)
  params.set('SERVICE', 'WMS')
  params.set('VERSION', version)
  params.set('REQUEST', 'GetFeatureInfo')
  params.set('LAYERS', service.layerId)
  params.set('QUERY_LAYERS', service.layerId)
  params.set('STYLES', '')
  params.set(is13 ? 'CRS' : 'SRS', 'EPSG:3857')
  params.set('BBOX', viewport.join(','))
  params.set('WIDTH', String(width))
  params.set('HEIGHT', String(height))
  params.set(is13 ? 'I' : 'X', String(x))
  params.set(is13 ? 'J' : 'Y', String(y))
  params.set('INFO_FORMAT', infoFormat)
  params.set('FEATURE_COUNT', '10')
  params.set('FORMAT', 'image/png')
  u.search = params.toString()
  u.hash = ''
  return u.toString()
}

function truncateText(text: string, maxBytes = STUDIO_WMS_TEXT_MAX_BYTES): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return { text, truncated: false }
  // 按字符安全截断
  let out = buf.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD+$/g, '')
  out += '\n…（已截断）'
  return { text: out, truncated: true }
}

function collectPropertiesRows(value: unknown): { rows: Array<Record<string, unknown>>; truncated: boolean } {
  const rows: Array<Record<string, unknown>> = []
  const toRow = (item: unknown): Record<string, unknown> | null => {
    if (isRecord(item)) {
      if (isRecord(item.properties)) return { ...item.properties }
      if (isRecord(item.attributes)) return { ...item.attributes }
      return { ...item }
    }
    return null
  }
  const pushArray = (arr: unknown[]): boolean => {
    for (const item of arr) {
      const row = toRow(item)
      if (!row) continue
      if (rows.length >= STUDIO_WMS_MAX_FEATURES) return true
      rows.push(row)
    }
    return false
  }
  let truncated = false
  if (Array.isArray(value)) {
    truncated = pushArray(value)
    return { rows, truncated }
  }
  if (!isRecord(value)) return { rows, truncated }
  if (Array.isArray(value.features)) {
    truncated = pushArray(value.features)
    return { rows, truncated }
  }
  if (Array.isArray(value.results)) {
    truncated = pushArray(value.results)
    return { rows, truncated }
  }
  if (Array.isArray(value.rows)) {
    truncated = pushArray(value.rows)
    return { rows, truncated }
  }
  // 首层对象数组
  for (const v of Object.values(value)) {
    if (Array.isArray(v)) {
      truncated = pushArray(v)
      break
    }
  }
  if (rows.length === 0) {
    const row = toRow(value)
    if (row && Object.keys(row).length > 0) rows.push(row)
  }
  return { rows, truncated }
}

/** 解析 WMS GetFeatureInfo 响应体（JSON 特征 / 纯文本 / HTML 去标签纯文本）。 */
export function parseWmsFeatureInfoResponse(
  contentType: string,
  text: string,
): Omit<StudioWmsQueryResponse, 'serviceId'> {
  const ct = (contentType || '').toLowerCase()
  const trimmed = text.trim()
  const isJson = ct.includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[')
  if (isJson) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      const { rows, truncated } = collectPropertiesRows(parsed)
      return { kind: 'json', features: rows.map((properties) => ({ properties })), ...(truncated ? { truncated: true } : {}) }
    } catch {
      // 回退文本展示
    }
  }
  const looksHtml = ct.includes('html') || /^<!doctype html|<html[\s>]/i.test(trimmed)
  if (looksHtml) {
    const plain = htmlToPlainText(trimmed)
    const t = truncateText(plain)
    return { kind: 'text', text: t.text, wasHtml: true, ...(t.truncated ? { truncated: true } : {}) }
  }
  const t = truncateText(text)
  return { kind: 'text', text: t.text, ...(t.truncated ? { truncated: true } : {}) }
}

/**
 * 执行 WMS GetFeatureInfo 点查：按 INFO_FORMAT 依次尝试（显式指定则仅尝试该格式）。
 * Execute a WMS GetFeatureInfo point query, trying INFO_FORMAT values in order (single format when explicitly provided).
 */
export async function wmsQuery(
  ctx: AdapterContext,
  service: SqlOnlineService,
  body: StudioWmsQueryBody,
): Promise<StudioWmsQueryResponse> {
  if (!service.wmsOnly || !service.wms?.queryable) {
    throw new StudioError('SERVICE_NOT_QUERYABLE', '该 WMS 图层未声明 queryable=1，无法点查', 400)
  }
  // 先做点查参数校验（抛出 INVALID_POINT / SERVICE_NOT_QUERYABLE）
  validateWmsPointQuery(service, body)
  const requestedFormat = typeof body.infoFormat === 'string' && body.infoFormat.trim() ? body.infoFormat.trim() : ''
  const formats = requestedFormat ? [requestedFormat] : ['application/json', 'application/geo+json', 'text/plain', 'text/html']
  let lastErr: unknown = null
  for (const fmt of formats) {
    const url = buildWmsGetFeatureInfoUrl(service, body, fmt)
    try {
      const { text, result } = await fetchText(ctx, url, {
        maxBytes: Math.max(STUDIO_WMS_TEXT_MAX_BYTES * 4, 256 * 1024),
        timeoutMs: STUDIO_SERVICE_REQUEST_TIMEOUT_MS,
        rejectHtml: false,
        what: 'WMS GetFeatureInfo',
      })
      // JSON 格式请求但服务返回 HTML：若还有后续格式候选，先尝试后续格式
      const ct = result.contentType.toLowerCase()
      const looksHtml = ct.includes('html') || /^<!doctype html|<html[\s>]/i.test(text.trim())
      if (looksHtml && !requestedFormat && !fmt.includes('html')) {
        lastErr = new StudioError('SERVICE_PARSE_ERROR', '服务返回 HTML 页面', 400)
        continue
      }
      if (fmt.includes('json') && looksHtml) {
        lastErr = new StudioError('SERVICE_PARSE_ERROR', '请求 JSON 但服务返回 HTML 页面', 400)
        continue
      }
      if (fmt.includes('json') && !looksHtml) {
        // 明确 JSON 格式但内容解析不出 JSON 且非文本 → 尝试下一格式
        try {
          JSON.parse(text)
        } catch {
          lastErr = new StudioError('SERVICE_PARSE_ERROR', 'WMS GetFeatureInfo 返回的 JSON 无法解析', 400)
          continue
        }
      }
      const parsed = parseWmsFeatureInfoResponse(result.contentType, text)
      return { serviceId: service.id, ...parsed }
    } catch (err) {
      lastErr = err
      if (err instanceof StudioError && (err.code === 'SSRF_BLOCKED' || err.code === 'INVALID_URL' || err.code === 'SERVICE_TIMEOUT' || err.code === 'INVALID_POINT' || err.code === 'SERVICE_NOT_QUERYABLE')) {
        throw err
      }
      // 其它错误（如该 INFO_FORMAT 返回 400）尝试下一格式
    }
  }
  if (lastErr instanceof StudioError) throw lastErr
  throw new StudioError('SERVICE_HTTP_ERROR', `WMS 点查失败：${lastErr instanceof Error ? lastErr.message : String(lastErr)}`, 502)
}
