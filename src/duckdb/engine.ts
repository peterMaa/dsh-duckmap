/**
 * DuckDB host 引擎（:memory: 懒建 + 连接/建表/查询/Arrow IPC/抽样）。
 * 拆分自 src/duckdb.ts；类型见 ./types.js、几何与行转换见 ./geometry.js。
 * DuckDB host engine (lazy `:memory:` initialization + connection/table creation/query/Arrow IPC/sampling).
 * Split from `src/duckdb.ts`; see `./types.js` for types and `./geometry.js` for geometry & row conversion.
 */
import type { DuckColumn, DuckDbOptions, DuckDbRow, VectorTableInfo } from './types.js'
import { DUCK_RID, detectGeomColumn, detectGeomFormat, quoteIdent, type SourceCrsInfo } from './geometry.js'
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api'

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

export class DuckDbEngine {
  private db: DuckDBInstance | null = null
  private conn: DuckDBConnection | null = null
  private initPromise: Promise<void> | null = null
  private readonly tables = new Map<string, TableRef>()
  private seq = 0
  private ingestSeq = 0
  private readonly opts: Required<DuckDbOptions>
  private spatialLoaded = false
  private spatialTried = false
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
  }

  /** 小文件「常规加载」阈值（工具用它决定是否保留内存表）。 / Small-file "standard load" threshold (used by tools to decide whether to retain an in-memory table). */
  get threshold(): number {
    return this.opts.papaparseThreshold
  }

  /** spatial 扩展是否已加载（in-polygon 等几何函数可用）。 / Whether the `spatial` extension is loaded (enabling geometry functions such as point-in-polygon). */
  get hasSpatial(): boolean {
    return this.spatialLoaded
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
  }

  /**
   * 惰性加载 spatial 扩展（`INSTALL spatial` 首次需联网下载，之后本地缓存）。
   * 离线失败不抛（hasSpatial=false），由调用方决定降级；只试一次。
   * Lazily load the `spatial` extension (`INSTALL spatial` downloads once online and caches locally thereafter).
   * Does not throw when offline (`hasSpatial=false`), letting callers degrade gracefully; tried at most once.
   */
  async ensureSpatial(): Promise<boolean> {
    if (this.spatialLoaded) return true
    if (this.spatialTried) return false
    this.spatialTried = true
    try {
      await this.exec('INSTALL spatial')
      await this.exec('LOAD spatial')
      this.spatialLoaded = true
      return true
    } catch {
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
