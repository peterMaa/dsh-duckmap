/**
 * DuckDB host 引擎（:memory: 懒建 + 连接/建表/查询/Arrow IPC/抽样）。
 * 拆分自 src/duckdb.ts；类型见 ./types.js、几何与行转换见 ./geometry.js。
 * DuckDB host engine (lazy `:memory:` initialization + connection/table creation/query/Arrow IPC/sampling).
 * Split from `src/duckdb.ts`; see `./types.js` for types and `./geometry.js` for geometry & row conversion.
 */
import type { DuckColumn, DuckDbOptions, DuckDbRow, VectorMetaInfo, VectorTableInfo } from './types.js'
import { DUCK_RID, detectGeomColumn, detectGeomFormat, quoteIdent, type SourceCrsInfo } from './geometry.js'
import { DuckDBInstance, DuckDBBlobValue, type DuckDBConnection } from '@duckdb/node-api'

/**
 * DuckDB host 引擎：本地 CSV 的秒级加载 / 筛选 / 列式分析（方案见 D:\dsh webgis\DuckDB实现方案.md）。
 * DuckDB host engine: sub-second loading / filtering / columnar analytics for local CSVs.
 *
 * - 懒建 `:memory:` 库：首次真正查询才初始化，插件未用 DuckDB 时不占任何资源。
 *   Lazy `:memory:` DB: initialized only on first real query; takes zero resources when DuckDB is unused.
 * - 原生模块经 createRequire 加载（与阶段 0 基准脚本一致，避免 ESM/CJS 互操作坑）。
 *   Native module loaded cleanly to avoid ESM/CJS interop pitfalls.
 * - 单条查询 Promise.race 兜底超时，防乱写 SQL 卡死宿主。
 *   Per-query timeout guard to prevent runaway SQL from freezing the host.
 * - LRU 总行数清理：超出 maxTotalRows 自动 DROP 最久未用的表。
 *   LRU total-row eviction: automatically drops least-recently-used tables when exceeding `maxTotalRows`.
 */
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Feature, FeatureCollection } from 'geojson'

interface TableRef {
  rows: number
  lastUsed: number
}



/** 大表建表/灌表（read_csv/ST_Read/子集 CTAS）的内部超时：千万级 × 几十列可能远超 30s 默认，放宽到 5 分钟。 / Internal timeout for large table ingestion (`read_csv`/`ST_Read`/subset CTAS): tens of millions of rows x dozens of columns can exceed the 30s default, relaxed to 5 minutes. */
const INGEST_TIMEOUT_MS = 300_000
/** spatial 加载失败后的重试间隔：5 分钟。 / Retry interval after a spatial load failure: 5 minutes. */
export const SPATIAL_RETRY_MS = 5 * 60_000
/** WKB 表批量插入的列类型。 / Column types for WKB batch tables. */
export type WkbColumnType = 'VARCHAR' | 'DOUBLE' | 'BIGINT' | 'BOOLEAN'
/** WKB 表列定义。 / Column definition for WKB batch tables. */
export interface WkbColumn {
  name: string
  type: WkbColumnType
}
/** WKB 批量插入行：rid + WKB 字节 + 与列定义顺序一致的值。 / Row for WKB batch insert: rid + WKB bytes + values ordered like the column definitions. */
export interface WkbBatchRow {
  rid: number
  wkb: Uint8Array | null
  values: unknown[]
}

export class DuckDbEngine {
  private db: DuckDBInstance | null = null
  private conn: DuckDBConnection | null = null
  private initPromise: Promise<void> | null = null
  private readonly tables = new Map<string, TableRef>()
  /** SQL Console 等长生命周期引用方对内存表的 pin（防止 LRU 驱逐）。 / Pins from long-lived holders (e.g. SQL Console) preventing LRU eviction. */
  private readonly pins = new Map<string, Set<string>>()
  private seq = 0
  private ingestSeq = 0
  private readonly opts: Required<Omit<DuckDbOptions, 'extensionDirectory' | 'spatialExtensionPath'>>
  private readonly extensionDirectory?: string
  private readonly spatialExtensionPath?: string
  private spatialLoaded = false
  private spatialFailedAt = 0
  private sqliteLoaded = false
  private sqliteFailedAt = 0
  /** Node Neo 尚未提供 Arrow IPC 导出；调用方会回退到 JS 行路径。 / Node Neo does not yet expose Arrow IPC export; callers fall back to the JS row path. */
  private arrowLoaded = false
  private arrowTried = false

  constructor(opts: DuckDbOptions = {}) {
    this.opts = {
      papaparseThreshold: opts.papaparseThreshold ?? 50000,
      maxTotalRows: opts.maxTotalRows ?? 20_000_000,
      memoryLimit: opts.memoryLimit ?? '2GB',
      timeoutMs: opts.timeoutMs ?? 30_000,
    }
    this.extensionDirectory = typeof opts.extensionDirectory === 'string' && opts.extensionDirectory.trim()
      ? opts.extensionDirectory.trim()
      : undefined
    this.spatialExtensionPath = typeof opts.spatialExtensionPath === 'string' && opts.spatialExtensionPath.trim()
      ? opts.spatialExtensionPath.trim()
      : undefined
  }

  /** 小文件「常规加载」阈值（工具用它决定是否保留内存表）。 / Small-file "standard load" threshold (used by tools to decide whether to retain an in-memory table). */
  get threshold(): number {
    return this.opts.papaparseThreshold
  }

  /** spatial 扩展是否已加载（in-polygon 等几何函数可用）。 / Whether the `spatial` extension is loaded (enabling geometry functions such as point-in-polygon). */
  get hasSpatial(): boolean {
    return this.spatialLoaded
  }

  /** sqlite 扩展是否已加载（SQLite 只读附加可用）。 / Whether the `sqlite` extension is loaded (enables read-only SQLite attach). */
  get hasSqlite(): boolean {
    return this.sqliteLoaded
  }

  private async init(): Promise<void> {
    if (this.conn) return
    if (this.initPromise) return this.initPromise
    this.initPromise = this.createConnection()
    try {
      await this.initPromise
    } catch (err) {
      this.initPromise = null
      throw err
    }
  }

  private async createConnection(): Promise<void> {
    this.db = await DuckDBInstance.create(':memory:')
    this.conn = await this.db.connect()
    // 可写 temp 目录：DuckDB 超出 memory_limit 需要 spill 落盘时，默认写到进程 CWD——宿主 CWD 常不可写，
    // 大表建表（如 168 万×22 列 union）会报「无法创建 .tmp」。显式指到 OS temp 并确保目录存在。
    // Writable temp directory: when DuckDB spills to disk past `memory_limit`, it defaults to process CWD—which is often unwritable in the host,
    // causing large table builds (e.g. 1.68M x 22-col union) to fail creating `.tmp`. Point explicitly to OS temp and ensure the directory exists.
    const tmpDir = join(tmpdir(), 'dsh-duckmap-duckdb').replace(/\\/g, '/')
    try { mkdirSync(tmpDir, { recursive: true }) } catch { /* 失败则交给 DuckDB 默认行为 / Fall back to DuckDB default behavior on failure */ }
    try { await this.conn.run(`SET temp_directory='${tmpDir}'`) } catch { /* 使用 DuckDB 默认目录 / Use DuckDB default directory */ }
    // 内存兜底防 OOM；失败不影响后续（继续尝试真实查询）。 / Memory cap to guard against OOM; ignore failure and proceed with queries.
    try { await this.conn.run(`SET memory_limit='${this.opts.memoryLimit.replace(/'/g, '')}'`) } catch { /* 使用 DuckDB 默认限制 / Use DuckDB default limit */ }
    // 关闭 DuckDB 的 GeoParquet 自动转换：统一把 WKB 列当 BLOB 读取，既避免 GEOMETRY 类型破坏 wkx 解码，
    // 也容忍部分工具写出的非 PROJJSON 字符串 CRS（DuckDB 默认会直接拒绝读取）。
    // Disable DuckDB's automatic GeoParquet conversion so WKB columns stay BLOB (decoded via wkx) and non-PROJJSON CRS strings don't make the file unreadable.
    try { await this.conn.run('SET enable_geoparquet_conversion = false') } catch { /* 老版本无此设置则忽略 / Ignore on older versions */ }
    // 可选离线扩展目录：配置后优先从该目录加载扩展（企业离线包）。 / Optional offline extension directory (enterprise offline bundle).
    if (this.extensionDirectory) {
      const dir = this.extensionDirectory.replace(/\\/g, '/').replace(/'/g, "''")
      try { await this.conn.run(`SET extension_directory='${dir}'`) } catch { /* 忽略 / ignore */ }
    }
  }

  /**
   * 惰性加载 spatial 扩展（离线加固版）：
   * 1) 配置了 spatialExtensionPath 时 `LOAD 'path'` 优先；
   * 2) `LOAD spatial`（命中本地缓存，完全离线可用）；
   * 3) 失败再 `INSTALL spatial; LOAD spatial`（首次联网下载）；
   * 失败记录时间戳并在 5 分钟内快速返回 false（到期自动重试，不再永久降级）。
   * Lazily load the `spatial` extension (offline-hardened):
   * 1) explicit `spatialExtensionPath` via `LOAD 'path'`;
   * 2) `LOAD spatial` (local cache; works fully offline);
   * 3) fall back to `INSTALL spatial; LOAD spatial`.
   * On failure a timestamp is recorded and `false` is returned quickly for 5 minutes (retries after expiry instead of permanent degradation).
   */
  async ensureSpatial(): Promise<boolean> {
    if (this.spatialLoaded) return true
    if (this.spatialFailedAt && Date.now() - this.spatialFailedAt < SPATIAL_RETRY_MS) return false
    // 兼容旧版测试/调用方设置的 spatialTried 标志（无时间戳时视为不可用；带失败时间戳时按 5 分钟窗口重试）
    if ((this as unknown as { spatialTried?: boolean }).spatialTried === true && !this.spatialFailedAt) return false
    await this.init()
    if (this.spatialExtensionPath) {
      const p = this.spatialExtensionPath.replace(/\\/g, '/').replace(/'/g, "''")
      for (const stmt of [`LOAD '${p}'`, `LOAD spatial FROM '${p.replace(/\/[^/]*$/, '')}'`]) {
        try {
          await this.exec(stmt)
          this.spatialLoaded = true
          this.spatialFailedAt = 0
          return true
        } catch { /* 继续回退 / fall through */ }
      }
    }
    try {
      await this.exec('LOAD spatial')
      this.spatialLoaded = true
      this.spatialFailedAt = 0
      return true
    } catch { /* 本地缓存未命中，尝试联网安装 / not cached locally; try installing */ }
    try {
      await this.exec('INSTALL spatial')
      await this.exec('LOAD spatial')
      this.spatialLoaded = true
      this.spatialFailedAt = 0
      return true
    } catch {
      this.spatialFailedAt = Date.now()
      ;(this as unknown as { spatialTried?: boolean }).spatialTried = true
      return false
    }
  }

  /**
   * 惰性加载 `sqlite` 扩展（SQLite 数据库只读附加）：本地缓存优先，失败回退联网安装，5 分钟失败退避。
   * Lazily load the `sqlite` extension (read-only SQLite attach): cached load first, install fallback, 5-minute retry window.
   */
  async ensureSqlite(): Promise<boolean> {
    if (this.sqliteLoaded) return true
    if (this.sqliteFailedAt && Date.now() - this.sqliteFailedAt < SPATIAL_RETRY_MS) return false
    await this.init()
    try {
      await this.exec('LOAD sqlite')
      this.sqliteLoaded = true
      this.sqliteFailedAt = 0
      return true
    } catch { /* 本地缓存未命中，尝试联网安装 / not cached locally; try installing */ }
    try {
      await this.exec('INSTALL sqlite')
      await this.exec('LOAD sqlite')
      this.sqliteLoaded = true
      this.sqliteFailedAt = 0
      return true
    } catch {
      this.sqliteFailedAt = Date.now()
      return false
    }
  }


  /** Arrow IPC 导出是否可用。Node Neo 当前尚未提供该 API。 / Whether Arrow IPC export is available. Node Neo does not yet provide this API. */
  get hasArrow(): boolean {
    return this.arrowLoaded
  }

  /**
   * Node Neo 尚未提供 Arrow IPC 导出。保留此兼容接口，让上层稳定回退到 JS 行转换路径。
   * Node Neo does not yet provide Arrow IPC export. Kept as a compatibility stub so callers reliably fall back to JS row conversion.
   */
  async ensureArrow(): Promise<boolean> {
    if (this.arrowLoaded) return true
    if (this.arrowTried) return false
    this.arrowTried = true
    return false
  }

  /**
   * Node Neo 尚未支持 Arrow IPC 导出；调用方以 null 回退到既有的 JS 行转换路径。
   * Node Neo does not yet support Arrow IPC export; callers receive `null` and fall back to JS row conversion.
   */
  async arrowIpc(_sql: string): Promise<Uint8Array | null> {
    await this.ensureArrow()
    return null
  }

  /** 下一个表名（进程内递增，跨会话全局唯一）。 / Generate the next table name (monotonically increasing per process, globally unique across sessions). */
  nextTableName(): string {
    return `duckdb_${++this.seq}`
  }

  /**
   * 为 SQL Console 会话开启独立 `DuckDBConnection`（共享同一 `:memory:` 实例；TEMP 对象随连接隔离并自动清理）。
   * Open an independent `DuckDBConnection` for a SQL Console session (shares the same `:memory:` instance; TEMP objects are connection-isolated and auto-cleaned).
   */
  async connect(): Promise<DuckDBConnection> {
    await this.init()
    return this.db!.connect()
  }

  /** 当前引擎是否已初始化且存活。 / Whether the engine is initialized and alive. */
  isRunning(): boolean {
    return !!this.db && !!this.conn
  }

  /**
   * pin 内存表，阻止 LRU 驱逐（SQL Console 图层引用表时使用）；owner 用于批量解绑。
   * Pin an in-memory table to prevent LRU eviction (used when SQL Console layer views reference it); `owner` enables bulk unpin.
   */
  pinTable(name: string, owner = 'sql-studio'): void {
    let owners = this.pins.get(name)
    if (!owners) {
      owners = new Set()
      this.pins.set(name, owners)
    }
    owners.add(owner)
  }

  /** 解除某个 owner（省略则解除全部）对表的 pin；返回该表是否仍被其他 owner pin。 / Release pin(s) for an owner (or all); returns whether the table remains pinned by any other owner. */
  unpinTable(name: string, owner?: string): boolean {
    const owners = this.pins.get(name)
    if (!owners) return false
    if (owner === undefined) {
      this.pins.delete(name)
      return false
    }
    owners.delete(owner)
    if (owners.size === 0) {
      this.pins.delete(name)
      return false
    }
    return true
  }

  /** 解除某个 owner 名下的全部 pin（会话销毁时调用）。 / Release all pins held by an owner (called on session disposal). */
  unpinOwner(owner: string): void {
    for (const [name, owners] of [...this.pins.entries()]) {
      owners.delete(owner)
      if (owners.size === 0) this.pins.delete(name)
    }
  }

  /** 表是否被任意 owner pin。 / Whether the table is pinned by any owner. */
  isPinned(name: string): boolean {
    return (this.pins.get(name)?.size ?? 0) > 0
  }

  /** 当前所有被 pin 的表名（诊断/测试用）。 / All currently pinned table names (diagnostics/tests). */
  pinnedTableNames(): string[] {
    return [...this.pins.keys()]
  }

  /** 当前引擎里还活着的表名（诊断/测试用）。 / List active table names currently tracked by the engine (for diagnostics/tests). */
  tableNames(): string[] {
    return [...this.tables.keys()]
  }

  /** 单条 SQL → 行数组。Promise.race 兜底超时。 / Execute a single SQL query returning row objects, guarded by a timeout timer. */
  async run(sql: string, params?: unknown[]): Promise<DuckDbRow[]> {
    await this.init()
    const conn = this.conn as DuckDBConnection
    return new Promise<DuckDbRow[]>((resolve, reject) => {
      let done = false
      const timer = setTimeout(() => {
        if (done) return
        done = true
        reject(new Error(`DuckDB 查询超时（>${this.opts.timeoutMs}ms）：${sql.slice(0, 120)}`))
      }, this.opts.timeoutMs)
      void conn.runAndReadAll(sql, params as never).then((reader) => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(reader.getRowObjectsJS() as DuckDbRow[])
      }, (err: unknown) => {
        if (done) return
        done = true
        clearTimeout(timer)
        reject(err)
      })
    })
  }

  /**
   * 专供大点图层的列式、分块读取：SQL 必须只返回 lon、lat 两列。
   * Columnar chunked reader tailored for large point layers: SQL must return only `lon` and `lat` columns.
   *
   * 不创建 `{ lon, lat }` 行对象；Node Neo 每次只暴露一个 DuckDB data chunk，坐标直接写入
   * interleaved Float64Array，供 GeoArrow 构造使用。空值、非数值和越界坐标与 rowsToGeoJSON
   * 保持同一过滤语义。此接口刻意不取代 run()，避免普通 SQL 工具失去通用的行对象返回值。
   * Avoids allocating `{ lon, lat }` row objects; streams DuckDB data chunks directly into an
   * interleaved `Float64Array` for GeoArrow construction. Nulls, non-numbers, and out-of-range coordinates
   * follow the same filtering rules as `rowsToGeoJSON`. Intentionally separate from `run()` so general SQL tools keep generic row objects.
   */
  async readPointCoordinates(sql: string): Promise<Float64Array> {
    await this.init()
    const conn = this.conn as DuckDBConnection
    return new Promise<Float64Array>((resolve, reject) => {
      let done = false
      const timer = setTimeout(() => {
        if (done) return
        done = true
        reject(new Error(`DuckDB 坐标读取超时（>${this.opts.timeoutMs}ms）：${sql.slice(0, 120)}`))
      }, this.opts.timeoutMs)
      void (async () => {
        let positions = new Float64Array(8192)
        let size = 0
        const push = (lon: number, lat: number): void => {
          if (size + 2 > positions.length) {
            const grown = new Float64Array(positions.length * 2)
            grown.set(positions)
            positions = grown
          }
          positions[size++] = lon
          positions[size++] = lat
        }
        const result = await conn.stream(sql)
        for await (const chunk of result) {
          const lons = chunk.getColumnValues(0)
          const lats = chunk.getColumnValues(1)
          const count = Math.min(lons.length, lats.length)
          for (let i = 0; i < count; i++) {
            const lonRaw = lons[i]
            const latRaw = lats[i]
            if (lonRaw == null || latRaw == null) continue
            const lon = Number(lonRaw)
            const lat = Number(latRaw)
            if (!Number.isFinite(lon) || !Number.isFinite(lat) || lon < -180 || lon > 180 || lat < -90 || lat > 90) continue
            push(lon, lat)
          }
        }
        return positions.subarray(0, size)
      })().then((positions) => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(positions)
      }, (err: unknown) => {
        if (done) return
        done = true
        clearTimeout(timer)
        reject(err)
      })
    })
  }

  /** 执行无结果语句（CREATE/DROP/SET），用默认超时兜底。 / Execute a result-less statement (CREATE/DROP/SET) with the default timeout guard. */
  exec(sql: string): Promise<void> {
    return this.execTimed(sql, this.opts.timeoutMs)
  }

  /** 带指定超时（ms）的无结果语句；大表建表/灌表（read_csv/ST_Read/子集 CTAS）用长超时防误掐。 / Execute a result-less statement with a custom timeout (ms); large table ingestion uses a longer timeout to avoid premature cancellation. */
  private async execTimed(sql: string, timeoutMs: number): Promise<void> {
    await this.init()
    const conn = this.conn as DuckDBConnection
    return new Promise<void>((resolve, reject) => {
      let done = false
      const timer = setTimeout(() => {
        if (done) return
        done = true
        reject(new Error(`DuckDB 语句超时（>${timeoutMs}ms）：${sql.slice(0, 120)}`))
      }, timeoutMs)
      void conn.run(sql).then(() => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve()
      }, (err: unknown) => {
        if (done) return
        done = true
        clearTimeout(timer)
        reject(err)
      })
    })
  }

  /**
   * 从 CSV 建内存表（read_csv 一次扫描，之后查询走内存表毫秒级）。
   * table 必须是 nextTableName() 产出的新名字。返回总行数 + 列名。
   * Create an in-memory table from a CSV file (single `read_csv` scan; subsequent queries run in milliseconds).
   * `table` must be a fresh name from `nextTableName()`. Returns total row count and column names.
   */
  async createTableFromCsv(table: string, csvPath: string): Promise<{ count: number; columns: string[] }> {
    // 首列加稳定行号 __rid（源文件行序，row_number 一次定序，表生命周期内不变）：
    // arrow 几何列点击回查属性靠它（DuckDB 无 rowid() 伪列）；用户列里若恰好叫 __rid 会撞名，视为保留名。
    // Prepend stable row ID `__rid` (source file row order via `row_number`, immutable for table lifetime):
    // used by Arrow geometry click-picking to look up attributes (DuckDB has no `rowid()` pseudo-column); `__rid` is treated as reserved.
    await this.execTimed(`CREATE TABLE ${table} AS SELECT row_number() OVER () - 1 AS ${DUCK_RID}, * FROM read_csv(${sqlString(csvPath)}, header=true, auto_detect=true, sample_size=-1, union_by_name=true)`, INGEST_TIMEOUT_MS)
    const info = await this.tableInfo(table)
    this.tables.set(table, { rows: info.count, lastUsed: Date.now() })
    await this.evictLru()
    return info
  }

  /**
   * 从 JS 解析的 GeoJSON 要素灌内存表（SHP/GeoJSON/上传共用：统一走 DuckDB + arrow 管道）。
   * 写临时 .geojson → spatial `ST_Read`（GEOMETRY 列自动识别，attrs 保类型），读完删临时文件。
   * 返回行数 + 列名 + 几何列名。table 必须是 nextTableName() 产出的新名字。
   * Ingest JS-parsed GeoJSON features into an in-memory table (shared by SHP/GeoJSON/uploads via the unified DuckDB + Arrow pipeline).
   * Writes a temporary `.geojson` -> spatial `ST_Read` (auto-detects GEOMETRY column and preserves attribute types), then removes the temp file.
   * Returns row count, column names, and geometry column name. `table` must come from `nextTableName()`.
   */
  async createTableFromGeoJson(
    table: string,
    fc: FeatureCollection,
  ): Promise<{ count: number; columns: string[]; geomColumn: string | null }> {
    const path = join(tmpdir(), `dsh-duckmap-import-${process.pid}-${++this.ingestSeq}.geojson`)
    try {
      writeFileSync(path, JSON.stringify(fc), 'utf8')
      if (!(await this.ensureSpatial())) throw new Error('空间扩展未加载（ST_Read 需要 DuckDB spatial）')
      await this.execTimed(`CREATE TABLE ${table} AS SELECT row_number() OVER () - 1 AS ${DUCK_RID}, * FROM ST_Read(${sqlString(path)})`, INGEST_TIMEOUT_MS)
    } finally {
      try { rmSync(path, { force: true }) } catch { /* 清理失败忽略 / Ignore cleanup errors */ }
    }
    const desc = await this.describe(table)
    const geomColumn = desc.find((c) => c.type.startsWith('GEOMETRY'))?.name ?? null
    const info = await this.tableInfo(table)
    this.tables.set(table, { rows: info.count, lastUsed: Date.now() })
    await this.evictLru()
    return { count: info.count, columns: desc.map((c) => c.name), geomColumn }
  }

  /**
   * 从 Parquet 文件建内存表（DuckDB 内建 read_parquet，不需要 spatial 扩展）。
   * Create an in-memory table from a Parquet file (DuckDB built-in read_parquet; no spatial needed).
   */
  async createTableFromParquet(table: string, path: string): Promise<{ count: number; columns: string[] }> {
    await this.execTimed(
      `CREATE TABLE ${table} AS SELECT row_number() OVER () - 1 AS ${DUCK_RID}, * FROM read_parquet(${sqlString(path)})`,
      INGEST_TIMEOUT_MS,
    )
    const info = await this.tableInfo(table)
    this.tables.set(table, { rows: info.count, lastUsed: Date.now() })
    await this.evictLru()
    return info
  }

  /**
   * 建一张 WKB 几何 BLOB 表（无 spatial 依赖）：__rid BIGINT + __wkb BLOB + 属性列。
   * 供 JS 解析器（KML/GPX/TopoJSON/GeoJSONL/FGB/GPKG 回退）大批量流式入库；配合 insertWkbBatch 分批写入。
   * Create a WKB-blob table (no spatial dependency): `__rid BIGINT + __wkb BLOB + attribute columns`.
   * Used by JS fallback parsers for large streaming ingestion; fill with `insertWkbBatch`.
   */
  async createTableFromWkbRows(table: string, columns: WkbColumn[]): Promise<void> {
    const defs = [
      `${DUCK_RID} BIGINT`,
      '__wkb BLOB',
      ...columns.map((c) => `${quoteIdent(c.name)} ${c.type}`),
    ].join(', ')
    await this.execTimed(`CREATE TABLE ${table} (${defs})`, INGEST_TIMEOUT_MS)
    this.tables.set(table, { rows: 0, lastUsed: Date.now() })
    await this.evictLru()
  }

  /** 向 WKB 表批量插入行（参数化多行 INSERT，每批控制在 4000 个占位符内）。 / Batch-insert rows into a WKB table (parameterized multi-row INSERT capped at 4000 placeholders per batch). */
  async insertWkbBatch(table: string, columns: WkbColumn[], rows: WkbBatchRow[]): Promise<void> {
    if (rows.length === 0) return
    await this.init()
    const conn = this.conn as DuckDBConnection
    const width = columns.length + 2
    const perBatch = Math.max(1, Math.floor(4000 / width))
    const colSql = [quoteIdent(DUCK_RID), quoteIdent('__wkb'), ...columns.map((c) => quoteIdent(c.name))].join(', ')
    for (let start = 0; start < rows.length; start += perBatch) {
      const chunk = rows.slice(start, start + perBatch)
      const placeholders = chunk.map(() => `(${Array.from({ length: width }, () => '?').join(', ')})`).join(', ')
      const sql = `INSERT INTO ${table} (${colSql}) VALUES ${placeholders}`
      const values: Array<unknown> = []
      for (const r of chunk) {
        values.push(r.rid)
        values.push(r.wkb ? new DuckDBBlobValue(r.wkb) : null)
        for (let i = 0; i < columns.length; i++) {
          const v = r.values[i]
          values.push(v === undefined ? null : v)
        }
      }
      await new Promise<void>((resolve, reject) => {
        let done = false
        const timer = setTimeout(() => {
          if (done) return
          done = true
          reject(new Error(`DuckDB 批量插入超时（>${INGEST_TIMEOUT_MS}ms）：${table}`))
        }, INGEST_TIMEOUT_MS)
        void conn.run(sql, values as never).then(() => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve()
        }, (err: unknown) => {
          if (done) return
          done = true
          clearTimeout(timer)
          reject(err)
        })
      })
    }
    const ref = this.tables.get(table)
    if (ref) {
      ref.rows += rows.length
      ref.lastUsed = Date.now()
      this.tables.set(table, ref)
    }
    await this.evictLru()
  }

  /**
   * 用 DuckDB spatial `ST_Read_Meta(path)` 枚举数据源内部图层（driver + layers[name/featureCount/geometryType/fields/crs]）。
   * spatial 不可用或调用失败返回 null，由调用方走 JS 枚举兜底。
   * Enumerate layers via spatial `ST_Read_Meta(path)`. Returns null when spatial is unavailable or the call fails, letting callers fall back to JS enumeration.
   */
  async inspectVectorLayers(path: string): Promise<VectorMetaInfo | null> {
    try {
      if (!(await this.ensureSpatial())) return null
      const rows = await this.run(`SELECT * FROM ST_Read_Meta(${sqlString(path)})`)
      const row = rows[0]
      if (!row) return null
      const driver = String(row.driver_short_name ?? row.driver_long_name ?? '')
      const rawLayers = row.layers
      const list = Array.isArray(rawLayers) ? rawLayers : []
      const layers: VectorMetaInfo['layers'] = []
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const o = item as Record<string, unknown>
        const name = o.name == null ? '' : String(o.name)
        if (!name) continue
        const fcRaw = o.feature_count
        const featureCount = typeof fcRaw === 'number' && Number.isFinite(fcRaw)
          ? fcRaw
          : typeof fcRaw === 'bigint'
            ? Number(fcRaw)
            : undefined
        const fieldsRaw = Array.isArray(o.fields) ? o.fields : []
        const fields = fieldsRaw
          .map((f) => (typeof f === 'string' ? f : f && typeof f === 'object' ? String((f as Record<string, unknown>).name ?? '') : ''))
          .filter((s) => s.length > 0)
        const geoFieldsRaw = Array.isArray(o.geometry_fields) ? o.geometry_fields : []
        const gf0 = geoFieldsRaw[0] && typeof geoFieldsRaw[0] === 'object' ? geoFieldsRaw[0] as Record<string, unknown> : undefined
        let geometryType: string | undefined
        if (gf0) {
          const gt = gf0.geometry_type ?? gf0.type
          if (typeof gt === 'string' && gt) geometryType = gt
        }
        let crs: string | undefined
        if (gf0) {
          const c = gf0.crs
          if (c && typeof c === 'object') {
            const co = c as Record<string, unknown>
            const auth = co.auth_name ?? co.authority
            const code = co.auth_code ?? co.code
            if (typeof auth === 'string' && auth.toUpperCase() === 'EPSG' && code != null) crs = `EPSG:${String(code)}`
            else if (typeof co.name === 'string' && /wgs.*84|4326/i.test(co.name)) crs = 'EPSG:4326'
            else if (typeof auth === 'string' && auth && code != null) crs = `${auth}:${String(code)}`
          }
        }
        layers.push({
          name,
          ...(featureCount !== undefined ? { featureCount } : {}),
          ...(geometryType ? { geometryType } : {}),
          ...(fields.length > 0 ? { fields } : {}),
          ...(crs ? { crs } : {}),
        })
      }
      return { driver, layers }
    } catch {
      return null
    }
  }

  /**
   * 从本地矢量文件（.shp/.gdb/.gpkg/.kml/.tab/.mif，GDAL 支持）直接建内存表：spatial `ST_Read` 一次扫描，
   * 之后查询走内存表。不再先经 shpjs 把全量要素物化成 JS geojson（超大 .shp 优化路径）。
   * opts.layer：GDB/GPKG 等多图层源可选 GDAL 图层名（duckdb ≥1.4 命名参数 `layer =>`）；找不到该图层抛中文错误。
   * 几何列经 detectGeomColumn/detectGeomFormat 判定（GEOMETRY 或 WKB BLOB），列名常见 geom/wkb_geometry。
   * 返回总行数 + 列名 + 几何列名 + 格式。table 必须是 nextTableName() 产出的新名字。
   * Create an in-memory table directly from a local vector file (`.shp`/`.gdb`/`.gpkg`/`.kml`/`.tab`/`.mif` via GDAL): single spatial `ST_Read` scan,
   * avoiding materializing all features into JS GeoJSON via `shpjs` first (fast path for very large `.shp` files).
   * `opts.layer`: optional GDAL layer name for multi-layer sources like GDB/GPKG (DuckDB >=1.4 named arg `layer =>`); throws if layer is missing.
   * Geometry column is detected via `detectGeomColumn`/`detectGeomFormat` (GEOMETRY or WKB BLOB, typically `geom`/`wkb_geometry`).
   * Returns total row count, column names, geometry column name, and format. `table` must come from `nextTableName()`.
   */
  async createTableFromVector(
    table: string,
    path: string,
    opts: { layer?: string } = {},
  ): Promise<VectorTableInfo> {
    if (!(await this.ensureSpatial())) {
      throw new Error('矢量文件（shp/gdb/gpkg/kml/tab/mif）读取需要 DuckDB spatial 扩展（首次需联网 INSTALL spatial，之后本地缓存）')
    }
    const layer = typeof opts.layer === 'string' && opts.layer.trim() ? opts.layer.trim() : ''
    const plainSrc = `ST_Read(${sqlString(path)})`
    const createFrom = (src: string): Promise<void> =>
      this.execTimed(`CREATE TABLE ${table} AS SELECT row_number() OVER () - 1 AS ${DUCK_RID}, * FROM ${src}`, INGEST_TIMEOUT_MS)

    if (layer) {
      const withLayer = `ST_Read(${sqlString(path)}, layer => '${layer.replace(/'/g, "''")}')`
      try {
        await createFrom(withLayer)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (/could not be found in dataset|layer\s*'[^']*'\s*could not be found/i.test(msg)) {
          throw new Error(
            `矢量数据源「${path}」中找不到图层「${layer}」（多图层如 .gdb/.gpkg 需传 GDAL 图层名，缺省读第一层）`,
          )
        }
        if (/parser error|syntax error|unexpected token/i.test(msg)) {
          // 旧版 duckdb 不支持 layer => 命名参数：退化读默认层。 / Older DuckDB lacks `layer =>` named argument support: fall back to reading the default layer.
          await createFrom(plainSrc)
        } else {
          throw this.vectorOpenError(err, path)
        }
      }
    } else {
      try {
        await createFrom(plainSrc)
      } catch (err) {
        throw this.vectorOpenError(err, path)
      }
    }

    const info = await this.tableInfo(table)
    this.tables.set(table, { rows: info.count, lastUsed: Date.now() })
    await this.evictLru()
    const desc = await this.describe(table)
    const geomName = detectGeomColumn(desc)
    const geomCol = geomName ? desc.find((c) => c.name === geomName) ?? null : null
    const geomFormat = geomCol ? detectGeomFormat(geomCol) : null
    return {
      count: info.count,
      columns: desc.map((c) => c.name),
      geomCol: geomCol ? geomCol.name : null,
      geomFormat,
    }
  }

  /** ST_Read 打开失败的 IO 错误 → 中文可懂（.shp/.tab 需兄弟文件，.gdb 是目录）。 / Translate `ST_Read` open IO errors into clear user-facing diagnostics (`.shp`/`.tab` need sidecar files; `.gdb` is a directory). */
  private vectorOpenError(err: unknown, path: string): Error {
    const msg = err instanceof Error ? err.message : String(err)
    if (/IO Error|Cannot open|could not open|No such file|not found|无法打开|系统找不到/i.test(msg)) {
      return new Error(
        `无法打开矢量文件「${path}」：请确认路径存在且文件完整（.shp/.tab 需同目录的 .dbf/.shx/.prj 等配套文件；.gdb 是文件夹需指到目录本身）`,
      )
    }
    return err instanceof Error ? err : new Error(String(err))
  }

  /**
   * 从 base 表 + WHERE 子句物化新表（筛选结果，链式筛选用）。whereClause 已内联转义
   * （engine 侧不绑定参数，DDL 场景 exec 不支持参数化）。返回新表行数。
   * Materialize a new table from `baseTable` + `whereClause` (filter result for chained filtering). `whereClause` has inline-escaped literals
   * (DDL `exec` does not support bound parameters). Returns the row count of the new table.
   */
  async createFilterTable(newTable: string, baseTable: string, whereClause: string): Promise<number> {
    await this.execTimed(`CREATE TABLE ${newTable} AS SELECT * FROM ${baseTable} ${whereClause}`, INGEST_TIMEOUT_MS)
    const info = await this.tableInfo(newTable)
    this.tables.set(newTable, { rows: info.count, lastUsed: Date.now() })
    await this.evictLru()
    return info.count
  }

  /** 表的信息：总行数 + 列名（DESCRIBE）。 / Table metadata: total row count + column names (via DESCRIBE). */
  async tableInfo(table: string): Promise<{ count: number; columns: string[] }> {
    const rows = await this.run(`SELECT count(*) AS count FROM ${table}`)
    const desc = await this.describe(table)
    return {
      count: Number(rows[0]?.count ?? 0),
      columns: desc.map((c) => c.name),
    }
  }

  /** DESCRIBE 列定义（含类型文本，几何列识别用）。 / DESCRIBE column definitions (including type strings for geometry column detection). */
  async describe(table: string): Promise<DuckColumn[]> {
    const desc = await this.run(`DESCRIBE ${table}`)
    return desc.map((r) => ({
      name: String(r.column_name ?? r.name),
      type: String(r.column_type ?? r.type ?? ''),
    }))
  }

  /**
   * 检出 GEOMETRY 列里全部非零 SRID（去重）。
   * `probeFailed=true` = ST_SRID 本身不可用（**探测失败，不等于"数据没有 SRID"**）——
   * 这两种情况的后果完全不同，必须分开返回，否则上层无法如实告知用户。
   * Detect all distinct non-zero SRIDs in a GEOMETRY column.
   * `probeFailed=true` means `ST_SRID` itself is unavailable (**probe failure, not "data has no SRID"**)—
   * these two cases have very different implications and must be distinguished so callers can report accurately.
   */
  async detectSrids(table: string, column: string): Promise<{ srids: number[]; probeFailed: boolean }> {
    try {
      const rows = await this.run(
        `SELECT DISTINCT ST_SRID(${quoteIdent(column)}) AS srid FROM ${table} `
        + `WHERE ${quoteIdent(column)} IS NOT NULL AND ST_SRID(${quoteIdent(column)}) <> 0`,
      )
      const out: number[] = []
      for (const r of rows) {
        const s = Number(r.srid)
        if (Number.isFinite(s) && s > 0) out.push(s)
      }
      return { srids: [...new Set(out)], probeFailed: false }
    } catch {
      return { srids: [], probeFailed: true } // ST_SRID 不可用 → 只能假设 WGS84 / ST_SRID unavailable -> can only assume WGS84
    }
  }

  /** 自动检出 GEOMETRY 列的源坐标系。 / Auto-detect the source CRS of a GEOMETRY column. */
  async detectSourceCrs(table: string, column: string): Promise<SourceCrsInfo> {
    const { srids, probeFailed } = await this.detectSrids(table, column)
    if (probeFailed) return { crs: null, mixed: false, srids, status: 'assumed-probe-failed' }
    if (srids.length > 1) return { crs: null, mixed: true, srids, status: 'mixed' }
    if (srids.length === 0) return { crs: null, mixed: false, srids, status: 'assumed-undefined' }
    const srid = srids[0]!
    return { crs: srid === 4326 ? null : `EPSG:${srid}`, mixed: false, srids, status: 'declared' }
  }

  /** 触摸表（更新 LRU 时间戳；后续筛选工具使用前调用）。 / Touch table (refresh LRU timestamp before subsequent filter/query operations). */
  touch(table: string): void {
    const ref = this.tables.get(table)
    if (ref) {
      ref.lastUsed = Date.now()
      this.tables.set(table, ref)
    }
  }

  /** 随机抽样 n 行（reservoir，DuckDB `USING SAMPLE`，大文件显示子集用）。 / Randomly sample `n` rows (reservoir sampling via DuckDB `USING SAMPLE`, used for large-file display subsets). */
  async sampleRows(table: string, n: number, where?: { clause: string; params: unknown[] }): Promise<DuckDbRow[]> {
    this.touch(table)
    const src = where?.clause ? `(SELECT * FROM ${table} ${where.clause})` : table
    return this.run(`SELECT * FROM ${src} USING SAMPLE ${Math.max(1, Math.floor(n))} ROWS`, where?.params)
  }

  /** 普通查询：SELECT * FROM <table> <suffix>（suffix 如 "WHERE ... LIMIT n"）。 / Standard query: `SELECT * FROM <table> <suffix>` (e.g. `suffix` = `"WHERE ... LIMIT n"`). */
  async query(table: string, suffix: string, params?: unknown[]): Promise<DuckDbRow[]> {
    this.touch(table)
    return this.run(`SELECT * FROM ${table} ${suffix}`, params)
  }

  /** 删除表并释放内存。表不存在时静默。 / Drop table and free memory; no-op if the table does not exist. */
  async dropTable(table: string): Promise<void> {
    this.tables.delete(table)
    this.pins.delete(table)
    if (!this.conn) return
    try {
      await this.exec(`DROP TABLE IF EXISTS ${table}`)
    } catch {
      // 表可能已被清/不存在，忽略。 / Table may already be dropped or absent; ignore.
    }
  }

  /** 关闭引擎（插件卸载/进程退出）。 / Close engine (on plugin unload or process exit). */
  async close(): Promise<void> {
    this.tables.clear()
    this.pins.clear()
    const conn = this.conn
    const db = this.db
    this.conn = null
    this.db = null
    this.initPromise = null
    try { conn?.closeSync() } catch { /* 已关闭时忽略 / Ignore if already closed */ }
    try { db?.closeSync() } catch { /* 已关闭时忽略 / Ignore if already closed */ }
  }

  /** LRU：总行数超上限时按最久未用优先 DROP，直到达标。 / LRU eviction: drop least-recently-used tables first when total row count exceeds `maxTotalRows`. */
  private async evictLru(): Promise<void> {
    let total = 0
    for (const ref of this.tables.values()) total += ref.rows
    if (total <= this.opts.maxTotalRows) return
    const order = [...this.tables.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed)
    for (const [name, ref] of order) {
      if (total <= this.opts.maxTotalRows) break
      // 被 pin 的表（如 SQL Console 正在查询的图层表）不参与 LRU 驱逐 / Pinned tables (e.g. referenced by SQL Console) are exempt from LRU eviction
      if (this.isPinned(name)) continue
      await this.dropTable(name)
      total -= ref.rows
    }
  }
}

/** 进程级懒单例（插件多次加载共享同一引擎）。测试注入独立引擎走 registerDuckDbTools 的 opts.engine。 / Process-wide lazy singleton (shared across plugin reloads). Tests inject isolated engines via `registerDuckDbTools` `opts.engine`. */
let engine: DuckDbEngine | null = null

export function getDuckDb(opts?: DuckDbOptions): DuckDbEngine {
  if (!engine) engine = new DuckDbEngine(opts)
  return engine
}

/** SQL 字符串字面量：反斜杠归一化为正斜杠 + 单引号翻倍转义。 / SQL string literal: normalize backslashes to forward slashes and escape single quotes by doubling. */
function sqlString(p: string): string {
  return `'${p.replace(/\\/g, '/').replace(/'/g, "''")}'`
}
