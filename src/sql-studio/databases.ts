import { access, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { DuckDbEngine } from '../duckdb/engine.js'
import { quoteIdent } from '../duckdb/geometry.js'
import { StudioError } from './errors.js'
import { databaseKindForExt, resolveWorkspaceFile, resolveWorkspaceOutputFile } from './fs-browse.js'
import { listMemorySnapshot } from './catalog.js'
import { STUDIO_MAX_ATTACHED_DATABASES, STUDIO_MAX_DUCKDB_BYTES, STUDIO_MAX_ATTACHED_TABLES } from './limits.js'
import { allocateSqlName, buildColumnMeta, releaseSqlName, slugifySqlName } from './naming.js'
import type {
  CatalogAttachedDatabase,
  CatalogAttachedTable,
  ColumnMeta,
  StudioAttachedDatabaseEntry,
  StudioSaveDatabaseResult,
  StudioSession,
} from './types.js'

const SQLITE_MAGIC = 'SQLite format 3\0'

export interface DatabaseRuntimeDeps {
  engine: DuckDbEngine
  ensureSqlite: () => Promise<boolean>
  now: () => number
  sessionId: string
  tmpRoot?: string
}

export interface AttachDatabaseInput {
  workspaceRoot: string
  path: string
}

export interface AttachDatabaseOutcome {
  entry: StudioAttachedDatabaseEntry
  existing: boolean
  warnings: string[]
}

function sqlStringLit(p: string): string {
  return `'${p.replace(/\\/g, '/').replace(/'/g, "''")}'`
}

function baseNameNoExt(p: string): string {
  const b = basename(p)
  const e = extname(b)
  return e ? b.slice(0, -e.length) : b
}

async function ensureReadable(realPath: string): Promise<void> {
  try {
    await access(realPath, fsConstants.R_OK)
  } catch {
    throw new StudioError('FILE_READ_FAILED', '文件不可读（权限不足）', 400)
  }
}

async function detectDatabaseKind(realPath: string, ext: string): Promise<'duckdb' | 'sqlite'> {
  if (ext === '.db') {
    try {
      const fh = await open(realPath, 'r')
      try {
        const buf = Buffer.alloc(16)
        await fh.read(buf, 0, 16, 0)
        return buf.toString('latin1') === SQLITE_MAGIC ? 'sqlite' : 'duckdb'
      } finally {
        await fh.close()
      }
    } catch {
      return 'sqlite'
    }
  }
  return databaseKindForExt(ext) ?? 'duckdb'
}

export function toCatalogAttachedDatabase(entry: StudioAttachedDatabaseEntry): CatalogAttachedDatabase {
  return {
    id: entry.id,
    alias: entry.alias,
    name: entry.name,
    kind: entry.kind,
    filePath: entry.filePath,
    readOnly: true,
    status: entry.status,
    ...(entry.error ? { error: entry.error } : {}),
    tables: entry.tables,
    createdAt: entry.createdAt,
  }
}

export function listCatalogAttachedDatabases(session: StudioSession): CatalogAttachedDatabase[] {
  return [...session.databases.values()]
    .sort((a, b) => a.createdAt - b.createdAt || a.alias.localeCompare(b.alias))
    .map(toCatalogAttachedDatabase)
}

function reserveAliasName(session: StudioSession, alias: string): void {
  session.usedNames.add(alias.toLowerCase())
}

function allocateDatabaseAlias(session: StudioSession, fileBase: string): string {
  const used = new Set<string>(['memory', 'temp', 'system'])
  for (const n of session.usedNames) used.add(n.toLowerCase())
  for (const d of session.databases.values()) used.add(d.alias.toLowerCase())
  let seed = slugifySqlName(fileBase)
  // 数字开头的文件名（如 2026-10-05.duckdb）用 db_ 前缀，而不是通用表名 t_ 前缀。 / Numeric filenames use a db_ prefix instead of the generic table t_ prefix.
  if (!seed) seed = 'db'
  else if (/^[0-9]/.test(fileBase.trim())) seed = seed.startsWith('t_') ? `db_${seed.slice(2)}` : `db_${seed}`
  const alias = allocateSqlName(used, seed, 'db')
  session.usedNames.add(alias.toLowerCase())
  return alias
}

async function readDatabaseMetadata(
  session: StudioSession,
  alias: string,
): Promise<{ tables: CatalogAttachedTable[]; warnings: string[] }> {
  const warnings: string[] = []
  const res = await session.conn.queryInternal(
    `SELECT table_schema, table_name FROM information_schema.tables WHERE table_catalog = ${sqlStringLit(alias)} AND table_schema NOT IN ('information_schema', 'pg_catalog') ORDER BY table_schema, table_name`,
    { maxRows: STUDIO_MAX_ATTACHED_TABLES + 1, timeoutMs: 15_000 },
  )
  const rows = res.rows.slice(0, STUDIO_MAX_ATTACHED_TABLES)
  if (res.rows.length > STUDIO_MAX_ATTACHED_TABLES) {
    warnings.push(`数据库表数量超过 ${STUDIO_MAX_ATTACHED_TABLES}，仅显示前 ${STUDIO_MAX_ATTACHED_TABLES} 个`)
  }
  const tables: CatalogAttachedTable[] = []
  for (const row of rows) {
    const schema = typeof row[0] === 'string' ? row[0] : ''
    const table = typeof row[1] === 'string' ? row[1] : ''
    if (!schema || !table) continue
    let columns: ColumnMeta[] = []
    let spatial = false
    try {
      const desc = await session.conn.queryInternal(
        `DESCRIBE ${quoteIdent(alias)}.${quoteIdent(schema)}.${quoteIdent(table)}`,
        { maxRows: 2000, timeoutMs: 10_000 },
      )
      const meta = buildColumnMeta(desc.rows.map((r) => ({
        name: String(r[0] ?? ''),
        type: String(r[1] ?? ''),
      })))
      columns = meta.columns
      spatial = meta.spatial
    } catch { /* 单表元数据失败不阻塞附加 / Ignore per-table metadata failure */ }
    tables.push({
      name: table,
      schema,
      sqlName: schema === 'main' ? `${alias}.${table}` : `${alias}.${schema}.${table}`,
      columns,
      spatial,
    })
  }
  if (tables.length === 0) warnings.push('数据库中暂无可查询的表或视图')
  return { tables, warnings }
}

async function detachAliasBestEffort(session: StudioSession, alias: string): Promise<void> {
  const stmts = [
    `DETACH DATABASE IF EXISTS ${quoteIdent(alias)}`,
    `DETACH ${quoteIdent(alias)}`,
  ]
  for (const stmt of stmts) {
    try {
      await session.conn.execInternal(stmt)
      return
    } catch { /* try next syntax */ }
  }
}

/**
 * 只读附加工作区内的 DuckDB / SQLite 数据库。
 * Read-only attach of a workspace DuckDB / SQLite database file.
 */
export async function attachWorkspaceDatabase(
  session: StudioSession,
  deps: DatabaseRuntimeDeps,
  input: AttachDatabaseInput,
  opts: { alias?: string } = {},
): Promise<AttachDatabaseOutcome> {
  if (!input || typeof input.path !== 'string' || !input.path.trim()) {
    throw new StudioError('FILE_NOT_FOUND', '缺少数据库文件路径', 400)
  }
  const forbiddenRoots = deps.tmpRoot ? [deps.tmpRoot] : []
  const resolved = await resolveWorkspaceFile(input.workspaceRoot, input.path, { forbiddenRoots })
  const kindForExt = databaseKindForExt(resolved.ext)
  if (!kindForExt) {
    throw new StudioError(
      'UNSUPPORTED_FILE_TYPE',
      `不支持的数据库文件类型 ${resolved.ext || '(无扩展名)'}（仅支持 DuckDB .duckdb/.ddb 与 SQLite .sqlite/.sqlite3/.db）`,
      400,
    )
  }
  if (resolved.size > STUDIO_MAX_DUCKDB_BYTES) {
    throw new StudioError('FILE_TOO_LARGE', '数据库文件过大（上限 4GB）', 400)
  }
  await ensureReadable(resolved.realPath)
  const existing = [...session.databases.values()].find((d) => d.status === 'ready' && d.realPath === resolved.realPath)
  if (existing) {
    return { entry: existing, existing: true, warnings: [] }
  }
  if (session.databases.size >= STUDIO_MAX_ATTACHED_DATABASES) {
    throw new StudioError('DATABASE_LIMIT_REACHED', `附加数据库数量已达上限（${STUDIO_MAX_ATTACHED_DATABASES} 个），请先移除部分数据库`, 409)
  }
  const kind = await detectDatabaseKind(resolved.realPath, resolved.ext)
  if (kind === 'sqlite') {
    const ok = await deps.ensureSqlite().catch(() => false)
    if (!ok) {
      throw new StudioError(
        'SQLITE_EXTENSION_UNAVAILABLE',
        'SQLite 数据库支持需要 DuckDB sqlite 扩展（首次使用需联网安装或配置离线扩展）',
        400,
      )
    }
  }
  let alias: string
  if (opts.alias) {
    const wanted = slugifySqlName(opts.alias)
    if (!wanted || wanted !== opts.alias.toLowerCase()) {
      throw new StudioError('INVALID_ALIAS', '数据库别名不合法', 400)
    }
    if (['memory', 'temp', 'system'].includes(wanted) || session.databases.has(wanted) || session.usedNames.has(wanted)) {
      throw new StudioError('DATABASE_ALIAS_CONFLICT', `数据库别名 "${wanted}" 已被占用`, 409)
    }
    alias = wanted
    reserveAliasName(session, alias)
  } else {
    alias = allocateDatabaseAlias(session, baseNameNoExt(resolved.realPath))
  }

  const attached = kind === 'sqlite'
    ? `ATTACH ${sqlStringLit(resolved.realPath)} AS ${quoteIdent(alias)} (TYPE SQLITE, READ_ONLY)`
    : `ATTACH ${sqlStringLit(resolved.realPath)} AS ${quoteIdent(alias)} (READ_ONLY)`
  let attachedNow = false
  try {
    await session.conn.execInternal(attached, undefined, 30_000)
    attachedNow = true
    const { tables, warnings } = await readDatabaseMetadata(session, alias)
    const entry: StudioAttachedDatabaseEntry = {
      id: alias,
      alias,
      name: basename(resolved.realPath),
      kind,
      filePath: resolved.relativePath,
      realPath: resolved.realPath,
      readOnly: true,
      status: 'ready',
      tables,
      createdAt: deps.now(),
    }
    // 清理同路径的失败占位记录（例如上次启动文件缺失，本次重新附加成功）。 / Clear failed placeholder entries for the same path after a successful re-attach.
    for (const [id, existingEntry] of session.databases) {
      if (existingEntry.status === 'error' && existingEntry.filePath === resolved.relativePath) {
        session.databases.delete(id)
        releaseSqlName(session.usedNames, existingEntry.alias)
      }
    }
    session.databases.set(entry.id, entry)
    return { entry, existing: false, warnings }
  } catch (err) {
    if (attachedNow) {
      try { await detachAliasBestEffort(session, alias) } catch { /* ignore */ }
    }
    releaseSqlName(session.usedNames, alias)
    if (err instanceof StudioError) throw err
    const msg = err instanceof Error ? err.message : String(err)
    throw new StudioError(
      'FILE_READ_FAILED',
      `只读附加 ${kind === 'sqlite' ? 'SQLite' : 'DuckDB'} 数据库失败：${msg.slice(0, 300)}`,
      400,
    )
  }
}

/** 分离并移除已附加数据库（不触碰原文件）。 / Detach and remove an attached database (never touches the source file). */
export async function detachWorkspaceDatabase(session: StudioSession, aliasOrId: string): Promise<StudioAttachedDatabaseEntry> {
  const raw = typeof aliasOrId === 'string' ? aliasOrId.trim() : ''
  const entry = [...session.databases.values()].find((d) => d.alias === raw || d.id === raw)
    ?? [...session.databases.values()].find((d) => d.alias.toLowerCase() === raw.toLowerCase())
  if (!entry) throw new StudioError('DATABASE_NOT_FOUND', `未找到已附加数据库 "${raw}"`, 404)
  if (entry.status === 'ready') {
    try {
      await session.conn.execInternal(`DETACH DATABASE IF EXISTS ${quoteIdent(entry.alias)}`, undefined, 15_000)
    } catch {
      try {
        await session.conn.execInternal(`DETACH ${quoteIdent(entry.alias)}`, undefined, 15_000)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        throw new StudioError('FILE_READ_FAILED', `分离数据库 "${entry.alias}" 失败：${msg.slice(0, 240)}`, 400)
      }
    }
  }
  session.databases.delete(entry.id)
  releaseSqlName(session.usedNames, entry.alias)
  return entry
}

/** 刷新已附加数据库的表/列元数据。 / Refresh table/column metadata of an attached database. */
export async function refreshWorkspaceDatabase(
  session: StudioSession,
  aliasOrId: string,
): Promise<{ entry: StudioAttachedDatabaseEntry; warnings: string[] }> {
  const raw = typeof aliasOrId === 'string' ? aliasOrId.trim() : ''
  const entry = [...session.databases.values()].find((d) => d.alias === raw || d.id === raw)
  if (!entry) throw new StudioError('DATABASE_NOT_FOUND', `未找到已附加数据库 "${raw}"`, 404)
  if (entry.status !== 'ready') {
    throw new StudioError('DATABASE_NOT_ATTACHED', entry.error || `数据库 "${entry.alias}" 当前未附加`, 400)
  }
  const dbs = await session.conn.queryInternal('SELECT database_name FROM duckdb_databases()', { maxRows: 200, timeoutMs: 10_000 })
  const present = dbs.rows.some((r) => typeof r[0] === 'string' && r[0].toLowerCase() === entry.alias.toLowerCase())
  if (!present) throw new StudioError('DATABASE_NOT_ATTACHED', `数据库 "${entry.alias}" 连接已失效，请移除后重新附加`, 400)
  const { tables, warnings } = await readDatabaseMetadata(session, entry.alias)
  entry.tables = tables
  entry.error = undefined
  return { entry, warnings }
}

/**
 * 将当前主库（memory 内存库）物化导出为工作区内的 .duckdb 文件。
 * Materialize the current main (`memory`) database into a workspace `.duckdb` file.
 */
export async function saveMemoryDatabase(
  session: StudioSession,
  deps: DatabaseRuntimeDeps,
  input: { workspaceRoot: string; path: string; overwrite?: boolean },
): Promise<StudioSaveDatabaseResult> {
  const started = Date.now()
  const forbiddenRoots = deps.tmpRoot ? [deps.tmpRoot] : []
  const out = await resolveWorkspaceOutputFile(input.workspaceRoot, input.path, { forbiddenRoots })
  if (out.ext !== '.duckdb') {
    throw new StudioError('UNSUPPORTED_FILE_TYPE', '保存格式仅支持 .duckdb 文件', 400)
  }
  if (out.exists && input.overwrite !== true) {
    throw new StudioError('FILE_EXISTS', `目标文件已存在：${out.relativePath}（请勾选覆盖已存在文件或更换文件名）`, 409)
  }
  if (!deps.engine.isRunning()) {
    try { await deps.engine.run('SELECT 1') } catch { /* allow empty DB */ }
  }
  const snapshot = await listMemorySnapshot(deps.engine)
  const owner = `export:${deps.sessionId}`
  for (const t of snapshot.tables) deps.engine.pinTable(t.name, owner)
  const exportAlias = `__duckmap_export_${randomBytes(4).toString('hex')}`
  const tmpPath = `${out.realPath}.tmp-${Date.now()}-${randomBytes(3).toString('hex')}.duckdb`
  const warnings: string[] = []
  if (snapshot.tables.length === 0 && snapshot.views.length === 0) {
    warnings.push('主库（内存库）中暂无用户表或视图，将导出空数据库')
  }
  try {
    await rm(tmpPath, { force: true }).catch(() => {})
    try {
      await session.conn.runExclusive(async (conn) => {
        await conn.run(`ATTACH ${sqlStringLit(tmpPath)} AS ${quoteIdent(exportAlias)}`)
        try {
          await conn.run(`COPY FROM DATABASE memory TO ${quoteIdent(exportAlias)}`)
        } finally {
          try { await conn.run(`DETACH ${quoteIdent(exportAlias)}`) } catch { /* ignore */ }
        }
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new StudioError('DATABASE_EXPORT_FAILED', `保存数据库失败：${msg.slice(0, 300)}`, 400)
    }
    // mv temp -> target (handle overwrite on Windows / rename replace failure)
    try {
      if (out.exists) await rm(out.realPath, { force: true }).catch(() => {})
      await rename(tmpPath, out.realPath)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new StudioError('DATABASE_EXPORT_FAILED', `写入目标文件失败：${msg.slice(0, 240)}`, 400)
    }
    let bytes = 0
    try { bytes = (await stat(out.realPath)).size } catch { /* ignore */ }
    return {
      path: out.relativePath,
      tableCount: snapshot.tables.length,
      viewCount: snapshot.views.length,
      bytes,
      elapsedMs: Date.now() - started,
      ...(warnings.length > 0 ? { warnings } : {}),
    }
  } finally {
    deps.engine.unpinOwner(owner)
    await rm(tmpPath, { force: true }).catch(() => {})
  }
}

// ---------------------------------------------------------------------------
// 持久化注册表：按工作区 realpath 保存别名/相对路径，下次启动自动重新只读附加。
// Persistence registry: workspace realpath -> alias/relative path records, auto re-attached read-only on next start.
// ---------------------------------------------------------------------------

export interface PersistedAttachedDatabase {
  alias: string
  path: string
  kind: 'duckdb' | 'sqlite'
  readOnly: true
}

export type DatabaseRegistry = Record<string, PersistedAttachedDatabase[]>

export async function readDatabaseRegistry(file: string | undefined): Promise<DatabaseRegistry> {
  if (!file) return {}
  try {
    const raw = await readFile(file, 'utf8')
    const parsed = JSON.parse(raw) as { workspaces?: unknown }
    const out: DatabaseRegistry = {}
    const ws = parsed?.workspaces
    if (!ws || typeof ws !== 'object') return out
    for (const [root, list] of Object.entries(ws as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue
      const items: PersistedAttachedDatabase[] = []
      for (const it of list) {
        if (!it || typeof it !== 'object') continue
        const o = it as Record<string, unknown>
        const alias = typeof o.alias === 'string' && slugifySqlName(o.alias) === o.alias.trim().toLowerCase() ? o.alias.trim() : ''
        const path = typeof o.path === 'string' ? o.path.trim() : ''
        const kind = o.kind === 'sqlite' ? 'sqlite' : o.kind === 'duckdb' ? 'duckdb' : null
        if (!alias || !path || !kind) continue
        if (items.some((x) => x.alias === alias)) continue
        items.push({ alias, path, kind, readOnly: true })
      }
      if (items.length > 0) out[root] = items
    }
    return out
  } catch {
    return {}
  }
}

export async function writeDatabaseRegistry(file: string | undefined, registry: DatabaseRegistry): Promise<void> {
  if (!file) return
  try {
    const dir = dirname(file)
    await mkdir(dir, { recursive: true })
    const tmp = join(dir, `.${basename(file)}.${process.pid}.${Date.now()}.tmp`)
    await writeFile(tmp, JSON.stringify({ version: 1, workspaces: registry }, null, 2), 'utf8')
    try {
      await rename(tmp, file)
    } catch {
      await writeFile(file, JSON.stringify({ version: 1, workspaces: registry }, null, 2), 'utf8')
      await rm(tmp, { force: true }).catch(() => {})
    }
  } catch {
    /* 持久化失败不阻断当前附加 / Persistence failure does not block current attach */
  }
}

export async function updatePersistedDatabases(
  file: string | undefined,
  workspaceRealRoot: string,
  mutate: (records: PersistedAttachedDatabase[]) => PersistedAttachedDatabase[],
): Promise<void> {
  if (!file) return
  const registry = await readDatabaseRegistry(file)
  const next = mutate(registry[workspaceRealRoot] ?? []).map((x) => ({ ...x, readOnly: true as const }))
  if (next.length > 0) registry[workspaceRealRoot] = next
  else delete registry[workspaceRealRoot]
  await writeDatabaseRegistry(file, registry)
}
