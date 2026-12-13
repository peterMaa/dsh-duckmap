/**
 * host 侧数据集加载：Excel(.xlsx) / shapefile(zip/.shp) / CSV / GeoJSON 文本 → GeoJSON FeatureCollection。
 * 拆分自 src/index.ts：纯模块级 helper，供 apply()（默认数据集/load_dataset 工具）、/webgis/import、/webgis/load-local 与单测复用。
 */
import { readFile } from 'node:fs/promises'
import { stripBom } from './text-utils.js'
import { fileURLToPath } from 'node:url'
import type { DatasetInfo, GeoJson } from './session-state.js'
import { getShapefile } from 'shpjs'
import Papa from 'papaparse'
import wkx from 'wkx'
import { fetchData } from './http-fetch.js'
import { coordPairCrsKind, detectCoordColumns } from './duckdb.js'
import { bd09ToWgs84, gcj02ToWgs84 } from './crs-gcj02.js'
import { parseXlsxBuffer } from './xlsx-parse.js'
import { resolveRowsToGeoFeatures, type AutoGeometryMode } from './amap-geocode.js'

/** CSV/Excel 转出的点要素结构。 / Point feature shape produced by the CSV/Excel conversion. */
interface CsvPointFeature {
  type: 'Feature'
  geometry: { type: 'Point'; coordinates: number[] }
  properties: Record<string, unknown>
}

export interface LoadDatasetOptions {
  amapKey?: string
  sheet?: string | number
  lonField?: string
  latField?: string
  geometryColumn?: string
  geometryMode?: AutoGeometryMode
  addressField?: string
  regionField?: string
}

export interface ExtendedDatasetInfo extends DatasetInfo {
  note?: string
  sheetName?: string
  sheets?: string[]
  /** 数据形态建议展示方式（如原生 Deck.gl Trips JSON 自动启用 'trips' 模式）。 / Suggested display mode for the data shape (e.g. native Deck.gl Trips JSON switches to 'trips' mode automatically). */
  suggestedMode?: 'trips'
}

/**
 * 识别并转换 Deck.gl 原生 Trips JSON 数组：
 * `[{ path: [[lng, lat, z?], ...], timestamps: [t0, t1, ...], vendor?: 0|1, ... }]`
 * 若匹配则返回标准 GeoJSON FeatureCollection（LineString + properties.timestamps），否则返回 null。
 */
export function tryParseDeckTripsJson(parsed: unknown): GeoJson | null {
  if (!Array.isArray(parsed) || parsed.length === 0) return null
  const first = parsed[0]
  if (!first || typeof first !== 'object') return null
  const rec = first as Record<string, unknown>
  if (!Array.isArray(rec.path) || rec.path.length < 2) return null
  const firstCoord = rec.path[0]
  if (!Array.isArray(firstCoord) || firstCoord.length < 2 || !Number.isFinite(Number(firstCoord[0])) || !Number.isFinite(Number(firstCoord[1]))) {
    return null
  }
  const features: Array<{ type: 'Feature'; geometry: { type: 'LineString'; coordinates: number[][] }; properties: Record<string, unknown> }> = []
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    if (!Array.isArray(obj.path) || obj.path.length < 2) continue
    const coords: number[][] = []
    let valid = true
    for (const pt of obj.path) {
      if (!Array.isArray(pt) || pt.length < 2) { valid = false; break }
      const lng = Number(pt[0])
      const lat = Number(pt[1])
      if (!Number.isFinite(lng) || !Number.isFinite(lat)) { valid = false; break }
      if (pt.length >= 3 && Number.isFinite(Number(pt[2]))) {
        coords.push([lng, lat, Number(pt[2])])
      } else {
        coords.push([lng, lat])
      }
    }
    if (!valid || coords.length < 2) continue
    const props: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'path') continue
      props[k] = v
    }
    features.push({
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: coords },
      properties: props,
    })
  }
  if (features.length === 0) return null
  return { type: 'FeatureCollection', features }
}

function countFeatures(geojson: GeoJson): number {
  if (geojson.type === 'FeatureCollection') {
    const features = geojson.features as unknown
    return Array.isArray(features) ? features.length : 0
  }
  return geojson.type === 'Feature' || typeof geojson.type === 'string' && geojson.type !== 'GeometryCollection' ? 1 : 0
}

/** shapefile 与 Excel 二进制读取上限。 / Read limit for shapefile and Excel binaries. */
const MAX_BINARY_BYTES = 32 * 1024 * 1024

/** 把 shpjs 结果归一化为单个 FeatureCollection（zip 内多图层时取第一个）。 / Normalize the shpjs result into a single FeatureCollection (takes the first when the zip holds multiple layers). */
function normalizeShpResult(result: unknown): GeoJson {
  const list = Array.isArray(result) ? result : [result]
  const first = list.find((x) => x && typeof x === 'object' && (x as { type?: unknown }).type === 'FeatureCollection')
  if (!first) throw new Error('shapefile 没有可解析的 FeatureCollection 图层')
  return first as GeoJson
}

/** 从内存字节解析 shapefile（zip 包或单 .shp）。导出供单测/import 路由复用。 / Parse a shapefile from in-memory bytes (zip package or a single .shp). Exported for unit tests and the import route. */
export async function parseShapefileBuffer(buf: Buffer, ext: 'zip' | 'shp'): Promise<GeoJson> {
  if (ext === 'zip') return normalizeShpResult(await getShapefile(buf))
  return normalizeShpResult(await getShapefile({ shp: buf }))
}

/**
 * 读取 shapefile（.shp 单文件或含 shapefile 的 .zip）并转换为 GeoJSON FeatureCollection。
 * 支持 http(s) URL 与本地路径（绝对路径 / 相对插件包根）。
 *
 * Read a shapefile (a single .shp or a .zip containing one) and convert it into a GeoJSON FeatureCollection.
 * Supports http(s) URLs and local paths (absolute, or relative to the plugin package root).
 */
export async function loadShapefile(source: string): Promise<GeoJson> {
  const isUrl = /^https?:\/\//i.test(source)
  const isZip = source.toLowerCase().endsWith('.zip')
  const base = source.slice(0, -4)
  const resolveLocal = (p: string): string =>
    source.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(source)
      ? p
      : fileURLToPath(new URL(`../${p}`, import.meta.url))

  const readBytes = async (path: string, allowMissing: boolean): Promise<Buffer | null> => {
    try {
      if (isUrl) {
        const { buffer } = await fetchData(path, { maxBytes: MAX_BINARY_BYTES })
        return buffer
      }
      return await readFile(resolveLocal(path))
    } catch (err) {
      if (allowMissing) return null
      throw err
    }
  }

  if (isZip) {
    const zipBuf = (await readBytes(source, false))!
    return parseShapefileBuffer(zipBuf, 'zip')
  }
  const shpBuf = (await readBytes(source, false))!
  const [dbfBuf, prjBuf] = await Promise.all([
    readBytes(`${base}.dbf`, true),
    readBytes(`${base}.prj`, true),
  ])
  return normalizeShpResult(await getShapefile({
    shp: shpBuf,
    ...(dbfBuf ? { dbf: dbfBuf } : {}),
    ...(prjBuf ? { prj: prjBuf } : {}),
  }))
}

/** 读取二进制文件（http(s) URL 或本地路径，32MB 上限）。 / Read a binary file (http(s) URL or local path, 32 MB cap). */
async function readDatasetBytes(source: string): Promise<Buffer> {
  if (/^https?:\/\//i.test(source)) {
    const { buffer } = await fetchData(source, { maxBytes: MAX_BINARY_BYTES })
    return buffer
  }
  return readFile(resolveSourceLocal(source))
}

/**
 * 解析数据集来源并按格式分发：`.zip`/`.shp` → loadShapefile；`.xlsx`/`.xls` → loadXlsxBuffer；
 * `.csv` → loadCsv；其余按 GeoJSON 文本解析。支持 http(s) URL 或本地路径。
 *
 * Resolve a dataset source and dispatch by format: `.zip`/`.shp` -> loadShapefile; `.xlsx`/`.xls` -> loadXlsxBuffer;
 * `.csv` -> loadCsv; everything else is parsed as GeoJSON text. Supports http(s) URLs or local paths.
 */
export async function loadDataset(source: string, opts: LoadDatasetOptions = {}): Promise<ExtendedDatasetInfo> {
  const cleanSource = source.split(/[?#]/)[0] ?? source
  const ext = cleanSource.toLowerCase().match(/\.(zip|shp|csv|xlsx|xls)$/)?.[1] ?? null
  const displayName = source.split(/[\\/]/).pop() ?? source
  if (ext === 'zip' || ext === 'shp') {
    const geojson = await loadShapefile(source)
    const count = countFeatures(geojson)
    return { name: displayName, geojson, featureCount: count }
  }
  if (ext === 'xlsx' || ext === 'xls') {
    const buf = await readDatasetBytes(source)
    const res = await loadXlsxBuffer(buf, opts)
    const count = countFeatures(res.geojson)
    return {
      name: res.sheets.length > 1 ? `${displayName.replace(/\.(xlsx|xls)$/i, '')}-${res.sheetName}` : displayName,
      geojson: res.geojson,
      featureCount: count,
      note: res.note,
      sheetName: res.sheetName,
      sheets: res.sheets,
    }
  }
  if (ext === 'csv') {
    const raw = await readDatasetText(source)
    const res = await loadCsvTextAsync(raw, opts)
    const count = countFeatures(res.geojson)
    return { name: displayName, geojson: res.geojson, featureCount: count, note: res.note }
  }
  // 默认按 GeoJSON / Deck.gl Trips JSON 文本解析 / Otherwise parse as GeoJSON / Deck.gl Trips JSON text
  const raw = await readDatasetText(source)
  const parsed = JSON.parse(raw) as unknown
  const tripsFc = tryParseDeckTripsJson(parsed)
  if (tripsFc) {
    const count = countFeatures(tripsFc)
    return { name: displayName, geojson: tripsFc, featureCount: count, suggestedMode: 'trips', note: 'Deck.gl Trips 轨迹数据' }
  }
  const geojson = parsed as GeoJson
  const count = countFeatures(geojson)
  return { name: displayName, geojson, featureCount: count }
}

/** 本地路径解析：绝对路径（含盘符/UNC）直用，否则相对插件包根（load_shapefile / CSV / Excel 共用）。 / Resolve a local path: absolute paths (drive letters/UNC included) are used as-is, otherwise relative to the plugin package root (shared by load_shapefile / CSV / Excel). */
export function resolveSourceLocal(source: string): string {
  return source.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(source)
    ? source
    : fileURLToPath(new URL(`../${source}`, import.meta.url))
}

/** 读取数据集文本（http(s) URL 或本地路径，32MB 上限；http 走 SSRF 防护抓取）。读入即去 BOM。 / Read dataset text (http(s) URL or local path, 32 MB cap; http fetches go through SSRF guards). The BOM is stripped on read. */
async function readDatasetText(source: string): Promise<string> {
  if (/^https?:\/\//i.test(source)) {
    const { buffer } = await fetchData(source, { maxBytes: MAX_BINARY_BYTES })
    return stripBom(buffer.toString('utf8'))
  }
  return stripBom(await readFile(resolveSourceLocal(source), 'utf8'))
}

/**
 * 读取 CSV 来源（http(s) URL 或本地路径）并解析为要素（支持无经纬度时走省市区/高德地理编码）。
 *
 * Read a CSV source (http(s) URL or local path) and parse it into features (falls back to province/city/district matching or Amap geocoding when there are no coordinates).
 */
export async function loadCsv(source: string, opts: LoadDatasetOptions = {}): Promise<GeoJson> {
  const res = await loadCsvTextAsync(await readDatasetText(source), opts)
  return res.geojson
}

/** 解析度分秒（如 `106°16'24"E`）或常规浮点数字串。 / Parse degrees-minutes-seconds coordinates (e.g. `106°16'24"E`) or a plain decimal number string. */
function parseCoordNumber(val: unknown): number {
  if (typeof val === 'number') return val
  if (typeof val !== 'string') return Number.NaN
  const s = val.trim()
  if (!s) return Number.NaN
  const direct = Number(s)
  if (Number.isFinite(direct)) return direct
  const dms = /^([+-]?\d+(?:\.\d+)?)[°度]\s*(\d+(?:\.\d+)?)?[′'分]?\s*(\d+(?:\.\d+)?)?[″"秒]?\s*([NSEWnsew东西南北])?$/.exec(s)
  if (!dms) return Number.NaN
  const deg = Math.abs(Number(dms[1]))
  const min = dms[2] ? Number(dms[2]) : 0
  const sec = dms[3] ? Number(dms[3]) : 0
  let out = deg + min / 60 + sec / 3600
  if (s.startsWith('-') || /[SWsw西南]/.test(dms[4] ?? '')) out = -out
  return out
}

/** 同步将含 WKT 列或经纬度列的表格行转换为 GeoJSON（识别 GCJ-02/BD-09 列自动转回 WGS-84）。无法直接解析坐标时返回 null。 / Synchronously convert table rows with a WKT or lon/lat column into GeoJSON (GCJ-02/BD-09 columns are converted back to WGS-84). Returns null when coordinates cannot be parsed directly. */
function tryRowsToDirectGeoJson(
  rows: Array<Record<string, unknown>>,
  headers: string[],
  opts: LoadDatasetOptions = {},
): { geojson: GeoJson; note: string } | null {
  const wktCol = opts.geometryColumn && headers.includes(opts.geometryColumn)
    ? opts.geometryColumn
    : detectWktColumn(headers, rows)
  if (wktCol) {
    return { geojson: rowsToWktFeatures(rows, headers, wktCol), note: `按几何列「${wktCol}」解析上图` }
  }
  const coords = detectCoordColumns(headers, opts.lonField, opts.latField)
  const lonCol = coords.lon
  const latCol = coords.lat
  if (!lonCol || !latCol) return null

  const crsKind = coordPairCrsKind(lonCol, latCol)
  const features: CsvPointFeature[] = []
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    let lon = parseCoordNumber(row[lonCol])
    let lat = parseCoordNumber(row[latCol])
    if (!Number.isFinite(lon) || !Number.isFinite(lat)
      || lon < -180 || lon > 180 || lat < -90 || lat > 90
      || (lon === 0 && lat === 0)) continue
    if (crsKind === 'GCJ02') [lon, lat] = gcj02ToWgs84(lon, lat)
    else if (crsKind === 'BD09') [lon, lat] = bd09ToWgs84(lon, lat)
    const properties: Record<string, unknown> = {}
    for (const h of headers) {
      if (h === lonCol || h === latCol) continue
      properties[h] = row[h] ?? null
    }
    features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [lon, lat] },
      properties,
    })
  }
  if (features.length === 0) throw new Error('没有有效的经纬度数据行')
  const crsNote = crsKind !== 'WGS84' ? `（源列为 ${crsKind}，已自动纠偏至 WGS-84）` : ''
  return {
    geojson: { type: 'FeatureCollection', features } as GeoJson,
    note: `按经纬度列「${lonCol}/${latCol}」上图${crsNote}`,
  }
}

/**
 * 同步解析 CSV 文本为要素（保持与既有单测签名一致：WKT 列优先，其次中英文经纬度列）。
 *
 * Synchronously parse CSV text into features (signature kept stable for existing unit tests: WKT column first, then Chinese/English lon/lat columns).
 */
export function loadCsvText(csvText: string): GeoJson {
  const csv = csvText.replace(/^\uFEFF/, '')
  const parsed = Papa.parse<Record<string, unknown>>(csv, { header: true, skipEmptyLines: true })
  const rows = parsed.data
  if (rows.length === 0) throw new Error('CSV 没有数据行')
  const headers = parsed.meta.fields ?? Object.keys(rows[0] ?? {})
  const direct = tryRowsToDirectGeoJson(rows, headers)
  if (direct) return direct.geojson
  throw new Error(
    `CSV 未找到经纬度列或 WKT 几何列（支持 经度/纬度、lon/lat、longitude/latitude、lng/lat 等列名，`
    + `或任意列值为 WKT 如 POINT(...)/POLYGON(...)），当前列：${headers.join(', ')}`,
  )
}

/**
 * 异步解析 CSV 文本：优先走 WKT / 中英文经纬度列；若无坐标列则自动走「中国省市区县离线匹配 + 高德地理编码」转点/转面！
 *
 * Parse CSV text asynchronously: WKT / Chinese-or-English lon/lat columns first; with no coordinate column it falls back to offline China province/city/district matching plus Amap geocoding to build points/polygons.
 */
export async function loadCsvTextAsync(
  csvText: string,
  opts: LoadDatasetOptions = {},
): Promise<{ geojson: GeoJson; note: string }> {
  const csv = csvText.replace(/^\uFEFF/, '')
  const parsed = Papa.parse<Record<string, unknown>>(csv, { header: true, skipEmptyLines: true, dynamicTyping: true })
  const rows = parsed.data
  if (rows.length === 0) throw new Error('CSV 没有数据行')
  const headers = parsed.meta.fields ?? Object.keys(rows[0] ?? {})
  if (!opts.addressField && !opts.regionField && (!opts.geometryMode || opts.geometryMode === 'auto')) {
    const direct = tryRowsToDirectGeoJson(rows, headers, opts)
    if (direct) return direct
  }
  const geocoded = await resolveRowsToGeoFeatures(rows, headers, {
    amapKey: opts.amapKey,
    geometryMode: opts.geometryMode,
    addressField: opts.addressField,
    regionField: opts.regionField,
  })
  return { geojson: geocoded.geojson as unknown as GeoJson, note: geocoded.note }
}

/**
 * 解析 `.xlsx` 二进制工作簿为 GeoJSON：自动选最佳 Sheet（或按 opts.sheet 指定），
 * 有经纬度/WKT 列直接转要素，无坐标列自动走省市区县离线匹配 + 高德地理编码转点/转面。
 *
 * Parse an `.xlsx` binary workbook into GeoJSON: pick the best sheet automatically (or use opts.sheet),
 * convert lon/lat or WKT columns straight to features, and fall back to offline province/city/district matching plus Amap geocoding when there is no coordinate column.
 */
export async function loadXlsxBuffer(
  buf: Buffer,
  opts: LoadDatasetOptions = {},
): Promise<{ geojson: GeoJson; note: string; sheetName: string; sheets: string[] }> {
  const wb = parseXlsxBuffer(buf, { sheet: opts.sheet })
  const { selected, sheets } = wb
  const sheetHint = sheets.length > 1 ? `（工作表「${selected.name}」，共 ${sheets.length} 个工作表）` : ''

  if (!opts.addressField && !opts.regionField && (!opts.geometryMode || opts.geometryMode === 'auto')) {
    const direct = tryRowsToDirectGeoJson(selected.rows, selected.headers, opts)
    if (direct) {
      return {
        geojson: direct.geojson,
        note: `${direct.note}${sheetHint}`,
        sheetName: selected.name,
        sheets: sheets.map((s) => s.name),
      }
    }
  }

  const geocoded = await resolveRowsToGeoFeatures(selected.rows, selected.headers, {
    amapKey: opts.amapKey,
    geometryMode: opts.geometryMode,
    addressField: opts.addressField,
    regionField: opts.regionField,
  })
  return {
    geojson: geocoded.geojson as unknown as GeoJson,
    note: `${geocoded.note}${sheetHint}`,
    sheetName: selected.name,
    sheets: sheets.map((s) => s.name),
  }
}

/** WKT 类型 token 前缀（含可选 SRID=4326; 前缀）。 / WKT type token prefix (with an optional `SRID=4326;` prefix). */
const WKT_PREFIX = /^(SRID=\d+;)?\s*(POINT|LINESTRING|POLYGON|MULTIPOINT|MULTILINESTRING|MULTIPOLYGON|GEOMETRYCOLLECTION)\b/i

/** 探测表格里是否有 WKT 几何列（每列前 50 个非空值，任一匹配即命中）。 / Detect a WKT geometry column in the table (checks the first 50 non-empty values of each column; any match counts). */
function detectWktColumn(headers: string[], rows: Array<Record<string, unknown>>): string | null {
  for (const h of headers) {
    let checked = 0
    for (const row of rows) {
      if (!row) continue
      const v = row[h]
      if (typeof v !== 'string' || v.trim() === '') continue
      if (WKT_PREFIX.test(v.trim())) return h
      checked += 1
      if (checked >= 50) break
    }
  }
  return null
}

/** 逐行解析 WKT 列 → 要素（失败行跳过；全失败抛错）。 / Parse the WKT column row by row into features (rows that fail are skipped; throws when all fail). */
function rowsToWktFeatures(rows: Array<Record<string, unknown>>, headers: string[], wktCol: string): GeoJson {
  const features: Array<{ type: 'Feature'; geometry: unknown; properties: Record<string, unknown> }> = []
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const raw = row[wktCol]
    if (typeof raw !== 'string' || raw.trim() === '') continue
    const wkt = raw.trim().replace(/^SRID=\d+;/i, '')
    let geometry: unknown
    try {
      geometry = wkx.Geometry.parse(wkt).toGeoJSON()
    } catch {
      continue
    }
    const properties: Record<string, unknown> = {}
    for (const h of headers) {
      if (h === wktCol) continue
      properties[h] = row[h] ?? null
    }
    features.push({ type: 'Feature', geometry, properties })
  }
  if (features.length === 0) throw new Error('WKT 列无法解析出有效几何')
  return { type: 'FeatureCollection', features } as GeoJson
}
