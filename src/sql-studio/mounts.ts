/**
 * SQL Console 外部表格挂载（CSV/TSV/Parquet/GeoParquet/JSON/NDJSON/XLSX/DuckDB）。
 * External table mounts for SQL Console.
 *
 * 约定：
 * - 仅允许当前会话工作区内文件（workspaceOnly + realpath 边界 + 拒绝 .dsh 内部目录与插件临时目录）；
 * - 不复制、不移动、不删除原文件；移除挂载仅 DROP 会话 TEMP 对象并释放 ATTACH 引用；
 * - `.xlsx` 使用现有 `parseXlsxBuffer` 解析后写入会话 TEMP TABLE；
 * - `.xls`（OLE2 魔数或扩展名）明确拒绝，引导另存为 .xlsx/.csv（不新增解析依赖）；
 * - `.duckdb` 只读 ATTACH：路径 → 别名 `ext_<hash>` → 全局引用计数，引用归零才 DETACH。
 */
import { access, readFile } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { basename, extname } from 'node:path'
import { createHash } from 'node:crypto'
import type { DuckDbEngine } from '../duckdb/engine.js'
import { quoteIdent } from '../duckdb/geometry.js'
import { parseXlsxBuffer } from '../xlsx-parse.js'
import { StudioError } from './errors.js'
import { resolveWorkspaceFile } from './fs-browse.js'
import {
  STUDIO_MAX_DUCKDB_BYTES,
  STUDIO_MAX_MOUNTS,
  STUDIO_MAX_XLSX_BYTES,
  STUDIO_MAX_XLSX_ROWS,
} from './limits.js'
import { allocateSqlName, buildColumnMeta, releaseSqlName } from './naming.js'
import type { CatalogExternalItem, ColumnMeta, StudioMountEntry, StudioSession } from './types.js'

export const XLS_LEGACY_MESSAGE = '检测到旧版二进制 .xls（Excel 97-2003 OLE2 格式），请另存为标准 .xlsx 或 .csv 后导入'

const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])

export interface MountRuntimeDeps {
  engine: DuckDbEngine
  ensureSpatial: () => Promise<boolean>
  now: () => number
  sessionId: string
  /** 会话中其它对象（内存表/视图）名称，避免命名冲突。 / Other session object names (memory tables/views) to avoid collisions. */
  reservedNames?: Iterable<string>
  /** 插件临时目录（挂载路径禁止指向其中）。 / Plugin temp roots (mount paths are forbidden inside). */
  tmpRoot?: string
}

export interface AddMountInput {
  workspaceRoot: string
  path: string
  sheet?: string
}

interface AttachRecord {
  alias: string
  path: string
  refs: Set<string>
}

const attachRegistry = new WeakMap<object, Map<string, AttachRecord>>()

function registryFor(engine: object): Map<string, AttachRecord> {
  let map = attachRegistry.get(engine)
  if (!map) {
    map = new Map()
    attachRegistry.set(engine, map)
  }
  return map
}

/** 由绝对路径确定性生成隐藏别名 `ext_<8位hash>`。 / Deterministically derive hidden alias `ext_<8hex>` from absolute path. */
export function attachAliasFor(realPath: string, salt = 0): string {
  const base = createHash('sha256').update(realPath).digest('hex')
  const hex = salt > 0 ? `${base.slice(0, 4)}${salt.toString(16).padStart(4, '0')}` : base.slice(0, 8)
  return `ext_${hex.slice(0, 8)}`
}

function sqlStringLit(p: string): string {
  return `'${p.replace(/\\/g, '/').replace(/'/g, "''")}'`
}

function baseNameNoExt(p: string): string {
  const b = basename(p)
  const e = extname(b)
  return e ? b.slice(0, -e.length) : b
}

function isOle2(buf: Uint8Array): boolean {
  if (buf.byteLength < OLE2_MAGIC.byteLength) return false
  for (let i = 0; i < OLE2_MAGIC.byteLength; i++) {
    if (buf[i] !== OLE2_MAGIC[i]) return false
  }
  return true
}

function reserveNames(session: StudioSession, extra?: Iterable<string>): void {
  for (const n of extra ?? []) {
    if (typeof n === 'string' && n.trim()) session.usedNames.add(n.trim().toLowerCase())
  }
}

function describeToDesc(rows: Array<Array<unknown>>): Array<{ name: string; type: string }> {
  return rows.map((r) => ({ name: String(r[0] ?? ''), type: String(r[1] ?? '') }))
}

async function ensureReadable(realPath: string): Promise<void> {
  try {
    await access(realPath, fsConstants.R_OK)
  } catch {
    throw new StudioError('FILE_READ_FAILED', '文件不可读（权限不足）', 400)
  }
}

/** 探测 DuckDB 库中已有 catalog 别名 → 文件路径（用于冲突规避与 adopt）。 */
async function readAttachedDatabases(session: StudioSession): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  try {
    const res = await session.conn.queryInternal('SELECT database_name, path FROM duckdb_databases()', { maxRows: 200 })
    for (const row of res.rows) {
      const name = row[0]
      const path = row[1]
      if (typeof name === 'string') map.set(name, typeof path === 'string' ? path : '')
    }
  } catch {
    // 查询失败则视为无现有别名 / On failure treat as none
  }
  return map
}

async function createTempView(session: StudioSession, sqlName: string, sourceSql: string): Promise<void> {
  await session.conn.execInternal(`CREATE OR REPLACE TEMP VIEW ${quoteIdent(sqlName)} AS SELECT * FROM ${sourceSql}`)
}

async function describeRelation(session: StudioSession, sqlName: string): Promise<Array<{ name: string; type: string }>> {
  const res = await session.conn.queryInternal(`DESCRIBE ${quoteIdent(sqlName)}`, { maxRows: 2000 })
  return describeToDesc(res.rows)
}

async function dropRelation(session: StudioSession, entry: Pick<StudioMountEntry, 'sqlName' | 'objectKind'>): Promise<void> {
  const kind = entry.objectKind === 'table' ? 'TABLE' : 'VIEW'
  try {
    await session.conn.execInternal(`DROP ${kind} IF EXISTS ${quoteIdent(entry.sqlName)}`)
  } catch {
    // 销毁清理阶段忽略 / Ignore during teardown
  }
}

// ---------------------------------------------------------------------------
// 挂载入口：按扩展名分派
// ---------------------------------------------------------------------------

export async function addWorkspaceMount(
  session: StudioSession,
  deps: MountRuntimeDeps,
  input: AddMountInput,
): Promise<{ mounts: CatalogExternalItem[]; warnings?: string[] }> {
  if (!input || typeof input.path !== 'string' || !input.path.trim()) {
    throw new StudioError('FILE_NOT_FOUND', '缺少文件路径', 400)
  }
  reserveNames(session, deps.reservedNames)
  const forbiddenRoots = deps.tmpRoot ? [deps.tmpRoot] : []
  const resolved = await resolveWorkspaceFile(input.workspaceRoot, input.path, { forbiddenRoots })
  const ext = resolved.ext
  if (ext === '.xls') {
    throw new StudioError('XLS_LEGACY_UNSUPPORTED', XLS_LEGACY_MESSAGE, 400)
  }
  if (!['.csv', '.tsv', '.parquet', '.geoparquet', '.json', '.ndjson', '.jsonl', '.xlsx', '.duckdb'].includes(ext)) {
    throw new StudioError('UNSUPPORTED_FILE_TYPE', `不支持的文件类型 ${ext || '(无扩展名)'}（支持 CSV/TSV/Parquet/GeoParquet/JSON/NDJSON/XLSX/DuckDB）`, 400)
  }
  await ensureReadable(resolved.realPath)
  if (ext === '.xlsx') return addXlsxMount(session, deps, input, resolved, ext)
  if (ext === '.duckdb') return addDuckDbMount(session, deps, input, resolved, ext)
  return addViewMount(session, deps, input, resolved, ext)
}

interface ResolvedInput {
  lexicalPath: string
  realPath: string
  relativePath: string
  size: number
  ext: string
}

function makeItemBase(session: StudioSession, extra: Partial<CatalogExternalItem> & Pick<CatalogExternalItem, 'name' | 'sqlName' | 'fileKind' | 'filePath'>): CatalogExternalItem {
  const id = `m${++session.mountSeq}`
  return {
    id,
    source: 'external',
    mountRef: quoteIdent(extra.sqlName),
    status: 'ready',
    columns: [],
    spatial: false,
    tags: [],
    ...extra,
  } as CatalogExternalItem
}

function checkMountLimit(session: StudioSession, adding: number): void {
  if (session.mounts.size + adding > STUDIO_MAX_MOUNTS) {
    throw new StudioError('MOUNT_LIMIT_REACHED', `外部挂载数量已达上限（${STUDIO_MAX_MOUNTS} 项），请先移除部分挂载`, 409)
  }
}

async function addViewMount(
  session: StudioSession,
  deps: MountRuntimeDeps,
  input: AddMountInput,
  resolved: ResolvedInput,
  ext: string,
): Promise<{ mounts: CatalogExternalItem[]; warnings?: string[] }> {
  checkMountLimit(session, 1)
  const warnings: string[] = []
  const fileBase = baseNameNoExt(resolved.realPath)
  const sqlName = allocateSqlName(session.usedNames, fileBase, 'ext')
  const lit = sqlStringLit(resolved.realPath)
  let fileKind: CatalogExternalItem['fileKind'] = 'csv'
  let sourceSql: string
  let fallbackSql: string | null = null
  let tags: string[] = []

  switch (ext) {
    case '.csv':
      fileKind = 'csv'
      sourceSql = `read_csv_auto(${lit}, header=true, auto_detect=true, sample_size=-1, union_by_name=true)`
      tags = ['CSV']
      break
    case '.tsv':
      fileKind = 'csv'
      sourceSql = `read_csv_auto(${lit}, header=true, auto_detect=true, sample_size=-1, union_by_name=true)`
      tags = ['CSV', 'TSV']
      break
    case '.parquet':
      fileKind = 'parquet'
      sourceSql = `read_parquet(${lit})`
      tags = ['Parquet']
      break
    case '.geoparquet': {
      fileKind = 'geoparquet'
      const spatial = await deps.ensureSpatial().catch(() => false)
      if (spatial) {
        sourceSql = `ST_Read(${lit})`
        fallbackSql = `read_parquet(${lit})`
        await session.conn.loadSpatial().catch(() => false)
      } else {
        sourceSql = `read_parquet(${lit})`
        warnings.push('空间扩展不可用，GeoParquet 以普通 Parquet 方式读取（几何列为 WKB）')
      }
      tags = ['GeoParquet']
      break
    }
    case '.json':
      fileKind = 'json'
      sourceSql = `read_json_auto(${lit})`
      tags = ['JSON']
      break
    case '.ndjson':
    case '.jsonl':
      fileKind = 'ndjson'
      sourceSql = `read_ndjson_auto(${lit})`
      fallbackSql = `read_json_auto(${lit})`
      tags = ['NDJSON']
      break
    default:
      releaseSqlName(session.usedNames, sqlName)
      throw new StudioError('UNSUPPORTED_FILE_TYPE', `不支持的文件类型 ${ext}`, 400)
  }

  let desc: Array<{ name: string; type: string }> | null = null
  let usedSource = sourceSql
  let lastErr: unknown = null
  for (const candidate of fallbackSql ? [sourceSql, fallbackSql] : [sourceSql]) {
    try {
      await createTempView(session, sqlName, candidate)
      desc = await describeRelation(session, sqlName)
      usedSource = candidate
      lastErr = null
      break
    } catch (err) {
      lastErr = err
      if (candidate !== fallbackSql) {
        // 尝试下一个候选 / Try next candidate
        continue
      }
    }
  }
  if (!desc) {
    releaseSqlName(session.usedNames, sqlName)
    try { await session.conn.execInternal(`DROP VIEW IF EXISTS ${quoteIdent(sqlName)}`) } catch { /* ignore */ }
    const msg = lastErr instanceof Error ? lastErr.message : String(lastErr)
    throw new StudioError('FILE_READ_FAILED', `读取文件失败：${msg.slice(0, 300)}`, 400)
  }
  if (usedSource !== sourceSql) warnings.push('已回退到兼容的读取方式')
  if (desc.length === 0) {
    await session.conn.execInternal(`DROP VIEW IF EXISTS ${quoteIdent(sqlName)}`).catch(() => {})
    releaseSqlName(session.usedNames, sqlName)
    throw new StudioError('FILE_READ_FAILED', '文件没有可读取的列', 400)
  }
  const meta = buildColumnMeta(desc)
  let rowCount: number | undefined
  if (fileKind === 'parquet' || fileKind === 'geoparquet') {
    try {
      const cnt = await session.conn.queryInternal(`SELECT COUNT(*) AS c FROM ${quoteIdent(sqlName)}`, { maxRows: 1, timeoutMs: 8000 })
      const c = cnt.rows[0]?.[0]
      if (typeof c === 'string' && /^\d+$/.test(c)) rowCount = Number(c)
      else if (typeof c === 'number') rowCount = c
    } catch { /* 行数统计失败不影响挂载 / Counting failure is non-fatal */ }
  }
  const item = makeItemBase(session, {
    name: basename(resolved.realPath),
    sqlName,
    fileKind,
    filePath: resolved.relativePath,
    rowCount,
    columns: meta.columns,
    spatial: meta.spatial,
    tags,
    ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
  })
  session.mounts.set(item.id, {
    id: item.id,
    sqlName,
    objectKind: 'view',
    item,
    createdAt: deps.now(),
    ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
  })
  return { mounts: [item], ...(warnings.length > 0 ? { warnings } : {}) }
}

// ---------------------------------------------------------------------------
// XLSX → 会话 TEMP TABLE
// ---------------------------------------------------------------------------

function normalizeXlsxHeaders(rawHeaders: string[], rows: Array<Record<string, unknown>>): { headers: string[]; keys: string[] } {
  const keys: string[] = []
  const firstRowKeys = rows.length > 0 && rows[0] ? Object.keys(rows[0]) : []
  const raw = rawHeaders.length > 0 ? rawHeaders : firstRowKeys
  const seen = new Map<string, number>()
  const headers: string[] = []
  for (let i = 0; i < raw.length; i++) {
    let name = String(raw[i] ?? '').trim()
    if (!name) name = `col_${i + 1}`
    const lower = name.toLowerCase()
    const count = seen.get(lower) ?? 0
    seen.set(lower, count + 1)
    if (count > 0) name = `${name}_${count + 1}`
    let candidate = name
    let bump = 2
    while (headers.some((h) => h.toLowerCase() === candidate.toLowerCase())) {
      candidate = `${name}_${bump++}`
    }
    headers.push(candidate)
    keys.push(raw[i] ?? name)
  }
  return { headers, keys }
}

type XlsxColumnType = 'BIGINT' | 'DOUBLE' | 'BOOLEAN' | 'VARCHAR'

function inferXlsxColumnTypes(
  headers: string[],
  keys: string[],
  rows: Array<Record<string, unknown>>,
): { types: XlsxColumnType[]; matrix: unknown[][] } {
  const n = headers.length
  const allNumber = new Array<boolean>(n).fill(true)
  const allInteger = new Array<boolean>(n).fill(true)
  const allBoolean = new Array<boolean>(n).fill(true)
  const hasValue = new Array<boolean>(n).fill(false)
  const matrix: unknown[][] = []
  for (const row of rows) {
    const out = new Array<unknown>(n)
    for (let i = 0; i < n; i++) {
      const raw = row[keys[i]!]
      let v: unknown = raw === undefined ? null : raw
      if (v === null || v === '') {
        out[i] = null
        continue
      }
      hasValue[i] = true
      if (typeof v === 'number') {
        if (!Number.isFinite(v)) {
          allNumber[i] = false
          allInteger[i] = false
          allBoolean[i] = false
          v = String(raw)
        } else {
          allBoolean[i] = false
          if (!Number.isInteger(v)) allInteger[i] = false
        }
      } else if (typeof v === 'boolean') {
        allNumber[i] = false
        allInteger[i] = false
      } else {
        allNumber[i] = false
        allInteger[i] = false
        allBoolean[i] = false
        v = typeof v === 'string' ? v : JSON.stringify(v)
      }
      out[i] = v
    }
    matrix.push(out)
  }
  const types: XlsxColumnType[] = []
  for (let i = 0; i < n; i++) {
    if (!hasValue[i]) types.push('VARCHAR')
    else if (allNumber[i]) types.push(allInteger[i] ? 'BIGINT' : 'DOUBLE')
    else if (allBoolean[i]) types.push('BOOLEAN')
    else types.push('VARCHAR')
  }
  return { types, matrix }
}

async function addXlsxMount(
  session: StudioSession,
  deps: MountRuntimeDeps,
  input: AddMountInput,
  resolved: ResolvedInput,
  _ext: string,
): Promise<{ mounts: CatalogExternalItem[]; warnings?: string[] }> {
  if (resolved.size > STUDIO_MAX_XLSX_BYTES) {
    throw new StudioError('FILE_TOO_LARGE', `Excel 文件超过 ${Math.round(STUDIO_MAX_XLSX_BYTES / 1024 / 1024)}MB 上限`, 400)
  }
  checkMountLimit(session, 1)
  let buf: Buffer
  try {
    buf = await readFile(resolved.realPath)
  } catch (err) {
    throw new StudioError('FILE_READ_FAILED', `读取 Excel 文件失败：${err instanceof Error ? err.message : String(err)}`, 400)
  }
  if (isOle2(buf) || resolved.ext === '.xls') {
    throw new StudioError('XLS_LEGACY_UNSUPPORTED', XLS_LEGACY_MESSAGE, 400)
  }
  if (buf.byteLength > STUDIO_MAX_XLSX_BYTES) {
    throw new StudioError('FILE_TOO_LARGE', `Excel 文件超过 ${Math.round(STUDIO_MAX_XLSX_BYTES / 1024 / 1024)}MB 上限`, 400)
  }
  let workbook
  try {
    workbook = parseXlsxBuffer(buf, input.sheet ? { sheet: input.sheet } : {})
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/超出范围|找不到|未找到|not found/i.test(msg)) {
      throw new StudioError('SHEET_NOT_FOUND', `未找到指定工作表：${msg}`, 400)
    }
    throw new StudioError('FILE_READ_FAILED', `解析 Excel 失败：${msg.slice(0, 300)}`, 400)
  }
  const sheet = workbook.selected
  const warnings: string[] = []
  let rows = sheet.rows
  if (rows.length > STUDIO_MAX_XLSX_ROWS) {
    rows = rows.slice(0, STUDIO_MAX_XLSX_ROWS)
    warnings.push(`工作表超过 ${STUDIO_MAX_XLSX_ROWS.toLocaleString('en-US')} 行上限，已截断`)
  }
  const { headers, keys } = normalizeXlsxHeaders(sheet.headers ?? [], rows)
  if (headers.length === 0) {
    throw new StudioError('FILE_READ_FAILED', 'Excel 工作表为空或缺少表头', 400)
  }
  const { types, matrix } = inferXlsxColumnTypes(headers, keys, rows)
  const fileBase = baseNameNoExt(resolved.realPath)
  const sqlName = allocateSqlName(session.usedNames, workbook.sheets.length > 1 ? `${fileBase}_${sheet.name}` : fileBase, 'xlsx')
  try {
    const defs = headers.map((h, i) => `${quoteIdent(h)} ${types[i]}`).join(', ')
    await session.conn.execInternal(`DROP TABLE IF EXISTS ${quoteIdent(sqlName)}`)
    await session.conn.execInternal(`CREATE TEMP TABLE ${quoteIdent(sqlName)} (${defs})`)
    const width = headers.length
    const perBatch = Math.max(1, Math.floor(4000 / width))
    for (let start = 0; start < matrix.length; start += perBatch) {
      const chunk = matrix.slice(start, start + perBatch)
      if (chunk.length === 0) break
      const placeholders = chunk.map(() => `(${Array.from({ length: width }, () => '?').join(', ')})`).join(', ')
      const params: unknown[] = []
      for (const row of chunk) for (let i = 0; i < width; i++) params.push(row[i] ?? null)
      await session.conn.execInternal(`INSERT INTO ${quoteIdent(sqlName)} VALUES ${placeholders}`, params)
    }
  } catch (err) {
    try { await session.conn.execInternal(`DROP TABLE IF EXISTS ${quoteIdent(sqlName)}`) } catch { /* ignore */ }
    releaseSqlName(session.usedNames, sqlName)
    const msg = err instanceof Error ? err.message : String(err)
    throw new StudioError('FILE_READ_FAILED', `写入 Excel 数据失败：${msg.slice(0, 300)}`, 400)
  }
  const desc = await describeRelation(session, sqlName)
  const meta = buildColumnMeta(desc)
  const sheetCount = workbook.sheets.length
  const displayName = sheetCount > 1 ? `${basename(resolved.realPath)} · ${sheet.name}` : basename(resolved.realPath)
  const item = makeItemBase(session, {
    name: displayName,
    sqlName,
    fileKind: 'xlsx',
    filePath: resolved.relativePath,
    sheet: sheet.name,
    rowCount: matrix.length,
    columns: meta.columns,
    spatial: meta.spatial,
    tags: ['Excel'],
    ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
  })
  session.mounts.set(item.id, {
    id: item.id,
    sqlName,
    objectKind: 'table',
    item,
    createdAt: deps.now(),
    ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
  })
  return { mounts: [item], ...(warnings.length > 0 ? { warnings } : {}) }
}

// ---------------------------------------------------------------------------
// DuckDB 只读 ATTACH（路径 → 别名 → 引用计数）
// ---------------------------------------------------------------------------

async function addDuckDbMount(
  session: StudioSession,
  deps: MountRuntimeDeps,
  _input: AddMountInput,
  resolved: ResolvedInput,
  _ext: string,
): Promise<{ mounts: CatalogExternalItem[]; warnings?: string[] }> {
  if (resolved.size > STUDIO_MAX_DUCKDB_BYTES) {
    throw new StudioError('FILE_TOO_LARGE', 'DuckDB 文件过大（上限 4GB）', 400)
  }
  const reg = registryFor(deps.engine)
  const existing = reg.get(resolved.realPath)
  const attachedDb = await readAttachedDatabases(session)
  let record: AttachRecord
  let attachedNow = false
  let alias: string

  if (existing) {
    record = existing
    alias = existing.alias
    if (!attachedDb.has(alias)) {
      // 注册表残留但实例已无该 catalog：重新 ATTACH
      await attachDuckDb(session, resolved.realPath, alias)
      attachedNow = true
    }
  } else {
    alias = attachAliasFor(resolved.realPath, 0)
    if (attachedDb.has(alias)) {
      const existingPath = attachedDb.get(alias) ?? ''
      if (existingPath && existingPath.replace(/\\/g, '/') === resolved.realPath.replace(/\\/g, '/')) {
        // 同一文件已由别名挂接（例如外部手工 ATTACH）：直接复用
      } else {
        let salt = 1
        while (attachedDb.has(attachAliasFor(resolved.realPath, salt))) salt++
        alias = attachAliasFor(resolved.realPath, salt)
      }
    }
    if (!attachedDb.has(alias)) {
      await attachDuckDb(session, resolved.realPath, alias)
      attachedNow = true
    }
    record = { alias, path: resolved.realPath, refs: new Set() }
    reg.set(resolved.realPath, record)
  }

  let createdMounts: StudioMountEntry[] = []
  let createdNames: string[] = []
  let sessionRefAdded = false
  const releaseAttach = async (): Promise<void> => {
    if (!sessionRefAdded) return
    sessionRefAdded = false
    record.refs.delete(deps.sessionId)
    if (record.refs.size === 0) {
      reg.delete(resolved.realPath)
      await detachBestEffort(session, deps.engine, alias)
    }
  }

  try {
    const q = await session.conn.queryInternal(
      `SELECT table_schema, table_name FROM information_schema.tables WHERE table_catalog = '${alias.replace(/'/g, "''")}' AND table_schema NOT IN ('information_schema', 'pg_catalog') ORDER BY table_schema, table_name`,
      { maxRows: 500, timeoutMs: 15_000 },
    )
    const tables: Array<{ schema: string; table: string }> = []
    for (const row of q.rows) {
      const schema = typeof row[0] === 'string' ? row[0] : ''
      const table = typeof row[1] === 'string' ? row[1] : ''
      if (schema && table) tables.push({ schema, table })
    }
    if (tables.length === 0) {
      throw new StudioError('FILE_READ_FAILED', 'DuckDB 文件中没有可查询的表', 400)
    }
    checkMountLimit(session, tables.length)
    // 估算行数（duckdb_tables().estimated_size）
    const estMap = new Map<string, number>()
    try {
      const est = await session.conn.queryInternal(
        `SELECT schema_name, table_name, estimated_size FROM duckdb_tables() WHERE database_name = '${alias.replace(/'/g, "''")}'`,
        { maxRows: 1000, timeoutMs: 10_000 },
      )
      for (const row of est.rows) {
        const s = typeof row[0] === 'string' ? row[0] : ''
        const t = typeof row[1] === 'string' ? row[1] : ''
        const raw = row[2]
        const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN
        if (s && t && Number.isFinite(n)) estMap.set(`${s}.${t}`, n)
      }
    } catch { /* 估算失败忽略 / ignore */ }
    record.refs.add(deps.sessionId)
    sessionRefAdded = true
    const fileBase = baseNameNoExt(resolved.realPath)
    const multi = tables.length > 1
    for (const t of tables) {
      const base = multi ? `${fileBase}_${t.table}` : fileBase
      const sqlName = allocateSqlName(session.usedNames, base, 'ext')
      createdNames.push(sqlName)
      try {
        await createTempView(session, sqlName, `${quoteIdent(alias)}.${quoteIdent(t.schema)}.${quoteIdent(t.table)}`)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        throw new StudioError('FILE_READ_FAILED', `读取 DuckDB 表 ${t.schema}.${t.table} 失败：${msg.slice(0, 200)}`, 400)
      }
      const desc = await describeRelation(session, sqlName)
      const meta = buildColumnMeta(desc)
      const item = makeItemBase(session, {
        name: multi ? `${basename(resolved.realPath)} · ${t.table}` : basename(resolved.realPath),
        sqlName,
        fileKind: 'duckdb-table',
        filePath: resolved.relativePath,
        duckdbSourceId: alias,
        duckdbSchema: t.schema,
        duckdbTable: t.table,
        rowCount: estMap.get(`${t.schema}.${t.table}`),
        columns: meta.columns,
        spatial: meta.spatial,
        tags: ['DuckDB表'],
      })
      const entry: StudioMountEntry = {
        id: item.id,
        sqlName,
        objectKind: 'view',
        item,
        attachAlias: alias,
        attachPath: resolved.realPath,
        createdAt: deps.now(),
      }
      session.mounts.set(item.id, entry)
      createdMounts.push(entry)
    }
  } catch (err) {
    // 回滚：删除已建视图、释放名称与 ATTACH 引用
    for (const entry of createdMounts) {
      await dropRelation(session, entry)
      session.mounts.delete(entry.id)
    }
    for (const n of createdNames) releaseSqlName(session.usedNames, n)
    if (sessionRefAdded) {
      await releaseAttach()
    } else {
      if (record.refs.size === 0 && reg.get(resolved.realPath) === record) reg.delete(resolved.realPath)
      if (attachedNow && record.refs.size === 0) {
        await detachBestEffort(session, deps.engine, alias)
      }
    }
    if (err instanceof StudioError) throw err
    const msg = err instanceof Error ? err.message : String(err)
    throw new StudioError('FILE_READ_FAILED', `挂载 DuckDB 文件失败：${msg.slice(0, 300)}`, 400)
  }
  return { mounts: createdMounts.map((m) => m.item) }
}

async function attachDuckDb(session: StudioSession, realPath: string, alias: string): Promise<void> {
  try {
    await session.conn.execInternal(`ATTACH ${sqlStringLit(realPath)} AS ${quoteIdent(alias)} (READ_ONLY)`)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new StudioError('FILE_READ_FAILED', `只读附加 DuckDB 文件失败：${msg.slice(0, 300)}`, 400)
  }
}

async function detachBestEffort(session: StudioSession, engine: DuckDbEngine, alias: string): Promise<void> {
  const stmts = [`DETACH DATABASE IF EXISTS ${quoteIdent(alias)}`, `DETACH ${quoteIdent(alias)}`]
  for (const stmt of stmts) {
    try {
      await session.conn.execInternal(stmt)
      return
    } catch { /* 尝试下一种语法 / try next syntax */ }
  }
  try {
    await engine.exec(stmts[0]!)
  } catch { /* 已断开则忽略 / ignore if already detached */ }
}

// ---------------------------------------------------------------------------
// 移除 / 刷新
// ---------------------------------------------------------------------------

export async function removeMountEntry(
  session: StudioSession,
  deps: Pick<MountRuntimeDeps, 'engine'>,
  mountId: string,
): Promise<boolean> {
  const entry = session.mounts.get(mountId)
  if (!entry) return false
  await dropRelation(session, entry)
  session.mounts.delete(mountId)
  releaseSqlName(session.usedNames, entry.sqlName)
  if (entry.attachAlias) {
    const stillInSession = [...session.mounts.values()].some((m) => m.attachAlias === entry.attachAlias)
    if (!stillInSession) {
      const reg = registryFor(deps.engine)
      const record = entry.attachPath ? reg.get(entry.attachPath) : undefined
      if (record) {
        record.refs.delete(session.id)
        if (record.refs.size === 0 && entry.attachPath) {
          reg.delete(entry.attachPath)
          await detachBestEffort(session, deps.engine, entry.attachAlias)
        }
      } else {
        // 注册表缺失（异常恢复）：仅当实例中确无其他 session 引用时保守尝试 DETACH
        await detachBestEffort(session, deps.engine, entry.attachAlias)
      }
    }
  }
  return true
}

export async function refreshMountEntry(
  session: StudioSession,
  deps: MountRuntimeDeps,
  mountId: string,
  workspaceRoot: string,
): Promise<CatalogExternalItem> {
  const entry = session.mounts.get(mountId)
  if (!entry) throw new StudioError('MOUNT_NOT_FOUND', '挂载不存在', 404)
  if (entry.item.fileKind === 'duckdb-table') {
    // 仅重新校验文件仍存在并可读 / Only re-validate file existence/readability
    await resolveWorkspaceFile(workspaceRoot, entry.item.filePath, { forbiddenRoots: deps.tmpRoot ? [deps.tmpRoot] : [] })
    return entry.item
  }
  if (entry.item.fileKind === 'xlsx') {
    const sheet = entry.item.sheet
    await removeMountEntry(session, deps, mountId)
    const res = await addWorkspaceMount(session, deps, { workspaceRoot, path: entry.item.filePath, sheet })
    return res.mounts[0]!
  }
  // 视图类：重新校验文件并重建视图 + 列元数据
  await resolveWorkspaceFile(workspaceRoot, entry.item.filePath, { forbiddenRoots: deps.tmpRoot ? [deps.tmpRoot] : [] })
  await dropRelation(session, entry)
  session.mounts.delete(mountId)
  releaseSqlName(session.usedNames, entry.sqlName)
  const res = await addWorkspaceMount(session, deps, { workspaceRoot, path: entry.item.filePath })
  return res.mounts[0]!
}

/** 会话销毁：释放全部挂载（DROP TEMP 对象 + 释放 ATTACH 引用，必要时 DETACH）。不触碰原文件。 */
export async function releaseAllMounts(session: StudioSession, engine: DuckDbEngine): Promise<void> {
  const aliases = new Map<string, { alias: string; path?: string }>()
  for (const entry of session.mounts.values()) {
    await dropRelation(session, entry)
    releaseSqlName(session.usedNames, entry.sqlName)
    if (entry.attachAlias) aliases.set(`${entry.attachAlias}|${entry.attachPath ?? ''}`, { alias: entry.attachAlias, path: entry.attachPath })
  }
  session.mounts.clear()
  const reg = registryFor(engine)
  for (const info of aliases.values()) {
    let shouldDetach = false
    if (info.path && reg.has(info.path)) {
      const record = reg.get(info.path)!
      record.refs.delete(session.id)
      if (record.refs.size === 0) {
        reg.delete(info.path)
        shouldDetach = true
      }
    } else {
      // 无注册表记录（异常路径）：保守 DETACH
      shouldDetach = true
    }
    if (shouldDetach) await detachBestEffort(session, engine, info.alias)
  }
}

/** 诊断/测试：当前引擎注册表中的 ATTACH 引用快照。 / Diagnostic/test snapshot of the attach registry for an engine. */
export function getAttachRegistrySnapshot(engine: object): Array<{ path: string; alias: string; refs: string[] }> {
  const map = attachRegistry.get(engine)
  if (!map) return []
  return [...map.entries()].map(([path, rec]) => ({ path, alias: rec.alias, refs: [...rec.refs] }))
}

/** 测试辅助：清理引擎注册表（不执行 DETACH）。 / Test helper to clear the registry without DETACH. */
export function clearAttachRegistryForTest(engine: object): void {
  attachRegistry.delete(engine)
}
