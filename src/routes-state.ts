/**
 * 会话状态类路由：state/status/plugin-config/dataset/gis-result/arrow/arrow-attr/arrow-rid。
 * 拆分自 src/index.ts 的 HTTP 路由大 handler；行为零变化。
 *
 * Session-state routes: state/status/plugin-config/dataset/gis-result/arrow/arrow-attr/arrow-rid.
 * Split out from the big HTTP route handler in src/index.ts; behavior is unchanged.
 */
import { summarize } from './geo-processing.js'
import { json, jsonError, notFound, readBody } from './http-utils.js'
import { isPluginEnabled, savePluginEnabled, setPluginEnabled } from './enabled.js'
import {
  arrowViewportWhere,
  buildGeomExpr, DUCK_RID, getDuckDb, normalizeValue, quoteIdent,
  type ArrowBbox,
} from './duckdb.js'
import { pointCoordinatesToGeoArrowTable, pointsToGeoArrowFromIpc, pointsToGeoArrowTable, tableToIpc, wkbRowsToGeoArrowTable } from './geoarrow.js'
import { arrowCacheGet, arrowCacheSet } from './arrow-cache.js'
import { buildFullServiceCatalog } from './map-services-catalog.js'
import { resolveActiveSchemeBaseMaps } from './basemap-schemes.js'
import { getLayerClipboardSummary } from './layer-clipboard.js'
import { parseWhereExpr, evaluateWhereExpr, compileWhereToDuckSql, parseLayerWhere } from './where-expr.js'
import type { RouteApi, RouteHandler } from './route-shared.js'
import type { Feature } from 'geojson'
import type { GeoJson } from './session-state.js'

/**
 * 定义查询过滤：按图层 `where` 表达式过滤 GeoJSON 要素数组。
 * 返回 [匹配的要素数组, 匹配数]；无 where 或解析失败时返回原数组。
 * 解析失败时 silently 返回全集（不阻断渲染），但错误会输出到 console.warn。
 *
 * Definition-query filtering: filters a GeoJSON feature array by a layer's `where` expression.
 * Returns [matching features, match count]; returns the original array when there is no where clause or parsing fails.
 * On parse failure it silently returns the full set (so rendering is not blocked), but logs the error via console.warn.
 */
function filterFeaturesByWhere(
  features: Feature[],
  where: string | undefined,
): { filtered: Feature[]; total: number; whereError?: string } {
  if (!where || !where.trim()) return { filtered: features, total: features.length }
  try {
    const ast = parseWhereExpr(where)
    const out = features.filter((f) => evaluateWhereExpr(ast, f.properties as Record<string, unknown> | null | undefined))
    return { filtered: out, total: out.length }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.warn('[webgis] 定义查询解析失败，返回全集:', where, msg)
    return { filtered: features, total: features.length, whereError: msg }
  }
}

export const handleState: RouteHandler = (_req, res, _url, _pathname, _sessionId, state, api) => {
  // 客户端心跳：每次拉状态都记时间戳，供 awaitCurrentViewCapture 等超时消息分辨 / Client heartbeat: record a timestamp on every status poll so timeout messages such as awaitCurrentViewCapture can tell
  // 「客户端不在」与「客户端在但没完成」（见 WebgisState.lastClientPollAt）。 / "client absent" from "client present but not done" (see WebgisState.lastClientPollAt).
  state.lastClientPollAt = Date.now()
  const datasetLayer = state.layers.find((l) => l.id === 'dataset')
  const tianditu = api.effectiveTianditu()
  const carto = api.effectiveCarto()
  const tile3d = api.effectiveTile3D()
  const serviceCatalog = buildFullServiceCatalog(api.customServicesCache.get(), {
    tiandituVector: tianditu.vector,
    tiandituImagery: tianditu.imagery,
  })
  const activeScheme = resolveActiveSchemeBaseMaps(api.basemapSchemesCache.get(), serviceCatalog)
  json(res, {
    baseTileUrl: api.config.baseTileUrl,
    // 当前启用的基础底图方案（按方案内服务顺序下发，供新打开的 DuckMap 同步底图组合） / Currently enabled basemap scheme (emitted in the scheme's service order so newly opened DuckMap windows can sync the basemap combination)
    basemapScheme: {
      id: activeScheme.schemeId,
      name: activeScheme.schemeName,
      maps: activeScheme.maps,
    },
    // 天地图密钥：客户端据此填充瓦片 URL 的 {tk} 占位（设置页只回掩码，地图渲染仍需完整值）。 / Tianditu key: the client uses it to fill the {tk} placeholder in tile URLs (the settings page returns only a mask, but map rendering needs the full value).
    tiandituKey: tianditu.key,
    tiandituServices: { vector: tianditu.vector, imagery: tianditu.imagery },
    cartoKey: carto.key,
    // 3D Tiles 密钥（Cesium Ion / Google 3D Tiles，供客户端 Tile3DLayer 鉴权）。 / 3D Tiles keys (Cesium Ion / Google 3D Tiles, used by the client's Tile3DLayer for authentication).
    tile3dKeys: {
      cesiumIonToken: tile3d.cesiumIonToken,
      googleMapsApiKey: tile3d.googleMapsApiKey,
    },
    // HTML iframe 分屏窗格列表与单调序号（支持 Agent 工具打开与跨刷新恢复）。 / HTML iframe split-pane list and monotonic sequence number (supports Agent-tool opening and restore across refreshes).
    htmlPanes: state.htmlPanes,
    htmlPaneFocusId: state.htmlPaneFocusId,
    htmlPanesSeq: state.htmlPanesSeq,
    dataset: state.dataset
      ? {
          name: state.dataset.name,
          featureCount: state.dataset.featureCount,
          visible: datasetLayer?.visible ?? true,
        }
      : null,
    // 图层摘要（不含 geojson，避免 1s 轮询传全量数据）；变更检测靠每层 rev。 / Layer summaries (without geojson, to avoid sending full data on the 1s poll); change detection relies on each layer's rev.
    layers: state.layers.map(summarize),
    layerGroups: state.layerGroups,
    layerClipboard: getLayerClipboardSummary(),
    navigate: state.navigate,
    capture: state.capture ? { seq: state.capture.seq } : null,
    // 出图请求（AI 工具置；客户端见新 seq 打开弹窗预填）与最近一次出图元信息（不含附件 ref，客户端不需要）。 / Export request (set by AI tools; the client opens a prefilled dialog on a new seq) and metadata of the most recent export (without attachment ref, which the client does not need).
    exportRequest: state.exportRequest,
    // 导入其它会话的工程后待预填的「引用原会话」提示（客户端见新 seq 后填入输入框，不自动发送）。 / "Reference original session" hint to prefill after importing another session's project (the client fills the input on a new seq without auto-sending).
    referencePrompt: state.referencePrompt,
    // 底图要素导出请求（AI 工具置；客户端见新 seq 后按当前视窗提取并回传 /webgis/basemap-extract）。 / Basemap feature export request (set by AI tools; on a new seq the client extracts the current viewport and posts back to /webgis/basemap-extract).
    basemapRequest: state.basemapRequest,
    // 当前会话底图态（导入 .rgis 工程时下发 source='project' + 递增 seq 驱动客户端切换底图）。 / Current session basemap state (when importing a .rgis project, emits source='project' plus an incrementing seq to drive the client's basemap switch).
    basemap: state.basemap,
    // 地图名称（图层面板标题）：打开工程或保存后为文件名，未保存时为空 / Map name (layer panel title): the filename after opening a project or saving; empty when unsaved
    mapName: state.mapName ?? null,
    exportImage: state.exportImage
      ? { id: state.exportImage.id, width: state.exportImage.width, height: state.exportImage.height, title: state.exportImage.title }
      : null,
  })
}

export const handleStatus: RouteHandler = (_req, res, _url, _pathname, _sessionId, _state, api) => {
  // 启停状态 + 会话自动展开 GIS 地图信号：客户端（GisSurface / 设置卡片）轮询用；关闭时也常驻可用。 / Enabled state + session auto-open GIS map signal: polled by the client (GisSurface / settings card); still available while disabled.
  const activateGis: Record<string, number> = {}
  for (const [k, v] of api.activateGisSessions.entries()) activateGis[k] = v
  json(res, { enabled: isPluginEnabled(), activateGis })
}

export const handlePluginConfig: RouteHandler = (req, res, _url, _pathname, _sessionId, _state, api) => {
  // 启停开关：写内存 + 持久化（~/.dsh/webgis-enabled.json），立即生效。 / Enable/disable toggle: update memory + persist (~/.dsh/webgis-enabled.json), effective immediately.
  return void (async () => {
    try {
      const raw = await readBody(req, 4 * 1024)
      const data = JSON.parse(raw) as { enabled?: unknown }
      const next = data.enabled === true
      setPluginEnabled(next)
      await savePluginEnabled(next).catch((err: unknown) => {
        api.ctx.logger.warn('[webgis] 启停配置持久化失败: %s', err instanceof Error ? err.message : String(err))
      })
      json(res, { ok: true, enabled: next })
    } catch (err) {
      return void jsonError(res, 400, err instanceof Error ? err.message : '请求体无效')
    }
  })()
}

export const handleDataset: RouteHandler = (_req, res, _url, _pathname, _sessionId, state) => {
  if (!state.dataset) return void notFound(res, 'no dataset loaded')
  json(res, state.dataset.geojson)
}

export const handleGisResult: RouteHandler = (_req, res, url, _pathname, _sessionId, state) => {
  // 客户端按 rev 变更拉取某个结果图层的全量 GeoJSON。 / The client fetches the full GeoJSON of one result layer when its rev changes.
  const id = url.searchParams.get('id') ?? ''
  const layer = state.layers.find((l) => l.id === id)
  if (!layer) return void notFound(res, 'unknown gis layer')
  // 定义查询：deck 特效 / 平面热力 / 蜂窝热力 / deck 原始点回退都从本接口取数，只返回匹配要素。 / Definition query: deck effects / planar heatmap / hex heatmap / deck raw-point fallback all fetch from this endpoint, returning only matching features.
  // 每个要素带 __i（在 layer.geojson.features 里的原始行号）：客户端按行号高亮、定位选中项时据此回查， / Each feature carries __i (its original row index in layer.geojson.features): the client uses it to highlight by row and look up selected items,
  // 过滤后的数组下标不再等于行号。未设置定义查询时原样返回整层。 / since the index in the filtered array no longer equals the row number. The whole layer is returned as-is when no definition query is set.
  const whereAst = parseLayerWhere(layer.where)
  if (whereAst === undefined) return void json(res, layer.geojson)
  if (whereAst === null) {
    console.warn('[webgis] 定义查询解析失败，返回全集:', layer.where)
    return void json(res, layer.geojson)
  }
  const source = layer.geojson.features as Feature[]
  const features: Feature[] = []
  for (let i = 0; i < source.length; i++) {
    const f = source[i]!
    if (!evaluateWhereExpr(whereAst, f.properties as Record<string, unknown> | null | undefined)) continue
    features.push({ ...f, properties: { ...(f.properties ?? {}), [LAYER_RENDER_ROW_KEY]: i } })
  }
  json(res, { ...layer.geojson, features } as unknown as GeoJson)
}

/** 属性表单页可取的最大行数（防一次响应过大）。 / Max rows retrievable per page in the attribute table (guards against oversized responses). */
const ATTR_PAGE_MAX = 500

export const handleLayerAttrs: RouteHandler = (_req, res, url, _pathname, _sessionId, state) => {
  // 属性抽屉分页取数：按 offset/limit 只返回一页属性行 + 全部列并集。 / Attribute drawer pagination: returns only one page of attribute rows plus the union of all columns, via offset/limit.
  // 不再走 gis-result 整层 GeoJSON——几万行图层整层序列化 + 客户端 JSON.parse 会卡 3~5s， / It no longer goes through gis-result's full-layer GeoJSON: serializing a layer with tens of thousands of rows plus the client's JSON.parse would stall for 3–5s,
  // 而表格其实每屏只看 ~200 行。数据在宿主内存里就是 features 数组，切片零成本。 / while the table actually only shows ~200 rows per screen. The data is already a features array in host memory, so slicing is free.
  const id = url.searchParams.get('id') ?? ''
  const layer = state.layers.find((l) => l.id === id)
  if (!layer) return void notFound(res, 'unknown gis layer')
  if (layer.mode === 'tile') return void jsonError(res, 400, '瓦片图层不支持属性表')
  // 定义查询过滤：仅匹配要素参与属性表 / Definition-query filtering: only matching features participate in the attribute table
  const { filtered: feats, total, whereError } = filterFeaturesByWhere(
    (layer.geojson?.features ?? []) as Feature[], layer.where,
  )
  // rows=0,1,2：按行号集合取整行（聚合气泡点击弹窗用；行号 = layer.geojson.features 下标， / rows=0,1,2: fetch whole rows by a set of row indices (used by the cluster-bubble click popup; row index = index in layer.geojson.features,
  // 成员来自渲染轻量数据、已过定义查询过滤，这里不再重复过滤）。上限一页 500 行。 / members come from render-light data and have already passed definition-query filtering, so they are not filtered again here). Capped at 500 rows per page.
  const rowsParam = url.searchParams.get('rows')
  if (rowsParam) {
    const allFeats = (layer.geojson?.features ?? []) as Feature[]
    const idxs: number[] = []
    for (const part of rowsParam.split(',')) {
      const n = Number(part)
      if (Number.isInteger(n) && n >= 0 && n < allFeats.length) idxs.push(n)
    }
    const picked = idxs.slice(0, ATTR_PAGE_MAX)
    const rows: Array<Record<string, unknown>> = []
    const keys = new Set<string>()
    for (const i of picked) {
      const p = allFeats[i]!.properties ?? {}
      rows.push(p)
      for (const k of Object.keys(p)) keys.add(k)
    }
    return void json(res, { total: idxs.length, keys: [...keys], rows })
  }
  const offsetRaw = Number(url.searchParams.get('offset'))
  const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.floor(offsetRaw) : 0
  const limitRaw = Number(url.searchParams.get('limit'))
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(ATTR_PAGE_MAX, Math.floor(limitRaw)) : 200
  // 列并集跨页稳定：每页都扫一遍 keys（几万行 JS 对象取键 <10ms）；行数才是主要负载，只切一页返回。 / Column union is stable across pages: keys are scanned on every page (reading keys from tens of thousands of JS objects takes <10ms); rows are the real payload, so only one page is sliced and returned.
  const keys = new Set<string>()
  for (const f of feats) {
    const p = f.properties
    if (!p) continue
    for (const k of Object.keys(p)) keys.add(k)
  }
  const rows = feats.slice(offset, offset + limit).map((f) => f.properties ?? {})
  json(res, { total, offset, limit, keys: [...keys], rows, ...(whereError ? { whereError } : {}) })
}

/** 渲染轻量 GeoJSON 里每个要素带的稳定行号属性名（指向 layer.geojson.features 数组下标）。 / Property name of the stable row number carried by each feature in render-light GeoJSON (index into the layer.geojson.features array). */
export const LAYER_RENDER_ROW_KEY = '__i'

/** 渲染轻量 GeoJSON 里标记所属图层 id 的属性名（客户端点击据此调 /webgis/layer-row）。 / Property name marking the owning layer id in render-light GeoJSON (the client uses it to call /webgis/layer-row on click). */
export const LAYER_RENDER_ID_KEY = '__layer'

export const handleLayerRender: RouteHandler = (_req, res, url, _pathname, _sessionId, state) => {
  // maplibre 显示的「渲染版」GeoJSON：只带几何 + 稳定行号 __i + 图层标记 __layer，**不带其余属性**； / "Render-version" GeoJSON shown by maplibre: geometry + stable row number __i + layer marker __layer only, **without other properties**;
  // 按需投影 1~N 个轻量字段：?labelField=<col>、?fields=a,b,c，以及当前图层已启用的分级色彩字段与图表符号字段。 / projects 1–N lightweight fields on demand: ?labelField=<col>, ?fields=a,b,c, plus the graduation-color and chart-symbol fields enabled on the current layer.
  const id = url.searchParams.get('id') ?? ''
  const layer = state.layers.find((l) => l.id === id)
  if (!layer) return void notFound(res, 'unknown gis layer')
  if (layer.mode === 'tile') return void jsonError(res, 400, '瓦片图层不提供 GeoJSON 渲染数据接口')

  const projFields = new Set<string>()
  const addField = (raw: string | undefined): void => {
    const f = (raw ?? '').trim()
    if (f && f.length <= 128 && !f.startsWith('__')) projFields.add(f)
  }
  addField(url.searchParams.get('labelField') ?? undefined)
  const fieldsParam = url.searchParams.get('fields') ?? ''
  if (fieldsParam) {
    for (const part of fieldsParam.split(',')) addField(part)
  }
  if (layer.thematic?.field) addField(layer.thematic.field)
  if (layer.chartSymbol?.enabled) {
    for (const item of layer.chartSymbol.fields) addField(item.field)
  }
  const fieldList = [...projFields]

  // 定义查询过滤：仅匹配要素参与渲染；保留原始行号（__i）以供属性回查。 / Definition-query filtering: only matching features participate in rendering; original row number (__i) is kept for attribute lookups.
  const allFeats = (layer.geojson?.features ?? []) as Feature[]
  let whereAst: ReturnType<typeof parseWhereExpr> | null = null
  if (layer.where && layer.where.trim()) {
    try { whereAst = parseWhereExpr(layer.where) } catch { whereAst = null }
  }
  // 构建 [要素, 原始下标] 列表；有定义查询时仅保留匹配要素。 / Build a [feature, original index] list; with a definition query, keep only matching features.
  const indexedFeats: Array<{ feat: Feature; idx: number }> = []
  for (let i = 0; i < allFeats.length; i++) {
    const f = allFeats[i]!
    if (!whereAst || evaluateWhereExpr(whereAst, f.properties as Record<string, unknown> | null | undefined)) {
      indexedFeats.push({ feat: f, idx: i })
    }
  }
  const out = {
    type: 'FeatureCollection',
    features: indexedFeats.map(({ feat: f, idx: i }) => {
      const props: Record<string, unknown> = { [LAYER_RENDER_ROW_KEY]: i, [LAYER_RENDER_ID_KEY]: id }
      if (fieldList.length > 0 && f.properties) {
        for (const col of fieldList) {
          if (!Object.prototype.hasOwnProperty.call(f.properties, col)) continue
          const val = f.properties[col]
          if (val == null || val === '') continue
          if (typeof val === 'number' || typeof val === 'string' || typeof val === 'boolean') {
            props[col] = val
          } else {
            props[col] = String(val)
          }
        }
      }
      return {
        type: 'Feature',
        geometry: f.geometry,
        properties: props,
      }
    }),
  }
  json(res, out)
}

export const handleLayerRow: RouteHandler = (_req, res, url, _pathname, _sessionId, state) => {
  // 按行号取整行属性（与 arrow-rid 同思路，面向 maplibre 渲染轻量图层）。row = layer.geojson.features 下标。 / Fetch a whole row's attributes by row number (same idea as arrow-rid, for maplibre render-light layers). row = index into layer.geojson.features.
  const id = url.searchParams.get('id') ?? ''
  const rowRaw = Number(url.searchParams.get('row'))
  const layer = state.layers.find((l) => l.id === id)
  if (!layer) return void notFound(res, 'unknown gis layer')
  const feats = (layer.geojson?.features ?? []) as Array<{ properties?: Record<string, unknown> }>
  if (!Number.isInteger(rowRaw) || rowRaw < 0 || rowRaw >= feats.length) {
    return void jsonError(res, 400, `行号非法（0 ≤ row < ${feats.length}）`)
  }
  json(res, { ok: true, id, name: layer.name, attrs: feats[rowRaw]?.properties ?? {} })
}

export const handleArrow: RouteHandler = (req, res, url, _pathname, sessionId, state) => {
  // 大文件点图层 → GeoArrow IPC 二进制（deck.gl 原始点渲染的传输路径；只有带 duckTable 的图层有）。 / Large point layers → GeoArrow IPC binary (the transport path for deck.gl raw-point rendering; only layers with a duckTable have it).
  // duckCoords 点层：engine 按 chunk 列式读取 → interleaved Point 表（免 spatial、免百万 JS 行对象）； / duckCoords point layers: the engine reads columns by chunk → interleaved Point table (no spatial extension, no millions of JS row objects);
  // duckGeom 线/面：ST_AsWKB → objex-utils。 / duckGeom line/polygon: ST_AsWKB → objex-utils.
  // 视口裁剪（高 zoom）：客户端带 bbox=west,south,east,north 时，先按视野过滤再取 max cap—— / Viewport clipping (high zoom): when the client sends bbox=west,south,east,north, filter by view first and then apply the max cap —
  // 高 zoom 不再无差别抽全表（60 万），只拉「当前视野内」再套上限抽样（见 arrowViewportWhere）。 / at high zoom it no longer samples the whole table (600k) indiscriminately, but pulls only "within the current view" and then applies the cap (see arrowViewportWhere).
  return void (async () => {
    try {
      const id = url.searchParams.get('id') ?? ''
      const layer = state.layers.find((l) => l.id === id)
      if (!layer) return void notFound(res, 'unknown gis layer')
      if (!layer.duckTable) return void jsonError(res, 400, '该图层无 Arrow 数据，请走 /webgis/gis-result')
      const engine = getDuckDb()
      // 缩放分级密度：客户端按 zoom 传 max（目标条数），低缩放抽样显示、放大逐级加密度、高缩放全量； / Zoom-tiered density: the client sends max (target row count) by zoom; low zoom shows a sample, zooming in adds density tier by tier, high zoom shows all;
      // 点(duckCoords)/线/面(duckGeom) 共用。带 bbox 时 max 表示「视野内 cap」。 / shared by points (duckCoords) and lines/polygons (duckGeom). With bbox, max means "cap within view".
      const maxRaw = Number(url.searchParams.get('max'))
      const max = Number.isFinite(maxRaw) && maxRaw > 0 ? Math.floor(maxRaw) : 0
      // 视口裁剪参数：bbox=west,south,east,north。缺省 = 旧全量/抽样行为；非法给 400。 / Viewport-clipping parameter: bbox=west,south,east,north. Omitted = previous full/sample behavior; invalid = 400.
      const bboxInfo = parseArrowBbox(url.searchParams.get('bbox'))
      if (bboxInfo && 'error' in bboxInfo) return void jsonError(res, 400, bboxInfo.error)
      const bbox = bboxInfo ? bboxInfo.bbox : null
      // 分档 IPC 缓存（0=全量）：会话+图层+档位维度——同档秒回、抽样稳定，且不同会话的同名图层不串数据。 / Tiered IPC cache (0 = full): keyed by session + layer + tier — same tier returns instantly with stable sampling, and same-named layers in different sessions never mix data.
      // ⚠️ 带 bbox 的请求视野键难缓存，一律不读也不写缓存；缓存只在无 bbox 分档路径使用。 / ⚠️ Requests with bbox have hard-to-cache view keys, so they never read from or write to the cache; caching is used only on the bbox-less tiered path.
      // ⚠️ 有定义查询（layer.where）时也不缓存：WHERE 变化后缓存键不变会导致 stale 数据。 / ⚠️ Do not cache when a definition query (layer.where) exists either: the cache key stays the same after WHERE changes, which would serve stale data.
      const hasWhere = !!(layer.where && layer.where.trim())
      const sKey = sessionId ?? 'anon'
      let bytes = (bbox || hasWhere) ? undefined : arrowCacheGet(sKey, id, max)
      if (!bytes) {
        // ⚠️ 只拉几何坐标，不拉任何属性列：deck 原始点/线渲染 pickable=false，属性全无用。 / ⚠️ Fetch only geometry coordinates, no attribute columns: deck raw point/line rendering is pickable=false, so attributes are useless.
        // 早期用 SELECT * 把全部字符串属性（如 22 列 CSV 的 16 个字符串列）拉成 JS 对象， / Earlier versions used SELECT * and pulled every string attribute (e.g. 16 string columns of a 22-column CSV) into JS objects,
        // 1.68M 行 × 16 字符串列把宿主堆撑爆（FATAL ERROR: JavaScript heap out of memory）。 / and 1.68M rows × 16 string columns blew the host heap (FATAL ERROR: JavaScript heap out of memory).
        // 带 bbox：FROM 子查询先 WHERE 视野再抽样（filtered<cap 时 DuckDB 自然返回全部）； / With bbox: the FROM subquery filters by view before sampling (DuckDB naturally returns everything when filtered<cap);
        // 无 bbox：保持旧路径（全表 / 全表 USING SAMPLE）。 / without bbox: keep the old path (full table / full table USING SAMPLE).
        const duckTable = layer.duckTable // 已判非空；闭包内属性访问不保留 narrowing，先抽成 const / Already checked non-null; property access loses narrowing inside closures, so hoist it to a const
        // 定义查询（layer.where）编译为 DuckDB SQL WHERE 子句；与 bbox 视口过滤组合 AND。 / Definition query (layer.where) compiled to a DuckDB SQL WHERE clause; combined with the bbox viewport filter via AND.
        let defWhereSql: string | null = null
        if (layer.where && layer.where.trim()) {
          try {
            const ast = parseWhereExpr(layer.where)
            const desc = await engine.describe(duckTable)
            const allowed = new Set(desc.map((c) => c.name))
            defWhereSql = compileWhereToDuckSql(ast, allowed)
          } catch (e) {
            console.warn('[webgis] Arrow 定义查询编译失败，返回全集:', layer.where, e instanceof Error ? e.message : String(e))
          }
        }
        const arrowFrom = (where: string | null): string => {
          // 合并定义查询 WHERE 与 bbox 视口 WHERE / Combine the definition-query WHERE with the bbox viewport WHERE
          const combined = [defWhereSql, where].filter(Boolean).join(' AND ')
          const base = combined ? `(SELECT * FROM ${duckTable} WHERE ${combined}) __v` : duckTable
          return max > 0 ? `${base} USING SAMPLE ${max} ROWS` : base
        }
        if (layer.duckCoords) {
          const sel = `${quoteIdent(layer.duckCoords.lon)}, ${quoteIdent(layer.duckCoords.lat)}`
          const where = bbox ? arrowViewportWhere({ coords: layer.duckCoords }, bbox) : null
          const from = arrowFrom(where)
          // Node Neo 暂未提供 Arrow IPC 导出，engine.arrowIpc 当前返回 null；这里保留无 bbox 的 / Node Neo does not yet provide Arrow IPC export, so engine.arrowIpc currently returns null; the bbox-less
          // 快路径接口，待驱动补齐后可恢复。bbox 视野子集通常远小于全表，JS 行路径只取 lon/lat 两列。 / fast-path interface is kept here for when the driver catches up. A bbox view subset is usually far smaller than the full table, so the JS row path fetches only the lon/lat columns.
          if (!bbox) {
            const native = await engine.arrowIpc(`SELECT ${sel} FROM ${from}`)
            if (native) {
              const t = pointsToGeoArrowFromIpc(native, layer.duckCoords.lon, layer.duckCoords.lat)
              if (t) bytes = tableToIpc(t)
            }
          }
          if (!bytes) {
            // Node Neo 以约 2048 行 chunk 流式读取两列，直接写入 Float64Array；避免百万个 / Node Neo streams the two columns in chunks of ~2048 rows directly into a Float64Array, avoiding the allocation and GC of millions of
            // `{lon, lat}` 对象的分配与 GC。若驱动列式读取异常，再降级到既有行对象路径。 / `{lon, lat}` objects. If the driver's columnar read fails, fall back to the existing row-object path.
            try {
              const positions = await engine.readPointCoordinates(`SELECT ${sel} FROM ${from}`)
              bytes = tableToIpc(pointCoordinatesToGeoArrowTable(positions))
            } catch {
              const rows = await engine.run(`SELECT ${sel} FROM ${from}`)
              bytes = tableToIpc(pointsToGeoArrowTable(rows, layer.duckCoords.lon, layer.duckCoords.lat, []))
            }
          }
        } else if (layer.duckGeom) {
          if (!(await engine.ensureSpatial())) {
            return void jsonError(res, 500, '几何列 Arrow 需要 DuckDB spatial 扩展（首次需联网 INSTALL，之后本地缓存）')
          }
          const g = layer.duckGeom
          const where = bbox ? arrowViewportWhere({ geom: g }, bbox) : null
          const from = arrowFrom(where)
          // 只带几何 + 稳定行号 __rid（建表时 row_number 写入，DuckDB 无 rowid() 伪列）： / Carries only geometry + a stable row number __rid (written by row_number at table creation; DuckDB has no rowid() pseudo-column):
          // 点击命中行后按 __rid 回查整行属性（/webgis/arrow-rid）。不同 zoom 分档抽样子集不同， / after a click hits a row, look up the whole row's attributes by __rid (/webgis/arrow-rid). Sample subsets differ per zoom tier,
          // 坐标/索引都不稳定，__rid 才跨档稳定。 / so coordinates/indices are unstable; only __rid stays stable across tiers.
          const rows = await engine.run(
            `SELECT ST_AsWKB(${buildGeomExpr(g.column, g.format, g.sourceCrs)}) AS __wkb, ${DUCK_RID} FROM ${from}`,
          )
          const table = wkbRowsToGeoArrowTable(rows, '__wkb', [DUCK_RID])
          if (!table) {
            // 视野内无几何要素（bbox 空窗）：返回合法空 arrow（0 行 geoarrow.point），不 500—— / No geometry features in view (empty bbox window): return a valid empty arrow (0 rows, geoarrow.point), not a 500 —
            // 客户端拿空表渲染空、下一轮视野变化再拉；无 bbox 的全空图层仍报错（与旧行为一致）。 / the client renders an empty table and refetches when the view changes; a fully empty layer without bbox still errors (matching old behavior).
            if (bbox) bytes = tableToIpc(pointsToGeoArrowTable([], 'lon', 'lat', []))
            else return void jsonError(res, 500, '没有可编码的几何要素')
          } else {
            bytes = tableToIpc(table)
          }
        } else {
          return void jsonError(res, 400, '该图层无 Arrow 数据，请走 /webgis/gis-result')
        }
        if (!bbox && !hasWhere) arrowCacheSet(sKey, id, max, bytes)
      }
      res.writeHead(200, {
        'content-type': 'application/vnd.apache.arrow.stream',
        'cache-control': 'no-store',
      })
      res.end(bytes)
    } catch (err) {
      jsonError(res, 500, `Arrow 编码失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  })()
}

/**
 * 解析 /webgis/arrow 的 bbox=west,south,east,north：
 * - 缺省（null/空串）→ 返回 null（调用方走无 bbox 旧路径）；
 * - 非法（非 4 个有限数 / west>east / south>north）→ 返回 { error }（调用方给 400）。
 *
 * Parse bbox=west,south,east,north for /webgis/arrow:
 * - Omitted (null/empty string) → return null (caller uses the old bbox-less path);
 * - Invalid (not 4 finite numbers / west>east / south>north) → return { error } (caller responds 400).
 */
function parseArrowBbox(raw: string | null): { bbox: ArrowBbox } | { error: string } | null {
  if (!raw) return null
  const parts = raw.split(',')
  if (parts.length !== 4) return { error: 'bbox 参数需为 west,south,east,north 四个数值（逗号分隔）' }
  const nums = parts.map((x) => {
    const t = x.trim()
    return t === '' ? NaN : Number(t)
  })
  if (nums.some((v) => !Number.isFinite(v))) {
    return { error: 'bbox 参数需为四个数值（west,south,east,north）' }
  }
  const [west, south, east, north] = nums as [number, number, number, number]
  if (west > east) return { error: 'bbox 参数非法：west 需 ≤ east' }
  if (south > north) return { error: 'bbox 参数非法：south 需 ≤ north' }
  return { bbox: { west, south, east, north } }
}

export const handleArrowAttr: RouteHandler = (req, res, url, _pathname, _sessionId, state) => {
  // 原始点图层点击属性查询：arrow 只传坐标（防大图层爆内存），点击时按坐标查 duck 内存表那一行的全部属性。 / Attribute lookup on click for raw-point layers: arrow transports only coordinates (to avoid blowing memory on large layers); on click, all attributes are looked up in the duck in-memory table by coordinate.
  return void (async () => {
    try {
      const id = url.searchParams.get('id') ?? ''
      const lon = Number(url.searchParams.get('lon'))
      const lat = Number(url.searchParams.get('lat'))
      const layer = state.layers.find((l) => l.id === id)
      if (!layer) return void notFound(res, 'unknown gis layer')
      if (!layer.duckTable || !layer.duckCoords) {
        return void jsonError(res, 400, '该图层无坐标属性查询数据（仅 duckTable 点图层支持）')
      }
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) return void jsonError(res, 400, '坐标参数非法')
      const engine = getDuckDb()
      const qlon = quoteIdent(layer.duckCoords.lon)
      const qlat = quoteIdent(layer.duckCoords.lat)
      // 1) 精确匹配：箭头链路与查询读同一 duck 列，同一 DOUBLE 值，等值应命中。 / 1) Exact match: the arrow path and this query read the same duck column and the same DOUBLE value, so equality should match.
      //    lon/lat 已通过 Number.isFinite 校验，内联为数值字面量，避免动态列名与参数绑定混用。 /    lon/lat have passed Number.isFinite validation and are inlined as numeric literals, avoiding mixing dynamic column names with bound parameters.
      let rows = await engine.run(
        `SELECT * FROM ${layer.duckTable} WHERE ${qlon} = ${lon} AND ${qlat} = ${lat} LIMIT 1`,
      )
      // 2) 兜底：±1e-5 度（≈1m）最近邻，吸收子像素/浮点舍入差异。 / 2) Fallback: nearest neighbor within ±1e-5 degrees (≈1m), absorbing sub-pixel/float-rounding differences.
      if (rows.length === 0) {
        rows = await engine.run(
          `SELECT * FROM ${layer.duckTable} WHERE abs(${qlon} - ${lon}) < 1e-5 AND abs(${qlat} - ${lat}) < 1e-5 ORDER BY abs(${qlon} - ${lon}) + abs(${qlat} - ${lat}) LIMIT 1`,
        )
      }
      const row = rows[0]
      if (!row) {
        // 诊断：报告全表最近距离，区分「精度差」与「index 错位（坐标差很远）」。 / Diagnostic: report the nearest distance across the whole table to distinguish "precision difference" from "index mismatch (coordinates far apart)".
        const probe = await engine.run(`SELECT min(abs(${qlon} - ${lon}) + abs(${qlat} - ${lat})) AS d FROM ${layer.duckTable}`)
        const d = probe[0]?.d
        return void json(res, {
          ok: false,
          message: `未命中该坐标的要素（点击坐标 ${lon},${lat}，全表最近距离 ${d != null ? `${d}°` : '未知'}）`,
        })
      }
      const attrs: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(row)) {
        if (k === layer.duckCoords.lon || k === layer.duckCoords.lat || k === DUCK_RID) continue
        attrs[k] = normalizeValue(v)
      }
      const ridNum = Number(row[DUCK_RID])
      json(res, {
        ok: true,
        id,
        name: layer.name,
        attrs,
        ...(Number.isInteger(ridNum) && ridNum >= 0 ? { rid: ridNum } : {}),
      })
    } catch (err) {
      jsonError(res, 500, `坐标属性查询失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  })()
}

export const handleArrowRid: RouteHandler = (req, res, url, _pathname, _sessionId, state) => {
  // Arrow 几何列图层（点/线/面，duckGeom）点击属性查询：arrow 只带几何 + 稳定行号 rowid()， / Attribute lookup on click for Arrow geometry-column layers (point/line/polygon, duckGeom): arrow carries only geometry + the stable row-number rowid(),
  // 点击命中行的 __rid 回查整行属性（跨 zoom 分档稳定，不像坐标/索引会错位）。响应形状与 arrow-attr 一致。 / and a click looks up the whole row's attributes by __rid (stable across zoom tiers, unlike coordinates/indices which can shift). The response shape matches arrow-attr.
  return void (async () => {
    try {
      const id = url.searchParams.get('id') ?? ''
      const ridRaw = Number(url.searchParams.get('rid'))
      const layer = state.layers.find((l) => l.id === id)
      if (!layer) return void notFound(res, 'unknown gis layer')
      if (!layer.duckTable || !layer.duckGeom) {
        return void jsonError(res, 400, '该图层无行号属性查询数据（仅 duckGeom 几何列图层支持）')
      }
      if (!Number.isInteger(ridRaw)) return void jsonError(res, 400, 'rid 参数非法')
      const engine = getDuckDb()
      const g = layer.duckGeom
      // 同时取回该行几何（ST_AsGeoJSON，已归一到 4326）：客户端用它做「与 maplibre 图层一致」的点击高亮。 / Also fetch that row's geometry (ST_AsGeoJSON, already normalized to 4326): the client uses it for click highlighting consistent with the maplibre layer.
      let geomSql: string
      try {
        geomSql = `ST_AsGeoJSON(${buildGeomExpr(g.column, g.format, g.sourceCrs)}) AS __geometry`
      } catch {
        geomSql = `ST_AsGeoJSON(${quoteIdent(g.column)}) AS __geometry`
      }
      const rows = await engine.run(
        `SELECT ${geomSql}, * FROM ${layer.duckTable} WHERE ${DUCK_RID} = ${ridRaw} LIMIT 1`,
      )
      const row = rows[0]
      if (!row) return void json(res, { ok: false, message: `未命中行号 ${ridRaw}（图层数据可能已变更）` })
      const attrs: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(row)) {
        // 跳过几何列、保留行号列与内部取回的几何串（几何/内部列不进属性浮窗） / Skip the geometry column, keep the row-number column and the internally fetched geometry string (geometry/internal columns do not enter the attribute popup)
        if (k === g.column || k === DUCK_RID || k === '__geometry') continue
        attrs[k] = normalizeValue(v)
      }
      let geometry: unknown = null
      const rawGeom = row.__geometry
      if (typeof rawGeom === 'string' && rawGeom) {
        try { geometry = JSON.parse(rawGeom) } catch { geometry = null }
      }
      json(res, { ok: true, id, name: layer.name, attrs, ...(geometry ? { geometry } : {}) })
    } catch (err) {
      jsonError(res, 500, `行号属性查询失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  })()
}
