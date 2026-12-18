/**
 * GPX 解析器（fast-xml-parser，纯 JS 回退路径）：wpt → waypoints 点层、trk/trkseg → tracks 线层、
 * rte/rtept → routes 线层。层名与 GDAL GPX 驱动的主层一致（waypoints/routes/tracks）。
 */
import { readFile, open } from 'node:fs/promises'
import { XMLParser } from 'fast-xml-parser'
import type { Geometry, Position } from 'geojson'
import { TileArchiveError, errMessage } from '../../tiles/errors.js'
import { MAX_LOCAL_TEXT_BYTES, MAX_VECTOR_FEATURES } from '../../upload-limits.js'
import { assertNoXmlDtd, normalizeGeometry, normalizePropValue, type JsVectorRow } from './shared.js'

export const GPX_LAYERS = ['waypoints', 'tracks', 'routes'] as const
export type GpxLayerName = (typeof GPX_LAYERS)[number]

export interface GpxParseResult {
  layers: Record<GpxLayerName, JsVectorRow[]>
  badCount: number
  warnings: string[]
}

export interface GpxScanInfo {
  waypoints: number
  tracks: number
  routes: number
}

const NUMERIC_PROPS = new Set(['ele', 'magvar', 'geoidheight', 'hdop', 'vdop', 'pdop', 'ageofdgpsdata', 'sat', 'dgpsid'])

function asArray<T>(v: T | T[] | undefined | null): T[] {
  if (v == null) return []
  return Array.isArray(v) ? v : [v]
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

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
    return null
  }
  return null
}

function numOf(v: unknown): number | null {
  const t = textOf(v)
  if (t == null || t === '') return null
  const n = Number(t)
  return Number.isFinite(n) ? n : null
}

function collectProps(node: Record<string, unknown>): Record<string, string | number | boolean | null> {
  const props: Record<string, string | number | boolean | null> = {}
  for (const [k, v] of Object.entries(node)) {
    if (k.startsWith('@_') || k === '#text') continue
    if (k === 'extensions' || k === 'link' || k === 'trkseg' || k === 'rtept' || k === 'trkpt') continue
    if (NUMERIC_PROPS.has(k)) {
      const n = numOf(v)
      if (n != null) props[k] = n
      continue
    }
    const t = textOf(v)
    if (t != null && t !== '') props[k] = t
    else if (isObj(v) && k.startsWith('link')) {
      const href = textOf((v as Record<string, unknown>)['@_href'])
      if (href) props[k] = href
    }
  }
  return props
}

function latLonOf(node: Record<string, unknown>): Position | null {
  const lat = numOf(node['@_lat'])
  const lon = numOf(node['@_lon'])
  if (lat == null || lon == null) return null
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null
  return [lon, lat]
}

/** 解析 GPX 文本（不抛空文件/坏节点以外的错误）。 / Parse GPX text. */
export function parseGpxText(xml: string): GpxParseResult {
  if (!xml || !xml.trim()) throw new TileArchiveError('EMPTY_FILE', 'GPX 文件为空')
  assertNoXmlDtd(xml, 'GPX')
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
    throw new TileArchiveError('CORRUPT_FILE', `GPX 解析失败：${errMessage(err)}`)
  }
  if (!isObj(doc) || !('gpx' in doc) || !isObj(doc.gpx)) {
    throw new TileArchiveError('CORRUPT_FILE', '不是有效的 GPX 文件（缺少 <gpx> 根节点）')
  }
  const gpx = doc.gpx as Record<string, unknown>
  const layers: Record<GpxLayerName, JsVectorRow[]> = { waypoints: [], tracks: [], routes: [] }
  let badCount = 0
  let total = 0
  const bump = (): void => {
    total += 1
    if (total > MAX_VECTOR_FEATURES) {
      throw new TileArchiveError('FILE_TOO_LARGE', `GPX 要素数超过上限 ${MAX_VECTOR_FEATURES}，请拆分文件后再加载`)
    }
  }
  // waypoints / 航点
  for (const wpt of asArray(gpx.wpt)) {
    if (!isObj(wpt)) { badCount += 1; continue }
    const pos = latLonOf(wpt)
    if (!pos) { badCount += 1; continue }
    bump()
    layers.waypoints.push({ geometry: { type: 'Point', coordinates: pos }, properties: collectProps(wpt) })
  }
  // tracks / 轨迹（按 trk 聚合，多 trkseg → MultiLineString）
  for (const trk of asArray(gpx.trk)) {
    if (!isObj(trk)) { badCount += 1; continue }
    const lines: Position[][] = []
    for (const seg of asArray(trk.trkseg)) {
      if (!isObj(seg)) continue
      const line: Position[] = []
      for (const pt of asArray(seg.trkpt)) {
        if (!isObj(pt)) continue
        const pos = latLonOf(pt)
        if (pos) line.push(pos)
      }
      if (line.length >= 2) lines.push(line)
    }
    if (lines.length === 0) { badCount += 1; continue }
    const geom: Geometry = lines.length === 1
      ? { type: 'LineString', coordinates: lines[0]! }
      : { type: 'MultiLineString', coordinates: lines }
    const norm = normalizeGeometry(geom)
    if (!norm) { badCount += 1; continue }
    bump()
    layers.tracks.push({ geometry: norm, properties: collectProps(trk) })
  }
  // routes / 路线
  for (const rte of asArray(gpx.rte)) {
    if (!isObj(rte)) { badCount += 1; continue }
    const line: Position[] = []
    for (const pt of asArray(rte.rtept)) {
      if (!isObj(pt)) continue
      const pos = latLonOf(pt)
      if (pos) line.push(pos)
    }
    if (line.length < 2) { badCount += 1; continue }
    const norm = normalizeGeometry({ type: 'LineString', coordinates: line })
    if (!norm) { badCount += 1; continue }
    bump()
    layers.routes.push({ geometry: norm, properties: collectProps(rte) })
  }
  const warnings: string[] = []
  if (badCount > 0) warnings.push(`已跳过 ${badCount} 个无效 GPX 节点`)
  return { layers, badCount, warnings }
}

/** 流式统计 GPX 各层要素数（inspect 用）。 / Stream-count GPX layer features for inspect. */
export async function scanGpxFile(filePath: string): Promise<GpxScanInfo> {
  const info: GpxScanInfo = { waypoints: 0, tracks: 0, routes: 0 }
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(filePath, 'r')
  } catch (err) {
    throw new TileArchiveError('FILE_NOT_FOUND', `无法读取 GPX 文件：${errMessage(err)}`)
  }
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024)
    let pos = 0
    let tail = ''
    let readBytes = 0
    let sawGpx = false
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, pos)
      if (bytesRead <= 0) break
      pos += bytesRead
      readBytes += bytesRead
      const text = tail + chunk.subarray(0, bytesRead).toString('utf8')
      if (/<gpx[\s>]/i.test(text)) sawGpx = true
      info.waypoints += (text.match(/<wpt(?=[\s/>])/g) ?? []).length
      info.tracks += (text.match(/<trk(?=[\s/>])/g) ?? []).length
      info.routes += (text.match(/<rte(?=[\s/>])/g) ?? []).length
      tail = text.slice(-16)
      if (readBytes > MAX_LOCAL_TEXT_BYTES) break
    }
    if (!sawGpx) throw new TileArchiveError('CORRUPT_FILE', '不是有效的 GPX 文件（缺少 <gpx> 根节点）')
    return info
  } finally {
    await handle.close().catch(() => {})
  }
}

/** 读取并解析本地 GPX 文件。 / Read and parse a local GPX file. */
export async function parseGpxFile(filePath: string): Promise<GpxParseResult> {
  let buf: Buffer
  try {
    buf = await readFile(filePath)
  } catch (err) {
    throw new TileArchiveError('FILE_NOT_FOUND', `无法读取 GPX 文件：${errMessage(err)}`)
  }
  if (buf.byteLength === 0) throw new TileArchiveError('EMPTY_FILE', 'GPX 文件为空')
  if (buf.byteLength > MAX_LOCAL_TEXT_BYTES) {
    throw new TileArchiveError('FILE_TOO_LARGE', `GPX 文件超过 ${Math.round(MAX_LOCAL_TEXT_BYTES / 1024 / 1024)}MB 上限，请拆分文件后再加载`)
  }
  return parseGpxText(buf.toString('utf8'))
}

export function normalizeGpxProp(v: unknown): string | number | boolean | null {
  return normalizePropValue(v)
}
