/**
 * /webgis/* HTTP 层工具：JSON 响应、请求体读取、附件下载、浏览器信任围栏与静态资源白名单。
 * 拆分自 src/index.ts（原模块级函数与请求体上限常量）。
 * HTTP utilities for /webgis/* routes: JSON responses, body reader, attachment downloads, browser trust boundary, and static asset allowlist.
 * Extracted from src/index.ts (former module-level helpers and body size constants).
 */
import { readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import {
  MAX_BROWSER_UPLOAD_BYTES, MAX_IMPORT_BODY_BYTES, MAX_LAYER_ACTION_BODY_BYTES,
} from './upload-limits.js'

/**
 * 安全 JSON 序列化：
 * - 自动将 BigInt 转为安全整数或十进制字符串（防止 DuckDB/PostGIS BIGINT 触发 TypeError）；
 * - 遇到循环引用时自动替换为 '[Circular]'，避免抛错导致响应流半途中断。
 * Safe JSON serialization:
 * - Converts BigInt to safe Number or decimal string (prevents TypeError on DuckDB/PostGIS BIGINT values);
 * - Replaces circular references with '[Circular]' to avoid mid-stream response errors.
 */
export function safeJsonStringify(body: unknown): string {
  const replacer = (_key: string, value: unknown): unknown => {
    if (typeof value === 'bigint') {
      if (value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)) {
        return Number(value)
      }
      return value.toString()
    }
    return value
  }
  try {
    return JSON.stringify(body, replacer)
  } catch {
    const seen = new WeakSet<object>()
    return JSON.stringify(body, (_key, value: unknown) => {
      if (typeof value === 'bigint') {
        if (value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)) {
          return Number(value)
        }
        return value.toString()
      }
      if (typeof value === 'object' && value !== null) {
        if (seen.has(value)) return '[Circular]'
        seen.add(value)
      }
      return value
    })
  }
}

export function json(res: import('node:http').ServerResponse, body: unknown): void {
  if (res.headersSent || res.writableEnded) {
    if (!res.writableEnded) res.end()
    return
  }
  // 先完成序列化再写响应头，确保即便 body 序列化异常也不会导致 headersSent 后二次 writeHead 触发 ERR_HTTP_HEADERS_SENT / Serialize payload before writeHead so serialization errors never trigger a second writeHead (ERR_HTTP_HEADERS_SENT).
  const payload = safeJsonStringify(body)
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(payload)
}

export function jsonError(res: import('node:http').ServerResponse, status: number, message: string, code?: string): void {
  if (res.headersSent || res.writableEnded) {
    if (!res.writableEnded) res.end()
    return
  }
  const payload = safeJsonStringify(code ? { ok: false, message, code } : { ok: false, message })
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(payload)
}

/** 带结构化 details 的错误响应（校验错误列表、当前冲突版本等）。 / Error response with structured details (validation errors, current conflict version). */
export function jsonErrorWithDetails(
  res: import('node:http').ServerResponse,
  status: number,
  message: string,
  code?: string,
  details?: unknown,
): void {
  if (res.headersSent || res.writableEnded) {
    if (!res.writableEnded) res.end()
    return
  }
  const body: Record<string, unknown> = { ok: false, message }
  if (code) body.code = code
  if (details !== undefined) body.details = details
  const payload = safeJsonStringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(payload)
}

/** pick 上报请求体上限：坐标 + 要素 + base64 截图（1024px PNG 通常 < 2MB，留足余量）。 / Max body size for pick reports: coords + features + base64 screenshot (1024px PNG is usually < 2MB, with generous headroom). */
export const MAX_PICK_BODY = 16 * 1024 * 1024

/** 图层面板操作请求体上限（见 upload-limits）。 / Max body size for layer panel action requests (see upload-limits). */
export const MAX_LAYER_ACTION_BODY = MAX_LAYER_ACTION_BODY_BYTES
/** 导入请求体上限：base64 膨胀 4/3，解码后字节数另按 MAX_IMPORT_BYTES 限。 / Max import request body size: accounts for 4/3 base64 expansion; decoded bytes are capped separately by MAX_IMPORT_BYTES. */
export const MAX_IMPORT_BODY = MAX_IMPORT_BODY_BYTES
/** 导入文件解码后的字节上限（与 loadShapefile / readDatasetText 一致）。 / Max decoded byte size for imported files (aligned with loadShapefile / readDatasetText). */
export const MAX_IMPORT_BYTES = MAX_BROWSER_UPLOAD_BYTES

/** 附件下载文件名：Content-Disposition 需要 ASCII 兜底 + UTF-8 编码名。 / Attachment download filenames: Content-Disposition requires an ASCII fallback plus a UTF-8 encoded filename. */
export function exportName(name: string, ext: string): { ascii: string; utf8enc: string; sanitized: string; asciiBase: string } {
  const bad = new Set(['"', '\\', '/', ':', '*', '?', '<', '>', '|'])
  const cleaned = Array.from(name)
    .map((ch) => (bad.has(ch) || ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? '_' : ch))
    .join('')
    .trim()
  const sanitized = cleaned || 'layer'
  const asciiBase = Array.from(sanitized).map((ch) => (ch.charCodeAt(0) > 126 ? '_' : ch)).join('')
  return {
    ascii: `${asciiBase}.${ext}`,
    utf8enc: encodeURIComponent(`${sanitized}.${ext}`),
    sanitized,
    asciiBase,
  }
}

/** 以附件形式下载响应体（统一转为 Buffer 并附带 content-length，确保桌面端/浏览器准确保存字节流）。 / Send response body as a downloadable attachment (converted to Buffer with content-length so desktop/browsers save exact bytes). */
export function download(
  res: import('node:http').ServerResponse,
  body: string | Uint8Array,
  asciiName: string,
  utf8enc: string,
  contentType: string,
): void {
  if (res.headersSent || res.writableEnded) {
    if (!res.writableEnded) res.end()
    return
  }
  const buf = typeof body === 'string'
    ? Buffer.from(body, 'utf8')
    : Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  res.writeHead(200, {
    'content-type': contentType,
    'content-length': String(buf.byteLength),
    'content-disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${utf8enc}`,
    'cache-control': 'no-store',
  })
  res.end(buf)
}

/** 读取请求体为 UTF-8 字符串，超限则拒绝（防止超大 body）。 / Read request body as UTF-8 string and reject if maxBytes is exceeded (guards against oversized payloads). */
export function readBody(req: import('node:http').IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export function notFound(res: import('node:http').ServerResponse, message: string): void {
  if (res.headersSent || res.writableEnded) {
    if (!res.writableEnded) res.end()
    return
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
  res.end(message)
}

/** 读请求头为单字符串（数组/缺失返回 undefined）。 / Read a single string header value (returns undefined if missing or an array). */
export function headerString(req: import('node:http').IncomingMessage, name: string): string | undefined {
  const v = req.headers[name]
  return typeof v === 'string' && v ? v : undefined
}

/** 主机名是否回环（localhost / [::1] / 127.x.x.x）。 / Check whether hostname is loopback (localhost / [::1] / 127.x.x.x). */
function isLoopbackHostname(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '[::1]') return true
  const parts = hostname.split('.')
  if (parts.length !== 4 || parts[0] !== '127') return false
  return parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)
}

/** 请求 Host 头是否为本机回环地址（用于无 Origin 或 sandboxed opaque Origin 的令牌化只读静态资产）。 / Check if request Host header resolves to a local loopback address (used for tokenized read-only static assets with absent or opaque sandboxed Origin). */
export function isLoopbackHost(req: import('node:http').IncomingMessage): boolean {
  const host = req.headers.host
  if (typeof host !== 'string' || !host) return false
  let hostname: string
  try {
    hostname = new URL(`http://${host}`).hostname
  } catch {
    return false
  }
  return isLoopbackHostname(hostname)
}

/**
 * /webgis/* 路由的浏览器信任围栏（对照 DSH /api 的 isTrustedApiRequest）：
 * - Host 头必须解析为回环地址（防 DNS rebinding——rebinding 时 Host 是攻击者域名）；
 * - sec-fetch-site: cross-site 直接拒绝（跨站请求，含跨站 POST 的 CSRF 面）；
 * - Origin 若存在必须等于请求主机（同源）；无 Origin（非浏览器/同源 GET）放行。
 * Browser trust boundary for /webgis/* routes (modeled after DSH /api isTrustedApiRequest):
 * - Host header must resolve to a loopback address (prevents DNS rebinding where Host is attacker domain);
 * - Rejects `sec-fetch-site: cross-site` immediately (blocks cross-site requests and POST CSRF);
 * - If Origin is present, its host must match Host (same-origin); absent Origin (non-browser or same-origin GET) is allowed.
 */
export function isTrustedLocalRequest(req: import('node:http').IncomingMessage): boolean {
  if (!isLoopbackHost(req)) return false
  const host = req.headers.host as string
  if (req.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin === '') return true
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

/**
 * 白名单静态资源服务（文件名固定；earcut-worker.js → earcut-worker.min.js 实际文件）。
 * Allowlisted static asset server (fixed filenames; earcut-worker.js maps to earcut-worker.min.js).
 *
 * ⚠️ 缓存策略：chunk 的 URL 固定（`/webgis/assets/gis.js`，没有版本号或 hash），所以**不能**用
 * `max-age` 直接长缓存 —— 重新构建后浏览器会继续跑旧 chunk 最长一小时，表现为「代码改了但没生效」。
 * 这里用 `no-cache` + ETag：每次都向 host 校验（内容没变就是一次廉价的 304），构建一变立刻生效。
 * Cache strategy: chunk URLs are fixed (no version or hash), so long `max-age` caching must not be used
 * (otherwise browsers run stale chunks after rebuilds). Using `no-cache` + ETag forces cheap 304 revalidation and picks up rebuilds immediately.
 */
export async function serveAsset(
  req: import('node:http').IncomingMessage,
  res: import('node:http').ServerResponse,
  file: string,
): Promise<void> {
  if (file !== 'maplibre-gl.css' && file !== 'maplibre-gl-csp-worker.js' && file !== 'earcut-worker.min.js'
    && file !== 'gis.js' && file !== 'deck.js' && file !== 'tile3d.js' && file !== 'draw.js' && file !== 'export.js'
    && file !== 'draco_decoder.wasm' && file !== 'draco_wasm_wrapper.js'
    && file !== 'sqlstudio.js' && file !== 'dash.js') {
    return notFound(res, 'forbidden asset')
  }
  const path = fileURLToPath(new URL(`../assets/${file}`, import.meta.url))
  try {
    const body = await readFile(path)
    const type = file.endsWith('.css')
      ? 'text/css; charset=utf-8'
      : file.endsWith('.wasm')
        ? 'application/wasm'
        : 'application/javascript; charset=utf-8'
    // ETag 用内容长度 + 修改时间：构建一次变一次，够用且不用算哈希 / ETag from byte length + mtimeMs: changes on every rebuild without hashing overhead
    const { mtimeMs } = await stat(path)
    const etag = `W/"${body.byteLength}-${Math.round(mtimeMs)}"`
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { etag, 'cache-control': 'no-cache' })
      return void res.end()
    }
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache', etag })
    res.end(body)
  } catch {
    notFound(res, 'asset not found')
  }
}
