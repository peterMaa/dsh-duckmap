/**
 * 多数据库源运行时管理器（仅 host 侧）：
 * - 持久化至 `~/.dsh/webgis-datasources.json`，首次启动自动从已有 PostGIS 配置幂等迁移为 `pg_default`；
 * - 密码统一存 DSH `ctx.credentials`（不落盘明文）；
 * - 支持 PostgreSQL/PostGIS 与 DuckDB 文件（只读）的连接测试、表与几何列浏览、以及直接将含几何的表加载为地图图层。
 *
 * Multi-datasource runtime manager (host side only):
 * - persists to `~/.dsh/webgis-datasources.json`; on first start an existing PostGIS config is idempotently migrated to `pg_default`;
 * - passwords live in DSH `ctx.credentials` (never written in plaintext);
 * - connection tests, table/geometry-column browsing and loading geometry tables as map layers for PostgreSQL/PostGIS and read-only DuckDB files.
 */
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve as resolvePath } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { DuckDBInstance } from '@duckdb/node-api'
import wkx from 'wkx'
import type { Feature, FeatureCollection, Geometry } from 'geojson'
import {
  buildFeatures,
  createPool,
  effectiveCluster,
  formatSchemaText,
  parseEwkbGeometry,
  sanitizeValue,
  scanSchema,
  testConnection,
  type DbTableInfo,
  type PostgisConfig,
} from './postgis.js'
import {
  emptyDataSourcesStore,
  parseDataSourcesStore,
  passwordRefForSource,
  pickDefaultGeometryColumn,
  removeDataSource,
  setDefaultDataSource,
  toDataSourceView,
  upsertDataSource,
  type DataSourcesStoreData,
  type DbDataSource,
  type DbDataSourceView,
  type DbTableSummary,
} from './datasources.js'
import { RESULT_COLORS, makeResultLayer, type GisLayer } from './geo-processing.js'
import { getDuckDb, normalizeValue, quoteIdent } from './duckdb.js'
import { ingestBigGeojson, type IngestBigResult } from './duckdb/ingestion.js'
import { DECK_FROM } from './render-policy.js'
import { compileWhereToDuckSql, normalizeLayerWhere, parseWhereExpr } from './where-expr.js'

/** 非点要素（线/面）超过该规模即切换 DuckDB Arrow + Deck GPU 渲染，避开 MapLibre geojson-vt 8 万多边形卡死/静默崩溃。 / Above this size non-point features (lines/polygons) switch to DuckDB Arrow + Deck GPU rendering, avoiding MapLibre geojson-vt stalls/silent crashes on 80k+ polygons. */
const BIG_NON_POINT_THRESHOLD = 30_000

const LON_NAMES = new Set(['lon', 'lng', 'longitude', 'x', '经度', 'center_lng', 'center_lon'])
const LAT_NAMES = new Set(['lat', 'latitude', 'y', '纬度', 'center_lat'])
const GEOM_NAME_RE = /^(geom|geometry|wkb_geometry|the_geom|shape|wkt)$/i

function quotePgIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`
}

function detectLonLat(columns: Array<{ name: string; type: string }>): { lon: string; lat: string } | undefined {
  let lon: string | undefined
  let lat: string | undefined
  for (const c of columns) {
    const low = c.name.trim().toLowerCase()
    if (!lon && LON_NAMES.has(low)) lon = c.name
    if (!lat && LAT_NAMES.has(low)) lat = c.name
  }
  return lon && lat ? { lon, lat } : undefined
}

function parseGeoCell(val: unknown): Geometry | null {
  if (val == null) return null
  if (val instanceof Uint8Array || Buffer.isBuffer(val)) {
    try {
      const buf = Buffer.isBuffer(val) ? val : Buffer.from(val)
      return wkx.Geometry.parse(buf).toGeoJSON() as Geometry
    } catch {
      return null
    }
  }
  if (typeof val === 'string') {
    const s = val.trim()
    if (!s) return null
    if (s.startsWith('{')) {
      try {
        const g = JSON.parse(s) as Geometry
        if (g && typeof g === 'object' && typeof (g as { type?: unknown }).type === 'string') return g
      } catch { /* fall through */ }
    }
    const ewkb = parseEwkbGeometry(s)
    if (ewkb) return ewkb.geometry
    try {
      return wkx.Geometry.parse(s).toGeoJSON() as Geometry
    } catch {
      return null
    }
  }
  return null
}

export interface DataSourcesManagerDeps {
  ctx: Context
  storeFile: string
  legacyPostgisFile: string
  getLegacyPostgis: () => PostgisConfig
  syncLegacyPostgis?: (cfg: PostgisConfig) => void
}

export interface DataSourcesManager {
  ensureLoaded(): Promise<DataSourcesStoreData>
  listViews(): Promise<{ defaultSourceId: string; sources: DbDataSourceView[] }>
  getSource(idOrName?: string): Promise<DbDataSource | null>
  resolvePgConfig(src: DbDataSource, overridePassword?: string): Promise<PostgisConfig>
  testDraft(draft: DbDataSource, overridePassword?: string): Promise<{ ok: boolean; message: string }>
  saveSource(src: DbDataSource, opts?: { password?: string; setDefault?: boolean }): Promise<{ defaultSourceId: string; sources: DbDataSourceView[]; saved: DbDataSourceView }>
  deleteSource(id: string): Promise<{ defaultSourceId: string; sources: DbDataSourceView[] }>
  setDefault(id: string): Promise<{ defaultSourceId: string; sources: DbDataSourceView[] }>
  listTables(sourceId?: string, refresh?: boolean): Promise<{ source: DbDataSource; tables: DbTableSummary[]; rawPgTables?: DbTableInfo[]; schemaText: string }>
  queryToLayer(
    sourceId: string | undefined,
    tableFullName: string,
    opts?: {
      sridOverride?: number
      geometryColumn?: string
      where?: string
      layerName?: string
      colorIdx?: number
    },
  ): Promise<{ layer: GisLayer; rowCount: number; cluster: boolean; truncated?: boolean }>
}

let dsLayerSeq = 0

export function createDataSourcesManager(deps: DataSourcesManagerDeps): DataSourcesManager {
  let loaded = false
  let store: DataSourcesStoreData = emptyDataSourcesStore()
  const pgSchemaCache = new Map<string, { at: number; tables: DbTableInfo[] }>()

  async function persist(): Promise<void> {
    await mkdir(dirname(deps.storeFile), { recursive: true })
    await writeFile(deps.storeFile, JSON.stringify({ version: 1, ...store }, null, 2), 'utf8')
  }

  async function ensureLoaded(): Promise<DataSourcesStoreData> {
    if (loaded) return store
    loaded = true
    if (existsSync(deps.storeFile)) {
      try {
        store = parseDataSourcesStore(await readFile(deps.storeFile, 'utf8'))
        return store
      } catch {
        store = emptyDataSourcesStore()
      }
    }
    // 幂等迁移已有 PostGIS 配置为默认数据源 pg_default / Idempotently migrate an existing PostGIS config into the default source pg_default
    const legacy = deps.getLegacyPostgis()
    if (legacy.host || legacy.database) {
      if (existsSync(deps.legacyPostgisFile)) {
        const bak = deps.legacyPostgisFile.replace(/\.json$/i, '.bak.json')
        if (!existsSync(bak)) await copyFile(deps.legacyPostgisFile, bak).catch(() => {})
      }
      const migrated: DbDataSource = {
        id: 'pg_default',
        name: legacy.database ? `PostgreSQL (${legacy.database})` : 'PostgreSQL (默认)',
        type: 'postgresql',
        host: legacy.host || 'localhost',
        port: legacy.port ?? 5432,
        database: legacy.database || '',
        user: legacy.user || '',
        passwordRef: 'WEBGIS_POSTGIS_PASSWORD',
        ...(legacy.cluster ? { cluster: legacy.cluster } : {}),
        updatedAt: Date.now(),
      }
      store = { defaultSourceId: migrated.id, sources: [migrated] }
      await persist().catch(() => {})
    }
    return store
  }

  async function readPassword(src: DbDataSource): Promise<string> {
    if (src.type !== 'postgresql') return ''
    const ref = src.passwordRef || passwordRefForSource(src.id)
    const res = await deps.ctx.credentials.resolve(credentialRef(ref)).catch(() => null)
    if (res?.value) return res.value
    if (src.id === 'pg_default') {
      return deps.getLegacyPostgis().password ?? ''
    }
    return ''
  }

  async function resolvePgConfig(src: DbDataSource, overridePassword?: string): Promise<PostgisConfig> {
    const pwd = overridePassword && overridePassword.length > 0 ? overridePassword : await readPassword(src)
    return {
      host: src.host,
      port: src.port ?? 5432,
      database: src.database,
      user: src.user,
      password: pwd,
      cluster: src.cluster,
    }
  }

  async function listViews(): Promise<{ defaultSourceId: string; sources: DbDataSourceView[] }> {
    const st = await ensureLoaded()
    const views: DbDataSourceView[] = []
    for (const s of st.sources) {
      const pwd = s.type === 'postgresql' ? await readPassword(s) : ''
      views.push(toDataSourceView(s, st.defaultSourceId, Boolean(pwd)))
    }
    return { defaultSourceId: st.defaultSourceId, sources: views }
  }

  async function getSource(idOrName?: string): Promise<DbDataSource | null> {
    const st = await ensureLoaded()
    if (!idOrName || !idOrName.trim()) {
      return st.sources.find((s) => s.id === st.defaultSourceId) ?? st.sources[0] ?? null
    }
    const q = idOrName.trim()
    return st.sources.find((s) => s.id === q)
      ?? st.sources.find((s) => s.name.toLowerCase() === q.toLowerCase())
      ?? null
  }

  async function openDuckReadOnly(rawPath: string): Promise<{ absPath: string; db: DuckDBInstance; conn: Awaited<ReturnType<DuckDBInstance['connect']>> }> {
    const absPath = isAbsolute(rawPath) ? rawPath : resolvePath(process.cwd(), rawPath)
    if (!existsSync(absPath)) {
      throw new Error(`DuckDB 文件不存在：${absPath}`)
    }
    const db = await DuckDBInstance.create(absPath, { access_mode: 'READ_ONLY' })
    const conn = await db.connect()
    return { absPath, db, conn }
  }

  async function testDraft(draft: DbDataSource, overridePassword?: string): Promise<{ ok: boolean; message: string }> {
    if (draft.type === 'postgresql') {
      const cfg = await resolvePgConfig(draft, overridePassword)
      const pool = createPool(cfg)
      try {
        const res = await testConnection(pool)
        if (res.ok) {
          return { ok: true, message: `连接成功：${res.version} · ${res.postgis}` }
        }
        return { ok: false, message: res.message }
      } finally {
        await pool.end().catch(() => {})
      }
    }
    if (!draft.filePath) return { ok: false, message: '缺少 DuckDB 文件路径' }
    let conn: Awaited<ReturnType<DuckDBInstance['connect']>> | null = null
    let db: DuckDBInstance | null = null
    try {
      const opened = await openDuckReadOnly(draft.filePath)
      db = opened.db
      conn = opened.conn
      const reader = await conn.runAndReadAll(
        `SELECT COUNT(*)::INTEGER AS cnt FROM information_schema.tables WHERE table_schema NOT IN ('information_schema', 'pg_catalog')`,
      )
      const rows = reader.getRowObjects() as Array<{ cnt?: number }>
      const cnt = Number(rows[0]?.cnt ?? 0)
      return { ok: true, message: `DuckDB 连接成功（只读模式，发现 ${cnt} 张表/视图）` }
    } catch (err) {
      return { ok: false, message: `DuckDB 打开失败：${err instanceof Error ? err.message : String(err)}` }
    } finally {
      try { conn?.closeSync() } catch { /* ignore */ }
      try { db?.closeSync() } catch { /* ignore */ }
    }
  }

  async function saveSource(
    src: DbDataSource,
    opts?: { password?: string; setDefault?: boolean },
  ): Promise<{ defaultSourceId: string; sources: DbDataSourceView[]; saved: DbDataSourceView }> {
    await ensureLoaded()
    const normalized: DbDataSource = src.type === 'postgresql'
      ? { ...src, passwordRef: src.passwordRef || passwordRefForSource(src.id) }
      : { ...src }
    if (normalized.type === 'postgresql' && opts?.password) {
      await deps.ctx.credentials.set(credentialRef(normalized.passwordRef!), opts.password).catch((err: unknown) => {
        deps.ctx.logger.warn('[webgis] 数据源密码写入凭据存储失败: %s', err instanceof Error ? err.message : String(err))
      })
    }
    store = upsertDataSource(store, normalized, opts?.setDefault === true)
    pgSchemaCache.delete(normalized.id)
    await persist()

    // 若当前默认数据源为 PostgreSQL，同步给遗留 PostGIS 配置以保证旧路由/工具一致 / When the default source is PostgreSQL, sync it to the legacy PostGIS config so old routes/tools stay consistent
    if (normalized.type === 'postgresql' && store.defaultSourceId === normalized.id && deps.syncLegacyPostgis) {
      const pgCfg = await resolvePgConfig(normalized, opts?.password)
      deps.syncLegacyPostgis(pgCfg)
    }

    const { defaultSourceId, sources } = await listViews()
    const saved = sources.find((s) => s.id === normalized.id)!
    return { defaultSourceId, sources, saved }
  }

  async function deleteSource(id: string): Promise<{ defaultSourceId: string; sources: DbDataSourceView[] }> {
    await ensureLoaded()
    store = removeDataSource(store, id)
    pgSchemaCache.delete(id)
    await persist()
    return listViews()
  }

  async function setDefault(id: string): Promise<{ defaultSourceId: string; sources: DbDataSourceView[] }> {
    await ensureLoaded()
    store = setDefaultDataSource(store, id)
    await persist()
    const def = store.sources.find((s) => s.id === store.defaultSourceId)
    if (def?.type === 'postgresql' && deps.syncLegacyPostgis) {
      deps.syncLegacyPostgis(await resolvePgConfig(def))
    }
    return listViews()
  }

  async function listTables(
    sourceId?: string,
    refresh = false,
  ): Promise<{ source: DbDataSource; tables: DbTableSummary[]; rawPgTables?: DbTableInfo[]; schemaText: string }> {
    const src = await getSource(sourceId)
    if (!src) throw new Error('尚未配置任何数据库源，请先在插件设置 → 「数据库源」中添加')

    if (src.type === 'postgresql') {
      const cached = !refresh ? pgSchemaCache.get(src.id) : undefined
      let pgTables: DbTableInfo[]
      if (cached && Date.now() - cached.at < 5 * 60_000) {
        pgTables = cached.tables
      } else {
        const cfg = await resolvePgConfig(src)
        const pool = createPool(cfg)
        try {
          pgTables = await scanSchema(pool)
          pgSchemaCache.set(src.id, { at: Date.now(), tables: pgTables })
        } finally {
          await pool.end().catch(() => {})
        }
      }
      const tables: DbTableSummary[] = pgTables.map((t) => {
        const cols = t.columns.map((c) => ({ name: c.name, type: c.dataType }))
        const coordColumns = t.geometryColumns.length === 0 ? detectLonLat(cols) : undefined
        const fullName = t.schema && t.schema !== 'public' ? `${t.schema}.${t.name}` : t.name
        const kind: 'table' | 'view' = t.kind === 'v' || t.kind === 'm' ? 'view' : 'table'
        return {
          schema: t.schema,
          name: t.name,
          fullName,
          kind,
          estimatedRows: t.estimatedRows,
          hasGeometry: t.geometryColumns.length > 0 || Boolean(coordColumns),
          geometryColumns: t.geometryColumns.map((g) => ({
            column: g.column,
            type: g.type,
            srid: g.srid,
            ...(g.hasSpatialIndex ? { hasSpatialIndex: true } : {}),
          })),
          ...(coordColumns ? { coordColumns } : {}),
          columns: cols,
        }
      })
      const schemaText = formatSchemaText(pgTables, { host: src.host, database: src.database })
      return { source: src, tables, rawPgTables: pgTables, schemaText }
    }

    // DuckDB 文件只读表结构浏览 / Read-only table browsing for DuckDB files
    let conn: Awaited<ReturnType<DuckDBInstance['connect']>> | null = null
    let db: DuckDBInstance | null = null
    try {
      const opened = await openDuckReadOnly(src.filePath ?? '')
      db = opened.db
      conn = opened.conn
      // 尽量静默加载已缓存的 spatial 扩展以识别 GEOMETRY 列；离线未装时继续走基础列扫描 / Silently load the cached spatial extension when possible to recognize GEOMETRY columns; if it is not installed offline, continue with the basic column scan
      try { await conn.run('LOAD spatial') } catch { /* ignore */ }
      const tblReader = await conn.runAndReadAll(
        `SELECT table_schema, table_name, table_type FROM information_schema.tables `
        + `WHERE table_schema NOT IN ('information_schema', 'pg_catalog') ORDER BY table_schema, table_name`,
      )
      const tblRows = tblReader.getRowObjects() as Array<{ table_schema: string; table_name: string; table_type: string }>
      // 探测 DuckDB 空间索引（RTREE） / Detect DuckDB spatial indexes (RTREE)
      const duckSpatialIdx = new Set<string>()
      try {
        const idxReader = await conn.runAndReadAll(`SELECT schema_name, table_name, sql FROM duckdb_indexes()`)
        for (const ir of idxReader.getRowObjects() as Array<{ schema_name?: string; table_name?: string; sql?: string }>) {
          const sqlStr = String(ir.sql ?? '')
          if (!/USING\s+RTREE/i.test(sqlStr)) continue
          const m = /\(([^)]+)\)/.exec(sqlStr)
          if (m?.[1]) {
            const colName = m[1].trim().replace(/^"|"$/g, '')
            duckSpatialIdx.add(`${String(ir.schema_name || 'main')}.${String(ir.table_name)}.${colName}`)
          }
        }
      } catch { /* ignore */ }
      const tables: DbTableSummary[] = []
      const lines: string[] = [`DuckDB 文件：${src.filePath}`]
      for (const r of tblRows) {
        const schema = String(r.table_schema || 'main')
        const name = String(r.table_name)
        const fullIdent = `${quoteIdent(schema)}.${quoteIdent(name)}`
        let columns: Array<{ name: string; type: string }> = []
        let rowCount: number | null = null
        try {
          const desc = await conn.runAndReadAll(`DESCRIBE ${fullIdent}`)
          columns = (desc.getRowObjects() as Array<{ column_name?: string; column_type?: string }>).map((c) => ({
            name: String(c.column_name ?? ''),
            type: String(c.column_type ?? ''),
          }))
          const cntRes = await conn.runAndReadAll(`SELECT COUNT(*)::BIGINT AS cnt FROM ${fullIdent}`)
          const cntRows = cntRes.getRowObjects() as Array<{ cnt?: unknown }>
          rowCount = cntRows[0]?.cnt != null ? Number(cntRows[0].cnt) : null
        } catch { /* ignore single broken view */ }

        const geomCols: Array<{ column: string; type: string; srid: number; hasSpatialIndex?: boolean }> = []
        for (const c of columns) {
          const up = c.type.toUpperCase()
          if (up.includes('GEOMETRY') || up.includes('WKB_BLOB') || (up.includes('BLOB') && GEOM_NAME_RE.test(c.name))) {
            const hasIdx = duckSpatialIdx.has(`${schema}.${name}.${c.name}`)
            geomCols.push({ column: c.name, type: c.type, srid: 4326, ...(hasIdx ? { hasSpatialIndex: true } : {}) })
          }
        }
        const coordColumns = geomCols.length === 0 ? detectLonLat(columns) : undefined
        const fullName = schema && schema !== 'main' ? `${schema}.${name}` : name
        tables.push({
          schema,
          name,
          fullName,
          kind: /VIEW/i.test(String(r.table_type)) ? 'view' : 'table',
          estimatedRows: rowCount,
          hasGeometry: geomCols.length > 0 || Boolean(coordColumns),
          geometryColumns: geomCols,
          ...(coordColumns ? { coordColumns } : {}),
          columns,
        })
        lines.push(`- ${fullName} (${rowCount ?? '?'} 行): ${columns.map((c) => `${c.name}:${c.type}`).join(', ')}`)
      }
      return { source: src, tables, schemaText: lines.join('\n') }
    } finally {
      try { conn?.closeSync() } catch { /* ignore */ }
      try { db?.closeSync() } catch { /* ignore */ }
    }
  }

  async function finalizeDbLayer(
    fc: FeatureCollection,
    name: string,
    sourceKind: 'postgis' | 'duckdb',
    thresholds: { askFrom: number; autoClusterFrom: number; maxLoad: number },
    colorIdx: number | undefined,
    truncated: boolean,
  ): Promise<{ layer: GisLayer; rowCount: number; cluster: boolean; truncated?: boolean }> {
    const count = fc.features.length
    const isAllPoints = count > 0 && fc.features.every((f) => {
      const t = f.geometry?.type
      return t === 'Point' || t === 'MultiPoint'
    })
    const id = `db_${++dsLayerSeq}`
    const color = RESULT_COLORS[(colorIdx ?? dsLayerSeq) % RESULT_COLORS.length] ?? '#f97316'

    // 1) 超大非点图层（>3 万线/面，如 8 万六边形/地块）或超 10 万任意图层： / 1) Huge non-point layers (>30k lines/polygons, e.g. 80k hexagons/parcels) or any layer over 100k:
    //    灌 DuckDB 内存表走 Arrow + zoom 分级 + Deck.gl GPU 渲染（灌表失败仍用 preferRenderer='deck' 走 Deck GeoJSON 轻量渲染）。 /    ingest into an in-memory DuckDB table for Arrow + zoom tiering + Deck.gl GPU rendering (if ingestion fails, still use preferRenderer='deck' for lightweight Deck GeoJSON rendering).
    if ((!isAllPoints && count > BIG_NON_POINT_THRESHOLD) || count > DECK_FROM) {
      let big: IngestBigResult | null = null
      try {
        big = await ingestBigGeojson(fc, getDuckDb(), Math.min(BIG_NON_POINT_THRESHOLD, DECK_FROM))
      } catch {
        big = null
      }
      const layer = makeResultLayer({
        id,
        name,
        geojson: big?.geojson ?? fc,
        source: sourceKind,
        color,
        cluster: false,
        preferRenderer: 'deck',
        totalCount: big?.totalCount ?? count,
        ...(big
          ? {
              duckTable: big.duckTable,
              duckGeom: big.duckGeom,
              families: big.families,
              fullBbox: big.fullBbox,
            }
          : {}),
      })
      return { layer, rowCount: count, cluster: false, ...(truncated ? { truncated: true } : {}) }
    }

    // 2) 中大规模纯点图层（> askFrom，默认 5 万~10 万）：开启 MapLibre supercluster 聚合，避免 8 万裸点压垮主线程与 WebGL。 / 2) Mid-to-large pure point layers (> askFrom, 50k-100k by default): enable MapLibre supercluster so 80k raw points do not crush the main thread and WebGL.
    //    阈值聚合显式传 cluster=true（supercluster 视口聚合）；小点层不传 → makeResultLayer 按重合点检测 /    Above the threshold pass cluster=true explicitly (supercluster viewport clustering); small point layers omit it, so makeResultLayer inspects coincident points
    //    决定「聚合显示」默认值（存在重合点即默认聚合，重合值 100 米）。 /    to decide the default "cluster display" (cluster when coincident points exist, tolerance 100 m).
    const cluster = isAllPoints && count > thresholds.askFrom
    const layer = makeResultLayer({
      id,
      name,
      geojson: fc,
      source: sourceKind,
      color,
      ...(cluster ? { cluster: true } : {}),
      totalCount: count,
    })
    return { layer, rowCount: count, cluster, ...(truncated ? { truncated: true } : {}) }
  }

  async function queryToLayer(
    sourceId: string | undefined,
    tableFullName: string,
    opts?: {
      sridOverride?: number
      geometryColumn?: string
      where?: string
      layerName?: string
      colorIdx?: number
    },
  ): Promise<{ layer: GisLayer; rowCount: number; cluster: boolean; truncated?: boolean }> {
    const { source, tables } = await listTables(sourceId, false)
    const target = tables.find((t) => t.fullName === tableFullName || `${t.schema}.${t.name}` === tableFullName || t.name === tableFullName)
    if (!target) throw new Error(`未在数据源「${source.name}」中找到表：${tableFullName}`)
    if (!target.hasGeometry) throw new Error(`表「${target.fullName}」不包含几何或经纬度字段`)

    // 若用户配置了 WHERE 查询条件，先做严格 AST 校验与安全 SQL 编译（防止 SQL 注入）。 / When the user supplied a WHERE condition, validate it strictly against the AST and compile safe SQL first (prevents SQL injection).
    // 条件同时记为图层的「查询条件」元数据（全选条件 1=1 等同于不设条件），之后可在图层属性里查看和修改。 / The condition is also stored as the layer's "query condition" metadata (select-all 1=1 counts as no condition) and can be viewed or edited in layer properties later.
    let compiledWhere = ''
    const layerWhere = normalizeLayerWhere(opts?.where)
    if (layerWhere) {
      const ast = parseWhereExpr(layerWhere)
      const allowedCols = new Set(target.columns.map((c) => c.name))
      compiledWhere = compileWhereToDuckSql(ast, allowedCols)
    }
    /** 把查询条件和重载来源写回到生成的图层上。 / Write the query condition and reload origin back onto the generated layer. */
    const withLayerWhere = <T extends { layer: GisLayer }>(result: T): T => {
      if (layerWhere) result.layer.where = layerWhere
      // 重载来源：只记数据源编号与表名，不记连接地址和账号密码（凭据按编号在本机配置里解析） / Reload origin: record only the source ID and table name, never connection addresses or credentials (credentials resolve from the local config by ID)
      result.layer.reload = {
        kind: 'db',
        sourceId: source.id,
        table: target.fullName,
        ...(opts?.geometryColumn?.trim() ? { geometryColumn: opts.geometryColumn.trim() } : {}),
        ...(opts?.sridOverride ? { sridOverride: opts.sridOverride } : {}),
      }
      return result
    }

    // 选择目标几何列：显式指定优先，否则优先有空间索引的几何列，再退回首个几何列 / Choose the target geometry column: an explicit choice wins; otherwise prefer a spatially indexed geometry column, then fall back to the first one
    let chosenGeomCol = pickDefaultGeometryColumn(target.geometryColumns)
    if (opts?.geometryColumn && opts.geometryColumn.trim()) {
      const want = opts.geometryColumn.trim()
      const hit = target.geometryColumns.find((g) => g.column === want)
      if (!hit) throw new Error(`表「${target.fullName}」中未找到几何字段「${want}」`)
      chosenGeomCol = hit
    }

    const thresholds = effectiveCluster(source.cluster)
    const maxLoad = thresholds.maxLoad
    const extraWhere = compiledWhere ? ` AND (${compiledWhere})` : ''

    if (source.type === 'postgresql') {
      const cfg = await resolvePgConfig(source)
      const pool = createPool(cfg)
      try {
        const fq = `${quotePgIdent(target.schema)}.${quotePgIdent(target.name)}`
        const gCol = chosenGeomCol
        const nonGeomCols = target.columns
          .filter((c) => !target.geometryColumns.some((g) => g.column === c.name))
          .slice(0, 60)
          .map((c) => quotePgIdent(c.name))

        let sql: string
        if (gCol) {
          const gIdent = quotePgIdent(gCol.column)
          const srcSrid = opts?.sridOverride && opts.sridOverride > 0 ? opts.sridOverride : gCol.srid
          let geomExpr: string
          if (opts?.sridOverride && opts.sridOverride > 0 && opts.sridOverride !== 4326) {
            geomExpr = `ST_AsEWKB(ST_Transform(ST_SetSRID(${gIdent}, ${Math.trunc(opts.sridOverride)}), 4326))`
          } else if (srcSrid > 0 && srcSrid !== 4326) {
            geomExpr = `ST_AsEWKB(ST_Transform(${gIdent}, 4326))`
          } else {
            geomExpr = `ST_AsEWKB(${gIdent})`
          }
          const sel = [`${geomExpr} AS "__duckmap_geom"`, ...nonGeomCols].join(', ')
          sql = `SELECT ${sel} FROM ${fq} WHERE ${gIdent} IS NOT NULL${extraWhere} LIMIT ${maxLoad + 1}`
        } else if (target.coordColumns) {
          const lonI = quotePgIdent(target.coordColumns.lon)
          const latI = quotePgIdent(target.coordColumns.lat)
          const sel = nonGeomCols.join(', ')
          sql = `SELECT ${sel} FROM ${fq} WHERE ${lonI} IS NOT NULL AND ${latI} IS NOT NULL${extraWhere} LIMIT ${maxLoad + 1}`
        } else {
          throw new Error(`表「${target.fullName}」无可用空间列`)
        }

        const qRes = await pool.query(sql)
        const rawRows = (qRes.rows ?? []) as Array<Record<string, unknown>>
        const truncated = rawRows.length > maxLoad
        const rows = truncated ? rawRows.slice(0, maxLoad) : rawRows
        const fields = (qRes.fields ?? []).map((f) => ({ name: f.name }))
        let fc: FeatureCollection
        if (gCol) {
          fc = buildFeatures(rows, fields, { name: '__duckmap_geom', mode: 'ewkb', srid: 4326 })
        } else {
          const { lon, lat } = target.coordColumns!
          const features: Feature[] = []
          for (const row of rows) {
            const x = Number(row[lon])
            const y = Number(row[lat])
            if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 180 || Math.abs(y) > 90) continue
            const properties: Record<string, unknown> = {}
            for (const f of fields) properties[f.name] = sanitizeValue(row[f.name])
            features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [x, y] }, properties })
          }
          fc = { type: 'FeatureCollection', features }
        }
        if (fc.features.length === 0) throw new Error(`表「${target.fullName}」未读取到有效空间要素`)
        return withLayerWhere(await finalizeDbLayer(
          fc,
          opts?.layerName?.trim() || `${target.name}`,
          'postgis',
          thresholds,
          opts?.colorIdx,
          truncated,
        ))
      } finally {
        await pool.end().catch(() => {})
      }
    }

    // DuckDB 文件表读取 / Read tables from a DuckDB file
    let conn: Awaited<ReturnType<DuckDBInstance['connect']>> | null = null
    let db: DuckDBInstance | null = null
    try {
      const opened = await openDuckReadOnly(source.filePath ?? '')
      db = opened.db
      conn = opened.conn
      let spatialOk = false
      try {
        await conn.run('LOAD spatial')
        spatialOk = true
      } catch { /* ignore */ }

      const fq = `${quoteIdent(target.schema)}.${quoteIdent(target.name)}`
      const gCol = chosenGeomCol
      const features: Feature[] = []
      let truncated = false

      if (gCol) {
        const gIdent = quoteIdent(gCol.column)
        const nonGeom = target.columns
          .filter((c) => !target.geometryColumns.some((g) => g.column === c.name))
          .slice(0, 60)
        const geomSelect = spatialOk
          ? `ST_AsGeoJSON(${gIdent}) AS "__duckmap_geom"`
          : `${gIdent} AS "__duckmap_geom"`
        const sel = [geomSelect, ...nonGeom.map((c) => quoteIdent(c.name))].join(', ')
        const reader = await conn.runAndReadAll(`SELECT ${sel} FROM ${fq} WHERE ${gIdent} IS NOT NULL${extraWhere} LIMIT ${maxLoad + 1}`)
        const rawRows = reader.getRowObjectsJS() as Array<Record<string, unknown>>
        truncated = rawRows.length > maxLoad
        const rows = truncated ? rawRows.slice(0, maxLoad) : rawRows
        for (const row of rows) {
          const geom = parseGeoCell(row.__duckmap_geom)
          if (!geom) continue
          const props: Record<string, unknown> = {}
          for (const c of nonGeom) props[c.name] = normalizeValue(row[c.name])
          features.push({ type: 'Feature', geometry: geom, properties: props })
        }
      } else if (target.coordColumns) {
        const { lon, lat } = target.coordColumns
        const cols = target.columns.slice(0, 60)
        const sel = cols.map((c) => quoteIdent(c.name)).join(', ')
        const reader = await conn.runAndReadAll(
          `SELECT ${sel} FROM ${fq} WHERE ${quoteIdent(lon)} IS NOT NULL AND ${quoteIdent(lat)} IS NOT NULL${extraWhere} LIMIT ${maxLoad + 1}`,
        )
        const rawRows = reader.getRowObjectsJS() as Array<Record<string, unknown>>
        truncated = rawRows.length > maxLoad
        const rows = truncated ? rawRows.slice(0, maxLoad) : rawRows
        for (const row of rows) {
          const x = Number(row[lon])
          const y = Number(row[lat])
          if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 180 || Math.abs(y) > 90) continue
          const props: Record<string, unknown> = {}
          for (const c of cols) props[c.name] = normalizeValue(row[c.name])
          features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [x, y] }, properties: props })
        }
      }

      if (features.length === 0) throw new Error(`表「${target.fullName}」未读取到有效空间要素`)
      const fc: FeatureCollection = { type: 'FeatureCollection', features }
      return withLayerWhere(await finalizeDbLayer(
        fc,
        opts?.layerName?.trim() || `${target.name}`,
        'duckdb',
        thresholds,
        opts?.colorIdx,
        truncated,
      ))
    } finally {
      try { conn?.closeSync() } catch { /* ignore */ }
      try { db?.closeSync() } catch { /* ignore */ }
    }
  }

  return {
    ensureLoaded,
    listViews,
    getSource,
    resolvePgConfig,
    testDraft,
    saveSource,
    deleteSource,
    setDefault,
    listTables,
    queryToLayer,
  }
}
