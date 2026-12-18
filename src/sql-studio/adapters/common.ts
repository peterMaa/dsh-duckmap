/**
 * 在线服务适配器公共工具：URL 校验/合并、受限抓取（经注入 fetch 实现 SSRF 防护）、错误映射、JSON/字段工具。
 * Shared adapter utilities: URL validation/merging, guarded fetch (through injected fetch with SSRF protection), error mapping, JSON/field helpers.
 */
import type { Geometry } from 'geojson'
import { StudioError, asStudioError } from '../errors.js'
import { STUDIO_SERVICE_REQUEST_TIMEOUT_MS } from '../limits.js'
import type { SqlServiceField, StudioFetchFn, StudioFetchOptions, StudioFetchResult } from '../types.js'

export interface AdapterContext {
  fetch: StudioFetchFn
  now: () => number
}

export const XML_CONTENT_TYPES = [
  'text/xml',
  'application/xml',
  'application/vnd.ogc.wfs_capabilities+xml',
  'application/vnd.ogc.wms_xml',
  'application/vnd.ogc.se_xml',
  'application/gml+xml',
  'application/vnd.ogc.gml',
]

export const JSON_CONTENT_TYPES = [
  'application/json',
  'application/geo+json',
  'application/vnd.geo+json',
  'application/problem+json',
  'text/plain',
]

export const GEOJSON_CONTENT_TYPES = [
  'application/json',
  'application/geo+json',
  'application/vnd.geo+json',
  'text/plain',
]

export const GML_CONTENT_TYPES = [
  'application/gml+xml',
  'text/xml',
  'application/xml',
  'application/vnd.ogc.gml',
  'text/plain',
]

/** 规范化校验服务 URL：仅 http(s)、≤2048、去 fragment、禁止内嵌凭据。 */
export function normalizeServiceUrl(raw: unknown): string {
  if (typeof raw !== 'string') throw new StudioError('INVALID_URL', '缺少服务 URL', 400)
  const trimmed = raw.trim()
  if (!trimmed) throw new StudioError('INVALID_URL', '服务 URL 不能为空', 400)
  if (trimmed.length > 2048) throw new StudioError('INVALID_URL', '服务 URL 超过 2048 字符上限', 400)
  let u: URL
  try {
    u = new URL(trimmed)
  } catch {
    throw new StudioError('INVALID_URL', 'URL 不合法', 400)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new StudioError('INVALID_URL', '仅支持 http(s) URL', 400)
  }
  if (u.username || u.password) {
    throw new StudioError('INVALID_URL', '不支持在 URL 中携带用户名/密码', 400)
  }
  u.hash = ''
  return u.toString()
}

/** 合并查询参数（默认覆盖同名参数）。 / Merge query params (overwrites existing by default). */
export function setUrlParams(rawUrl: string, params: Record<string, string | undefined>, overwrite = true): string {
  let u: URL
  try {
    u = new URL(rawUrl)
  } catch {
    throw new StudioError('INVALID_URL', 'URL 不合法', 400)
  }
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue
    if (overwrite || !u.searchParams.has(k)) u.searchParams.set(k, v)
  }
  u.hash = ''
  return u.toString()
}

export function getUrlParam(rawUrl: string, name: string): string | null {
  try {
    return new URL(rawUrl).searchParams.get(name)
  } catch {
    return null
  }
}

export function sameOrigin(a: string, b: string): boolean {
  try {
    const ua = new URL(a)
    const ub = new URL(b)
    return ua.protocol === ub.protocol && ua.hostname === ub.hostname && ua.port === ub.port
  } catch {
    return false
  }
}

export function validateBbox(input: unknown): [number, number, number, number] {
  if (!Array.isArray(input) || input.length !== 4) {
    throw new StudioError('INVALID_BBOX', 'bbox 必须是 [minLon, minLat, maxLon, maxLat]', 400)
  }
  const nums = input.map((v) => (typeof v === 'number' ? v : Number(v)))
  if (nums.some((n) => !Number.isFinite(n))) {
    throw new StudioError('INVALID_BBOX', 'bbox 包含非法数值', 400)
  }
  const [w, s, e, n] = nums as [number, number, number, number]
  if (s < -90 || n > 90 || w < -180 || e > 180 || w >= e || s >= n) {
    throw new StudioError('INVALID_BBOX', 'bbox 超出 WGS84 范围或 min >= max', 400)
  }
  return [w, s, e, n]
}

export function formatBbox(bbox: [number, number, number, number]): string {
  return bbox.map((n) => String(n)).join(',')
}

export function decodeBuffer(buffer: Buffer): string {
  return buffer.toString('utf8').replace(/^\uFEFF/, '')
}

/** 解析 JSON 文本；失败 → SERVICE_PARSE_ERROR。 / Parse JSON text; failure -> SERVICE_PARSE_ERROR. */
export function parseJsonText(text: string, what = '服务响应'): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new StudioError('SERVICE_PARSE_ERROR', `${what}不是合法 JSON`, 400)
  }
}

export interface FetchTextOptions {
  maxBytes: number
  timeoutMs?: number
  allowedContentTypes?: string[]
  rejectHtml?: boolean
  method?: 'GET' | 'POST'
  body?: string
  /** 加载总截止时间（ms epoch）；到期 → SERVICE_TIMEOUT。 / Load deadline (epoch ms); expired -> SERVICE_TIMEOUT. */
  deadline?: number
  /** 调用方自定义错误码（探测阶段将网络错误映射为 PROBE_FAILED 等）。 / Caller error code override. */
  failureCode?: string
  what?: string
}

/** 经注入 fetch 抓取并解码为文本；统一错误映射（SSRF_BLOCKED / SERVICE_TIMEOUT / SERVICE_HTTP_ERROR …）。 */
export async function fetchText(ctx: AdapterContext, url: string, opts: FetchTextOptions): Promise<{ text: string; result: StudioFetchResult }> {
  const what = opts.what ?? '服务'
  let timeoutMs = opts.timeoutMs ?? STUDIO_SERVICE_REQUEST_TIMEOUT_MS
  if (opts.deadline !== undefined) {
    const remaining = opts.deadline - ctx.now()
    if (remaining <= 0) throw new StudioError('SERVICE_TIMEOUT', `${what}请求超时（超过加载总时限）`, 504)
    timeoutMs = Math.min(timeoutMs, remaining)
  }
  const fetchOpts: StudioFetchOptions = {
    maxBytes: opts.maxBytes,
    timeoutMs,
    ...(opts.allowedContentTypes ? { allowedContentTypes: opts.allowedContentTypes } : {}),
    ...(opts.rejectHtml !== undefined ? { rejectHtml: opts.rejectHtml } : {}),
    ...(opts.method ? { method: opts.method } : {}),
    ...(opts.body !== undefined ? { body: opts.body } : {}),
  }
  try {
    const result = await ctx.fetch(url, fetchOpts)
    return { text: decodeBuffer(result.buffer), result }
  } catch (err) {
    throw mapFetchError(err, what, opts.failureCode)
  }
}

/** 映射抓取异常到 StudioError 错误码。 / Map fetch errors to StudioError codes. */
export function mapFetchError(err: unknown, what: string, failureCode?: string): StudioError {
  if (err instanceof StudioError) return err
  const e = err as { code?: unknown; message?: unknown; status?: unknown }
  const code = typeof e?.code === 'string' ? e.code : ''
  const rawMsg = typeof e?.message === 'string' ? e.message : String(err)
  const msg = rawMsg || `${what}请求失败`
  switch (code) {
    case 'INVALID_URL':
      return new StudioError('INVALID_URL', msg, 400)
    case 'SSRF_BLOCKED':
      return new StudioError('SSRF_BLOCKED', '目标为内网/回环地址，已被安全策略拒绝', 400)
    case 'TIMEOUT':
      return new StudioError('SERVICE_TIMEOUT', `${what}请求超时`, 504)
    case 'HTTP_ERROR': {
      const status = typeof e.status === 'number' ? e.status : undefined
      const finalCode = failureCode ?? 'SERVICE_HTTP_ERROR'
      return new StudioError(finalCode, status ? `${what}返回 HTTP ${status}` : msg, status && status >= 500 ? 502 : 502)
    }
    case 'HTML_REJECTED':
      return new StudioError(failureCode ?? 'SERVICE_HTTP_ERROR', `${what}返回 HTML 页面（可能为登录页或错误页），已拒绝`, 502)
    case 'CONTENT_TYPE':
      return new StudioError(failureCode ?? 'SERVICE_UNSUPPORTED', `${what}响应类型不受支持：${msg}`, 400)
    case 'TOO_LARGE':
      return new StudioError(failureCode ?? 'SERVICE_HTTP_ERROR', `${what}响应超过大小上限`, 502)
    case 'DNS_ERROR':
    case 'NETWORK_ERROR':
    case 'REDIRECT':
      return new StudioError(failureCode ?? 'SERVICE_FETCH_FAILED', `${what}请求失败：${msg}`, 502)
    default:
      return asStudioError(err, failureCode ?? 'SERVICE_FETCH_FAILED', 502)
  }
}

/** esri 字段类型 → DuckDB 类型提示。 / esri field type -> DuckDB type hint. */
export function mapEsriFieldType(type: string): string {
  switch (type) {
    case 'esriFieldTypeOID':
    case 'esriFieldTypeInteger':
    case 'esriFieldTypeSmallInteger':
    case 'esriFieldTypeBigInteger':
      return 'BIGINT'
    case 'esriFieldTypeDouble':
    case 'esriFieldTypeSingle':
      return 'DOUBLE'
    case 'esriFieldTypeDate':
    case 'esriFieldTypeDateOnly':
    case 'esriFieldTypeTimestampOffset':
      return 'TIMESTAMP'
    case 'esriFieldTypeGeometry':
      return 'GEOMETRY'
    case 'esriFieldTypeGlobalID':
    case 'esriFieldTypeGUID':
    case 'esriFieldTypeXML':
      return 'VARCHAR'
    case 'esriFieldTypeString':
    default:
      return 'VARCHAR'
  }
}

/** XSD 类型 → DuckDB 类型提示。 / XSD type -> DuckDB type hint. */
export function mapXsdType(type: string): string {
  const local = type.includes(':') ? type.slice(type.lastIndexOf(':') + 1) : type
  switch (local.toLowerCase()) {
    case 'int':
    case 'integer':
    case 'long':
    case 'short':
    case 'byte':
    case 'nonnegativeinteger':
    case 'positiveinteger':
    case 'unsignedint':
    case 'unsignedlong':
      return 'BIGINT'
    case 'float':
    case 'double':
    case 'decimal':
      return 'DOUBLE'
    case 'boolean':
      return 'BOOLEAN'
    case 'date':
    case 'datetime':
    case 'time':
      return 'TIMESTAMP'
    default:
      return 'VARCHAR'
  }
}

/** 合并字段列表（按名称去重，保持首次出现顺序）。 / Merge fields by name preserving first-seen order. */
export function mergeFields(...lists: Array<SqlServiceField[] | undefined>): SqlServiceField[] {
  const out: SqlServiceField[] = []
  const seen = new Set<string>()
  for (const list of lists) {
    for (const f of list ?? []) {
      if (!f || typeof f.name !== 'string' || !f.name) continue
      const key = f.name.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(f)
    }
  }
  return out
}

/** 从一组属性对象推断字段（类型取首次非空值）。 / Infer fields from property objects (type from first non-null value). */
export function inferFieldsFromProperties(propsList: Array<Record<string, unknown>>): SqlServiceField[] {
  const fields: SqlServiceField[] = []
  const seen = new Set<string>()
  for (const props of propsList) {
    for (const [name, v] of Object.entries(props ?? {})) {
      const key = name.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      let type = 'VARCHAR'
      if (typeof v === 'number') type = Number.isInteger(v) ? 'BIGINT' : 'DOUBLE'
      else if (typeof v === 'boolean') type = 'BOOLEAN'
      fields.push({ name, type })
    }
  }
  return fields
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

export function isValidGeometry(g: unknown): g is Geometry {
  if (!isRecord(g)) return false
  return typeof g.type === 'string' && ('coordinates' in g || g.type === 'GeometryCollection')
}

/** 轻量 HTML → 纯文本（去 script/style/标签、解码基本实体），用于 WMS GetFeatureInfo HTML 响应。 */
export function htmlToPlainText(html: string): string {
  let s = html
  s = s.replace(/<!--[\s\S]*?-->/g, ' ')
  s = s.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
  s = s.replace(/<br\s*\/?>/gi, '\n')
  s = s.replace(/<\/(p|div|tr|li|h[1-6]|table)>/gi, '\n')
  s = s.replace(/<\/(td|th)>/gi, '\t')
  s = s.replace(/<[^>]+>/g, '')
  s = s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const cp = parseInt(hex, 16)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const cp = parseInt(dec, 10)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&amp;/gi, '&')
  s = s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim()
  return s
}
