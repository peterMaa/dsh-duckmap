/**
 * SQL Console 会话管理器：编排 SessionConn、Catalog、外部挂载、在线服务、结果上图与资源回收。
 * SQL Console session manager: orchestrates SessionConn, Catalog, external mounts, online services, result-to-map and cleanup.
 */
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { quoteIdent } from '../duckdb/geometry.js'
import type { DuckDbEngine } from '../duckdb/engine.js'
import type { WebgisState } from '../session-state.js'
import { StudioError, asStudioError } from './errors.js'
import {
  buildCatalog,
  collectAllowedRelations,
  ensureLayerViews,
  findLayerViewBySqlName,
  isVectorLayer,
  listMemorySnapshot,
  materializeLayersForRelations,
  reserveMemoryNames,
  syncLayerView,
  type CatalogRuntimeDeps,
} from './catalog.js'
import { collectStudioQueryGuards, runStudioAfterExecuteHooks, runStudioBeforeExecuteHooks, notifyStudioSessionDisposed } from './extensions.js'
import { listWorkspaceDir, resolveWorkspaceContext, type FsListResult } from './fs-browse.js'
import { addWorkspaceMount, refreshMountEntry, releaseAllMounts, removeMountEntry, type MountRuntimeDeps } from './mounts.js'
import {
  attachWorkspaceDatabase,
  detachWorkspaceDatabase,
  listCatalogAttachedDatabases,
  readDatabaseRegistry,
  refreshWorkspaceDatabase,
  saveMemoryDatabase,
  toCatalogAttachedDatabase,
  updatePersistedDatabases,
  type DatabaseRuntimeDeps,
} from './databases.js'
import { mountResultLayer, inspectGeometryColumns, previewRelationGeometry, type MountResultOutcome } from './result-layer.js'
import { SessionConn } from './session-conn.js'
import {
  addService,
  countMountedServiceCaches,
  ensureServicesForQuery,
  listServiceCatalogItems,
  loadService,
  probeService,
  removeService,
  wmsQueryService,
} from './services.js'
import { StudioSqlError, validateStudioSql } from './sql-guard.js'
import {
  STUDIO_DEFAULT_RESULT_ROWS,
  STUDIO_MAX_GEOMETRY_PREVIEW,
  STUDIO_MAX_RESULT_BYTES,
  STUDIO_MAX_RESULT_ROWS,
  STUDIO_MAX_SQL_BYTES,
  STUDIO_QUERY_TIMEOUT_MS,
  STUDIO_TMP_CLEANUP_AGE_MS,
} from './limits.js'
import type {
  CatalogExternalItem,
  CatalogServiceItem,
  ColumnMeta,
  ProbeResult,
  SqlOnlineService,
  SqlStudioHostDeps,
  StudioAttachedDatabaseEntry,
  StudioCatalog,
  StudioFetchFn,
  StudioGuardContext,
  StudioGuardResult,
  StudioJsonValue,
  StudioMountEntry,
  StudioProfileColumn,
  StudioProfileResponse,
  StudioQueryResponse,
  StudioSaveDatabaseResult,
  StudioSession,
  StudioStatusResponse,
  StudioViewport,
  StudioWmsQueryBody,
  StudioWmsQueryResponse,
} from './types.js'

export interface SqlStudioManager {
  getOrCreateSession(sessionId: string): Promise<StudioSession>
  peekSession(sessionId: string): StudioSession | undefined
  catalog(sessionId: string): Promise<StudioCatalog>
  status(sessionId: string): Promise<StudioStatusResponse>
  query(sessionId: string, input: { sql: string; maxRows?: number; viewport?: StudioViewport; cwdHint?: string; clientQueryId?: string }): Promise<StudioQueryResponse>
  cancel(sessionId: string, queryId: string): Promise<{ cancelled: boolean }>
  /** 解析会话工作区目录（供文档文件路由共用）。 / Resolve the session workspace dir (shared by document file routes). */
  sessionWorkDir(sessionId: string, cwdHint?: string): Promise<string | undefined>
  profile(sessionId: string, input: { target: unknown; cwdHint?: string }): Promise<StudioProfileResponse>
  mountResult(sessionId: string, input: { sql: string; name?: string; cwdHint?: string }): Promise<MountResultOutcome>
  syncLayer(sessionId: string, layerId: string): Promise<{ layerId: string; sqlName: string; status: string; columns?: ColumnMeta[]; rowCount?: number; error?: string }>
  fsList(sessionId: string, input: { dir?: string; cwdHint?: string }): Promise<FsListResult>
  mountsAdd(sessionId: string, input: { path: string; sheet?: string; cwdHint?: string }): Promise<{ mounts: CatalogExternalItem[]; warnings?: string[] }>
  mountsRemove(sessionId: string, mountId: string): Promise<{ ok: true }>
  mountsRefresh(sessionId: string, mountId: string, cwdHint?: string): Promise<{ mount: CatalogExternalItem }>
  attachDatabase(sessionId: string, input: { path: string; cwdHint?: string }): Promise<{ database: import('./types.js').CatalogAttachedDatabase; databases: import('./types.js').CatalogAttachedDatabase[]; warnings?: string[] }>
  detachDatabase(sessionId: string, alias: string, cwdHint?: string): Promise<{ ok: true; databases: import('./types.js').CatalogAttachedDatabase[] }>
  refreshDatabase(sessionId: string, alias: string, cwdHint?: string): Promise<{ database: import('./types.js').CatalogAttachedDatabase; databases: import('./types.js').CatalogAttachedDatabase[]; warnings?: string[] }>
  saveDatabase(sessionId: string, input: { path: string; overwrite?: boolean; cwdHint?: string }): Promise<import('./types.js').StudioSaveDatabaseResult>
  servicesProbe(input: { url: string; kind?: string; version?: string }): Promise<ProbeResult>
  servicesAdd(sessionId: string, input: { url: string; kind: string; layerId: string; name?: string; rowCap?: number; version?: string }): Promise<{ service: CatalogServiceItem }>
  servicesRemove(sessionId: string, serviceId: string): Promise<{ ok: true }>
  servicesLoad(sessionId: string, input: { serviceId: string; bbox: unknown; zoom?: number }): Promise<{ service: CatalogServiceItem }>
  wmsQuery(sessionId: string, body: StudioWmsQueryBody): Promise<StudioWmsQueryResponse>
  itemsGeometry(sessionId: string, input: { item: { kind?: string; id?: string; sqlName?: string }; limit?: number }): Promise<{ featureCollection: unknown; bbox?: number[]; truncated: boolean }>
  disposeSession(sessionId: string): Promise<void>
  disposeAll(): Promise<void>
}

interface InternalQueryOptions {
  sql: string
  queryId: string
  maxRows: number
  viewport?: StudioViewport
  cwdHint?: string
}

function isSelectKind(kind: string): boolean {
  return kind === 'select' || kind === 'with' || kind === 'values'
}

function clampMaxRows(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return STUDIO_DEFAULT_RESULT_ROWS
  const n = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(n)) return STUDIO_DEFAULT_RESULT_ROWS
  return Math.max(1, Math.min(STUDIO_MAX_RESULT_ROWS, Math.floor(n)))
}

function sessionDirName(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 24)
}

export function createSqlStudioManager(deps: SqlStudioHostDeps): SqlStudioManager {
  const engine: DuckDbEngine = deps.engine
  const now = deps.now ?? (() => Date.now())
  const fetchFn: StudioFetchFn = deps.fetch ?? (async (url, opts) => {
    const mod = await import('../http-fetch.js')
    const res = await mod.fetchData(url, {
      maxBytes: opts.maxBytes,
      timeoutMs: opts.timeoutMs,
      rejectHtml: opts.rejectHtml,
      allowedContentTypes: opts.allowedContentTypes,
      method: opts.method,
      body: opts.body,
    })
    return { buffer: res.buffer, contentType: res.contentType, finalUrl: res.finalUrl, status: res.status }
  })
  const tmpRoot = deps.tmpRoot ?? join(tmpdir(), 'dsh-duckmap-duckdb', 'sql-studio')
  const sessions = new Map<string, StudioSession>()
  const creating = new Map<string, Promise<StudioSession>>()
  let querySeq = 0
  let resultSeq = 0
  let tmpRootReady: Promise<void> | null = null

  async function ensureTmpRoot(): Promise<void> {
    if (!tmpRootReady) {
      tmpRootReady = (async () => {
        try {
          await fs.mkdir(tmpRoot, { recursive: true })
          const entries = await fs.readdir(tmpRoot, { withFileTypes: true })
          const activeDirs = new Set([...sessions.values()].map((s) => sessionDirName(s.id)))
          for (const ent of entries) {
            if (!ent.isDirectory()) continue
            if (activeDirs.has(ent.name)) continue
            const full = join(tmpRoot, ent.name)
            try {
              const st = await fs.stat(full)
              if (now() - st.mtimeMs > STUDIO_TMP_CLEANUP_AGE_MS) {
                await fs.rm(full, { recursive: true, force: true })
              }
            } catch {
              /* 忽略单个目录清理失败 */
            }
          }
        } catch {
          /* 忽略清理失败 */
        }
      })()
    }
    await tmpRootReady
  }

  async function ensureSpatialFor(session: StudioSession): Promise<boolean> {
    if (await session.conn.loadSpatial()) return true
    const ok = await engine.ensureSpatial()
    if (!ok) return false
    return session.conn.loadSpatial()
  }

  async function ensureSqliteFor(session: StudioSession): Promise<boolean> {
    if (await session.conn.loadSqlite()) return true
    const ok = await engine.ensureSqlite()
    if (!ok) return false
    return session.conn.loadSqlite()
  }

  function databaseDeps(session: StudioSession): DatabaseRuntimeDeps {
    return {
      engine,
      ensureSqlite: () => ensureSqliteFor(session),
      now,
      sessionId: session.id,
      tmpRoot,
    }
  }

  const restoringDatabases = new Map<string, Promise<void>>()

  async function workspaceRealRoot(sessionId: string, cwdHint?: string): Promise<{ root: string; realRoot: string } | null> {
    const root = await tryWorkDir(sessionId, cwdHint)
    if (!root) return null
    try { return { root, realRoot: await fs.realpath(root) } } catch { return { root, realRoot: root } }
  }

  async function ensureDatabasesRestored(session: StudioSession, sessionId: string, cwdHint?: string): Promise<void> {
    const ws = await workspaceRealRoot(sessionId, cwdHint)
    if (!ws) return
    if (session.databasesRestoredFor === ws.realRoot) return
    const key = `${session.id}:${ws.realRoot}`
    const inflight = restoringDatabases.get(key)
    if (inflight) { await inflight; return }
    const p = (async () => {
      const registry = await readDatabaseRegistry(deps.databasesFile)
      const recs = registry[ws.realRoot] ?? []
      for (const rec of recs) {
        if (session.databases.has(rec.alias)) continue
        try {
          await attachWorkspaceDatabase(session, databaseDeps(session), { workspaceRoot: ws.root, path: rec.path }, { alias: rec.alias })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          const entry: StudioAttachedDatabaseEntry = {
            id: rec.alias, alias: rec.alias, name: rec.path.split('/').pop() ?? rec.path,
            kind: rec.kind, filePath: rec.path, realPath: '', readOnly: true,
            status: 'error', error: msg, tables: [], createdAt: now(),
          }
          session.databases.set(entry.id, entry)
          session.usedNames.add(rec.alias.toLowerCase())
        }
      }
      session.databasesRestoredFor = ws.realRoot
    })()
    restoringDatabases.set(key, p)
    try { await p } finally { restoringDatabases.delete(key) }
  }

  function catalogDeps(session: StudioSession): CatalogRuntimeDeps {
    return {
      engine,
      ensureSpatial: () => ensureSpatialFor(session),
      now,
      tmpDir: session.tmpDir,
    }
  }

  function mountDeps(session: StudioSession): MountRuntimeDeps {
    return {
      engine,
      ensureSpatial: () => ensureSpatialFor(session),
      now,
      sessionId: session.id,
      tmpRoot,
    }
  }

  function serviceRuntime(session: StudioSession): { fetch: StudioFetchFn; now: () => number; ensureSpatial: () => Promise<boolean> } {
    return { fetch: fetchFn, now, ensureSpatial: () => ensureSpatialFor(session) }
  }

  async function requireWorkDir(sessionId: string, cwdHint?: string): Promise<string> {
    let wd
    try {
      wd = await deps.sessionWorkDir(sessionId, cwdHint)
    } catch (err) {
      throw new StudioError('WORKSPACE_NOT_FOUND', `无法解析会话工作区目录：${err instanceof Error ? err.message : String(err)}`, 400)
    }
    if (!wd?.dir) throw new StudioError('WORKSPACE_NOT_FOUND', '当前会话没有可用的工作区目录', 400)
    return wd.dir
  }

  async function tryWorkDir(sessionId: string, cwdHint?: string): Promise<string | undefined> {
    try {
      const wd = await deps.sessionWorkDir(sessionId, cwdHint)
      return wd?.dir
    } catch {
      return undefined
    }
  }

  async function getOrCreateSession(sessionId: string): Promise<StudioSession> {
    const existing = sessions.get(sessionId)
    if (existing && !existing.disposed) {
      existing.lastUsedAt = now()
      return existing
    }
    const inflight = creating.get(sessionId)
    if (inflight) return inflight
    const p = (async () => {
      await ensureTmpRoot()
      const connRaw = await engine.connect()
      const sessConn = new SessionConn(connRaw)
      const tmpDir = join(tmpRoot, sessionDirName(sessionId))
      await fs.mkdir(tmpDir, { recursive: true })
      const ts = now()
      const session: StudioSession = {
        id: sessionId,
        conn: sessConn,
        tmpDir,
        layerViews: new Map(),
        mounts: new Map(),
        databases: new Map(),
        services: new Map(),
        serviceSeq: 0,
        mountSeq: 0,
        usedNames: new Set(),
        pinnedTables: new Set(),
        loadingServices: new Map(),
        activeLoads: 0,
        lastUsedAt: ts,
        createdAt: ts,
        disposed: false,
      }
      sessions.set(sessionId, session)
      return session
    })().finally(() => {
      creating.delete(sessionId)
    })
    creating.set(sessionId, p)
    return p
  }

  async function buildGuardContext(
    session: StudioSession,
    sessionId: string,
    state: WebgisState,
    cwdHint?: string,
  ): Promise<StudioGuardContext> {
    await ensureDatabasesRestored(session, sessionId, cwdHint).catch(() => {})
    const allowedRelations = await collectAllowedRelations(session, catalogDeps(session), state)
    const workspaceRoot = await tryWorkDir(sessionId, cwdHint)
    const mountedPaths = [...session.mounts.values()].map((m) => m.item.filePath).filter((p) => typeof p === 'string' && p.trim())
    const allowedDatabases: Record<string, Record<string, string[]>> = {}
    for (const db of session.databases.values()) {
      if (db.status !== 'ready') continue
      const schemas: Record<string, string[]> = {}
      for (const t of db.tables) {
        const sc = t.schema.toLowerCase()
        if (!schemas[sc]) schemas[sc] = []
        schemas[sc].push(t.name.toLowerCase())
      }
      allowedDatabases[db.alias.toLowerCase()] = schemas
    }
    return {
      allowedRelations,
      ...(Object.keys(allowedDatabases).length > 0 ? { allowedDatabases } : {}),
      ...(workspaceRoot ? { allowedPathRoots: [workspaceRoot], workspaceRoot } : {}),
      ...(mountedPaths.length > 0 ? { allowedExactPaths: mountedPaths } : {}),
      realpath: async (p: string) => {
        try {
          return await fs.realpath(p)
        } catch {
          return null
        }
      },
      countStatements: (sql: string) => session.conn.countStatements(sql),
    }
  }

  async function guardedValidate(
    session: StudioSession,
    sessionId: string,
    state: WebgisState,
    rawSql: string,
    cwdHint?: string,
  ): Promise<{ guard: StudioGuardResult; guardCtx: StudioGuardContext }> {
    const guardCtx = await buildGuardContext(session, sessionId, state, cwdHint)
    let guard: StudioGuardResult
    try {
      guard = await validateStudioSql(rawSql, guardCtx)
    } catch (err) {
      if (err instanceof StudioSqlError) throw new StudioError(err.code, err.message, err.status)
      throw err
    }
    // 扩展守卫（只能追加拒绝；支持异步）
    for (const g of collectStudioQueryGuards()) {
      try {
        const verdict = await g.check(guard.sql, guardCtx)
        if (!verdict.ok) throw new StudioError(verdict.code, verdict.message, 400)
      } catch (err) {
        if (err instanceof StudioError) throw err
        throw new StudioError('SQL_REJECTED', `扩展守卫「${g.id}」执行失败：${err instanceof Error ? err.message : String(err)}`, 400)
      }
    }
    return { guard, guardCtx }
  }

  async function executePrepared(
    session: StudioSession,
    sessionId: string,
    state: WebgisState,
    sql: string,
    opts: { queryId: string; clientQueryId?: string; maxRows: number; viewport?: StudioViewport; cwdHint?: string },
  ): Promise<{ guard: StudioGuardResult; result: Awaited<ReturnType<SessionConn['executeUserQuery']>> }> {
    const { guard } = await guardedValidate(session, sessionId, state, sql, opts.cwdHint)
    const catDeps = catalogDeps(session)
    const svcDeps = serviceRuntime(session)
    await ensureServicesForQuery(session, svcDeps, guard.relations, opts.viewport)
    await materializeLayersForRelations(session, catDeps, state, guard.relations)
    if (/\bst_[a-z0-9_]+\s*\(/i.test(guard.sql)) {
      try { await ensureSpatialFor(session) } catch { /* 空间扩展不可用：让 DuckDB 报出原始错误 / let DuckDB surface the original error */ }
    }

    const hookCtx = { sessionId, sql: guard.sql, statementKind: guard.statementKind, meta: {} as Record<string, unknown> }
    try {
      await runStudioBeforeExecuteHooks(hookCtx)
    } catch {
      /* 扩展前置钩子失败不阻断 SQL Console 查询 */
    }
    const timeoutMs = Math.max(5000, Math.min(120_000, deps.queryTimeoutMs ?? STUDIO_QUERY_TIMEOUT_MS))
    const maxBytes = Math.max(1024, deps.resultMaxBytes ?? STUDIO_MAX_RESULT_BYTES)
    const started = now()
    const runOnce = () =>
      session.conn.executeUserQuery(guard.sql, {
        queryId: opts.queryId,
        ...(opts.clientQueryId ? { clientQueryId: opts.clientQueryId } : {}),
        statementKind: guard.statementKind,
        maxRows: opts.maxRows,
        maxBytes,
        timeoutMs,
      })
    try {
      let result
      try {
        result = await runOnce()
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const retryable = opts.viewport?.bbox && /Catalog Error|does not exist|not found in FROM/i.test(msg)
        if (!retryable) throw err
        // 可能是服务缓存被并发淘汰 / GeoJSON 图层刚物化：按视口重新确保后重试一次
        await ensureServicesForQuery(session, svcDeps, guard.relations, opts.viewport)
        await materializeLayersForRelations(session, catDeps, state, guard.relations)
        result = await runOnce()
      }
      try {
        await runStudioAfterExecuteHooks(hookCtx, { rowCount: result.rowCount, elapsedMs: now() - started })
      } catch {
        /* 忽略后置钩子失败 */
      }
      return { guard, result }
    } catch (err) {
      try {
        await runStudioAfterExecuteHooks(hookCtx, { rowCount: 0, elapsedMs: now() - started, error: err instanceof Error ? err.message : String(err) })
      } catch {
        /* 忽略 */
      }
      throw asStudioError(err, 'SQL_ERROR', 400)
    }
  }

  function nextQueryId(): string {
    querySeq += 1
    return `q_${now().toString(36)}_${querySeq}`
  }

  const manager: SqlStudioManager = {
    getOrCreateSession,
    peekSession: (sessionId) => sessions.get(sessionId),

    async catalog(sessionId) {
      const session = await getOrCreateSession(sessionId)
      await ensureDatabasesRestored(session, sessionId).catch(() => {})
      const state = deps.stateFor(sessionId)
      const cat = await buildCatalog(session, catalogDeps(session), state)
      return { ...cat, databases: listCatalogAttachedDatabases(session) }
    },

    async status(sessionId) {
      const session = sessions.get(sessionId)
      const snap = await listMemorySnapshot(engine)
      return {
        apiVersion: 1,
        engine: {
          running: snap.engine.running,
          ...(snap.engine.version ? { version: snap.engine.version } : {}),
          ...(snap.stats.memoryUsage ? { memoryUsage: snap.stats.memoryUsage } : {}),
          ...(snap.stats.memoryLimit ? { memoryLimit: snap.stats.memoryLimit } : {}),
          ...(snap.engine.threads ? { threads: snap.engine.threads } : {}),
          memoryTableCount: snap.engine.memoryTableCount,
        },
        externalMountCount: session?.mounts.size ?? 0,
        serviceCount: session?.services.size ?? 0,
        mountedServiceCacheCount: session ? countMountedServiceCaches(session) : 0,
        queryRunning: session?.conn.isQueryRunning() ?? false,
        ...(session?.conn.runningQueryId() ? { queryId: session.conn.runningQueryId() } : {}),
        ...(session?.conn.runningClientQueryId() ? { clientQueryId: session.conn.runningClientQueryId() } : {}),
      }
    },

    async sessionWorkDir(sessionId, cwdHint) {
      try {
        const wd = await deps.sessionWorkDir(sessionId, cwdHint)
        return wd?.dir
      } catch (err) {
        throw new StudioError('WORKSPACE_NOT_FOUND', `无法解析会话工作区目录：${err instanceof Error ? err.message : String(err)}`, 400)
      }
    },

    async query(sessionId, input) {
      const session = await getOrCreateSession(sessionId)
      const state = deps.stateFor(sessionId)
      const rawSql = typeof input.sql === 'string' ? input.sql : ''
      const queryId = nextQueryId()
      const maxRows = clampMaxRows(input.maxRows)
      const clientQueryId = typeof input.clientQueryId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(input.clientQueryId)
        ? input.clientQueryId
        : undefined
      const { guard, result } = await executePrepared(session, sessionId, state, rawSql, {
        queryId,
        ...(clientQueryId ? { clientQueryId } : {}),
        maxRows,
        ...(input.viewport ? { viewport: input.viewport } : {}),
        ...(input.cwdHint ? { cwdHint: input.cwdHint } : {}),
      })
      return {
        apiVersion: 1,
        queryId,
        ...(clientQueryId ? { clientQueryId } : {}),
        statementKind: guard.statementKind,
        columns: result.columns,
        rows: result.rows,
        rowCount: result.rowCount,
        truncated: result.truncated,
        ...(result.truncatedReason ? { truncatedReason: result.truncatedReason } : {}),
        elapsedMs: result.elapsedMs,
        ...(result.warnings && result.warnings.length > 0 ? { warnings: result.warnings } : {}),
        referencedRelations: guard.relations,
      }
    },

    async cancel(sessionId, queryId) {
      const session = sessions.get(sessionId)
      if (!session) throw new StudioError('QUERY_NOT_FOUND', '没有匹配的运行中查询', 404)
      // 支持 queryId 或 clientQueryId 精确匹配 / Matches either queryId or clientQueryId
      const ok = session.conn.cancel(typeof queryId === 'string' ? queryId : '')
      if (!ok) throw new StudioError('QUERY_NOT_FOUND', '没有匹配的运行中查询', 404)
      return { cancelled: true }
    },

    async profile(sessionId, input) {
      const session = await getOrCreateSession(sessionId)
      const state = deps.stateFor(sessionId)
      const target = input?.target as { kind?: unknown; sqlName?: unknown; sql?: unknown } | undefined
      if (!target || typeof target !== 'object') {
        throw new StudioError('SQL_REJECTED', '缺少列概览目标', 400)
      }
      let summarizeSql: string
      if (target.kind === 'relation') {
        const sqlName = typeof target.sqlName === 'string' ? target.sqlName.trim() : ''
        if (!sqlName) throw new StudioError('RELATION_NOT_FOUND', '缺少关系名', 404)
        const allowed = await collectAllowedRelations(session, catalogDeps(session), state)
        const hit = allowed.find((r) => r.toLowerCase() === sqlName.toLowerCase())
        if (!hit) throw new StudioError('RELATION_NOT_FOUND', `目录中不存在关系「${sqlName}」`, 404)
        const svc = [...session.services.values()].find((s) => s.sqlName.toLowerCase() === hit.toLowerCase())
        if (svc) {
          if (svc.wmsOnly) throw new StudioError('RELATION_NOT_FOUND', 'WMS 服务仅支持点查，无法列概览', 404)
          if (!svc.cache) throw new StudioError('SERVICE_NOT_LOADED', `服务「${svc.name}」尚未加载，请先按视口加载`, 400)
        }
        await materializeLayersForRelations(session, catalogDeps(session), state, [hit])
        summarizeSql = `SUMMARIZE SELECT * FROM ${quoteIdent(hit)}`
      } else if (target.kind === 'sql') {
        const rawSql = typeof target.sql === 'string' ? target.sql : ''
        const { guard } = await guardedValidate(session, sessionId, state, rawSql, input.cwdHint)
        if (!isSelectKind(guard.statementKind)) {
          throw new StudioError('SQL_REJECTED', '列概览仅支持 SELECT / WITH / VALUES 查询', 400)
        }
        await ensureServicesForQuery(session, serviceRuntime(session), guard.relations)
        await materializeLayersForRelations(session, catalogDeps(session), state, guard.relations)
        summarizeSql = `SUMMARIZE ${guard.sql}`
      } else {
        throw new StudioError('SQL_REJECTED', '未知的列概览目标类型', 400)
      }

      const timeoutMs = Math.max(5000, Math.min(120_000, deps.queryTimeoutMs ?? STUDIO_QUERY_TIMEOUT_MS))
      let result
      try {
        result = await session.conn.executeProfile(summarizeSql, { queryId: nextQueryId(), timeoutMs, maxRows: 500 })
      } catch (err) {
        throw asStudioError(err, 'SQL_ERROR', 400)
      }
      const headers = result.columns.map((c) => c.name.toLowerCase())
      const cell = (row: StudioJsonValue[], name: string): StudioJsonValue | undefined => {
        const idx = headers.indexOf(name)
        return idx >= 0 ? (row[idx] ?? null) : undefined
      }
      const toNumberOrNull = (v: StudioJsonValue | undefined): number | null => {
        if (v === null || v === undefined) return null
        const n = typeof v === 'number' ? v : Number(v)
        return Number.isFinite(n) ? n : null
      }
      const columns: StudioProfileColumn[] = result.rows.map((row) => {
        const val = (name: string): StudioJsonValue => (cell(row, name) ?? null) as StudioJsonValue
        const approxRaw = cell(row, 'approx_unique')
        const countRaw = cell(row, 'count')
        return {
          columnName: String(cell(row, 'column_name') ?? ''),
          columnType: String(cell(row, 'column_type') ?? ''),
          nullPercentage: toNumberOrNull(cell(row, 'null_percentage')),
          approxUnique: approxRaw === undefined ? null : ((typeof approxRaw === 'number' || typeof approxRaw === 'string' || approxRaw === null) ? approxRaw : String(approxRaw)),
          min: val('min'),
          max: val('max'),
          avg: val('avg'),
          std: val('std'),
          q25: val('q25'),
          q50: val('q50'),
          q75: val('q75'),
          count: countRaw === undefined ? null : ((typeof countRaw === 'number' || typeof countRaw === 'string' || countRaw === null) ? countRaw : String(countRaw)),
        }
      })
      return { apiVersion: 1, columns, elapsedMs: result.elapsedMs }
    },

    async mountResult(sessionId, input) {
      const session = await getOrCreateSession(sessionId)
      const state = deps.stateFor(sessionId)
      const rawSql = typeof input.sql === 'string' ? input.sql : ''
      const queryId = nextQueryId()
      const { result } = await executePrepared(session, sessionId, state, rawSql, {
        queryId,
        maxRows: STUDIO_MAX_RESULT_ROWS,
        ...(input.cwdHint ? { cwdHint: input.cwdHint } : {}),
      })
      if (result.truncated && result.truncatedReason === 'maxRows') {
        throw new StudioError('MOUNT_RESULT_TOO_LARGE', `结果超过 ${STUDIO_MAX_RESULT_ROWS} 行上限，无法上图；请先聚合或添加 LIMIT`, 400)
      }
      resultSeq += 1
      const id = `sql_${now().toString(36)}_${resultSeq}`
      const rawName = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 120) : 'SQL 结果'
      return mountResultLayer(state, result, { id, name: rawName })
    },

    async syncLayer(sessionId, layerId) {
      const session = await getOrCreateSession(sessionId)
      const state = deps.stateFor(sessionId)
      const layer = (state.layers ?? []).find((l) => l.id === layerId)
      if (!layer || !isVectorLayer(layer)) throw new StudioError('LAYER_NOT_FOUND', '图层不存在或不是矢量图层', 404)
      const view = await syncLayerView(session, catalogDeps(session), state, layerId)
      return {
        layerId,
        sqlName: view.sqlName,
        status: view.status,
        ...(view.columns ? { columns: view.columns } : {}),
        ...(view.rowCount !== undefined ? { rowCount: view.rowCount } : {}),
        ...(view.error ? { error: view.error } : {}),
      }
    },

    async fsList(sessionId, input) {
      const root = await requireWorkDir(sessionId, input?.cwdHint)
      try {
        return await listWorkspaceDir(root, input?.dir)
      } catch (err) {
        throw asStudioError(err, 'PATH_OUTSIDE_WORKSPACE', 400)
      }
    },

    async mountsAdd(sessionId, input) {
      const session = await getOrCreateSession(sessionId)
      const state = deps.stateFor(sessionId)
      const root = await requireWorkDir(sessionId, input?.cwdHint)
      await reserveMemoryNames(session, engine)
      await ensureLayerViews(session, catalogDeps(session), state)
      const res = await addWorkspaceMount(session, mountDeps(session), {
        workspaceRoot: root,
        path: typeof input.path === 'string' ? input.path : '',
        ...(typeof input.sheet === 'string' && input.sheet ? { sheet: input.sheet } : {}),
      })
      return {
        mounts: res.mounts,
        ...(res.warnings && res.warnings.length > 0 ? { warnings: res.warnings } : {}),
      }
    },

    async mountsRemove(sessionId, mountId) {
      const session = sessions.get(sessionId)
      if (!session) throw new StudioError('MOUNT_NOT_FOUND', '挂载不存在', 404)
      const ok = await removeMountEntry(session, { engine }, typeof mountId === 'string' ? mountId : '')
      if (!ok) throw new StudioError('MOUNT_NOT_FOUND', '挂载不存在', 404)
      return { ok: true as const }
    },

    async mountsRefresh(sessionId, mountId, cwdHint) {
      const session = sessions.get(sessionId)
      if (!session) throw new StudioError('MOUNT_NOT_FOUND', '挂载不存在', 404)
      const root = await requireWorkDir(sessionId, cwdHint)
      const item = await refreshMountEntry(session, mountDeps(session), typeof mountId === 'string' ? mountId : '', root)
      return { mount: item }
    },

    async attachDatabase(sessionId, input) {
      const session = await getOrCreateSession(sessionId)
      const root = await requireWorkDir(sessionId, input?.cwdHint)
      await ensureDatabasesRestored(session, sessionId, input?.cwdHint).catch(() => {})
      await reserveMemoryNames(session, engine).catch(() => {})
      const res = await attachWorkspaceDatabase(session, databaseDeps(session), {
        workspaceRoot: root,
        path: typeof input.path === 'string' ? input.path : '',
      })
      if (!res.existing) {
        const ws = await workspaceRealRoot(sessionId, input?.cwdHint)
        if (ws) {
          await updatePersistedDatabases(deps.databasesFile, ws.realRoot, (recs) => [
            ...recs.filter((r) => r.alias !== res.entry.alias && r.path !== res.entry.filePath),
            { alias: res.entry.alias, path: res.entry.filePath, kind: res.entry.kind, readOnly: true },
          ])
        }
      }
      return {
        database: toCatalogAttachedDatabase(res.entry),
        databases: listCatalogAttachedDatabases(session),
        ...(res.warnings.length > 0 ? { warnings: res.warnings } : {}),
      }
    },

    async detachDatabase(sessionId, alias, cwdHint) {
      const session = await getOrCreateSession(sessionId)
      const root = await requireWorkDir(sessionId, cwdHint)
      await ensureDatabasesRestored(session, sessionId, cwdHint).catch(() => {})
      const entry = await detachWorkspaceDatabase(session, typeof alias === 'string' ? alias : '')
      try {
        const realRoot = await fs.realpath(root)
        await updatePersistedDatabases(deps.databasesFile, realRoot, (recs) => recs.filter((r) => r.alias !== entry.alias))
      } catch { /* ignore */ }
      return { ok: true as const, databases: listCatalogAttachedDatabases(session) }
    },

    async refreshDatabase(sessionId, alias, cwdHint) {
      const session = await getOrCreateSession(sessionId)
      await requireWorkDir(sessionId, cwdHint)
      await ensureDatabasesRestored(session, sessionId, cwdHint).catch(() => {})
      const res = await refreshWorkspaceDatabase(session, typeof alias === 'string' ? alias : '')
      return {
        database: toCatalogAttachedDatabase(res.entry),
        databases: listCatalogAttachedDatabases(session),
        ...(res.warnings.length > 0 ? { warnings: res.warnings } : {}),
      }
    },

    async saveDatabase(sessionId, input) {
      const session = await getOrCreateSession(sessionId)
      const root = await requireWorkDir(sessionId, input?.cwdHint)
      const res: StudioSaveDatabaseResult = await saveMemoryDatabase(session, databaseDeps(session), {
        workspaceRoot: root,
        path: typeof input.path === 'string' ? input.path : '',
        overwrite: input.overwrite === true,
      })
      return res
    },

    async servicesProbe(input) {
      return probeService(serviceRuntimeDepsOnly(), {
        url: input?.url,
        ...(input?.kind ? { kind: input.kind } : {}),
        ...(input?.version ? { version: input.version } : {}),
      })
    },

    async servicesAdd(sessionId, input) {
      const session = await getOrCreateSession(sessionId)
      const svc = await addService(session, serviceRuntime(session), input)
      return { service: listServiceCatalogItems(session, now()).find((s) => s.id === svc.id)! }
    },

    async servicesRemove(sessionId, serviceId) {
      const session = sessions.get(sessionId)
      if (!session) throw new StudioError('SERVICE_NOT_FOUND', '在线服务不存在', 404)
      await removeService(session, serviceRuntime(session), typeof serviceId === 'string' ? serviceId : '')
      return { ok: true as const }
    },

    async servicesLoad(sessionId, input) {
      const session = await getOrCreateSession(sessionId)
      const svc = await loadService(session, serviceRuntime(session), input?.serviceId, {
        bbox: input?.bbox,
        ...(input?.zoom !== undefined ? { zoom: input.zoom } : {}),
      })
      return { service: listServiceCatalogItems(session, now()).find((s) => s.id === svc.id)! }
    },

    async wmsQuery(sessionId, body) {
      const session = await getOrCreateSession(sessionId)
      return wmsQueryService(session, serviceRuntime(session), body)
    },

    async itemsGeometry(sessionId, input) {
      const session = await getOrCreateSession(sessionId)
      const state = deps.stateFor(sessionId)
      const item = input?.item
      if (!item || typeof item !== 'object') throw new StudioError('ITEM_NOT_FOUND', '缺少目录项', 404)
      const kind = item.kind
      const id = typeof item.id === 'string' ? item.id : undefined
      const sqlNameIn = typeof item.sqlName === 'string' ? item.sqlName.trim() : undefined
      const limit = input.limit !== undefined ? Math.max(1, Math.min(STUDIO_MAX_GEOMETRY_PREVIEW, Math.floor(Number(input.limit) || STUDIO_MAX_GEOMETRY_PREVIEW))) : STUDIO_MAX_GEOMETRY_PREVIEW

      if (kind === 'layer') {
        await ensureLayerViews(session, catalogDeps(session), state)
        let layer = id ? (state.layers ?? []).find((l) => l.id === id && isVectorLayer(l)) : undefined
        let view = layer ? session.layerViews.get(layer.id) : undefined
        if (!view && sqlNameIn) {
          view = findLayerViewBySqlName(session, sqlNameIn)
          layer = view ? (state.layers ?? []).find((l) => l.id === view!.layerId) : undefined
        }
        if (!view || !layer) throw new StudioError('ITEM_NOT_FOUND', '图层不存在', 404)
        if (view.status !== 'ready' || view.viewDirty) {
          view = await syncLayerView(session, catalogDeps(session), state, layer.id)
        }
        const geom = inspectGeometryColumns(
          (view.columns ?? []).map((c) => ({ name: c.name, type: c.type, isGeometry: c.role === 'geometry' })),
        )
        const geometryColumn = view.geometryColumn ?? geom.geometryColumn
        const coordColumns = view.coordColumns ?? geom.coordColumns
        if (!geometryColumn && !coordColumns) throw new StudioError('ITEM_NOT_SPATIAL', '该图层没有可识别的空间列', 400)
        return previewRelationGeometry(session, view.sqlName, { ...(geometryColumn ? { geometryColumn } : {}), ...(coordColumns ? { coordColumns } : {}) }, limit)
      }

      if (kind === 'external') {
        const entry = [...session.mounts.values()].find(
          (m) => (id && m.item.id === id) || (sqlNameIn && m.sqlName.toLowerCase() === sqlNameIn.toLowerCase()),
        )
        if (!entry) throw new StudioError('ITEM_NOT_FOUND', '外部表格挂载不存在', 404)
        const geomCol = entry.item.columns.find((c) => c.role === 'geometry')?.name
        const lon = entry.item.columns.find((c) => c.role === 'lon')?.name
        const lat = entry.item.columns.find((c) => c.role === 'lat')?.name
        if (!geomCol && !(lon && lat)) throw new StudioError('ITEM_NOT_SPATIAL', '该外部表格不是空间对象', 400)
        return previewRelationGeometry(
          session,
          entry.sqlName,
          { ...(geomCol ? { geometryColumn: geomCol } : {}), ...(lon && lat ? { coordColumns: { lon, lat } } : {}) },
          limit,
        )
      }

      if (kind === 'service') {
        const svc = [...session.services.values()].find(
          (s) => (id && s.id === id) || (sqlNameIn && s.sqlName.toLowerCase() === sqlNameIn.toLowerCase()),
        )
        if (!svc) throw new StudioError('ITEM_NOT_FOUND', '在线服务不存在', 404)
        if (svc.wmsOnly) throw new StudioError('ITEM_NOT_SPATIAL', 'WMS 服务仅支持点查，无法全量高亮', 400)
        if (!svc.cache) throw new StudioError('SERVICE_NOT_LOADED', `服务「${svc.name}」尚未按视口加载`, 400)
        const geometryColumn = svc.geometryField ?? 'geom'
        return previewRelationGeometry(session, svc.sqlName, { geometryColumn }, limit)
      }

      if (kind === 'memory') {
        if (!sqlNameIn) throw new StudioError('ITEM_NOT_FOUND', '缺少内存对象名称', 404)
        const allowed = await collectAllowedRelations(session, catalogDeps(session), state)
        const hit = allowed.find((r) => r.toLowerCase() === sqlNameIn.toLowerCase())
        if (!hit) throw new StudioError('ITEM_NOT_FOUND', '内存对象不存在', 404)
        const descRes = await session.conn.queryInternal(`DESCRIBE ${quoteIdent(sqlNameIn)}`, { maxRows: 2000 })
        const desc = descRes.rows.map((r) => ({ name: String(r[0] ?? ''), type: String(r[1] ?? '') }))
        const geom = inspectGeometryColumns(desc)
        if (!geom.geometryColumn && !geom.coordColumns) throw new StudioError('ITEM_NOT_SPATIAL', '该内存对象不是空间表/视图', 400)
        return previewRelationGeometry(session, sqlNameIn, geom, limit)
      }

      throw new StudioError('ITEM_NOT_FOUND', '未知的目录项类型', 404)
    },

    async disposeSession(sessionId) {
      const session = sessions.get(sessionId)
      if (!session) return
      if (session.disposed) return
      session.disposed = true
      sessions.delete(sessionId)
      try {
        await releaseAllMounts(session, engine)
      } catch {
        /* 清理挂载失败不阻断 */
      }
      try {
        engine.unpinOwner(sessionId)
      } catch {
        /* 忽略 */
      }
      session.pinnedTables.clear()
      session.databases.clear()
      session.services.clear()
      session.loadingServices.clear()
      try {
        await session.conn.close()
      } catch {
        /* 忽略 */
      }
      try {
        await fs.rm(session.tmpDir, { recursive: true, force: true })
      } catch {
        /* 忽略 */
      }
      try {
        notifyStudioSessionDisposed(sessionId)
      } catch {
        /* 忽略 */
      }
      try {
        deps.onSessionDisposed?.(sessionId)
      } catch {
        /* 忽略 */
      }
    },

    async disposeAll() {
      const ids = [...sessions.keys()]
      for (const id of ids) {
        await manager.disposeSession(id)
      }
    },
  }

  function serviceRuntimeDepsOnly(): { fetch: StudioFetchFn; now: () => number; ensureSpatial: () => Promise<boolean> } {
    return {
      fetch: fetchFn,
      now,
      ensureSpatial: async () => {
        try {
          return await engine.ensureSpatial()
        } catch {
          return false
        }
      },
    }
  }

  return manager
}

// 供外部复用/测试的类型再导出（不改变运行行为）
export type { StudioMountEntry, SqlOnlineService }
export { resolveWorkspaceContext, ensureLayerViews, STUDIO_MAX_SQL_BYTES }
