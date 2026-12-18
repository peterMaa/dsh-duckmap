/**
 * GeoJSONL / GeoJSONSeq / NDJSON 流式解析器（纯 JS，不依赖 spatial）：
 * readline 逐行解析（1MB highWaterMark），跳过空行/BOM/RFC 8142 RS（\u001e）；
 * 每行支持 Feature / FeatureCollection（展开）/ 裸 Geometry / 带 geometry 字段的对象 /
 * 含 lon/lat 字段的对象（转 Point）；坏行跳过并计数（记录前 5 个行号）。
 */
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import type { Geometry } from 'geojson'
import { TileArchiveError, errMessage } from '../../tiles/errors.js'
import { MAX_LOCAL_TEXT_BYTES, MAX_VECTOR_FEATURES } from '../../upload-limits.js'
import {
  normalizeGeometry,
  normalizeProperties,
  normalizePropValue,
  summarizeGeometryTypes,
  type JsVectorRow,
} from './shared.js'

export interface GeoJsonLinesOptions {
  /** 最大要素数上限（默认 200 万；scan 时可传 Infinity）。 / Max features cap (default 2M; Infinity for scan). */
  maxFeatures?: number
  /** 跳过坏行数达到此值后中止（可选）。 / Abort after this many bad lines (optional). */
  signal?: AbortSignal
}

export interface GeoJsonLinesScan {
  featureCount: number
  badCount: number
  badLineNumbers: number[]
  fields: string[]
  geometryType: string
}

export interface GeoJsonLinesResult {
  total: number
  badCount: number
  badLineNumbers: number[]
  fields: string[]
  geometryType: string
}

const MAX_BAD_LINE_RECORDS = 5
const LON_KEYS = ['lon', 'lng', 'longitude', 'long', 'x', '经度']
const LAT_KEYS = ['lat', 'latitude', 'y', '纬度']
const GEOM_TYPE_SET = new Set(['Point', 'MultiPoint', 'LineString', 'MultiLineString', 'Polygon', 'MultiPolygon', 'GeometryCollection'])

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function toFiniteNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function detectLonLat(obj: Record<string, unknown>): [number, number] | null {
  const keys = Object.keys(obj)
  const lower = new Map<string, string>()
  for (const k of keys) lower.set(k.toLowerCase(), k)
  let lonKey: string | undefined
  let latKey: string | undefined
  for (const cand of LON_KEYS) {
    const k = lower.get(cand)
    if (k !== undefined) { lonKey = k; break }
  }
  for (const cand of LAT_KEYS) {
    const k = lower.get(cand)
    if (k !== undefined) { latKey = k; break }
  }
  if (!lonKey || !latKey) return null
  const lon = toFiniteNumber(obj[lonKey])
  const lat = toFiniteNumber(obj[latKey])
  if (lon == null || lat == null) return null
  return [lon, lat]
}

function isGeometryObject(v: unknown): boolean {
  return isObj(v) && typeof v.type === 'string' && GEOM_TYPE_SET.has(v.type)
}

interface LineRows {
  rows: JsVectorRow[]
  bad: number
}

/** 把一行解析出的 JSON 对象展开为若干要素行。 / Expand one parsed JSON record into zero or more feature rows. */
export function rowsFromGeoJsonRecord(parsed: unknown, depth = 0): LineRows {
  const out: LineRows = { rows: [], bad: 0 }
  if (depth > 2) { out.bad = 1; return out }
  if (!isObj(parsed)) { out.bad = 1; return out }
  const type = parsed.type
  if (type === 'FeatureCollection') {
    const features = parsed.features
    if (!Array.isArray(features)) { out.bad = 1; return out }
    for (const f of features) {
      const sub = rowsFromFeatureLike(f)
      out.rows.push(...sub.rows)
      out.bad += sub.bad
    }
    return out
  }
  return rowsFromFeatureLike(parsed)
}

function rowsFromFeatureLike(obj: unknown): LineRows {
  const out: LineRows = { rows: [], bad: 0 }
  if (!isObj(obj)) { out.bad = 1; return out }
  if (obj.type === 'Feature') {
    const geom = normalizeGeometry(obj.geometry)
    if (!geom) { out.bad = 1; return out }
    const props = normalizeProperties(isObj(obj.properties) ? obj.properties : null)
    out.rows.push({ geometry: geom, properties: props })
    return out
  }
  if (isGeometryObject(obj)) {
    const geom = normalizeGeometry(obj)
    if (!geom) { out.bad = 1; return out }
    out.rows.push({ geometry: geom, properties: {} })
    return out
  }
  // 对象直接带 geometry 字段（非 Feature 形态） / plain object carrying a geometry field
  if ('geometry' in obj) {
    const geom = normalizeGeometry(obj.geometry)
    if (geom) {
      const props: Record<string, unknown> = {}
      if (isObj(obj.properties)) Object.assign(props, obj.properties)
      for (const [k, v] of Object.entries(obj)) {
        if (k === 'geometry' || k === 'properties' || k === 'type') continue
        if (props[k] === undefined) props[k] = v
      }
      out.rows.push({ geometry: geom, properties: normalizeProperties(props) })
      return out
    }
  }
  const lonlat = detectLonLat(obj)
  if (lonlat) {
    out.rows.push({ geometry: { type: 'Point', coordinates: lonlat }, properties: normalizeProperties(obj) })
    return out
  }
  out.bad = 1
  return out
}

async function assertReadableFile(filePath: string): Promise<number> {
  let st: Awaited<ReturnType<typeof stat>>
  try {
    st = await stat(filePath)
  } catch (err) {
    throw new TileArchiveError('FILE_NOT_FOUND', `无法读取 GeoJSONL 文件：${errMessage(err)}`)
  }
  if (!st.isFile()) throw new TileArchiveError('FILE_NOT_FOUND', `GeoJSONL 路径不是文件：${filePath}`)
  if (st.size === 0) throw new TileArchiveError('EMPTY_FILE', 'GeoJSONL 文件为空')
  if (st.size > MAX_LOCAL_TEXT_BYTES) {
    throw new TileArchiveError('FILE_TOO_LARGE', `GeoJSONL 文件超过 ${Math.round(MAX_LOCAL_TEXT_BYTES / 1024 / 1024)}MB 上限，请拆分文件后再加载`)
  }
  return st.size
}

/**
 * 流式读取 GeoJSONL 并回调每一要素行；返回统计信息。
 * Stream GeoJSONL lines and invoke `onRow` per feature; returns summary stats.
 */
export async function streamGeoJsonLines(
  filePath: string,
  onRow: (row: JsVectorRow, index: number) => void | Promise<void>,
  opts: GeoJsonLinesOptions = {},
): Promise<GeoJsonLinesResult> {
  await assertReadableFile(filePath)
  const maxFeatures = opts.maxFeatures ?? MAX_VECTOR_FEATURES
  const fields = new Set<string>()
  const geomTypes = new Set<string>()
  const badLineNumbers: number[] = []
  let total = 0
  let badCount = 0
  let lineNo = 0
  let aborted = false
  const input = createReadStream(filePath, { encoding: 'utf8', highWaterMark: 1024 * 1024 })
  const rl = createInterface({ input, crlfDelay: Infinity })
  try {
    for await (let rawLine of rl) {
      lineNo += 1
      if (opts.signal?.aborted) { aborted = true; break }
      if (lineNo === 1) rawLine = rawLine.replace(/^﻿/, '')
      let line = rawLine
      // RFC 8142 记录分隔符（可能重复） / RFC 8142 record separator
      line = line.replace(/^\u001e+/, '')
      if (!line.trim()) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        badCount += 1
        if (badLineNumbers.length < MAX_BAD_LINE_RECORDS) badLineNumbers.push(lineNo)
        continue
      }
      const { rows, bad } = rowsFromGeoJsonRecord(parsed)
      if (rows.length === 0) {
        badCount += bad || 1
        if (badLineNumbers.length < MAX_BAD_LINE_RECORDS) badLineNumbers.push(lineNo)
        continue
      }
      if (bad > 0) {
        badCount += bad
        if (badLineNumbers.length < MAX_BAD_LINE_RECORDS) badLineNumbers.push(lineNo)
      }
      for (const row of rows) {
        if (!row.geometry) continue
        geomTypes.add(row.geometry.type)
        for (const k of Object.keys(row.properties)) {
          if (fields.size < 40) fields.add(k)
          else break
        }
        await onRow(row, total)
        total += 1
        if (total > maxFeatures) {
          throw new TileArchiveError('FILE_TOO_LARGE', `GeoJSONL 要素数超过上限 ${maxFeatures}，请拆分文件后再加载`)
        }
      }
    }
  } catch (err) {
    if (err instanceof TileArchiveError) throw err
    throw new TileArchiveError('CORRUPT_FILE', `GeoJSONL 读取失败：${errMessage(err)}`)
  } finally {
    rl.close()
    input.destroy()
    if (aborted) { /* nothing */ }
  }
  return {
    total,
    badCount,
    badLineNumbers,
    fields: [...fields],
    geometryType: summarizeGeometryTypes(geomTypes),
  }
}

/** 轻量扫描 GeoJSONL（不保留行数据），供 inspect 使用。 / Lightweight scan for inspect. */
export async function scanGeoJsonLines(filePath: string, opts: GeoJsonLinesOptions = {}): Promise<GeoJsonLinesScan> {
  const res = await streamGeoJsonLines(filePath, () => {}, {
    ...opts,
    maxFeatures: opts.maxFeatures ?? Number.POSITIVE_INFINITY,
  })
  return {
    featureCount: res.total,
    badCount: res.badCount,
    badLineNumbers: res.badLineNumbers,
    fields: res.fields,
    geometryType: res.geometryType,
  }
}

/** 一次性读取全部行（小文件/测试用）。 / Read all rows into memory (small files / tests). */
export async function readGeoJsonLines(filePath: string, opts: GeoJsonLinesOptions = {}): Promise<{ rows: JsVectorRow[]; result: GeoJsonLinesResult }> {
  const rows: JsVectorRow[] = []
  const result = await streamGeoJsonLines(filePath, (row) => { rows.push(row) }, opts)
  return { rows, result }
}

export function normalizeGeoJsonLineProp(v: unknown): string | number | boolean | null {
  return normalizePropValue(v)
}

export function isGeoJsonLinesGeometryType(type: string): boolean {
  return GEOM_TYPE_SET.has(type)
}
