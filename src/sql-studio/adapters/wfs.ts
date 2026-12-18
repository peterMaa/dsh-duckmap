/**
 * WFS 2.0 / 1.1 / 1.0 适配器：Capabilities 探测、DescribeFeatureType、GetFeature（GeoJSON 优先 + GML 3.2/2.1 回退）。
 * WFS adapter: Capabilities probe, DescribeFeatureType, GetFeature (GeoJSON preferred + GML 3.2/2.1 fallback).
 */
import { StudioError } from '../errors.js'
import {
  STUDIO_CAPABILITIES_MAX_BYTES,
  STUDIO_DESCRIBE_MAX_BYTES,
  STUDIO_MAX_GEOM_POINTS_PER_FEATURE,
  STUDIO_SERVICE_MAX_RESPONSE_BYTES,
  STUDIO_WFS_PAGE_SIZE,
} from '../limits.js'
import type { FetchedFeatures, ProbeLayer, ProbeResult, SqlServiceField } from '../types.js'
import {
  type AdapterContext,
  GML_CONTENT_TYPES,
  GEOJSON_CONTENT_TYPES,
  XML_CONTENT_TYPES,
  fetchText,
  formatBbox,
  inferFieldsFromProperties,
  isRecord,
  isValidGeometry,
  mapXsdType,
  mergeFields,
  normalizeServiceUrl,
  parseJsonText,
  setUrlParams,
} from './common.js'
import {
  asArray,
  collectionRootName,
  extractExceptionText,
  isNode,
  nodeAttr,
  nodeText,
  parseGmlFeatureCollection,
  parseXmlTree,
  type XmlNode,
} from './gml.js'

function normalizeCrsCode(raw: string): string | undefined {
  const s = raw.trim()
  if (!s) return undefined
  if (/CRS[:_]?84/i.test(s)) return 'CRS84'
  const m = /EPSG[^0-9]*(\d+)/i.exec(s)
  if (m) return `EPSG:${m[1]}`
  return s
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** 将 capabilities 文本解析为 WFS ProbeResult；非 WFS 根节点返回 null。 */
export function parseWfsCapabilities(xml: string): ProbeResult | null {
  let root: XmlNode
  try {
    root = parseXmlTree(xml)
  } catch {
    return null
  }
  const exc = extractExceptionText(root)
  if (exc) throw new StudioError('PROBE_FAILED', `WFS 返回异常：${exc}`, 400)
  const cap = root.WFS_Capabilities
  if (!isNode(cap)) return null
  const version = typeof cap['@_version'] === 'string' ? cap['@_version'] : nodeAttr(cap, 'version') || undefined
  const layers: ProbeLayer[] = []
  const ftList = cap.FeatureTypeList
  if (isNode(ftList)) {
    for (const ft of asArray(ftList.FeatureType)) {
      if (!isNode(ft)) continue
      const id = nodeText(ft.Name).trim()
      if (!id) continue
      const title = nodeText(ft.Title).trim() || id
      const crsRaw = nodeText(ft.DefaultCRS) || nodeText(ft.DefaultSRS) || nodeText(ft.SRS)
      const crs = normalizeCrsCode(crsRaw)
      const formats: string[] = []
      if (isNode(ft.OutputFormats)) {
        for (const f of asArray(ft.OutputFormats.Format)) {
          const s = nodeText(f).trim()
          if (s) formats.push(s)
        }
      }
      layers.push({
        id,
        title,
        crs,
        ...(formats.length > 0 ? { formats } : {}),
      })
    }
  }
  return {
    kind: 'wfs',
    ...(version ? { version } : { version: '2.0.0' }),
    layers,
  }
}

function buildCapabilitiesUrl(url: string): string {
  const lower = url.toLowerCase()
  if (/[?&]request=getcapabilities/i.test(url)) {
    return setUrlParams(url, { service: 'WFS' }, false)
  }
  const hasVersion = /[?&]version=/i.test(url)
  return setUrlParams(url, {
    service: 'WFS',
    request: 'GetCapabilities',
    ...(hasVersion ? {} : { version: '2.0.0' }),
  }, false)
}

/** 探测 WFS Capabilities；非 WFS 响应返回 null。 */
export async function probeWfs(
  ctx: AdapterContext,
  rawUrl: string,
  opts: { version?: string; timeoutMs?: number } = {},
): Promise<ProbeResult | null> {
  const url = normalizeServiceUrl(rawUrl)
  const target = opts.version && !/[?&]version=/i.test(url) ? setUrlParams(buildCapabilitiesUrl(url), { version: opts.version }) : buildCapabilitiesUrl(url)
  const { text } = await fetchText(ctx, target, {
    maxBytes: STUDIO_CAPABILITIES_MAX_BYTES,
    timeoutMs: opts.timeoutMs ?? 8000,
    allowedContentTypes: XML_CONTENT_TYPES,
    what: 'WFS GetCapabilities',
  })
  const trimmed = text.trim()
  if (!trimmed.startsWith('<')) return null
  return parseWfsCapabilities(trimmed)
}

/** 解析 DescribeFeatureType XSD → 字段与几何字段名。 */
export function parseDescribeFeatureType(xml: string): { fields: SqlServiceField[]; geometryField?: string } {
  let root: XmlNode
  try {
    root = parseXmlTree(xml)
  } catch {
    return { fields: [] }
  }
  const exc = extractExceptionText(root)
  if (exc) throw new StudioError('SERVICE_HTTP_ERROR', `WFS DescribeFeatureType 异常：${exc}`, 502)
  const schema = root.schema
  if (!isNode(schema)) {
    throw new StudioError('SERVICE_PARSE_ERROR', 'DescribeFeatureType 响应不是 XSD schema', 400)
  }
  const fields: SqlServiceField[] = []
  const seen = new Set<string>()
  let geometryField: string | undefined

  const classifyElement = (el: unknown): void => {
    if (!isNode(el)) return
    const name = nodeAttr(el, 'name') || nodeText(el.name).trim()
    if (!name) return
    const type = nodeAttr(el, 'type') || nodeText(el.type).trim()
    if (/Geometry|gml:|.*(Point|Curve|Surface|Polygon|LineString|MultiPoint|MultiCurve|MultiSurface|MultiPolygon|MultiLineString)PropertyType/i.test(type)) {
      if (!geometryField) geometryField = name
      return
    }
    if (seen.has(name.toLowerCase())) return
    seen.add(name.toLowerCase())
    fields.push({ name, type: mapXsdType(type || 'string'), ...(type ? { sourceType: type } : {}) })
  }

  const walkComplex = (ct: unknown): void => {
    if (!isNode(ct)) return
    // 收集 complexType 内所有 sequence / choice / all 的 element（递归处理 complexContent/extension）
    const visit = (node: unknown, depth: number): void => {
      if (depth > 8 || !isNode(node)) return
      if ('element' in node) {
        for (const el of asArray(node.element)) classifyElement(el)
      }
      for (const key of ['sequence', 'choice', 'all', 'complexContent', 'simpleContent', 'extension', 'restriction', 'complexType']) {
        if (key in node) {
          for (const child of asArray(node[key])) visit(child, depth + 1)
        }
      }
    }
    visit(ct, 0)
  }

  for (const ct of asArray(schema.complexType)) walkComplex(ct)
  if (fields.length === 0 && !geometryField) {
    for (const el of asArray(schema.element)) classifyElement(el)
  }
  return { fields, ...(geometryField ? { geometryField } : {}) }
}

/** 探测 + DescribeFeatureType（services/add 时重新抓取图层字段）。 */
export async function describeWfsLayer(
  ctx: AdapterContext,
  params: { url: string; version?: string; layerId: string; timeoutMs?: number },
): Promise<{ fields: SqlServiceField[]; geometryField?: string }> {
  const version = params.version || '2.0.0'
  const isV1 = version.startsWith('1.')
  const base = normalizeServiceUrl(params.url)
  const target = setUrlParams(base, {
    service: 'WFS',
    version,
    request: 'DescribeFeatureType',
    ...(isV1 ? { typeName: params.layerId } : { typeNames: params.layerId }),
  })
  const { text } = await fetchText(ctx, target, {
    maxBytes: STUDIO_DESCRIBE_MAX_BYTES,
    timeoutMs: params.timeoutMs ?? 15_000,
    allowedContentTypes: XML_CONTENT_TYPES,
    what: 'WFS DescribeFeatureType',
  })
  try {
    return parseDescribeFeatureType(text)
  } catch (err) {
    // 某些服务在 DescribeFeatureType 返回异常 XML 或纯文本：不阻断添加，字段可后续由数据推断
    if (err instanceof StudioError && err.code === 'SERVICE_PARSE_ERROR') return { fields: [] }
    throw err
  }
}

export interface WfsFetchParams {
  url: string
  version?: string
  layerId: string
  formats?: string[]
  outputFormat?: string
  useGml?: boolean
  axisFallback?: boolean
  rowCap: number
  bbox: [number, number, number, number]
  deadline: number
  fieldsHint?: SqlServiceField[]
  timeoutMs?: number
}

export interface WfsFetchResult extends FetchedFeatures {
  outputFormat?: string
  useGml?: boolean
  axisFallback?: boolean
  serviceCrs?: string
}

interface AxisMode {
  srsName: string
  swapBbox: boolean
  fallback: boolean
}

interface FormatMode {
  format: string
  kind: 'json' | 'gml'
}

function formatCandidates(params: WfsFetchParams, version: string): FormatMode[] {
  const formats = (params.formats ?? []).map((f) => f.trim()).filter(Boolean)
  const isV1 = version.startsWith('1.')
  const defaultGml = isV1 ? 'text/xml; subtype=gml/2.1.2' : 'application/gml+xml; version=3.2'
  const gmlFromList = formats.find((f) => (isV1 ? /gml.*2\.1|gml\/2\.1/i.test(f) : /gml.*3\.2|gml\/3\.2/i.test(f)))
    ?? formats.find((f) => /gml/i.test(f))
  const gmlFormat = gmlFromList ?? defaultGml
  const jsonFromList = formats.find((f) => /json/i.test(f))
  const defaultJson = 'application/json; subtype=geojson'
  const hasJson = !!jsonFromList || formats.length === 0
  const candidates: FormatMode[] = []
  if (params.useGml) {
    if (params.outputFormat) candidates.push({ format: params.outputFormat, kind: /json/i.test(params.outputFormat) ? 'json' : 'gml' })
    else candidates.push({ format: gmlFormat, kind: 'gml' })
    if (hasJson) candidates.push({ format: jsonFromList ?? defaultJson, kind: 'json' })
    return candidates
  }
  if (params.outputFormat) {
    const kind: 'json' | 'gml' = /json/i.test(params.outputFormat) ? 'json' : 'gml'
    candidates.push({ format: params.outputFormat, kind })
    if (kind === 'gml' && hasJson && params.outputFormat !== jsonFromList) candidates.push({ format: jsonFromList ?? defaultJson, kind: 'json' })
    else if (kind === 'json' && params.outputFormat !== gmlFormat) candidates.push({ format: gmlFormat, kind: 'gml' })
    return candidates
  }
  if (hasJson) {
    candidates.push({ format: jsonFromList ?? defaultJson, kind: 'json' })
    candidates.push({ format: gmlFormat, kind: 'gml' })
  } else {
    candidates.push({ format: gmlFormat, kind: 'gml' })
  }
  return candidates
}

function axisCandidates(params: WfsFetchParams, version: string): AxisMode[] {
  const isV1 = version.startsWith('1.')
  if (isV1) {
    return [
      { srsName: 'EPSG:4326', swapBbox: false, fallback: false },
      { srsName: 'EPSG:4326', swapBbox: true, fallback: true },
    ]
  }
  return [
    { srsName: 'urn:ogc:def:crs:OGC:1.3:CRS84', swapBbox: false, fallback: false },
    { srsName: 'EPSG:4326', swapBbox: true, fallback: true },
  ]
}

function buildFeatureUrl(
  params: WfsFetchParams,
  version: string,
  axis: AxisMode,
  fmt: FormatMode,
  offset: number,
  count: number,
): string {
  const isV1 = version.startsWith('1.')
  const [w, s, e, n] = params.bbox
  const bboxStr = axis.swapBbox ? formatBbox([s, w, n, e]) : formatBbox([w, s, e, n])
  const q: Record<string, string> = {
    service: 'WFS',
    version,
    request: 'GetFeature',
    ...(isV1 ? { typeName: params.layerId, maxFeatures: String(count) } : { typeNames: params.layerId, count: String(count) }),
    srsName: axis.srsName,
    bbox: bboxStr,
    outputFormat: fmt.format,
  }
  if (offset > 0) q.startIndex = String(offset)
  return setUrlParams(params.url, q)
}

function isCrsError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /crs|srs|srsName|axis|bbox|coordinate|projection|坐标系|投影|invalid.*axis/i.test(msg)
}

function isPagingError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /startindex|start index|offset|paging/i.test(msg)
}

function isFormatError(err: unknown): boolean {
  if (err instanceof StudioError && err.code === 'SERVICE_PARSE_ERROR') return true
  const msg = err instanceof Error ? err.message : String(err)
  return /outputformat|output format|format|unknown.*format|not supported.*format|json|gml/i.test(msg)
}

function normalizeFeature(raw: unknown): { properties: Record<string, unknown>; geometry: import('geojson').Geometry | null } {
  if (!isRecord(raw)) return { properties: {}, geometry: null }
  const props = isRecord(raw.properties) ? { ...raw.properties } : {}
  const geom = isValidGeometry(raw.geometry) ? raw.geometry : null
  return { properties: props, geometry: geom }
}

function featureSignature(f: { properties: Record<string, unknown>; geometry: unknown }): string {
  try {
    return JSON.stringify([f.properties, f.geometry]).slice(0, 4096)
  } catch {
    return ''
  }
}

function looksLikeJson(text: string): boolean {
  const t = text.trimStart()
  return t.startsWith('{') || t.startsWith('[')
}

async function fetchPages(
  ctx: AdapterContext,
  params: WfsFetchParams,
  version: string,
  axis: AxisMode,
  fmt: FormatMode,
): Promise<WfsFetchResult> {
  const pageSize = Math.min(STUDIO_WFS_PAGE_SIZE, Math.max(1, params.rowCap))
  const collected: Array<{ properties: Record<string, unknown>; geometry: import('geojson').Geometry | null }> = []
  let offset = 0
  let pagesFetched = 0
  let serverMatched: number | undefined
  let truncatedReason: FetchedFeatures['truncatedReason']
  let lastFirstSig = ''
  let serviceCrs: string | undefined
  const warnings: string[] = []
  let pageGuard = 0

  while (collected.length < params.rowCap) {
    if (++pageGuard > 200) {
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
    const url = buildFeatureUrl(params, version, axis, fmt, offset, count)
    const timeoutMs = Math.min(params.timeoutMs ?? 15_000, Math.max(1, params.deadline - now))
    let text: string
    try {
      const res = await fetchText(ctx, url, {
        maxBytes: STUDIO_SERVICE_MAX_RESPONSE_BYTES,
        timeoutMs,
        allowedContentTypes: fmt.kind === 'json'
          ? [...GEOJSON_CONTENT_TYPES, ...GML_CONTENT_TYPES, ...XML_CONTENT_TYPES]
          : [...GML_CONTENT_TYPES, ...XML_CONTENT_TYPES],
        what: 'WFS GetFeature',
      })
      text = res.text
    } catch (err) {
      if (offset > 0) {
        // 第一页已成功 → 后续页失败视为分页不受支持，保留已取结果
        truncatedReason = truncatedReason ?? 'pagingUnsupported'
        warnings.push(`WFS 分页请求失败，仅加载前 ${collected.length} 条：${err instanceof Error ? err.message : String(err)}`)
        break
      }
      throw err
    }

    let pageFeatures: Array<{ properties: Record<string, unknown>; geometry: import('geojson').Geometry | null }> = []
    let numberReturned: number | undefined
    let pageMatched: number | undefined

    if (looksLikeJson(text)) {
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new StudioError('SERVICE_PARSE_ERROR', 'WFS 返回的 JSON 无法解析', 400)
      }
      if (!isRecord(parsed) || parsed.type !== 'FeatureCollection' || !Array.isArray(parsed.features)) {
        // 可能是 JSON 格式异常报告 / possible JSON exception
        const msg = isRecord(parsed) && typeof parsed.message === 'string' ? parsed.message : '不是 GeoJSON FeatureCollection'
        throw new StudioError('SERVICE_PARSE_ERROR', `WFS GetFeature 响应无效：${msg}`, 400)
      }
      pageFeatures = parsed.features.map(normalizeFeature)
      numberReturned = pageFeatures.length
      if (typeof parsed.numberReturned === 'number') numberReturned = parsed.numberReturned
      if (typeof parsed.numberMatched === 'number' && Number.isFinite(parsed.numberMatched)) pageMatched = parsed.numberMatched
      if (typeof parsed.totalFeatures === 'number' && Number.isFinite(parsed.totalFeatures)) pageMatched = parsed.totalFeatures
    } else {
      const trimmed = text.trim()
      if (!trimmed.startsWith('<')) {
        throw new StudioError('SERVICE_PARSE_ERROR', 'WFS GetFeature 响应既非 JSON 也非 XML', 400)
      }
      const tree = parseXmlTree(trimmed)
      const exceptionText = extractExceptionText(tree)
      if (exceptionText) {
        if (offset > 0 && isPagingError(new Error(exceptionText))) {
          truncatedReason = truncatedReason ?? 'pagingUnsupported'
          warnings.push(`WFS 分页不受支持，仅加载前 ${collected.length} 条`)
          break
        }
        throw new StudioError('SERVICE_HTTP_ERROR', `WFS 服务异常：${exceptionText}`, 502)
      }
      const rootName = collectionRootName(tree)
      if (!/FeatureCollection/i.test(rootName)) {
        throw new StudioError('SERVICE_PARSE_ERROR', `WFS 响应根节点不是 FeatureCollection（${rootName || '空'}）`, 400)
      }
      const parsedGml = parseGmlFeatureCollection(trimmed, { layerLocalName: params.layerId })
      if (parsedGml.exceptionText) {
        if (offset > 0 && isPagingError(new Error(parsedGml.exceptionText))) {
          truncatedReason = truncatedReason ?? 'pagingUnsupported'
          warnings.push(`WFS 分页不受支持，仅加载前 ${collected.length} 条`)
          break
        }
        throw new StudioError('SERVICE_HTTP_ERROR', `WFS 服务异常：${parsedGml.exceptionText}`, 502)
      }
      pageFeatures = parsedGml.features.map((f) => ({
        properties: f.properties ?? {},
        geometry: f.geometry ?? null,
      }))
      serviceCrs = parsedGml.crs ?? serviceCrs
      // numberMatched / numberReturned 属性
      const fcNode = tree.FeatureCollection
      if (isNode(fcNode)) {
        const nm = nodeAttr(fcNode, 'numberMatched')
        const nr = nodeAttr(fcNode, 'numberReturned')
        if (nm && /^\d+$/.test(nm)) pageMatched = Number(nm)
        if (nr && /^\d+$/.test(nr)) numberReturned = Number(nr)
      }
    }

    pagesFetched++
    if (pageMatched !== undefined && serverMatched === undefined) serverMatched = pageMatched
    if (pageFeatures.length === 0) break
    const firstSig = featureSignature(pageFeatures[0]!)
    if (offset > 0 && firstSig && firstSig === lastFirstSig) {
      truncatedReason = truncatedReason ?? 'pagingUnsupported'
      warnings.push('WFS 服务分页偏移未生效（返回重复要素），仅加载第一页结果')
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
    const returned = numberReturned ?? pageFeatures.length
    if (pageFeatures.length < count || returned < count) break
    offset += pageFeatures.length
  }

  const fields = mergeFields(params.fieldsHint, inferFieldsFromProperties(collected.map((f) => f.properties)))
  const geomField = fields.find((f) => /^GEOMETRY$/i.test(f.type))
  void geomField
  return {
    fields,
    features: collected,
    totalReturned: collected.length,
    ...(serverMatched !== undefined ? { serverMatched } : {}),
    ...(truncatedReason ? { truncatedReason } : {}),
    pagesFetched,
    ...(warnings.length > 0 ? { warnings } : {}),
    outputFormat: fmt.format,
    useGml: fmt.kind === 'gml',
    axisFallback: axis.fallback,
    ...(serviceCrs ? { serviceCrs } : {}),
  }
}

/**
 * 拉取 WFS 视口要素（分页、行上限、总时限、GeoJSON→GML 回退、CRS 轴向回退）。
 * Fetch WFS viewport features (paging, row cap, deadline, GeoJSON->GML fallback, CRS axis fallback).
 */
export async function wfsFetchFeatures(ctx: AdapterContext, params: WfsFetchParams): Promise<WfsFetchResult> {
  const base = normalizeServiceUrl(params.url)
  const p: WfsFetchParams = { ...params, url: base }
  const version = params.version || '2.0.0'
  const formats = formatCandidates(p, version)
  const axes = axisCandidates(p, version)
  // 若此前已启用轴向回退，则优先 fallback 轴
  if (params.axisFallback) axes.sort((a, b) => Number(b.fallback) - Number(a.fallback))
  let lastErr: unknown = null
  for (const fmt of formats) {
    let tryFallbackAxis = false
    for (let i = 0; i < axes.length; i++) {
      const axis = axes[i]!
      try {
        return await fetchPages(ctx, p, version, axis, fmt)
      } catch (err) {
        lastErr = err
        if (err instanceof StudioError && (err.code === 'SSRF_BLOCKED' || err.code === 'INVALID_URL' || err.code === 'SERVICE_TIMEOUT')) {
          throw err
        }
        // CRS 轴向错误 → 尝试备用轴
        if (!axis.fallback && !tryFallbackAxis && isCrsError(err)) {
          tryFallbackAxis = true
          continue
        }
        // 格式错误 → 尝试下一个格式候选
        if (isFormatError(err)) break
        throw err
      }
    }
  }
  if (lastErr instanceof StudioError) throw lastErr
  throw new StudioError('SERVICE_PARSE_ERROR', `WFS 请求失败：${lastErr instanceof Error ? lastErr.message : String(lastErr)}`, 400)
}

/** 测试导出：构造 GetFeature URL（验证参数/轴向）。 / Test export: build GetFeature URL. */
export function buildWfsGetFeatureUrl(
  params: WfsFetchParams,
  axisFallback = false,
): string {
  const version = params.version || '2.0.0'
  const axes = axisCandidates(params, version)
  const axis = axisFallback ? axes[1]! : axes[0]!
  const fmt = formatCandidates({ ...params }, version)[0]!
  return buildFeatureUrl(params, version, axis, fmt, 0, Math.min(STUDIO_WFS_PAGE_SIZE, params.rowCap))
}

/** 测试/工具：限制常量再导出。 */
export const WFS_GEOM_POINT_LIMIT = STUDIO_MAX_GEOM_POINTS_PER_FEATURE
export { xmlEscape as wfsXmlEscape }
