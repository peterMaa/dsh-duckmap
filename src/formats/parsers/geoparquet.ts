/**
 * GeoParquet 解析器（DuckDB 内建 read_parquet + parquet_kv_metadata + wkx WKB 采样，不依赖 spatial）。
 * 解析 `geo` 元数据（primary_column / encoding / geometry_types / crs / bbox / covering），
 * 普通 parquet（缺少 geo 元数据）按 geometry/geom/wkb_geometry BLOB 列嗅探并警告。
 */
import { open, stat } from 'node:fs/promises'
import type { BBox, Feature, FeatureCollection, Geometry } from 'geojson'
import type { DuckDbEngine } from '../../duckdb/engine.js'
import { quoteIdent } from '../../duckdb/geometry.js'
import type { GeomFamily } from '../../duckdb/sampling.js'
import type { SourceCrsInfo } from '../../duckdb/geometry.js'
import { crsRangeWarning, crsReport } from '../../duckdb/geometry.js'
import { TileArchiveError, errMessage } from '../../tiles/errors.js'
import type { GeoParquetInfoSummary, LayerCandidate } from '../types.js'
import {
  decodeWkb,
  extendBboxWithGeometry,
  makeCrsTransformer,
  normalizeCrsName,
  normalizeGeometry,
  normalizePropValue,
  summarizeGeometryTypes,
  type JsVectorRow,
} from './shared.js'

function sqlQuote(p: string): string {
  return `'${p.replace(/\\/g, '/').replace(/'/g, "''")}'`
}

export interface GeoParquetMeta extends GeoParquetInfoSummary {
  columnsMeta: Record<string, { encoding?: string; geometryTypes?: string[]; crsPresent: boolean; crs?: unknown }>
}

function asFiniteNumber(x: unknown): number | null {
  return typeof x === 'number' && Number.isFinite(x) ? x : null
}

function parseBboxArray(raw: unknown): [number, number, number, number] | undefined {
  if (!Array.isArray(raw) || raw.length < 4) return undefined
  const nums = raw.slice(0, 4).map(asFiniteNumber)
  if (nums.some((n) => n == null)) return undefined
  const [a, b, c, d] = nums as [number, number, number, number]
  // GeoParquet bbox 顺序 [xmin, ymin, xmax, ymax]
  if (a > c || b > d) return undefined
  return [a, b, c, d]
}

function parseCrsString(s: string): { crs: string; kind: 'declared' | 'unknown'; normalized: string | null; warning?: string } {
  const raw = s.trim()
  if (/^EPSG:(\d+)$/i.test(raw)) {
    const code = Number(/^EPSG:(\d+)$/i.exec(raw)![1])
    return { crs: `EPSG:${code}`, kind: 'declared', normalized: code === 4326 ? null : `EPSG:${code}` }
  }
  if (/^(OGC:)?CRS84$/i.test(raw) || /urn:ogc:def:crs:OGC:1\.3:CRS84/i.test(raw)) {
    return { crs: 'EPSG:4326', kind: 'declared', normalized: null }
  }
  const urn = /urn:ogc:def:crs:EPSG::(\d+)/i.exec(raw)
  if (urn) {
    const code = Number(urn[1])
    return { crs: `EPSG:${code}`, kind: 'declared', normalized: code === 4326 ? null : `EPSG:${code}` }
  }
  const url = /\/def\/crs\/EPSG\/[^/]+\/(\d+)/i.exec(raw)
  if (url) {
    const code = Number(url[1])
    return { crs: `EPSG:${code}`, kind: 'declared', normalized: code === 4326 ? null : `EPSG:${code}` }
  }
  return {
    crs: raw,
    kind: 'unknown',
    normalized: null,
    warning: `无法解析 GeoParquet 的 CRS「${raw.length > 60 ? raw.slice(0, 60) + '…' : raw}」，按 WGS84 处理（如坐标非 WGS84 请传 sourceCrs 覆盖）`,
  }
}

/** 解析 PROJJSON 对象里的 EPSG code（id.authority/id.code 或 components）。 / Extract EPSG code from PROJJSON. */
function parseProjJsonCrs(obj: Record<string, unknown>): { crs: string; kind: 'declared' | 'unknown'; normalized: string | null; warning?: string } {
  const name = typeof obj.name === 'string' ? obj.name : ''
  const tryId = (id: unknown): { crs: string; normalized: string | null } | null => {
    if (typeof id === 'string') {
      const res = parseCrsString(id)
      if (res.kind === 'declared') return { crs: res.crs, normalized: res.normalized }
      return null
    }
    if (id && typeof id === 'object') {
      const o = id as Record<string, unknown>
      const auth = String(o.authority ?? o.auth_name ?? '').toUpperCase()
      const code = Number(o.code ?? o.auth_code)
      if (auth === 'EPSG' && Number.isFinite(code) && code > 0) {
        return { crs: `EPSG:${code}`, normalized: code === 4326 ? null : `EPSG:${code}` }
      }
      if (auth === 'OGC' && /CRS84/i.test(String(o.code ?? ''))) {
        return { crs: 'EPSG:4326', normalized: null }
      }
    }
    return null
  }
  const topId = tryId(obj.id)
  if (topId) return { ...topId, kind: 'declared' }
  if (Array.isArray(obj.components)) {
    for (const comp of obj.components) {
      if (comp && typeof comp === 'object') {
        const sub = tryId((comp as Record<string, unknown>).id)
        if (sub) return { ...sub, kind: 'declared' }
      }
    }
  }
  if (/wgs\s*84|crs84/i.test(name) && /geographic/i.test(String(obj.type ?? ''))) {
    return { crs: 'EPSG:4326', kind: 'declared', normalized: null }
  }
  return {
    crs: name ? `PROJJSON:${name}` : 'PROJJSON',
    kind: 'unknown',
    normalized: null,
    warning: `无法从 GeoParquet 的 PROJJSON CRS 解析 EPSG 编码${name ? `（${name}）` : ''}，按 WGS84 处理（如坐标非 WGS84 请传 sourceCrs 覆盖）`,
  }
}

/** 解析 geo 元数据里的 crs 字段（缺省/ null / 字符串 / PROJJSON）。 / Parse the `crs` field of GeoParquet `geo` metadata. */
export function parseGeoParquetCrsValue(
  raw: unknown,
  present: boolean,
): { crs: string; kind: 'declared' | 'default' | 'none' | 'unknown'; normalized: string | null; raw?: unknown; warning?: string } {
  if (!present) {
    return { crs: 'EPSG:4326', kind: 'default', normalized: null }
  }
  if (raw === null) {
    return {
      crs: 'EPSG:4326',
      kind: 'none',
      normalized: null,
      raw: null,
      warning: 'GeoParquet 的 CRS 为 null（未声明坐标系），按 WGS84 处理',
    }
  }
  if (typeof raw === 'string') {
    return { ...parseCrsString(raw), raw }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { ...parseProjJsonCrs(raw as Record<string, unknown>), raw }
  }
  return {
    crs: 'EPSG:4326',
    kind: 'unknown',
    normalized: null,
    raw,
    warning: 'GeoParquet 的 CRS 字段格式无法识别，按 WGS84 处理（如坐标非 WGS84 请传 sourceCrs 覆盖）',
  }
}

function valueToUtf8(v: unknown): string {
  if (typeof v === 'string') return v
  if (v instanceof Uint8Array) return Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('utf8')
  if (Buffer.isBuffer(v)) return v.toString('utf8')
  return String(v ?? '')
}

/** 读取 Parquet 的 `geo` 元数据（不存在返回 null；非法抛错）。 / Read the `geo` KV metadata from a Parquet file (null when absent). */
export async function readGeoParquetMeta(engine: DuckDbEngine, filePath: string): Promise<GeoParquetMeta | null> {
  let rows: Array<Record<string, unknown>>
  try {
    rows = await engine.run(`SELECT key, value FROM parquet_kv_metadata(${sqlQuote(filePath)})`)
  } catch (err) {
    throw new TileArchiveError('CORRUPT_FILE', `读取 Parquet 元数据失败：${errMessage(err)}`)
  }
  const geoRow = rows.find((r) => String(r.key ?? '') === 'geo')
  if (!geoRow) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(valueToUtf8(geoRow.value))
  } catch (err) {
    throw new TileArchiveError('CORRUPT_FILE', `GeoParquet 的 geo 元数据不是合法 JSON：${errMessage(err)}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TileArchiveError('CORRUPT_FILE', 'GeoParquet 的 geo 元数据不是对象')
  }
  const geo = parsed as Record<string, unknown>
  const primaryColumn = typeof geo.primary_column === 'string' && geo.primary_column.trim()
    ? geo.primary_column.trim()
    : 'geometry'
  const columnsRaw = geo.columns
  if (!columnsRaw || typeof columnsRaw !== 'object' || Array.isArray(columnsRaw)) {
    throw new TileArchiveError('CORRUPT_FILE', 'GeoParquet 的 geo 元数据缺少 columns 定义')
  }
  const columnsObj = columnsRaw as Record<string, unknown>
  const colMeta = columnsObj[primaryColumn] && typeof columnsObj[primaryColumn] === 'object'
    ? columnsObj[primaryColumn] as Record<string, unknown>
    : null
  if (!colMeta) {
    throw new TileArchiveError('CORRUPT_FILE', `GeoParquet 的 geo 元数据缺少主几何列「${primaryColumn}」的定义`)
  }
  const encodingRaw = colMeta.encoding
  const encoding = typeof encodingRaw === 'string' && encodingRaw.trim() ? encodingRaw.trim() : 'WKB'
  if (encoding.toUpperCase() !== 'WKB') {
    throw new TileArchiveError('UNSUPPORTED_FORMAT', `不支持的 GeoParquet 几何编码「${encoding}」（本插件仅支持 WKB）`)
  }
  const geometryTypesRaw = colMeta.geometry_types ?? geo.geometry_types
  const geometryTypes = Array.isArray(geometryTypesRaw)
    ? geometryTypesRaw.filter((x): x is string => typeof x === 'string' && x.length > 0)
    : []
  const crsPresent = Object.prototype.hasOwnProperty.call(colMeta, 'crs')
  const crsRes = parseGeoParquetCrsValue(colMeta.crs, crsPresent)
  const bbox = parseBboxArray(colMeta.bbox) ?? parseBboxArray(geo.bbox)
  const coveringRaw = colMeta.covering ?? geo.covering
  const covering = coveringRaw && typeof coveringRaw === 'object' && !Array.isArray(coveringRaw)
    ? coveringRaw as GeoParquetInfoSummary['covering']
    : undefined
  const columnsMeta: GeoParquetMeta['columnsMeta'] = {}
  for (const [k, v] of Object.entries(columnsObj)) {
    if (!v || typeof v !== 'object') continue
    const cm = v as Record<string, unknown>
    columnsMeta[k] = {
      ...(typeof cm.encoding === 'string' ? { encoding: cm.encoding } : {}),
      ...(Array.isArray(cm.geometry_types) ? { geometryTypes: cm.geometry_types.filter((x): x is string => typeof x === 'string') } : {}),
      crsPresent: Object.prototype.hasOwnProperty.call(cm, 'crs'),
      ...(Object.prototype.hasOwnProperty.call(cm, 'crs') ? { crs: cm.crs } : {}),
    }
  }
  return {
    ...(typeof geo.version === 'string' ? { version: geo.version } : {}),
    primaryColumn,
    encoding,
    geometryTypes,
    crs: crsRes.crs,
    crsKind: crsRes.kind,
    ...(crsRes.raw !== undefined ? { crsRaw: crsRes.raw } : {}),
    ...(crsRes.warning ? { crsWarning: crsRes.warning } : {}),
    ...(bbox ? { bbox } : {}),
    ...(covering ? { covering } : {}),
    columnsMeta,
  }
}

interface ParquetColumn {
  name: string
  type: string
}

async function describeParquet(engine: DuckDbEngine, filePath: string): Promise<ParquetColumn[]> {
  const rows = await engine.run(`DESCRIBE SELECT * FROM read_parquet(${sqlQuote(filePath)})`)
  const cols: ParquetColumn[] = []
  for (const r of rows) {
    const name = String(r.column_name ?? r.name ?? '')
    const type = String(r.column_type ?? r.type ?? '')
    if (name) cols.push({ name, type })
  }
  return cols
}

function isBinaryType(type: string): boolean {
  const t = type.toUpperCase()
  return t.includes('BLOB') || t.includes('BINARY') || t.includes('BYTEA')
}

async function parquetRowCount(engine: DuckDbEngine, filePath: string): Promise<number> {
  const rows = await engine.run(`SELECT COUNT(*) AS c FROM read_parquet(${sqlQuote(filePath)})`)
  const n = Number(rows[0]?.c ?? NaN)
  return Number.isFinite(n) ? n : 0
}

async function checkParquetMagic(filePath: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(filePath, 'r')
  } catch (err) {
    throw new TileArchiveError('FILE_NOT_FOUND', `无法读取 Parquet 文件：${errMessage(err)}`)
  }
  try {
    const st = await handle.stat()
    if (st.size === 0) throw new TileArchiveError('EMPTY_FILE', 'Parquet 文件为空')
    if (st.size < 12) throw new TileArchiveError('CORRUPT_FILE', 'Parquet 文件过短（不是有效的 Parquet）')
    const head = Buffer.allocUnsafe(4)
    const tail = Buffer.allocUnsafe(4)
    await handle.read(head, 0, 4, 0)
    await handle.read(tail, 0, 4, st.size - 4)
    if (head.toString('latin1') !== 'PAR1' || tail.toString('latin1') !== 'PAR1') {
      throw new TileArchiveError('CORRUPT_FILE', '不是有效的 Parquet 文件（缺少 PAR1 magic）')
    }
  } finally {
    await handle.close().catch(() => {})
  }
}

function inferGeoTypeFromWkbSamples(samples: unknown[]): { geometryTypes: string[]; ok: boolean } {
  const types: string[] = []
  let ok = false
  for (const s of samples) {
    if (!(s instanceof Uint8Array)) continue
    const geom = decodeWkb(s)
    if (geom) {
      ok = true
      if (!types.includes(geom.type)) types.push(geom.type)
    }
  }
  return { geometryTypes: types, ok }
}

export interface GeoParquetInspectResult {
  meta: GeoParquetMeta
  candidate: LayerCandidate
  columns: string[]
  featureCount: number
  warnings: string[]
}

/** 探测 Parquet/GeoParquet 文件元数据并产出候选图层。 / Inspect a Parquet/GeoParquet file into a layer candidate. */
export async function inspectGeoParquet(engine: DuckDbEngine, filePath: string, fileName: string): Promise<GeoParquetInspectResult> {
  await checkParquetMagic(filePath)
  const warnings: string[] = []
  let meta = await readGeoParquetMeta(engine, filePath)
  const columns = await describeParquet(engine, filePath)
  const fileStem = fileName.replace(/\.(geo)?parquet$/i, '') || 'layer0'
  if (!meta) {
    // 普通 parquet：寻找可解 WKB 的二进制几何列 / plain parquet: sniff a WKB-decodable binary geometry column
    const preferred = ['geometry', 'geom', 'wkb_geometry', 'wkb', 'geom_wkb']
    const binCols = columns.filter((c) => isBinaryType(c.type))
    const ordered = [
      ...binCols.filter((c) => preferred.includes(c.name.toLowerCase())),
      ...binCols.filter((c) => !preferred.includes(c.name.toLowerCase())),
    ]
    let found: { column: string; geometryTypes: string[]; fieldCount: number } | null = null
    for (const col of ordered) {
      try {
        const samples = await engine.run(`SELECT ${quoteIdent(col.name)} AS g FROM read_parquet(${sqlQuote(filePath)}) WHERE ${quoteIdent(col.name)} IS NOT NULL LIMIT 5`)
        const inferred = inferGeoTypeFromWkbSamples(samples.map((r) => r.g))
        if (inferred.ok) {
          found = { column: col.name, geometryTypes: inferred.geometryTypes, fieldCount: columns.length - 1 }
          break
        }
      } catch { /* try next column */ }
    }
    if (!found) {
      throw new TileArchiveError('UNSUPPORTED_FORMAT', '不是 GeoParquet（缺少 geo 元数据与几何列）')
    }
    warnings.push(`缺少 GeoParquet geo 元数据，已按 WKB 几何列「${found.column}」加载（CRS 按 WGS84 处理）`)
    const featureCount = await parquetRowCount(engine, filePath)
    const fields = columns.filter((c) => c.name !== found!.column).map((c) => c.name)
    meta = {
      primaryColumn: found.column,
      encoding: 'WKB',
      geometryTypes: found.geometryTypes,
      crs: 'EPSG:4326',
      crsKind: 'default',
      missingGeoMetadata: true,
      columnsMeta: {},
    }
    return {
      meta,
      columns: columns.map((c) => c.name),
      featureCount,
      warnings,
      candidate: {
        name: fileStem,
        geometryType: summarizeGeometryTypes(found.geometryTypes),
        featureCount,
        fieldCount: fields.length,
        fields: fields.slice(0, 40),
        crs: 'EPSG:4326',
        spatial: true,
        subKind: 'vector',
        note: '缺少 GeoParquet geo 元数据，按 WKB 几何列加载',
      },
    }
  }
  // GeoParquet：校验几何列存在于 parquet 中 / validate primary column exists
  const colInfo = columns.find((c) => c.name === meta!.primaryColumn)
  if (!colInfo) {
    throw new TileArchiveError('CORRUPT_FILE', `GeoParquet 声明的几何列「${meta.primaryColumn}」在文件中不存在`)
  }
  if (!isBinaryType(colInfo.type)) {
    throw new TileArchiveError('UNSUPPORTED_FORMAT', `GeoParquet 几何列「${meta.primaryColumn}」不是 WKB 二进制类型（实际类型：${colInfo.type}）`)
  }
  const fields = columns.filter((c) => c.name !== meta!.primaryColumn).map((c) => c.name)
  const featureCount = await parquetRowCount(engine, filePath)
  let geometryTypes = meta.geometryTypes
  if (geometryTypes.length === 0) {
    try {
      const samples = await engine.run(`SELECT ${quoteIdent(meta.primaryColumn)} AS g FROM read_parquet(${sqlQuote(filePath)}) WHERE ${quoteIdent(meta.primaryColumn)} IS NOT NULL LIMIT 5`)
      geometryTypes = inferGeoTypeFromWkbSamples(samples.map((r) => r.g)).geometryTypes
    } catch { /* ignore */ }
  }
  if (meta.crsWarning) warnings.push(meta.crsWarning)
  return {
    meta,
    columns: columns.map((c) => c.name),
    featureCount,
    warnings,
    candidate: {
      name: fileStem,
      geometryType: summarizeGeometryTypes(geometryTypes),
      featureCount,
      fieldCount: fields.length,
      fields: fields.slice(0, 40),
      crs: meta.crs,
      spatial: true,
      subKind: 'vector',
      ...(meta.crsKind === 'none' ? { note: 'CRS 未声明（null），按 WGS84 处理' } : {}),
    },
  }
}

export interface GeoParquetLoadResult {
  totalCount: number
  geojson: FeatureCollection
  duckTable?: string
  duckGeom?: { column: string; format: 'wkb'; sourceCrs: string | null }
  fullBbox?: BBox | null
  families?: GeomFamily[]
  small: boolean
  materialized: boolean
  note: string
  warnings: string[]
  crsInfo: SourceCrsInfo
}

export interface GeoParquetLoadOptions {
  sourceCrs?: string | null
}

function featureOfRow(row: Record<string, unknown>, primaryColumn: string, attrs: string[], transform: ((g: Geometry) => Geometry) | null): Feature | null {
  const rawWkb = row[primaryColumn]
  if (!(rawWkb instanceof Uint8Array)) return null
  let geom = decodeWkb(rawWkb)
  if (!geom) return null
  geom = normalizeGeometry(geom)
  if (!geom) return null
  if (transform) {
    try { geom = transform(geom) } catch { return null }
  }
  const props: Record<string, string | number | boolean | null> = {}
  for (const a of attrs) {
    const v = row[a]
    if (typeof v === 'object' && v !== null && !(v instanceof Date)) {
      try { props[a] = JSON.stringify(v) } catch { props[a] = String(v) }
    } else if (v instanceof Date) {
      props[a] = v.toISOString()
    } else {
      props[a] = normalizePropValue(v as unknown)
    }
  }
  return { type: 'Feature', properties: props, geometry: geom }
}

function familyOfGeometry(geom: Geometry): GeomFamily | null {
  const t = geom.type
  if (t === 'Point' || t === 'MultiPoint') return 'point'
  if (t === 'LineString' || t === 'MultiLineString') return 'line'
  if (t === 'Polygon' || t === 'MultiPolygon') return 'polygon'
  return null
}

/** 加载 GeoParquet（或 WKB 普通 Parquet）图层数据：≤阈值全量物化，大文件留表 + 抽样（全程不依赖 spatial）。 */
export async function loadGeoParquetLayer(
  engine: DuckDbEngine,
  filePath: string,
  inspect: { meta: GeoParquetMeta; candidate: LayerCandidate; columns: string[] },
  opts: GeoParquetLoadOptions = {},
): Promise<GeoParquetLoadResult> {
  const meta = inspect.meta
  const primary = meta.primaryColumn
  const attrs = inspect.columns.filter((c) => c !== primary)
  const warnings: string[] = []
  if (meta.crsWarning) warnings.push(meta.crsWarning)
  if (meta.missingGeoMetadata) warnings.push(`缺少 GeoParquet geo 元数据，按 WKB 几何列「${primary}」加载`)

  // 决定源 CRS 与变换器 / determine source CRS + transformer
  const explicit = typeof opts.sourceCrs === 'string' && opts.sourceCrs.trim() ? opts.sourceCrs.trim() : null
  let sourceCrsNormalized: string | null = null
  let crsInfo: SourceCrsInfo
  let transform: ((g: Geometry) => Geometry) | null = null
  if (explicit) {
    sourceCrsNormalized = normalizeCrsName(explicit)
    transform = makeCrsTransformer(explicit)
    crsInfo = { crs: sourceCrsNormalized ?? explicit, mixed: false, srids: [], status: 'declared' }
  } else if (meta.crsKind === 'declared') {
    sourceCrsNormalized = normalizeCrsName(meta.crs)
    transform = makeCrsTransformer(sourceCrsNormalized)
    crsInfo = { crs: sourceCrsNormalized, mixed: false, srids: [], status: 'declared' }
  } else if (meta.crsKind === 'unknown') {
    crsInfo = { crs: null, mixed: false, srids: [], status: 'assumed-undefined' }
  } else {
    // default (OGC:CRS84) 或 none（null 按 WGS84） / default CRS84 or null treated as WGS84
    crsInfo = { crs: null, mixed: false, srids: [], status: 'declared' }
  }

  const table = engine.nextTableName()
  let count: number
  try {
    const created = await engine.createTableFromParquet(table, filePath)
    count = created.count
  } catch (err) {
    await engine.dropTable(table).catch(() => {})
    throw new TileArchiveError('CORRUPT_FILE', `GeoParquet 建表失败：${errMessage(err)}`)
  }
  const selectSql = [quoteIdent(primary), ...attrs.map(quoteIdent)].join(', ')
  const withinThreshold = count <= engine.threshold
  const cap = engine.threshold
  const features: Feature[] = []
  let badCount = 0
  const fullBboxAcc: { bbox: [number, number, number, number] | null } = { bbox: null }
  const familySet = new Set<GeomFamily>()
  let tableKept = false
  try {
    if (withinThreshold) {
      const rows = await engine.run(`SELECT ${selectSql} FROM ${table} ORDER BY __rid`)
      for (const row of rows) {
        const f = featureOfRow(row, primary, attrs, transform)
        if (!f || !f.geometry) { badCount += 1; continue }
        features.push(f)
        fullBboxAcc.bbox = extendBboxWithGeometry(fullBboxAcc.bbox, f.geometry)
        const fam = familyOfGeometry(f.geometry)
        if (fam) familySet.add(fam)
      }
      await engine.dropTable(table)
    } else {
      tableKept = true
      let rows: Array<Record<string, unknown>>
      try {
        rows = await engine.run(`SELECT ${selectSql} FROM ${table} USING SAMPLE ${Math.max(1, cap)} ROWS`)
      } catch {
        rows = await engine.run(`SELECT ${selectSql} FROM ${table} LIMIT ${Math.max(1, cap)}`)
      }
      for (const row of rows) {
        const f = featureOfRow(row, primary, attrs, transform)
        if (!f || !f.geometry) { badCount += 1; continue }
        features.push(f)
      }
      // 全量 bbox：行数可控时 JS 扫描全部 WKB；否则用 geo.bbox 元数据或样本 bbox / full bbox: scan all WKB when affordable, else use geo.bbox or sample bbox
      if (count <= 200_000) {
        const pageSize = 20000
        for (let offset = 0; offset < count; offset += pageSize) {
          const page = await engine.run(`SELECT ${quoteIdent(primary)} FROM ${table} ORDER BY __rid LIMIT ${pageSize} OFFSET ${offset}`)
          for (const row of page) {
            const raw = row[primary]
            if (!(raw instanceof Uint8Array)) continue
            let geom = decodeWkb(raw)
            if (!geom) continue
            if (transform) {
              try { geom = transform(geom) } catch { continue }
            }
            fullBboxAcc.bbox = extendBboxWithGeometry(fullBboxAcc.bbox, geom)
            const fam = familyOfGeometry(geom)
            if (fam) familySet.add(fam)
          }
        }
      } else if (meta.bbox) {
        fullBboxAcc.bbox = [...meta.bbox] as [number, number, number, number]
      } else {
        for (const f of features) {
          if (f.geometry) fullBboxAcc.bbox = extendBboxWithGeometry(fullBboxAcc.bbox, f.geometry)
        }
      }
    }
  } catch (err) {
    await engine.dropTable(table).catch(() => {})
    throw err instanceof TileArchiveError ? err : new TileArchiveError('CORRUPT_FILE', `GeoParquet 读取失败：${errMessage(err)}`)
  }
  const geojson: FeatureCollection = { type: 'FeatureCollection', features }
  const fullBbox = fullBboxAcc.bbox
  const rangeWarn = crsRangeWarning(fullBbox ?? (features[0]?.geometry ? null : null), crsInfo.status)
  const small = withinThreshold
  const families = [...familySet]
  return {
    totalCount: count,
    geojson,
    ...(tableKept ? { duckTable: table, duckGeom: { column: primary, format: 'wkb' as const, sourceCrs: sourceCrsNormalized } } : {}),
    ...(fullBbox ? { fullBbox } : {}),
    ...(families.length > 1 ? { families } : {}),
    small,
    materialized: small,
    warnings,
    crsInfo,
    note: `源文件 ${count} 行，图层 ${count} 行，显示 ${features.length} 行${small ? '（全量）' : '（抽样）'}`
      + (badCount > 0 ? `；⚠ ${badCount} 行 WKB 无法解析已跳过` : '')
      + `；坐标系：${crsReport(crsInfo)}`
      + (rangeWarn ? `\n${rangeWarn}` : '')
      + (tableKept && !engine.hasSpatial ? '\n⚠ 当前无 DuckDB spatial 扩展：大图层仅抽样展示，空间 SQL/视口裁剪不可用' : ''),
  }
}

/** 把 GeoParquet 元数据转成可下发/可持久化的摘要（保留 bbox/covering）。 / Convert metadata into the summary preserved in inspect results/plans. */
export function toGeoParquetSummary(meta: GeoParquetMeta): GeoParquetInfoSummary {
  return {
    ...(meta.version ? { version: meta.version } : {}),
    primaryColumn: meta.primaryColumn,
    encoding: meta.encoding,
    geometryTypes: meta.geometryTypes,
    crs: meta.crs,
    crsKind: meta.crsKind,
    ...(meta.crsRaw !== undefined ? { crsRaw: meta.crsRaw } : {}),
    ...(meta.crsWarning ? { crsWarning: meta.crsWarning } : {}),
    ...(meta.bbox ? { bbox: meta.bbox } : {}),
    ...(meta.covering ? { covering: meta.covering } : {}),
    ...(meta.missingGeoMetadata ? { missingGeoMetadata: true } : {}),
  }
}

/** 解码一行 WKB（供测试/工具）。 / Decode one WKB row (helper). */
export function decodeGeoParquetWkb(wkb: Uint8Array): Geometry | null {
  return decodeWkb(wkb)
}

export type { JsVectorRow }
