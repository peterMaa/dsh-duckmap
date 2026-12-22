/**
 * SSRF 防护的数据抓取层：供 `webgis_load_dataset` 与 SQL Console 在线服务（WFS / OGC API Features / ArcGIS / WMS）使用。
 * SSRF-protected data fetching layer used by `webgis_load_dataset` and SQL Console online services (WFS / OGC API Features / ArcGIS / WMS).
 *
 * 修复「任意 http(s) 地址可被读取」的 SSRF 面：
 * - 解析主机名并对**每个**解析出的 IP 做内网/回环/链路本地/保留地址黑名单，命中任一即拒绝；
 * - 手动控制重定向（最多 MAX_REDIRECTS 跳，每跳重新做一次 IP 检查——防跟随重定向逃逸到内网）；
 * - 拒绝 HTML 内容类型（登录页/错误页/门户页常以 text/html 返回）；
 * - 支持 POST（表单体）/内容类型白名单；
 * - 大小上限（流式累计）+ 超时。
 * 纯函数 `isBlockedIp` 导出供单测。
 */
import dns from 'node:dns/promises'
import { isIP } from 'node:net'

/** 重定向最大跳数（0 = 不跟随）。 / Maximum redirect hops (0 = do not follow redirects). */
export const MAX_REDIRECTS = 3

/** 带错误码的抓取异常（SQL Console 路由据此映射 HTTP 状态 / 错误码）。 / Coded fetch error (mapped to HTTP status/codes by SQL Console routes). */
export class FetchDataError extends Error {
  readonly code: string
  readonly status?: number
  constructor(code: string, message: string, status?: number) {
    super(message)
    this.name = 'FetchDataError'
    this.code = code
    this.status = status
  }
}

/**
 * 某 IP 地址是否属于不可访问范围（内网/回环/链路本地/保留/组播）。
 * 支持 IPv4、IPv6、IPv4-mapped IPv6（::ffff:a.b.c.d）。
 */
export function isBlockedIp(ip: string): boolean {
  if (ip.startsWith('::ffff:')) return isBlockedIp(ip.slice(7))
  if (ip === '::1' || ip === '::') return true
  if (ip.startsWith('fe80:') || ip.startsWith('fe9:') || ip.startsWith('fea:') || ip.startsWith('feb:')) return true
  if (/^f[cd][0-9a-f]/i.test(ip)) return true
  if (ip.includes('.')) {
    // IPv4 点分；IPv6 未命中上述范围（公网）放行
  } else {
    return false
  }
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const a = parts[0] ?? 0
  const b = parts[1] ?? 0
  if (a === 0) return true
  if (a === 10) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a >= 224) return true
  return false
}

/** 校验目标主机可访问：IP 字面量直接判黑名单；主机名解析后逐 IP 判黑名单。 */
export async function assertPublicHost(hostname: string): Promise<void> {
  const ipKind = isIP(hostname)
  if (ipKind !== 0) {
    if (isBlockedIp(hostname)) throw new FetchDataError('SSRF_BLOCKED', `目标地址被拒绝（内网/回环地址 ${hostname}）`)
    return
  }
  let addrs: Array<{ address: string }>
  try {
    addrs = await dns.lookup(hostname, { all: true, verbatim: true })
  } catch {
    throw new FetchDataError('DNS_ERROR', `域名解析失败: ${hostname}`)
  }
  if (addrs.length === 0) throw new FetchDataError('DNS_ERROR', `域名解析失败: ${hostname}`)
  for (const { address } of addrs) {
    if (isBlockedIp(address)) throw new FetchDataError('SSRF_BLOCKED', `目标地址被拒绝（内网/回环地址 ${address}）`)
  }
}

export interface FetchDataOptions {
  /** 响应体大小上限（字节）。 / Max response body size in bytes. */
  maxBytes: number
  /** 单请求超时（毫秒），默认 15000。 / Per-request timeout in ms (default 15000). */
  timeoutMs?: number
  /** 是否拒绝 HTML 内容类型，默认 true。 / Whether to reject HTML content types (default true). */
  rejectHtml?: boolean
  /** 允许的响应 Content-Type 列表（精确小写，如 application/json；为空表示不限制）。 / Allowed response content-types (exact lowercase; empty = unrestricted). */
  allowedContentTypes?: string[]
  /** HTTP 方法，默认 GET。 / HTTP method, defaults to GET. */
  method?: 'GET' | 'POST'
  /** POST 请求体（如 application/x-www-form-urlencoded）。 / POST body (e.g. application/x-www-form-urlencoded). */
  body?: string
  /** 额外请求头。 / Extra request headers. */
  headers?: Record<string, string>
}

export interface FetchDataResult {
  buffer: Buffer
  /** 响应 Content-Type（去除参数、小写）；缺失为空串。 / Response Content-Type (parameters stripped, lowercased; empty string if absent). */
  contentType: string
  /** 最终 URL（跟随重定向后）。 / Final URL after following redirects. */
  finalUrl: string
  /** HTTP 状态码。 / HTTP status code. */
  status: number
}

/** 需要按 data URL 后缀检查的格式；HTML 一律拒绝。 / HTML content types rejected unconditionally for data URLs. */
const HTML_TYPES = new Set(['text/html', 'application/xhtml+xml'])

function contentTypeAllowed(actual: string, allowed: string[] | undefined): boolean {
  if (!allowed || allowed.length === 0) return true
  if (!actual) return true // 缺失 Content-Type 时交由解析器兜底 / Missing content-type falls back to parser validation
  const normalized = actual.toLowerCase()
  for (const raw of allowed) {
    const a = raw.toLowerCase()
    if (normalized === a) return true
    if (a.endsWith('/*') && normalized.startsWith(a.slice(0, -1))) return true
    // 结构化后缀：application/json 匹配 application/geo+json / Structured suffix matching
    if (a === 'application/json' && (normalized === 'application/geo+json' || normalized === 'application/problem+json')) return true
    if (a === 'application/xml' && (normalized === 'application/gml+xml' || normalized.endsWith('+xml'))) return true
  }
  return false
}

/**
 * SSRF 安全地抓取 http(s) URL 为字节流：逐跳 IP 检查 + 手动重定向 + 内容类型过滤 + 流式大小上限。
 */
export async function fetchData(url: string, opts: FetchDataOptions): Promise<FetchDataResult> {
  if (!/^https?:\/\//i.test(url)) throw new FetchDataError('INVALID_URL', '仅支持 http(s) URL')
  const rejectHtml = opts.rejectHtml !== false
  let current = url
  let method: 'GET' | 'POST' = opts.method === 'POST' ? 'POST' : 'GET'
  let currentBody: string | undefined = method === 'POST' ? opts.body : undefined

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let u: URL
    try {
      u = new URL(current)
    } catch {
      throw new FetchDataError('INVALID_URL', 'URL 不合法')
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new FetchDataError('INVALID_URL', '仅支持 http(s) URL')
    await assertPublicHost(u.hostname)

    const controller = new AbortController()
    const timeoutMs = opts.timeoutMs ?? 15000
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let res: Response
    try {
      const headers: Record<string, string> = { ...(opts.headers ?? {}) }
      if (method === 'POST' && currentBody !== undefined && !headers['Content-Type'] && !headers['content-type']) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=utf-8'
      }
      res = await fetch(current, {
        redirect: 'manual',
        signal: controller.signal,
        method,
        ...(method === 'POST' && currentBody !== undefined ? { body: currentBody } : {}),
        headers,
      })
    } catch (err) {
      clearTimeout(timer)
      if (controller.signal.aborted) {
        throw new FetchDataError('TIMEOUT', `请求超时（>${timeoutMs}ms）`)
      }
      const msg = err instanceof Error ? err.message : String(err)
      throw new FetchDataError('NETWORK_ERROR', `网络请求失败: ${msg}`)
    }
    try {
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location')
        await res.body?.cancel().catch(() => {})
        if (!loc) throw new FetchDataError('REDIRECT', '重定向缺少 Location 头')
        let nextUrl: string
        try {
          nextUrl = new URL(loc, current).toString()
        } catch {
          throw new FetchDataError('REDIRECT', '重定向 Location 不合法')
        }
        // 303 或 301/302 的 POST 降级为 GET；307/308 保持方法与请求体
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
          method = 'GET'
          currentBody = undefined
        }
        current = nextUrl
        clearTimeout(timer)
        continue
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        throw new FetchDataError('HTTP_ERROR', `HTTP ${res.status} 获取失败`, res.status)
      }
      const contentType = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
      if (rejectHtml && HTML_TYPES.has(contentType)) {
        await res.body?.cancel().catch(() => {})
        throw new FetchDataError('HTML_REJECTED', `拒绝 HTML 响应（可能被重定向到登录页/错误页）: ${contentType}`)
      }
      if (!contentTypeAllowed(contentType, opts.allowedContentTypes)) {
        await res.body?.cancel().catch(() => {})
        throw new FetchDataError('CONTENT_TYPE', `不支持的响应类型: ${contentType || '(空)'}`)
      }
      const declared = Number(res.headers.get('content-length') ?? '')
      if (Number.isFinite(declared) && declared > opts.maxBytes) {
        await res.body?.cancel().catch(() => {})
        throw new FetchDataError('TOO_LARGE', `数据超过 ${Math.round(opts.maxBytes / 1024 / 1024)}MB 上限`)
      }
      const chunks: Buffer[] = []
      let total = 0
      const bodyAny = res.body as unknown as { getReader?: unknown } | null
      if (res.body && typeof bodyAny?.getReader === 'function') {
        const reader = res.body.getReader()
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            if (!value) continue
            const buf = Buffer.from(value)
            total += buf.byteLength
            if (total > opts.maxBytes) {
              try { await reader.cancel() } catch { /* 忽略 / ignore */ }
              throw new FetchDataError('TOO_LARGE', `数据超过 ${Math.round(opts.maxBytes / 1024 / 1024)}MB 上限`)
            }
            chunks.push(buf)
          }
        } catch (err) {
          if (err instanceof FetchDataError) throw err
          if (controller.signal.aborted) throw new FetchDataError('TIMEOUT', `请求超时（>${timeoutMs}ms）`)
          throw err
        }
      } else {
        const buf = Buffer.from(await res.arrayBuffer())
        if (buf.byteLength > opts.maxBytes) {
          throw new FetchDataError('TOO_LARGE', `数据超过 ${Math.round(opts.maxBytes / 1024 / 1024)}MB 上限`)
        }
        chunks.push(buf)
        total = buf.byteLength
      }
      return { buffer: Buffer.concat(chunks, total), contentType, finalUrl: current, status: res.status }
    } catch (err) {
      if (err instanceof FetchDataError) throw err
      if (controller.signal.aborted) throw new FetchDataError('TIMEOUT', `请求超时（>${timeoutMs}ms）`)
      throw new FetchDataError('NETWORK_ERROR', `网络请求失败: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      clearTimeout(timer)
    }
  }
  throw new FetchDataError('REDIRECT', `重定向超过 ${MAX_REDIRECTS} 跳`)
}
