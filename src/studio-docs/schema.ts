/**
 * SQL Console 工作文件 Schema（`.nb` 笔记本 / `.dash` 看板 / `.sql` 文本）：纯 TypeScript，无 Node/DOM/React 依赖。
 * 服务端写校验与客户端读写共享同一份实现，避免两处漂移。
 *
 * SQL Console work-file schema (`.nb` notebook / `.dash` dashboard / `.sql` text): pure TypeScript with no
 * Node/DOM/React dependencies, shared between server write validation and client read/write.
 */

export const NB_FORMAT = 'duckmap-notebook' as const
export const DASH_FORMAT = 'duckmap-dashboard' as const
export const DOC_SCHEMA_VERSION = 1 as const

export type WorkspaceDocKind = 'sql' | 'nb' | 'dash'

export type DocJsonValue = string | number | boolean | null

export const DOC_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
export const DOC_FILE_EXT_RE = /\.(sql|nb|dash)$/i
export const MAX_SQL_FILE_BYTES = 512 * 1024
export const MAX_NB_FILE_BYTES = 4 * 1024 * 1024
export const MAX_DASH_FILE_BYTES = 1024 * 1024
export const MAX_DOC_META_TITLE_CHARS = 200
export const MAX_DOC_META_DESC_CHARS = 4000
export const MAX_DOC_EXTENSIONS_BYTES = 4096
export const MAX_DOC_EXTENSIONS_KEYS = 32
export const MAX_DOC_FILE_NAME_CHARS = 120

export const MAX_NB_CELLS = 200
export const MAX_CELL_SOURCE_BYTES = 200_000
export const MAX_NB_SNAPSHOT_BYTES = 512_000
export const MAX_NB_SNAPSHOT_ROWS_PER_CELL = 500
export const MAX_NB_SNAPSHOT_COLS_PER_CELL = 80

export const MAX_DASH_CARDS = 24
export const MAX_DASH_CARD_SQL_BYTES = 100_000
export const MAX_DASH_MARKDOWN_BYTES = 100_000
export const MAX_DASH_SNAPSHOT_BYTES = 512_000

export const DOC_KIND_LIMITS: Record<WorkspaceDocKind, number> = {
  sql: MAX_SQL_FILE_BYTES,
  nb: MAX_NB_FILE_BYTES,
  dash: MAX_DASH_FILE_BYTES,
}

export interface DocResultColumn {
  name: string
  type: string
  isGeometry?: boolean
  isNumeric?: boolean
}

export interface DocCachedResult {
  columns: DocResultColumn[]
  rows: DocJsonValue[][]
  rowCount: number
  truncated?: boolean
  truncatedReason?: 'maxRows' | 'byteLimit'
  elapsedMs: number
  ranAt: string
  error?: string
}

export interface DocChartSpec {
  kind: 'bar' | 'line' | 'scatter' | 'pie'
  xField?: string
  yField?: string
}

export interface NotebookMarkdownCell {
  id: string
  type: 'markdown'
  source: string
  collapsed?: boolean
}

export interface NotebookSqlCell {
  id: string
  type: 'sql'
  source: string
  /** 可选小标题；不填则显示「SQL 1」序号 */
  title?: string
  /** 覆盖默认行数上限（1..50000） */
  maxRows?: number
  /** 是否把最近一次结果写入 snapshot（默认 false） */
  cacheResult?: boolean
  chart?: DocChartSpec | null
}

export type NotebookCell = NotebookMarkdownCell | NotebookSqlCell

export interface NotebookMeta {
  title: string
  description?: string
  createdAt: string
  updatedAt: string
  /** 可选弱关联的 .rgis 工作区相对路径 */
  linkedProject?: string
  defaultMaxRows?: number
  extensions?: Record<string, DocJsonValue>
}

export interface NotebookSnapshot {
  capturedAt: string
  /** key = cell.id；仅包含 cacheResult=true 的 SQL 单元格 */
  cells: Record<string, DocCachedResult>
}

export interface NotebookFile {
  format: typeof NB_FORMAT
  schemaVersion: typeof DOC_SCHEMA_VERSION
  meta: NotebookMeta
  cells: NotebookCell[]
  snapshot?: NotebookSnapshot
}

export interface DashboardCardBase {
  id: string
  /** 可选覆盖卡片标题；缺省用字段/类型默认标题 */
  title?: string
  /** 12 栏响应式栅格：w 为 1..12；h 为可选最小高度档位 1..4 */
  layout: { w: number; h?: number }
}

export interface DashboardKpiCard extends DashboardCardBase {
  type: 'kpi'
  sql: string
  valueField?: string
  subtitleField?: string
  format?: {
    decimals?: number
    prefix?: string
    suffix?: string
    compact?: boolean
  }
  maxRows?: number
}

export interface DashboardChartCard extends DashboardCardBase {
  type: 'chart'
  sql: string
  chart: {
    kind: 'bar' | 'line' | 'scatter' | 'pie'
    xField: string
    yField: string
  }
  maxRows?: number
}

export interface DashboardTableCard extends DashboardCardBase {
  type: 'table'
  sql: string
  columns?: string[]
  pageSize?: number
  maxRows?: number
  geometry?: { highlight?: boolean; fit?: boolean }
}

export interface DashboardMarkdownCard extends DashboardCardBase {
  type: 'markdown'
  markdown: string
  variant?: 'note' | 'callout' | 'heading'
}

export type DashboardCard =
  | DashboardKpiCard
  | DashboardChartCard
  | DashboardTableCard
  | DashboardMarkdownCard

export interface DashboardMeta {
  title: string
  description?: string
  createdAt: string
  updatedAt: string
  linkedProject?: string
  refreshOnOpen?: boolean
  extensions?: Record<string, DocJsonValue>
}

export interface DashboardFile {
  format: typeof DASH_FORMAT
  schemaVersion: typeof DOC_SCHEMA_VERSION
  meta: DashboardMeta
  cards: DashboardCard[]
  snapshot?: { capturedAt: string; cards: Record<string, DocCachedResult> }
}

export interface DocValidationError {
  path: string
  code: string
  message: string
}

export type DocValidationResult<T> =
  | { ok: true; doc: T }
  | { ok: false; errors: DocValidationError[] }

const PIE_OTHER = '其他'

/* ------------------------------------------------------------------ */
/* 基础工具 / Basic helpers                                            */
/* ------------------------------------------------------------------ */

/** UTF-8 字节长度（不依赖 TextEncoder，服务端/浏览器均可）。 */
export function utf8ByteLength(s: string): number {
  let bytes = 0
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i += 1
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

export function hasLoneSurrogate(s: string): boolean {
  return LONE_SURROGATE_RE.test(s)
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function isIsoTime(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 64 && !Number.isNaN(Date.parse(v))
}

function isInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v)
}

class ErrorCollector {
  readonly errors: DocValidationError[] = []
  add(path: string, code: string, message: string): void {
    if (this.errors.length >= 100) return
    this.errors.push({ path, code, message })
  }
  get ok(): boolean {
    return this.errors.length === 0
  }
}

function checkString(
  c: ErrorCollector,
  value: unknown,
  path: string,
  opts: { required?: boolean; nonEmpty?: boolean; maxChars?: number; maxBytes?: number; minChars?: number } = {},
): string | undefined {
  if (value === undefined || value === null) {
    if (opts.required) {
      c.add(path, 'FIELD_REQUIRED', `缺少必填字段 ${path}`)
      return undefined
    }
    return undefined
  }
  if (typeof value !== 'string') {
    c.add(path, 'FIELD_TYPE', `${path} 必须是字符串`)
    return undefined
  }
  if (hasLoneSurrogate(value)) {
    c.add(path, 'STRING_INVALID', `${path} 包含非法 Unicode 孤立代理项`)
    return undefined
  }
  const len = value.length
  if (opts.minChars !== undefined && len < opts.minChars) {
    c.add(path, 'FIELD_TOO_SHORT', `${path} 至少 ${opts.minChars} 个字符`)
    return undefined
  }
  if (opts.nonEmpty && len === 0) {
    c.add(path, 'FIELD_EMPTY', `${path} 不能为空`)
    return undefined
  }
  if (opts.maxChars !== undefined && len > opts.maxChars) {
    c.add(path, 'FIELD_TOO_LONG', `${path} 超过 ${opts.maxChars} 字符上限`)
    return undefined
  }
  if (opts.maxBytes !== undefined && utf8ByteLength(value) > opts.maxBytes) {
    c.add(path, 'FIELD_TOO_LARGE', `${path} 超过 ${opts.maxBytes} 字节上限`)
    return undefined
  }
  return value
}

function checkBool(c: ErrorCollector, value: unknown, path: string): boolean | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') {
    c.add(path, 'FIELD_TYPE', `${path} 必须是布尔值`)
    return undefined
  }
  return value
}

function checkIntRange(
  c: ErrorCollector,
  value: unknown,
  path: string,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined || value === null) return undefined
  if (!isInt(value)) {
    c.add(path, 'FIELD_TYPE', `${path} 必须是整数`)
    return undefined
  }
  if (value < min || value > max) {
    c.add(path, 'FIELD_RANGE', `${path} 必须在 ${min}..${max} 之间`)
    return undefined
  }
  return value
}

/** 校验可选弱关联项目路径（工作区相对路径，以 .rgis/.rgisx 结尾）。 */
function checkLinkedProject(c: ErrorCollector, value: unknown, path: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') {
    c.add(path, 'FIELD_TYPE', `${path} 必须是字符串`)
    return undefined
  }
  const s = value.trim()
  if (!s || s.length > 512 || /[\x00-\x1f\x7f]/.test(s)) {
    c.add(path, 'FIELD_INVALID', `${path} 不是合法的相对路径`)
    return undefined
  }
  if (s.startsWith('/') || s.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(s)) {
    c.add(path, 'FIELD_INVALID', `${path} 必须是工作区相对路径`)
    return undefined
  }
  const segs = s.replace(/\\/g, '/').split('/')
  if (segs.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    c.add(path, 'FIELD_INVALID', `${path} 包含非法路径段`)
    return undefined
  }
  if (!/\.(rgis|rgisx)$/i.test(s)) {
    c.add(path, 'FIELD_INVALID', `${path} 必须以 .rgis 或 .rgisx 结尾`)
    return undefined
  }
  return s
}

function checkExtensions(
  c: ErrorCollector,
  value: unknown,
  path: string,
): Record<string, DocJsonValue> | undefined {
  if (value === undefined || value === null) return undefined
  if (!isPlainObject(value)) {
    c.add(path, 'FIELD_TYPE', `${path} 必须是对象`)
    return undefined
  }
  const keys = Object.keys(value)
  if (keys.length > MAX_DOC_EXTENSIONS_KEYS) {
    c.add(path, 'FIELD_TOO_LARGE', `${path} 键数量超过 ${MAX_DOC_EXTENSIONS_KEYS} 上限`)
    return undefined
  }
  const out: Record<string, DocJsonValue> = {}
  for (const k of keys) {
    if (k.length === 0 || k.length > 64 || hasLoneSurrogate(k)) {
      c.add(`${path}.${k}`, 'FIELD_INVALID', 'extensions 键名不合法')
      continue
    }
    const v = value[k]
    if (v === null || typeof v === 'string' || typeof v === 'boolean') {
      if (typeof v === 'string' && (hasLoneSurrogate(v) || v.length > 1024)) {
        c.add(`${path}.${k}`, 'FIELD_INVALID', 'extensions 字符串值不合法或过长')
        continue
      }
      out[k] = v
    } else if (typeof v === 'number') {
      if (!Number.isFinite(v)) {
        c.add(`${path}.${k}`, 'FIELD_INVALID', 'extensions 数值必须有限')
        continue
      }
      out[k] = v
    } else {
      c.add(`${path}.${k}`, 'FIELD_TYPE', 'extensions 仅允许 string/number/boolean/null')
    }
  }
  if (utf8ByteLength(JSON.stringify(out)) > MAX_DOC_EXTENSIONS_BYTES) {
    c.add(path, 'FIELD_TOO_LARGE', `extensions 序列化超过 ${MAX_DOC_EXTENSIONS_BYTES} 字节上限`)
    return undefined
  }
  return out
}

function checkMetaBase(
  c: ErrorCollector,
  raw: unknown,
  path: string,
): { title: string; description?: string; createdAt: string; updatedAt: string; linkedProject?: string; extensions?: Record<string, DocJsonValue> } | null {
  if (!isPlainObject(raw)) {
    c.add(path, 'FIELD_TYPE', `${path} 必须是对象`)
    return null
  }
  const title = checkString(c, raw.title, `${path}.title`, {
    required: true,
    nonEmpty: true,
    maxChars: MAX_DOC_META_TITLE_CHARS,
  })
  if (title !== undefined && !title.trim()) {
    c.add(`${path}.title`, 'FIELD_EMPTY', '标题不能全为空白')
  }
  const description = checkString(c, raw.description, `${path}.description`, {
    maxChars: MAX_DOC_META_DESC_CHARS,
    maxBytes: MAX_DOC_META_DESC_CHARS * 4,
  })
  let createdAt: string | undefined
  let updatedAt: string | undefined
  if (!isIsoTime(raw.createdAt)) c.add(`${path}.createdAt`, 'FIELD_INVALID', 'createdAt 必须是可解析的 ISO 时间')
  else createdAt = raw.createdAt
  if (!isIsoTime(raw.updatedAt)) c.add(`${path}.updatedAt`, 'FIELD_INVALID', 'updatedAt 必须是可解析的 ISO 时间')
  else updatedAt = raw.updatedAt
  const linkedProject = checkLinkedProject(c, raw.linkedProject, `${path}.linkedProject`)
  const extensions = checkExtensions(c, raw.extensions, `${path}.extensions`)
  return {
    title: title ?? '',
    ...(description !== undefined ? { description } : {}),
    createdAt: createdAt ?? '',
    updatedAt: updatedAt ?? '',
    ...(linkedProject !== undefined ? { linkedProject } : {}),
    ...(extensions !== undefined ? { extensions } : {}),
  }
}

/* ------------------------------------------------------------------ */
/* 快照校验 / Snapshot validation                                      */
/* ------------------------------------------------------------------ */

function checkCachedResult(
  c: ErrorCollector,
  raw: unknown,
  path: string,
  bytesBudget: number,
): { result: DocCachedResult | null; bytes: number } {
  if (!isPlainObject(raw)) {
    c.add(path, 'FIELD_TYPE', `${path} 必须是对象`)
    return { result: null, bytes: 0 }
  }
  const colsRaw = raw.columns
  const columns: DocResultColumn[] = []
  if (!Array.isArray(colsRaw)) {
    c.add(`${path}.columns`, 'FIELD_TYPE', 'columns 必须是数组')
  } else if (colsRaw.length > MAX_NB_SNAPSHOT_COLS_PER_CELL) {
    c.add(`${path}.columns`, 'SNAPSHOT_TOO_LARGE', `列数超过 ${MAX_NB_SNAPSHOT_COLS_PER_CELL} 上限`)
  } else {
    for (let i = 0; i < colsRaw.length; i++) {
      const col = colsRaw[i]
      const cp = `${path}.columns[${i}]`
      if (!isPlainObject(col)) {
        c.add(cp, 'FIELD_TYPE', '列定义必须是对象')
        continue
      }
      const name = checkString(c, col.name, `${cp}.name`, { required: true, maxChars: 256 })
      const type = checkString(c, col.type, `${cp}.type`, { required: true, maxChars: 256 })
      const isGeometry = checkBool(c, col.isGeometry, `${cp}.isGeometry`)
      const isNumeric = checkBool(c, col.isNumeric, `${cp}.isNumeric`)
      if (name !== undefined && type !== undefined) {
        columns.push({
          name,
          type,
          ...(isGeometry !== undefined ? { isGeometry } : {}),
          ...(isNumeric !== undefined ? { isNumeric } : {}),
        })
      }
    }
  }
  const rows: DocJsonValue[][] = []
  const rowsRaw = raw.rows
  if (!Array.isArray(rowsRaw)) {
    c.add(`${path}.rows`, 'FIELD_TYPE', 'rows 必须是数组')
  } else if (rowsRaw.length > MAX_NB_SNAPSHOT_ROWS_PER_CELL) {
    c.add(`${path}.rows`, 'SNAPSHOT_TOO_LARGE', `行数超过 ${MAX_NB_SNAPSHOT_ROWS_PER_CELL} 上限`)
  } else {
    for (let r = 0; r < rowsRaw.length; r++) {
      const row = rowsRaw[r]
      const rp = `${path}.rows[${r}]`
      if (!Array.isArray(row)) {
        c.add(rp, 'FIELD_TYPE', '快照行必须是数组')
        continue
      }
      if (columns.length > 0 && row.length !== columns.length) {
        c.add(rp, 'ROW_WIDTH_MISMATCH', `快照行列数应与 columns 一致（${columns.length}）`)
        continue
      }
      const out: DocJsonValue[] = []
      let rowOk = true
      for (let j = 0; j < row.length; j++) {
        const cell = row[j] as unknown
        if (cell === null || typeof cell === 'string' || typeof cell === 'boolean') {
          if (typeof cell === 'string' && (hasLoneSurrogate(cell) || cell.length > 100_000)) {
            c.add(`${rp}[${j}]`, 'STRING_INVALID', '快照单元格字符串不合法或过长')
            rowOk = false
            break
          }
          out.push(cell as DocJsonValue)
        } else if (typeof cell === 'number') {
          if (!Number.isFinite(cell)) {
            c.add(`${rp}[${j}]`, 'FIELD_INVALID', '快照数值必须有限')
            rowOk = false
            break
          }
          out.push(cell)
        } else {
          c.add(`${rp}[${j}]`, 'FIELD_TYPE', '快照单元格仅允许 string/number/boolean/null')
          rowOk = false
          break
        }
      }
      if (rowOk) rows.push(out)
    }
  }
  const rowCount = checkIntRange(c, raw.rowCount, `${path}.rowCount`, 0, 10_000_000)
  const elapsedMs = typeof raw.elapsedMs === 'number' && Number.isFinite(raw.elapsedMs) && raw.elapsedMs >= 0
    ? raw.elapsedMs
    : (c.add(`${path}.elapsedMs`, 'FIELD_INVALID', 'elapsedMs 必须是非负有限数值'), undefined)
  let ranAt: string | undefined
  if (!isIsoTime(raw.ranAt)) c.add(`${path}.ranAt`, 'FIELD_INVALID', 'ranAt 必须是可解析的 ISO 时间')
  else ranAt = raw.ranAt
  const truncated = checkBool(c, raw.truncated, `${path}.truncated`)
  let truncatedReason: 'maxRows' | 'byteLimit' | undefined
  if (raw.truncatedReason !== undefined && raw.truncatedReason !== null) {
    if (raw.truncatedReason === 'maxRows' || raw.truncatedReason === 'byteLimit') truncatedReason = raw.truncatedReason
    else c.add(`${path}.truncatedReason`, 'FIELD_INVALID', 'truncatedReason 仅支持 maxRows/byteLimit')
  }
  const error = checkString(c, raw.error, `${path}.error`, { maxChars: 2000, maxBytes: 8000 })
  if (!c.ok) return { result: null, bytes: 0 }
  const result: DocCachedResult = {
    columns,
    rows,
    rowCount: rowCount ?? rows.length,
    ...(truncated !== undefined ? { truncated } : {}),
    ...(truncatedReason !== undefined ? { truncatedReason } : {}),
    elapsedMs: elapsedMs ?? 0,
    ranAt: ranAt ?? new Date(0).toISOString(),
    ...(error !== undefined ? { error } : {}),
  }
  const bytes = utf8ByteLength(JSON.stringify(result))
  if (bytes > bytesBudget) {
    c.add(path, 'SNAPSHOT_TOO_LARGE', `快照超过 ${bytesBudget} 字节上限`)
    return { result: null, bytes }
  }
  return { result, bytes }
}

function checkSnapshotObject(
  c: ErrorCollector,
  raw: unknown,
  path: string,
  bytesLimit: number,
  validIds: Set<string>,
  keyField: 'cells' | 'cards',
): { capturedAt: string; entries: Record<string, DocCachedResult> } | null {
  if (raw === undefined || raw === null) return null
  if (!isPlainObject(raw)) {
    c.add(path, 'FIELD_TYPE', `${path} 必须是对象`)
    return null
  }
  if (!isIsoTime(raw.capturedAt)) {
    c.add(`${path}.capturedAt`, 'FIELD_INVALID', 'capturedAt 必须是可解析的 ISO 时间')
    return null
  }
  const entriesRaw = raw[keyField]
  if (!isPlainObject(entriesRaw)) {
    c.add(`${path}.${keyField}`, 'FIELD_TYPE', `${path}.${keyField} 必须是对象`)
    return null
  }
  const totalBytes = utf8ByteLength(JSON.stringify(raw))
  if (totalBytes > bytesLimit) {
    c.add(path, 'SNAPSHOT_TOO_LARGE', `快照总大小超过 ${bytesLimit} 字节上限`)
    return null
  }
  const entries: Record<string, DocCachedResult> = {}
  let remaining = bytesLimit
  for (const key of Object.keys(entriesRaw)) {
    if (key.length === 0 || key.length > 64 || hasLoneSurrogate(key)) {
      c.add(`${path}.${keyField}.${key}`, 'FIELD_INVALID', '快照键名不合法')
      continue
    }
    if (!validIds.has(key)) {
      c.add(`${path}.${keyField}.${key}`, 'SNAPSHOT_UNKNOWN_ID', `快照引用了不存在的 ID：${key}`)
      continue
    }
    // 预留 JSON 包装开销，避免逐项累计误差
    const { result, bytes } = checkCachedResult(c, entriesRaw[key], `${path}.${keyField}.${key}`, Math.max(0, remaining - 64))
    if (result) {
      entries[key] = result
      remaining -= bytes + key.length + 4
    }
  }
  if (!c.ok) return null
  return { capturedAt: raw.capturedAt, entries }
}

function serializeSnapshotCheck(
  c: ErrorCollector,
  snapshot: { capturedAt: string; entries: Record<string, DocCachedResult> } | null,
  path: string,
  bytesLimit: number,
): void {
  if (!snapshot) return
  const bytes = utf8ByteLength(JSON.stringify(snapshot.entries))
  if (bytes > bytesLimit) c.add(path, 'SNAPSHOT_TOO_LARGE', `快照总大小超过 ${bytesLimit} 字节上限`)
}

/* ------------------------------------------------------------------ */
/* Notebook validation                                                 */
/* ------------------------------------------------------------------ */

const CHART_KINDS: ReadonlySet<string> = new Set(['bar', 'line', 'scatter', 'pie'])

/** 校验 `.nb` 文档（未知字段忽略并按白名单重建）。 */
export function validateNotebookDoc(raw: unknown): DocValidationResult<NotebookFile> {
  const c = new ErrorCollector()
  if (!isPlainObject(raw)) {
    return { ok: false, errors: [{ path: '$', code: 'FIELD_TYPE', message: '文档顶层必须是 JSON 对象' }] }
  }
  if (raw.format !== NB_FORMAT) {
    c.add('format', 'FIELD_INVALID', `format 必须为 "${NB_FORMAT}"`)
  }
  if (raw.schemaVersion !== DOC_SCHEMA_VERSION) {
    if (typeof raw.schemaVersion === 'number' && raw.schemaVersion > DOC_SCHEMA_VERSION) {
      return {
        ok: false,
        errors: [{
          path: 'schemaVersion',
          code: 'UNSUPPORTED_SCHEMA_VERSION',
          message: `此文件由更新版本的 DuckMap 创建（schemaVersion=${raw.schemaVersion}）`,
        }],
      }
    }
    c.add('schemaVersion', 'UNSUPPORTED_SCHEMA_VERSION', `不支持的 schemaVersion：${String(raw.schemaVersion)}`)
  }
  const metaBase = checkMetaBase(c, raw.meta, 'meta')
  const metaObj = isPlainObject(raw.meta) ? raw.meta : {}
  const defaultMaxRows = checkIntRange(c, metaObj.defaultMaxRows, 'meta.defaultMaxRows', 1, 50_000)

  const cellsRaw = raw.cells
  const cells: NotebookCell[] = []
  const sqlIds = new Set<string>()
  if (!Array.isArray(cellsRaw)) {
    c.add('cells', 'FIELD_TYPE', 'cells 必须是数组')
  } else {
    if (cellsRaw.length > MAX_NB_CELLS) {
      c.add('cells', 'FIELD_TOO_MANY', `cells 数量超过 ${MAX_NB_CELLS} 上限`)
    }
    const seen = new Set<string>()
    const limit = Math.min(cellsRaw.length, MAX_NB_CELLS)
    for (let i = 0; i < limit; i++) {
      const cell = cellsRaw[i]
      const p = `cells[${i}]`
      if (!isPlainObject(cell)) {
        c.add(p, 'FIELD_TYPE', 'cell 必须是对象')
        continue
      }
      const id = checkString(c, cell.id, `${p}.id`, { required: true, maxChars: 64 })
      if (id !== undefined) {
        if (!DOC_ID_RE.test(id)) c.add(`${p}.id`, 'FIELD_INVALID', 'cell id 只能包含字母/数字/下划线/连字符（1..64）')
        else if (seen.has(id)) c.add(`${p}.id`, 'DUPLICATE_ID', `cell id 重复：${id}`)
        else seen.add(id)
      }
      if (cell.type === 'markdown') {
        const source = checkString(c, cell.source, `${p}.source`, {
          required: true,
          maxBytes: MAX_CELL_SOURCE_BYTES,
        })
        const collapsed = checkBool(c, cell.collapsed, `${p}.collapsed`)
        if (id !== undefined) {
          cells.push({
            id,
            type: 'markdown',
            source: source ?? '',
            ...(collapsed !== undefined ? { collapsed } : {}),
          })
        }
      } else if (cell.type === 'sql') {
        const source = checkString(c, cell.source, `${p}.source`, {
          required: true,
          maxBytes: MAX_CELL_SOURCE_BYTES,
        })
        const title = checkString(c, cell.title, `${p}.title`, { maxChars: 200 })
        const maxRows = checkIntRange(c, cell.maxRows, `${p}.maxRows`, 1, 50_000)
        const cacheResult = checkBool(c, cell.cacheResult, `${p}.cacheResult`)
        let chart: DocChartSpec | null | undefined
        if (cell.chart === null) {
          chart = null
        } else if (cell.chart !== undefined) {
          if (!isPlainObject(cell.chart)) {
            c.add(`${p}.chart`, 'FIELD_TYPE', 'chart 必须是对象或 null')
          } else {
            const kind = cell.chart.kind
            if (typeof kind !== 'string' || !CHART_KINDS.has(kind)) {
              c.add(`${p}.chart.kind`, 'FIELD_INVALID', 'chart.kind 仅支持 bar/line/scatter/pie')
            }
            const xField = checkString(c, cell.chart.xField, `${p}.chart.xField`, { maxChars: 128 })
            const yField = checkString(c, cell.chart.yField, `${p}.chart.yField`, { maxChars: 128 })
            if (typeof kind === 'string' && CHART_KINDS.has(kind)) {
              chart = {
                kind: kind as DocChartSpec['kind'],
                ...(xField !== undefined ? { xField } : {}),
                ...(yField !== undefined ? { yField } : {}),
              }
            }
          }
        }
        if (id !== undefined) {
          if (cell.type === 'sql') sqlIds.add(id)
          cells.push({
            id,
            type: 'sql',
            source: source ?? '',
            ...(title !== undefined ? { title } : {}),
            ...(maxRows !== undefined ? { maxRows } : {}),
            ...(cacheResult !== undefined ? { cacheResult } : {}),
            ...(chart !== undefined ? { chart } : {}),
          })
        }
      } else {
        c.add(`${p}.type`, 'FIELD_INVALID', 'cell.type 仅支持 markdown/sql')
      }
    }
  }

  const snapshotParsed = checkSnapshotObject(c, raw.snapshot, 'snapshot', MAX_NB_SNAPSHOT_BYTES, sqlIds, 'cells')
  serializeSnapshotCheck(c, snapshotParsed, 'snapshot', MAX_NB_SNAPSHOT_BYTES)

  if (!c.ok || !metaBase) {
    return { ok: false, errors: c.errors }
  }
  const meta: NotebookMeta = {
    title: metaBase.title,
    ...(metaBase.description !== undefined ? { description: metaBase.description } : {}),
    createdAt: metaBase.createdAt,
    updatedAt: metaBase.updatedAt,
    ...(metaBase.linkedProject !== undefined ? { linkedProject: metaBase.linkedProject } : {}),
    ...(defaultMaxRows !== undefined ? { defaultMaxRows } : {}),
    ...(metaBase.extensions !== undefined ? { extensions: metaBase.extensions } : {}),
  }
  const doc: NotebookFile = {
    format: NB_FORMAT,
    schemaVersion: DOC_SCHEMA_VERSION,
    meta,
    cells,
    ...(snapshotParsed ? { snapshot: { capturedAt: snapshotParsed.capturedAt, cells: snapshotParsed.entries } } : {}),
  }
  return { ok: true, doc }
}

/* ------------------------------------------------------------------ */
/* Dashboard validation                                                */
/* ------------------------------------------------------------------ */

const CARD_TYPES: ReadonlySet<string> = new Set(['kpi', 'chart', 'table', 'markdown'])
const MD_VARIANTS: ReadonlySet<string> = new Set(['note', 'callout', 'heading'])

function checkLayout(c: ErrorCollector, raw: unknown, path: string): { w: number; h?: number } | null {
  if (!isPlainObject(raw)) {
    c.add(path, 'FIELD_TYPE', 'layout 必须是对象')
    return null
  }
  const w = checkIntRange(c, raw.w, `${path}.w`, 1, 12)
  if (raw.w === undefined) c.add(`${path}.w`, 'FIELD_REQUIRED', 'layout.w 必填（1..12）')
  const h = checkIntRange(c, raw.h, `${path}.h`, 1, 4)
  if (w === undefined) return null
  return { w, ...(h !== undefined ? { h } : {}) }
}

function checkCardBase(c: ErrorCollector, raw: Record<string, unknown>, path: string): { id: string; title?: string; layout: { w: number; h?: number } } | null {
  const id = checkString(c, raw.id, `${path}.id`, { required: true, maxChars: 64 })
  if (id !== undefined && !DOC_ID_RE.test(id)) {
    c.add(`${path}.id`, 'FIELD_INVALID', 'card id 只能包含字母/数字/下划线/连字符（1..64）')
  }
  const title = checkString(c, raw.title, `${path}.title`, { maxChars: 200 })
  const layout = checkLayout(c, raw.layout, `${path}.layout`)
  if (id === undefined || !layout) return null
  return { id, ...(title !== undefined ? { title } : {}), layout }
}

/** 校验 `.dash` 文档（未知字段忽略并按白名单重建）。 */
export function validateDashboardDoc(raw: unknown): DocValidationResult<DashboardFile> {
  const c = new ErrorCollector()
  if (!isPlainObject(raw)) {
    return { ok: false, errors: [{ path: '$', code: 'FIELD_TYPE', message: '文档顶层必须是 JSON 对象' }] }
  }
  if (raw.format !== DASH_FORMAT) {
    c.add('format', 'FIELD_INVALID', `format 必须为 "${DASH_FORMAT}"`)
  }
  if (raw.schemaVersion !== DOC_SCHEMA_VERSION) {
    if (typeof raw.schemaVersion === 'number' && raw.schemaVersion > DOC_SCHEMA_VERSION) {
      return {
        ok: false,
        errors: [{
          path: 'schemaVersion',
          code: 'UNSUPPORTED_SCHEMA_VERSION',
          message: `此文件由更新版本的 DuckMap 创建（schemaVersion=${raw.schemaVersion}）`,
        }],
      }
    }
    c.add('schemaVersion', 'UNSUPPORTED_SCHEMA_VERSION', `不支持的 schemaVersion：${String(raw.schemaVersion)}`)
  }
  const metaBase = checkMetaBase(c, raw.meta, 'meta')
  const metaObj = isPlainObject(raw.meta) ? raw.meta : {}
  const refreshOnOpen = checkBool(c, metaObj.refreshOnOpen, 'meta.refreshOnOpen')

  const cardsRaw = raw.cards
  const cards: DashboardCard[] = []
  const dataCardIds = new Set<string>()
  if (!Array.isArray(cardsRaw)) {
    c.add('cards', 'FIELD_TYPE', 'cards 必须是数组')
  } else {
    if (cardsRaw.length > MAX_DASH_CARDS) {
      c.add('cards', 'FIELD_TOO_MANY', `cards 数量超过 ${MAX_DASH_CARDS} 上限`)
    }
    const seen = new Set<string>()
    const limit = Math.min(cardsRaw.length, MAX_DASH_CARDS)
    for (let i = 0; i < limit; i++) {
      const card = cardsRaw[i]
      const p = `cards[${i}]`
      if (!isPlainObject(card)) {
        c.add(p, 'FIELD_TYPE', 'card 必须是对象')
        continue
      }
      const base = checkCardBase(c, card, p)
      if (base) {
        if (seen.has(base.id)) c.add(`${p}.id`, 'DUPLICATE_ID', `card id 重复：${base.id}`)
        else seen.add(base.id)
      }
      const type = card.type
      if (typeof type !== 'string' || !CARD_TYPES.has(type)) {
        c.add(`${p}.type`, 'FIELD_INVALID', 'card.type 仅支持 kpi/chart/table/markdown')
        continue
      }
      if (!base) continue
      if (type === 'markdown') {
        const markdown = checkString(c, card.markdown, `${p}.markdown`, {
          required: true,
          maxBytes: MAX_DASH_MARKDOWN_BYTES,
        })
        let variant: 'note' | 'callout' | 'heading' | undefined
        if (card.variant !== undefined && card.variant !== null) {
          if (typeof card.variant === 'string' && MD_VARIANTS.has(card.variant)) variant = card.variant as 'note' | 'callout' | 'heading'
          else c.add(`${p}.variant`, 'FIELD_INVALID', 'variant 仅支持 note/callout/heading')
        }
        cards.push({
          ...base,
          type: 'markdown',
          markdown: markdown ?? '',
          ...(variant !== undefined ? { variant } : {}),
        })
        continue
      }
      // 数据卡
      const sql = checkString(c, card.sql, `${p}.sql`, {
        required: true,
        maxBytes: MAX_DASH_CARD_SQL_BYTES,
      })
      if (sql !== undefined && sql.includes('\u0000')) {
        c.add(`${p}.sql`, 'FIELD_INVALID', 'sql 不能包含 NUL 字符')
      }
      if (type === 'kpi') {
        const valueField = checkString(c, card.valueField, `${p}.valueField`, { maxChars: 128 })
        const subtitleField = checkString(c, card.subtitleField, `${p}.subtitleField`, { maxChars: 128 })
        let format: DashboardKpiCard['format']
        if (card.format !== undefined && card.format !== null) {
          if (!isPlainObject(card.format)) {
            c.add(`${p}.format`, 'FIELD_TYPE', 'format 必须是对象')
          } else {
            const decimals = checkIntRange(c, card.format.decimals, `${p}.format.decimals`, 0, 6)
            const prefix = checkString(c, card.format.prefix, `${p}.format.prefix`, { maxChars: 16 })
            const suffix = checkString(c, card.format.suffix, `${p}.format.suffix`, { maxChars: 16 })
            const compact = checkBool(c, card.format.compact, `${p}.format.compact`)
            format = {
              ...(decimals !== undefined ? { decimals } : {}),
              ...(prefix !== undefined ? { prefix } : {}),
              ...(suffix !== undefined ? { suffix } : {}),
              ...(compact !== undefined ? { compact } : {}),
            }
          }
        }
        const maxRows = checkIntRange(c, card.maxRows, `${p}.maxRows`, 1, 100)
        if (sql !== undefined) {
          dataCardIds.add(base.id)
          cards.push({
            ...base,
            type: 'kpi',
            sql,
            ...(valueField !== undefined ? { valueField } : {}),
            ...(subtitleField !== undefined ? { subtitleField } : {}),
            ...(format !== undefined ? { format } : {}),
            ...(maxRows !== undefined ? { maxRows } : {}),
          })
        }
      } else if (type === 'chart') {
        let chart: DashboardChartCard['chart'] | undefined
        if (!isPlainObject(card.chart)) {
          c.add(`${p}.chart`, 'FIELD_TYPE', 'chart 必须是对象')
        } else {
          const kind = card.chart.kind
          if (typeof kind !== 'string' || !CHART_KINDS.has(kind)) {
            c.add(`${p}.chart.kind`, 'FIELD_INVALID', 'chart.kind 仅支持 bar/line/scatter/pie')
          }
          const xField = checkString(c, card.chart.xField, `${p}.chart.xField`, { required: true, nonEmpty: true, maxChars: 128 })
          const yField = checkString(c, card.chart.yField, `${p}.chart.yField`, { required: true, nonEmpty: true, maxChars: 128 })
          if (typeof kind === 'string' && CHART_KINDS.has(kind) && xField !== undefined && yField !== undefined) {
            chart = { kind: kind as DashboardChartCard['chart']['kind'], xField, yField }
          }
        }
        const maxRows = checkIntRange(c, card.maxRows, `${p}.maxRows`, 1, 5000)
        if (sql !== undefined && chart) {
          dataCardIds.add(base.id)
          cards.push({
            ...base,
            type: 'chart',
            sql,
            chart,
            ...(maxRows !== undefined ? { maxRows } : {}),
          })
        }
      } else if (type === 'table') {
        let columns: string[] | undefined
        if (card.columns !== undefined && card.columns !== null) {
          if (!Array.isArray(card.columns)) {
            c.add(`${p}.columns`, 'FIELD_TYPE', 'columns 必须是字符串数组')
          } else if (card.columns.length > 64) {
            c.add(`${p}.columns`, 'FIELD_TOO_MANY', 'columns 最多 64 项')
          } else {
            const cols: string[] = []
            for (let j = 0; j < card.columns.length; j++) {
              const col = checkString(c, card.columns[j], `${p}.columns[${j}]`, { maxChars: 128 })
              if (col !== undefined) cols.push(col)
            }
            columns = cols
          }
        }
        const pageSize = checkIntRange(c, card.pageSize, `${p}.pageSize`, 1, 500)
        const maxRows = checkIntRange(c, card.maxRows, `${p}.maxRows`, 1, 5000)
        let geometry: { highlight?: boolean; fit?: boolean } | undefined
        if (card.geometry !== undefined && card.geometry !== null) {
          if (!isPlainObject(card.geometry)) {
            c.add(`${p}.geometry`, 'FIELD_TYPE', 'geometry 必须是对象')
          } else {
            const highlight = checkBool(c, card.geometry.highlight, `${p}.geometry.highlight`)
            const fit = checkBool(c, card.geometry.fit, `${p}.geometry.fit`)
            geometry = {
              ...(highlight !== undefined ? { highlight } : {}),
              ...(fit !== undefined ? { fit } : {}),
            }
          }
        }
        if (sql !== undefined) {
          dataCardIds.add(base.id)
          cards.push({
            ...base,
            type: 'table',
            sql,
            ...(columns !== undefined ? { columns } : {}),
            ...(pageSize !== undefined ? { pageSize } : {}),
            ...(maxRows !== undefined ? { maxRows } : {}),
            ...(geometry !== undefined ? { geometry } : {}),
          })
        }
      }
    }
  }

  const snapshotParsed = checkSnapshotObject(c, raw.snapshot, 'snapshot', MAX_DASH_SNAPSHOT_BYTES, dataCardIds, 'cards')
  serializeSnapshotCheck(c, snapshotParsed, 'snapshot', MAX_DASH_SNAPSHOT_BYTES)

  if (!c.ok || !metaBase) {
    return { ok: false, errors: c.errors }
  }
  const meta: DashboardMeta = {
    title: metaBase.title,
    ...(metaBase.description !== undefined ? { description: metaBase.description } : {}),
    createdAt: metaBase.createdAt,
    updatedAt: metaBase.updatedAt,
    ...(metaBase.linkedProject !== undefined ? { linkedProject: metaBase.linkedProject } : {}),
    ...(refreshOnOpen !== undefined ? { refreshOnOpen } : {}),
    ...(metaBase.extensions !== undefined ? { extensions: metaBase.extensions } : {}),
  }
  const doc: DashboardFile = {
    format: DASH_FORMAT,
    schemaVersion: DOC_SCHEMA_VERSION,
    meta,
    cards,
    ...(snapshotParsed ? { snapshot: { capturedAt: snapshotParsed.capturedAt, cards: snapshotParsed.entries } } : {}),
  }
  return { ok: true, doc }
}

/* ------------------------------------------------------------------ */
/* 迁移 / Migration（预留）                                            */
/* ------------------------------------------------------------------ */

export function migrateNotebookDoc(raw: unknown): DocValidationResult<NotebookFile> {
  return validateNotebookDoc(raw)
}

export function migrateDashboardDoc(raw: unknown): DocValidationResult<DashboardFile> {
  return validateDashboardDoc(raw)
}

/* ------------------------------------------------------------------ */
/* .sql 文本校验 / SQL text validation                                 */
/* ------------------------------------------------------------------ */

export function validateSqlText(text: unknown, opts: { maxBytes?: number; rejectNul?: boolean } = {}): DocValidationResult<string> {
  const errors: DocValidationError[] = []
  if (typeof text !== 'string') {
    errors.push({ path: '$', code: 'FIELD_TYPE', message: '.sql 内容必须是字符串' })
    return { ok: false, errors }
  }
  if (hasLoneSurrogate(text)) {
    errors.push({ path: '$', code: 'STRING_INVALID', message: 'SQL 文本包含非法 Unicode 孤立代理项' })
  }
  if (opts.rejectNul !== false && text.includes('\u0000')) {
    errors.push({ path: '$', code: 'FIELD_INVALID', message: 'SQL 文本不能包含 NUL 字符' })
  }
  const maxBytes = opts.maxBytes ?? MAX_SQL_FILE_BYTES
  if (utf8ByteLength(text) > maxBytes) {
    errors.push({ path: '$', code: 'FIELD_TOO_LARGE', message: `SQL 文本超过 ${maxBytes} 字节上限` })
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, doc: text }
}

/* ------------------------------------------------------------------ */
/* 文件名净化 / File name sanitizer                                    */
/* ------------------------------------------------------------------ */

const KIND_TO_EXT: Record<WorkspaceDocKind, '.sql' | '.nb' | '.dash'> = {
  sql: '.sql',
  nb: '.nb',
  dash: '.dash',
}

export function docKindFromExt(extOrPath: string): WorkspaceDocKind | null {
  const m = /\.(sql|nb|dash)$/i.exec(extOrPath.trim())
  if (!m?.[1]) return null
  return m[1].toLowerCase() as WorkspaceDocKind
}

export function docExtForKind(kind: WorkspaceDocKind): '.sql' | '.nb' | '.dash' {
  return KIND_TO_EXT[kind]
}

/**
 * 净化单个文件名（去掉目录部分与 Windows 非法字符，统一小写扩展名并截断过长主名）。
 * 返回 null 表示无法得到合法文件名。
 * Sanitize a single file name (strip path parts/illegal chars, lowercase extension, cap stem length). Returns null when invalid.
 */
export function sanitizeDocFileName(raw: string, kind?: WorkspaceDocKind): string | null {
  if (typeof raw !== 'string') return null
  let name = raw.trim()
  // 去掉目录部分（仅取最后一段）
  name = name.split(/[\\/]/).pop() ?? ''
  // 去掉控制字符与 Windows 非法字符
  name = name.replace(/[\x00-\x1f\x7f<>:"|?*]/g, '')
  // 去掉首尾空白与结尾点
  name = name.replace(/^[\s.]+/, '').replace(/[\s.]+$/, '')
  if (!name) return null
  let stem = name
  let ext: string | null = null
  const dot = name.lastIndexOf('.')
  if (dot > 0) {
    const rawExt = name.slice(dot).toLowerCase()
    if (rawExt === '.sql' || rawExt === '.nb' || rawExt === '.dash') {
      ext = rawExt
      stem = name.slice(0, dot)
    }
  }
  if (kind) {
    ext = KIND_TO_EXT[kind]
  } else if (!ext) {
    return null
  }
  stem = stem.replace(/^[\s.]+/, '').replace(/[\s.]+$/, '')
  if (!stem || stem === '.' || stem === '..') return null
  if (hasLoneSurrogate(stem)) return null
  const chars = Array.from(stem)
  if (chars.length > MAX_DOC_FILE_NAME_CHARS) stem = chars.slice(0, MAX_DOC_FILE_NAME_CHARS).join('')
  return `${stem}${ext}`
}

/** 由标题生成默认文件名（保留中文等合法字符）。 / Derive a default file name from a title. */
export function fileBaseNameForDoc(raw: string, kind: WorkspaceDocKind): string {
  const cleaned = sanitizeDocFileName(raw, kind)
  if (cleaned) return cleaned
  return `untitled${KIND_TO_EXT[kind]}`
}

/** 由路径取文件名并去掉扩展名。 / Take the basename without extension from a path. */
export function docTitleFromPath(path: string): string {
  const base = (path.split(/[\\/]/).pop() ?? path).trim()
  const m = /^(.*)\.(sql|nb|dash)$/i.exec(base)
  return (m?.[1] ?? base).trim() || base
}

/* ------------------------------------------------------------------ */
/* 快照裁剪 / Snapshot stripping                                       */
/* ------------------------------------------------------------------ */

function sanitizeJsonCell(v: unknown): DocJsonValue {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  try {
    return JSON.stringify(v) ?? null
  } catch {
    return null
  }
}

/** 把任意查询结果行裁剪为 schema 允许的 DocCachedResult（供客户端构造快照用）。 */
export function toCachedResult(input: {
  columns: Array<{ name: string; type?: string; isGeometry?: boolean; isNumeric?: boolean }>
  rows: unknown[][]
  rowCount?: number
  truncated?: boolean
  truncatedReason?: 'maxRows' | 'byteLimit'
  elapsedMs: number
  ranAt: string
  error?: string
  maxRows?: number
  maxCols?: number
}): DocCachedResult {
  const maxRows = input.maxRows ?? MAX_NB_SNAPSHOT_ROWS_PER_CELL
  const maxCols = input.maxCols ?? MAX_NB_SNAPSHOT_COLS_PER_CELL
  const columns: DocResultColumn[] = input.columns.slice(0, maxCols).map((c) => ({
    name: String(c.name).slice(0, 256),
    type: String(c.type ?? '').slice(0, 256),
    ...(c.isGeometry ? { isGeometry: true } : {}),
    ...(c.isNumeric ? { isNumeric: true } : {}),
  }))
  const truncatedByShape = input.rows.length > maxRows || input.columns.length > maxCols
  const rows: DocJsonValue[][] = input.rows.slice(0, maxRows).map((r) =>
    columns.map((_, i) => sanitizeJsonCell(r[i])),
  )
  const result: DocCachedResult = {
    columns,
    rows,
    rowCount: input.rowCount ?? input.rows.length,
    ...(input.truncated || truncatedByShape ? { truncated: true } : {}),
    ...(input.truncatedReason ? { truncatedReason: input.truncatedReason } : truncatedByShape ? { truncatedReason: 'maxRows' as const } : {}),
    elapsedMs: Number.isFinite(input.elapsedMs) ? Math.max(0, input.elapsedMs) : 0,
    ranAt: input.ranAt,
    ...(input.error ? { error: String(input.error).slice(0, 2000) } : {}),
  }
  return result
}

export interface StripSnapshotResult<T> {
  doc: T
  stripped: boolean
  warnings: string[]
}

function cloneDeep<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T
}

/**
 * 保存前裁剪超限快照：丢弃超出行/列上限的单元格、超出 512KB 总预算的单元格或整份快照。
 * Strip oversized snapshot before save: drop cells exceeding row/col limits, then cells/snapshot exceeding 512KB budget.
 */
export function stripOversizedSnapshot<T extends NotebookFile | DashboardFile>(doc: T): StripSnapshotResult<T> {
  const warnings: string[] = []
  if (!doc.snapshot) return { doc, stripped: false, warnings }
  const limit = doc.format === NB_FORMAT ? MAX_NB_SNAPSHOT_BYTES : MAX_DASH_SNAPSHOT_BYTES
  const out = cloneDeep(doc)
  let stripped = false
  const snap = out.snapshot as { capturedAt: string; cells?: Record<string, DocCachedResult>; cards?: Record<string, DocCachedResult> }
  const keyField = out.format === NB_FORMAT ? 'cells' : 'cards'
  const entries = (keyField === 'cells' ? snap.cells : snap.cards) ?? {}

  // 1) 逐项裁剪行/列上限；清理非法引用
  for (const [id, res] of Object.entries(entries)) {
    if (!res || !Array.isArray(res.columns) || !Array.isArray(res.rows)) {
      delete entries[id]
      stripped = true
      warnings.push(`已丢弃损坏的快照项：${id}`)
      continue
    }
    if (res.columns.length > MAX_NB_SNAPSHOT_COLS_PER_CELL) {
      const keep = res.columns.slice(0, MAX_NB_SNAPSHOT_COLS_PER_CELL)
      res.columns = keep
      res.rows = res.rows.map((r) => r.slice(0, MAX_NB_SNAPSHOT_COLS_PER_CELL))
      stripped = true
      warnings.push(`快照项 ${id} 列数超限，已截断到 ${MAX_NB_SNAPSHOT_COLS_PER_CELL} 列`)
    }
    if (res.rows.length > MAX_NB_SNAPSHOT_ROWS_PER_CELL) {
      res.rows = res.rows.slice(0, MAX_NB_SNAPSHOT_ROWS_PER_CELL)
      res.truncated = true
      res.truncatedReason = 'maxRows'
      stripped = true
      warnings.push(`快照项 ${id} 行数超限，已截断到 ${MAX_NB_SNAPSHOT_ROWS_PER_CELL} 行`)
    }
    // 行宽不一致：补齐/截断
    let rowFixed = false
    res.rows = res.rows.map((row) => {
      if (row.length === res.columns.length) return row
      rowFixed = true
      const next = row.slice(0, res.columns.length)
      while (next.length < res.columns.length) next.push(null)
      return next
    })
    if (rowFixed) {
      stripped = true
      warnings.push(`快照项 ${id} 行宽已规范化`)
    }
  }

  // 2) 总预算：按最新 ranAt 优先保留，超限项丢弃
  const ids = Object.keys(entries)
  const sizeOf = (): number => utf8ByteLength(JSON.stringify(entries)) + 128
  if (sizeOf() > limit) {
    const ranked = ids.slice().sort((a, b) => {
      const ta = Date.parse(entries[a]!.ranAt) || 0
      const tb = Date.parse(entries[b]!.ranAt) || 0
      return tb - ta
    })
    const kept: Record<string, DocCachedResult> = {}
    for (const id of ranked) {
      const candidate = { ...kept, [id]: entries[id]! }
      const bytes = utf8ByteLength(JSON.stringify(candidate)) + 128
      if (bytes <= limit) kept[id] = entries[id]!
      else {
        stripped = true
        warnings.push(`快照项 ${id} 超出 512KB 总预算，已丢弃`)
      }
    }
    if (keyField === 'cells') (out.snapshot as NotebookFile['snapshot'])!.cells = kept
    else (out.snapshot as DashboardFile['snapshot'])!.cards = kept
    if (Object.keys(kept).length === 0) {
      delete (out as { snapshot?: unknown }).snapshot
      warnings.push('快照已全部裁剪并移除')
    }
  }
  if (!stripped) return { doc, stripped: false, warnings }
  return { doc: out, stripped: true, warnings }
}

/** 生成符合 `[A-Za-z0-9_-]{1,64}` 的文档内 ID。 / Generate a schema-valid in-document ID. */
export function generateDocId(prefix: 'c' | 'k'): string {
  const rand = Math.random().toString(36).slice(2, 8)
  const ts = Date.now().toString(36)
  return `${prefix}_${ts}${rand}`.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64)
}

/** 类型守卫：判断路径是否属于看板文档。 / Guard: whether a path is a dashboard document. */
export function isDashboardFileName(nameOrPath: string): boolean {
  return /\.dash$/i.test((nameOrPath.split(/[?#]/)[0] ?? '').trim())
}

export { PIE_OTHER }
