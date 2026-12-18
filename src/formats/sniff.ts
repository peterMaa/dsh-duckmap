/**
 * 格式嗅探（扩展名 + magic bytes / 首行探测，KB 级预读不整文件读入）。
 * 扩展名与内容不一致时以内容为准（无扩展名/误改后缀的 SQLite/PMTiles/Parquet/FGB/ZIP/XML/JSON/文本）。
 * Format sniffing (extension + magic bytes / first lines, KB-level head read only).
 * Content wins over extension when they disagree.
 */
import { open, readdir, stat } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { TileArchiveError, errMessage } from '../tiles/errors.js'
import type { FormatId } from './types.js'

export const SNIFF_HEAD_BYTES = 64 * 1024

export type SniffMagicKind =
  | 'empty' | 'sqlite' | 'pmtiles' | 'parquet' | 'fgb' | 'zip' | 'xml' | 'json' | 'text' | 'binary'

export interface SniffResult {
  format: FormatId | 'unknown'
  /** 判定依据 / basis of the decision */
  basis: 'magic' | 'content' | 'ext' | 'directory' | 'empty' | 'unknown'
  ext: string
  magicKind: SniffMagicKind
  sqliteKind?: 'mbtiles' | 'gpkg' | 'other'
  xmlRoot?: string
  jsonKind?: 'topojson' | 'geojson' | 'geojsonl' | 'other'
  isDirectory?: boolean
  reason?: string
}

const EXT_FORMAT_MAP: Record<string, FormatId> = {
  mbtiles: 'mbtiles',
  pmtiles: 'pmtiles',
  gpkg: 'gpkg',
  parquet: 'geoparquet',
  geoparquet: 'geoparquet',
  fgb: 'fgb',
  kml: 'kml',
  kmz: 'kmz',
  gpx: 'gpx',
  topojson: 'topojson',
  geojsonl: 'geojsonl',
  geojsonseq: 'geojsonl',
  ndjson: 'geojsonl',
  jsonl: 'geojsonl',
  tab: 'tab',
  mif: 'mif',
  gdb: 'gdb',
  csv: 'csv',
  tsv: 'csv',
  xlsx: 'xlsx',
  xls: 'xlsx',
  shp: 'shp',
  dbf: 'shp',
  zip: 'zip',
  geojson: 'geojson',
  json: 'geojson',
  rgis: 'rgis',
  rgisx: 'rgis',
  rgispkg: 'rgis',
  trips: 'trips',
}

export function extOf(fileName: string): string {
  const e = extname(String(fileName ?? '')).toLowerCase()
  return e.startsWith('.') ? e.slice(1) : e
}

export function formatFromExt(ext: string): FormatId | null {
  return EXT_FORMAT_MAP[ext] ?? null
}

function ascii(bytes: Uint8Array, start: number, len: number): string {
  let s = ''
  for (let i = start; i < start + len && i < bytes.byteLength; i++) s += String.fromCharCode(bytes[i]!)
  return s
}

function isSqliteMagic(head: Uint8Array): boolean {
  if (head.byteLength < 16) return false
  return ascii(head, 0, 16) === 'SQLite format 3\u0000'
}

function isPmtilesMagic(head: Uint8Array): boolean {
  return head.byteLength >= 7 && ascii(head, 0, 7) === 'PMTiles'
}

function isParquetMagic(head: Uint8Array): boolean {
  return head.byteLength >= 4 && ascii(head, 0, 4) === 'PAR1'
}

function isFgbMagic(head: Uint8Array): boolean {
  return head.byteLength >= 8
    && head[0] === 0x66 && head[1] === 0x67 && head[2] === 0x62
    && head[4] === 0x66 && head[5] === 0x67 && head[6] === 0x62
}

function isZipMagic(head: Uint8Array): boolean {
  return head.byteLength >= 4 && head[0] === 0x50 && head[1] === 0x4b
    && (head[2] === 0x03 || head[2] === 0x05 || head[2] === 0x07)
}

function decodeHeadText(head: Uint8Array): string {
  let text = Buffer.from(head.buffer, head.byteOffset, head.byteLength).toString('utf8')
  text = text.replace(/^﻿/, '')
  return text
}

/** 从 XML 文本提取根元素 localName。 / Extract the root element local name from XML text. */
export function extractXmlRoot(text: string): string | null {
  const cleaned = text
    .replace(/^﻿/, '')
    .replace(/^\s+/, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!DOCTYPE[^>]*>/gi, '')
    .replace(/^\s+/, '')
  const m = /^<([A-Za-z_][\w:.-]*)/.exec(cleaned)
  if (!m) return null
  const name = m[1]!
  const idx = name.lastIndexOf(':')
  return (idx >= 0 ? name.slice(idx + 1) : name).toLowerCase()
}

function sniffJsonText(text: string, ext: string): { jsonKind: SniffResult['jsonKind']; format: FormatId | 'unknown' } {
  const trimmed = text.replace(/^﻿/, '').trimStart()
  // RFC 8142 记录分隔符 → GeoJSONL / RFC 8142 RS -> GeoJSONL
  if (trimmed.startsWith('\u001e')) return { jsonKind: 'geojsonl', format: 'geojsonl' }
  const looksTopology = /"type"\s*:\s*"Topology"/.test(trimmed.slice(0, 4096)) && /"objects"\s*:/.test(trimmed.slice(0, SNIFF_HEAD_BYTES))
  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0)
  // 多行 JSONL：首两行均为完整 JSON 对象 / NDJSON: first two non-empty lines are complete JSON values
  let firstParsed: unknown = null
  let firstOk = false
  if (lines.length >= 1) {
    try { firstParsed = JSON.parse(lines[0]!); firstOk = true } catch { firstOk = false }
  }
  let secondOk = false
  if (lines.length >= 2) {
    try { JSON.parse(lines[1]!); secondOk = true } catch { secondOk = false }
  }
  if (firstOk && secondOk) {
    return { jsonKind: 'geojsonl', format: 'geojsonl' }
  }
  if (looksTopology) {
    // 完整解析优先（截断的 64KB 只按特征判断） / full parse when possible
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>
      if (parsed && typeof parsed === 'object' && parsed.type === 'Topology') return { jsonKind: 'topojson', format: 'topojson' }
    } catch { /* head truncated; fall back to regex clue */ }
    return { jsonKind: 'topojson', format: 'topojson' }
  }
  if (firstOk) {
    let fcDetected = false
    try {
      const s = JSON.stringify(firstParsed)
      if (s && /"type"\s*:\s*"(FeatureCollection|Feature|Point|MultiPoint|LineString|MultiLineString|Polygon|MultiPolygon|GeometryCollection)"/.test(s)) {
        fcDetected = true
      }
    } catch { /* ignore */ }
    // 若文件本身是多行格式化 JSON 且第二行不是完整 JSON 时，属于 GeoJSON 文档 / pretty-printed JSON document
    const isJsonlExt = ext === 'geojsonl' || ext === 'geojsonseq' || ext === 'ndjson' || ext === 'jsonl'
    if (isJsonlExt) {
      return { jsonKind: 'geojsonl', format: 'geojsonl' }
    }
    if (fcDetected) return { jsonKind: 'geojson', format: 'geojson' }
  }
  const isJsonlExt = ext === 'geojsonl' || ext === 'geojsonseq' || ext === 'ndjson' || ext === 'jsonl'
  if (isJsonlExt) return { jsonKind: 'geojsonl', format: 'geojsonl' }
  // 单行但首行不完整（>64KB 的 GeoJSON）：按 ext 判断 / truncated large GeoJSON: rely on ext
  if (ext === 'geojson' || ext === 'json') return { jsonKind: 'geojson', format: 'geojson' }
  if (/^\s*\{/.test(trimmed)) {
    if (/"(type)"\s*:\s*"Feature/.test(trimmed.slice(0, 4096))) return { jsonKind: 'geojson', format: 'geojson' }
    return { jsonKind: 'other', format: 'unknown' }
  }
  return { jsonKind: 'other', format: 'unknown' }
}

function sniffTextFormat(text: string, ext: string): { format: FormatId | 'unknown'; reason?: string } {
  const firstLine = text.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? ''
  if (/^!table\b/i.test(firstLine) || /^!version\s+\d+/i.test(firstLine)) return { format: 'tab' }
  if (/^Version\s+\d+/i.test(firstLine)) return { format: 'mif' }
  if (/^!charset\b/i.test(firstLine)) return { format: 'mif' }
  return { format: 'unknown', reason: `无法识别的文本格式${firstLine ? `（首行：${firstLine.slice(0, 40)}）` : ''}` }
}

export interface ClassifyOptions {
  size?: number
  sqliteKind?: 'mbtiles' | 'gpkg' | 'other'
  isDirectory?: boolean
  dirHintGdb?: boolean
}

/**
 * 纯函数分类（不访问文件系统）：根据头部字节 + 文件名 + 可选 sqlite 探测结果判定格式。
 * Pure classification from head bytes + filename + optional sqlite probe result.
 */
export function sniffHead(head: Uint8Array, fileName: string, opts: ClassifyOptions = {}): SniffResult {
  const ext = extOf(fileName)
  const extFormat = formatFromExt(ext)
  if (opts.isDirectory) {
    if (ext === 'gdb' || opts.dirHintGdb) {
      return { format: 'gdb', basis: opts.dirHintGdb ? 'content' : 'ext', ext, magicKind: 'binary', isDirectory: true }
    }
    return { format: 'unknown', basis: 'unknown', ext, magicKind: 'binary', isDirectory: true, reason: '目录不是受支持的格式（仅 .gdb 目录可直接加载）' }
  }
  if (head.byteLength === 0 || opts.size === 0) {
    return { format: extFormat ?? 'unknown', basis: 'empty', ext, magicKind: 'empty', reason: '文件为空' }
  }
  // 1) SQLite 家族 / SQLite family
  if (isSqliteMagic(head)) {
    if (opts.sqliteKind === 'gpkg') return { format: 'gpkg', basis: 'magic', ext, magicKind: 'sqlite', sqliteKind: 'gpkg' }
    if (opts.sqliteKind === 'mbtiles') return { format: 'mbtiles', basis: 'magic', ext, magicKind: 'sqlite', sqliteKind: 'mbtiles' }
    if (opts.sqliteKind === 'other') {
      if (ext === 'gpkg') return { format: 'gpkg', basis: 'magic', ext, magicKind: 'sqlite', sqliteKind: 'other', reason: 'SQLite 文件缺少 GPKG 元数据表' }
      if (ext === 'mbtiles') return { format: 'mbtiles', basis: 'magic', ext, magicKind: 'sqlite', sqliteKind: 'other', reason: 'SQLite 文件缺少 MBTiles 瓦片表' }
      return { format: 'unknown', basis: 'magic', ext, magicKind: 'sqlite', sqliteKind: 'other', reason: 'SQLite 数据库，但不是 MBTiles 或 GPKG' }
    }
    // 纯字节判定（未提供 sqliteKind）：按扩展名提示 / bytes-only: hint by ext
    if (ext === 'gpkg') return { format: 'gpkg', basis: 'magic', ext, magicKind: 'sqlite' }
    if (ext === 'mbtiles') return { format: 'mbtiles', basis: 'magic', ext, magicKind: 'sqlite' }
    return { format: 'unknown', basis: 'magic', ext, magicKind: 'sqlite', reason: 'SQLite 数据库，需进一步检查表结构以区分 MBTiles/GPKG' }
  }
  // 2) PMTiles
  if (isPmtilesMagic(head)) {
    return { format: 'pmtiles', basis: 'magic', ext, magicKind: 'pmtiles' }
  }
  // 3) Parquet
  if (isParquetMagic(head)) {
    return { format: 'geoparquet', basis: 'magic', ext, magicKind: 'parquet' }
  }
  // 4) FlatGeobuf
  if (isFgbMagic(head)) {
    return { format: 'fgb', basis: 'magic', ext, magicKind: 'fgb' }
  }
  // 5) ZIP（KMZ / SHP zip / RGIS 等按扩展名细分；内容确认是 ZIP）/ ZIP family
  if (isZipMagic(head)) {
    if (ext === 'rgis' || ext === 'rgisx' || ext === 'rgispkg') {
      return { format: 'rgis', basis: 'magic', ext, magicKind: 'zip' }
    }
    if (ext === 'kmz') return { format: 'kmz', basis: 'magic', ext, magicKind: 'zip' }
    return { format: 'zip', basis: 'magic', ext, magicKind: 'zip' }
  }
  // 6) 文本/XML/JSON / text, XML, JSON
  const text = decodeHeadText(head)
  const firstNonWs = text.replace(/^﻿/, '').trimStart()
  if (firstNonWs.startsWith('<')) {
    const root = extractXmlRoot(text)
    if (root === 'kml') return { format: 'kml', basis: 'content', ext, magicKind: 'xml', xmlRoot: root }
    if (root === 'gpx') return { format: 'gpx', basis: 'content', ext, magicKind: 'xml', xmlRoot: root }
    return { format: 'unknown', basis: 'content', ext, magicKind: 'xml', ...(root ? { xmlRoot: root } : {}), reason: root ? `不支持的 XML 根元素 <${root}>` : '无法解析 XML 根元素' }
  }
  if (firstNonWs.startsWith('\u001e') || firstNonWs.startsWith('{') || firstNonWs.startsWith('[')) {
    if (firstNonWs.startsWith('\u001e')) {
      return { format: 'geojsonl', basis: 'content', ext, magicKind: 'json', jsonKind: 'geojsonl' }
    }
    const j = sniffJsonText(text, ext)
    if (j.format !== 'unknown') {
      return { format: j.format, basis: j.jsonKind === 'other' ? 'ext' : 'content', ext, magicKind: 'json', ...(j.jsonKind ? { jsonKind: j.jsonKind } : {}) }
    }
    if (extFormat) return { format: extFormat, basis: 'ext', ext, magicKind: 'json', ...(j.jsonKind ? { jsonKind: j.jsonKind } : {}) }
    return { format: 'unknown', basis: 'content', ext, magicKind: 'json', jsonKind: j.jsonKind, reason: '无法识别的 JSON 内容' }
  }
  // TAB/MIF 文本头嗅探 / TAB/MIF text header sniff
  const t = sniffTextFormat(text, ext)
  if (t.format !== 'unknown') return { format: t.format, basis: 'content', ext, magicKind: 'text' }
  if (ext === 'tab' || ext === 'mif') {
    return { format: ext, basis: 'ext', ext, magicKind: 'text' }
  }
  // 7) 扩展名兜底（CSV/GeoJSON 等既有文本格式）/ extension fallback for legacy/plain formats
  if (ext === 'csv' || ext === 'tsv') return { format: 'csv', basis: 'ext', ext, magicKind: 'text' }
  if (ext === 'geojson' || ext === 'json') return { format: 'geojson', basis: 'ext', ext, magicKind: 'text' }
  if (extFormat) {
    // 有扩展名但内容不是对应 magic：如 .mbtiles 非 SQLite / .pmtiles 无 PMTiles magic → 内容为准判定为未知/损坏
    // Known ext but mismatched magic: report ext format only when it is a text-ish/legacy format; otherwise unknown
    if (ext === 'geojsonl' || ext === 'geojsonseq' || ext === 'ndjson' || ext === 'jsonl') {
      return { format: 'geojsonl', basis: 'ext', ext, magicKind: 'text' }
    }
    if (ext === 'topojson') return { format: 'topojson', basis: 'ext', ext, magicKind: 'text' }
    return { format: 'unknown', basis: 'unknown', ext, magicKind: 'binary', reason: `文件内容与扩展名 .${ext} 不符（${extFormat} 需要对应格式的文件头）` }
  }
  return { format: 'unknown', basis: 'unknown', ext, magicKind: 'binary', reason: '无法识别的文件格式' }
}

/** 检查文件名是否为 .gdb 目录形态（含 .gdbtable / gdb / timestamps 等）。 / Check whether a directory looks like a FileGDB. */
export async function looksLikeGdbDir(dirPath: string): Promise<boolean> {
  try {
    const entries = await readdir(dirPath)
    if (entries.length === 0) return false
    return entries.some((e) => {
      const lower = e.toLowerCase()
      return lower.endsWith('.gdbtable') || lower === 'gdb' || lower === 'timestamps' || lower.endsWith('.gdbtablx')
    })
  } catch {
    return false
  }
}

/** 读取文件头部并做完整嗅探（SQLite 进一步查表区分 MBTiles/GPKG；目录识别 .gdb）。 / Sniff a file path (probes SQLite tables to distinguish MBTiles/GPKG; recognizes .gdb directories). */
export async function sniffFile(filePath: string, fileName?: string): Promise<SniffResult> {
  const displayName = fileName ?? basename(filePath)
  let st: Awaited<ReturnType<typeof stat>>
  try {
    st = await stat(filePath)
  } catch (err) {
    throw new TileArchiveError('FILE_NOT_FOUND', `文件不存在或无法访问：${filePath}（${errMessage(err)}）`)
  }
  const ext = extOf(displayName || filePath)
  if (st.isDirectory()) {
    const dirHintGdb = ext === 'gdb' ? true : await looksLikeGdbDir(filePath)
    return sniffHead(new Uint8Array(0), displayName || filePath, { isDirectory: true, dirHintGdb, size: st.size })
  }
  if (st.size === 0) {
    return sniffHead(new Uint8Array(0), displayName || filePath, { size: 0 })
  }
  let head: Buffer
  try {
    const handle = await open(filePath, 'r')
    try {
      const len = Math.min(SNIFF_HEAD_BYTES, st.size)
      head = Buffer.allocUnsafe(len)
      const { bytesRead } = await handle.read(head, 0, len, 0)
      head = head.subarray(0, bytesRead)
    } finally {
      await handle.close().catch(() => {})
    }
  } catch (err) {
    throw new TileArchiveError('FILE_NOT_FOUND', `无法读取文件：${filePath}（${errMessage(err)}）`)
  }
  let sqliteKind: 'mbtiles' | 'gpkg' | 'other' | undefined
  if (isSqliteMagic(head)) {
    sqliteKind = probeSqliteKind(filePath)
  }
  return sniffHead(head, displayName || filePath, { size: st.size, sqliteKind })
}

/** 只读打开 SQLite 查 sqlite_master 区分 MBTiles / GPKG。 / Probe SQLite master tables read-only to distinguish MBTiles vs GPKG. */
export function probeSqliteKind(filePath: string): 'mbtiles' | 'gpkg' | 'other' {
  try {
    const db = new DatabaseSync(filePath, { readOnly: true })
    try {
      db.exec('PRAGMA query_only = ON')
      const rows = db.prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table','view')").all() as Array<Record<string, unknown>>
      const names = new Set(rows.map((r) => String(r.name ?? '').toLowerCase()))
      if (names.has('gpkg_contents')) return 'gpkg'
      if (names.has('tiles')) return 'mbtiles'
      if (rows.some((r) => String(r.sql ?? '').toLowerCase().includes('tiles'))) return 'mbtiles'
      return 'other'
    } finally {
      try { db.close() } catch { /* ignore */ }
    }
  } catch {
    return 'other'
  }
}

/** 根据扩展名 + 嗅探推测该扩展名是否属于本期支持的新格式。 / Whether the extension belongs to the newly supported spatial formats. */
export const NEW_SPATIAL_EXTS = [
  'mbtiles', 'pmtiles', 'gpkg', 'parquet', 'geoparquet', 'fgb', 'kml', 'kmz', 'gpx',
  'topojson', 'geojsonl', 'geojsonseq', 'ndjson', 'tab', 'mif', 'gdb',
]

export const ALL_GIS_EXTS = [
  ...NEW_SPATIAL_EXTS,
  'shp', 'zip', 'csv', 'tsv', 'xlsx', 'xls', 'geojson', 'json', 'rgis', 'rgisx', 'rgispkg',
]
