/**
 * 要素选择、底图状态同步与选中要素导出路由模块：
 * Feature selection, basemap state sync, and selected-feature export route handlers:
 * - POST /webgis/basemap                  → handleBasemapSync
 * - GET  /webgis/layer-fields             → handleLayerFields
 * - POST /webgis/select-spatial           → handleSelectSpatial
 * - POST /webgis/select-attr              → handleSelectAttr
 * - POST /webgis/select-clear             → handleSelectClear
 * - POST /webgis/export-selected-features → handleExportSelectedFeatures
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve as resolvePath } from 'node:path'
import { bbox as turfBbox } from '@turf/bbox'
import { booleanIntersects } from '@turf/boolean-intersects'
import type { Feature, FeatureCollection, Geometry, MultiPolygon, Polygon } from 'geojson'
import { headerString, json, jsonError, notFound, readBody, safeJsonStringify } from './http-utils.js'
import { toGeoJSON } from './geo-export.js'
import { appendLayer, makeResultLayer, type GisLayer } from './geo-processing.js'
import {
  buildGeomSelect, DUCK_RID, geometryRowsToGeoJSON, getDuckDb,
  normalizeValue, quoteIdent, rowGeomExprOf, rowsToGeoJSON,
} from './duckdb.js'
import { geojsonToWkt, inlineValue } from './duckdb/filters.js'
import { ingestBigGeojson, type IngestBigResult } from './duckdb-tools.js'
import { resolveSessionWorkDirDetailed } from './host-workdir.js'
import { sanitizeBasemapUrl } from './rgis-project.js'
import type { GeoJson, ServerSelectionToken, SessionBasemapSpec, WebgisState } from './session-state.js'
import type { RouteHandler } from './route-shared.js'
import {
  collectWhereIdentifiers, compileWhereToDuckSql, evaluateWhereExpr,
  layerWherePredicate, parseLayerWhere, parseWhereExpr, WhereExprError,
} from './where-expr.js'

/** 请求体上限（空间/属性选择与导出列表）。 / Max request body size for spatial/attribute selection and export lists. */
const MAX_SELECTION_BODY = 2 * 1024 * 1024

/** 前端高亮与底部属性表预览上限（防止一次返回数十万几何压垮浏览器）。 / Max preview features returned for frontend highlight and attribute drawer (prevents overwhelming browser with hundreds of thousands of geometries). */
const PREVIEW_FEATURE_LIMIT = 2000

/** 直接回传给前端的 rids 上限；超出时通过 serverSelectionId 持有全量 rids。 / Max rids returned inline to frontend; larger selections hold full rids server-side via serverSelectionId. */
const DIRECT_RIDS_LIMIT = 50_000

/** 单会话最多保留的服务端选择令牌数量（LRU 淘汰旧令牌防泄漏）。 / Max server selection tokens retained per session (oldest tokens evicted to prevent memory leaks). */
const MAX_SELECTION_TOKENS = 64

/** DuckDB 分批 IN (...) 查询块大小。 / Batch size for chunked DuckDB `IN (...)` queries. */
const DUCK_RID_BATCH_SIZE = 2000

/** 单次选中导出要素上限（防极端百万级全选把宿主堆撑爆）。 / Max features exported per selection export call (guards against OOM on million-row selections). */
const MAX_EXPORT_FEATURES = 200_000

export type SelectionMode = 'new' | 'add' | 'remove' | 'subset'
export type LayerFieldType = 'number' | 'string' | 'boolean' | 'unknown'

export interface LayerFieldMeta {
  name: string
  type: LayerFieldType
}

let selectionTokenCounter = 0

function storeSelectionToken(
  state: WebgisState,
  layer: GisLayer,
  rids: number[],
): string {
  const map: Map<string, ServerSelectionToken> = state.selectionTokens
  // 超出容量时淘汰最早写入的令牌 / Evict oldest selection token when capacity is exceeded
  while (map.size >= MAX_SELECTION_TOKENS) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
  const id = `sel_${Date.now().toString(36)}_${++selectionTokenCounter}`
  map.set(id, {
    id,
    layerId: layer.id,
    rids,
    totalCount: rids.length,
    createdAt: Date.now(),
  })
  return id
}

/** 图层是否为未全量物化的 DuckDB 大图层。 / Whether the layer is a large DuckDB layer not fully materialized in GeoJSON. */
function isUnmaterializedDuckLayer(layer: GisLayer): boolean {
  if (!layer.duckTable) return false
  if (layer.totalCount !== undefined && layer.totalCount > layer.geojson.features.length) return true
  return false
}

/** 判断图层是否可用 DuckDB 引擎查询（含未物化大表）。 / Whether the layer is queryable via DuckDB engine (including unmaterialized large tables). */
function hasDuckQueryableTable(layer: GisLayer): boolean {
  return Boolean(layer.duckTable && (layer.duckGeom || layer.duckCoords))
}

/**
 * 图层定义查询 → DuckDB 条件子句，选择时与选择条件用 AND 连接（定义查询之外的要素不可选）。
 * 没有定义查询、或表达式无法编译时返回 null，表示不做这层过滤。
 * Compile layer definition query (`layer.where`) into a DuckDB SQL predicate ANDed with selection criteria
 * (features excluded by definition query cannot be selected). Returns null if absent or uncompilable.
 */
async function layerWhereSqlOf(layer: GisLayer, engine: ReturnType<typeof getDuckDb>): Promise<string | null> {
  const ast = parseLayerWhere(layer.where)
  if (ast == null) return null
  try {
    const desc = await engine.describe(layer.duckTable!)
    return compileWhereToDuckSql(ast, new Set(desc.map((c) => c.name)))
  } catch {
    return null
  }
}

// ---- 集合运算（纯函数，导出供单测验证） / Set operations (pure functions, exported for unit tests) ----

/**
 * 规范化非负整数 ID 列表（去重 + 升序）。
 * Normalize a list of non-negative integer IDs (deduplicated and sorted ascending).
 */
export function normalizeIndexList(raw: unknown, maxExclusive?: number): number[] {
  if (!Array.isArray(raw)) return []
  const set = new Set<number>()
  for (const v of raw) {
    const n = typeof v === 'number' ? v : Number(v)
    if (!Number.isInteger(n) || n < 0) continue
    if (maxExclusive !== undefined && n >= maxExclusive) continue
    set.add(n)
  }
  return [...set].sort((a, b) => a - b)
}

/**
 * 执行四种 GIS 选择集合运算：
 * - new：仅保留新命中集合
 * - add：当前集合 ∪ 新命中集合
 * - remove：当前集合 \ 新命中集合
 * - subset：当前集合 ∩ 新命中集合
 * Apply one of four GIS selection set operations:
 * - new: replace with newly matched set
 * - add: union of current and matched sets
 * - remove: set difference (current \ matched)
 * - subset: intersection of current and matched sets
 */
export function applySelectionSetOp(
  current: readonly number[],
  matched: readonly number[],
  mode: SelectionMode,
): number[] {
  if (mode === 'new') {
    return normalizeIndexList(matched)
  }
  if (mode === 'add') {
    const union = new Set<number>(current)
    for (const v of matched) union.add(v)
    return [...union].sort((a, b) => a - b)
  }
  if (mode === 'remove') {
    const drop = new Set<number>(matched)
    const out: number[] = []
    for (const v of current) {
      if (!drop.has(v)) out.push(v)
    }
    return normalizeIndexList(out)
  }
  // subset: intersection
  const curSet = new Set<number>(current)
  const out: number[] = []
  for (const v of matched) {
    if (curSet.has(v)) out.push(v)
  }
  return normalizeIndexList(out)
}

/** 将导出文件名安全净化为 `<safe>.geojson`（禁止路径分隔符与目录穿越）。 / Sanitize export filename to `<safe>.geojson` (strips path separators and prevents directory traversal). */
export function sanitizeExportGeoJsonName(rawName: string | undefined, fallbackLayerName: string): string {
  const defaultBase = `${fallbackLayerName.trim() || 'layer'}_export`
  const candidate = typeof rawName === 'string' && rawName.trim() !== '' ? rawName.trim() : defaultBase
  const withoutExt = candidate.replace(/\.geojson$/i, '').trim()
  const cleaned = withoutExt
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .slice(0, 120)
  const base = cleaned || 'layer_export'
  return `${base}.geojson`
}

// ---- DuckDB 辅助查询 / DuckDB helper queries ----

function mapDuckTypeToFieldType(rawType: string): LayerFieldType {
  const t = rawType.toUpperCase()
  if (/INT|DOUBLE|FLOAT|DECIMAL|NUMERIC|REAL/.test(t)) return 'number'
  if (/BOOL/.test(t)) return 'boolean'
  if (/CHAR|TEXT|STRING|DATE|TIME|UUID/.test(t)) return 'string'
  return 'unknown'
}

/** 按 __rid 列表从 DuckDB 表批量提取标准 WGS-84 Feature 数组（保留 feature.id = __rid）。 / Batch-fetch WGS-84 GeoJSON Features from DuckDB table by `__rid` list (optionally setting `feature.id = __rid`). */
async function fetchDuckFeaturesByRids(
  layer: GisLayer,
  rids: readonly number[],
  includeFeatureId: boolean,
): Promise<Feature[]> {
  if (!layer.duckTable || rids.length === 0) return []
  const engine = getDuckDb()
  const out: Feature[] = []

  if (layer.duckGeom) {
    const g = layer.duckGeom
    if (!(await engine.ensureSpatial())) {
      throw new Error('提取几何列要素需要 DuckDB spatial 扩展（当前不可用）')
    }
    const desc = await engine.describe(layer.duckTable)
    const attrs = desc.map((c) => c.name).filter((c) => c !== g.column && c !== DUCK_RID)
    const selectList = [
      quoteIdent(DUCK_RID),
      ...attrs.map(quoteIdent),
      buildGeomSelect(g.column, g.format, g.sourceCrs),
    ].join(', ')

    for (let i = 0; i < rids.length; i += DUCK_RID_BATCH_SIZE) {
      const batch = rids.slice(i, i + DUCK_RID_BATCH_SIZE)
      const inList = batch.join(', ')
      const rows = await engine.run(
        `SELECT ${selectList} FROM ${layer.duckTable} WHERE ${quoteIdent(DUCK_RID)} IN (${inList}) ORDER BY ${quoteIdent(DUCK_RID)}`,
      )
      const fc = geometryRowsToGeoJSON(rows, attrs)
      for (let j = 0; j < fc.features.length; j += 1) {
        const feat = fc.features[j]!
        if (includeFeatureId) {
          const ridVal = Number(rows[j]?.[DUCK_RID])
          if (Number.isFinite(ridVal)) feat.id = ridVal
        }
        out.push(feat)
      }
    }
    return out
  }

  if (layer.duckCoords) {
    const { lon, lat } = layer.duckCoords
    for (let i = 0; i < rids.length; i += DUCK_RID_BATCH_SIZE) {
      const batch = rids.slice(i, i + DUCK_RID_BATCH_SIZE)
      const inList = batch.join(', ')
      const rows = await engine.run(
        `SELECT * FROM ${layer.duckTable} WHERE ${quoteIdent(DUCK_RID)} IN (${inList}) ORDER BY ${quoteIdent(DUCK_RID)}`,
      )
      const fc = rowsToGeoJSON(rows, lon, lat)
      for (let j = 0; j < fc.features.length; j += 1) {
        const feat = fc.features[j]!
        if (includeFeatureId) {
          const ridVal = Number(rows[j]?.[DUCK_RID])
          if (Number.isFinite(ridVal)) feat.id = ridVal
        }
        out.push(feat)
      }
    }
    return out
  }

  return out
}

function buildNormalPreviewFeatures(layer: GisLayer, indices: readonly number[]): Feature[] {
  const feats = layer.geojson.features
  const out: Feature[] = []
  const cap = Math.min(indices.length, PREVIEW_FEATURE_LIMIT)
  for (let k = 0; k < cap; k += 1) {
    const idx = indices[k]!
    const f = feats[idx]
    if (!f) continue
    out.push({
      type: 'Feature',
      id: idx,
      geometry: f.geometry,
      properties: f.properties ?? {},
    })
  }
  return out
}

function resolveCurrentRids(
  state: WebgisState,
  layer: GisLayer,
  rawRids: unknown,
  serverSelectionId: unknown,
): number[] {
  const fromDirect = normalizeIndexList(rawRids)
  if (typeof serverSelectionId === 'string' && serverSelectionId.trim() !== '') {
    const token = state.selectionTokens.get(serverSelectionId.trim())
    if (token && token.layerId === layer.id && Array.isArray(token.rids)) {
      if (fromDirect.length === 0) return token.rids
      return applySelectionSetOp(token.rids, fromDirect, 'add')
    }
  }
  return fromDirect
}

function parseSelectionPolygon(raw: unknown): Polygon | MultiPolygon | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as { type?: unknown; geometry?: unknown; coordinates?: unknown }
  const geom = obj.type === 'Feature' ? (obj.geometry as { type?: unknown; coordinates?: unknown } | null) : obj
  if (!geom || typeof geom !== 'object') return null
  if (geom.type === 'Polygon' && Array.isArray(geom.coordinates) && geom.coordinates.length > 0) {
    return geom as Polygon
  }
  if (geom.type === 'MultiPolygon' && Array.isArray(geom.coordinates) && geom.coordinates.length > 0) {
    return geom as MultiPolygon
  }
  return null
}

function inferGeoJsonFields(layer: GisLayer): LayerFieldMeta[] {
  const stats = new Map<string, { num: number; bool: number; str: number; other: number }>()
  for (const f of layer.geojson.features) {
    const p = f.properties
    if (!p) continue
    for (const [k, v] of Object.entries(p)) {
      let s = stats.get(k)
      if (!s) {
        s = { num: 0, bool: 0, str: 0, other: 0 }
        stats.set(k, s)
      }
      if (v === null || v === undefined) continue
      if (typeof v === 'number' && Number.isFinite(v)) s.num += 1
      else if (typeof v === 'boolean') s.bool += 1
      else if (typeof v === 'string') s.str += 1
      else s.other += 1
    }
  }
  const fields: LayerFieldMeta[] = []
  for (const [name, s] of stats.entries()) {
    let type: LayerFieldType = 'unknown'
    if (s.num > 0 && s.str === 0 && s.bool === 0 && s.other === 0) type = 'number'
    else if (s.bool > 0 && s.num === 0 && s.str === 0 && s.other === 0) type = 'boolean'
    else if (s.str > 0) type = 'string'
    fields.push({ name, type })
  }
  return fields
}

function collectGeoJsonSamples(layer: GisLayer, field: string, limit = 100): Array<string | number> {
  const seen = new Set<string>()
  const vals: Array<string | number> = []
  for (const f of layer.geojson.features) {
    const v = f.properties?.[field]
    if (v === null || v === undefined || v === '') continue
    let normalized: string | number
    if (typeof v === 'number' && Number.isFinite(v)) normalized = v
    else if (typeof v === 'string') normalized = v
    else if (typeof v === 'boolean') normalized = String(v)
    else if (typeof v === 'bigint') normalized = v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString()
    else normalized = safeJsonStringify(v)
    const key = `${typeof normalized}:${normalized}`
    if (seen.has(key)) continue
    seen.add(key)
    vals.push(normalized)
    if (vals.length >= limit) break
  }
  vals.sort((a, b) => {
    if (typeof a === 'number' && typeof b === 'number') return a - b
    return String(a).localeCompare(String(b), 'zh-CN')
  })
  return vals
}

function pointInBbox(coords: readonly number[], bb: readonly number[]): boolean {
  const x = coords[0]
  const y = coords[1]
  if (x === undefined || y === undefined) return false
  return x >= bb[0]! && x <= bb[2]! && y >= bb[1]! && y <= bb[3]!
}

function matchNormalLayerSpatial(layer: GisLayer, queryPoly: Polygon | MultiPolygon): number[] {
  const queryFeat: Feature<Polygon | MultiPolygon> = { type: 'Feature', geometry: queryPoly, properties: {} }
  const qBbox = turfBbox(queryFeat)
  const matched: number[] = []
  const feats = layer.geojson.features
  for (let i = 0; i < feats.length; i += 1) {
    const f = feats[i]
    const g = f?.geometry as Geometry | null | undefined
    if (!g) continue
    // 点要素快速 bbox 剪枝 / Fast bbox pruning for Point features
    if (g.type === 'Point' && !pointInBbox(g.coordinates, qBbox)) continue
    try {
      if (booleanIntersects(f as Feature, queryFeat)) {
        matched.push(i)
      }
    } catch {
      // 个别退化几何跳过，不中断整体选择 / Skip individual degenerate geometries without aborting overall selection
    }
  }
  return matched
}

// =========================================================================
// 6 个导出 RouteHandler / 6 exported RouteHandlers
// =========================================================================

/**
 * 1. POST /webgis/basemap
 * 同步客户端当前切换的底图状态到会话 WebgisState（供 .rgis 工程持久化使用）。
 * Sync client's currently selected basemap into session WebgisState (for .rgis project persistence).
 */
export const handleBasemapSync: RouteHandler = async (req, res, _url, _pathname, _sessionId, state, api) => {
  try {
    const raw = await readBody(req, 32 * 1024)
      const data = JSON.parse(raw || '{}') as {
        id?: unknown
        name?: unknown
        kind?: unknown
        url?: unknown
        labelUrl?: unknown
        crs?: unknown
        tileSize?: unknown
        attribution?: unknown
      }
      const id = typeof data.id === 'string' ? data.id.trim() : ''
      if (!id) return void jsonError(res, 400, '缺少底图标识 id')
      const nextSeq = Math.max(state.basemap?.seq ?? 0, api.seqs.basemapSeq ?? 0) + 1
      api.seqs.basemapSeq = nextSeq
      const kind = data.kind === 'raster' || data.kind === 'style' ? data.kind : undefined
      const crs = data.crs === 'GCJ02' || data.crs === 'WGS84' ? data.crs : undefined
      const tileSizeRaw = Number(data.tileSize)
      const tileSize = Number.isInteger(tileSizeRaw) && tileSizeRaw >= 64 && tileSizeRaw <= 1024
        ? tileSizeRaw
        : undefined
      const cleanUrl = typeof data.url === 'string' && data.url.trim()
        ? sanitizeBasemapUrl(data.url.trim().slice(0, 2000))
        : undefined
      const cleanLabelUrl = typeof data.labelUrl === 'string' && data.labelUrl.trim()
        ? sanitizeBasemapUrl(data.labelUrl.trim().slice(0, 2000))
        : undefined
      const next: SessionBasemapSpec = {
        seq: nextSeq,
        id,
        ...(typeof data.name === 'string' && data.name.trim() ? { name: data.name.trim().slice(0, 120) } : {}),
        ...(kind ? { kind } : {}),
        ...(cleanUrl ? { url: cleanUrl } : {}),
        ...(cleanLabelUrl ? { labelUrl: cleanLabelUrl } : {}),
        ...(crs ? { crs } : {}),
        ...(tileSize !== undefined ? { tileSize } : {}),
        ...(typeof data.attribution === 'string' && data.attribution.trim() ? { attribution: data.attribution.trim().slice(0, 500) } : {}),
        source: 'client',
      }
      state.basemap = next
      json(res, { ok: true, basemap: next })
    } catch (err) {
      jsonError(res, 400, err instanceof Error ? err.message : '底图状态同步失败')
    }
}

/**
 * 2. GET /webgis/layer-fields?id=<layerId>&sampleField=<col>
 * 获取图层字段清单与推断类型；传入 sampleField 时返回该字段前 100 个唯一值。
 * Get layer field list with inferred types; returns up to 100 distinct sample values when `sampleField` is given.
 */
export const handleLayerFields: RouteHandler = async (_req, res, url, _pathname, _sessionId, state) => {
    try {
      const id = url.searchParams.get('id') ?? ''
      const sampleField = (url.searchParams.get('sampleField') ?? '').trim()
      const layer = state.layers.find((l) => l.id === id)
      if (!layer) return void notFound(res, 'unknown gis layer')

      if (hasDuckQueryableTable(layer) && isUnmaterializedDuckLayer(layer)) {
        const engine = getDuckDb()
        const desc = await engine.describe(layer.duckTable!)
        const geomCol = layer.duckGeom?.column
        const fields: LayerFieldMeta[] = desc
          .filter((c) => c.name !== DUCK_RID && c.name !== geomCol)
          .map((c) => ({ name: c.name, type: mapDuckTypeToFieldType(c.type) }))

        let samples: Array<string | number> | undefined
        if (sampleField) {
          const validCol = fields.some((f) => f.name === sampleField)
          if (!validCol) {
            return void jsonError(res, 400, `未知字段："${sampleField}"`)
          }
          const colQ = quoteIdent(sampleField)
          const rows = await engine.run(
            `SELECT DISTINCT ${colQ} AS v FROM ${layer.duckTable!} WHERE ${colQ} IS NOT NULL ORDER BY v LIMIT 100`,
          )
          samples = []
          for (const r of rows) {
            const norm = normalizeValue(r.v)
            if (norm === null || norm === undefined || norm === '') continue
            if (typeof norm === 'number' || typeof norm === 'string') samples.push(norm)
            else samples.push(String(norm))
          }
        }
        return void json(res, {
          ok: true,
          layerId: layer.id,
          layerName: layer.name,
          fields,
          ...(samples !== undefined ? { samples } : {}),
        })
      }

      const fields = inferGeoJsonFields(layer)
      let samples: Array<string | number> | undefined
      if (sampleField) {
        if (!fields.some((f) => f.name === sampleField)) {
          return void jsonError(res, 400, `未知字段："${sampleField}"`)
        }
        samples = collectGeoJsonSamples(layer, sampleField, 100)
      }
      json(res, {
        ok: true,
        layerId: layer.id,
        layerName: layer.name,
        fields,
        ...(samples !== undefined ? { samples } : {}),
      })
    } catch (err) {
      jsonError(res, 500, err instanceof Error ? err.message : '读取图层字段失败')
    }
}

/**
 * 3. POST /webgis/select-spatial
 * 使用 WGS-84 Polygon / MultiPolygon 对指定图层（缺省全部可见图层）做空间相交选择。
 * 兼容未物化 DuckDB 大图层（ST_Intersects 全表查询）与普通 GeoJSON 图层。
 * Spatial intersection selection using a WGS-84 Polygon/MultiPolygon against target layers (defaults to all visible selectable layers).
 * Supports both unmaterialized large DuckDB layers (full-table ST_Intersects) and standard GeoJSON layers.
 */
export const handleSelectSpatial: RouteHandler = async (req, res, _url, _pathname, _sessionId, state) => {
    try {
      const raw = await readBody(req, MAX_SELECTION_BODY)
      const data = JSON.parse(raw || '{}') as {
        layerIds?: unknown
        geometry?: unknown
        mode?: unknown
        currentSelections?: unknown
      }
      const queryPoly = parseSelectionPolygon(data.geometry)
      if (!queryPoly) {
        return void jsonError(res, 400, 'geometry 需为合法的 GeoJSON Polygon 或 MultiPolygon（WGS-84）')
      }
      const mode: 'new' | 'add' | 'remove' =
        data.mode === 'add' || data.mode === 'remove' ? data.mode : 'new'
      const currentMap = data.currentSelections && typeof data.currentSelections === 'object' && !Array.isArray(data.currentSelections)
        ? (data.currentSelections as Record<string, { rids?: unknown; rowIndices?: unknown; serverSelectionId?: unknown } | undefined>)
        : null
      const requestedIds = Array.isArray(data.layerIds)
        ? data.layerIds.filter((x): x is string => typeof x === 'string' && x.trim() !== '')
        : []
      // 「可选」关闭的图层不参与框选 / 套索选：显式指定的 id 与「全部可见图层」两种情况都跳过。 / Skip layers with `selectable === false` in box/lasso selection (applies to both explicit layerIds and all visible layers).
      const targets = (requestedIds.length > 0
        ? requestedIds.map((lid) => state.layers.find((l) => l.id === lid)).filter((l): l is GisLayer => Boolean(l))
        : state.layers.filter((l) => l.visible))
        .filter((l) => l.selectable !== false)

      const wkt = geojsonToWkt(queryPoly)
      if (!wkt) return void jsonError(res, 400, '空间选择范围无法转换为 WKT')

      const results: Array<{
        layerId: string
        layerName: string
        rids?: number[]
        rowIndices?: number[]
        serverSelectionId?: string
        totalCount: number
        previewFeatures: Feature[]
      }> = []

      for (const layer of targets) {
        const curSel = currentMap?.[layer.id]
        if (hasDuckQueryableTable(layer) && isUnmaterializedDuckLayer(layer)) {
          const engine = getDuckDb()
          if (!(await engine.ensureSpatial())) {
            return void jsonError(res, 500, '大图层空间选择需要 DuckDB spatial 扩展（当前不可用）')
          }
          const geomExpr = rowGeomExprOf(
            layer.duckGeom ? { geom: layer.duckGeom } : { coords: layer.duckCoords },
          )
          const defSql = await layerWhereSqlOf(layer, engine)
          const rows = await engine.run(
            `SELECT ${quoteIdent(DUCK_RID)} AS __rid FROM ${layer.duckTable!} `
            + `WHERE ST_Intersects(${geomExpr}, ST_GeomFromText(${inlineValue(wkt)}))`
            + (defSql ? ` AND (${defSql})` : '')
            + ` ORDER BY ${quoteIdent(DUCK_RID)}`,
          )
          const matchedRids = normalizeIndexList(rows.map((r) => Number(r.__rid)))
          const currentRids = curSel
            ? resolveCurrentRids(state, layer, curSel.rids, curSel.serverSelectionId)
            : []
          const finalRids = applySelectionSetOp(currentRids, matchedRids, mode)
          const serverSelectionId = finalRids.length > 0 ? storeSelectionToken(state, layer, finalRids) : undefined
          const previewFeatures = finalRids.length > 0
            ? await fetchDuckFeaturesByRids(layer, finalRids.slice(0, PREVIEW_FEATURE_LIMIT), true)
            : []
          results.push({
            layerId: layer.id,
            layerName: layer.name,
            ...(finalRids.length <= DIRECT_RIDS_LIMIT ? { rids: finalRids } : {}),
            ...(serverSelectionId ? { serverSelectionId } : {}),
            totalCount: finalRids.length,
            previewFeatures,
          })
          continue
        }

        // 定义查询之外的要素不可选 / Features excluded by definition query cannot be selected
        const defPred = layerWherePredicate(layer.where)
        const matchedIndices = matchNormalLayerSpatial(layer, queryPoly)
          .filter((i) => !defPred || defPred(layer.geojson.features[i]?.properties as Record<string, unknown> | null | undefined))
        const currentIndices = curSel
          ? normalizeIndexList(curSel.rowIndices, layer.geojson.features.length)
          : []
        const finalIndices = applySelectionSetOp(currentIndices, matchedIndices, mode)
        const previewFeatures = buildNormalPreviewFeatures(layer, finalIndices)
        results.push({
          layerId: layer.id,
          layerName: layer.name,
          rowIndices: finalIndices,
          totalCount: finalIndices.length,
          previewFeatures,
        })
      }

      json(res, { ok: true, mode, results })
    } catch (err) {
      jsonError(res, 400, err instanceof Error ? err.message : '空间选择失败')
    }
}

/**
 * 4. POST /webgis/select-attr
 * 按 SQL WHERE 表达式筛选要素，并支持 new / add / remove / subset 四种集合模式。
 * Attribute selection by SQL WHERE expression supporting `new` / `add` / `remove` / `subset` set modes.
 */
export const handleSelectAttr: RouteHandler = async (req, res, _url, _pathname, _sessionId, state) => {
    try {
      const raw = await readBody(req, MAX_SELECTION_BODY)
      const data = JSON.parse(raw || '{}') as {
        layerId?: unknown
        where?: unknown
        selectionType?: unknown
        currentRowIndices?: unknown
        currentRids?: unknown
        currentServerSelectionId?: unknown
      }
      const layerId = typeof data.layerId === 'string' ? data.layerId.trim() : ''
      if (!layerId) return void jsonError(res, 400, '缺少目标图层 layerId')
      const layer = state.layers.find((l) => l.id === layerId)
      if (!layer) return void notFound(res, `图层 ${layerId} 不存在`)
      if (layer.selectable === false) {
        return void jsonError(res, 400, `图层「${layer.name}」已设为不可选，无法按属性选择要素`)
      }

      const whereText = typeof data.where === 'string' ? data.where : ''
      let ast
      try {
        ast = parseWhereExpr(whereText)
      } catch (err) {
        const msg = err instanceof Error ? err.message : '条件表达式语法错误'
        return void jsonError(res, 400, msg)
      }

      const rawType = data.selectionType
      const selectionType: SelectionMode =
        rawType === 'add' || rawType === 'remove' || rawType === 'subset' ? rawType : 'new'

      if (hasDuckQueryableTable(layer) && isUnmaterializedDuckLayer(layer)) {
        const engine = getDuckDb()
        const desc = await engine.describe(layer.duckTable!)
        const geomCol = layer.duckGeom?.column
        const allowed = new Set(desc.map((c) => c.name).filter((c) => c !== DUCK_RID && c !== geomCol))
        let sqlWhere: string
        try {
          sqlWhere = compileWhereToDuckSql(ast, allowed)
        } catch (err) {
          const msg = err instanceof Error ? err.message : '条件表达式编译失败'
          return void jsonError(res, 400, msg)
        }
        // 图层定义查询与本次选择条件用 AND 连接：定义查询之外的要素不可选 / AND layer definition query with selection predicate so filtered-out features cannot be selected
        const defSql = await layerWhereSqlOf(layer, engine)
        const rows = await engine.run(
          `SELECT ${quoteIdent(DUCK_RID)} AS __rid FROM ${layer.duckTable!} `
            + `WHERE (${sqlWhere})${defSql ? ` AND (${defSql})` : ''} `
            + `ORDER BY ${quoteIdent(DUCK_RID)}`,
        )
        const matchedRids = normalizeIndexList(rows.map((r) => Number(r.__rid)))
        const currentRids = resolveCurrentRids(state, layer, data.currentRids, data.currentServerSelectionId)
        const finalRids = applySelectionSetOp(currentRids, matchedRids, selectionType)
        const serverSelectionId = finalRids.length > 0 ? storeSelectionToken(state, layer, finalRids) : undefined
        const previewFeatures = finalRids.length > 0
          ? await fetchDuckFeaturesByRids(layer, finalRids.slice(0, PREVIEW_FEATURE_LIMIT), true)
          : []
        return void json(res, {
          ok: true,
          layerId: layer.id,
          layerName: layer.name,
          selectionType,
          ...(finalRids.length <= DIRECT_RIDS_LIMIT ? { rids: finalRids } : {}),
          ...(serverSelectionId ? { serverSelectionId } : {}),
          totalCount: finalRids.length,
          previewFeatures,
        })
      }

      // 普通图层：校验引用的字段名是否至少出现在某条要素上（避免拼错静默 0 命中） / Standard GeoJSON layer: verify referenced field names appear on at least one feature (prevents silent 0-hit typos)
      const feats = layer.geojson.features
      if (feats.length > 0) {
        const knownKeys = new Set<string>()
        for (const f of feats) {
          if (!f.properties) continue
          for (const k of Object.keys(f.properties)) knownKeys.add(k)
        }
        for (const ident of collectWhereIdentifiers(ast)) {
          if (!knownKeys.has(ident)) {
            return void jsonError(res, 400, `图层「${layer.name}」不存在字段 "${ident}"`)
          }
        }
      }

      // 定义查询之外的要素不可选 / Features outside the definition query are not selectable
      const defPred = layerWherePredicate(layer.where)
      const matchedIndices: number[] = []
      for (let i = 0; i < feats.length; i += 1) {
        const props = feats[i]?.properties
        if (evaluateWhereExpr(ast, props) && (!defPred || defPred(props))) {
          matchedIndices.push(i)
        }
      }
      const currentIndices = normalizeIndexList(data.currentRowIndices, feats.length)
      const finalIndices = applySelectionSetOp(currentIndices, matchedIndices, selectionType)
      const previewFeatures = buildNormalPreviewFeatures(layer, finalIndices)
      json(res, {
        ok: true,
        layerId: layer.id,
        layerName: layer.name,
        selectionType,
        rowIndices: finalIndices,
        totalCount: finalIndices.length,
        previewFeatures,
      })
    } catch (err) {
      const status = err instanceof WhereExprError ? 400 : 500
      jsonError(res, status, err instanceof Error ? err.message : '按属性选择失败')
    }
}

/**
 * 5. POST /webgis/select-clear
 * 清理指定或全部服务端选择令牌（清空选择时调用，释放内存）。
 * Clear specified or all server-side selection tokens to free memory when selection is cleared.
 */
export const handleSelectClear: RouteHandler = async (req, res, _url, _pathname, _sessionId, state) => {
    try {
      const raw = await readBody(req, 64 * 1024)
      const data = raw.trim()
        ? (JSON.parse(raw) as { serverSelectionIds?: unknown; layerIds?: unknown })
        : {}
      const map = state.selectionTokens
      const ids = Array.isArray(data.serverSelectionIds)
        ? data.serverSelectionIds.filter((x): x is string => typeof x === 'string')
        : []
      const layerIds = Array.isArray(data.layerIds)
        ? new Set(data.layerIds.filter((x): x is string => typeof x === 'string'))
        : null

      let cleared = 0
      if (ids.length === 0 && (!layerIds || layerIds.size === 0)) {
        cleared = map.size
        map.clear()
      } else {
        for (const id of ids) {
          if (map.delete(id)) cleared += 1
        }
        if (layerIds && layerIds.size > 0) {
          for (const [k, rec] of map.entries()) {
            if (layerIds.has(rec.layerId)) {
              map.delete(k)
              cleared += 1
            }
          }
        }
      }
      json(res, { ok: true, cleared })
    } catch (err) {
      jsonError(res, 400, err instanceof Error ? err.message : '清空选择失败')
    }
}

/**
 * 6. POST /webgis/export-selected-features
 * 将多图层选中要素导出为标准 WGS-84 GeoJSON 文件至当前会话用户工作区目录，
 * 并同步作为新图层上图（>10 万自动接入 DuckDB Arrow 管道）。
 * Export selected features across one or more layers as WGS-84 GeoJSON files into the session workspace directory,
 * and simultaneously add them to the map as new layers (>100k features automatically use the DuckDB Arrow pipeline).
 */
export const handleExportSelectedFeatures: RouteHandler = async (req, res, _url, _pathname, sessionId, state, api) => {
    try {
      const raw = await readBody(req, MAX_SELECTION_BODY)
      const data = JSON.parse(raw || '{}') as {
        items?: unknown
        clientCwd?: unknown
      }
      if (!Array.isArray(data.items) || data.items.length === 0) {
        return void jsonError(res, 400, '请至少选择一个包含已选要素的图层')
      }

      const clientCwd = (typeof data.clientCwd === 'string' && data.clientCwd.trim()
        ? data.clientCwd.trim()
        : undefined) ?? headerString(req, 'x-webgis-cwd')?.trim()
      const resolved = await resolveSessionWorkDirDetailed(api.ctx, sessionId, clientCwd)
      if (!resolved) {
        return void jsonError(res, 400, '未检测到当前会话绑定的本地工作区目录，请先在左侧添加工作区')
      }

      const workDirAbs = resolvePath(resolved.dir)
      await mkdir(workDirAbs, { recursive: true })

      const usedFileNames = new Set<string>()
      const exportedFiles: Array<{
        layerId: string
        sourceLayerName: string
        newLayerId: string
        newLayerName: string
        fileName: string
        absPath: string
        featureCount: number
      }> = []

      for (const rawItem of data.items) {
        if (!rawItem || typeof rawItem !== 'object') continue
        const item = rawItem as {
          layerId?: unknown
          fileName?: unknown
          rowIndices?: unknown
          rids?: unknown
          serverSelectionId?: unknown
        }
        const layerId = typeof item.layerId === 'string' ? item.layerId.trim() : ''
        if (!layerId) return void jsonError(res, 400, '导出项缺少 layerId')
        const layer = state.layers.find((l) => l.id === layerId)
        if (!layer) return void jsonError(res, 404, `图层 ${layerId} 不存在`)

        let features: Feature[] = []
        const hasDuckSelection = hasDuckQueryableTable(layer) && (
          isUnmaterializedDuckLayer(layer)
          || item.serverSelectionId !== undefined
          || (Array.isArray(item.rids) && item.rids.length > 0 && !Array.isArray(item.rowIndices))
        )

        if (hasDuckSelection) {
          const rids = resolveCurrentRids(state, layer, item.rids, item.serverSelectionId)
          if (rids.length === 0) {
            return void jsonError(res, 400, `图层「${layer.name}」没有可导出的选中要素`)
          }
          if (rids.length > MAX_EXPORT_FEATURES) {
            return void jsonError(res, 400, `图层「${layer.name}」选中要素数（${rids.length}）超过单次导出上限 ${MAX_EXPORT_FEATURES}`)
          }
          features = await fetchDuckFeaturesByRids(layer, rids, false)
        } else {
          const feats = layer.geojson.features
          const indices = normalizeIndexList(item.rowIndices, feats.length)
          if (indices.length === 0) {
            return void jsonError(res, 400, `图层「${layer.name}」没有可导出的选中要素`)
          }
          if (indices.length > MAX_EXPORT_FEATURES) {
            return void jsonError(res, 400, `图层「${layer.name}」选中要素数（${indices.length}）超过单次导出上限 ${MAX_EXPORT_FEATURES}`)
          }
          features = indices.map((idx) => feats[idx]!).filter((f): f is Feature => Boolean(f))
        }

        if (features.length === 0) {
          return void jsonError(res, 400, `图层「${layer.name}」没有可导出的选中要素`)
        }

        // 文件名净化 + 批次内重名去重 + 路径穿越守卫 / Filename sanitization + intra-batch duplicate suffixing + path traversal guard
        const rawFileName = typeof item.fileName === 'string' ? item.fileName : undefined
        let fileName = sanitizeExportGeoJsonName(rawFileName, layer.name)
        if (usedFileNames.has(fileName.toLowerCase())) {
          const stem = fileName.replace(/\.geojson$/i, '')
          let suffix = 2
          while (usedFileNames.has(`${stem}_${suffix}.geojson`.toLowerCase())) suffix += 1
          fileName = `${stem}_${suffix}.geojson`
        }
        usedFileNames.add(fileName.toLowerCase())

        const absPath = resolvePath(workDirAbs, fileName)
        const rel = relative(workDirAbs, absPath)
        if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
          return void jsonError(res, 400, `导出文件名非法（不允许跳出工作区目录）：${fileName}`)
        }

        const fc: FeatureCollection = { type: 'FeatureCollection', features }
        await writeFile(absPath, toGeoJSON(fc), 'utf8')

        // 同步作为新图层加载到当前地图（>10万自动灌 DuckDB Arrow） / Simultaneously add as a new layer on the current map (>100k rows automatically ingested into DuckDB Arrow)
        const newLayerName = fileName.replace(/\.geojson$/i, '')
        let big: IngestBigResult | null = null
        try {
          big = await ingestBigGeojson(fc)
        } catch {
          big = null
        }
        const newLayer = makeResultLayer({
          id: `export_${++api.seqs.importSeq}`,
          name: newLayerName,
          geojson: (big?.geojson ?? fc) as unknown as GeoJson,
          source: 'export',
          ...(big
            ? {
                duckTable: big.duckTable,
                duckGeom: big.duckGeom,
                totalCount: big.totalCount,
                families: big.families,
                fullBbox: big.fullBbox,
              }
            : {}),
        })
        state.layers = appendLayer(state.layers, newLayer)

        exportedFiles.push({
          layerId: layer.id,
          sourceLayerName: layer.name,
          newLayerId: newLayer.id,
          newLayerName: newLayer.name,
          fileName,
          absPath,
          featureCount: features.length,
        })
      }

      if (exportedFiles.length === 0) {
        return void jsonError(res, 400, '没有可导出的有效图层项')
      }

      api.bumpActivateGis(sessionId)
      const names = exportedFiles.map((f) => f.fileName).join('、')
      api.ctx.logger?.info?.(
        `[webgis] export-selected-features: session=${sessionId ?? 'anon'} workDir=${workDirAbs} workDirSource=${resolved.source} files=${names}`,
      )
      json(res, {
        ok: true,
        workDir: workDirAbs,
        workDirSource: resolved.source,
        files: exportedFiles,
        message: `所选空间要素已导出：${names}`,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : '导出选中要素失败'
      api.ctx.logger?.warn?.(`[webgis] export-selected-features failed: session=${sessionId ?? 'anon'} error=${msg}`)
      jsonError(res, 500, msg)
    }
}
