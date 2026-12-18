/**
 * GML 3.2 / 2.1 解析（fast-xml-parser）→ GeoJSON 几何 + 属性；支持 CRS84 / EPSG:4326 轴向处理。
 * GML 3.2 / 2.1 parsing (fast-xml-parser) into GeoJSON geometries + properties; handles CRS84 / EPSG:4326 axis order.
 */
import { XMLParser } from 'fast-xml-parser'
import type { Geometry, Position } from 'geojson'
import { StudioError } from '../errors.js'
import { STUDIO_MAX_GEOM_POINTS_PER_FEATURE } from '../limits.js'

export type XmlNode = Record<string, unknown>

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  removeNSPrefix: true,
  parseAttributeValue: true,
  parseTagValue: false,
  trimValues: true,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  processEntities: true,
  ignoreDeclaration: true,
  ignorePiTags: true,
})

export function parseXmlTree(xml: string): XmlNode {
  try {
    const out = xmlParser.parse(xml) as unknown
    if (!out || typeof out !== 'object') return {}
    return out as XmlNode
  } catch (err) {
    throw new StudioError('SERVICE_PARSE_ERROR', `XML 解析失败：${err instanceof Error ? err.message : String(err)}`, 400)
  }
}

export function asArray<T>(v: T | T[] | undefined | null): T[] {
  if (v === undefined || v === null) return []
  return Array.isArray(v) ? v : [v]
}

export function isNode(v: unknown): v is XmlNode {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

/** 取节点文本（字符串/数字/带属性的 #text）。 / Extract node text (string/number/#text with attributes). */
export function nodeText(v: unknown): string {
  if (v === undefined || v === null) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (Array.isArray(v)) return v.length > 0 ? nodeText(v[0]) : ''
  if (isNode(v)) {
    if ('#text' in v) return nodeText(v['#text'])
    return ''
  }
  return ''
}

/** 取属性（大小写不敏感）。 / Get attribute (case-insensitive). */
export function nodeAttr(v: unknown, name: string): string {
  if (!isNode(v)) return ''
  const lower = name.toLowerCase()
  for (const [k, val] of Object.entries(v)) {
    if (!k.startsWith('@_')) continue
    if (k.slice(2).toLowerCase() === lower) return val == null ? '' : String(val)
  }
  return ''
}

const GEOMETRY_KEYS = new Set([
  'Point', 'LineString', 'Curve', 'Polygon', 'Surface', 'MultiPoint', 'MultiCurve', 'MultiSurface',
  'MultiLineString', 'MultiPolygon', 'Envelope', 'MultiGeometry', 'LinearRing', 'Ring', 'LineStringSegment',
])

export function isGeometryKey(key: string): boolean {
  return GEOMETRY_KEYS.has(key)
}

interface AxisInfo {
  swap: boolean
  crs: string
}

function axisFromSrsName(srsName: string | undefined): AxisInfo | null {
  if (!srsName || !srsName.trim()) return null
  const s = srsName.trim()
  if (/CRS[:_]?84/i.test(s)) return { swap: false, crs: 'OGC:CRS84' }
  if (/EPSG[^0-9]*4326/i.test(s) || /\/4326$/.test(s)) return { swap: true, crs: 'EPSG:4326' }
  const m = /EPSG[^0-9]*(\d+)/i.exec(s)
  if (m) {
    throw new StudioError('SERVICE_UNSUPPORTED_CRS', `GML 几何使用不支持的坐标系 srsName=${s}（仅支持 CRS84 / EPSG:4326）`, 400)
  }
  return { swap: false, crs: 'OGC:CRS84' }
}

function parseNumber(s: string): number | null {
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}

function toPosition(nums: number[], swap: boolean): Position | null {
  if (nums.length < 2) return null
  const [a, b] = nums as [number, number]
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null
  return swap ? [b, a] : [a, b]
}

function parsePosText(text: string, swap: boolean): Position | null {
  const parts = text.trim().split(/\s+/).map(parseNumber)
  if (parts.some((p) => p === null)) return null
  return toPosition(parts as number[], swap)
}

function parsePosListText(text: string, dim: number, swap: boolean, counter: { n: number }): Position[] {
  const nums = text.trim().split(/\s+/).map(parseNumber)
  if (nums.some((n) => n === null)) return []
  const vals = nums as number[]
  const step = Math.max(2, Math.min(4, Math.floor(dim) || 2))
  const out: Position[] = []
  for (let i = 0; i + step <= vals.length; i += step) {
    if (++counter.n > STUDIO_MAX_GEOM_POINTS_PER_FEATURE) {
      throw new StudioError('SERVICE_PARSE_ERROR', `单个要素几何坐标点超过 ${STUDIO_MAX_GEOM_POINTS_PER_FEATURE} 上限`, 400)
    }
    const pos = toPosition(vals.slice(i, i + step), swap)
    if (pos) out.push(pos)
  }
  return out
}

function parseGml2Coordinates(text: string, swap: boolean, counter: { n: number }): Position[] {
  const out: Position[] = []
  for (const tuple of text.trim().split(/\s+/)) {
    if (!tuple) continue
    const nums = tuple.split(',').map((s) => parseNumber(s.trim()))
    if (nums.some((n) => n === null)) continue
    if (++counter.n > STUDIO_MAX_GEOM_POINTS_PER_FEATURE) {
      throw new StudioError('SERVICE_PARSE_ERROR', `单个要素几何坐标点超过 ${STUDIO_MAX_GEOM_POINTS_PER_FEATURE} 上限`, 400)
    }
    const pos = toPosition(nums as number[], swap)
    if (pos) out.push(pos)
  }
  return out
}

function dimOf(node: unknown): number {
  const raw = nodeAttr(node, 'srsDimension') || nodeAttr(node, 'dimension')
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 2
}

/** 解析任意含坐标的节点（posList / pos / coordinates / coord）。 / Parse coordinate-bearing node. */
function parseCoordSequence(node: unknown, axis: AxisInfo, counter: { n: number }): Position[] {
  if (!isNode(node)) return []
  if (Array.isArray(node)) {
    const out: Position[] = []
    for (const item of node) out.push(...parseCoordSequence(item, axis, counter))
    return out
  }
  const out: Position[] = []
  if ('posList' in node) {
    for (const pl of asArray(node.posList)) {
      const text = nodeText(pl)
      if (text.trim()) out.push(...parsePosListText(text, dimOf(pl) || dimOf(node), axis.swap, counter))
    }
  }
  if ('pos' in node) {
    for (const p of asArray(node.pos)) {
      const text = nodeText(p)
      if (!text.trim()) continue
      if (++counter.n > STUDIO_MAX_GEOM_POINTS_PER_FEATURE) {
        throw new StudioError('SERVICE_PARSE_ERROR', `单个要素几何坐标点超过 ${STUDIO_MAX_GEOM_POINTS_PER_FEATURE} 上限`, 400)
      }
      const pos = parsePosText(text, axis.swap)
      if (pos) out.push(pos)
    }
  }
  if ('coordinates' in node) {
    for (const c of asArray(node.coordinates)) {
      const text = nodeText(c)
      if (text.trim()) out.push(...parseGml2Coordinates(text, axis.swap, counter))
    }
  }
  if ('coord' in node) {
    for (const c of asArray(node.coord)) {
      if (!isNode(c)) continue
      const x = parseNumber(nodeText(c.X))
      const y = parseNumber(nodeText(c.Y))
      if (x === null || y === null) continue
      if (++counter.n > STUDIO_MAX_GEOM_POINTS_PER_FEATURE) {
        throw new StudioError('SERVICE_PARSE_ERROR', `单个要素几何坐标点超过 ${STUDIO_MAX_GEOM_POINTS_PER_FEATURE} 上限`, 400)
      }
      const pos = toPosition([x, y], axis.swap)
      if (pos) out.push(pos)
    }
  }
  // 嵌套 segments / LineStringSegment / Ring
  for (const key of ['segments', 'LineStringSegment', 'LinearRing', 'Ring', 'posList', 'pointMember', 'pointMembers']) {
    if (key in node && key !== 'pointMember' && key !== 'pointMembers' && key !== 'posList') {
      for (const child of asArray(node[key])) out.push(...parseCoordSequence(child, axis, counter))
    }
  }
  return out
}

function closeRing(ring: Position[]): Position[] | null {
  if (ring.length < 3) return null
  const first = ring[0]!
  const last = ring[ring.length - 1]!
  if (first[0] !== last[0] || first[1] !== last[1]) ring = [...ring, [first[0]!, first[1]!]]
  return ring.length >= 4 ? ring : null
}

function parseRingNode(node: unknown, axis: AxisInfo, counter: { n: number }): Position[] | null {
  if (!isNode(node)) return null
  // node may be LinearRing or wrapper { LinearRing: {...} } or Ring
  let target: unknown = node
  if (isNode(node) && 'LinearRing' in node) target = node.LinearRing
  else if (isNode(node) && 'Ring' in node) target = node.Ring
  const pts = parseCoordSequence(target, axis, counter)
  return closeRing(pts)
}

function parsePolygonNode(node: XmlNode, axis: AxisInfo, counter: { n: number }): Geometry | null {
  const rings: Position[][] = []
  const exterior = node.exterior ?? (node.outerBoundaryIs && isNode(node.outerBoundaryIs) ? node.outerBoundaryIs : undefined)
  if (exterior !== undefined) {
    const ring = parseRingNode(exterior, axis, counter)
    if (ring) rings.push(ring)
  }
  const interiors = asArray(node.interior ?? (node.innerBoundaryIs ? asArray(node.innerBoundaryIs) : undefined))
  for (const inner of interiors) {
    const ring = parseRingNode(inner, axis, counter)
    if (ring) rings.push(ring)
  }
  if (rings.length === 0) {
    // Surface 的 patches / PolygonPatch 兼容
    if (isNode(node.patches)) {
      const patch = parsePolygonNode(node.patches, axis, counter)
      if (patch) return patch
    }
    return null
  }
  return { type: 'Polygon', coordinates: rings }
}

function parseLineNode(node: XmlNode, axis: AxisInfo, counter: { n: number }): Position[] {
  return parseCoordSequence(node, axis, counter)
}

function findChildGeometry(node: XmlNode, axis: AxisInfo, counter: { n: number }): Geometry | null {
  for (const [k, v] of Object.entries(node)) {
    if (k.startsWith('@_') || k === '#text') continue
    if (isGeometryKey(k)) {
      for (const item of asArray(v)) {
        const c = convertGeometryNode(k, item, axis, counter)
        if (c) return c
      }
    }
  }
  return null
}

function convertGeometryNode(tag: string, raw: unknown, axis: AxisInfo, counter: { n: number }): Geometry | null {
  const node = raw
  if (!isNode(node)) {
    // 可能是纯文本 pos 值（极少见）
    if (typeof node === 'string' || typeof node === 'number') {
      const pos = parsePosText(String(node), axis.swap)
      return tag === 'Point' && pos ? { type: 'Point', coordinates: pos } : null
    }
    return null
  }
  const localAxis = axisFromSrsName(nodeAttr(node, 'srsName')) ?? axis
  switch (tag) {
    case 'Point': {
      const pts = parseCoordSequence(node, localAxis, counter)
      return pts.length > 0 ? { type: 'Point', coordinates: pts[0]! } : null
    }
    case 'LineString':
    case 'Curve':
    case 'LineStringSegment': {
      const pts = parseLineNode(node, localAxis, counter)
      return pts.length >= 2 ? { type: 'LineString', coordinates: pts } : null
    }
    case 'Polygon':
    case 'Surface':
      return parsePolygonNode(node, localAxis, counter)
    case 'Envelope': {
      let lower: Position | null = null
      let upper: Position | null = null
      const lc = nodeAttr(node, 'lowerCorner') || nodeText(node.lowerCorner)
      const uc = nodeAttr(node, 'upperCorner') || nodeText(node.upperCorner)
      if (lc && luc(uc)) {
        lower = parsePosText(lc, localAxis.swap)
        upper = parsePosText(uc, localAxis.swap)
      }
      if (!lower || !upper) return null
      const minX = Math.min(lower[0]!, upper[0]!)
      const maxX = Math.max(lower[0]!, upper[0]!)
      const minY = Math.min(lower[1]!, upper[1]!)
      const maxY = Math.max(lower[1]!, upper[1]!)
      return {
        type: 'Polygon',
        coordinates: [[[minX, minY], [maxX, minY], [maxX, maxY], [minX, maxY], [minX, minY]]],
      }
    }
    case 'MultiPoint': {
      const pts: Position[] = []
      const members = [
        ...asArray(node.pointMember),
        ...(isNode(node.pointMembers) ? asArray(node.pointMembers.Point) : []),
      ]
      for (const m of members) {
        const g = isGeometryKey('Point') && isNode(m) && ('Point' in m || isNode(m.pointMember))
          ? (isNode(m) && 'Point' in m ? convertGeometryNode('Point', m.Point, localAxis, counter) : convertGeometryNode('Point', m, localAxis, counter))
          : convertGeometryNode('Point', m, localAxis, counter)
        if (g && g.type === 'Point') pts.push(g.coordinates)
      }
      return pts.length > 0 ? { type: 'MultiPoint', coordinates: pts } : null
    }
    case 'MultiCurve':
    case 'MultiLineString': {
      const lines: Position[][] = []
      const members = [
        ...asArray(node.curveMember),
        ...asArray(node.lineStringMember),
        ...(isNode(node.curveMembers) ? asArray(node.curveMembers.LineString ?? node.curveMembers.Curve ?? node.curveMembers) : []),
      ]
      for (const m of members) {
        let g: Geometry | null = null
        if (isNode(m) && 'LineString' in m) g = convertGeometryNode('LineString', m.LineString, localAxis, counter)
        else if (isNode(m) && 'Curve' in m) g = convertGeometryNode('Curve', m.Curve, localAxis, counter)
        else g = convertGeometryNode('LineString', m, localAxis, counter)
        if (g && g.type === 'LineString') lines.push(g.coordinates)
      }
      return lines.length > 0 ? { type: 'MultiLineString', coordinates: lines } : null
    }
    case 'MultiSurface':
    case 'MultiPolygon': {
      const polys: Position[][][] = []
      const members = [
        ...asArray(node.surfaceMember),
        ...asArray(node.polygonMember),
        ...(isNode(node.surfaceMembers) ? asArray((node.surfaceMembers as XmlNode).Polygon ?? node.surfaceMembers) : []),
      ]
      for (const m of members) {
        let g: Geometry | null = null
        if (isNode(m) && 'Polygon' in m) g = convertGeometryNode('Polygon', m.Polygon, localAxis, counter)
        else if (isNode(m) && 'Surface' in m) g = convertGeometryNode('Surface', m.Surface, localAxis, counter)
        else g = convertGeometryNode('Polygon', m, localAxis, counter)
        if (g && g.type === 'Polygon') polys.push(g.coordinates)
      }
      return polys.length > 0 ? { type: 'MultiPolygon', coordinates: polys } : null
    }
    case 'MultiGeometry': {
      const geoms: Geometry[] = []
      const members = [...asArray(node.geometryMember), ...asArray(node.geometryMembers)]
      for (const m of members) {
        const obj = isNode(m) ? m : null
        if (!obj) continue
        for (const [k, v] of Object.entries(obj)) {
          if (!isGeometryKey(k)) continue
          for (const item of asArray(v)) {
            const g = convertGeometryNode(k, item, localAxis, counter)
            if (g) geoms.push(g)
          }
        }
      }
      return geoms.length > 0 ? { type: 'GeometryCollection', geometries: geoms } : null
    }
    case 'LinearRing':
    case 'Ring': {
      const ring = parseRingNode(node, localAxis, counter)
      return ring ? { type: 'LineString', coordinates: ring } : null
    }
    default:
      return findChildGeometry(node, localAxis, counter)
  }
}

function luc(s: string): boolean {
  return typeof s === 'string' && s.length > 0
}

/** 从属性值（可能是几何包装节点）提取几何 + 几何属性名。 / Extract geometry + geometry property name from a property value. */
function extractGeometryFromProperty(value: unknown, axis: AxisInfo, counter: { n: number }): Geometry | null {
  if (Array.isArray(value)) {
    for (const v of value) {
      const g = extractGeometryFromProperty(v, axis, counter)
      if (g) return g
    }
    return null
  }
  if (!isNode(value)) return null
  // 属性节点本身带 srsName
  const localAxis = axisFromSrsName(nodeAttr(value, 'srsName')) ?? axis
  for (const [k, v] of Object.entries(value)) {
    if (k.startsWith('@_') || k === '#text') continue
    if (isGeometryKey(k)) {
      for (const item of asArray(v)) {
        const g = convertGeometryNode(k, item, localAxis, counter)
        if (g) return g
      }
    }
  }
  // 包装节点（如 <geometry><Point>…） / wrapper node
  if (isNode(value)) {
    const inner = findChildGeometry(value, localAxis, counter)
    if (inner) return inner
  }
  return null
}

function convertPropertyScalar(raw: unknown): unknown {
  if (raw === undefined || raw === null) return null
  if (Array.isArray(raw)) {
    return raw.length > 0 ? convertPropertyScalar(raw[0]) : null
  }
  if (isNode(raw)) {
    // 带属性的简单文本 / simple text with attributes
    if ('#text' in raw) return convertPropertyScalar(raw['#text'])
    // xlink 引用等：保留 href 或 JSON
    const href = nodeAttr(raw, 'href')
    if (href) return href
    // 嵌套对象序列化为 JSON 字符串
    const plain: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(raw)) {
      if (k.startsWith('@_') || k === '#text') continue
      plain[k] = convertPropertyScalar(v)
    }
    return Object.keys(plain).length > 0 ? JSON.stringify(plain) : null
  }
  if (typeof raw === 'string') {
    const t = raw.trim()
    if (/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(t)) {
      const n = Number(t)
      if (Number.isFinite(n)) return n
    }
    return raw
  }
  if (typeof raw === 'number' || typeof raw === 'boolean') return raw
  return String(raw)
}

export interface ParsedGmlFeature {
  properties: Record<string, unknown>
  geometry: Geometry | null
}

export interface ParsedGmlResult {
  features: ParsedGmlFeature[]
  rootName: string
  featureName?: string
  exceptionText?: string
  crs?: string
}

/** 提取 WFS ExceptionReport 文本。 / Extract WFS ExceptionReport text. */
export function extractExceptionText(root: XmlNode): string | null {
  for (const key of ['ExceptionReport', 'ServiceExceptionReport']) {
    if (key in root) {
      const node = root[key]
      const texts: string[] = []
      const walk = (v: unknown): void => {
        if (Array.isArray(v)) { for (const x of v) walk(x); return }
        if (typeof v === 'string' || typeof v === 'number') {
          const s = String(v).trim()
          if (s) texts.push(s)
          return
        }
        if (!isNode(v)) return
        for (const [k, val] of Object.entries(v)) {
          if (k === 'ExceptionText' || k === 'ServiceException' || k === 'Exception') {
            for (const item of asArray(val)) {
              const t = nodeText(item)
              if (t) texts.push(t)
              else walk(item)
            }
          } else if (typeof val === 'object') walk(val)
        }
      }
      walk(node)
      return texts.length > 0 ? texts.join('; ') : '服务返回异常报告'
    }
  }
  return null
}

export function collectionRootName(root: XmlNode): string {
  for (const k of Object.keys(root)) {
    if (k.startsWith('@_') || k === '#text') continue
    return k
  }
  return ''
}

/**
 * 解析 GML FeatureCollection（WFS GetFeature XML）为要素列表。
 * Parse a GML FeatureCollection (WFS GetFeature XML) into features.
 */
export function parseGmlFeatureCollection(xml: string, opts: { layerLocalName?: string } = {}): ParsedGmlResult {
  const root = parseXmlTree(xml)
  const rootName = collectionRootName(root)
  const exceptionText = extractExceptionText(root)
  if (exceptionText) {
    return { features: [], rootName, exceptionText }
  }
  const fcKey = ['FeatureCollection', 'FeatureCollectionWithGml', 'wfs:FeatureCollection'].find((k) => k in root)
  const fcNode = fcKey ? root[fcKey] : root[Object.keys(root).find((k) => !k.startsWith('@_') && k !== '#text') ?? '']
  if (!isNode(fcNode)) {
    throw new StudioError('SERVICE_PARSE_ERROR', `无法识别的 GML 响应（根节点 ${rootName || '空'}）`, 400)
  }
  let axis: AxisInfo = { swap: false, crs: 'OGC:CRS84' }
  const collectionSrs = nodeAttr(fcNode, 'srsName')
  if (collectionSrs) axis = axisFromSrsName(collectionSrs) ?? axis

  const members = [...asArray(fcNode.featureMember), ...asArray(fcNode.member), ...asArray(fcNode.featureMembers)]
  const features: ParsedGmlFeature[] = []
  let featureName: string | undefined
  const wantedLocal = opts.layerLocalName
    ? opts.layerLocalName.includes(':') ? opts.layerLocalName.slice(opts.layerLocalName.lastIndexOf(':') + 1) : opts.layerLocalName
    : undefined

  for (const member of members) {
    if (!isNode(member)) continue
    // member 下首个要素子节点
    let feat: unknown = null
    let featTag = ''
    const candidateKeys = Object.keys(member).filter((k) => !k.startsWith('@_') && k !== '#text')
    if (candidateKeys.length === 0) continue
    if (wantedLocal) {
      const hit = candidateKeys.find((k) => k.toLowerCase() === wantedLocal.toLowerCase())
      featTag = hit ?? candidateKeys[0]!
    } else {
      featTag = candidateKeys[0]!
    }
    feat = member[featTag]
    if (Array.isArray(feat)) feat = feat[0]
    if (!isNode(feat)) continue
    featureName = featureName ?? featTag
    const properties: Record<string, unknown> = {}
    let geometry: Geometry | null = null
    const counter = { n: 0 }
    for (const [k, v] of Object.entries(feat)) {
      if (k.startsWith('@_') || k === '#text') continue
      // 跳过属性容器（如 gml:name 保留） / skip attribute containers
      if (k === 'boundedBy' || k === 'metaDataProperty' || k === 'description' || k === 'identifier' || k === 'name' && typeof v === 'string' && !geometry) {
        // boundedBy 含 Envelope（不是要素几何）——跳过 / boundedBy holds Envelope (not feature geometry) - skip
        if (k === 'boundedBy') continue
      }
      const g = extractGeometryFromProperty(v, axis, counter)
      if (g) {
        if (!geometry) geometry = g
        continue
      }
      properties[k] = convertPropertyScalar(v)
    }
    features.push({ properties, geometry })
  }
  return {
    features,
    rootName,
    ...(featureName ? { featureName } : {}),
    crs: axis.crs,
  }
}
