/**
 * KML 解析器（fast-xml-parser，纯 JS 回退路径）：支持 Document/Folder 内的 Placemark，
 * Point/LineString/LinearRing/Polygon/MultiGeometry（递归），ExtendedData/SchemaData 属性；
 * 坏 Placemark 跳过计数；禁用 DTD/实体。
 */
import { readFile, open } from 'node:fs/promises'
import { XMLParser } from 'fast-xml-parser'
import type { Geometry, Position } from 'geojson'
import { TileArchiveError, errMessage } from '../../tiles/errors.js'
import { MAX_LOCAL_TEXT_BYTES, MAX_VECTOR_FEATURES } from '../../upload-limits.js'
import {
  assertNoXmlDtd,
  normalizeGeometry,
  normalizePropValue,
  type JsVectorRow,
} from './shared.js'

export interface KmlParseResult {
  rows: JsVectorRow[]
  badCount: number
  warnings: string[]
}

function asArray<T>(v: T | T[] | undefined | null): T[] {
  if (v == null) return []
  return Array.isArray(v) ? v : [v]
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

/** 取 XML 节点纯文本（支持 #text 与 CDATA 归一）。 / Extract plain text from a node. */
function textOf(v: unknown): string | null {
  if (v == null) return null
  if (typeof v === 'string') return v.trim()
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (Array.isArray(v)) {
    const parts = v.map(textOf).filter((s): s is string => s != null && s !== '')
    return parts.length ? parts.join(' ') : null
  }
  if (isObj(v)) {
    if ('#text' in v) return textOf(v['#text'])
    if ('value' in v) return textOf(v.value)
    return null
  }
  return null
}

/** 解析 KML coordinates 文本为 [lon,lat] 列表。 / Parse KML coordinates text into [lon,lat] tuples. */
export function parseKmlCoordinates(text: string | null | undefined): Position[] {
  if (!text) return []
  const out: Position[] = []
  for (const token of String(text).trim().split(/\s+/)) {
    if (!token) continue
    const parts = token.split(',')
    if (parts.length < 2) continue
    const x = Number(parts[0])
    const y = Number(parts[1])
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue
    out.push([x, y])
  }
  return out
}

function closeRing(ring: Position[]): Position[] {
  if (ring.length < 3) return ring
  const first = ring[0]!
  const last = ring[ring.length - 1]!
  if (first[0] !== last[0] || first[1] !== last[1]) return [...ring, [first[0]!, first[1]!]]
  return ring
}

function ringFromLinearRing(lr: unknown): Position[] | null {
  if (!isObj(lr)) return null
  const coords = parseKmlCoordinates(textOf(lr.coordinates))
  if (coords.length < 3) return null
  return closeRing(coords)
}

/** 解析单个几何节点（Point/LineString/Polygon/MultiGeometry）。 / Parse a single KML geometry node. */
export function parseKmlGeometry(node: Record<string, unknown>): Geometry | null {
  if ('Point' in node && isObj(node.Point)) {
    const coords = parseKmlCoordinates(textOf(node.Point.coordinates))
    if (coords.length === 0) return null
    return { type: 'Point', coordinates: coords[0]! }
  }
  if ('LineString' in node && isObj(node.LineString)) {
    const coords = parseKmlCoordinates(textOf(node.LineString.coordinates))
    if (coords.length < 2) return null
    return { type: 'LineString', coordinates: coords }
  }
  if ('LinearRing' in node && isObj(node.LinearRing)) {
    const ring = ringFromLinearRing(node.LinearRing)
    if (!ring) return null
    return { type: 'LineString', coordinates: ring }
  }
  if ('Polygon' in node && isObj(node.Polygon)) {
    const poly = node.Polygon
    const outerNode = poly.outerBoundaryIs
    let outerRing: Position[] | null = null
    if (isObj(outerNode)) {
      const lr = (outerNode as Record<string, unknown>).LinearRing
      outerRing = ringFromLinearRing(lr)
    } else {
      // <Polygon><LinearRing> 直接子元素（非标准但偶见） / direct LinearRing child
      outerRing = ringFromLinearRing(outerNode)
    }
    // 也有 <Polygon><outerBoundaryIs><coordinates> 的简写 / tolerate coordinates directly under outerBoundaryIs
    if (!outerRing && isObj(outerNode) && 'coordinates' in outerNode) {
      const coords = parseKmlCoordinates(textOf((outerNode as Record<string, unknown>).coordinates))
      if (coords.length >= 3) outerRing = closeRing(coords)
    }
    if (!outerRing) return null
    const rings: Position[][] = [outerRing]
    for (const inner of asArray(poly.innerBoundaryIs)) {
      if (!isObj(inner)) continue
      const lr = (inner as Record<string, unknown>).LinearRing
      const ring = ringFromLinearRing(lr)
      if (ring) rings.push(ring)
    }
    return { type: 'Polygon', coordinates: rings }
  }
  if ('MultiGeometry' in node && isObj(node.MultiGeometry)) {
    const mg = node.MultiGeometry as Record<string, unknown>
    const geoms: Geometry[] = []
    for (const key of ['Point', 'LineString', 'LinearRing', 'Polygon', 'MultiGeometry']) {
      if (!(key in mg)) continue
      if (key === 'MultiGeometry') {
        for (const sub of asArray(mg.MultiGeometry)) {
          if (!isObj(sub)) continue
          const g = parseKmlGeometry(sub)
          if (g) geoms.push(g)
        }
        continue
      }
      for (const sub of asArray(mg[key])) {
        if (!isObj(sub)) continue
        const g = parseKmlGeometry({ [key]: sub })
        if (g) geoms.push(g)
      }
    }
    if (geoms.length === 0) return null
    if (geoms.length === 1) return geoms[0]!
    return { type: 'GeometryCollection', geometries: geoms }
  }
  return null
}

function extractExtendedData(ed: unknown, props: Record<string, string | number | boolean | null>): void {
  if (!isObj(ed)) return
  for (const d of asArray(ed.Data)) {
    if (!isObj(d)) continue
    const name = d['@_name']
    if (name == null) continue
    const v = d.value !== undefined ? d.value : d['#text']
    props[String(name)] = normalizePropValue(textOf(v) ?? textOf(d))
  }
  for (const sd of asArray(ed.SimpleData)) {
    if (!isObj(sd)) continue
    const name = sd['@_name']
    if (name == null) continue
    props[String(name)] = normalizePropValue(textOf(sd['#text'] ?? sd.value ?? sd))
  }
  for (const sdata of asArray(ed.SchemaData)) {
    if (!isObj(sdata)) continue
    for (const sd of asArray(sdata.SimpleData)) {
      if (!isObj(sd)) continue
      const name = sd['@_name']
      if (name == null) continue
      props[String(name)] = normalizePropValue(textOf(sd['#text'] ?? sd.value ?? sd))
    }
  }
  // ExtendedData 直接挂载的其它字段（部分工具生成） / other plain-key fields
  for (const [k, v] of Object.entries(ed)) {
    if (k.startsWith('@_') || k === 'Data' || k === 'SimpleData' || k === 'SchemaData') continue
    if (props[k] === undefined) props[k] = normalizePropValue(textOf(v) ?? (isObj(v) ? JSON.stringify(v) : v))
  }
}

function collectPlacemarks(node: unknown, out: Array<Record<string, unknown>>, max: number): void {
  if (Array.isArray(node)) {
    for (const item of node) collectPlacemarks(item, out, max)
    return
  }
  if (!isObj(node)) return
  if ('Placemark' in node) {
    for (const p of asArray(node.Placemark)) {
      if (isObj(p)) {
        out.push(p)
        if (out.length > max) {
          throw new TileArchiveError('FILE_TOO_LARGE', `KML 要素数超过上限 ${max}，请拆分文件后再加载`)
        }
      }
    }
    return
  }
  for (const [k, v] of Object.entries(node)) {
    if (k.startsWith('@_') || k === '#text') continue
    if (typeof v === 'object' && v !== null) collectPlacemarks(v, out, max)
  }
}

/** 解析 KML 文本。 / Parse KML text. */
export function parseKmlText(xml: string): KmlParseResult {
  if (!xml || !xml.trim()) throw new TileArchiveError('EMPTY_FILE', 'KML 文件为空')
  assertNoXmlDtd(xml, 'KML')
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    textNodeName: '#text',
    parseTagValue: false,
    parseAttributeValue: false,
    trimValues: true,
    processEntities: true,
    htmlEntities: false,
    removeNSPrefix: true,
    allowBooleanAttributes: true,
    isArray: () => false,
  })
  let doc: unknown
  try {
    doc = parser.parse(xml)
  } catch (err) {
    throw new TileArchiveError('CORRUPT_FILE', `KML 解析失败：${errMessage(err)}`)
  }
  if (!isObj(doc) || !('kml' in doc)) {
    throw new TileArchiveError('CORRUPT_FILE', '不是有效的 KML 文件（缺少 <kml> 根节点）')
  }
  const kml = doc.kml
  const warnings: string[] = []
  const rows: JsVectorRow[] = []
  let badCount = 0
  if (typeof xml === 'string' && /<Style[\s>]|<styleUrl>/i.test(xml)) {
    warnings.push('KML 样式/图标未导入，已按默认样式显示')
  }
  if (/<NetworkLink[\s>]/i.test(xml)) {
    warnings.push('KML 中的 NetworkLink 已忽略')
  }
  const placemarks: Array<Record<string, unknown>> = []
  collectPlacemarks(kml, placemarks, MAX_VECTOR_FEATURES)
  for (const pm of placemarks) {
    const props: Record<string, string | number | boolean | null> = {}
    if (pm.name != null) {
      const n = textOf(pm.name)
      if (n != null && n !== '') props.name = n
    }
    if (pm.description != null) {
      const d = textOf(pm.description)
      if (d != null && d !== '') props.description = d
    }
    if (pm.ExtendedData != null) extractExtendedData(pm.ExtendedData, props)
    let geom: Geometry | null = null
    try {
      geom = parseKmlGeometry(pm)
    } catch {
      geom = null
    }
    if (!geom) {
      badCount += 1
      continue
    }
    const normalized = normalizeGeometry(geom)
    if (!normalized) {
      badCount += 1
      continue
    }
    rows.push({ geometry: normalized, properties: props })
  }
  if (rows.length === 0 && badCount === 0) {
    throw new TileArchiveError('CORRUPT_FILE', 'KML 中未找到可解析的 Placemark 要素')
  }
  if (rows.length === 0) {
    throw new TileArchiveError('CORRUPT_FILE', `KML 中没有有效几何要素（坏节点 ${badCount} 个）`)
  }
  if (badCount > 0) warnings.push(`已跳过 ${badCount} 个无效 Placemark`)
  return { rows, badCount, warnings }
}

/** 读取并解析本地 KML 文件（大小上限校验）。 / Read and parse a local KML file with size limits. */
export async function parseKmlFile(filePath: string): Promise<KmlParseResult> {
  let buf: Buffer
  try {
    buf = await readFile(filePath)
  } catch (err) {
    throw new TileArchiveError('FILE_NOT_FOUND', `无法读取 KML 文件：${errMessage(err)}`)
  }
  if (buf.byteLength === 0) throw new TileArchiveError('EMPTY_FILE', 'KML 文件为空')
  if (buf.byteLength > MAX_LOCAL_TEXT_BYTES) {
    throw new TileArchiveError('FILE_TOO_LARGE', `KML 文件超过 ${Math.round(MAX_LOCAL_TEXT_BYTES / 1024 / 1024)}MB 上限，请拆分文件或先转为 GeoJSONL 后再加载`)
  }
  return parseKmlText(buf.toString('utf8'))
}

/** 流式统计文件中的 Placemark 数量（inspect 用，轻量）。 / Stream-count Placemark occurrences for inspect. */
export async function countKmlPlacemarksFile(filePath: string): Promise<number> {
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(filePath, 'r')
  } catch {
    return 0
  }
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024)
    let total = 0
    let tail = ''
    let pos = 0
    let readBytes = 0
    const maxScan = MAX_LOCAL_TEXT_BYTES
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, pos)
      if (bytesRead <= 0) break
      pos += bytesRead
      readBytes += bytesRead
      const text = tail + chunk.subarray(0, bytesRead).toString('utf8')
      const matches = text.match(/<Placemark(?=[\s/>])/g)
      if (matches) total += matches.length
      tail = text.slice(-32)
      if (readBytes >= maxScan) break
    }
    return total
  } catch {
    return 0
  } finally {
    await handle.close().catch(() => {})
  }
}
