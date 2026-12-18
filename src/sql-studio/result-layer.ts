/**
 * SQL 结果上图与目录项几何预览：
 * - GEOMETRY（已由 session-conn 转为 GeoJSON 文本）或经纬度列 → GeoJSON FeatureCollection
 * - 生成结果图层（makeResultLayer / appendLayer），返回 bbox 与几何来源
 * - 目录项（图层 / 服务 / 外部表格 / 内存对象）几何预览（默认 2,000 要素上限）
 */
import type { Feature, FeatureCollection, Geometry, Position } from 'geojson'
import { quoteIdent } from '../duckdb/geometry.js'
import { appendLayer, makeResultLayer } from '../geo-processing.js'
import type { WebgisState } from '../session-state.js'
import { StudioError } from './errors.js'
import { STUDIO_MAX_GEOMETRY_PREVIEW, STUDIO_MAX_RESULT_ROWS } from './limits.js'
import type { SessionQueryResult } from './session-conn.js'
import type { StudioJsonValue, StudioSession } from './types.js'

export type BBox4 = [number, number, number, number]

export interface GeometryColumnLike {
  name: string
  type?: string
  isGeometry?: boolean
}

const GEOMETRY_NAME_RE = /^(geom|geometry|the_geom|geojson|shape|wkb_geometry)$/i
const LON_NAME_RE = /^(lon|lng|long|longitude|x|经度)$/i
const LAT_NAME_RE = /^(lat|latitude|y|纬度)$/i

export function isGeometryColumn(c: GeometryColumnLike): boolean {
  if (c.isGeometry) return true
  return typeof c.type === 'string' && /^GEOMETRY/i.test(c.type.trim())
}

/** 在列描述中查找几何列与经纬度列（用于预览/兜底）。 */
export function inspectGeometryColumns(cols: GeometryColumnLike[]): {
  geometryColumn?: string
  coordColumns?: { lon: string; lat: string }
} {
  const geom = cols.find(isGeometryColumn)
  if (geom) return { geometryColumn: geom.name }
  let lon: string | undefined
  let lat: string | undefined
  for (const c of cols) {
    if (!lon && LON_NAME_RE.test(c.name.trim())) lon = c.name
    if (!lat && LAT_NAME_RE.test(c.name.trim())) lat = c.name
  }
  if (lon && lat && lon !== lat) return { coordColumns: { lon, lat } }
  // 名字不在常见集合内时尝试按类型推测（仅当列数很少时）
  return {}
}

function isGeometryObject(v: unknown): v is Geometry {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const t = (v as { type?: unknown }).type
  if (typeof t !== 'string') return false
  return ['Point', 'MultiPoint', 'LineString', 'MultiLineString', 'Polygon', 'MultiPolygon', 'GeometryCollection'].includes(t)
}

function parseGeometryValue(v: unknown): Geometry | null {
  if (v === null || v === undefined) return null
  if (isGeometryObject(v)) return v
  if (typeof v === 'string') {
    const s = v.trim()
    if (!s.startsWith('{')) return null
    try {
      const parsed = JSON.parse(s) as unknown
      if (isGeometryObject(parsed)) return parsed
    } catch {
      return null
    }
  }
  return null
}

function toFiniteNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  if (typeof v === 'bigint') {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  return null
}

/** 递归遍历几何坐标并累加 bbox（含 GeometryCollection）。 */
export function extendBboxWithGeometry(bbox: BBox4 | null, geom: Geometry | null): BBox4 | null {
  if (!geom) return bbox
  let out = bbox
  const visitPos = (pos: Position): void => {
    const x = pos[0]
    const y = pos[1]
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return
    if (!out) out = [x, y, x, y]
    else {
      if (x < out[0]) out[0] = x
      if (y < out[1]) out[1] = y
      if (x > out[2]) out[2] = x
      if (y > out[3]) out[3] = y
    }
  }
  const visitCoords = (coords: unknown, depth: number): void => {
    if (depth > 8 || !Array.isArray(coords)) return
    if (coords.length >= 2 && typeof coords[0] === 'number' && typeof coords[1] === 'number') {
      visitPos(coords as Position)
      return
    }
    for (const item of coords) visitCoords(item, depth + 1)
  }
  if (geom.type === 'GeometryCollection') {
    for (const g of geom.geometries ?? []) out = extendBboxWithGeometry(out, g)
    return out
  }
  visitCoords((geom as { coordinates?: unknown }).coordinates, 0)
  return out
}

export type NullableGeometryFeature = Feature<Geometry | null>

export interface BuiltFeatures {
  features: NullableGeometryFeature[]
  geometrySource: 'geometry' | 'lonlat' | null
  bbox: BBox4 | null
  invalidGeometryRows: number
}

/** 从查询结果列/行构建要素（列名大小写保持原样）。 */
export function buildFeaturesFromRows(
  columns: GeometryColumnLike[],
  rows: StudioJsonValue[][],
  opts: { limit?: number; geometryColumn?: string; coordColumns?: { lon: string; lat: string } } = {},
): BuiltFeatures {
  const limit = Math.max(1, Math.floor(opts.limit ?? rows.length))
  const geomColName = opts.geometryColumn
  const geomIdx = geomColName ? columns.findIndex((c) => c.name === geomColName) : columns.findIndex(isGeometryColumn)
  let coord = opts.coordColumns
  if (!coord && geomIdx < 0) coord = inspectGeometryColumns(columns).coordColumns
  const lonIdx = coord ? columns.findIndex((c) => c.name === coord!.lon) : -1
  const latIdx = coord ? columns.findIndex((c) => c.name === coord!.lat) : -1

  let geometrySource: 'geometry' | 'lonlat' | null = null
  if (geomIdx >= 0) geometrySource = 'geometry'
  else if (lonIdx >= 0 && latIdx >= 0) geometrySource = 'lonlat'
  else return { features: [], geometrySource: null, bbox: null, invalidGeometryRows: 0 }

  const features: NullableGeometryFeature[] = []
  let bbox: BBox4 | null = null
  let invalidGeometryRows = 0
  const max = Math.min(rows.length, limit)
  for (let i = 0; i < max; i++) {
    const row = rows[i] ?? []
    const properties: Record<string, unknown> = {}
    for (let c = 0; c < columns.length; c++) {
      const col = columns[c]!
      if (geometrySource === 'geometry' && c === geomIdx) continue
      if (col.name === '__studio_geom') continue
      properties[col.name] = row[c] ?? null
    }
    let geometry: Geometry | null = null
    if (geometrySource === 'geometry') {
      geometry = parseGeometryValue(row[geomIdx])
      if (!geometry) invalidGeometryRows += 1
    } else {
      const lon = toFiniteNumber(row[lonIdx])
      const lat = toFiniteNumber(row[latIdx])
      if (lon !== null && lat !== null && lon >= -180 && lon <= 180 && lat >= -90 && lat <= 90) {
        geometry = { type: 'Point', coordinates: [lon, lat] }
      } else {
        invalidGeometryRows += 1
      }
    }
    features.push({ type: 'Feature', id: i + 1, properties, geometry })
    if (geometry !== null) bbox = extendBboxWithGeometry(bbox, geometry)
  }
  return { features, geometrySource, bbox, invalidGeometryRows }
}

export interface MountResultOutcome {
  layerId: string
  name: string
  featureCount: number
  bbox?: [number, number, number, number]
  geometrySource: 'geometry' | 'lonlat'
  truncated?: boolean
}

/** 将一次已执行且通过守卫的查询结果挂载为地图结果图层（≤50,000 行）。 */
export function mountResultLayer(
  state: WebgisState,
  result: SessionQueryResult,
  opts: { id: string; name: string },
): MountResultOutcome {
  if (result.truncated && result.truncatedReason === 'byteLimit') {
    // 字节预算截断时结果行数不足，仍允许已返回部分上图，但标记 truncated
  }
  if (result.rowCount > STUDIO_MAX_RESULT_ROWS) {
    throw new StudioError('MOUNT_RESULT_TOO_LARGE', `结果超过 ${STUDIO_MAX_RESULT_ROWS} 行上限，无法上图；请先聚合或添加 LIMIT`, 400)
  }
  if (result.rowCount === 0) {
    throw new StudioError('MOUNT_EMPTY', '查询结果为空，无法上图', 400)
  }
  const built = buildFeaturesFromRows(result.columns, result.rows, { limit: STUDIO_MAX_RESULT_ROWS })
  if (!built.geometrySource) {
    throw new StudioError('MOUNT_NO_SPATIAL', '查询结果中没有可识别的几何列或经纬度列，无法上图', 400)
  }
  const validCount = built.features.length - built.invalidGeometryRows
  if (validCount <= 0) {
    throw new StudioError('MOUNT_NO_SPATIAL', '查询结果中没有有效的几何或经纬度值，无法上图', 400)
  }
  // 仅保留有几何的要素进入图层；无效几何行丢弃并计入 featureCount 准确值
  const features = built.features.filter((f): f is Feature => f.geometry !== null)
  const fc: FeatureCollection = { type: 'FeatureCollection', features }
  const layer = makeResultLayer({
    id: opts.id,
    name: opts.name,
    geojson: fc,
    source: 'sql',
    cluster: false,
  })
  state.layers = appendLayer(state.layers ?? [], layer)
  const truncated = result.truncated === true
  return {
    layerId: layer.id,
    name: layer.name,
    featureCount: features.length,
    ...(built.bbox ? { bbox: built.bbox } : {}),
    geometrySource: built.geometrySource,
    ...(truncated ? { truncated: true } : {}),
  }
}

/**
 * 目录项几何预览：按关系名 + 几何列/经纬度列查询至多 limit 条要素。
 * 仅由管理器传入已通过 Catalog 白名单的关系名。
 */
export async function previewRelationGeometry(
  session: StudioSession,
  sqlName: string,
  geom: { geometryColumn?: string; coordColumns?: { lon: string; lat: string } },
  limitRaw?: number,
): Promise<{ featureCollection: FeatureCollection; bbox?: [number, number, number, number]; truncated: boolean }> {
  const limit = Math.max(1, Math.min(STUDIO_MAX_GEOMETRY_PREVIEW, Math.floor(Number(limitRaw) || STUDIO_MAX_GEOMETRY_PREVIEW)))
  if (!geom.geometryColumn && !geom.coordColumns) {
    throw new StudioError('ITEM_NOT_SPATIAL', '该目录项不是空间对象，无法进行地图高亮定位', 400)
  }
  const rel = quoteIdent(sqlName)
  let sql: string
  if (geom.geometryColumn) {
    const g = quoteIdent(geom.geometryColumn)
    sql = `SELECT * EXCLUDE (${g}), ST_AsGeoJSON(${g}) AS "__studio_geom" FROM ${rel} WHERE ${g} IS NOT NULL LIMIT ${limit + 1}`
  } else {
    sql = `SELECT * FROM ${rel} LIMIT ${limit + 1}`
  }
  let res: { columns: Array<{ name: string; type: string }>; rows: StudioJsonValue[][]; truncated: boolean }
  try {
    res = await session.conn.queryInternal(sql, { maxRows: limit + 1, maxBytes: 32 * 1024 * 1024 })
  } catch (err) {
    throw new StudioError('SQL_ERROR', `读取几何预览失败：${err instanceof Error ? err.message : String(err)}`, 400)
  }
  const columns = res.columns
  let built: BuiltFeatures
  if (geom.geometryColumn) {
    const idx = columns.findIndex((c) => c.name === '__studio_geom')
    const mapped: GeometryColumnLike[] = columns.map((c, i) => (i === idx ? { ...c, isGeometry: true } : c))
    built = buildFeaturesFromRows(mapped, res.rows, {
      limit,
      ...(idx >= 0 ? { geometryColumn: '__studio_geom' } : {}),
    })
  } else {
    built = buildFeaturesFromRows(columns, res.rows, {
      limit,
      ...(geom.coordColumns ? { coordColumns: geom.coordColumns } : {}),
    })
  }
  const features = built.features.slice(0, limit).filter((f): f is Feature => f.geometry !== null)
  const truncated = res.rows.length > limit || built.features.length > limit
  const fc: FeatureCollection = { type: 'FeatureCollection', features }
  return {
    featureCollection: fc,
    ...(built.bbox ? { bbox: built.bbox } : {}),
    truncated,
  }
}
