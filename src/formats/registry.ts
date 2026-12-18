/**
 * 统一格式注册表与执行入口：
 * - inspectSource：扩展名 + magic 嗅探 → 格式专属轻量探测 → LayerCandidate 列表 → 阈值判定 → plan-store 计划；
 * - loadSelectedLayers：选层校验 → 逐层加载（ST_Read 主路径 / 纯 JS 回退 / GeoParquet / 瓦片令牌）→ 独立 try/catch；
 * - 支持：MBTiles、PMTiles、GPKG、GeoParquet(.parquet)、FGB、KML、KMZ、GPX、TopoJSON、GeoJSONL/NDJSON、TAB、MIF、GDB 目录。
 */
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, extname, join, resolve } from 'node:path'
import type { BBox } from 'geojson'
import type { DuckDbEngine } from '../duckdb/engine.js'
import { errMessage, TileArchiveError } from '../tiles/errors.js'
import { openMbtiles, type MbtilesHandle } from '../tiles/mbtiles.js'
import { openPmtiles, type PmTilesHandle } from '../tiles/pmtiles.js'
import { mvtGeometryKindToGeoJsonType } from './parsers/shared.js'
import {
  registerTileArchive,
  releaseTileToken,
  vectorSublayersFromMetadata,
} from '../tiles/archive-manager.js'
import type { TileLayerSpec, TileMetadata, VectorTileSublayer } from '../tiles/types.js'
import { extractKmlFromKmz } from './parsers/kmz.js'
import { countKmlPlacemarksFile, parseKmlText } from './parsers/kml.js'
import { parseGpxFile, scanGpxFile, type GpxLayerName } from './parsers/gpx.js'
import { inspectTopology, loadTopologyObject, readTopologyFile } from './parsers/topojson.js'
import { inspectGeoParquet, loadGeoParquetLayer, toGeoParquetSummary } from './parsers/geoparquet.js'
import { iterateFgbRows, readFgbHeader } from './parsers/fgb.js'
import { streamGeoJsonLines, scanGeoJsonLines } from './parsers/geojsonl.js'
import {
  getGpkgSrsDefinition, inspectGpkgSqlite, iterateGpkgLayer,
} from './parsers/gpkg-sqlite.js'
import {
  DEFAULT_MULTI_LAYER_THRESHOLD,
  loadJsVectorLayer,
  loadStReadVectorLayer,
  resolveLayerSelection,
  type LoadedVectorData,
} from './load-vector.js'
import {
  allocateRunId, createPlan, isPathInside, sessionKeyOf, type PlanRecord,
} from './plan-store.js'
import {
  ALL_GIS_EXTS, extOf, formatFromExt, looksLikeGdbDir, sniffFile, type SniffResult,
} from './sniff.js'
import type {
  FormatId,
  GeoParquetInfoSummary,
  InspectHttpResult,
  LayerCandidate,
  SourceKind,
} from './types.js'
import { MAX_LOCAL_TEXT_BYTES } from '../upload-limits.js'
import { decodeWkb } from './parsers/shared.js'

export const REGISTRY_FORMATS: ReadonlySet<FormatId> = new Set<FormatId>([
  'mbtiles', 'pmtiles', 'gpkg', 'geoparquet', 'fgb', 'kml', 'kmz', 'gpx',
  'topojson', 'geojsonl', 'tab', 'mif', 'gdb',
])

export function isRegistryFormat(format: string | null | undefined): boolean {
  return !!format && REGISTRY_FORMATS.has(format as FormatId)
}

/** 该扩展名是否属于 formats 管道负责的新格式（用于路由在 sniff 失败时仍走新管道报明确错误）。 / Whether the extension belongs to the new formats pipeline. */
export function isRegistryExt(ext: string): boolean {
  const f = formatFromExt(ext)
  return !!f && REGISTRY_FORMATS.has(f)
}

export interface InspectSourceOptions {
  threshold?: number
  workspaceOnly?: boolean
  workspaceRoot?: string | null
  sessionKey?: string
  persistPlan?: boolean
  runId?: string
  tempDir?: string
  sourceKind?: 'local' | 'upload'
  displayPath?: string
  fileName?: string
  sizeBytes?: number
}

export interface InspectSourceResult {
  inspect: InspectHttpResult
  plan: PlanRecord | null
  sniff: SniffResult
}

function clampThreshold(v: number | undefined): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return DEFAULT_MULTI_LAYER_THRESHOLD
  return Math.max(1, Math.min(100, Math.round(v)))
}

export function fileStemOf(fileName: string): string {
  const base = basename(fileName || 'layer')
  const idx = base.lastIndexOf('.')
  const stem = idx > 0 ? base.slice(0, idx) : base
  return stem || 'layer'
}

function dedupeStrings(list: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const s of list) {
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  return out
}

/** 归一化 GDAL ST_Read_Meta 几何类型字符串。 / Normalize GDAL ST_Read_Meta geometry type strings. */
export function normalizeGdalGeometryType(raw: string | undefined | null): string | undefined {
  if (typeof raw !== 'string') return undefined
  const s = raw.trim()
  if (!s) return undefined
  if (/unknown|any/i.test(s)) return 'Mixed'
  let compact = s.replace(/\s+/g, '')
  compact = compact.replace(/^(3D|2\.5D)/i, '')
  compact = compact.replace(/(ZM|Z|M)$/i, '')
  const map: Record<string, string> = {
    point: 'Point', multipoint: 'MultiPoint',
    linestring: 'LineString', multilinestring: 'MultiLineString',
    polygon: 'Polygon', multipolygon: 'MultiPolygon',
    geometrycollection: 'GeometryCollection',
    circularstring: 'LineString', compoundcurve: 'LineString', curve: 'LineString', multicurve: 'LineString',
    curvepolygon: 'Polygon', surface: 'Polygon', multisurface: 'Polygon', polyhedralsurface: 'Polygon',
    triangle: 'Polygon', tin: 'Polygon',
  }
  const hit = map[compact.toLowerCase()]
  if (hit) return hit
  if (/line/i.test(compact)) return 'LineString'
  if (/polygon/i.test(compact)) return 'Polygon'
  if (/point/i.test(compact)) return 'Point'
  return 'Mixed'
}

async function safeRealpath(p: string): Promise<string> {
  try { return await realpath(p) } catch { return resolve(p) }
}

/** 校验 sidecar / .gdb 目录（workspaceOnly 时兄弟文件与目录内文件 realpath 必须位于工作区内）。 / Validate sidecars / .gdb dir (workspaceOnly: all realpaths inside workspace). */
export async function validateFormatCompanions(
  format: FormatId,
  realPath: string,
  opts: { workspaceOnly?: boolean; workspaceRoot?: string | null } = {},
): Promise<void> {
  if (format === 'tab' || format === 'mif') {
    const ext = extname(realPath)
    const base = ext ? realPath.slice(0, -ext.length) : realPath
    const required = format === 'tab' ? ['.dat', '.id', '.map'] : ['.mid']
    for (const suffix of required) {
      const sibling = base + suffix
      let st: Awaited<ReturnType<typeof stat>>
      try {
        st = await stat(sibling)
      } catch {
        throw new TileArchiveError(
          'CORRUPT_FILE',
          `${basename(realPath)} 缺少必需的兄弟文件 ${basename(sibling)}（${format === 'tab' ? 'MapInfo TAB 需要同名 .dat/.id/.map' : 'MapInfo MIF 需要同名 .mid'}，请放在同一目录）`,
        )
      }
      if (!st.isFile()) {
        throw new TileArchiveError('CORRUPT_FILE', `兄弟文件 ${basename(sibling)} 不是普通文件`)
      }
      if (opts.workspaceOnly && opts.workspaceRoot) {
        const rootReal = await safeRealpath(opts.workspaceRoot)
        const sibReal = await safeRealpath(sibling)
        if (!isPathInside(rootReal, sibReal)) {
          throw new TileArchiveError('PATH_OUTSIDE_WORKSPACE', `兄弟文件 ${basename(sibling)} 的真实路径超出工作区范围，已拒绝加载`)
        }
      }
    }
    return
  }
  if (format === 'gdb') {
    let st: Awaited<ReturnType<typeof stat>>
    try { st = await stat(realPath) } catch (err) { throw new TileArchiveError('FILE_NOT_FOUND', `找不到 GDB 目录：${realPath}（${errMessage(err)}）`) }
    if (!st.isDirectory()) {
      throw new TileArchiveError('CORRUPT_FILE', '.gdb 必须是文件夹（FileGDB 目录），请选择包含 .gdbtable 文件的目录')
    }
    if (!(await looksLikeGdbDir(realPath))) {
      throw new TileArchiveError('CORRUPT_FILE', '不是有效的 FileGDB 目录（缺少 .gdbtable / gdb / timestamps）')
    }
    if (opts.workspaceOnly && opts.workspaceRoot) {
      const rootReal = await safeRealpath(opts.workspaceRoot)
      const dirReal = await safeRealpath(realPath)
      if (!isPathInside(rootReal, dirReal)) {
        throw new TileArchiveError('PATH_OUTSIDE_WORKSPACE', '仅允许加载当前工作区内的文件')
      }
      let seen = 0
      const walk = async (dir: string): Promise<void> => {
        let entries: import('node:fs').Dirent[]
        try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
        for (const e of entries) {
          seen += 1
          if (seen > 20000) return
          const p = join(dir, e.name)
          const r = await safeRealpath(p)
          if (!isPathInside(rootReal, r)) {
            throw new TileArchiveError('PATH_OUTSIDE_WORKSPACE', `FileGDB 目录内文件（${e.name}）的真实路径超出工作区范围，已拒绝加载`)
          }
          if (e.isDirectory() && !e.isSymbolicLink()) await walk(p)
        }
      }
      await walk(dirReal)
    }
  }
}

async function inspectTileArchive(
  provider: 'mbtiles' | 'pmtiles',
  realPath: string,
  fileName: string,
  threshold: number,
): Promise<{ kind: SourceKind; layers: LayerCandidate[]; tile: TileMetadata; warnings: string[] }> {
  let handle: MbtilesHandle | PmTilesHandle | null = null
  try {
    handle = provider === 'mbtiles' ? await openMbtiles(realPath) : await openPmtiles(realPath)
  } catch (err) {
    if (err instanceof TileArchiveError) throw err
    throw new TileArchiveError('TILE_ARCHIVE_INVALID', `打开瓦片归档失败：${errMessage(err)}`)
  }
  try {
    const meta = handle.metadata
    if (meta.tileKind === 'raster') {
      const stem = fileStemOf(fileName)
      const name = meta.name?.trim() || stem
      const layer: LayerCandidate = {
        name,
        ...(meta.name ? { title: meta.name } : {}),
        geometryType: 'Raster',
        crs: 'EPSG:4326',
        spatial: true,
        subKind: 'raster-tile',
      }
      return { kind: 'raster-tiles', layers: [layer], tile: meta, warnings: [] }
    }
    const vls = meta.vector_layers ?? []
    if (vls.length === 0) {
      throw new TileArchiveError('CORRUPT_FILE', '矢量瓦片归档中未发现任何 source-layer（归档可能为空或损坏）')
    }
    const layers: LayerCandidate[] = vls.map((v) => ({
      name: v.id,
      ...(v.title && v.title !== v.id ? { title: v.title } : {}),
      geometryType: mvtGeometryKindToGeoJsonType(v.geometryType),
      ...(v.featureCount !== undefined ? { featureCount: v.featureCount } : {}),
      fieldCount: v.fields?.length ?? 0,
      ...(v.fields && v.fields.length > 0 ? { fields: v.fields.slice(0, 40) } : {}),
      crs: 'EPSG:4326',
      spatial: true,
      subKind: 'vector-tile',
      ...(v.description ? { note: v.description } : {}),
    }))
    // 阈值仅由调用方计算，这里返回所有子层 / caller computes threshold from layers
    void threshold
    return { kind: 'vector-tiles', layers, tile: meta, warnings: [] }
  } finally {
    try { await handle.close() } catch { /* ignore */ }
  }
}

function buildInspect(
  base: {
    format: FormatId
    kind: SourceKind
    fileName: string
    sourcePath: string
    threshold: number
    layers: LayerCandidate[]
    warnings: string[]
    tile?: TileMetadata
    geoParquet?: GeoParquetInfoSummary
  },
): Omit<InspectHttpResult, 'runId'> {
  const effective = base.layers.filter((l) => l.spatial).length
  const exceeds = effective > base.threshold
  const skipped = base.layers.filter((l) => !l.spatial).map((l) => ({ name: l.name, reason: l.note ?? '非空间内容，跳过' }))
  return {
    ok: true,
    status: exceeds ? 'needs_selection' : 'ready',
    format: base.format,
    kind: base.kind,
    fileName: base.fileName,
    sourcePath: base.sourcePath,
    layerCount: base.layers.length,
    effectiveSpatialLayers: effective,
    exceedsThreshold: exceeds,
    threshold: base.threshold,
    layers: base.layers,
    ...(base.tile ? { tile: base.tile } : {}),
    ...(base.geoParquet ? { geoParquet: base.geoParquet } : {}),
    ...(base.warnings.length > 0 ? { warnings: dedupeStrings(base.warnings) } : {}),
    ...(skipped.length > 0 ? { skipped } : {}),
    needsSelection: exceeds,
  }
}

/**
 * 探测本地源文件并生成检查计划（可选写入 plan-store）。
 * Inspect a local source file and build the inspection plan (optionally persisted in plan-store).
 */
export async function inspectSource(
  engine: DuckDbEngine,
  sourcePath: string,
  opts: InspectSourceOptions = {},
): Promise<InspectSourceResult> {
  const abs = resolve(sourcePath)
  let st: Awaited<ReturnType<typeof stat>>
  try {
    st = await stat(abs)
  } catch (err) {
    throw new TileArchiveError('FILE_NOT_FOUND', `文件不存在或无法访问：${abs}（${errMessage(err)}）`)
  }
  let real: string
  try {
    real = await realpath(abs)
  } catch (err) {
    throw new TileArchiveError('FILE_NOT_FOUND', `无法解析文件真实路径：${abs}（${errMessage(err)}）`)
  }
  let workspaceRootReal: string | null = null
  if (opts.workspaceOnly) {
    if (!opts.workspaceRoot) {
      throw new TileArchiveError('PATH_OUTSIDE_WORKSPACE', '仅允许加载当前工作区内的文件')
    }
    workspaceRootReal = await safeRealpath(opts.workspaceRoot)
    if (!isPathInside(workspaceRootReal, real)) {
      throw new TileArchiveError('PATH_OUTSIDE_WORKSPACE', `文件路径超出工作区范围：${abs}`)
    }
  }
  const fileName = opts.fileName ?? basename(abs)
  if (st.isFile() && st.size === 0) {
    throw new TileArchiveError('EMPTY_FILE', `文件为空：${fileName}`)
  }
  const sniff = await sniffFile(real, fileName)
  if (sniff.format === 'unknown' || !isRegistryFormat(sniff.format)) {
    throw new TileArchiveError('UNSUPPORTED_FORMAT', sniff.reason ?? `不支持的文件格式：${fileName}（支持：${ALL_GIS_EXTS.map((e) => '.' + e).join(' ')}）`)
  }
  const format = sniff.format
  const threshold = clampThreshold(opts.threshold)
  let kind: SourceKind = 'vector-layers'
  let layers: LayerCandidate[] = []
  let warnings: string[] = []
  let tile: TileMetadata | undefined
  let geoParquet: GeoParquetInfoSummary | undefined

  switch (format) {
    case 'mbtiles':
    case 'pmtiles': {
      const res = await inspectTileArchive(format, real, fileName, threshold)
      kind = res.kind
      layers = res.layers
      tile = res.tile
      warnings = res.warnings
      break
    }
    case 'gpkg': {
      const res = inspectGpkgSqlite(real)
      warnings = res.warnings
      layers = res.layers.map((l): LayerCandidate => {
        if (l.spatial) {
          return {
            name: l.name,
            ...(l.title && l.title !== l.name ? { title: l.title } : {}),
            geometryType: l.geometryType,
            ...(l.featureCount !== undefined ? { featureCount: l.featureCount } : {}),
            fieldCount: l.fields.length,
            ...(l.fields.length > 0 ? { fields: l.fields.slice(0, 40) } : {}),
            crs: l.crs,
            spatial: true,
            subKind: 'vector',
            ...(l.note ? { note: l.note } : {}),
          }
        }
        return {
          name: l.name,
          ...(l.title && l.title !== l.name ? { title: l.title } : {}),
          geometryType: l.geometryType,
          ...(l.fields.length > 0 ? { fieldCount: l.fields.length } : {}),
          spatial: false,
          subKind: l.dataType === 'tiles' ? 'raster' : 'table',
          note: l.note ?? '非空间内容，跳过',
        }
      })
      if (!layers.some((l) => l.spatial)) {
        throw new TileArchiveError('CORRUPT_FILE', 'GPKG 文件中没有有效的空间要素图层')
      }
      break
    }
    case 'geoparquet': {
      const res = await inspectGeoParquet(engine, real, fileName)
      layers = [res.candidate]
      warnings = res.warnings
      geoParquet = toGeoParquetSummary(res.meta)
      break
    }
    case 'fgb': {
      const header = await readFgbHeader(real)
      warnings = header.warnings
      const stem = fileStemOf(fileName)
      layers = [{
        name: stem,
        ...(header.title && header.title !== stem ? { title: header.title } : {}),
        geometryType: header.geometryType,
        ...(header.featureCount > 0 ? { featureCount: header.featureCount } : {}),
        fieldCount: header.fields.length,
        ...(header.fields.length > 0 ? { fields: header.fields.slice(0, 40) } : {}),
        crs: header.crs ?? 'EPSG:4326',
        spatial: true,
        subKind: 'vector',
      }]
      break
    }
    case 'kml': {
      const count = await countKmlPlacemarksFile(real)
      if (count === 0) throw new TileArchiveError('CORRUPT_FILE', 'KML 中未找到 Placemark 要素')
      const stem = fileStemOf(fileName)
      layers = [{ name: stem, geometryType: 'Mixed', featureCount: count, crs: 'EPSG:4326', spatial: true, subKind: 'vector' }]
      break
    }
    case 'kmz': {
      const buf = await readFile(real)
      const ex = extractKmlFromKmz(buf)
      const kmlText = Buffer.from(ex.kmlBytes.buffer, ex.kmlBytes.byteOffset, ex.kmlBytes.byteLength).toString('utf8')
      warnings = ex.warnings
      const count = (kmlText.match(/<Placemark(?=[\s/>])/g) ?? []).length
      if (count === 0) throw new TileArchiveError('CORRUPT_FILE', `KMZ 中的「${ex.entryName}」未找到 Placemark 要素`)
      const stem = fileStemOf(fileName)
      layers = [{ name: stem, geometryType: 'Mixed', featureCount: count, crs: 'EPSG:4326', spatial: true, subKind: 'vector' }]
      break
    }
    case 'gpx': {
      const scan = await scanGpxFile(real)
      if (scan.waypoints > 0) layers.push({ name: 'waypoints', title: '航点', geometryType: 'Point', featureCount: scan.waypoints, crs: 'EPSG:4326', spatial: true, subKind: 'vector' })
      if (scan.tracks > 0) layers.push({ name: 'tracks', title: '轨迹', geometryType: 'LineString', featureCount: scan.tracks, crs: 'EPSG:4326', spatial: true, subKind: 'vector' })
      if (scan.routes > 0) layers.push({ name: 'routes', title: '路线', geometryType: 'LineString', featureCount: scan.routes, crs: 'EPSG:4326', spatial: true, subKind: 'vector' })
      if (layers.length === 0) throw new TileArchiveError('CORRUPT_FILE', 'GPX 中未找到 wpt/trk/rte 要素')
      break
    }
    case 'topojson': {
      const topo = await readTopologyFile(real)
      const res = inspectTopology(topo)
      warnings = res.warnings
      layers = res.objects.map((o): LayerCandidate => ({
        name: o.name,
        geometryType: o.geometryType,
        ...(o.featureCount > 0 ? { featureCount: o.featureCount } : {}),
        fieldCount: o.fields.length,
        ...(o.fields.length > 0 ? { fields: o.fields.slice(0, 40) } : {}),
        crs: 'EPSG:4326',
        spatial: o.featureCount > 0,
        subKind: o.featureCount > 0 ? 'vector' : 'table',
        ...(o.featureCount === 0 ? { note: '空对象，跳过' } : {}),
      }))
      if (!layers.some((l) => l.spatial)) {
        throw new TileArchiveError('CORRUPT_FILE', 'TopoJSON 中没有包含要素的图层对象')
      }
      break
    }
    case 'geojsonl': {
      const scan = await scanGeoJsonLines(real)
      if (scan.featureCount === 0) {
        throw new TileArchiveError('CORRUPT_FILE', `NDJSON 中没有可解析的 GeoJSON 要素（坏行 ${scan.badCount}）`)
      }
      if (scan.badCount > 0) {
        warnings.push(`已跳过 ${scan.badCount} 行无法解析的记录${scan.badLineNumbers.length ? `（行号：${scan.badLineNumbers.join(', ')}）` : ''}`)
      }
      const stem = fileStemOf(fileName)
      layers = [{
        name: stem,
        geometryType: scan.geometryType,
        featureCount: scan.featureCount,
        fieldCount: scan.fields.length,
        ...(scan.fields.length > 0 ? { fields: scan.fields.slice(0, 40) } : {}),
        crs: 'EPSG:4326',
        spatial: true,
        subKind: 'vector',
      }]
      break
    }
    case 'tab':
    case 'mif':
    case 'gdb': {
      await validateFormatCompanions(format, real, { workspaceOnly: opts.workspaceOnly, workspaceRoot: workspaceRootReal })
      const meta = await engine.inspectVectorLayers(real)
      if (!meta) {
        throw new TileArchiveError(
          'UNSUPPORTED_FORMAT',
          `${format.toUpperCase()} 格式需要 DuckDB spatial 扩展；请联网首次加载一次或配置离线扩展目录（见 README）`,
        )
      }
      layers = meta.layers.map((l): LayerCandidate => {
        const geometryType = normalizeGdalGeometryType(l.geometryType)
        const spatial = !!geometryType
        const fields = l.fields ?? []
        return {
          name: l.name,
          geometryType: geometryType ?? 'Table',
          ...(l.featureCount !== undefined ? { featureCount: l.featureCount } : {}),
          ...(fields.length > 0 ? { fieldCount: fields.length, fields: fields.slice(0, 40) } : {}),
          ...(l.crs ? { crs: l.crs } : {}),
          spatial,
          subKind: spatial ? 'vector' : 'table',
          ...(!spatial ? { note: '非空间表，跳过' } : {}),
        }
      })
      if (layers.length === 0) throw new TileArchiveError('CORRUPT_FILE', `${format.toUpperCase()} 文件中未发现任何图层`)
      if (!layers.some((l) => l.spatial)) {
        throw new TileArchiveError('CORRUPT_FILE', `${format.toUpperCase()} 文件中没有有效的空间图层`)
      }
      break
    }
    default:
      throw new TileArchiveError('UNSUPPORTED_FORMAT', `不支持的文件格式：${format}`)
  }

  const inspectBase = buildInspect({
    format, kind, fileName, sourcePath: real, threshold, layers, warnings,
    ...(tile ? { tile } : {}),
    ...(geoParquet ? { geoParquet } : {}),
  })
  let inspect: InspectHttpResult
  let plan: PlanRecord | null = null
  if (opts.persistPlan !== false) {
    plan = createPlan({
      ...(opts.runId ? { runId: opts.runId } : {}),
      sessionKey: opts.sessionKey ?? 'anon',
      workspaceOnly: !!opts.workspaceOnly,
      workspaceRoot: workspaceRootReal,
      displayPath: opts.displayPath ?? abs,
      realPath: real,
      fileName,
      format,
      inspect: inspectBase,
      ...(opts.tempDir ? { tempDir: opts.tempDir } : {}),
      ...(opts.sizeBytes !== undefined ? { sizeBytes: opts.sizeBytes } : { sizeBytes: st.size }),
      sourceKind: opts.sourceKind ?? 'local',
    })
    inspect = plan.inspect
  } else {
    inspect = { ...inspectBase, runId: allocateRunId() } as InspectHttpResult
  }
  return { inspect, plan, sniff }
}

export interface LoadSelectionInput {
  inspect: InspectHttpResult
  realPath: string
  fileName: string
  displayPath: string
  workspaceOnly?: boolean
  workspaceRoot?: string | null
  ownsSource?: boolean
  /** 预读的 TopoJSON（多对象加载时避免重复解析）。 / Pre-read TopoJSON to avoid re-parsing per object. */
  topology?: Record<string, unknown> | null
}

export interface LoadSelectionRequest {
  layer?: string
  layers?: string[]
  sourceCrs?: string | null
}

export interface LoadedVectorLayerResult {
  kind: 'vector'
  candidate: LayerCandidate
  displayName: string
  data: LoadedVectorData
  sourceGroup?: { id: string; fileName: string; format: FormatId }
}

export interface LoadedTileLayerResult {
  kind: 'tile'
  candidate: LayerCandidate
  displayName: string
  tile: TileLayerSpec
  sourceGroup?: { id: string; fileName: string; format: FormatId }
}

export type LoadedLayerResult = LoadedVectorLayerResult | LoadedTileLayerResult

export interface LoadFailure {
  name: string
  message: string
  code?: string
}

export interface LoadSelectionResult {
  status: 'loaded'
  format: FormatId
  fileName: string
  layers: LoadedLayerResult[]
  skipped: Array<{ name: string; reason: string }>
  failed: LoadFailure[]
  warnings: string[]
  message: string
  threshold: number
}

async function loadGpkgViaSqlite(
  engine: DuckDbEngine,
  realPath: string,
  candidate: LayerCandidate,
  sourceCrs: string | null,
  extraWarnings: string[],
): Promise<LoadedVectorData> {
  const res = inspectGpkgSqlite(realPath)
  const meta = res.layers.find((l) => l.name === candidate.name)
  if (!meta || !meta.spatial) {
    throw new TileArchiveError('CORRUPT_FILE', `GPKG 中不存在空间图层「${candidate.name}」`)
  }
  const definition = meta.crsUndefined ? null : getGpkgSrsDefinition(realPath, meta.srsId)
  const warnings = dedupeStrings([...extraWarnings, ...meta.warnings])
  return loadJsVectorLayer({
    engine,
    sourcePath: realPath,
    layerName: candidate.name,
    iterate: async (onRow) => {
      const r = await iterateGpkgLayer(realPath, candidate.name, onRow)
      return { badCount: r.badCount }
    },
    detectedCrs: meta.crsUndefined ? null : meta.crs,
    crsDeclared: !meta.crsUndefined,
    ...(definition ? { crsDefinition: definition } : {}),
    sourceCrs,
    warnings,
  })
}

async function loadKmlOrKmz(
  engine: DuckDbEngine,
  format: 'kml' | 'kmz',
  realPath: string,
  candidate: LayerCandidate,
  sourceCrs: string | null,
): Promise<LoadedVectorData> {
  let kmlText: string
  let kmzWarnings: string[] = []
  if (format === 'kmz') {
    let buf: Buffer
    try { buf = await readFile(realPath) } catch (err) { throw new TileArchiveError('FILE_NOT_FOUND', `无法读取 KMZ 文件：${errMessage(err)}`) }
    const ex = extractKmlFromKmz(buf)
    kmzWarnings = ex.warnings
    kmlText = Buffer.from(ex.kmlBytes.buffer, ex.kmlBytes.byteOffset, ex.kmlBytes.byteLength).toString('utf8')
  } else {
    let st: Awaited<ReturnType<typeof stat>>
    try { st = await stat(realPath) } catch (err) { throw new TileArchiveError('FILE_NOT_FOUND', `无法读取 KML 文件：${errMessage(err)}`) }
    if (st.size > MAX_LOCAL_TEXT_BYTES) {
      throw new TileArchiveError('FILE_TOO_LARGE', `KML 文件超过 ${Math.round(MAX_LOCAL_TEXT_BYTES / 1024 / 1024)}MB 上限，请拆分文件后再加载`)
    }
    try { kmlText = await readFile(realPath, 'utf8') } catch (err) {
      throw new TileArchiveError('FILE_NOT_FOUND', `无法读取 KML 文件：${errMessage(err)}`)
    }
  }
  let fallbackWarn: string | null = null
  if (await engine.ensureSpatial()) {
    let tempDir: string | null = null
    try {
      let stPath = realPath
      if (format === 'kmz') {
        tempDir = await mkdtemp(join(tmpdir(), 'dsh-duckmap-kmz-'))
        stPath = join(tempDir, 'doc.kml')
        await writeFile(stPath, kmlText, 'utf8')
      }
      const data = await loadStReadVectorLayer(engine, stPath, { sourceCrs })
      const merged = dedupeStrings([...(data.warnings ?? []), ...kmzWarnings])
      return { ...data, ...(merged.length > 0 ? { warnings: merged } : {}) }
    } catch (err) {
      fallbackWarn = `ST_Read 加载 ${format.toUpperCase()} 失败，已回退 XML 解析：${errMessage(err)}`
    } finally {
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {})
    }
  }
  const parsed = parseKmlText(kmlText)
  const warnings = dedupeStrings([...kmzWarnings, ...parsed.warnings, ...(fallbackWarn ? [fallbackWarn] : [])])
  return loadJsVectorLayer({
    engine,
    sourcePath: realPath,
    layerName: candidate.name,
    iterate: async (onRow) => {
      for (const row of parsed.rows) await onRow(row)
      return { badCount: 0 }
    },
    detectedCrs: 'EPSG:4326',
    crsDeclared: true,
    sourceCrs,
    warnings,
  })
}

async function loadOneVectorLayer(
  engine: DuckDbEngine,
  format: FormatId,
  realPath: string,
  fileName: string,
  candidate: LayerCandidate,
  sourceCrs: string | null,
  ctx: { workspaceOnly?: boolean; workspaceRoot?: string | null; topology?: Record<string, unknown> | null },
): Promise<LoadedVectorData> {
  switch (format) {
    case 'gpkg': {
      if (await engine.ensureSpatial()) {
        try {
          return await loadStReadVectorLayer(engine, realPath, { layer: candidate.name, sourceCrs })
        } catch (err) {
          const warn = `ST_Read 加载图层「${candidate.name}」失败，已回退离线 SQLite 解析：${errMessage(err)}`
          return await loadGpkgViaSqlite(engine, realPath, candidate, sourceCrs, [warn])
        }
      }
      return await loadGpkgViaSqlite(engine, realPath, candidate, sourceCrs, [])
    }
    case 'geoparquet': {
      const gpInspect = await inspectGeoParquet(engine, realPath, fileName)
      const res = await loadGeoParquetLayer(engine, realPath, gpInspect, { sourceCrs })
      return {
        totalCount: res.totalCount,
        geojson: res.geojson,
        ...(res.duckTable ? { duckTable: res.duckTable } : {}),
        ...(res.duckGeom ? { duckGeom: { column: res.duckGeom.column, format: 'wkb' as const, sourceCrs: res.duckGeom.sourceCrs } } : {}),
        ...(res.fullBbox ? { fullBbox: res.fullBbox } : {}),
        ...(res.families ? { families: res.families } : {}),
        small: res.small,
        materialized: res.materialized,
        note: res.note,
        warnings: res.warnings,
        crsInfo: res.crsInfo,
      }
    }
    case 'fgb': {
      let fallbackWarn: string | null = null
      if (await engine.ensureSpatial()) {
        try {
          return await loadStReadVectorLayer(engine, realPath, { sourceCrs })
        } catch (err) {
          fallbackWarn = `ST_Read 加载 FGB 失败，已回退 flatgeobuf 流式解析：${errMessage(err)}`
        }
      }
      const header = await readFgbHeader(realPath)
      const crsDeclared = !header.warnings.some((w) => w.includes('未声明'))
      const warnings = dedupeStrings([...header.warnings, ...(fallbackWarn ? [fallbackWarn] : [])])
      return loadJsVectorLayer({
        engine,
        sourcePath: realPath,
        layerName: candidate.name,
        iterate: async (onRow) => {
          const r = await iterateFgbRows(realPath, (row) => onRow(row))
          return { badCount: r.badCount }
        },
        detectedCrs: header.crs,
        crsDeclared,
        ...(header.crsDefinition ? { crsDefinition: header.crsDefinition } : {}),
        sourceCrs,
        warnings,
      })
    }
    case 'kml':
    case 'kmz':
      return loadKmlOrKmz(engine, format, realPath, candidate, sourceCrs)
    case 'gpx': {
      const layerName = candidate.name as GpxLayerName
      let fallbackWarn: string | null = null
      if (await engine.ensureSpatial()) {
        try {
          return await loadStReadVectorLayer(engine, realPath, { layer: layerName, sourceCrs })
        } catch (err) {
          fallbackWarn = `ST_Read 加载 GPX 图层「${layerName}」失败，已回退 XML 解析：${errMessage(err)}`
        }
      }
      const parsed = await parseGpxFile(realPath)
      const rows = parsed.layers[layerName] ?? []
      const warnings = dedupeStrings([...parsed.warnings, ...(fallbackWarn ? [fallbackWarn] : [])])
      return loadJsVectorLayer({
        engine,
        sourcePath: realPath,
        layerName,
        iterate: async (onRow) => {
          for (const row of rows) await onRow(row)
          return { badCount: 0 }
        },
        detectedCrs: 'EPSG:4326',
        crsDeclared: true,
        sourceCrs,
        warnings,
      })
    }
    case 'topojson': {
      const topo = ctx.topology ?? await readTopologyFile(realPath)
      const loaded = loadTopologyObject(topo, candidate.name)
      if (loaded.rows.length === 0) {
        throw new TileArchiveError('CORRUPT_FILE', `TopoJSON 对象「${candidate.name}」中没有有效要素`)
      }
      return loadJsVectorLayer({
        engine,
        sourcePath: realPath,
        layerName: candidate.name,
        iterate: async (onRow) => {
          for (const row of loaded.rows) await onRow(row)
          return { badCount: loaded.badCount }
        },
        detectedCrs: 'EPSG:4326',
        crsDeclared: true,
        sourceCrs,
      })
    }
    case 'geojsonl': {
      return loadJsVectorLayer({
        engine,
        sourcePath: realPath,
        layerName: candidate.name,
        iterate: async (onRow) => {
          const res = await streamGeoJsonLines(realPath, (row) => onRow(row))
          const warnings: string[] = []
          if (res.badCount > 0) {
            warnings.push(`已跳过 ${res.badCount} 行无法解析的记录${res.badLineNumbers.length ? `（行号：${res.badLineNumbers.join(', ')}）` : ''}`)
          }
          return { badCount: res.badCount, warnings }
        },
        detectedCrs: 'EPSG:4326',
        crsDeclared: true,
        sourceCrs,
      })
    }
    case 'tab':
    case 'mif':
    case 'gdb': {
      await validateFormatCompanions(format, realPath, { workspaceOnly: ctx.workspaceOnly, workspaceRoot: ctx.workspaceRoot })
      const layer = format === 'gdb' ? candidate.name : undefined
      return loadStReadVectorLayer(engine, realPath, { ...(layer ? { layer } : {}), sourceCrs })
    }
    default:
      throw new TileArchiveError('UNSUPPORTED_FORMAT', `不支持的文件格式：${format}`)
  }
}

function buildTileLayerSpec(
  provider: 'mbtiles' | 'pmtiles',
  reg: {
    archiveId: string
    token: string
    urlTemplate: string
    metadata: TileMetadata
    sourcePath: string
  },
  fileName: string,
  sublayerIds: string[] | null,
): { tile: TileLayerSpec; displayName: string; sublayers: VectorTileSublayer[] | undefined } {
  const meta = reg.metadata
  const sublayers = meta.tileKind === 'vector' ? vectorSublayersFromMetadata(meta, sublayerIds) : undefined
  const title = meta.name?.trim() || fileStemOf(fileName)
  const tile: TileLayerSpec = {
    provider,
    tileKind: meta.tileKind,
    archiveId: reg.archiveId,
    token: reg.token,
    urlTemplate: reg.urlTemplate,
    format: meta.format,
    tileSize: meta.tileSize,
    ...(meta.bounds ? { bounds: meta.bounds } : {}),
    ...(meta.minzoom !== undefined ? { minzoom: meta.minzoom } : {}),
    ...(meta.maxzoom !== undefined ? { maxzoom: meta.maxzoom } : {}),
    scheme: 'xyz',
    title,
    ...(meta.attribution ? { attribution: meta.attribution } : {}),
    ...(meta.description ? { description: meta.description } : {}),
    opacity: 1,
    ...(sublayers ? { sublayers } : {}),
    ...(reg.sourcePath ? { sourcePath: reg.sourcePath } : {}),
  }
  return { tile, displayName: title, sublayers }
}

/**
 * 按选层加载（逐层独立 try/catch；全部失败时抛出首个错误）。
 * Load the selected layers (per-layer try/catch; rethrows the first error when all fail).
 */
export async function loadSelectedLayers(
  engine: DuckDbEngine,
  input: LoadSelectionInput,
  req: LoadSelectionRequest = {},
): Promise<LoadSelectionResult> {
  const inspect = input.inspect
  const format = inspect.format
  const selection = resolveLayerSelection(inspect, inspect.threshold, req)
  const sourceCrs = typeof req.sourceCrs === 'string' && req.sourceCrs.trim() ? req.sourceCrs.trim() : null
  const warnings: string[] = []
  const failed: LoadFailure[] = []
  const failureErrors: unknown[] = []
  const layers: LoadedLayerResult[] = []
  const spatialCount = inspect.layers.filter((l) => l.spatial).length
  const sourceGroupId = `sg_${randomBytes(8).toString('hex')}`
  const sourceGroup = spatialCount > 1 ? { id: sourceGroupId, fileName: input.fileName, format } : undefined

  // 瓦片归档：一个 GisLayer（vector 子层写入 tile.sublayers）
  if (format === 'mbtiles' || format === 'pmtiles') {
    if (inspect.kind === 'raster-tiles') {
      const candidate = inspect.layers.find((l) => selection.names.includes(l.name)) ?? inspect.layers[0]!
      let reg
      try {
        reg = await registerTileArchive({
          provider: format,
          sourcePath: input.realPath,
          ...(input.workspaceOnly && input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
          ...(input.ownsSource ? { ownsSource: true } : {}),
          displaySourcePath: input.displayPath,
        })
      } catch (err) {
        if (err instanceof TileArchiveError) throw err
        throw new TileArchiveError('TILE_ARCHIVE_INVALID', `打开瓦片归档失败：${errMessage(err)}`)
      }
      try {
        const built = buildTileLayerSpec(format, reg, input.fileName, null)
        const tile = built.tile
        const zoomText = (reg.metadata.minzoom !== undefined && reg.metadata.maxzoom !== undefined)
          ? `（z${reg.metadata.minzoom}–z${reg.metadata.maxzoom}）`
          : ''
        return {
          status: 'loaded',
          format,
          fileName: input.fileName,
          layers: [{
            kind: 'tile',
            candidate,
            displayName: built.displayName,
            tile,
            ...(spatialCount > 1 ? { sourceGroup } : {}),
          }],
          skipped: selection.skipped,
          failed: [],
          warnings: [],
          message: `已加载离线栅格瓦片图层「${built.displayName}」${zoomText}`,
          threshold: inspect.threshold,
        }
      } catch (err) {
        releaseTileToken(reg.token)
        throw err
      }
    }
    // vector tiles
    let reg
    try {
      reg = await registerTileArchive({
        provider: format,
        sourcePath: input.realPath,
        ...(input.workspaceOnly && input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
        ...(input.ownsSource ? { ownsSource: true } : {}),
        displaySourcePath: input.displayPath,
      })
    } catch (err) {
      if (err instanceof TileArchiveError) throw err
      throw new TileArchiveError('TILE_ARCHIVE_INVALID', `打开瓦片归档失败：${errMessage(err)}`)
    }
    try {
      const built = buildTileLayerSpec(format, reg, input.fileName, selection.names)
      const sublayers = built.sublayers ?? []
      if (sublayers.length === 0) {
        throw new TileArchiveError('CORRUPT_FILE', `瓦片归档中未找到所选的 source-layer：${selection.names.join(', ')}`)
      }
      const tile: TileLayerSpec = built.tile
      const candidate: LayerCandidate = {
        name: built.displayName,
        title: built.displayName,
        geometryType: 'VectorTile',
        featureCount: 0,
        crs: 'EPSG:4326',
        spatial: true,
        subKind: 'vector-tile',
        fieldCount: sublayers.reduce((s, sl) => s + (sl.fields?.length ?? 0), 0),
      }
      const meta = reg.metadata
      const zoomText = (meta.minzoom !== undefined && meta.maxzoom !== undefined)
        ? `z${meta.minzoom}–z${meta.maxzoom}，`
        : ''
      return {
        status: 'loaded',
        format,
        fileName: input.fileName,
        layers: [{
          kind: 'tile',
          candidate,
          displayName: built.displayName,
          tile,
          ...(spatialCount > 1 ? { sourceGroup } : {}),
        }],
        skipped: selection.skipped,
        failed: [],
        warnings: [],
        message: `已加载离线矢量瓦片图层「${built.displayName}」（${zoomText}${sublayers.length} 个子图层）`,
        threshold: inspect.threshold,
      }
    } catch (err) {
      releaseTileToken(reg.token)
      throw err
    }
  }

  // 矢量/表格格式：逐层加载
  const selected = selection.names.map((n) => inspect.layers.find((l) => l.name === n)!).filter(Boolean)
  let topology: Record<string, unknown> | null = null
  if (format === 'topojson' && selected.length > 0) {
    topology = input.topology ?? await readTopologyFile(input.realPath)
  }
  for (const candidate of selected) {
    try {
      const data = await loadOneVectorLayer(engine, format, input.realPath, input.fileName, candidate, sourceCrs, {
        workspaceOnly: input.workspaceOnly,
        workspaceRoot: input.workspaceRoot,
        topology,
      })
      for (const w of data.warnings ?? []) if (!warnings.includes(w)) warnings.push(w)
      const displayName = candidate.title && candidate.title !== candidate.name ? candidate.title : candidate.name
      layers.push({
        kind: 'vector',
        candidate,
        displayName,
        data,
        ...(sourceGroup ? { sourceGroup } : {}),
      })
    } catch (err) {
      const message = errMessage(err)
      const code = err instanceof TileArchiveError ? err.code : undefined
      failed.push({ name: candidate.name, ...(code ? { code } : {}), message })
      failureErrors.push(err)
      warnings.push(`图层「${candidate.name}」加载失败：${message}`)
    }
  }
  if (layers.length === 0) {
    const first = failureErrors[0]
    if (first instanceof TileArchiveError) throw first
    const detail = failed.map((f) => `${f.name}：${f.message}`).join('；')
    throw new TileArchiveError('CORRUPT_FILE', `所有图层均加载失败：${detail}`)
  }
  const skippedNote = selection.skipped.length > 0 ? `（跳过 ${selection.skipped.length} 个非空间表）` : ''
  const failedNote = failed.length > 0 ? `（失败 ${failed.length} 层：${failed.map((f) => `${f.name}（${f.message}）`).join('；')}）` : ''
  const names = layers.map((l) => l.displayName).join('、')
  const message = `已上图 ${layers.length} 个图层：${names}${skippedNote}${failedNote}`
  return {
    status: 'loaded',
    format,
    fileName: input.fileName,
    layers,
    skipped: selection.skipped,
    failed,
    warnings: dedupeStrings(warnings),
    message,
    threshold: inspect.threshold,
  }
}

export { sessionKeyOf, extOf }
export type { GeoParquetInfoSummary }
export { decodeWkb }
export type { BBox }
