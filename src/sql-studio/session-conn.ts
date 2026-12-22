/**
 * SQL Console 会话级 DuckDB 连接封装：
 * - 独立 `DuckDBConnection`（TEMP 对象随连接隔离并自动清理）
 * - FIFO 串行队列（内部 DDL 与用户查询互斥）
 * - 单会话同时仅 1 条用户查询；并发返回 QUERY_RUNNING(409)
 * - `conn.interrupt()` 取消/超时，连接保持可复用
 * - `DESCRIBE` 自动检测 GEOMETRY 列并 `ST_AsGeoJSON` 包装
 * - 行/字节上限、流式切片、值归一化（BigInt→字符串 / Date→ISO / Blob→hex 摘要）
 */
import type { DuckDBConnection, DuckDBResultReader } from '@duckdb/node-api'
import { quoteIdent } from '../duckdb/geometry.js'
import type { StudioJsonValue, StudioQueryColumn } from './types.js'

export class StudioQueryError extends Error {
  readonly code: string
  readonly status: number
  readonly category?: string
  readonly details?: unknown
  constructor(code: string, message: string, status = 400, category?: string, details?: unknown) {
    super(message)
    this.name = 'StudioQueryError'
    this.code = code
    this.status = status
    this.category = category
    if (details !== undefined) this.details = details
  }
}

export interface SessionQueryResult {
  columns: StudioQueryColumn[]
  rows: StudioJsonValue[][]
  rowCount: number
  truncated: boolean
  truncatedReason?: 'maxRows' | 'byteLimit'
  elapsedMs: number
  warnings?: string[]
  statementKind: string
}

export interface RunUserQueryOptions {
  queryId: string
  /** 可选的客户端关联 id（取消/排队竞态匹配）。 / Optional client correlation id (cancel/queue race matching). */
  clientQueryId?: string
  statementKind: string
  maxRows: number
  maxBytes: number
  timeoutMs: number
}

export interface InternalQueryOptions {
  maxRows?: number
  maxBytes?: number
  timeoutMs?: number
}

export interface InternalQueryResult {
  columns: Array<{ name: string; type: string }>
  rows: StudioJsonValue[][]
  truncated: boolean
}

interface CurrentQueryState {
  queryId: string
  clientQueryId?: string
  kind: 'query' | 'profile'
  cancelled: boolean
  timedOut: boolean
  running: boolean
  startedAt: number
}

const INTERNAL_TIMEOUT_MS = 120_000
const INTERNAL_MAX_BYTES = 8 * 1024 * 1024
const NUMERIC_TYPE_RE = /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|FLOAT|DOUBLE|REAL|DECIMAL|NUMERIC)/i

function isGeometryType(type: string): boolean {
  return /^GEOMETRY/i.test(type.trim())
}

function isNumericType(type: string): boolean {
  return NUMERIC_TYPE_RE.test(type.trim())
}

/** 将 DuckDB 返回的 JS 值归一化为 JSON 兼容值（处理嵌套结构/大整数/日期/BLOB）。 */
export function normalizeDuckCell(value: unknown, depth = 0, seen?: WeakSet<object>): StudioJsonValue {
  if (value === null || value === undefined) return null
  const t = typeof value
  if (t === 'boolean' || t === 'string') return value as string | boolean
  if (t === 'number') {
    const n = value as number
    return Number.isFinite(n) ? n : String(n)
  }
  if (t === 'bigint') return (value as bigint).toString()
  if (t === 'symbol' || t === 'function') return null
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString()
  }
  if (value instanceof Uint8Array) {
    const total = value.byteLength
    const take = Math.min(total, 128)
    let hex = ''
    for (let i = 0; i < take; i++) hex += value[i]!.toString(16).padStart(2, '0')
    return total > 128 ? `\\x${hex}…(${total} bytes)` : `\\x${hex}`
  }
  if (depth > 16) return null
  if (Array.isArray(value)) {
    const ws = seen ?? new WeakSet<object>()
    if (ws.has(value)) return null
    ws.add(value)
    const out = value.map((v) => normalizeDuckCell(v, depth + 1, ws))
    ws.delete(value)
    return out
  }
  if (value instanceof Map) {
    const obj: Record<string, StudioJsonValue> = {}
    for (const [k, v] of value.entries()) obj[String(k)] = normalizeDuckCell(v, depth + 1, seen)
    return obj
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const ctorName = (obj as { constructor?: { name?: string } }).constructor?.name ?? ''
    // DuckDB 包装类型（Decimal / Interval / UUID / Time 等）：安全转字符串
    if (ctorName.startsWith('DuckDB') && typeof (obj as { toString?: () => string }).toString === 'function') {
      try {
        return String(value)
      } catch {
        return null
      }
    }
    const ws = seen ?? new WeakSet<object>()
    if (ws.has(obj)) return null
    ws.add(obj)
    const out: Record<string, StudioJsonValue> = {}
    for (const key of Object.keys(obj)) out[key] = normalizeDuckCell(obj[key], depth + 1, ws)
    ws.delete(obj)
    return out
  }
  return String(value)
}

export function normalizeDuckRow(row: unknown[]): StudioJsonValue[] {
  return row.map((v) => normalizeDuckCell(v))
}

function classifyDuckError(message: string): { category: string; label: string } {
  if (/Catalog Error|Table with name|does not exist|not found/i.test(message)) return { category: 'catalog', label: '对象不存在' }
  if (/Parser Error|syntax error|unexpected/i.test(message)) return { category: 'syntax', label: '语法错误' }
  if (/Binder Error|Referenced column|not found in FROM|ambiguous/i.test(message)) return { category: 'binder', label: '列/类型绑定错误' }
  if (/Conversion Error|Invalid Input|Out of Range|Could not convert/i.test(message)) return { category: 'conversion', label: '类型转换错误' }
  if (/IO Error|Permission denied|No such file|Cannot open/i.test(message)) return { category: 'io', label: 'IO 错误' }
  if (/Out of Memory|memory limit|Memory limit/i.test(message)) return { category: 'resource', label: '内存不足' }
  return { category: 'execution', label: '执行错误' }
}

function rawErrorMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  return msg.replace(/^Error:\s*/i, '').trim()
}

export class SessionConn {
  private readonly conn: DuckDBConnection
  private tail: Promise<void> = Promise.resolve()
  private current: CurrentQueryState | null = null
  private closed = false
  private spatialLoaded = false
  private sqliteLoaded = false

  constructor(conn: DuckDBConnection) {
    this.conn = conn
  }

  get isClosed(): boolean {
    return this.closed
  }

  get isBusy(): boolean {
    return !!this.current
  }

  get currentQueryId(): string | undefined {
    return this.current?.queryId
  }

  /** FIFO 串行队列：保证同一连接上的内部 DDL 与用户查询不会并发。 */
  async runExclusive<T>(fn: (conn: DuckDBConnection) => Promise<T>): Promise<T> {
    if (this.closed) throw new StudioQueryError('SESSION_DISPOSED', '会话已销毁', 410)
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const prev = this.tail
    this.tail = prev.then(() => gate)
    await prev
    try {
      if (this.closed) throw new StudioQueryError('SESSION_DISPOSED', '会话已销毁', 410)
      return await fn(this.conn)
    } finally {
      release()
    }
  }

  /** 内部执行（DDL / LOAD / ATTACH / DETACH / 批量插入），带超时与 interrupt。 */
  async execInternal(sql: string, params?: unknown[], timeoutMs = INTERNAL_TIMEOUT_MS): Promise<void> {
    await this.runExclusive(async (conn) => {
      await this.runWithDeadline(async () => {
        await conn.run(sql, params as never)
      }, timeoutMs, 'INTERNAL_TIMEOUT')
    })
  }

  /** 在同一把会话锁内执行一组事务语句（BEGIN/COMMIT，失败 ROLLBACK），避免其它查询穿插。 */
  async execTransaction(statements: string[], timeoutMs = INTERNAL_TIMEOUT_MS): Promise<void> {
    await this.runExclusive(async (conn) => {
      await this.runWithDeadline(async () => {
        await conn.run('BEGIN')
        try {
          for (const stmt of statements) await conn.run(stmt)
          await conn.run('COMMIT')
        } catch (err) {
          try { await conn.run('ROLLBACK') } catch { /* 忽略回滚失败 / ignore rollback failure */ }
          throw err
        }
      }, timeoutMs, 'INTERNAL_TIMEOUT')
    })
  }

  /** 内部查询（用于 Catalog 构造 / 元数据检查），返回归一化行与列类型。 */
  async queryInternal(sql: string, opts: InternalQueryOptions = {}): Promise<InternalQueryResult> {
    const maxRows = Math.max(1, opts.maxRows ?? 5_000)
    const maxBytes = Math.max(1024, opts.maxBytes ?? INTERNAL_MAX_BYTES)
    const timeoutMs = opts.timeoutMs ?? INTERNAL_TIMEOUT_MS
    return this.runExclusive(async (conn) => {
      const reader = await this.runWithDeadline(
        () => conn.streamAndReadUntil(sql, maxRows + 1),
        timeoutMs,
        'INTERNAL_TIMEOUT',
      )
      const columns = reader.columnNames().map((name, i) => {
        let type = ''
        try { type = String(reader.columnType(i)) } catch { type = '' }
        return { name, type }
      })
      const all = (reader.getRowsJS() as unknown[][]).slice(0, maxRows)
      const rows: StudioJsonValue[][] = []
      let bytes = 2
      let truncated = (reader.currentRowCount > maxRows) || !reader.done
      for (const row of all) {
        const norm = normalizeDuckRow(row)
        const cost = Buffer.byteLength(JSON.stringify(norm), 'utf8') + 1
        if (bytes + cost > maxBytes) {
          truncated = true
          break
        }
        bytes += cost
        rows.push(norm)
      }
      return { columns, rows, truncated }
    })
  }

  /** 加载 spatial 到当前连接（幂等、失败不抛）。 */
  async loadSpatial(): Promise<boolean> {
    if (this.spatialLoaded) return true
    try {
      await this.execInternal('LOAD spatial', undefined, 20_000)
      this.spatialLoaded = true
      return true
    } catch {
      return false
    }
  }

  /** 加载 sqlite 扩展到当前连接（幂等、失败不抛）。 / Load the sqlite extension on this connection (idempotent; returns false on failure). */
  async loadSqlite(): Promise<boolean> {
    if (this.sqliteLoaded) return true
    try {
      await this.execInternal('LOAD sqlite', undefined, 20_000)
      this.sqliteLoaded = true
      return true
    } catch {
      return false
    }
  }

  private async runWithDeadline<T>(start: () => Promise<T>, timeoutMs: number, code: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false
      let grace: ReturnType<typeof setTimeout> | undefined
      const finish = (fn: () => void): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (grace) clearTimeout(grace)
        fn()
      }
      const timer = setTimeout(() => {
        try { this.conn.interrupt() } catch { /* 忽略 / ignore */ }
        grace = setTimeout(() => {
          finish(() => reject(new StudioQueryError(code, `DuckDB 内部语句超时（>${timeoutMs}ms）`, 504)))
        }, 2000)
      }, timeoutMs)
      Promise.resolve().then(start).then(
        (v) => finish(() => resolve(v)),
        (err) => finish(() => reject(this.mapInternalError(err, code))),
      )
    })
  }

  private mapInternalError(err: unknown, code: string): Error {
    if (err instanceof StudioQueryError) return err
    const msg = rawErrorMessage(err)
    if (/INTERRUPT/i.test(msg)) return new StudioQueryError(code, 'DuckDB 内部语句被中断', 504)
    return new StudioQueryError(code, msg)
  }

  /**
   * 执行用户只读查询：DESCRIBE → GEOMETRY ST_AsGeoJSON 包装 → 流式读取 → 归一化 → 行/字节截断。
   * Execute a user read-only query: DESCRIBE -> GEOMETRY ST_AsGeoJSON wrapping -> streaming read -> normalization -> row/byte truncation.
   */
  async executeUserQuery(sql: string, opts: RunUserQueryOptions): Promise<SessionQueryResult> {
    if (this.closed) throw new StudioQueryError('SESSION_DISPOSED', '会话已销毁', 410)
    if (this.current) {
      const cur = this.current
      throw new StudioQueryError('QUERY_RUNNING', '当前会话已有查询在执行，请等待完成或先取消', 409, undefined, {
        queryId: cur.queryId,
        ...(opts.clientQueryId || cur.clientQueryId ? { clientQueryId: opts.clientQueryId ?? cur.clientQueryId } : {}),
      })
    }
    const state: CurrentQueryState = {
      queryId: opts.queryId,
      ...(opts.clientQueryId ? { clientQueryId: opts.clientQueryId } : {}),
      kind: 'query',
      cancelled: false,
      timedOut: false,
      running: false,
      startedAt: Date.now(),
    }
    this.current = state
    try {
      return await this.runExclusive(async (conn) => {
        if (state.cancelled) throw new StudioQueryError('QUERY_CANCELLED', '查询已取消', 499)
        // 二次校验：DuckDB 解析器语句数必须为 1（防御 tokenizer 差异）
        let count = 0
        try {
          const stmts = await conn.extractStatements(sql)
          count = stmts.count
        } catch (err) {
          throw new StudioQueryError('SQL_PARSE_ERROR', `SQL 解析失败：${rawErrorMessage(err)}`, 400)
        }
        if (count !== 1) {
          throw new StudioQueryError('MULTI_STATEMENT', `检测到 ${count} 条语句，只允许单条只读查询`, 400)
        }
        const kind = opts.statementKind
        const startHr = process.hrtime.bigint()
        const cleanSql = sql.replace(/;\s*$/, '').trim()
        const maxRows = Math.max(1, Math.floor(opts.maxRows))
        const maxBytes = Math.max(1024, Math.floor(opts.maxBytes))
        const warnings: string[] = []

        let execSql: string
        let describeColumns: Array<{ name: string; type: string }> | null = null
        const rawKind = kind === 'show' || kind === 'describe' || kind === 'summarize' || kind === 'explain'

        if (!rawKind) {
          try {
            const descReader = await conn.runAndReadAll(`DESCRIBE ${cleanSql}`)
            const descRows = descReader.getRowObjectsJS() as Array<Record<string, unknown>>
            describeColumns = descRows.map((r) => ({
              name: String(r.column_name ?? r.name ?? ''),
              type: String(r.column_type ?? r.type ?? ''),
            }))
          } catch (err) {
            throw this.mapUserError(err, state)
          }
          const geomCols = describeColumns.filter((c) => isGeometryType(c.type)).map((c) => c.name)
          const inner = `(\n${cleanSql}\n) AS __studio_q`
          if (geomCols.length > 0) {
            try {
              const replaceList = geomCols.map((c) => `ST_AsGeoJSON(${quoteIdent(c)}) AS ${quoteIdent(c)}`).join(', ')
              execSql = `SELECT * REPLACE (${replaceList}) FROM ${inner} LIMIT ${maxRows + 1}`
            } catch {
              execSql = `SELECT * FROM ${inner} LIMIT ${maxRows + 1}`
            }
          } else {
            execSql = `SELECT * FROM ${inner} LIMIT ${maxRows + 1}`
          }
        } else {
          execSql = cleanSql
        }

        state.running = true
        let reader: DuckDBResultReader
        try {
          reader = await this.runInterruptible(
            () => conn.streamAndReadUntil(execSql, maxRows + 1),
            opts.timeoutMs,
            state,
          )
        } catch (err) {
          throw this.mapUserError(err, state)
        }
        // 几何列 REPLACE 失败（极少数情况，如空间扩展未加载）回退：不再重复执行破坏性查询（只读），直接报错或回退一次
        let rawRows: unknown[][]
        let columnNames: string[]
        let columnTypes: string[]
        try {
          rawRows = reader.getRowsJS() as unknown[][]
          columnNames = reader.columnNames()
          columnTypes = columnNames.map((_, i) => {
            if (describeColumns && describeColumns[i]) return describeColumns[i]!.type
            try { return String(reader.columnType(i)) } catch { return '' }
          })
        } catch (err) {
          throw this.mapUserError(err, state)
        }
        const notDone = !reader.done
        if (rawKind && describeColumns === null && columnNames.length === 0) {
          warnings.push('语句没有返回列')
        }
        // 对齐列名长度 / Align array lengths
        if (columnTypes.length < columnNames.length) {
          for (let i = columnTypes.length; i < columnNames.length; i++) columnTypes.push('')
        }
        const columns: StudioQueryColumn[] = columnNames.map((name, i) => {
          const type = columnTypes[i] ?? ''
          return {
            name,
            type,
            isGeometry: isGeometryType(type),
            isNumeric: isNumericType(type),
          }
        })
        if (columns.some((c) => c.isGeometry)) {
          warnings.push('GEOMETRY 列已转换为 GeoJSON 文本返回')
        }

        const truncatedByRows = rawRows.length > maxRows || notDone
        const rows: StudioJsonValue[][] = []
        let bytes = 2
        let byteLimited = false
        const limitCount = Math.min(rawRows.length, maxRows)
        for (let i = 0; i < limitCount; i++) {
          const norm = normalizeDuckRow(rawRows[i]!)
          const cost = Buffer.byteLength(JSON.stringify(norm), 'utf8') + 1
          if (bytes + cost > maxBytes) {
            byteLimited = true
            break
          }
          bytes += cost
          rows.push(norm)
        }
        const truncated = truncatedByRows || byteLimited
        const truncatedReason: 'maxRows' | 'byteLimit' | undefined = truncated
          ? (byteLimited ? 'byteLimit' : 'maxRows')
          : undefined
        if (byteLimited) warnings.push('结果超过 48MB 响应字节预算，已按行截断，请添加 LIMIT 或减少列')
        else if (truncatedByRows) warnings.push(`结果超过 ${maxRows} 行上限，已截断，请添加 LIMIT 或聚合`)
        const elapsedMs = Math.max(0, Math.round(Number(process.hrtime.bigint() - startHr) / 1e6))
        return {
          columns,
          rows,
          rowCount: rows.length,
          truncated,
          ...(truncatedReason ? { truncatedReason } : {}),
          elapsedMs,
          ...(warnings.length > 0 ? { warnings } : {}),
          statementKind: kind,
        }
      })
    } finally {
      if (this.current === state) this.current = null
    }
  }

  /**
   * 执行 `SUMMARIZE ...`（列概览）：不包装，不暴露给用户 SQL，按当前查询互斥执行。
   */
  async executeProfile(summarizeSql: string, opts: { queryId?: string; timeoutMs: number; maxRows?: number }): Promise<SessionQueryResult> {
    if (this.closed) throw new StudioQueryError('SESSION_DISPOSED', '会话已销毁', 410)
    if (this.current) throw new StudioQueryError('QUERY_RUNNING', '当前会话已有查询在执行', 409)
    const state: CurrentQueryState = {
      queryId: opts.queryId ?? `profile-${Date.now()}`,
      kind: 'profile',
      cancelled: false,
      timedOut: false,
      running: false,
      startedAt: Date.now(),
    }
    this.current = state
    try {
      return await this.runExclusive(async (conn) => {
        if (state.cancelled) throw new StudioQueryError('QUERY_CANCELLED', '查询已取消', 499)
        const maxRows = Math.max(1, opts.maxRows ?? 500)
        const startHr = process.hrtime.bigint()
        state.running = true
        let reader: DuckDBResultReader
        try {
          reader = await this.runInterruptible(
            () => conn.streamAndReadUntil(summarizeSql, maxRows),
            opts.timeoutMs,
            state,
          )
        } catch (err) {
          throw this.mapUserError(err, state)
        }
        const rawRows = (reader.getRowsJS() as unknown[][]).slice(0, maxRows)
        const names = reader.columnNames()
        const types = names.map((_, i) => {
          try { return String(reader.columnType(i)) } catch { return '' }
        })
        const columns: StudioQueryColumn[] = names.map((name, i) => {
          const type = types[i] ?? ''
          return { name, type, isGeometry: isGeometryType(type), isNumeric: isNumericType(type) }
        })
        const rows = rawRows.map((r) => normalizeDuckRow(r))
        const elapsedMs = Math.max(0, Math.round(Number(process.hrtime.bigint() - startHr) / 1e6))
        return {
          columns,
          rows,
          rowCount: rows.length,
          truncated: rawRows.length > maxRows || !reader.done,
          elapsedMs,
          statementKind: 'summarize',
        }
      })
    } finally {
      if (this.current === state) this.current = null
    }
  }

  /** 使用 DuckDB 解析器统计语句数（守卫二次校验用）。 */
  async countStatements(sql: string): Promise<number> {
    return this.runExclusive(async (conn) => {
      const stmts = await conn.extractStatements(sql)
      return stmts.count
    })
  }

  /** 当前是否有用户查询/概览在运行。 */
  isQueryRunning(): boolean {
    return this.current !== null
  }

  /** 当前运行中查询的 queryId（无则 undefined）。 */
  runningQueryId(): string | undefined {
    return this.current?.queryId
  }

  /** 当前运行中查询的客户端关联 id（无则 undefined）。 */
  runningClientQueryId(): string | undefined {
    return this.current?.clientQueryId
  }

  /** 取消当前查询（按 queryId 或 clientQueryId 精确匹配）；返回是否命中。 */
  cancel(matchId?: string): boolean {
    const cur = this.current
    if (!cur) return false
    if (matchId !== undefined && cur.queryId !== matchId && cur.clientQueryId !== matchId) return false
    cur.cancelled = true
    if (cur.running) {
      try { this.conn.interrupt() } catch { /* 忽略 / ignore */ }
    }
    return true
  }

  private runInterruptible<T>(
    start: () => Promise<T>,
    timeoutMs: number,
    state: CurrentQueryState,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false
      let grace: ReturnType<typeof setTimeout> | undefined
      const finish = (fn: () => void): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (grace) clearTimeout(grace)
        fn()
      }
      const timer = setTimeout(() => {
        state.timedOut = true
        try { this.conn.interrupt() } catch { /* 忽略 / ignore */ }
        grace = setTimeout(() => {
          finish(() => reject(new Error('__STUDIO_INTERRUPT_TIMEOUT__')))
        }, 2000)
      }, timeoutMs)
      Promise.resolve().then(start).then(
        (v) => {
          // 查询在 interrupt 触发后仍正常返回：若已取消/超时则以对应错误返回
          if (state.timedOut) finish(() => reject(new Error('__STUDIO_INTERRUPT_TIMEOUT__')))
          else if (state.cancelled) finish(() => reject(new Error('__STUDIO_CANCELLED__')))
          else finish(() => resolve(v))
        },
        (err) => finish(() => reject(err)),
      )
    })
  }

  private mapUserError(err: unknown, state: CurrentQueryState): StudioQueryError {
    if (err instanceof StudioQueryError) return err
    const msg = rawErrorMessage(err)
    if (state.timedOut || msg === '__STUDIO_INTERRUPT_TIMEOUT__') {
      return new StudioQueryError('QUERY_TIMEOUT', '查询超时，已自动中断', 504)
    }
    if (state.cancelled || msg === '__STUDIO_CANCELLED__') {
      return new StudioQueryError('QUERY_CANCELLED', '查询已取消', 499)
    }
    if (/INTERRUPT/i.test(msg)) {
      return new StudioQueryError('QUERY_CANCELLED', '查询已被中断', 499)
    }
    const { category, label } = classifyDuckError(msg)
    return new StudioQueryError('SQL_ERROR', `SQL 执行失败（${label}）：${msg}`, 400, category)
  }

  /** 关闭底层连接（销毁会话或插件卸载时调用）。 */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.current) this.current.cancelled = true
    if (this.current?.running) {
      try { this.conn.interrupt() } catch { /* 忽略 / ignore */ }
    }
    await Promise.race([
      this.tail.catch(() => undefined),
      new Promise<void>((r) => setTimeout(r, 1500)),
    ])
    try {
      this.conn.closeSync()
    } catch {
      try { this.conn.disconnectSync() } catch { /* 已关闭 / already closed */ }
    }
  }
}

/** 从 SQL 文本提取首关键字（大写）。 / Extract leading keyword (upper-case) from SQL text. */
export function firstKeywordUppercase(sql: string): string {
  const m = /^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*([A-Za-z_][A-Za-z0-9_]*)/.exec(sql)
  return m?.[1] ? m[1].toUpperCase() : ''
}
