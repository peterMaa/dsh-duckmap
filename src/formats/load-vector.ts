/**
 * 多图层矢量统一执行器：
 * - `loadJsVectorLayer`：JS 解析器（KML/GPX/TopoJSON/FGB/GPKG 回退/GeoJSONL）流式行 → ≤阈值全量物化 GeoJSON；
 *   >阈值分批写入 DuckDB WKB BLOB 表（__rid/__wkb + 属性列，不依赖 spatial）+ 前 N 行抽样展示；
 * - `loadStReadVectorLayer`：ST_Read（GDAL）主路径包装（剔除 OGC_FID 等内部列）；
 * - `resolveLayerSelection`：阈值（默认 10）选层校验（未知层/超 50 层/非空间层错误；跳过非空间表）。
 */
import type { BBox, Feature, FeatureCollection } from 'geojson'
import type { DuckDbEngine, WkbBatchRow, WkbColumn, WkbColumnType } from '../duckdb/engine.js'
import { loadVectorSourceData } from '../duckdb/ingestion.js'
import { crsRangeWarning, crsReport, type SourceCrsInfo } from '../duckdb/geometry.js'
import type { GeomFamily } from '../duckdb/sampling.js'
import { TileArchiveError, errMessage } from '../tiles/errors.js'
import { MAX_VECTOR_FEATURES } from '../upload-limits.js'
import {
  encodeWkb,
  extendBboxWithGeometry,
  makeCrsTransformer,
  normalizeGeometry,
  normalizeCrsName,
  type JsVectorRow,
} from './parsers/shared.js'
import type { LayerCandidate, ResolvedSelection } from './types.js'

export const MAX_LAYER_SELECTION = 50
export const DEFAULT_MULTI_LAYER_THRESHOLD = 10

export interface LoadedVectorData {
  totalCount: number
  geojson: FeatureCollection
  duckTable?: string
  duckGeom?: { column: string; format: 'wkb'; sourceCrs: string | null }
  families?: GeomFamily[]
  small: boolean
  materialized: boolean
  note: string
  fullBbox?: BBox | null
  warnings?: string[]
  crsInfo?: SourceCrsInfo
}

export interface JsVectorLayerLoadOptions {
  engine: DuckDbEngine
  sourcePath: string
  layerName: string
  /** 迭代器：向 onRow 提供源坐标系下的行；返回坏行数与附加警告。 / Iterator feeding raw-CRS rows; returns bad count and extra warnings. */
  iterate: (onRow: (row: JsVectorRow) => void | Promise<void>) => Promise<{ badCount?: number; warnings?: string[] }>
  /** 解析器声明的 CRS（原始标签，如 EPSG:3857 / EPSG:4326）；null 表示 WGS84 或未声明（看 crsDeclared）。 */
  detectedCrs?: string | null
  /** 声明的 CRS 是否为明确声明（false = 未声明按 WGS84 假设）。 / Whether the detected CRS is explicitly declared (false = assumed WGS84). */
  crsDeclared?: boolean
  /** CRS 定义（WKT/PROJ），供 proj4 注册。 / CRS definition (WKT/PROJ) for proj4 registration. */
  crsDefinition?: string
  /** 用户显式传入的 sourceCrs（优先级最高）。 / Explicit user sourceCrs override (highest priority). */
  sourceCrs?: string | null
  maxFeatures?: number
  /** 外部附加警告（如缺少 geo 元数据）。 / Extra warnings from caller. */
  warnings?: string[]
}

interface ColumnPlan {
  key: string
  col: string
  type: WkbColumnType
}

function buildColumnPlans(rows: JsVectorRow[], extraRow?: JsVectorRow): ColumnPlan[] {
  const keys: string[] = []
  const seen = new Set<string>()
  const visitKeys = (r: JsVectorRow): void => {
    for (const k of Object.keys(r.properties)) {
      if (!seen.has(k)) { seen.add(k); keys.push(k) }
    }
  }
  for (const r of rows) visitKeys(r)
  if (extraRow) visitKeys(extraRow)
  const plans: ColumnPlan[] = []
  const usedCols = new Set<string>()
  for (const key of keys) {
    let kind: 'empty' | 'number' | 'boolean' | 'string' = 'empty'
    const mergeKind = (cur: 'empty' | 'number' | 'boolean' | 'string', next: 'number' | 'boolean'): 'number' | 'boolean' | 'string' =>
      cur === 'empty' || cur === next ? next : 'string'
    const visitVal = (v: unknown): void => {
      if (v == null) return
      if (typeof v === 'number') kind = mergeKind(kind, 'number')
      else if (typeof v === 'boolean') kind = mergeKind(kind, 'boolean')
      else kind = 'string'
    }
    for (const r of rows) visitVal(r.properties[key])
    if (extraRow) visitVal(extraRow.properties[key])
    const finalKind = kind as 'empty' | 'number' | 'boolean' | 'string'
    const type: WkbColumnType = finalKind === 'number' ? 'DOUBLE' : finalKind === 'boolean' ? 'BOOLEAN' : 'VARCHAR'
    const base = key.replace(/[\u0000-\u001f]/g, ' ').trim() || 'col'
    let col = base
    let n = 2
    while (usedCols.has(col.toLowerCase())) { col = `${base}_${n}`; n++ }
    usedCols.add(col.toLowerCase())
    plans.push({ key, col, type })
  }
  return plans
}

function coerceValue(v: unknown, type: WkbColumnType): string | number | boolean | null {
  if (v == null) return null
  if (type === 'DOUBLE') {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null
    if (typeof v === 'bigint') return Number(v)
    if (typeof v === 'boolean') return v ? 1 : 0
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v)
      return Number.isFinite(n) ? n : null
    }
    return null
  }
  if (type === 'BOOLEAN') {
    if (typeof v === 'boolean') return v
    if (typeof v === 'number') return v !== 0
    if (typeof v === 'string') {
      const s = v.trim().toLowerCase()
      if (s === 'true' || s === '1') return true
      if (s === 'false' || s === '0') return false
    }
    return null
  }
  if (type === 'BIGINT') {
    if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v)
    if (typeof v === 'bigint') return Number(v)
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v)
      return Number.isFinite(n) ? Math.trunc(n) : null
    }
    return null
  }
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v)
  try { return JSON.stringify(v) } catch { return String(v) }
}

function rowToFeature(row: JsVectorRow): Feature | null {
  if (!row.geometry) return null
  return {
    type: 'Feature',
    properties: { ...row.properties },
    geometry: row.geometry,
  }
}

function geometryFamily(geom: NonNullable<JsVectorRow['geometry']>): GeomFamily | null {
  switch (geom.type) {
    case 'Point':
    case 'MultiPoint':
      return 'point'
    case 'LineString':
    case 'MultiLineString':
      return 'line'
    case 'Polygon':
    case 'MultiPolygon':
      return 'polygon'
    default:
      return null
  }
}

function geometrySummaryOf(geom: NonNullable<JsVectorRow['geometry']>): string {
  return geom.type
}

/**
 * JS 矢量行统一加载器（流式，≤阈值全量物化；>阈值分批入 DuckDB WKB 表 + 抽样展示）。
 * Unified streaming loader for JS vector rows (materialize in full up to threshold; above threshold, batch-insert into a DuckDB WKB table + sample for display).
 */
export async function loadJsVectorLayer(opts: JsVectorLayerLoadOptions): Promise<LoadedVectorData> {
  const { engine, layerName } = opts
  const threshold = Math.max(1, engine.threshold)
  const maxFeatures = opts.maxFeatures ?? MAX_VECTOR_FEATURES

  // 解析源 CRS / resolve source CRS
  const explicit = typeof opts.sourceCrs === 'string' && opts.sourceCrs.trim() ? opts.sourceCrs.trim() : null
  let transform: ((g: NonNullable<JsVectorRow['geometry']>) => NonNullable<JsVectorRow['geometry']>) | null = null
  let crsInfo: SourceCrsInfo
  let duckSourceCrs: string | null = null
  if (explicit) {
    const norm = normalizeCrsName(explicit)
    transform = makeCrsTransformer(explicit, opts.crsDefinition)
    duckSourceCrs = norm
    crsInfo = { crs: norm, mixed: false, srids: [], status: 'declared' }
  } else {
    const detectedRaw = typeof opts.detectedCrs === 'string' && opts.detectedCrs.trim() ? opts.detectedCrs.trim() : null
    const normDetected = detectedRaw ? normalizeCrsName(detectedRaw) : null
    if (detectedRaw && normDetected) {
      transform = makeCrsTransformer(detectedRaw, opts.crsDefinition)
      duckSourceCrs = normDetected
      crsInfo = { crs: normDetected, mixed: false, srids: [], status: 'declared' }
    } else if (opts.crsDeclared === false) {
      crsInfo = { crs: null, mixed: false, srids: [], status: 'assumed-undefined' }
    } else if (detectedRaw) {
      // EPSG:4326 / CRS84 归一为 null / normalized to null
      crsInfo = { crs: null, mixed: false, srids: [], status: 'declared' }
      duckSourceCrs = null
    } else {
      crsInfo = { crs: null, mixed: false, srids: [], status: opts.crsDeclared === true ? 'declared' : 'assumed-undefined' }
    }
  }

  const rowsBuf: JsVectorRow[] = []
  const warnings: string[] = [...(opts.warnings ?? [])]
  let total = 0
  let skippedBad = 0
  let tableMode = false
  let tableName: string | null = null
  let plans: ColumnPlan[] = []
  let nextRid = 0
  const pending: WkbBatchRow[] = []
  const BATCH = 2000
  const bboxAcc: { bbox: [number, number, number, number] | null } = { bbox: null }
  const familySet = new Set<GeomFamily>()
  const geomTypeSet = new Set<string>()

  const flush = async (): Promise<void> => {
    if (!tableName || pending.length === 0) return
    const batch = pending.splice(0, pending.length)
    await engine.insertWkbBatch(tableName, plans.map((p) => ({ name: p.col, type: p.type })), batch)
  }
  const insertRows = async (rows: JsVectorRow[]): Promise<void> => {
    if (!tableName) return
    for (const r of rows) {
      pending.push({
        rid: nextRid++,
        wkb: encodeWkb(r.geometry),
        values: plans.map((p) => coerceValue(r.properties[p.key], p.type)),
      })
      if (pending.length >= BATCH) await flush()
    }
  }
  const enterTableMode = async (currentRow: JsVectorRow): Promise<void> => {
    plans = buildColumnPlans(rowsBuf, currentRow)
    tableName = engine.nextTableName()
    await engine.createTableFromWkbRows(tableName, plans.map((p) => ({ name: p.col, type: p.type })))
    tableMode = true
    await insertRows(rowsBuf)
    await insertRows([currentRow])
    await flush()
  }

  try {
    const iterRes = await opts.iterate(async (rawRow) => {
      if (!rawRow || !rawRow.geometry) { skippedBad += 1; return }
      let geom = normalizeGeometry(rawRow.geometry)
      if (!geom) { skippedBad += 1; return }
      if (transform) {
        try {
          geom = normalizeGeometry(transform(geom))
        } catch {
          geom = null
        }
      }
      if (!geom) { skippedBad += 1; return }
      const props = rawRow.properties && typeof rawRow.properties === 'object' ? rawRow.properties : {}
      const row: JsVectorRow = { geometry: geom, properties: props }
      bboxAcc.bbox = extendBboxWithGeometry(bboxAcc.bbox, geom)
      geomTypeSet.add(geometrySummaryOf(geom))
      const fam = geometryFamily(geom)
      if (fam) familySet.add(fam)
      total += 1
      if (total > maxFeatures) {
        throw new TileArchiveError('FILE_TOO_LARGE', `图层「${layerName}」要素数超过上限 ${maxFeatures}，请拆分文件后再加载`)
      }
      if (!tableMode) {
        if (rowsBuf.length < threshold) {
          rowsBuf.push(row)
        } else {
          await enterTableMode(row)
        }
      } else {
        await insertRows([row])
      }
    })
    if (iterRes.badCount && iterRes.badCount > 0) skippedBad += iterRes.badCount
    for (const w of iterRes.warnings ?? []) if (!warnings.includes(w)) warnings.push(w)
    if (tableMode) await flush()
  } catch (err) {
    if (tableName) await engine.dropTable(tableName).catch(() => {})
    if (err instanceof TileArchiveError) throw err
    throw new TileArchiveError('CORRUPT_FILE', `加载图层「${layerName}」失败：${errMessage(err)}`)
  }

  if (total === 0) {
    if (tableName) await engine.dropTable(tableName).catch(() => {})
    throw new TileArchiveError('CORRUPT_FILE', `图层「${layerName}」中没有有效要素${skippedBad > 0 ? `（跳过无效 ${skippedBad} 个）` : ''}`)
  }

  const features: Feature[] = []
  for (const r of rowsBuf) {
    const f = rowToFeature(r)
    if (f) features.push(f)
  }
  const geojson: FeatureCollection = { type: 'FeatureCollection', features }
  const fullBbox = bboxAcc.bbox
  const rangeWarn = crsRangeWarning(fullBbox, crsInfo.status)
  const families = [...familySet]
  const badNote = skippedBad > 0 ? `；⚠ 跳过 ${skippedBad} 个无效要素` : ''
  const crsLine = `；坐标系：${crsReport(crsInfo)}`
  if (!tableMode) {
    return {
      totalCount: total,
      geojson,
      ...(fullBbox ? { fullBbox } : {}),
      ...(families.length > 1 ? { families } : {}),
      small: true,
      materialized: true,
      warnings,
      crsInfo,
      note: `源文件 ${total} 行，图层 ${total} 行，显示 ${features.length} 行（全量）${badNote}${crsLine}`
        + (rangeWarn ? `\n${rangeWarn}` : ''),
    }
  }
  const spatialNote = engine.hasSpatial
    ? ''
    : '\n⚠ 当前无 DuckDB spatial 扩展：大图层仅抽样展示，空间查询/视口裁剪不可用'
  return {
    totalCount: total,
    geojson,
    duckTable: tableName ?? undefined,
    duckGeom: { column: '__wkb', format: 'wkb', sourceCrs: duckSourceCrs },
    ...(fullBbox ? { fullBbox } : {}),
    ...(families.length > 1 ? { families } : {}),
    small: false,
    materialized: false,
    warnings,
    crsInfo,
    note: `源文件 ${total} 行，图层 ${total} 行，显示 ${features.length} 行（抽样）${badNote}`
      + `；几何列 __wkb：${crsReport(crsInfo)}`
      + (rangeWarn ? `\n${rangeWarn}` : '')
      + spatialNote,
  }
}

export interface StReadLayerOptions {
  /** GDAL 图层名（多图层格式传；单层格式留空）。 / GDAL layer name (multi-layer formats); omit for single-layer formats. */
  layer?: string
  sourceCrs?: string | null
}

/** ST_Read 主路径：统一剔除 GDAL 内部列 OGC_FID。 / ST_Read primary path: uniformly drops GDAL's internal OGC_FID column. */
export async function loadStReadVectorLayer(
  engine: DuckDbEngine,
  sourcePath: string,
  opts: StReadLayerOptions = {},
): Promise<LoadedVectorData> {
  const data = await loadVectorSourceData(engine, sourcePath, {
    ...(opts.layer ? { layer: opts.layer } : {}),
    ...(opts.sourceCrs ? { sourceCrs: opts.sourceCrs } : {}),
    dropColumns: ['OGC_FID'],
  })
  return {
    ...data,
    duckGeom: data.duckGeom ? { column: data.duckGeom.column, format: 'wkb' as const, sourceCrs: data.duckGeom.sourceCrs } : undefined,
  } as LoadedVectorData
}

/**
 * 选层解析：显式 layer/layers 校验（未知层 400 可用层名列表；非空间层拒绝；上限 50）；未显式指定时按阈值自动全选或抛 LAYER_SELECTION_REQUIRED。
 * Resolve layer selection: validate explicit layer/layers (unknown -> available list; non-spatial rejected; cap 50); auto-select up to threshold or throw LAYER_SELECTION_REQUIRED.
 */
export function resolveLayerSelection(
  inspect: { layers: LayerCandidate[]; effectiveSpatialLayers: number },
  threshold: number,
  req: { layer?: string; layers?: string[] } = {},
): ResolvedSelection {
  const explicitNames: string[] = []
  const seen = new Set<string>()
  const pushName = (n: unknown): void => {
    if (typeof n !== 'string') return
    const t = n.trim()
    if (!t || seen.has(t)) return
    seen.add(t)
    explicitNames.push(t)
  }
  if (typeof req.layer === 'string') pushName(req.layer)
  if (Array.isArray(req.layers)) for (const n of req.layers) pushName(n)
  const spatialCandidates = inspect.layers.filter((l) => l.spatial)
  const byName = new Map(inspect.layers.map((l) => [l.name, l]))
  if (explicitNames.length > 0) {
    const unknown = explicitNames.filter((n) => !byName.has(n))
    if (unknown.length > 0) {
      const available = spatialCandidates.map((l) => l.name).join(', ') || '（无可用空间图层）'
      throw new TileArchiveError('LAYER_NOT_FOUND', `未知图层：${unknown.join(', ')}；可用图层：${available}`)
    }
    const nonSpatial = explicitNames.filter((n) => !byName.get(n)!.spatial)
    if (nonSpatial.length > 0) {
      throw new TileArchiveError('INVALID_REQUEST', `图层「${nonSpatial.join('、')}」不是空间图层（${byName.get(nonSpatial[0]!)?.note ?? '非空间内容'}），无法上图`)
    }
    if (explicitNames.length > MAX_LAYER_SELECTION) {
      throw new TileArchiveError('TOO_MANY_LAYERS', `一次最多加载 ${MAX_LAYER_SELECTION} 个图层（当前选择 ${explicitNames.length} 个），请分批加载`)
    }
    return { names: explicitNames, explicit: true, skipped: [] }
  }
  const skipped = inspect.layers
    .filter((l) => !l.spatial)
    .map((l) => ({ name: l.name, reason: l.note ?? '非空间内容，跳过' }))
  if (spatialCandidates.length > threshold) {
    throw new TileArchiveError(
      'LAYER_SELECTION_REQUIRED',
      `该文件含 ${spatialCandidates.length} 个图层，超过自动加载阈值 ${threshold}；请指定要加载的图层（layers 参数），可用图层：${spatialCandidates.map((l) => l.name).join(', ')}`,
    )
  }
  return { names: spatialCandidates.map((l) => l.name), explicit: false, skipped }
}
