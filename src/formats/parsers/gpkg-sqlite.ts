/**
 * GPKG 纯 JS 回退解析器：使用 Node 内置 node:sqlite 只读打开 GPKG（SQLite）文件，
 * 读取 gpkg_contents / gpkg_geometry_columns / gpkg_spatial_ref_sys 枚举图层，
 * 解析 GPKG 二进制几何（GP header + envelope + WKB，wkx 解码）并分页流式读取要素。
 * 不依赖 DuckDB spatial；所有查询参数化，表名对照 gpkg_contents 白名单并双引号转义。
 */
import { DatabaseSync } from 'node:sqlite'
import { stat } from 'node:fs/promises'
import type { Geometry } from 'geojson'
import { TileArchiveError, errMessage } from '../../tiles/errors.js'
import { MAX_VECTOR_FEATURES } from '../../upload-limits.js'
import { decodeWkb, normalizePropValue, type JsVectorRow } from './shared.js'

export interface GpkgLayerMeta {
  /** 表名（稳定标识，ST_Read layer 同名）。 / Table name (stable id, same as ST_Read layer). */
  name: string
  title?: string
  description?: string
  geometryType: string
  geometryColumn: string
  featureCount?: number
  fields: string[]
  crs: string
  crsUndefined: boolean
  crsOrg?: string
  srsId: number
  spatial: boolean
  note?: string
  warnings: string[]
  /** 非空间内容类型（tiles/attributes 等）。 / Non-feature data_type. */
  dataType: string
}

export interface GpkgInspectResult {
  layers: GpkgLayerMeta[]
  warnings: string[]
}

function quoteSqliteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

function normalizeGpkgGeometryType(raw: string | null | undefined): string {
  const t = (raw ?? '').trim().toUpperCase()
  switch (t) {
    case 'POINT': return 'Point'
    case 'LINESTRING': return 'LineString'
    case 'POLYGON': return 'Polygon'
    case 'MULTIPOINT': return 'MultiPoint'
    case 'MULTILINESTRING': return 'MultiLineString'
    case 'MULTIPOLYGON': return 'MultiPolygon'
    case 'GEOMETRYCOLLECTION': return 'GeometryCollection'
    case 'GEOMETRY': return 'Mixed'
    case 'CIRCULARSTRING':
    case 'COMPOUNDCURVE':
    case 'CURVEPOLYGON':
    case 'MULTICURVE':
    case 'MULTISURFACE':
    case 'CURVE':
    case 'SURFACE':
      return 'Mixed'
    default:
      return 'Unknown'
  }
}

function parseSrs(row: { srs_id: number; organization: string | null; organization_coordsys_id: number | null } | undefined, srsId: number): { crs: string; undefinedFlag: boolean; org?: string; warning?: string } {
  if (!row) {
    if (srsId === 4326) return { crs: 'EPSG:4326', undefinedFlag: false }
    return { crs: 'EPSG:4326', undefinedFlag: true, warning: `GPKG 图层 srs_id=${srsId} 未在 gpkg_spatial_ref_sys 中定义，已按 WGS84 处理` }
  }
  const org = (row.organization ?? '').trim().toUpperCase()
  const code = row.organization_coordsys_id
  if (org === 'EPSG' && Number.isFinite(code) && code != null && code > 0) {
    return { crs: `EPSG:${code}`, undefinedFlag: false, org }
  }
  if (srsId === 0 || srsId === -1 || org === 'NONE' || !org || org === 'UNDEFINED') {
    return { crs: 'EPSG:4326', undefinedFlag: true, org: org || undefined, warning: 'GPKG 图层 CRS 未定义（srs_id 0/-1），已按 WGS84 处理' }
  }
  if (srsId === 4326 || (Number.isFinite(code) && code === 4326)) {
    return { crs: 'EPSG:4326', undefinedFlag: false, org }
  }
  if (Number.isFinite(code) && code != null && code > 0) {
    return { crs: `EPSG:${code}`, undefinedFlag: false, org }
  }
  return { crs: 'EPSG:4326', undefinedFlag: true, org, warning: `GPKG 图层 CRS 组织「${org}」无法映射到 EPSG，已按 WGS84 处理` }
}

function openReadOnly(filePath: string): DatabaseSync {
  let db: DatabaseSync
  try {
    db = new DatabaseSync(filePath, { readOnly: true })
    db.exec('PRAGMA query_only = ON')
    db.exec('PRAGMA busy_timeout = 3000')
  } catch (err) {
    throw new TileArchiveError('CORRUPT_FILE', `无法只读打开 GPKG 文件：${errMessage(err)}（请先关闭正在写入该文件的程序）`)
  }
  return db
}

function tableExists(db: DatabaseSync, name: string): boolean {
  const stmt = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table','view') AND name = ? LIMIT 1")
  return !!stmt.get(name)
}

/** 枚举 GPKG 图层（含非空间内容标记）。 / Enumerate GPKG layers (including non-spatial entries). */
export function inspectGpkgSqlite(filePath: string): GpkgInspectResult {
  let db: DatabaseSync
  try {
    db = openReadOnly(filePath)
  } catch (err) {
    if (err instanceof TileArchiveError) throw err
    throw new TileArchiveError('CORRUPT_FILE', `无法打开 GPKG 文件：${errMessage(err)}`)
  }
  try {
    if (!tableExists(db, 'gpkg_contents')) {
      throw new TileArchiveError('CORRUPT_FILE', '不是有效的 GPKG 文件（缺少 gpkg_contents 表）')
    }
    const contents = db.prepare(
      'SELECT table_name, data_type, identifier, description, srs_id, min_x, min_y, max_x, max_y FROM gpkg_contents',
    ).all() as Array<Record<string, unknown>>
    if (contents.length === 0) {
      throw new TileArchiveError('CORRUPT_FILE', 'GPKG 文件不含任何图层（gpkg_contents 为空）')
    }
    const hasGeomCols = tableExists(db, 'gpkg_geometry_columns')
    const hasSrs = tableExists(db, 'gpkg_spatial_ref_sys')
    const geomStmt = hasGeomCols
      ? db.prepare('SELECT table_name, column_name, geometry_type_name, srs_id FROM gpkg_geometry_columns WHERE table_name = ? LIMIT 1')
      : null
    const srsStmt = hasSrs
      ? db.prepare('SELECT srs_id, organization, organization_coordsys_id FROM gpkg_spatial_ref_sys WHERE srs_id = ? LIMIT 1')
      : null
    const layers: GpkgLayerMeta[] = []
    const warnings: string[] = []
    for (const row of contents) {
      const tableName = String(row.table_name ?? '')
      if (!tableName) continue
      const dataType = String(row.data_type ?? '')
      const identifier = typeof row.identifier === 'string' && row.identifier.trim() ? row.identifier.trim() : undefined
      const description = typeof row.description === 'string' && row.description.trim() ? row.description.trim() : undefined
      if (dataType !== 'features') {
        layers.push({
          name: tableName,
          ...(identifier && identifier !== tableName ? { title: identifier } : {}),
          ...(description ? { description } : {}),
          geometryType: dataType === 'tiles' ? 'Raster' : 'Table',
          geometryColumn: '',
          fields: [],
          crs: '',
          crsUndefined: false,
          srsId: Number(row.srs_id ?? 0),
          spatial: false,
          note: '非空间内容，跳过',
          warnings: [],
          dataType,
        })
        continue
      }
      const geomRow = geomStmt ? (geomStmt.get(tableName) as Record<string, unknown> | undefined) : undefined
      const geomColumn = geomRow && typeof geomRow.column_name === 'string' ? geomRow.column_name : ''
      if (!tableExists(db, tableName)) {
        layers.push({
          name: tableName,
          ...(identifier && identifier !== tableName ? { title: identifier } : {}),
          geometryType: 'Unknown',
          geometryColumn: geomColumn,
          fields: [],
          crs: 'EPSG:4326',
          crsUndefined: true,
          srsId: 0,
          spatial: false,
          note: 'gpkg_contents 声明的要素表在文件中不存在，跳过',
          warnings: [],
          dataType,
        })
        continue
      }
      let fields: string[] = []
      try {
        const info = db.prepare(`PRAGMA table_info(${quoteSqliteIdent(tableName)})`).all() as Array<Record<string, unknown>>
        fields = info.map((c) => String(c.name ?? '')).filter((n) => n && n !== geomColumn)
      } catch { /* ignore */ }
      if (!geomColumn) {
        layers.push({
          name: tableName,
          ...(identifier && identifier !== tableName ? { title: identifier } : {}),
          ...(description ? { description } : {}),
          geometryType: 'Table',
          geometryColumn: '',
          fields,
          crs: '',
          crsUndefined: false,
          srsId: Number(row.srs_id ?? 0),
          spatial: false,
          note: '缺少几何列定义（gpkg_geometry_columns），作为非空间表跳过',
          warnings: [],
          dataType,
        })
        continue
      }
      const srsId = Number(geomRow?.srs_id ?? row.srs_id ?? 0)
      const srsRow = srsStmt ? (srsStmt.get(srsId) as Record<string, unknown> | undefined) : undefined
      const srs = parseSrs(srsRow as never, srsId)
      if (srs.warning) warnings.push(`${identifier || tableName}：${srs.warning}`)
      let featureCount: number | undefined
      try {
        const c = db.prepare(`SELECT COUNT(*) AS c FROM ${quoteSqliteIdent(tableName)}`).get() as Record<string, unknown> | undefined
        const n = Number(c?.c ?? NaN)
        if (Number.isFinite(n)) featureCount = n
      } catch { /* ignore */ }
      layers.push({
        name: tableName,
        ...(identifier && identifier !== tableName ? { title: identifier } : {}),
        ...(description ? { description } : {}),
        geometryType: normalizeGpkgGeometryType(typeof geomRow?.geometry_type_name === 'string' ? geomRow.geometry_type_name : 'GEOMETRY'),
        geometryColumn: geomColumn,
        ...(featureCount !== undefined ? { featureCount } : {}),
        fields,
        crs: srs.crs,
        crsUndefined: srs.undefinedFlag,
        ...(srs.org ? { crsOrg: srs.org } : {}),
        srsId,
        spatial: true,
        ...(srs.undefinedFlag ? { note: 'CRS 未定义，按 WGS84 处理' } : {}),
        warnings: srs.warning ? [srs.warning] : [],
        dataType,
      })
    }
    if (!layers.some((l) => l.spatial)) {
      throw new TileArchiveError('CORRUPT_FILE', 'GPKG 文件中没有有效的空间要素图层')
    }
    return { layers, warnings }
  } catch (err) {
    if (err instanceof TileArchiveError) throw err
    throw new TileArchiveError('CORRUPT_FILE', `GPKG 元数据读取失败：${errMessage(err)}`)
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
}

/**
 * 解析 GPKG 二进制几何：`GP` magic + version + flags + srs_id + 可选 envelope + WKB。
 * 空几何返回 null；损坏抛错。
 */
export function parseGpkgGeometryBlob(blob: Uint8Array): { geometry: Geometry | null; srsId: number } {
  if (!(blob instanceof Uint8Array) || blob.byteLength < 8) {
    throw new Error('GPKG 几何 blob 过短')
  }
  if (blob[0] !== 0x47 || blob[1] !== 0x50) {
    throw new Error('GPKG 几何 magic 不是 GP')
  }
  const flags = blob[3]!
  const little = (flags & 0x01) === 0x01
  const envType = (flags >> 1) & 0x07
  const empty = (flags & 0x10) !== 0
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength)
  const srsId = view.getInt32(4, little)
  const envCount = envType === 1 ? 4 : envType === 2 || envType === 3 ? 6 : envType === 4 ? 8 : 0
  const wkbStart = 8 + envCount * 8
  if (empty) return { geometry: null, srsId }
  if (wkbStart >= blob.byteLength) throw new Error('GPKG 几何 blob 缺少 WKB 数据')
  const geom = decodeWkb(blob.subarray(wkbStart))
  if (!geom) throw new Error('GPKG WKB 解码失败')
  return { geometry: geom, srsId }
}

/**
 * 读取 GPKG 某 srs_id 的 WKT 定义（供 proj4 注册非内置坐标系）。 / Read the WKT definition for a GPKG srs_id (for proj4 registration).
 */
export function getGpkgSrsDefinition(filePath: string, srsId: number): string | null {
  try {
    const db = openReadOnly(filePath)
    try {
      if (!tableExists(db, 'gpkg_spatial_ref_sys')) return null
      const row = db.prepare('SELECT definition FROM gpkg_spatial_ref_sys WHERE srs_id = ? LIMIT 1').get(srsId) as Record<string, unknown> | undefined
      const def = row && typeof row.definition === 'string' ? row.definition.trim() : ''
      return def || null
    } finally {
      try { db.close() } catch { /* ignore */ }
    }
  } catch {
    return null
  }
}

export interface GpkgIterOptions {
  /** 每批读取行数（默认 5000）。 / Rows per page (default 5000). */
  pageSize?: number
  maxFeatures?: number
}

/**
 * 分页流式读取 GPKG 要素表。回调接收归一化属性 + 解析后的 GeoJSON 几何（空/坏几何跳过计数）。
 * Page through a GPKG feature table, yielding normalized properties + decoded GeoJSON geometry.
 */
export async function iterateGpkgLayer(
  filePath: string,
  tableName: string,
  onRow: (row: JsVectorRow, index: number) => void | Promise<void>,
  opts: GpkgIterOptions = {},
): Promise<{ total: number; badCount: number; layer: GpkgLayerMeta }> {
  let st: Awaited<ReturnType<typeof stat>>
  try {
    st = await stat(filePath)
  } catch (err) {
    throw new TileArchiveError('FILE_NOT_FOUND', `无法读取 GPKG 文件：${errMessage(err)}`)
  }
  if (st.size === 0) throw new TileArchiveError('EMPTY_FILE', 'GPKG 文件为空')
  const inspect = inspectGpkgSqlite(filePath)
  const layer = inspect.layers.find((l) => l.name === tableName)
  if (!layer) {
    throw new TileArchiveError('CORRUPT_FILE', `GPKG 中不存在图层「${tableName}」`)
  }
  if (!layer.spatial || !layer.geometryColumn) {
    throw new TileArchiveError('CORRUPT_FILE', `GPKG 表「${tableName}」不是空间要素图层`)
  }
  const geomCol = layer.geometryColumn
  const pageSize = Math.max(1, Math.min(50000, opts.pageSize ?? 5000))
  const maxFeatures = opts.maxFeatures ?? MAX_VECTOR_FEATURES
  const db = openReadOnly(filePath)
  let total = 0
  let badCount = 0
  try {
    const stmt = db.prepare(`SELECT * FROM ${quoteSqliteIdent(tableName)} LIMIT ? OFFSET ?`)
    let offset = 0
    for (;;) {
      let rows: Array<Record<string, unknown>>
      try {
        rows = stmt.all(pageSize, offset) as Array<Record<string, unknown>>
      } catch (err) {
        throw new TileArchiveError('CORRUPT_FILE', `GPKG 表「${tableName}」读取失败：${errMessage(err)}`)
      }
      if (rows.length === 0) break
      offset += rows.length
      for (const raw of rows) {
        const blobVal = raw[geomCol]
        if (blobVal == null) { badCount += 1; continue }
        if (!(blobVal instanceof Uint8Array)) { badCount += 1; continue }
        let geom: Geometry | null = null
        try {
          geom = parseGpkgGeometryBlob(blobVal).geometry
        } catch {
          geom = null
        }
        if (!geom) { badCount += 1; continue }
        const props: Record<string, string | number | boolean | null> = {}
        for (const [k, v] of Object.entries(raw)) {
          if (k === geomCol) continue
          if (v instanceof Uint8Array) {
            props[k] = `0x${Buffer.from(v.buffer, v.byteOffset, Math.min(v.byteLength, 32)).toString('hex')}${v.byteLength > 32 ? '…' : ''}`
          } else {
            props[k] = normalizePropValue(v)
          }
        }
        await onRow({ geometry: geom, properties: props }, total)
        total += 1
        if (total > maxFeatures) {
          throw new TileArchiveError('FILE_TOO_LARGE', `GPKG 图层「${tableName}」要素数超过上限 ${maxFeatures}，请拆分文件后再加载`)
        }
      }
      if (rows.length < pageSize) break
    }
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
  return { total, badCount, layer }
}
