/**
 * SQL Console 客户端纯工具函数（不依赖 DOM / CodeMirror，可在 node 单测直接验证）。
 * Pure SQL Console client helpers (DOM/CodeMirror-free, directly unit-testable in Node).
 */
import type { Feature, FeatureCollection, Geometry } from 'geojson'
import type { ColumnMeta, StudioJsonValue, StudioQueryColumn } from './types.js'

const NUMERIC_TYPE_RE = /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|FLOAT|DOUBLE|REAL|DECIMAL|NUMERIC)/i
const GEOMETRY_NAME_RE = /^(geom|geometry|the_geom|geojson|shape|wkb_geometry)$/i
const LON_NAME_RE = /^(lon|lng|long|longitude|x|经度)$/i
const LAT_NAME_RE = /^(lat|latitude|y|纬度)$/i

export function isNumericSqlType(type: string): boolean {
  return NUMERIC_TYPE_RE.test((type ?? '').trim())
}

export function isGeometrySqlType(type: string): boolean {
  return /^GEOMETRY/i.test((type ?? '').trim())
}

export function columnIsNumeric(col: Pick<StudioQueryColumn, 'type' | 'isNumeric'>): boolean {
  return col.isNumeric || isNumericSqlType(col.type)
}

export function formatCell(v: StudioJsonValue | undefined): string {
  if (v === null || v === undefined) return 'NULL'
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  try {
    return JSON.stringify(v)
  } catch {
    return String(v)
  }
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0 ms'
  if (ms < 1000) return `${Math.round(ms)} ms`
  return `${(ms / 1000).toFixed(2)} s`
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0 B'
  if (n < 1024) return `${Math.round(n)} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

function toNum(v: StudioJsonValue | undefined): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  return null
}

/** 数值感知排序（null/非数值永远排在末尾；不修改入参）。 */
export function sortRows(
  rows: StudioJsonValue[][],
  colIdx: number,
  dir: 'asc' | 'desc',
  numeric: boolean,
): StudioJsonValue[][] {
  const mult = dir === 'asc' ? 1 : -1
  const indexed = rows.map((row, i) => ({ row, i }))
  indexed.sort((a, b) => {
    const va = a.row[colIdx] ?? null
    const vb = b.row[colIdx] ?? null
    const aNull = va === null || va === undefined
    const bNull = vb === null || vb === undefined
    if (aNull && bNull) return a.i - b.i
    if (aNull) return 1
    if (bNull) return -1
    if (numeric) {
      const na = toNum(va)
      const nb = toNum(vb)
      if (na !== null && nb !== null) {
        if (na !== nb) return (na - nb) * mult
        return a.i - b.i
      }
    }
    const sa = formatCell(va)
    const sb = formatCell(vb)
    const c = sa.localeCompare(sb, undefined, { numeric: true, sensitivity: 'base' })
    if (c !== 0) return c * mult
    return a.i - b.i
  })
  return indexed.map((x) => x.row)
}

/** 前端过滤：任意列文本包含关键字（忽略大小写；空关键字返回原数组）。 */
export function filterRows(rows: StudioJsonValue[][], query: string): StudioJsonValue[][] {
  const q = query.trim().toLowerCase()
  if (!q) return rows
  return rows.filter((row) => row.some((cell) => formatCell(cell).toLowerCase().includes(q)))
}

export function filterRowIndices(rows: StudioJsonValue[][], query: string): number[] {
  const q = query.trim().toLowerCase()
  if (!q) return rows.map((_, i) => i)
  const out: number[] = []
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    if (row.some((cell) => formatCell(cell).toLowerCase().includes(q))) out.push(i)
  }
  return out
}

function csvEscape(v: StudioJsonValue | undefined): string {
  if (v === null || v === undefined) return ''
  const s = typeof v === 'string' ? v : formatCell(v)
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`
  return s
}

export function buildCsv(columns: Array<{ name: string }>, rows: StudioJsonValue[][]): string {
  const lines: string[] = [columns.map((c) => csvEscape(c.name)).join(',')]
  for (const row of rows) {
    lines.push(columns.map((_, i) => csvEscape(row[i])).join(','))
  }
  return `${lines.join('\r\n')}\r\n`
}

function parseGeom(v: StudioJsonValue | undefined): Geometry | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'object' && !Array.isArray(v) && typeof (v as { type?: unknown }).type === 'string') {
    return v as unknown as Geometry
  }
  if (typeof v === 'string') {
    const s = v.trim()
    if (!s.startsWith('{')) return null
    try {
      const parsed = JSON.parse(s) as unknown
      if (parsed && typeof parsed === 'object' && typeof (parsed as { type?: unknown }).type === 'string') {
        return parsed as Geometry
      }
    } catch {
      return null
    }
  }
  return null
}

export interface SpatialColumns {
  geometryIdx: number
  lonIdx: number
  latIdx: number
}

export function detectSpatialColumns(columns: Array<Pick<StudioQueryColumn, 'name' | 'type' | 'isGeometry'>>): SpatialColumns {
  let geometryIdx = columns.findIndex((c) => c.isGeometry || isGeometrySqlType(c.type))
  if (geometryIdx < 0) geometryIdx = columns.findIndex((c) => GEOMETRY_NAME_RE.test(c.name.trim()))
  let lonIdx = -1
  let latIdx = -1
  for (let i = 0; i < columns.length; i++) {
    const n = columns[i]!.name.trim()
    if (lonIdx < 0 && LON_NAME_RE.test(n)) lonIdx = i
    if (latIdx < 0 && LAT_NAME_RE.test(n)) latIdx = i
  }
  return { geometryIdx, lonIdx, latIdx }
}

/** 查询结果 → GeoJSON FeatureCollection（几何列优先，其次经/纬度列）；无空间列返回 null。 */
export function resultToGeoJson(
  columns: Array<Pick<StudioQueryColumn, 'name' | 'type' | 'isGeometry'>>,
  rows: StudioJsonValue[][],
): FeatureCollection | null {
  const sp = detectSpatialColumns(columns)
  const useGeom = sp.geometryIdx >= 0
  const useLonLat = !useGeom && sp.lonIdx >= 0 && sp.latIdx >= 0
  if (!useGeom && !useLonLat) return null
  const features: Feature[] = []
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]!
    const properties: Record<string, unknown> = {}
    for (let c = 0; c < columns.length; c++) {
      if (useGeom && c === sp.geometryIdx) continue
      properties[columns[c]!.name] = row[c] ?? null
    }
    let geometry: Geometry | null
    if (useGeom) {
      geometry = parseGeom(row[sp.geometryIdx])
    } else {
      const lon = toNum(row[sp.lonIdx])
      const lat = toNum(row[sp.latIdx])
      geometry = lon !== null && lat !== null && lon >= -180 && lon <= 180 && lat >= -90 && lat <= 90
        ? { type: 'Point', coordinates: [lon, lat] }
        : null
    }
    if (!geometry) continue
    features.push({ type: 'Feature', id: r + 1, properties, geometry })
  }
  return { type: 'FeatureCollection', features }
}

export function featureToCollection(feature: Feature | null | undefined): FeatureCollection {
  if (!feature || !feature.geometry) return { type: 'FeatureCollection', features: [] }
  return { type: 'FeatureCollection', features: [feature] }
}

/** 计算要素集合 bbox（[w,s,e,n]；空返回 null）。 */
export function collectionBbox(fc: FeatureCollection | null | undefined): [number, number, number, number] | null {
  if (!fc) return null
  let out: [number, number, number, number] | null = null
  const visitPos = (pos: unknown): void => {
    if (!Array.isArray(pos) || pos.length < 2) return
    const x = Number(pos[0])
    const y = Number(pos[1])
    if (!Number.isFinite(x) || !Number.isFinite(y)) return
    if (!out) out = [x, y, x, y]
    else {
      if (x < out[0]) out[0] = x
      if (y < out[1]) out[1] = y
      if (x > out[2]) out[2] = x
      if (y > out[3]) out[3] = y
    }
  }
  const visitCoords = (coords: unknown, depth: number): void => {
    if (depth > 8 || !Array.isArray(coords)) return
    if (coords.length >= 2 && typeof coords[0] === 'number') {
      visitPos(coords)
      return
    }
    for (const c of coords) visitCoords(c, depth + 1)
  }
  const visitGeom = (g: Geometry | null | undefined): void => {
    if (!g) return
    if (g.type === 'GeometryCollection') {
      for (const child of g.geometries ?? []) visitGeom(child)
      return
    }
    visitCoords((g as { coordinates?: unknown }).coordinates, 0)
  }
  for (const f of fc.features ?? []) visitGeom(f.geometry)
  return out
}

export interface VirtualWindow {
  start: number
  end: number
  offsetTop: number
  totalHeight: number
}

/** 固定行高虚拟滚动窗口计算（返回可见区间含 overscan）。 */
export function computeVirtualWindow(opts: {
  scrollTop: number
  viewportHeight: number
  rowHeight: number
  totalRows: number
  overscan?: number
}): VirtualWindow {
  const rowHeight = Math.max(1, opts.rowHeight)
  const totalRows = Math.max(0, Math.floor(opts.totalRows))
  const overscan = Math.max(0, Math.floor(opts.overscan ?? 8))
  const totalHeight = totalRows * rowHeight
  if (totalRows === 0) return { start: 0, end: 0, offsetTop: 0, totalHeight: 0 }
  const scrollTop = Math.max(0, Math.min(opts.scrollTop, Math.max(0, totalHeight - 1)))
  const viewportHeight = Math.max(rowHeight, opts.viewportHeight)
  const first = Math.floor(scrollTop / rowHeight)
  const visible = Math.ceil(viewportHeight / rowHeight) + 1
  const start = Math.max(0, first - overscan)
  const end = Math.min(totalRows, first + visible + overscan)
  return { start, end, offsetTop: start * rowHeight, totalHeight }
}

export interface ChartDatum {
  label: string
  value: number
  x?: number
}

/** 柱状/折线/饼图数据：按 x 文本分组求 y 数值之和（保持出现顺序，限制前 limit 组）。 */
export function buildCategorySeries(
  rows: StudioJsonValue[][],
  xIdx: number,
  yIdx: number,
  limit = 40,
): ChartDatum[] {
  const map = new Map<string, number>()
  for (const row of rows) {
    const label = xIdx >= 0 ? formatCell(row[xIdx]) : ''
    const y = toNum(row[yIdx])
    if (y === null) continue
    map.set(label, (map.get(label) ?? 0) + y)
    if (map.size > limit * 2) break
  }
  return [...map.entries()].slice(0, limit).map(([label, value]) => ({ label, value }))
}

/** 散点图数据：每行 (x, y) 数值对（最多 limit 点）。 */
export function buildScatterSeries(
  rows: StudioJsonValue[][],
  xIdx: number,
  yIdx: number,
  limit = 500,
): ChartDatum[] {
  const out: ChartDatum[] = []
  for (const row of rows) {
    const x = toNum(row[xIdx])
    const y = toNum(row[yIdx])
    if (x === null || y === null) continue
    out.push({ label: `${x}`, value: y, x })
    if (out.length >= limit) break
  }
  return out
}

/** 饼图数据：按类别聚合正值（最多 limit 片，剩余并入「其他」）。 */
export function buildPieSeries(rows: StudioJsonValue[][], labelIdx: number, valueIdx: number, limit = 10): ChartDatum[] {
  const map = new Map<string, number>()
  for (const row of rows) {
    const label = formatCell(row[labelIdx])
    const v = toNum(row[valueIdx])
    if (v === null || v <= 0) continue
    map.set(label, (map.get(label) ?? 0) + v)
  }
  const sorted = [...map.entries()].sort((a, b) => b[1] - a[1])
  if (sorted.length <= limit) return sorted.map(([label, value]) => ({ label, value }))
  const head = sorted.slice(0, limit - 1).map(([label, value]) => ({ label, value }))
  const rest = sorted.slice(limit - 1).reduce((s, [, v]) => s + v, 0)
  head.push({ label: '其他', value: rest })
  return head
}

/** 生成「漂亮」的坐标轴刻度（返回 [min, max, step]）。 */
export function niceAxis(min: number, max: number, targetTicks = 5): { min: number; max: number; step: number } {
  let lo = Number.isFinite(min) ? min : 0
  let hi = Number.isFinite(max) ? max : 1
  if (lo === hi) {
    if (lo === 0) {
      hi = 1
    } else {
      const pad = Math.abs(lo) * 0.1
      lo -= pad
      hi += pad
    }
  }
  const span = hi - lo
  const rawStep = span / Math.max(1, targetTicks)
  const mag = 10 ** Math.floor(Math.log10(rawStep))
  const norm = rawStep / mag
  const step = (norm >= 7.5 ? 10 : norm >= 3.5 ? 5 : norm >= 1.5 ? 2 : 1) * mag
  const nMin = Math.floor(lo / step) * step
  const nMax = Math.ceil(hi / step) * step
  return { min: nMin, max: nMax, step }
}

export function tickValues(min: number, max: number, step: number): number[] {
  const out: number[] = []
  if (!(step > 0) || !Number.isFinite(min) || !Number.isFinite(max)) return out
  const count = Math.min(50, Math.floor((max - min) / step) + 1)
  for (let i = 0; i < count; i++) out.push(min + i * step)
  return out
}

export interface ColumnSummary {
  name: string
  type: string
  numeric: boolean
  nonNull: number
  nullCount: number
  nullPct: number
  distinct: number
  min: number | null
  max: number | null
  avg: number | null
  topValues: Array<{ value: string; count: number }>
  histogram: Array<{ from: number; to: number; count: number }>
}

/** 前端列概览兜底（SUMMARIZE 失败或仅本地结果时使用）：空值率/唯一值/最值/均值/分布桶。 */
export function summarizeRows(
  columns: Array<Pick<StudioQueryColumn, 'name' | 'type' | 'isNumeric'>>,
  rows: StudioJsonValue[][],
  buckets = 12,
): ColumnSummary[] {
  const out: ColumnSummary[] = []
  for (let c = 0; c < columns.length; c++) {
    const col = columns[c]!
    const numeric = col.isNumeric || isNumericSqlType(col.type)
    let nonNull = 0
    let nullCount = 0
    const distinct = new Set<string>()
    const counts = new Map<string, number>()
    const nums: number[] = []
    for (const row of rows) {
      const v = row[c] ?? null
      if (v === null) {
        nullCount += 1
        continue
      }
      nonNull += 1
      const s = formatCell(v)
      if (distinct.size < 5000) distinct.add(s)
      counts.set(s, (counts.get(s) ?? 0) + 1)
      if (numeric) {
        const n = toNum(v)
        if (n !== null) nums.push(n)
      }
    }
    let min: number | null = null
    let max: number | null = null
    let avg: number | null = null
    if (nums.length > 0) {
      let sum = 0
      min = nums[0]!
      max = nums[0]!
      for (const n of nums) {
        if (n < min) min = n
        if (n > max) max = n
        sum += n
      }
      avg = sum / nums.length
    }
    const topValues = [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([value, count]) => ({ value, count }))
    const histogram: Array<{ from: number; to: number; count: number }> = []
    if (numeric && nums.length > 0 && min !== null && max !== null) {
      if (max === min) {
        histogram.push({ from: min, to: max, count: nums.length })
      } else {
        const width = (max - min) / buckets
        for (let b = 0; b < buckets; b++) {
          histogram.push({ from: min + b * width, to: min + (b + 1) * width, count: 0 })
        }
        for (const n of nums) {
          const idx = Math.min(buckets - 1, Math.floor((n - min) / width))
          histogram[idx]!.count += 1
        }
      }
    }
    const total = rows.length
    out.push({
      name: col.name,
      type: col.type,
      numeric,
      nonNull,
      nullCount,
      nullPct: total > 0 ? (nullCount / total) * 100 : 0,
      distinct: distinct.size,
      min,
      max,
      avg,
      topValues,
      histogram,
    })
  }
  return out
}

export function pickDefaultChartFields(
  columns: Array<Pick<StudioQueryColumn, 'name' | 'type' | 'isNumeric'>>,
): { x: number; y: number } {
  const numericIdx: number[] = []
  for (let i = 0; i < columns.length; i++) {
    const c = columns[i]!
    if (c.isNumeric || isNumericSqlType(c.type)) numericIdx.push(i)
  }
  const y = numericIdx[0] ?? Math.max(0, columns.length - 1)
  const x = numericIdx.length > 1 ? numericIdx[1]! : (columns.findIndex((_, i) => i !== y) >= 0 ? columns.findIndex((_, i) => i !== y) : 0)
  return { x, y }
}

export function catalogColumnsToQueryColumns(cols: ColumnMeta[]): StudioQueryColumn[] {
  return cols.map((c) => ({
    name: c.name,
    type: c.type,
    isGeometry: c.role === 'geometry' || isGeometrySqlType(c.type),
    isNumeric: isNumericSqlType(c.type),
  }))
}

/** 生成候选 SELECT 语句（用于目录右键「生成 SELECT 查询」）。 */
export function buildSelectQuery(sqlName: string, limit = 100, columns?: Array<{ name: string }>): string {
  const cols = columns && columns.length > 0 ? columns.map((c) => `"${c.name.replace(/"/g, '""')}"`).join(', ') : '*'
  // 支持附加数据库的限定名（alias.table / alias.schema.table）：逐段加引号。 / Support attached-DB qualified names (alias.table / alias.schema.table): quote each part.
  const from = sqlName.includes('.')
    ? sqlName.split('.').map((part) => `"${part.replace(/"/g, '""')}"`).join('.')
    : `"${sqlName.replace(/"/g, '""')}"`
  return `SELECT ${cols}\nFROM ${from}\nLIMIT ${limit};`
}

/** 生成表信息文本（复制表信息用）。 */
export function buildTableInfoText(info: {
  sqlName: string
  kindLabel?: string
  rowCount?: number
  columns?: Array<{ name: string; type: string }>
  source?: string
}): string {
  const lines: string[] = [`名称: ${info.sqlName}`]
  if (info.kindLabel) lines.push(`类型: ${info.kindLabel}`)
  if (info.source) lines.push(`来源: ${info.source}`)
  if (info.rowCount !== undefined) lines.push(`行数: ${info.rowCount}`)
  if (info.columns && info.columns.length > 0) {
    lines.push(`列 (${info.columns.length}):`)
    for (const c of info.columns) lines.push(`  - ${c.name} ${c.type}`)
  }
  return lines.join('\n')
}

const FORMAT_KEYWORDS = new Set([
  'SELECT', 'DISTINCT', 'FROM', 'WHERE', 'GROUP BY', 'ORDER BY', 'HAVING', 'LIMIT', 'OFFSET',
  'UNION ALL', 'UNION', 'INTERSECT', 'EXCEPT', 'LEFT JOIN', 'RIGHT JOIN', 'INNER JOIN', 'FULL JOIN',
  'CROSS JOIN', 'JOIN', 'ON', 'AS', 'AND', 'OR', 'NOT', 'NULL', 'IS', 'IN', 'LIKE', 'ILIKE', 'BETWEEN',
  'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'WITH', 'RECURSIVE', 'ASC', 'DESC', 'BY', 'OVER', 'PARTITION BY',
  'EXPLAIN', 'DESCRIBE', 'SUMMARIZE', 'VALUES', 'CREATE', 'REPLACE', 'VIEW', 'TABLE', 'CAST', 'TRUE', 'FALSE',
  'EXISTS', 'ALL', 'ANY', 'USING', 'QUALIFY', 'EXCLUDE',
])

const CLAUSE_BREAK = new Set([
  'SELECT', 'FROM', 'WHERE', 'GROUP BY', 'ORDER BY', 'HAVING', 'LIMIT', 'OFFSET',
  'UNION ALL', 'UNION', 'INTERSECT', 'EXCEPT', 'LEFT JOIN', 'RIGHT JOIN', 'INNER JOIN', 'FULL JOIN',
  'CROSS JOIN', 'JOIN', 'VALUES', 'QUALIFY',
])

const PAREN_SPACE_KEYWORDS = new Set([
  'IN', 'EXISTS', 'AS', 'VALUES', 'ON', 'USING', 'AND', 'OR', 'NOT', 'WHEN', 'THEN', 'ELSE', 'SELECT',
  'WHERE', 'FROM', 'HAVING', 'BY', 'RETURNING', 'OVER',
])

/**
 * 轻量 SQL 格式化：保留字符串/引号标识符/注释原样，按主要子句换行并大写关键字。
 * Lightweight SQL formatter: preserves strings/quoted identifiers/comments, breaks lines at major clauses, uppercases keywords.
 */
export function formatSql(sql: string): string {
  const trimmed = sql.trim()
  if (!trimmed) return ''
  type Tok = { kind: 'str' | 'qid' | 'line' | 'block' | 'word' | 'punct'; text: string; upper?: string }
  const raw: Tok[] = []
  let i = 0
  while (i < trimmed.length) {
    const ch = trimmed[i]!
    const next = trimmed[i + 1]
    if (/\s/.test(ch)) {
      i += 1
      continue
    }
    if (ch === '-' && next === '-') {
      let j = i + 2
      while (j < trimmed.length && trimmed[j] !== '\n') j++
      raw.push({ kind: 'line', text: trimmed.slice(i, j) })
      i = j
      continue
    }
    if (ch === '/' && next === '*') {
      let j = i + 2
      while (j < trimmed.length && !(trimmed[j] === '*' && trimmed[j + 1] === '/')) j++
      const end = Math.min(trimmed.length, j + 2)
      raw.push({ kind: 'block', text: trimmed.slice(i, end) })
      i = end
      continue
    }
    if (ch === "'" || ch === '"') {
      let j = i + 1
      while (j < trimmed.length) {
        if (trimmed[j] === ch) {
          if (trimmed[j + 1] === ch) {
            j += 2
            continue
          }
          j += 1
          break
        }
        j += 1
      }
      const text = trimmed.slice(i, j)
      raw.push(ch === "'" ? { kind: 'str', text } : { kind: 'qid', text })
      i = j
      continue
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1
      while (j < trimmed.length && /[A-Za-z0-9_$]/.test(trimmed[j]!)) j++
      const text = trimmed.slice(i, j)
      raw.push({ kind: 'word', text, upper: text.toUpperCase() })
      i = j
      continue
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1
      while (j < trimmed.length && /[0-9.]/.test(trimmed[j]!)) j++
      raw.push({ kind: 'word', text: trimmed.slice(i, j) })
      i = j
      continue
    }
    raw.push({ kind: 'punct', text: ch })
    i += 1
  }
  // 合并多词关键字（GROUP BY / ORDER BY / UNION ALL / LEFT JOIN 等）
  const toks: Tok[] = []
  for (let t = 0; t < raw.length; t++) {
    const cur = raw[t]!
    if (cur.kind === 'word' && cur.upper) {
      const nxt = raw[t + 1]
      if (nxt && nxt.kind === 'word' && nxt.upper) {
        const pair = `${cur.upper} ${nxt.upper}`
        if (['GROUP BY', 'ORDER BY', 'PARTITION BY', 'UNION ALL', 'LEFT JOIN', 'RIGHT JOIN', 'INNER JOIN', 'FULL JOIN', 'CROSS JOIN'].includes(pair)) {
          toks.push({ kind: 'word', text: pair, upper: pair })
          t += 1
          continue
        }
      }
    }
    toks.push(cur)
  }
  let out = ''
  let depth = 0
  let prev: Tok | null = null
  for (let t = 0; t < toks.length; t++) {
    const tok = toks[t]!
    const next = toks[t + 1] ?? null
    if (tok.kind === 'punct') {
      const p = tok.text
      if (p === '(') {
        if (prev && prev.kind === 'word' && prev.upper && PAREN_SPACE_KEYWORDS.has(prev.upper)) {
          out += ' '
        } else if (prev && prev.kind === 'punct' && prev.text === ')') {
          // 子查询/表达式紧跟括号：不加空格
        }
        out += '('
        depth += 1
      } else if (p === ')') {
        out = out.replace(/\s+$/, '')
        out += ')'
        depth = Math.max(0, depth - 1)
      } else if (p === ',') {
        out = out.replace(/\s+$/, '')
        out += ', '
      } else if (p === ';') {
        out = out.replace(/\s+$/, '')
        out += ';'
      } else if (p === '.') {
        out = out.replace(/\s+$/, '')
        out += '.'
      } else {
        if (out.length > 0 && !/\s$/.test(out) && !out.endsWith('(') && !out.endsWith('.')) out += ' '
        out += p
      }
      prev = tok
      continue
    }
    if (tok.kind === 'line' || tok.kind === 'block') {
      if (out.length > 0 && !/\n$/.test(out)) out += tok.kind === 'line' ? '\n' : ' '
      out += tok.text
      if (tok.kind === 'line') out += '\n'
      prev = tok
      continue
    }
    // word / str / qid
    const isKw = tok.kind === 'word' && tok.upper !== undefined && FORMAT_KEYWORDS.has(tok.upper)
    const text = isKw ? tok.upper! : tok.text
    const isClause = isKw && CLAUSE_BREAK.has(tok.upper!) && depth === 0 && out.length > 0
    if (isClause) {
      out = out.replace(/[ \t]+$/, '')
      if (!/\n$/.test(out)) out += '\n'
      out += text
      prev = { ...tok, text }
      continue
    }
    let needSpace = false
    if (out.length > 0) {
      const endsWithOpen = out.endsWith('(') || out.endsWith('.') || out.endsWith('\n')
      const p = prev
      if (p && p.kind === 'line') needSpace = false
      else if (p && p.kind === 'word' && p.upper && PAREN_SPACE_KEYWORDS.has(p.upper)) needSpace = true
      else if (p && p.kind === 'punct' && p.text === '(') needSpace = false
      else if (p && p.kind === 'punct' && p.text === '.') needSpace = false
      else if (!endsWithOpen) needSpace = true
    }
    if (needSpace && !/\s$/.test(out)) out += ' '
    out += text
    // 关键字后若紧跟普通标识符/数值/字符串/引号标识符，则补一个空格；括号/逗号/点/右括号由 punct 分支处理
    if (isKw && next && next.kind !== 'punct') out += ' '
    prev = { ...tok, text }
  }
  return out
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .trim()
}
