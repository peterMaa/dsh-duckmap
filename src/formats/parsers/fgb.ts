/**
 * FlatGeobuf 解析器（官方 flatgeobuf 纯 JS 流式回退路径）：
 * header 读取（几何类型/字段/CRS/envelope/featureCount）不整包读入；
 * 逐 feature 解码为统一 JS 矢量行（GeoJSON 几何），供 load-vector 流式入 DuckDB / 物化。
 */
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { geojson as fgbGeojson } from 'flatgeobuf'
import type { HeaderMeta, CrsMeta } from 'flatgeobuf'
import type { BBox, Geometry } from 'geojson'
import { TileArchiveError, errMessage } from '../../tiles/errors.js'
import { MAX_VECTOR_FEATURES } from '../../upload-limits.js'
import {
  normalizeCrsName,
  normalizeGeometry,
  normalizeProperties,
  type JsVectorRow,
} from './shared.js'

/** FlatGeobuf GeometryType 枚举 → GeoJSON 几何类型名。 / Map FlatGeobuf GeometryType enum to GeoJSON geometry type. */
export function fgbGeometryTypeName(gt: number | undefined | null): string {
  switch (gt) {
    case 1: return 'Point'
    case 2: return 'LineString'
    case 3: return 'Polygon'
    case 4: return 'MultiPoint'
    case 5: return 'MultiLineString'
    case 6: return 'MultiPolygon'
    case 7: return 'GeometryCollection'
    default: return 'Unknown'
  }
}

export interface FgbHeaderInfo {
  geometryType: string
  geometryTypeCode: number
  featureCount: number
  fields: string[]
  crs: string | null
  crsDefinition?: string
  bounds?: [number, number, number, number]
  title?: string
  warnings: string[]
}

/** 从 HeaderMeta.crs 解析出可用的 CRS 名与可选定义（WKT/code_string）。 / Resolve CRS from FlatGeobuf header metadata. */
export function resolveFgbCrs(crs: CrsMeta | null | undefined): { crs: string | null; definition?: string; warning?: string } {
  if (!crs) return { crs: null, warning: 'FGB 未声明 CRS，按 WGS84 处理' }
  const org = (crs.org ?? '').trim().toUpperCase()
  const codeStr = (crs.code_string ?? '').trim()
  const name = (crs.name ?? '').trim()
  const wkt = (crs.wkt ?? '').trim() || undefined
  if (org === 'EPSG' && Number.isFinite(crs.code) && crs.code > 0) {
    return { crs: crs.code === 4326 ? null : `EPSG:${crs.code}`, definition: wkt }
  }
  // 官方 flatgeobuf serialize(fc, crsCode) 只写数字 code（org 为空）：按 EPSG 处理 / numeric-only crs code from official serializer
  if (!org && Number.isFinite(crs.code) && crs.code > 0) {
    return { crs: crs.code === 4326 ? null : `EPSG:${crs.code}`, definition: wkt }
  }
  if (org === 'OGC' && /CRS84/i.test(codeStr || name)) {
    return { crs: null }
  }
  if (codeStr) {
    const normalized = normalizeCrsName(codeStr)
    if (normalized && /^EPSG:\d+$/.test(normalized)) return { crs: normalized, definition: wkt }
    if (!normalized && /(4326|CRS84)/i.test(codeStr)) return { crs: null }
  }
  if (name && /(wgs\s*84|wgs84|crs84)/i.test(name) && !/web\s*mercator|pseudo/i.test(name)) {
    return { crs: null }
  }
  if (wkt) {
    // 从 WKT 尾部 AUTHORITY["EPSG","xxxx"] 提取 / extract trailing EPSG authority from WKT
    const m = /AUTHORITY\s*\[\s*"EPSG"\s*,\s*"(\d+)"\s*\]\s*\]?\s*$/i.exec(wkt)
    if (m) {
      const code = Number(m[1])
      return { crs: code === 4326 ? null : `EPSG:${code}`, definition: wkt }
    }
    const label = codeStr || name || (org ? `${org}:${crs.code}` : 'unknown')
    return { crs: label, definition: wkt, warning: `FGB 的 CRS「${label}」未识别为 EPSG 编码，将尝试按 WKT 转换` }
  }
  const fallback = codeStr || (org && Number.isFinite(crs.code) ? `${org}:${crs.code}` : '') || name
  if (!fallback) return { crs: null, warning: 'FGB 未声明 CRS，按 WGS84 处理' }
  return { crs: fallback, warning: `FGB 的 CRS「${fallback}」未识别，若坐标不在 WGS84 请显式传 sourceCrs` }
}

function headerToInfo(meta: HeaderMeta): FgbHeaderInfo {
  const warnings: string[] = []
  const crsRes = resolveFgbCrs(meta.crs)
  if (crsRes.warning) warnings.push(crsRes.warning)
  let bounds: [number, number, number, number] | undefined
  if (meta.envelope && meta.envelope.length >= 4) {
    const [a, b, c, d] = meta.envelope
    if (Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c) && Number.isFinite(d)) {
      const w = Math.min(a!, c!)
      const s = Math.min(b!, d!)
      const e = Math.max(a!, c!)
      const n = Math.max(b!, d!)
      bounds = [w, s, e, n]
    }
  }
  return {
    geometryType: fgbGeometryTypeName(meta.geometryType),
    geometryTypeCode: meta.geometryType,
    featureCount: Number.isFinite(meta.featuresCount) ? Math.max(0, meta.featuresCount) : 0,
    fields: (meta.columns ?? []).map((c) => c.name).filter((s): s is string => !!s),
    crs: crsRes.crs,
    ...(crsRes.definition ? { crsDefinition: crsRes.definition } : {}),
    ...(bounds ? { bounds } : {}),
    ...(meta.title ? { title: meta.title } : {}),
    warnings,
  }
}

function openFgbStream(filePath: string): { stream: ReturnType<typeof createReadStream>; input: never } {
  const stream = createReadStream(filePath, { highWaterMark: 256 * 1024 })
  const input = Readable.toWeb(stream) as unknown as never
  return { stream, input }
}

/** 读取 FGB header（轻量，仅读文件头部附近字节）。 / Read the FGB header cheaply. */
export async function readFgbHeader(filePath: string): Promise<FgbHeaderInfo> {
  let st: Awaited<ReturnType<typeof stat>>
  try {
    st = await stat(filePath)
  } catch (err) {
    throw new TileArchiveError('FILE_NOT_FOUND', `无法读取 FGB 文件：${errMessage(err)}`)
  }
  if (!st.isFile()) throw new TileArchiveError('FILE_NOT_FOUND', `FGB 路径不是文件：${filePath}`)
  if (st.size === 0) throw new TileArchiveError('EMPTY_FILE', 'FGB 文件为空')
  let meta: HeaderMeta | null = null
  const { stream, input } = openFgbStream(filePath)
  const gen = fgbGeojson.deserialize(input, {
    headerMetaFn: (m: HeaderMeta) => { meta = m },
  })
  try {
    const first = await gen.next()
    if (first.done) { /* empty layer with valid header */ }
  } catch (err) {
    stream.destroy()
    throw new TileArchiveError('CORRUPT_FILE', `FGB 文件损坏或不是有效的 FlatGeobuf：${errMessage(err)}`)
  }
  try { await gen.return(undefined) } catch { /* ignore */ }
  stream.destroy()
  if (!meta) {
    throw new TileArchiveError('CORRUPT_FILE', 'FGB 文件缺少有效的 FlatGeobuf header')
  }
  return headerToInfo(meta as HeaderMeta)
}

/** FGB magic 校验（8 字节：fgb + version + fgb + 0）。 / Validate FlatGeobuf magic bytes. */
export function isFgbMagic(head: Uint8Array): boolean {
  return head.byteLength >= 8
    && head[0] === 0x66 && head[1] === 0x67 && head[2] === 0x62
    && head[4] === 0x66 && head[5] === 0x67 && head[6] === 0x62
}

/**
 * 流式遍历 FGB 要素。坏 feature 跳过计数；超过上限抛 FILE_TOO_LARGE。
 * Stream FGB features; bad features are skipped and counted; exceeding the feature cap throws.
 */
export async function iterateFgbRows(
  filePath: string,
  onRow: (row: JsVectorRow, index: number) => void | Promise<void>,
  opts: { maxFeatures?: number; signal?: AbortSignal } = {},
): Promise<{ total: number; badCount: number; header: FgbHeaderInfo | null }> {
  const maxFeatures = opts.maxFeatures ?? MAX_VECTOR_FEATURES
  let header: FgbHeaderInfo | null = null
  let meta: HeaderMeta | null = null
  const { stream, input } = openFgbStream(filePath)
  const gen = fgbGeojson.deserialize(input, {
    headerMetaFn: (m: HeaderMeta) => { meta = m; header = headerToInfo(m) },
    ...(opts.signal ? { signal: opts.signal } : {}),
  })
  let total = 0
  let badCount = 0
  try {
    for await (const feature of gen) {
      if (!feature) continue
      let geom: Geometry | null = null
      try {
        geom = normalizeGeometry(feature.geometry)
      } catch {
        geom = null
      }
      if (!geom) { badCount += 1; continue }
      const props = normalizeProperties((feature.properties ?? {}) as Record<string, unknown>)
      await onRow({ geometry: geom, properties: props }, total)
      total += 1
      if (total > maxFeatures) {
        throw new TileArchiveError('FILE_TOO_LARGE', `FGB 要素数超过上限 ${maxFeatures}，请拆分文件后再加载`)
      }
    }
  } catch (err) {
    if (err instanceof TileArchiveError) throw err
    throw new TileArchiveError('CORRUPT_FILE', `FGB 读取失败：${errMessage(err)}`)
  } finally {
    try { await gen.return(undefined) } catch { /* ignore */ }
    stream.destroy()
  }
  if (!meta) {
    throw new TileArchiveError('CORRUPT_FILE', 'FGB 文件缺少有效的 FlatGeobuf header')
  }
  return { total, badCount, header }
}

/** 一次性读取全部 FGB 要素（小文件/测试用）。 / Read all FGB features into memory (small files / tests). */
export async function readFgbRows(filePath: string): Promise<{ rows: JsVectorRow[]; header: FgbHeaderInfo | null; badCount: number }> {
  const rows: JsVectorRow[] = []
  const res = await iterateFgbRows(filePath, (row) => { rows.push(row) })
  return { rows, header: res.header, badCount: res.badCount }
}

export function fgbBoundsOf(header: FgbHeaderInfo): BBox | null {
  return header.bounds ? [...header.bounds] as BBox : null
}
