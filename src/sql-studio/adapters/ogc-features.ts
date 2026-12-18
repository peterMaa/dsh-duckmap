/**
 * OGC API Features 适配器：/collections 探测、queryables 字段、/items 视口分页（同源 next 校验防 SSRF）。
 * OGC API Features adapter: /collections probe, queryables fields, /items viewport pagination (same-origin next validation).
 */
import { StudioError } from '../errors.js'
import {
  STUDIO_CAPABILITIES_MAX_BYTES,
  STUDIO_DESCRIBE_MAX_BYTES,
  STUDIO_SERVICE_MAX_RESPONSE_BYTES,
  STUDIO_WFS_PAGE_SIZE,
} from '../limits.js'
import type { FetchedFeatures, ProbeResult, SqlServiceField } from '../types.js'
import {
  type AdapterContext,
  JSON_CONTENT_TYPES,
  fetchText,
  formatBbox,
  inferFieldsFromProperties,
  isRecord,
  isValidGeometry,
  mergeFields,
  normalizeServiceUrl,
  sameOrigin,
  setUrlParams,
} from './common.js'

function mapJsonSchemaType(prop: unknown): string {
  if (!isRecord(prop)) return 'VARCHAR'
  const type = typeof prop.type === 'string' ? prop.type.toLowerCase() : Array.isArray(prop.type) ? String(prop.type[0] ?? '').toLowerCase() : ''
  switch (type) {
    case 'integer':
      return 'BIGINT'
    case 'number':
      return 'DOUBLE'
    case 'boolean':
      return 'BOOLEAN'
    case 'string': {
      const fmt = typeof prop.format === 'string' ? prop.format.toLowerCase() : ''
      if (fmt === 'date-time' || fmt === 'date') return 'TIMESTAMP'
      return 'VARCHAR'
    }
    case 'array':
    case 'object':
      return 'VARCHAR'
    default:
      return 'VARCHAR'
  }
}

/** 规范化 collections URL（去掉尾斜杠与 fragment）。 */
export function ogcCollectionsUrlOf(rawUrl: string): string {
  const u = new URL(normalizeServiceUrl(rawUrl))
  u.hash = ''
  let path = u.pathname.replace(/\/+$/, '')
  if (!/\/collections$/i.test(path)) {
    // 允许 URL 为 base/landing page → 追加 /collections
    path = `${path}/collections`
  }
  u.pathname = path
  // 清掉可能残留的 f / limit 等参数，仅保留原有非标准参数？保持简单：去掉 f
  u.searchParams.delete('f')
  return u.toString().replace(/\/$/, '')
}

function ogcCollectionBase(collectionsUrl: string, layerId: string): string {
  return `${collectionsUrl.replace(/\/+$/, '')}/${encodeURIComponent(layerId)}`
}

/** 解析 /collections JSON → ProbeResult；不是 collections 响应返回 null。 */
export function parseOgcCollections(json: unknown, collectionsUrl?: string): ProbeResult | null {
  if (!isRecord(json) || !Array.isArray(json.collections)) return null
  const layers = []
  for (const raw of json.collections) {
    if (!isRecord(raw)) continue
    const id = raw.id != null ? String(raw.id) : ''
    if (!id) continue
    const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : id
    const crsList = Array.isArray(raw.crs) ? raw.crs.map((c) => String(c)) : []
    const supports4326 = crsList.length === 0 || crsList.some((c) => /CRS84|4326/i.test(c))
    let bbox: [number, number, number, number] | undefined
    const extent = isRecord(raw.extent) && isRecord(raw.extent.spatial) ? raw.extent.spatial : null
    if (extent && Array.isArray(extent.bbox) && Array.isArray(extent.bbox[0]) && extent.bbox[0].length >= 4) {
      const b = (extent.bbox[0] as unknown[]).slice(0, 4).map(Number)
      if (b.every((n) => Number.isFinite(n))) bbox = b as [number, number, number, number]
    }
    layers.push({
      id,
      title,
      crs: supports4326 ? 'CRS84' : (crsList[0] ?? 'UNKNOWN'),
      ...(bbox ? { bbox } : {}),
    })
  }
  return {
    kind: 'ogc-api-features',
    version: '1.0',
    layers,
    ...(collectionsUrl ? { collectionsUrl } : {}),
  }
}

/** 探测 OGC API Features；非 OGC API 响应返回 null。 */
export async function probeOgc(
  ctx: AdapterContext,
  rawUrl: string,
  opts: { timeoutMs?: number } = {},
): Promise<ProbeResult | null> {
  const url = normalizeServiceUrl(rawUrl)
  const timeoutMs = opts.timeoutMs ?? 8000
  const path = new URL(url).pathname.replace(/\/+$/, '')
  const candidates: string[] = []
  if (/\/collections$/i.test(path)) {
    candidates.push(setUrlParams(url, { f: 'json' }))
  } else {
    candidates.push(setUrlParams(url, { f: 'json' }))
    candidates.push(setUrlParams(`${url.replace(/\/+$/, '')}/collections`, { f: 'json' }))
  }
  for (const candidate of candidates) {
    let text = ''
    try {
      const res = await fetchText(ctx, candidate, {
        maxBytes: STUDIO_CAPABILITIES_MAX_BYTES,
        timeoutMs,
        allowedContentTypes: JSON_CONTENT_TYPES,
        what: 'OGC API Features',
      })
      text = res.text
    } catch (err) {
      if (err instanceof StudioError && (err.code === 'SSRF_BLOCKED' || err.code === 'INVALID_URL' || err.code === 'SERVICE_TIMEOUT')) {
        throw err
      }
      continue
    }
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      continue
    }
    if (isRecord(json) && Array.isArray(json.collections)) {
      const colUrl = new URL(candidate)
      if (!/\/collections$/i.test(colUrl.pathname.replace(/\/+$/, ''))) {
        colUrl.pathname = `${colUrl.pathname.replace(/\/+$/, '')}/collections`
      }
      colUrl.searchParams.delete('f')
      const collectionsUrl = colUrl.toString().replace(/\/$/, '')
      return parseOgcCollections(json, collectionsUrl)
    }
  }
  return null
}

/** 重新抓取 collections 列表并定位单图层（用于 services/add）。 */
export async function probeOgcLayer(
  ctx: AdapterContext,
  rawUrl: string,
  layerId: string,
  opts: { timeoutMs?: number } = {},
): Promise<{ collectionsUrl: string; title: string; crs: string }> {
  const probe = await probeOgc(ctx, rawUrl, opts)
  if (!probe) throw new StudioError('SERVICE_UNSUPPORTED', '未识别到 OGC API Features 服务', 400)
  const hit = probe.layers.find((l) => l.id === layerId)
  if (!hit) throw new StudioError('SERVICE_UNSUPPORTED', `服务中不存在 collection「${layerId}」`, 400)
  const crs = hit.crs ?? 'CRS84'
  if (crs !== 'CRS84' && !/CRS84|4326/i.test(crs)) {
    throw new StudioError('SERVICE_UNSUPPORTED_CRS', `collection 仅声明了不支持的坐标系 ${crs}（仅支持 CRS84 / EPSG:4326）`, 400)
  }
  return { collectionsUrl: probe.collectionsUrl ?? ogcCollectionsUrlOf(rawUrl), title: hit.title, crs: 'CRS84' }
}

/** 抓取 queryables → 字段；失败回退 /items?limit=1 从首要素推断字段。 */
export async function describeOgcCollection(
  ctx: AdapterContext,
  params: { collectionsUrl: string; layerId: string; timeoutMs?: number },
): Promise<{ fields: SqlServiceField[] }> {
  const base = ogcCollectionBase(params.collectionsUrl, params.layerId)
  const timeoutMs = params.timeoutMs ?? 15_000
  try {
    const { text } = await fetchText(ctx, setUrlParams(`${base}/queryables`, { f: 'json' }), {
      maxBytes: STUDIO_DESCRIBE_MAX_BYTES,
      timeoutMs,
      allowedContentTypes: JSON_CONTENT_TYPES,
      what: 'OGC queryables',
    })
    const json = JSON.parse(text) as unknown
    if (isRecord(json) && isRecord(json.properties)) {
      const fields: SqlServiceField[] = []
      for (const [name, schema] of Object.entries(json.properties)) {
        if (!name) continue
        fields.push({ name, type: mapJsonSchemaType(schema) })
      }
      if (fields.length > 0) return { fields }
    }
  } catch (err) {
    if (err instanceof StudioError && (err.code === 'SSRF_BLOCKED' || err.code === 'INVALID_URL')) throw err
    // 回退 /items?limit=1
  }
  try {
    const { text } = await fetchText(ctx, setUrlParams(`${base}/items`, { f: 'json', limit: '1' }), {
      maxBytes: STUDIO_DESCRIBE_MAX_BYTES,
      timeoutMs,
      allowedContentTypes: JSON_CONTENT_TYPES,
      what: 'OGC items 字段推断',
    })
    const json = JSON.parse(text) as unknown
    if (isRecord(json) && Array.isArray(json.features) && json.features.length > 0) {
      const first = json.features[0]
      const props = isRecord(first) && isRecord(first.properties) ? first.properties : {}
      return { fields: inferFieldsFromProperties([props]) }
    }
    return { fields: [] }
  } catch (err) {
    if (err instanceof StudioError && (err.code === 'SSRF_BLOCKED' || err.code === 'INVALID_URL')) throw err
    return { fields: [] }
  }
}

export interface OgcFetchParams {
  collectionsUrl: string
  layerId: string
  rowCap: number
  bbox: [number, number, number, number]
  deadline: number
  fieldsHint?: SqlServiceField[]
  timeoutMs?: number
}

/**
 * 校验 next 链接：必须为 http(s) 且与原始服务同源（scheme+host+port）；否则返回 null（调用方回退 offset 分页）。
 */
export function resolveSameOriginNext(currentUrl: string, nextHref: unknown, originUrl: string): string | null {
  if (typeof nextHref !== 'string' || !nextHref.trim()) return null
  let resolved: URL
  try {
    resolved = new URL(nextHref, currentUrl)
  } catch {
    return null
  }
  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null
  resolved.hash = ''
  if (!sameOrigin(resolved.toString(), originUrl)) return null
  return resolved.toString()
}

function normalizeOgcFeature(raw: unknown): { properties: Record<string, unknown>; geometry: import('geojson').Geometry | null } {
  if (!isRecord(raw)) return { properties: {}, geometry: null }
  const props = isRecord(raw.properties) ? { ...raw.properties } : {}
  const geom = isValidGeometry(raw.geometry) ? raw.geometry : null
  return { properties: props, geometry: geom }
}

function sigOf(f: { properties: Record<string, unknown>; geometry: unknown }): string {
  try {
    return JSON.stringify([f.properties, f.geometry]).slice(0, 4096)
  } catch {
    return ''
  }
}

async function fetchOgcItems(ctx: AdapterContext, params: OgcFetchParams): Promise<FetchedFeatures> {
  const baseItems = `${ogcCollectionBase(params.collectionsUrl, params.layerId)}/items`
  const origin = params.collectionsUrl
  const pageSize = Math.min(STUDIO_WFS_PAGE_SIZE, Math.max(1, params.rowCap))
  const collected: Array<{ properties: Record<string, unknown>; geometry: import('geojson').Geometry | null }> = []
  let nextUrl: string | null = null
  let offset = 0
  let pagesFetched = 0
  let serverMatched: number | undefined
  let truncatedReason: FetchedFeatures['truncatedReason']
  const warnings: string[] = []
  let lastFirstSig = ''

  for (let page = 0; page < 200; page++) {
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
    const limit = Math.min(pageSize, remaining)
    let url: string
    if (page === 0) {
      url = setUrlParams(baseItems, { f: 'json', bbox: formatBbox(params.bbox), limit: String(limit) })
    } else if (nextUrl) {
      url = nextUrl
    } else {
      url = setUrlParams(baseItems, { f: 'json', bbox: formatBbox(params.bbox), limit: String(limit), offset: String(offset) })
    }
    const timeoutMs = Math.min(params.timeoutMs ?? 15_000, Math.max(1, params.deadline - now))
    let text: string
    try {
      const res = await fetchText(ctx, url, {
        maxBytes: STUDIO_SERVICE_MAX_RESPONSE_BYTES,
        timeoutMs,
        allowedContentTypes: JSON_CONTENT_TYPES,
        what: 'OGC API Features items',
      })
      text = res.text
    } catch (err) {
      if (page > 0) {
        if (err instanceof StudioError && err.code === 'SERVICE_TIMEOUT') truncatedReason = truncatedReason ?? 'timeout'
        else truncatedReason = truncatedReason ?? 'pagingUnsupported'
        warnings.push(`OGC 分页请求中断，已返回前 ${collected.length} 条`)
        break
      }
      throw err
    }
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      if (page > 0) {
        truncatedReason = truncatedReason ?? 'pagingUnsupported'
        warnings.push('OGC 分页响应不是合法 JSON，已停止翻页')
        break
      }
      throw new StudioError('SERVICE_PARSE_ERROR', 'OGC items 响应不是合法 JSON', 400)
    }
    if (!isRecord(json) || !Array.isArray(json.features)) {
      if (page > 0) {
        truncatedReason = truncatedReason ?? 'pagingUnsupported'
        warnings.push('OGC 分页响应缺少 features 数组，已停止翻页')
        break
      }
      throw new StudioError('SERVICE_PARSE_ERROR', 'OGC items 响应缺少 features 数组', 400)
    }
    pagesFetched++
    const pageFeatures = json.features.map(normalizeOgcFeature)
    if (typeof json.numberMatched === 'number' && Number.isFinite(json.numberMatched) && serverMatched === undefined) {
      serverMatched = json.numberMatched
    }
    if (pageFeatures.length === 0) break
    const firstSig = sigOf(pageFeatures[0]!)
    if (page > 0 && firstSig && firstSig === lastFirstSig) {
      truncatedReason = truncatedReason ?? 'pagingUnsupported'
      warnings.push('OGC 服务分页偏移未生效（返回重复要素），仅加载已获取结果')
      break
    }
    lastFirstSig = firstSig
    const room = params.rowCap - collected.length
    if (pageFeatures.length > room) {
      collected.push(...pageFeatures.slice(0, room))
      truncatedReason = 'rowCap'
      break
    }
    collected.push(...pageFeatures)
    if (collected.length >= params.rowCap) {
      truncatedReason = 'rowCap'
      break
    }
    // 决定下一页
    const links = Array.isArray(json.links) ? json.links : []
    let nextLinkRaw: unknown = null
    for (const l of links) {
      if (!isRecord(l)) continue
      const rel = typeof l.rel === 'string' ? l.rel.toLowerCase() : ''
      const href = l.href
      if (rel === 'next' || (typeof rel === 'string' && rel.split(/\s+/).includes('next'))) {
        nextLinkRaw = href
        break
      }
    }
    if (nextLinkRaw !== null) {
      const same = resolveSameOriginNext(url, nextLinkRaw, origin)
      if (same) {
        nextUrl = same
      } else {
        warnings.push('已忽略跨域 next 链接，改用 offset 分页')
        nextUrl = null
        offset = collected.length
      }
    } else {
      nextUrl = null
      offset = collected.length
    }
    // 无 next 链接且返回数小于 limit → 已到末尾
    if (nextLinkRaw === null && pageFeatures.length < limit) break
    // 有 next 链接但返回 0 已在上方 break；若 next 存在且返回数 > 0 继续
  }

  const fields = mergeFields(params.fieldsHint, inferFieldsFromProperties(collected.map((f) => f.properties)))
  return {
    fields,
    features: collected,
    totalReturned: collected.length,
    ...(serverMatched !== undefined ? { serverMatched } : {}),
    ...(truncatedReason ? { truncatedReason } : {}),
    pagesFetched,
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

export async function ogcFetchFeatures(ctx: AdapterContext, params: OgcFetchParams): Promise<FetchedFeatures> {
  const collectionsUrl = params.collectionsUrl.replace(/\/+$/, '')
  return fetchOgcItems(ctx, { ...params, collectionsUrl })
}
