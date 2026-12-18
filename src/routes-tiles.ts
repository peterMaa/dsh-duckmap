/**
 * 本地离线瓦片令牌路由：
 * - GET/HEAD/OPTIONS /webgis/tiles/<token>/{z}/{x}/{y}.{png|jpg|jpeg|webp|pbf|mvt}
 * - GET/HEAD        /webgis/tiles/<token>/tilejson.json
 * - POST            /webgis/tiles/<token>/feature（矢量瓦片要素检索）
 * 安全语义：严格 32 位 hex 令牌 + 坐标范围校验；非法 z/x/y 400；格式不符 / 无效或已吊销令牌 404；
 * 归档缺失瓦片返回 204 No Content（MapLibre 原生兼容，避免 404 刷屏）；损坏/解压超限 404 TILE_CORRUPT。
 * Tokenized routes for local offline tiles. Missing tiles in a valid archive return 204 No Content.
 */
import type { RouteHandler } from './route-shared.js'
import { jsonError, readBody, safeJsonStringify } from './http-utils.js'
import { MAX_INSPECT_BODY_BYTES } from './upload-limits.js'
import { TileArchiveError } from './tiles/errors.js'
import {
  buildTileJsonByToken, findTileFeaturesByToken, getTileArchiveInfo, getTileBytesByToken,
} from './tiles/archive-manager.js'
import { contentTypeForFormat, formatFromExt } from './tiles/meta.js'
import { TileCorruptError } from './tiles/mvt.js'

export const TILE_PATH_RE = /^\/webgis\/tiles\/([a-f0-9]{32})\/(\d+)\/(\d+)\/(\d+)\.(png|jpg|jpeg|webp|pbf|mvt)$/
export const TILE_JSON_PATH_RE = /^\/webgis\/tiles\/([a-f0-9]{32})\/tilejson\.json$/
export const TILE_FEATURE_PATH_RE = /^\/webgis\/tiles\/([a-f0-9]{32})\/feature$/

/**
 * 令牌化只读静态瓦片请求判定（信任围栏特例）：仅 GET/HEAD/OPTIONS 且不含 /feature（要素检索是 POST，需要完整同源围栏）。
 * Tokenized read-only static tile request classifier (trust-fence special case): GET/HEAD/OPTIONS only, excluding /feature.
 */
export function isTileTokenStaticRead(method: string, pathname: string): boolean {
  const m = (method || 'GET').toUpperCase()
  return pathname.startsWith('/webgis/tiles/')
    && (m === 'GET' || m === 'HEAD' || m === 'OPTIONS')
    && !pathname.endsWith('/feature')
}

const TILE_CACHE_CONTROL = 'private, max-age=300'

function tileCors(allowMethods: string): Record<string, string> {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': allowMethods,
    'access-control-allow-headers': '*',
    'cache-control': 'no-store',
  }
}

function jsonWithHeaders(
  res: import('node:http').ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string>,
): void {
  if (res.headersSent || res.writableEnded) {
    if (!res.writableEnded) res.end()
    return
  }
  const payload = safeJsonStringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers })
  res.end(payload)
}

/** 严格解析坐标（字符串必须是非负十进制整数，避免 Number('')===0 之类宽松转换）。 / Strict coordinate parsing (rejects empty/non-digit strings; Number('') === 0 must not pass). */
function parseCoord(v: string | number): number {
  if (typeof v === 'number') return v
  if (typeof v !== 'string' || !/^\d+$/.test(v)) return Number.NaN
  return Number(v)
}

/** 解析并校验瓦片 z/x/y（z∈[0,30]，x,y∈[0,2^z-1]）。 / Parse and validate tile z/x/y. */
export function validateTileCoord(
  zs: string | number,
  xs: string | number,
  ys: string | number,
): { ok: true; z: number; x: number; y: number } | { ok: false; message: string } {
  const z = parseCoord(zs)
  const x = parseCoord(xs)
  const y = parseCoord(ys)
  if (!Number.isSafeInteger(z) || z < 0 || z > 30) {
    return { ok: false, message: '无效的瓦片缩放级别 z（应为 0–30 的整数）' }
  }
  const max = 2 ** z
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || x < 0 || y < 0 || x >= max || y >= max) {
    return { ok: false, message: `无效的瓦片坐标 x/y（z=${z} 时应为 0–${max - 1}）` }
  }
  return { ok: true, z, x, y }
}

export const handleTileAsset: RouteHandler = async (req, res, url, pathname) => {
  const method = (req.method ?? 'GET').toUpperCase()
  const tileM = TILE_PATH_RE.exec(pathname)
  const jsonM = TILE_JSON_PATH_RE.exec(pathname)
  const featM = TILE_FEATURE_PATH_RE.exec(pathname)
  if (!tileM && !jsonM && !featM) {
    return void jsonError(res, 404, '无效的瓦片路由', 'TILE_PATH_INVALID')
  }

  // ---- CORS preflight ----
  if (method === 'OPTIONS') {
    res.writeHead(204, tileCors(tileM ? 'GET, HEAD, OPTIONS' : featM ? 'POST, OPTIONS' : 'GET, HEAD, OPTIONS'))
    return void res.end()
  }

  // ---- 瓦片内容路由 / Tile content route ----
  if (tileM) {
    if (method !== 'GET' && method !== 'HEAD') {
      res.setHeader('allow', 'GET, HEAD, OPTIONS')
      return void jsonError(res, 405, 'method not allowed', 'METHOD_NOT_ALLOWED')
    }
    const token = tileM[1] as string
    const ext = tileM[5] as string
    const coord = validateTileCoord(tileM[2] as string, tileM[3] as string, tileM[4] as string)
    if (!coord.ok) {
      return void jsonError(res, 400, coord.message, 'TILE_COORD_INVALID')
    }
    const fmt = formatFromExt(ext)
    const info = getTileArchiveInfo(token)
    if (!info) {
      return void jsonError(res, 404, '瓦片令牌无效或已失效', 'TILE_TOKEN_UNKNOWN')
    }
    if (!fmt || fmt !== info.format) {
      return void jsonError(res, 404, `瓦片格式不匹配（请求 .${ext}，归档格式为 ${info.format}）`, 'TILE_FORMAT_MISMATCH')
    }
    let data: Uint8Array | null
    try {
      data = await getTileBytesByToken(token, coord.z, coord.x, coord.y)
    } catch (err) {
      if (err instanceof TileCorruptError) {
        return void jsonError(res, 404, err.message, 'TILE_CORRUPT')
      }
      if (err instanceof TileArchiveError) {
        return void jsonError(res, 404, err.message, err.code)
      }
      return void jsonError(res, 500, '读取瓦片失败')
    }
    if (!data) {
      // 合法请求但归档中无该瓦片：204 No Content（MapLibre 原生兼容，避免 404 刷屏） / Valid request, tile absent: 204 No Content
      res.writeHead(204, {
        'cache-control': TILE_CACHE_CONTROL,
        'access-control-allow-origin': '*',
        'x-content-type-options': 'nosniff',
      })
      return void res.end()
    }
    const headers: Record<string, string> = {
      'content-type': contentTypeForFormat(info.format),
      'content-length': String(data.byteLength),
      'cache-control': TILE_CACHE_CONTROL,
      'access-control-allow-origin': '*',
      'x-content-type-options': 'nosniff',
    }
    res.writeHead(200, headers)
    if (method === 'HEAD') return void res.end()
    res.end(Buffer.from(data.buffer, data.byteOffset, data.byteLength))
    return
  }

  // ---- TileJSON ----
  if (jsonM) {
    if (method !== 'GET' && method !== 'HEAD') {
      res.setHeader('allow', 'GET, HEAD, OPTIONS')
      return void jsonError(res, 405, 'method not allowed', 'METHOD_NOT_ALLOWED')
    }
    const token = jsonM[1] as string
    const doc = buildTileJsonByToken(token, '')
    if (!doc) {
      return void jsonError(res, 404, '瓦片令牌无效或已失效', 'TILE_TOKEN_UNKNOWN')
    }
    const headers = {
      'cache-control': TILE_CACHE_CONTROL,
      'access-control-allow-origin': '*',
      'x-content-type-options': 'nosniff',
    }
    if (method === 'HEAD') {
      const payload = safeJsonStringify(doc)
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(Buffer.byteLength(payload)),
        ...headers,
      })
      return void res.end()
    }
    return void jsonWithHeaders(res, 200, doc, headers)
  }

  // ---- 要素检索 / Feature lookup (POST) ----
  if (featM) {
    if (method !== 'POST') {
      res.setHeader('allow', 'POST, OPTIONS')
      return void jsonError(res, 405, 'method not allowed', 'METHOD_NOT_ALLOWED')
    }
    const token = featM[1] as string
    const info = getTileArchiveInfo(token)
    if (!info) {
      return void jsonError(res, 404, '瓦片令牌无效或已失效', 'TILE_TOKEN_UNKNOWN')
    }
    if (info.tileKind !== 'vector') {
      return void jsonError(res, 400, '仅矢量瓦片归档支持要素检索', 'TILE_NOT_VECTOR')
    }
    let raw: string
    try {
      raw = await readBody(req, MAX_INSPECT_BODY_BYTES)
    } catch {
      return void jsonError(res, 413, '请求体过大', 'BODY_TOO_LARGE')
    }
    let parsed: unknown
    try {
      parsed = raw.trim() === '' ? {} : JSON.parse(raw)
    } catch {
      return void jsonError(res, 400, '无效的 JSON 请求体', 'BAD_JSON')
    }
    const body = (parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}) as Record<string, unknown>
    const zRaw = body.z ?? url.searchParams.get('z')
    const xRaw = body.x ?? url.searchParams.get('x')
    const yRaw = body.y ?? url.searchParams.get('y')
    const coord = validateTileCoord(
      typeof zRaw === 'number' ? zRaw : String(zRaw ?? ''),
      typeof xRaw === 'number' ? xRaw : String(xRaw ?? ''),
      typeof yRaw === 'number' ? yRaw : String(yRaw ?? ''),
    )
    if (!coord.ok) {
      return void jsonError(res, 400, coord.message, 'TILE_COORD_INVALID')
    }
    const sourceLayer = typeof body.sourceLayer === 'string' && body.sourceLayer ? body.sourceLayer : undefined
    const featureId = typeof body.featureId === 'string' || typeof body.featureId === 'number' ? body.featureId : undefined
    const properties = Array.isArray(body.properties)
      ? body.properties.filter((p): p is string => typeof p === 'string' && p.length > 0).slice(0, 50)
      : undefined
    try {
      const features = await findTileFeaturesByToken(token, coord.z, coord.x, coord.y, {
        ...(sourceLayer ? { sourceLayer } : {}),
        ...(featureId !== undefined ? { featureId } : {}),
        ...(properties && properties.length > 0 ? { properties } : {}),
      })
      return void jsonWithHeaders(res, 200, {
        ok: true,
        token,
        z: coord.z,
        x: coord.x,
        y: coord.y,
        features,
      }, {
        'cache-control': 'no-store',
        'access-control-allow-origin': '*',
        'x-content-type-options': 'nosniff',
      })
    } catch (err) {
      if (err instanceof TileCorruptError) return void jsonError(res, 404, err.message, 'TILE_CORRUPT')
      if (err instanceof TileArchiveError) return void jsonError(res, 404, err.message, err.code)
      return void jsonError(res, 500, '要素检索失败')
    }
  }
}
