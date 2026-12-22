/**
 * SQL Console Catalog：会话矢量图层登记/同步/物化 + 内存数据库只读目录 + 三 Tab 汇总。
 * SQL Console Catalog: session vector layer registration/sync/materialization + read-only memory database listing + 3-tab aggregation.
 */
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { FeatureCollection } from 'geojson'
import type { DuckDbEngine } from '../duckdb/engine.js'
import type { WebgisState } from '../session-state.js'
import type { GisLayer } from '../geo-processing.js'
import { quoteIdent } from '../duckdb/geometry.js'
import { StudioError } from './errors.js'
import { getStudioCapabilities, getStudioUiExtensions } from './extensions.js'
import { STUDIO_MAX_SYNC_LAYER_FEATURES } from './limits.js'
import { allocateSqlName, buildColumnMeta, releaseSqlName } from './naming.js'
import { listServiceCatalogItems } from './services.js'
import type {
  CatalogExternalItem,
  CatalogLayerItem,
  CatalogServiceItem,
  ColumnMeta,
  MemoryObjectItem,
  StudioCatalog,
  StudioLayerView,
  StudioSession,
} from './types.js'

export interface CatalogRuntimeDeps {
  engine: DuckDbEngine
  ensureSpatial: () => Promise<boolean>
  now: () => number
  /** 会话临时目录根（layer geojson 落盘用）。 / Session temp dir root (for layer geojson staging). */
  tmpDir?: string
}

const NUMERIC_TYPE_RE = /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|FLOAT|DOUBLE|REAL|DECIMAL|NUMERIC)/i

/** 排除栅格/瓦片/3D Tiles 等非矢量图层。 / Exclude raster/tile/3D Tiles non-vector layers. */
export function isVectorLayer(layer: GisLayer): boolean {
  if (!layer || typeof layer !== 'object') return false
  if (layer.mode === 'raster' || layer.mode === 'tile3d' || layer.mode === 'tile') return false
  if (layer.raster || layer.tile3d) return false
  return true
}

function layerLayerStatusError(view: StudioLayerView, msg: string): void {
  view.status = 'error'
  view.error = msg
}

function applyLayerColumns(view: StudioLayerView, desc: Array<{ name: string; type: string }>, layer: GisLayer): void {
  const geomColumn = layer.duckGeom?.column && desc.some((c) => c.name === layer.duckGeom!.column)
    ? layer.duckGeom.column
    : undefined
  const meta = buildColumnMeta(desc, {
    geometryColumn: geomColumn ?? null,
    coordColumns: layer.duckCoords ?? null,
  })
  // 若图层元数据声明了几何列（WKB/WKT 回退），保留 geometryColumn 供展示
  const effectiveGeom = meta.geometryColumn ?? geomColumn ?? (layer.duckGeom?.column && desc.some((c) => c.name === layer.duckGeom!.column) ? layer.duckGeom.column : undefined)
  const columns: ColumnMeta[] = meta.columns.map((c) => {
    if (effectiveGeom && c.name === effectiveGeom && c.role !== 'geometry') return { ...c, role: 'geometry' as const }
    return c
  })
  view.columns = columns
  if (effectiveGeom) view.geometryColumn = effectiveGeom
  else delete view.geometryColumn
  if (meta.coordColumns) view.coordColumns = meta.coordColumns
  else delete view.coordColumns
}

function estimateGeoJsonColumns(layer: GisLayer): {
  columns: ColumnMeta[]
  geometryColumn?: string
  coordColumns?: { lon: string; lat: string }
} {
  const keys: string[] = []
  const seen = new Set<string>()
  let hasGeometry = false
  const sample = layer.geojson?.features ?? []
  const maxSample = Math.min(sample.length, 200)
  const typeGuess = new Map<string, string>()
  const allInt = new Map<string, boolean>()
  for (let i = 0; i < maxSample; i++) {
    const f = sample[i]!
    if (f && f.geometry) hasGeometry = true
    const props = (f?.properties ?? {}) as Record<string, unknown>
    for (const k of Object.keys(props)) {
      if (!seen.has(k)) {
        seen.add(k)
        keys.push(k)
      }
      const v = props[k]
      if (v === null || v === undefined) continue
      const prev = typeGuess.get(k)
      let t: string
      if (typeof v === 'number') {
        t = Number.isInteger(v) ? 'BIGINT' : 'DOUBLE'
      } else if (typeof v === 'boolean') {
        t = 'BOOLEAN'
      } else if (typeof v === 'object') {
        t = 'VARCHAR'
      } else {
        t = 'VARCHAR'
      }
      if (!prev) {
        typeGuess.set(k, t)
        if (t === 'BIGINT') allInt.set(k, true)
      } else if (prev !== t) {
        typeGuess.set(k, t === 'VARCHAR' || prev === 'VARCHAR' ? 'VARCHAR' : (prev === t ? prev : 'DOUBLE'))
        allInt.set(k, false)
      }
    }
  }
  const coord = layer.duckCoords ?? null
  const columns: ColumnMeta[] = []
  if (hasGeometry) {
    columns.push({ name: 'geom', type: 'GEOMETRY', role: 'geometry', estimated: true })
  }
  for (const k of keys) {
    let type = typeGuess.get(k) ?? 'VARCHAR'
    if (type === 'BIGINT' && allInt.get(k) === false) type = 'DOUBLE'
    let role: ColumnMeta['role'] = 'other'
    if (coord && k === coord.lon) role = 'lon'
    else if (coord && k === coord.lat) role = 'lat'
    columns.push({ name: k, type, role, estimated: true })
  }
  return {
    columns,
    ...(hasGeometry ? { geometryColumn: 'geom' } : {}),
    ...(coord ? { coordColumns: { lon: coord.lon, lat: coord.lat } } : {}),
  }
}

async function describeTableViaEngine(engine: DuckDbEngine, table: string): Promise<Array<{ name: string; type: string }>> {
  return engine.describe(table)
}

async function dropLayerTempObject(session: StudioSession, view: StudioLayerView): Promise<void> {
  if (!view.viewCreated) {
    // 兼容之前可能创建但标记丢失的情况 / Best-effort cleanup even if flag missing
  }
  const name = quoteIdent(view.sqlName)
  try { await session.conn.execInternal(`DROP VIEW IF EXISTS ${name}`) } catch { /* ignore */ }
  try { await session.conn.execInternal(`DROP TABLE IF EXISTS ${name}`) } catch { /* ignore */ }
  view.viewCreated = false
}

/**
 * 登记/核对当前会话矢量图层（不主动物化大图层），并清理已移除图层的视图/名称/pin。
 * Register/synchronize session vector layer metadata (without eagerly materializing large layers) and clean up removed layers.
 */
export async function ensureLayerViews(
  session: StudioSession,
  deps: CatalogRuntimeDeps,
  state: WebgisState,
): Promise<void> {
  const layers = (state.layers ?? []).filter(isVectorLayer)
  const present = new Set(layers.map((l) => l.id))

  // 清理已删除图层
  for (const [layerId, view] of [...session.layerViews.entries()]) {
    if (present.has(layerId)) continue
    await dropLayerTempObject(session, view)
    if (view.sourceTable) {
      deps.engine.unpinTable(view.sourceTable, session.id)
      session.pinnedTables.delete(view.sourceTable)
    }
    session.layerViews.delete(layerId)
    releaseSqlName(session.usedNames, view.sqlName)
  }

  for (const layer of layers) {
    const existing = session.layerViews.get(layer.id)
    const modeNow: 'duckTable' | 'geojson' = layer.duckTable ? 'duckTable' : 'geojson'
    const fcNow = typeof layer.featureCount === 'number' ? layer.featureCount : 0
    if (!existing) {
      const sqlName = allocateSqlName(session.usedNames, layer.name, 'layer')
      const view: StudioLayerView = {
        layerId: layer.id,
        sqlName,
        mode: modeNow,
        ...(layer.duckTable ? { sourceTable: layer.duckTable } : {}),
        rev: layer.rev,
        featureCount: fcNow,
        status: 'pending',
        viewCreated: false,
        viewDirty: true,
        ...(layer.duckCoords ? { coordColumns: { ...layer.duckCoords } } : {}),
      }
      session.layerViews.set(layer.id, view)
      if (modeNow === 'duckTable' && layer.duckTable) {
        try {
          const desc = await describeTableViaEngine(deps.engine, layer.duckTable)
          applyLayerColumns(view, desc, layer)
          view.status = 'ready'
          view.rowCount = typeof layer.totalCount === 'number' ? layer.totalCount : undefined
        } catch (err) {
          layerLayerStatusError(view, `读取图层表失败：${err instanceof Error ? err.message : String(err)}`)
        }
      } else {
        const est = estimateGeoJsonColumns(layer)
        view.columns = est.columns
        if (est.geometryColumn) view.geometryColumn = est.geometryColumn
        if (est.coordColumns) view.coordColumns = est.coordColumns
        view.status = 'pending'
      }
      continue
    }
    const changed =
      existing.rev !== layer.rev ||
      existing.featureCount !== fcNow ||
      existing.mode !== modeNow ||
      existing.sourceTable !== layer.duckTable
    if (changed) {
      if (existing.sourceTable && existing.sourceTable !== layer.duckTable) {
        deps.engine.unpinTable(existing.sourceTable, session.id)
        session.pinnedTables.delete(existing.sourceTable)
      }
      existing.rev = layer.rev
      existing.featureCount = fcNow
      existing.mode = modeNow
      if (layer.duckTable) existing.sourceTable = layer.duckTable
      else delete existing.sourceTable
      existing.viewDirty = true
      delete existing.error
      existing.rowCount = undefined
      if (modeNow === 'duckTable' && layer.duckTable) {
        try {
          const desc = await describeTableViaEngine(deps.engine, layer.duckTable)
          applyLayerColumns(existing, desc, layer)
          existing.status = 'ready'
          existing.rowCount = typeof layer.totalCount === 'number' ? layer.totalCount : undefined
        } catch (err) {
          layerLayerStatusError(existing, `读取图层表失败：${err instanceof Error ? err.message : String(err)}`)
        }
      } else {
        existing.status = 'pending'
        const est = estimateGeoJsonColumns(layer)
        existing.columns = est.columns
        if (est.geometryColumn) existing.geometryColumn = est.geometryColumn
        else delete existing.geometryColumn
        if (est.coordColumns) existing.coordColumns = est.coordColumns
        else delete existing.coordColumns
      }
    } else {
      if (layer.duckCoords && !existing.coordColumns) existing.coordColumns = { ...layer.duckCoords }
      if (modeNow === 'duckTable' && existing.status !== 'error') existing.status = existing.viewCreated ? 'ready' : 'ready'
    }
  }
}

const syncInflight = new WeakMap<StudioSession, Map<string, Promise<StudioLayerView>>>()

function geoJsonStagePath(session: StudioSession, layerId: string): string {
  const hash = createHash('sha1').update(layerId).digest('hex').slice(0, 16)
  return join(session.tmpDir, `layer_${hash}.geojson`)
}

async function ensureSessionTmpDir(session: StudioSession): Promise<void> {
  await mkdir(session.tmpDir, { recursive: true })
}

async function describeTempRelation(session: StudioSession, sqlName: string): Promise<Array<{ name: string; type: string }>> {
  const res = await session.conn.queryInternal(`DESCRIBE ${quoteIdent(sqlName)}`, { maxRows: 2000 })
  return res.rows.map((r) => ({ name: String(r[0] ?? ''), type: String(r[1] ?? '') }))
}

/**
 * 同步单个图层视图（必要时物化）：duckTable → TEMP VIEW + pin；GeoJSON → ST_Read 建 TEMP TABLE。
 * Sync one layer view (materializing if needed): duckTable -> TEMP VIEW + pin; GeoJSON -> ST_Read TEMP TABLE.
 */
export async function syncLayerView(
  session: StudioSession,
  deps: CatalogRuntimeDeps,
  state: WebgisState,
  layerId: string,
): Promise<StudioLayerView> {
  await ensureLayerViews(session, deps, state)
  let inflight = syncInflight.get(session)
  if (!inflight) {
    inflight = new Map()
    syncInflight.set(session, inflight)
  }
  const existingPromise = inflight.get(layerId)
  if (existingPromise) return existingPromise
  const promise = doSyncLayerView(session, deps, state, layerId).finally(() => {
    const m = syncInflight.get(session)
    if (m) {
      m.delete(layerId)
      if (m.size === 0) syncInflight.delete(session)
    }
  })
  inflight.set(layerId, promise)
  return promise
}

async function doSyncLayerView(
  session: StudioSession,
  deps: CatalogRuntimeDeps,
  state: WebgisState,
  layerId: string,
): Promise<StudioLayerView> {
  const layer = (state.layers ?? []).find((l) => l.id === layerId)
  if (!layer) {
    session.layerViews.delete(layerId)
    throw new StudioError('LAYER_NOT_FOUND', '图层不存在', 404)
  }
  const view = session.layerViews.get(layerId)
  if (!view) throw new StudioError('LAYER_NOT_FOUND', '图层视图未登记', 404)

  if (view.mode === 'duckTable') {
    const sourceTable = layer.duckTable
    if (!sourceTable) {
      layerLayerStatusError(view, '图层缺少 DuckDB 表引用')
      throw new StudioError('LAYER_SYNC_FAILED', '图层缺少 DuckDB 表引用', 400)
    }
    deps.engine.pinTable(sourceTable, session.id)
    session.pinnedTables.add(sourceTable)
    const needsRebuild = !view.viewCreated || view.viewDirty || view.sourceTable !== sourceTable
    if (needsRebuild) {
      view.status = 'syncing'
      try {
        await session.conn.execInternal(
          `CREATE OR REPLACE TEMP VIEW ${quoteIdent(view.sqlName)} AS SELECT * FROM ${quoteIdent(sourceTable)}`,
        )
        const desc = await describeTempRelation(session, view.sqlName)
        applyLayerColumns(view, desc, layer)
        view.sourceTable = sourceTable
        view.rev = layer.rev
        view.featureCount = layer.featureCount
        view.rowCount = typeof layer.totalCount === 'number' ? layer.totalCount : layer.featureCount
        view.viewCreated = true
        view.viewDirty = false
        view.status = 'ready'
        delete view.error
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        layerLayerStatusError(view, msg)
        throw new StudioError('LAYER_SYNC_FAILED', `同步图层到 SQL 视图失败：${msg.slice(0, 300)}`, 400)
      }
    } else {
      view.status = 'ready'
      view.rev = layer.rev
      view.featureCount = layer.featureCount
      if (typeof layer.totalCount === 'number') view.rowCount = layer.totalCount
    }
    return view
  }

  // GeoJSON 懒物化
  const fcCount = typeof layer.featureCount === 'number' ? layer.featureCount : (layer.geojson?.features?.length ?? 0)
  if (fcCount > STUDIO_MAX_SYNC_LAYER_FEATURES) {
    const msg = `图层过大（${fcCount} 要素 > ${STUDIO_MAX_SYNC_LAYER_FEATURES}），无法在 SQL Console 中物化`
    layerLayerStatusError(view, msg)
    throw new StudioError('LAYER_TOO_LARGE', msg, 400)
  }
  const needsMaterialize = !view.viewCreated || view.viewDirty
  if (!needsMaterialize) {
    view.status = 'ready'
    view.rev = layer.rev
    view.featureCount = fcCount
    return view
  }
  view.status = 'syncing'
  const sqlName = quoteIdent(view.sqlName)
  try {
    const spatialOk = await deps.ensureSpatial()
    if (!spatialOk) throw new Error('DuckDB spatial 扩展不可用（首次需联网 INSTALL spatial 或配置离线扩展）')
    await session.conn.loadSpatial()
    await ensureSessionTmpDir(session)
    const fc: FeatureCollection = layer.geojson ?? { type: 'FeatureCollection', features: [] }
    const features = Array.isArray(fc.features) ? fc.features : []
    // 清理旧对象（模式可能从 duckTable 切换过来）
    await session.conn.execInternal(`DROP VIEW IF EXISTS ${sqlName}`)
    await session.conn.execInternal(`DROP TABLE IF EXISTS ${sqlName}`)
    if (features.length === 0) {
      await session.conn.execInternal(`CREATE TEMP TABLE ${sqlName} ("geom" GEOMETRY)`)
    } else {
      const stage = geoJsonStagePath(session, layer.id)
      await writeFile(stage, JSON.stringify(fc), 'utf8')
      const lit = `'${stage.replace(/\\/g, '/').replace(/'/g, "''")}'`
      await session.conn.execInternal(`CREATE TEMP TABLE ${sqlName} AS SELECT * FROM ST_Read(${lit})`)
    }
    const desc = await describeTempRelation(session, view.sqlName)
    const meta = buildColumnMeta(desc, { coordColumns: layer.duckCoords ?? null })
    view.columns = meta.columns
    if (meta.geometryColumn) view.geometryColumn = meta.geometryColumn
    else delete view.geometryColumn
    if (meta.coordColumns) view.coordColumns = meta.coordColumns
    else delete view.coordColumns
    const cnt = await session.conn.queryInternal(`SELECT COUNT(*) AS c FROM ${sqlName}`, { maxRows: 1 })
    const rawCount = cnt.rows[0]?.[0]
    view.rowCount = typeof rawCount === 'string' ? Number(rawCount) : typeof rawCount === 'number' ? rawCount : features.length
    view.rev = layer.rev
    view.featureCount = fcCount
    view.viewCreated = true
    view.viewDirty = false
    view.status = 'ready'
    delete view.error
    return view
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    layerLayerStatusError(view, msg)
    if (err instanceof StudioError) throw err
    throw new StudioError('LAYER_SYNC_FAILED', `物化 GeoJSON 图层失败：${msg.slice(0, 300)}`, 400)
  }
}

/**
 * 查询前确保被引用图层已就绪（duckTable 建视图 / GeoJSON 惰性物化）。未引用图层不动。
 * Ensure referenced layers are ready before a query (duckTable view / GeoJSON lazy materialization); untouched otherwise.
 */
export async function materializeLayersForRelations(
  session: StudioSession,
  deps: CatalogRuntimeDeps,
  state: WebgisState,
  relations: string[],
): Promise<void> {
  await ensureLayerViews(session, deps, state)
  if (relations.length === 0) return
  const wanted = new Set(relations.map((r) => r.toLowerCase()))
  for (const [layerId, view] of session.layerViews) {
    if (!wanted.has(view.sqlName.toLowerCase())) continue
    await syncLayerView(session, deps, state, layerId)
  }
}

// ---------------------------------------------------------------------------
// 内存数据库目录（只读）
// ---------------------------------------------------------------------------

export interface EngineInfoSnapshot {
  running: boolean
  version?: string
  memoryUsage?: string
  memoryLimit?: string
  threads?: string
  memoryTableCount: number
}

export interface MemoryCatalogSnapshot {
  engine: EngineInfoSnapshot
  stats: { memoryUsage?: string; memoryLimit?: string; tableCount: number; viewCount: number; internalCount: number }
  tables: MemoryObjectItem[]
  views: MemoryObjectItem[]
}

function asNumber(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'bigint') return Number(v)
  if (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v))) return Number(v)
  return undefined
}

/**
 * 列举 DuckDB `:memory:` 实例内存用户表/视图与实例统计（engine 未运行时返回空快照，不触发懒初始化）。
 * List user memory tables/views and instance stats for the `:memory:` engine (returns an empty snapshot without lazy init when not running).
 */
export async function listMemorySnapshot(engine: DuckDbEngine): Promise<MemoryCatalogSnapshot> {
  const empty: MemoryCatalogSnapshot = {
    engine: { running: engine.isRunning(), memoryTableCount: 0 },
    stats: { tableCount: 0, viewCount: 0, internalCount: 0 },
    tables: [],
    views: [],
  }
  if (!engine.isRunning()) return empty

  let version: string | undefined
  let memoryUsage: string | undefined
  let memoryLimit: string | undefined
  let threads: string | undefined

  try {
    const rows = await engine.run('SELECT version() AS v, current_setting(\'threads\') AS t')
    const r = rows[0] as Record<string, unknown> | undefined
    if (r) {
      if (typeof r.v === 'string') version = r.v
      if (r.t != null) threads = String(r.t)
    }
  } catch { /* degrade */ }
  try {
    const rows = await engine.run('SELECT memory_usage, memory_limit FROM pragma_database_size()')
    const r = rows[0] as Record<string, unknown> | undefined
    if (r) {
      if (typeof r.memory_usage === 'string') memoryUsage = r.memory_usage
      if (typeof r.memory_limit === 'string') memoryLimit = r.memory_limit
    }
  } catch { /* degrade */ }

  // 列信息（一次查询）
  const columnsByObject = new Map<string, Array<{ name: string; type: string }>>()
  try {
    const rows = await engine.run(
      "SELECT table_name, column_name, data_type FROM duckdb_columns() WHERE database_name = 'memory' AND internal = false ORDER BY table_name, column_index",
    )
    for (const row of rows as Array<Record<string, unknown>>) {
      const tn = typeof row.table_name === 'string' ? row.table_name : ''
      const cn = typeof row.column_name === 'string' ? row.column_name : ''
      const dt = typeof row.data_type === 'string' ? row.data_type : ''
      if (!tn || !cn) continue
      const list = columnsByObject.get(tn) ?? []
      list.push({ name: cn, type: dt })
      columnsByObject.set(tn, list)
    }
  } catch { /* degrade */ }

  const tables: MemoryObjectItem[] = []
  try {
    const rows = await engine.run(
      "SELECT table_name, estimated_size, column_count FROM duckdb_tables() WHERE database_name = 'memory' AND internal = false ORDER BY table_name",
    )
    for (const row of rows as Array<Record<string, unknown>>) {
      const name = typeof row.table_name === 'string' ? row.table_name : ''
      if (!name) continue
      const desc = columnsByObject.get(name) ?? []
      const meta = buildColumnMeta(desc)
      tables.push({
        name,
        kind: 'table',
        estimatedRows: asNumber(row.estimated_size),
        columnCount: asNumber(row.column_count) ?? desc.length,
        ...(desc.length > 0 ? { columns: meta.columns } : {}),
        internal: false,
        spatial: meta.spatial,
        temp: false,
      })
    }
  } catch { /* degrade */ }

  const views: MemoryObjectItem[] = []
  try {
    const rows = await engine.run(
      "SELECT view_name, column_count FROM duckdb_views() WHERE database_name = 'memory' AND internal = false ORDER BY view_name",
    )
    for (const row of rows as Array<Record<string, unknown>>) {
      const name = typeof row.view_name === 'string' ? row.view_name : ''
      if (!name) continue
      const desc = columnsByObject.get(name) ?? []
      const meta = buildColumnMeta(desc)
      views.push({
        name,
        kind: 'view',
        columnCount: asNumber(row.column_count) ?? desc.length,
        ...(desc.length > 0 ? { columns: meta.columns } : {}),
        internal: false,
        spatial: meta.spatial,
        temp: false,
      })
    }
  } catch { /* degrade */ }

  let internalCount = 0
  try {
    const rows = await engine.run(
      "SELECT (SELECT COUNT(*) FROM duckdb_tables() WHERE database_name = 'memory' AND internal = true) + (SELECT COUNT(*) FROM duckdb_views() WHERE database_name = 'memory' AND internal = true) AS c",
    )
    internalCount = asNumber((rows[0] as Record<string, unknown> | undefined)?.c) ?? 0
  } catch { /* degrade */ }

  return {
    engine: {
      running: true,
      ...(version ? { version } : {}),
      ...(memoryUsage ? { memoryUsage } : {}),
      ...(memoryLimit ? { memoryLimit } : {}),
      ...(threads ? { threads } : {}),
      memoryTableCount: tables.length,
    },
    stats: {
      ...(memoryUsage ? { memoryUsage } : {}),
      ...(memoryLimit ? { memoryLimit } : {}),
      tableCount: tables.length,
      viewCount: views.length,
      internalCount,
    },
    tables,
    views,
  }
}

/** 把内存用户表/视图名称预留进 session.usedNames，避免新建图层/挂载/服务表与内存对象重名。 */
export async function reserveMemoryNames(session: StudioSession, engine: DuckDbEngine): Promise<void> {
  if (!engine.isRunning()) return
  try {
    const rows = await engine.run(
      "SELECT table_name AS name FROM duckdb_tables() WHERE database_name = 'memory' AND internal = false UNION SELECT view_name AS name FROM duckdb_views() WHERE database_name = 'memory' AND internal = false",
    )
    for (const row of rows as Array<Record<string, unknown>>) {
      if (typeof row.name === 'string' && row.name.trim()) session.usedNames.add(row.name.trim().toLowerCase())
    }
  } catch { /* degrade */ }
}

// ---------------------------------------------------------------------------
// Catalog 三 Tab 汇总
// ---------------------------------------------------------------------------

function layerItemFor(layer: GisLayer, view: StudioLayerView): CatalogLayerItem {
  const columns = view.columns ?? []
  const spatial = !!view.geometryColumn || !!view.coordColumns || columns.some((c) => c.role === 'geometry' || c.role === 'lon' || c.role === 'lat')
  const tags: string[] = [view.mode === 'duckTable' ? 'DuckDB表' : 'GeoJSON']
  if (['gis-result', 'sql', 'postgis', 'spatial-analysis', 'analysis', 'export'].includes(layer.source) || /^sql|analysis|result/i.test(layer.source ?? '')) {
    tags.push('结果图层')
  }
  if (layer.where) tags.push('含显示过滤')
  if (view.status === 'pending' && view.mode === 'geojson') tags.push('待物化')
  return {
    id: layer.id,
    name: layer.name,
    sqlName: view.sqlName,
    source: 'layer',
    mode: view.mode,
    status: view.status,
    ...(view.error ? { error: view.error } : {}),
    featureCount: typeof layer.featureCount === 'number' ? layer.featureCount : view.featureCount,
    ...(view.rowCount !== undefined ? { rowCount: view.rowCount } : {}),
    columns,
    ...(view.geometryColumn ? { geometryColumn: view.geometryColumn } : {}),
    ...(view.coordColumns ? { coordColumns: view.coordColumns } : {}),
    ...(view.rev !== undefined ? { rev: layer.rev } : {}),
    hasDefinitionQuery: !!layer.where,
    tags,
    spatial,
  }
}

export async function buildCatalog(
  session: StudioSession,
  deps: CatalogRuntimeDeps,
  state: WebgisState,
): Promise<StudioCatalog> {
  await ensureLayerViews(session, deps, state)
  const layers: CatalogLayerItem[] = []
  for (const layer of (state.layers ?? []).filter(isVectorLayer)) {
    const view = session.layerViews.get(layer.id)
    if (!view) continue
    layers.push(layerItemFor(layer, view))
  }
  const external: CatalogExternalItem[] = [...session.mounts.values()]
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((m) => ({ ...m.item }))
  const services: CatalogServiceItem[] = listServiceCatalogItems(session, deps.now())
  const memorySnap = await listMemorySnapshot(deps.engine)
  const capabilities = getStudioCapabilities()
  const uiExtensions = getStudioUiExtensions(capabilities).map((u) => ({
    id: u.id,
    slot: u.slot,
    title: u.title,
    ...(u.requiredCapability ? { requiredCapability: u.requiredCapability } : {}),
  }))
  const databases = [...session.databases.values()]
    .sort((a, b) => a.createdAt - b.createdAt || a.alias.localeCompare(b.alias))
    .map((entry) => ({
      id: entry.id,
      alias: entry.alias,
      name: entry.name,
      kind: entry.kind,
      filePath: entry.filePath,
      readOnly: true as const,
      status: entry.status,
      ...(entry.error ? { error: entry.error } : {}),
      tables: entry.tables,
      createdAt: entry.createdAt,
    }))
  return {
    apiVersion: 1,
    sessionId: session.id,
    capabilities,
    engine: memorySnap.engine,
    layers,
    services,
    external,
    databases,
    memory: {
      stats: memorySnap.stats,
      tables: memorySnap.tables,
      views: memorySnap.views,
    },
    ...(uiExtensions.length > 0 ? { uiExtensions } : {}),
  }
}

/** 收集 session 全部允许的关系名（图层/外部/服务缓存/内存用户对象）。 / Collect all allowed relation names for the session. */
export async function collectAllowedRelations(
  session: StudioSession,
  deps: CatalogRuntimeDeps,
  state: WebgisState,
): Promise<string[]> {
  await ensureLayerViews(session, deps, state)
  const names = new Set<string>()
  for (const view of session.layerViews.values()) names.add(view.sqlName)
  for (const m of session.mounts.values()) names.add(m.sqlName)
  for (const svc of session.services.values()) {
    if (!svc.wmsOnly) names.add(svc.sqlName)
  }
  const mem = await listMemorySnapshot(deps.engine)
  for (const t of mem.tables) names.add(t.name)
  for (const v of mem.views) names.add(v.name)
  return [...names]
}

/** 查找某 sqlName 对应的图层视图（大小写不敏感）。 / Find layer view by sqlName (case-insensitive). */
export function findLayerViewBySqlName(session: StudioSession, sqlName: string): StudioLayerView | undefined {
  const lower = sqlName.toLowerCase()
  for (const view of session.layerViews.values()) {
    if (view.sqlName.toLowerCase() === lower) return view
  }
  return undefined
}

/** 测试/诊断：内存类型判定（与客户端一致）。 / Numeric type check (mirrors client). */
export function isEngineNumericType(type: string): boolean {
  return NUMERIC_TYPE_RE.test(type.trim())
}
