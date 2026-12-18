/**
 * 矢量地理处理：图层注册表模型 + Turf 操作封装。
 *
 * 纯函数、无 DSH/ctx 依赖，便于 node 单测。
 * 图层注册表是 source-agnostic 的：基础数据集、Turf 结果、（未来的）PostGIS 查询结果
 * 都走同一条「产出 FeatureCollection → 注册 → 上图」管道，这里只定义模型与操作。
 *
 * Turf v7 注意点：
 * - intersect/difference 是单要素成对函数 → 叠加类操作先对每侧 union 成一个要素再算；
 * - centroid(fc) 是整集合一个点 → 质心要逐要素调用；
 * - buffer/convex/union 可能返回 null（空/退化输入）→ 归一化为空 FeatureCollection；
 * - simplify 容差是坐标度数（WGS84），非米；
 * - dissolve 不用 @turf/dissolve（仅面、慢、字段缺失会抛错），手写 groupBy + union。
 *
 * Vector geoprocessing: layer-registry model + Turf operation wrappers.
 * Pure functions with no DSH/ctx dependency, easy to unit-test in Node.
 * The layer registry is source-agnostic: base datasets, Turf results, and (future) PostGIS query results
 * all flow through the same "produce FeatureCollection -> register -> show on map" pipeline; only the model and operations are defined here.
 * Turf v7 caveats:
 * - intersect/difference are pairwise single-feature functions -> overlay operations union each side into one feature first;
 * - centroid(fc) returns a single point for the whole collection -> centroids must be computed per feature;
 * - buffer/convex/union may return null (empty/degenerate input) -> normalize to an empty FeatureCollection;
 * - simplify tolerance is in coordinate degrees (WGS84), not meters;
 * - dissolve does not use @turf/dissolve (polygons only, slow, throws on missing fields); it is hand-written with groupBy + union.
 */
import type { BBox, Feature, FeatureCollection, Geometry, MultiPolygon, Point, Polygon } from 'geojson'
import { DECK_EFFECT_MODES, pickRenderer } from './render-policy.js'
import type { ThematicSpec } from './thematic.js'
import {
  detectLabelFieldsFromProps, detectNumericFieldsFromProps,
  type ChartSymbolSpec, type LayerVisualStyle,
} from './map-style-presets.js'
import { MAX_REGULAR_GRID_CELLS } from './geo-limits.js'
import type { TileLayerSpec } from './tiles/types.js'
import type { FormatId } from './formats/types.js'
import { layerWherePredicate } from './where-expr.js'
import { AUTO_DETECT_MAX_FEATURES, coincidentStatsOf, DEFAULT_CLUSTER_TOLERANCE_M, isPurePointCollection } from './coincident-cluster.js'
import { bbox as turfBbox } from '@turf/bbox'
import { bboxPolygon as turfBboxPolygon } from '@turf/bbox-polygon'
import { buffer as turfBuffer } from '@turf/buffer'
import { centroid as turfCentroid } from '@turf/centroid'
import { convex as turfConvex } from '@turf/convex'
import { difference as turfDifference } from '@turf/difference'
import { flatten as turfFlatten } from '@turf/flatten'
import { convertLength, feature as makeFeature, featureCollection as fc, type Units } from '@turf/helpers'
import { intersect as turfIntersect } from '@turf/intersect'
import { toMercator, toWgs84 } from '@turf/projection'
import { simplify as turfSimplify } from '@turf/simplify'
import { squareGrid } from '@turf/square-grid'
import { union as turfUnion } from '@turf/union'
import { voronoi } from '@turf/voronoi'
import { booleanContains } from '@turf/boolean-contains'
import { booleanWithin } from '@turf/boolean-within'
import { booleanIntersects } from '@turf/boolean-intersects'
import { distance as turfDistance } from '@turf/distance'

/** 结果图层自动配色（按创建顺序轮转取色）。首个为默认橙红（用户可让 AI 指定任意颜色）。 / Automatic result-layer colors (cycled in creation order). The first is the default orange-red (users can ask the AI for any color). */
export const RESULT_COLORS = [
  '#f97316', '#ef4444', '#22c55e', '#f59e0b',
  '#8b5cf6', '#06b6d4', '#ec4899', '#84cc16',
] as const

/**
 * 图层的展示方式（纯渲染选择，不改动图层数据/几何）。
 * points=原始点；plane=平面热力图；hex=蜂窝热力图（maplibre 原生）；
 * arc=弧线图、trips=轨迹图、wall=围墙图、radial=辐射图、tile3d=3D Tiles（deck.gl 渲染）。
 *
 * Layer display mode (render-only choice; does not change layer data/geometry).
 * points=raw points; plane=flat heatmap; hex=hexagonal heatmap (native maplibre);
 * arc=arc diagram, trips=trajectory, wall=extrusion wall, radial=radial, tile3d=3D Tiles (rendered by deck.gl).
 */
export type DisplayMode = 'points' | 'plane' | 'hex' | 'arc' | 'trips' | 'wall' | 'radial' | 'tile3d' | 'raster' | 'tile'

/** 会话级在线栅格服务图层配置（WMS / WMTS / XYZ，按地图按需叠加）。 / Session-level online raster service layer config (WMS / WMTS / XYZ, overlaid per map on demand). */
export interface RasterLayerSpec {
  kind: 'xyz' | 'wmts' | 'wms'
  url: string
  tileSize?: number
  opacity?: number
}

/** 3D Tiles 图层配置（由 Tile3DLayer 懒 chunk 渲染）。 / 3D Tiles layer config (rendered lazily by the Tile3DLayer chunk). */
export interface Tile3DSpec {
  provider: 'url' | 'local' | 'cesium-ion' | 'google'
  /** HTTP(S) tileset.json URL、宿主机令牌化 /webgis/tiles3d/<token>/tileset.json 或 Cesium/Google URL。 / HTTP(S) tileset.json URL: either the host-tokenized /webgis/tiles3d/<token>/tileset.json or a Cesium/Google URL. */
  url: string
  /** Cesium Ion Asset ID（仅 provider === 'cesium-ion'）。 / Cesium Ion asset ID (only when provider === 'cesium-ion'). */
  ionAssetId?: number
  /** 原始本地路径（仅展示/去重用）。 / Original local path (for display / deduplication only). */
  sourcePath?: string
  /** 点云点径（像素，默认 2）。 / Point-cloud point size (pixels, default 2). */
  pointSize?: number
  /** 不透明度（0~1，默认 1）。 / Opacity (0-1, default 1). */
  opacity?: number
  /** 垂直高度偏移（米，默认 0）。 / Vertical height offset (meters, default 0). */
  zOffset?: number
}

/** deck.gl 出图的可选数值参数（radius=辐射半径米、height=围墙高度米、speed/trail=轨迹、width=线宽像素）。 / Optional numeric parameters for deck.gl rendering (radius=radial radius in meters, height=wall height in meters, speed/trail=trajectory, width=line width in pixels). */
export type ModeParams = Record<string, number>

/**
 * 「只吃几何」的算子入参。
 *
 * 收窄成这个类型是一道**类型层面的护栏**,不是洁癖:worker 里构造的载荷只有 `{ geojson }`
 * (层元数据不进 worker),若某个 op 悄悄读了 `layer.name` / `layer.bbox`,worker 里会拿到
 * `undefined` 并**静默算错** —— 而收窄之后 tsc 会立刻报错。
 *
 * 换句话说:让"不该发生的事"编译不过,而不是靠人记得。`GisLayer` 结构上满足本接口,
 * 所以主线程的调用点零改动。
 *
 * ⚠️ 只对**会进 worker 的算子**收窄。`opBBoxPolygon` 这类读 `layer.bbox` 的、以及永不进
 * worker 的算子保持 `GisLayer` —— 收窄它们不加安全性,只会扩大改动面。
 *
 * "Geometry-only" operator input.
 * Narrowing to this type is a **type-level guardrail**, not pedantry: the payload built in the worker contains only `{ geojson }` (layer metadata never
 * enters the worker), so if an op quietly reads `layer.name` / `layer.bbox` it would get `undefined` in the worker and **silently compute wrong
 * results** -- with this narrowing, tsc fails immediately instead.
 * In other words: make "things that should never happen" fail to compile instead of relying on people remembering. `GisLayer` structurally satisfies
 * this interface, so main-thread call sites need zero changes.
 * WARNING: only narrow operators that **enter the worker**. Operators that read `layer.bbox` such as `opBBoxPolygon`, and operators that never enter a
 * worker, keep `GisLayer` -- narrowing them adds no safety and only widens the diff.
 */
export interface GeoInput {
  geojson: FeatureCollection
}

/** 注册表里的一个图层（含全量几何）。source 区分数据来源，未来 PostGIS 结果也用 'postgis'。 / A layer in the registry (including full geometry). `source` distinguishes data origins; future PostGIS results will also use 'postgis'. */
export interface GisLayer extends GeoInput {
  id: string
  name: string
  geojson: FeatureCollection
  featureCount: number
  /** [west, south, east, north]；空图层为 null。 / [west, south, east, north]; null for an empty layer. */
  bbox: BBox | null
  visible: boolean
  color: string
  /** 每次变更 +1，客户端据此做变更检测（相同 rev 不重新拉取）。 / Incremented on every change; the client uses it for change detection (the same rev is not refetched). */
  rev: number
  source: string
  geometryTypes: string[]
  /** 是否用 supercluster 聚合渲染（仅点要素；客户端据此开 GeoJSONSource cluster）。 / Whether to render with supercluster aggregation (point features only; the client enables GeoJSONSource cluster accordingly). */
  cluster: boolean
  /**
   * 重合值（米）：「聚合显示」模式下两点间距不超过该值视为重合并成一个气泡。
   * 设置时聚合按重合值归并（放大不拆散、点击气泡看明细）；未设置而 cluster=true 则是
   * 按行数阈值开启的 supercluster 视口聚合。可在符号系统里二次调整。
   *
   * Coincidence tolerance (meters): in "aggregated display" mode, two points no farther apart than this are treated as coincident and merged into one
   * bubble.
   * When set, aggregation merges by coincidence tolerance (zooming in does not split them; click a bubble to see details); when unset with cluster=true,
   * it is row-count-threshold supercluster viewport aggregation. It can be adjusted again in the symbology panel.
   */
  clusterTolerance?: number
  /** 重合统计（按当前重合值与定义查询过滤后的要素计算；符号系统提示用）。 / Coincidence statistics (computed over features filtered by the current coincidence tolerance and definition query; used for symbology hints). */
  clusterStats?: { total: number; coincident: number }
  /** 展示方式；切换不 bump rev（纯展示变更）。 / Display mode; switching it does not bump rev (pure display change). */
  mode: DisplayMode
  /** deck.gl 出图的数值参数（radius/height/speed/trail/width）；缺省客户端按 bbox 自动推算。 / Numeric parameters for deck.gl rendering (radius/height/speed/trail/width); when absent the client derives them from the bbox. */
  modeParams?: ModeParams
  /** 点位大小（像素，maplibre circle-radius），缺省 5。 / Point size (pixels, maplibre circle-radius), default 5. */
  pointRadius?: number
  /** 外轮廓粗细（像素，点描边 + 面边界线宽），缺省点 1。 / Outline width (pixels, point stroke + polygon boundary width), default 1 for points. */
  pointStrokeWidth?: number
  /** 内填充颜色（覆盖 color 用于填充；点=圆点填充、面=多边形填充），缺省用 color。 / Inner fill color (overrides color for fills; point=circle fill, polygon=polygon fill); color is used when absent. */
  fillColor?: string
  /**
   * 专题配色（按字段上色）。设置后**覆盖** color/fillColor 的填充语义：每个要素按各自字段值取色。
   * 断点与颜色全在 host 算好（见 thematic.ts），客户端只做「值 → 颜色」的查表。
   * 与 mode/color 一样属纯展示变更，不改数据、不 bump rev。
   *
   * Thematic coloring (color by field). When set, it **overrides** the fill semantics of color/fillColor: each feature is colored by its own field value.
   * Breakpoints and colors are computed on the host (see thematic.ts); the client only does a "value -> color" lookup.
   * Like mode/color, it is a pure display change: no data change, no rev bump.
   */
  thematic?: ThematicSpec
  /** 地图样式配置（预设模板 / 边界 / 地名标签 / 填充透明度 / 描边宽度 / 自定义三色）；纯展示变更，不 bump rev。 / Map style config (preset templates / boundaries / place labels / fill opacity / stroke width / custom three-color palette); pure display change, no rev bump. */
  visualStyle?: LayerVisualStyle
  /** 叠加图表符号（饼形/条形，支持多数值字段、按总和缩放或固定、数值/百分比标注）；纯展示变更，不 bump rev。 / Overlay chart symbols (pie/bar; supports multiple numeric fields, scaling by total or fixed size, numeric/percentage labels); pure display change, no rev bump. */
  chartSymbol?: ChartSymbolSpec
  /** 探测到的可用作地名标注的属性列名列表（按字符串优先排序，供地图样式面板下拉切换）。 / Detected attribute column names usable for place labels (sorted with string columns first; offered in the map style panel dropdown). */
  labelFields?: string[]
  /** 探测到的数值属性列名列表（供分级色彩与图表符号选择字段）。 / Detected numeric attribute column names (for graduated colors and chart-symbol fields). */
  numericFields?: string[]
  /**
   * DuckDB 内存表名（source='csv' 的大文件图层）：建表时写入，供 `webgis_filter_layer` 等
   * 后续筛选工具直接跑 SQL；图层移除 / 清空时对应表被 DROP。仅 host 侧内部使用，不下发客户端。
   *
   * DuckDB in-memory table name (large-file layers with source='csv'): written when the table is created so later filter tools such as
   * `webgis_filter_layer` can run SQL directly; the table is DROPPED when the layer is removed / cleared. Host-internal only; never sent to the client.
   */
  duckTable?: string
  /** DuckDB 经纬度列名（与 duckTable 配套；筛选/统计工具据此构造 bbox/半径 SQL）。仅 host 内部，不下发。 / DuckDB lng/lat column names (paired with duckTable; filter/statistics tools use them to build bbox/radius SQL). Host-internal only; never sent down. */
  duckCoords?: { lon: string; lat: string }
  /** DuckDB 几何列句柄（与 duckTable 配套；几何路径图层才有：WKT/WKB/GEOMETRY 列自动上图）。仅 host 内部，不下发。 / DuckDB geometry-column handle (paired with duckTable; only for geometry-path layers, where WKT/WKB/GEOMETRY columns are mapped automatically). Host-internal only; never sent down. */
  duckGeom?: { column: string; format: 'geometry' | 'wkb' | 'wkt'; sourceCrs: string | null }
  /** 真实总行数（duckTable 图层 = 内存表行数；物化图层 = featureCount）。客户端图层面板据此显示抽样标注。 / True total row count (duckTable layers = in-memory table rows; materialized layers = featureCount). The client layer panel uses it to show the sampling annotation. */
  totalCount?: number
  /** 是否已全量物化（false = geojson 只是抽样，真数据在 duckTable/Arrow 路由）。 / Whether fully materialized (false = geojson is only a sample and the real data lives in duckTable / the Arrow route). */
  materialized: boolean
  /** 渲染引擎决策（makeResultLayer 按 pickRenderer 算好；user-choice 存为 maplibre，由工具层 need_confirm 承担询问）。 / Renderer decision (computed by makeResultLayer via pickRenderer; user-choice is stored as maplibre, with the tool layer's need_confirm handling the prompt). */
  renderer: 'maplibre' | 'deck'
  /** 数据形态：arrow=有 Arrow 二进制路由（大文件图层）；geojson=只有 GeoJSON。 / Data form: arrow = an Arrow binary route exists (large-file layers); geojson = only GeoJSON is available. */
  dataFormat: 'geojson' | 'arrow'
  /** 3D Tiles 渲染配置（仅 mode === 'tile3d' 时存在）。 / 3D Tiles render config (present only when mode === 'tile3d'). */
  tile3d?: Tile3DSpec
  /** 在线栅格服务图层配置（仅 mode === 'raster' 时存在）。 / Online raster service layer config (present only when mode === 'raster'). */
  raster?: RasterLayerSpec
  /** 所属图层分组 id（可选；单层分组文件夹，随 .rgis 持久化在 metadata.dsh.layerGroups）。 / Owning layer-group id (optional; single-layer group folder, persisted with .rgis under metadata.dsh.layerGroups). */
  groupId?: string
  /** 是否可选（参与点击查询/框选）；缺省 true。关闭后该图层不响应点击拾取与框选。 / Whether selectable (participates in click queries / box selection); default true. When disabled, the layer ignores click picking and box selection. */
  selectable?: boolean
  /** 是否在出图图例中显示；缺省 true。关闭后该图层不出现在图例列表。 / Whether shown in the export legend; default true. When disabled, the layer does not appear in the legend list. */
  showLegend?: boolean
  /** 可见范围（maplibre minzoom/maxzoom）；缺省无限制。 / Visibility range (maplibre minzoom/maxzoom); unlimited when absent. */
  zoomRange?: { min?: number; max?: number }
  /** 定义查询（SQL WHERE 表达式）；设置后仅匹配要素参与渲染、属性表与统计。 / Definition query (SQL WHERE expression); when set, only matching features participate in rendering, the attribute table, and statistics. */
  where?: string
  /** 矢量层整体不透明度（0.05~1，缺省 1）；与 visualStyle.fillOpacity 相乘后生效。 / Overall vector-layer opacity (0.05-1, default 1); applied multiplied with visualStyle.fillOpacity. */
  opacity?: number
  /**
   * 可重新加载的数据来源（目前只有数据库源图层）。记录后可在图层属性里按新的查询条件重新查询数据源，
   * 得到该条件下的完整数据（加载时超过行数上限被截断的部分也能取回）。
   * 只记数据源编号，不记连接地址和账号密码：凭据在本机由 DSH 的数据库源配置解析。
   *
   * Reloadable data source (currently only database-source layers). Once recorded, layer properties can re-query the data source with a new query
   * condition to get the complete data for that condition (including rows truncated by the row limit on load).
   * Only the data-source id is stored, never the connection address or credentials: credentials are resolved locally from DSH's database-source config.
   */
  reload?: LayerReloadSource
  /** 按宿主机路径加载本地文件时的文件路径（仅用于在图层属性里指明加载路径）。 / File path when loading a local file from a host path (used only to show the load path in layer properties). */
  sourcePath?: string
  /** 本地离线瓦片图层配置（仅 mode === 'tile' 时存在：MBTiles / PMTiles）。 / Local offline tile layer spec (present only when mode === 'tile': MBTiles / PMTiles). */
  tile?: TileLayerSpec
  /** 多图层文件来源分组（同一 GPKG/GPX/TopoJSON 等加载出的多层共享）。 / Source group for multi-layer files (shared by layers loaded from one GPKG/GPX/TopoJSON etc.). */
  sourceGroup?: { id: string; fileName: string; format: FormatId }
}

/** 数据库源图层的重载来源：按 sourceId 在本机数据库源配置里找到连接方式。 / Reload source of a database-source layer: resolves the connection via sourceId in the local database-source config. */
export interface LayerReloadSource {
  kind: 'db'
  /** 数据源编号（对应插件设置里的数据库源）。 / Data-source id (corresponds to a database source in plugin settings). */
  sourceId: string
  /** 表的全名（含模式）。 / Fully qualified table name (including schema). */
  table: string
  /** 指定的几何字段；未指定时由加载逻辑自动选择。 / Explicit geometry field; when unset, the loader selects one automatically. */
  geometryColumn?: string
  /** 坐标系覆盖（SRID）。 / CRS override (SRID). */
  sridOverride?: number
}

/** 下发给客户端的轻量摘要（不含 geojson，避免 1s 轮询传全量数据）。 / Lightweight summary sent to the client (no geojson, so the 1s polling does not transfer full data). */
export interface LayerSummary {
  id: string
  name: string
  featureCount: number
  bbox: BBox | null
  visible: boolean
  color: string
  rev: number
  source: string
  geometryTypes: string[]
  cluster: boolean
  clusterTolerance?: number
  clusterStats?: { total: number; coincident: number }
  mode: DisplayMode
  modeParams?: ModeParams
  pointRadius?: number
  pointStrokeWidth?: number
  fillColor?: string
  thematic?: ThematicSpec
  visualStyle?: LayerVisualStyle
  chartSymbol?: ChartSymbolSpec
  labelFields?: string[]
  numericFields?: string[]
  totalCount?: number
  materialized: boolean
  renderer: 'maplibre' | 'deck'
  dataFormat: 'geojson' | 'arrow'
  tile3d?: Tile3DSpec
  raster?: RasterLayerSpec
  groupId?: string
  selectable?: boolean
  showLegend?: boolean
  zoomRange?: { min?: number; max?: number }
  where?: string
  /** 查询条件过滤后的要素数（仅有查询条件且统计完成时下发）。 / Feature count after the query-condition filter (sent only when a query condition exists and counting has finished). */
  filteredCount?: number
  opacity?: number
  /** 本地离线瓦片图层（mode === 'tile'；sublayers.fields 在摘要中截断 ≤20）。 / Offline tile layer (mode === 'tile'; sublayers.fields truncated to <= 20 in the summary). */
  tile?: TileLayerSpec
  sourceGroup?: { id: string; fileName: string; format: FormatId }
}

const EMPTY_FC: FeatureCollection = fc([])

/**
 * 【背景】Turf 的 polygon union 等拓扑计算是同步的，**无法被 AbortSignal 或工具 timeout 抢占**。
 * 道路等线状要素经过缓冲后会形成大量、且高度相交的面；把它们一次性交给 union 会长期阻塞
 * Node 事件循环，进而使停止请求与服务关闭都得不到处理 —— 这是当初加 worker 隔离的动机。
 *
 * 【这里曾经有什么】本节原先写着「故意采用保守的预检上限」，但那段预检**早已不存在**
 * （全文件 grep 无任何上限常量或检查代码）。注释比代码活得久，会误导后来者以为这条路已被保护。
 *
 * 【上限现在在哪】分两处，别搞混：
 * - **防崩的硬上限** → `geo-limits.ts`（如 `MAX_REGULAR_GRID_CELLS`、`MAX_GRID_CELLS`），
 *   在算子内部与工具派发前两头检查。
 * - **决定要不要隔离执行的性能门控** → `geo-job-policy.ts`。
 * 上面这些算子本身**没有**规模预检 —— 它们靠 worker 隔离 + 时限兜底，而不是靠拒绝输入。
 * 不能把 `timeoutMs` 当成同步 Turf 计算的取消机制：唯一真能停活的手段是 `worker.terminate()`。
 *
 * [Background] Turf's polygon union and similar topology operations are synchronous and **cannot be preempted by AbortSignal or a tool timeout**.
 * Linear features such as roads form many highly overlapping polygons after buffering; handing them all to union at once blocks the Node event loop for
 * a long time, so even stop requests and service shutdown go unhandled -- this was the motivation for worker isolation.
 * [What used to be here] This section previously claimed a deliberately conservative pre-check limit, but that pre-check **no longer exists** (a
 * whole-file grep finds no limit constant or check). Comments outlive code and mislead newcomers into thinking this path is protected.
 * [Where the limits are now] In two places, do not confuse them:
 * - **Hard crash-prevention limits** -> `geo-limits.ts` (e.g., `MAX_REGULAR_GRID_CELLS`, `MAX_GRID_CELLS`), checked both inside the operators and before
 * tool dispatch.
 * - **Performance gating that decides whether to isolate execution** -> `geo-job-policy.ts`.
 * These operators themselves have **no** size pre-check -- they rely on worker isolation plus a time limit, not on rejecting input.
 * Do not treat `timeoutMs` as a cancellation mechanism for synchronous Turf computation: the only way to truly stop the work is `worker.terminate()`.
 */

const GEOM_TYPES = new Set([
  'Point', 'MultiPoint', 'LineString', 'MultiLineString',
  'Polygon', 'MultiPolygon', 'GeometryCollection',
])

/** 把任意 GeoJSON 输入归一化为 FeatureCollection；非法输入抛错。 / Normalizes any GeoJSON input to a FeatureCollection; throws on invalid input. */
export function normalizeFC(input: unknown): FeatureCollection {
  if (input && typeof input === 'object') {
    const g = input as { type?: unknown; features?: unknown; geometry?: unknown }
    if (g.type === 'FeatureCollection' && Array.isArray(g.features)) {
      return { type: 'FeatureCollection', features: g.features as Feature[] }
    }
    if (g.type === 'Feature') {
      return fc([g as unknown as Feature])
    }
    // 裸 Geometry：有 type 且没有 geometry 字段（Geometry 对象自带 type/coordinates）。 / Raw Geometry: has type and no geometry field (Geometry objects carry type/coordinates themselves).
    if (typeof g.type === 'string' && GEOM_TYPES.has(g.type)) {
      return fc([makeFeature(g as unknown as Geometry)])
    }
  }
  throw new Error('输入不是合法的 GeoJSON（FeatureCollection / Feature / Geometry）')
}

/** 丢弃 null/缺失几何与非 Feature 的要素。 / Drops null/missing geometries and non-Feature entries. */
export function cleanFeatureCollection(fcIn: FeatureCollection): FeatureCollection {
  return fc(
    fcIn.features.filter(
      (f) => f != null && f.type === 'Feature' && f.geometry != null && typeof f.geometry.type === 'string',
    ),
  )
}

/** 图层 bbox；空/退化输入返回 null（turf.bbox 对空集合会返回 Infinity）。 / Layer bbox; null for empty/degenerate input (turf.bbox returns Infinity for an empty collection). */
export function bboxOf(fcIn: FeatureCollection): BBox | null {
  const clean = cleanFeatureCollection(fcIn)
  if (clean.features.length === 0) return null
  const b = turfBbox(clean)
  if (!Number.isFinite(b[0]) || !Number.isFinite(b[1])) return null
  return [b[0], b[1], b[2], b[3]]
}

/** 图层内出现的几何类型（去重）。 / Distinct geometry types present in the layer. */
export function geometryTypesOf(fcIn: FeatureCollection): string[] {
  const set = new Set<string>()
  for (const f of fcIn.features) {
    if (f?.geometry?.type) set.add(f.geometry.type)
  }
  return [...set]
}

/** 构造一个已计算好汇总字段的图层。geojson 会先过 clean+normalize。 / Builds a layer with its summary fields already computed. geojson is first cleaned and normalized. */
export function makeResultLayer(opts: {
  id: string
  name: string
  geojson: unknown
  source: string
  color?: string
  rev?: number
  cluster?: boolean
  mode?: DisplayMode
  modeParams?: ModeParams
  duckTable?: string
  duckCoords?: { lon: string; lat: string }
  duckGeom?: { column: string; format: 'geometry' | 'wkb' | 'wkt'; sourceCrs: string | null }
  totalCount?: number
  materialized?: boolean
  /** duck 表全量几何族（point/line/polygon）。多族时禁 Arrow——Arrow 只能编单族，会静默丢族。 / Full geometry families of the duck table (point/line/polygon). Multiple families disable Arrow -- Arrow can encode only one family and would silently drop the others. */
  families?: string[]
  /** 全量数据集真实 bbox（[w,s,e,n]，duck 大图层由灌表后全表聚合算得）。
   *  缺省回退 geojson（抽样子集）bbox。duck 大图层的 geojson 只是显示抽样，
   *  其 bbox 必须代表完整数据，viewport 裁剪/工具消息/导出才不至于被抽样误导。
   *
   * True bbox of the full dataset ([w,s,e,n]; for large duck layers computed by aggregating the whole table after ingestion).
   * Falls back to the geojson (sample subset) bbox when absent. A large duck layer's geojson is only a display sample, but its bbox must represent the
   * complete data so viewport culling, tool messages, and export are not misled by the sample.
   */
  fullBbox?: BBox | null
  /** 可选渲染器偏好：大面/线图层（如 3 万+ 数据库多边形）可显式走 deck GPU 渲染，避开 MapLibre geojson-vt 瓶颈。 / Optional renderer preference: large polygon/line layers (e.g., 30k+ database polygons) can explicitly use deck GPU rendering to avoid MapLibre geojson-vt bottlenecks. */
  preferRenderer?: 'maplibre' | 'deck'
}): GisLayer {
  const geojson = cleanFeatureCollection(normalizeFC(opts.geojson))
  // 渲染路由：判断依据 = 真实行数（duckTable 图层传 totalCount=内存表行数，geojson 只是抽样），不能只看 featureCount。 / Rendering route: decided by actual row count (duckTable layers pass totalCount = in-memory table rows while geojson is only a sample), not by featureCount alone.
  const mode = opts.mode ?? 'points'
  const actualCount = opts.totalCount ?? geojson.features.length
  const materialized = opts.materialized ?? !opts.duckTable
  // 聚合显示默认策略：调用方未显式指定 cluster（行数阈值路径都会显式传 true/false）且为全量物化的 / Default aggregation policy: the caller did not explicitly specify cluster (row-count-threshold paths always pass true/false explicitly) and the layer is fully materialized
  // 纯点图层时检测重合点——存在重合（两点间距 ≤ 默认重合值 100 米）即默认开启「聚合显示」， / for pure point layers, detect coincident points -- if any exist (two points within the default 100m coincidence tolerance), enable "aggregated display" by default;
  // 重合值之后可在图层右键「符号系统」里调整。无重合、非纯点、非全量（geojson 只是抽样）则不聚合。 / the tolerance can later be adjusted in the layer context menu's "Symbology". No coincidence, not pure points, or not fully materialized (geojson is only a sample) means no aggregation.
  let cluster = opts.cluster ?? false
  let clusterTolerance: number | undefined
  let clusterStats: { total: number; coincident: number } | undefined
  if (opts.cluster === undefined
    && materialized
    && geojson.features.length > 0
    && geojson.features.length <= AUTO_DETECT_MAX_FEATURES
    && isPurePointCollection(geojson)) {
    const detected = coincidentStatsOf(geojson, DEFAULT_CLUSTER_TOLERANCE_M)
    if (detected && detected.coincident > 0) {
      cluster = true
      clusterTolerance = DEFAULT_CLUSTER_TOLERANCE_M
      clusterStats = { total: detected.total, coincident: detected.coincident }
    }
  }
  // 渲染决策一律按 geojson 语义判断（duckTable 图层也有 geojson 兜底，arrow 只是 >10 万点图层的配套传输， / Rendering decisions always use geojson semantics (duckTable layers also have geojson fallback; arrow is only the companion transport for >100k point layers,
  // 不是硬规则——否则 5~10 万应走 maplibre 聚合的图层也会被 dataFormat=arrow 顶成 deck）。 / not a hard rule -- otherwise 50k-100k layers that should use maplibre aggregation would be forced to deck by dataFormat=arrow).
  const rendered = pickRenderer({ mode, actualCount, materialized, dataFormat: 'geojson', needSupercluster: cluster })
  // user-choice（5万~10万）存为 maplibre（询问由工具层 need_confirm 承担）；deck 原始数据路径支持点/线/面 / user-choice (50k-100k) is stored as maplibre (the prompt is handled by the tool layer's need_confirm); the deck raw-data path supports point/line/polygon
  // （GeoArrow Scatterplot/Path/PolygonLayer）——几何类型在 deck 可渲染集合内的大图层放行，否则保持 maplibre。 / (GeoArrow Scatterplot/Path/PolygonLayer) -- large layers whose geometry types are inside deck's renderable set are allowed, otherwise maplibre is kept.
  // deck 特效模式（arc/trips/wall/radial）恒 deck。 / deck effect modes (arc/trips/wall/radial) always use deck.
  const geomKinds = new Set<string>()
  for (const f of geojson.features) {
    const t = f?.geometry?.type
    if (t) geomKinds.add(t)
  }
  const DECKABLE_GEOM = new Set(['Point', 'MultiPoint', 'LineString', 'MultiLineString', 'Polygon', 'MultiPolygon'])
  const deckableGeom = geomKinds.size > 0 && [...geomKinds].every((k) => DECKABLE_GEOM.has(k))
  const renderer: 'maplibre' | 'deck' = opts.preferRenderer === 'deck' && deckableGeom
    ? 'deck'
    : rendered === 'user-choice'
      ? 'maplibre'
      : rendered === 'deck' && (DECK_EFFECT_MODES.has(mode) || deckableGeom) ? 'deck' : 'maplibre'
  // 数据形态：走 deck 的图层（点/线/面，threads 已用 node 内置 shim 解决 bundle 加载）从 Arrow 路由取数， / Data form: layers rendered by deck (point/line/polygon; threads bundle loading is solved by the node builtin shim) fetch from the Arrow route,
  // 海量面按 zoom 分级走 arrow 二进制 + GeoArrowPolygonLayer（worker earcut）。其余一律 geojson。 / with massive polygons going through arrow binary + GeoArrowPolygonLayer by zoom tier (worker earcut). Everything else uses geojson.
  // 多几何族（families>1）禁 Arrow：arrow 路由只编码单族会静默丢其它族，回退 geojson 一族一层渲染。 / Multiple geometry families (families>1) disable Arrow: the arrow route encodes only a single family and would silently drop the others; fall back to one geojson layer per family.
  const multiFamily = !!opts.families && opts.families.length > 1
  const dataFormat: 'geojson' | 'arrow' = renderer === 'deck' && !!opts.duckTable && !multiFamily ? 'arrow' : 'geojson'
  const sampleProps = geojson.features.slice(0, 120).map((f) => f?.properties as Record<string, unknown> | null | undefined)
  const { fields: detectedLabelFields } = detectLabelFieldsFromProps(sampleProps, 60)
  const detectedNumericFields = detectNumericFieldsFromProps(sampleProps, 120)
  return {
    id: opts.id,
    name: opts.name,
    geojson,
    featureCount: geojson.features.length,
    // 有全量 bbox（duck 大图层）用全量；否则用 geojson bbox（物化图层 geojson=全量，两者一致）。 / Use the full bbox when available (large duck layers); otherwise use the geojson bbox (for materialized layers geojson is complete, so both agree).
    bbox: opts.fullBbox ?? bboxOf(geojson),
    visible: true,
    color: opts.color ?? RESULT_COLORS[0] ?? '#3b82f6',
    rev: opts.rev ?? 0,
    source: opts.source,
    geometryTypes: geometryTypesOf(geojson),
    cluster,
    ...(clusterTolerance !== undefined ? { clusterTolerance } : {}),
    ...(clusterStats !== undefined ? { clusterStats } : {}),
    mode,
    materialized,
    renderer,
    dataFormat,
    ...(detectedLabelFields.length > 0 ? { labelFields: detectedLabelFields } : {}),
    ...(detectedNumericFields.length > 0 ? { numericFields: detectedNumericFields } : {}),
    ...(opts.totalCount !== undefined ? { totalCount: opts.totalCount } : {}),
    ...(opts.modeParams ? { modeParams: opts.modeParams } : {}),
    ...(opts.duckTable ? { duckTable: opts.duckTable } : {}),
    ...(opts.duckCoords ? { duckCoords: opts.duckCoords } : {}),
    ...(opts.duckGeom ? { duckGeom: opts.duckGeom } : {}),
  }
}

/** 构造本地离线瓦片图层（mode='tile'，geojson 为空集合，bbox 取归档 bounds）。 / Build a local offline tile layer (mode='tile', empty geojson, bbox from archive bounds). */
export function makeTileLayer(opts: {
  id: string
  name: string
  tile: TileLayerSpec
  sourceGroup?: { id: string; fileName: string; format: FormatId }
  rev?: number
  visible?: boolean
}): GisLayer {
  const { tile } = opts
  const isVector = tile.tileKind === 'vector'
  const bounds = tile.bounds && tile.bounds.length === 4 && tile.bounds.every((n) => Number.isFinite(n))
    ? ([tile.bounds[0], tile.bounds[1], tile.bounds[2], tile.bounds[3]] as BBox)
    : null
  const firstColor = tile.sublayers?.find((s) => s.color)?.color ?? '#3b82f6'
  return {
    id: opts.id,
    name: opts.name,
    geojson: EMPTY_FC,
    featureCount: 0,
    bbox: bounds,
    visible: opts.visible ?? true,
    color: firstColor,
    rev: opts.rev ?? 0,
    source: `tile:${tile.provider}`,
    geometryTypes: [isVector ? 'VectorTile' : 'RasterTile'],
    cluster: false,
    mode: 'tile',
    materialized: true,
    renderer: 'maplibre',
    dataFormat: 'geojson',
    totalCount: 0,
    tile,
    ...(opts.sourceGroup ? { sourceGroup: opts.sourceGroup } : {}),
  }
}

/**
 * 查询条件过滤后的要素数缓存（按图层对象，键含图层版本、条件、本地要素数与总行数；任一变化即重新统计）。
 * 未物化的 DuckDB 大图层本地只有抽样，需在全表上异步统计：统计完成前不下发，完成后由下一次轮询带出。
 *
 * Cache of feature counts after query-condition filtering (keyed by layer object; the key includes layer rev, condition, local feature count, and total
 * rows -- any change triggers a recount).
 * Unmaterialized large DuckDB layers have only a local sample, so counting must run asynchronously over the whole table: nothing is sent until counting
 * finishes, and the next poll carries the result.
 */
const filteredCountCache = new WeakMap<GisLayer, { key: string; count?: number }>()

/** 未物化 DuckDB 图层的全表计数实现，由路由模块注入（避免本模块依赖 DuckDB 运行时）。 / Whole-table counting implementation for unmaterialized DuckDB layers, injected by the route module (so this module does not depend on the DuckDB runtime). */
let duckFilteredCounter: ((layer: GisLayer) => Promise<number | null>) | null = null

export function setDuckFilteredCounter(fn: (layer: GisLayer) => Promise<number | null>): void {
  duckFilteredCounter = fn
}

function refreshFilteredCount(layer: GisLayer): number | undefined {
  const predicate = layerWherePredicate(layer.where)
  if (!predicate) {
    filteredCountCache.delete(layer)
    return undefined
  }
  const key = `${layer.rev}|${layer.where ?? ''}|${layer.geojson?.features.length ?? 0}|${layer.totalCount ?? ''}|${layer.materialized}`
  const cached = filteredCountCache.get(layer)
  if (cached?.key === key) return cached.count
  const entry: { key: string; count?: number } = { key }
  filteredCountCache.set(layer, entry)
  const localCount = layer.geojson?.features.length ?? 0
  const sampled = layer.materialized === false && !!layer.duckTable && (layer.totalCount ?? 0) > localCount
  if (sampled) {
    void duckFilteredCounter?.(layer).then((n) => {
      if (filteredCountCache.get(layer) === entry && n != null) entry.count = n
    }).catch(() => {})
  } else {
    let count = 0
    for (const f of layer.geojson?.features ?? []) {
      if (predicate((f?.properties ?? null) as Record<string, unknown>)) count++
    }
    entry.count = count
  }
  return entry.count
}

/** 摘掉 geojson 得到下发给客户端的摘要（duckTable/duckCoords/duckGeom 是 host 内部句柄，不下发）。 / Strips geojson to produce the summary sent to the client (duckTable/duckCoords/duckGeom are host-internal handles and are not sent). */
export function summarize(layer: GisLayer): LayerSummary {
  const { geojson, duckTable: _duckTable, duckCoords: _duckCoords, duckGeom: _duckGeom, ...rest } = layer
  if (rest.tile) {
    const t = rest.tile
    const tile: TileLayerSpec = {
      ...t,
      ...(t.sublayers
        ? { sublayers: t.sublayers.map((sl) => ({ ...sl, ...(sl.fields ? { fields: sl.fields.slice(0, 20) } : {}) })) }
        : {}),
    }
    const filteredCount = refreshFilteredCount(layer)
    return { ...rest, tile, ...(filteredCount !== undefined ? { filteredCount } : {}) }
  }
  const filteredCount = refreshFilteredCount(layer)
  if ((!rest.labelFields || !rest.numericFields) && geojson?.features?.length) {
    const sampleProps = geojson.features.slice(0, 120).map((f) => f?.properties as Record<string, unknown> | null | undefined)
    const labelFields = rest.labelFields ?? detectLabelFieldsFromProps(sampleProps, 60).fields
    const numericFields = rest.numericFields ?? detectNumericFieldsFromProps(sampleProps, 120)
    return {
      ...rest,
      ...(filteredCount !== undefined ? { filteredCount } : {}),
      ...(labelFields.length > 0 ? { labelFields } : {}),
      ...(numericFields.length > 0 ? { numericFields } : {}),
    }
  }
  return filteredCount !== undefined ? { ...rest, filteredCount } : rest
}

/**
 * 图层名称去重：与已有图层同名时追加序号（「名称 1」「名称 2」…，从 1 开始递增）。
 * 待添加的名称本身带序号（如「名称 2」）时沿用同一主体继续递增（已有则得到「名称 3」）。
 *
 * Layer-name deduplication: append a sequence number when the name collides with an existing layer ("name 1", "name 2", ... starting at 1).
 * If the name being added already carries a number (e.g., "name 2"), keep the same base and continue incrementing (so an existing "name 3" is produced).
 */
export function uniqueLayerName(existing: Iterable<string>, name: string): string {
  const taken = new Set(existing)
  if (!taken.has(name)) return name
  const numbered = /^(.*) (\d+)$/.exec(name)
  const base = numbered && numbered[1]!.trim() ? numbered[1]! : name
  let n = numbered && numbered[1]!.trim() ? Number(numbered[2]) : 1
  while (taken.has(`${base} ${n}`)) n++
  return `${base} ${n}`
}

/** 把新图层追加到图层列表末尾；名称与已有图层重复时自动追加序号（见 uniqueLayerName）。 / Appends a new layer to the end of the layer list; automatically appends a sequence number when the name collides with an existing layer (see uniqueLayerName). */
export function appendLayer(layers: GisLayer[], layer: GisLayer): GisLayer[] {
  layer.name = uniqueLayerName(layers.map((l) => l.name), layer.name)
  return [...layers, layer]
}

export function resolveLayer(layers: GisLayer[], id: string | undefined): GisLayer | undefined {
  if (!id) return undefined
  return layers.find((l) => l.id === id)
}

/** 守卫：找到图层返回 GisLayer，否则返回错误消息字符串。 / Guard: returns the GisLayer when found, otherwise an error-message string. */
export function requireLayer(layers: GisLayer[], id: string | undefined): GisLayer | string {
  const layer = resolveLayer(layers, id)
  if (!layer) return `找不到图层 ${id}（先用 webgis_list_layers 查看可用图层 id）`
  return layer
}

/** 守卫：图层有要素则返回 null，否则返回错误消息。 / Guard: returns null when the layer has features, otherwise an error message. */
export function requireFeatures(layer: GisLayer): string | null {
  if (layer.featureCount === 0) return `图层 ${layer.id} 没有可处理的要素`
  return null
}

/** 守卫：仅面要素才允许（叠加/溶解类操作）。返回错误消息或 null。 / Guard: allows polygon features only (overlay/dissolve operations). Returns an error message or null. */
export function requirePolygonOnly(layer: GisLayer, opName: string): string | null {
  const types = layer.geometryTypes
  if (types.length === 0) return null
  if (types.some((t) => t !== 'Polygon' && t !== 'MultiPolygon')) {
    return `${opName} 仅支持面要素（Polygon/MultiPolygon），当前图层含 ${types.join('/')}`
  }
  return null
}

/** 守卫：仅点要素才允许（OD 矩阵/辐射类操作）。返回错误消息或 null。 / Guard: allows point features only (OD matrix/radial operations). Returns an error message or null. */
export function requirePointsOnly(layer: GisLayer, opName: string): string | null {
  const types = layer.geometryTypes
  if (types.length === 0) return null
  if (types.some((t) => t !== 'Point' && t !== 'MultiPoint')) {
    return `${opName} 仅支持点要素（Point/MultiPoint），当前图层含 ${types.join('/')}`
  }
  return null
}

/** 守卫：图层已全量物化（geojson 即全部数据）才允许逐要素空间分析；DuckDB 大图层是抽样子集，逐要素结果会失真。 / Guard: per-feature spatial analysis is allowed only when the layer is fully materialized (geojson is all the data); large DuckDB layers are samples, so per-feature results would be distorted. */
export function requireMaterialized(layer: GisLayer, opName: string): string | null {
  if (layer.materialized === false) {
    return `${opName} 时图层 ${layer.id} 是抽样子集（共 ${layer.totalCount ?? '?'} 行，上图 ${layer.featureCount} 行），`
      + '逐要素分析结果会失真；请先用 webgis_filter_layer 筛出全量再分析。'
  }
  return null
}

/** 守卫：字段存在于图层任一要素的属性里。返回错误消息或 null。 / Guard: the field exists in at least one feature's properties. Returns an error message or null. */
export function requireField(layer: GisLayer, field: string): string | null {
  const features = layer.geojson.features
  const has = features.some((f) => f?.properties != null && field in f.properties)
  if (has) return null
  // 0 要素时字段无从谈起（geojson 里没有任何一行可看）。此时报「图层空」才是真因： / With 0 features, a field cannot even be discussed (there is no row to look at in geojson). Reporting "layer is empty" is the real cause here:
  // 报「没有字段 X」会让模型转告用户"你的数据里没有这一列"，而其实有——只是上一层筛空了。 / reporting "no field X" would make the model tell the user "your data has no such column", when in fact it does -- a previous step just filtered everything out.
  if (features.length === 0) return `图层 ${layer.id} 没有要素（0 行），无法按字段 ${field} 计算（请先确认筛选条件是否过窄）`
  return `图层 ${layer.id} 没有字段 ${field}（用 webgis_layer_info 查看字段）`
}

function unionFC(fcIn: FeatureCollection): Feature<Polygon | MultiPolygon> | null {
  const clean = cleanFeatureCollection(fcIn)
  if (clean.features.length === 0) return null
  // turf v7 的 union 要求 ≥2 个几何；单要素直接返回该要素本身。 / turf v7's union requires at least 2 geometries; a single feature is returned as-is.
  if (clean.features.length === 1) {
    const f = clean.features[0]
    return f?.geometry != null
      && (f.geometry.type === 'Polygon' || f.geometry.type === 'MultiPolygon')
      ? (f as Feature<Polygon | MultiPolygon>)
      : null
  }
  try {
    return turfUnion(clean as FeatureCollection<Polygon | MultiPolygon>) ?? null
  } catch {
    return null
  }
}

// ---- 构造类操作 ---- / ---- Construction operations ----

/** 缓冲区。unit 取 turf 支持的 units（miles/kilometers/meters/feet/yards/degrees）。 / Buffer. unit accepts turf's supported units (miles/kilometers/meters/feet/yards/degrees). */
export function opBuffer(layer: GeoInput, distance: number, unit: string): FeatureCollection {
  const clean = cleanFeatureCollection(layer.geojson)
  if (clean.features.length === 0) return EMPTY_FC
  const r = turfBuffer(clean, distance, { units: unit as Units })
  return r ? normalizeFC(r) : EMPTY_FC
}

/** 逐要素质心（turf.centroid(fc) 是整集合一个点，必须逐要素调用）。 / Per-feature centroids (turf.centroid(fc) returns one point for the whole collection, so it must be called per feature). */
export function opCentroids(layer: GisLayer): FeatureCollection {
  return fc(
    layer.geojson.features
      .filter((f) => f?.geometry)
      .map((f) => turfCentroid(f)),
  )
}

/** 全要素最小凸包；退化输入返回空集合。 / Minimum convex hull of all features; degenerate input returns an empty collection. */
export function opConvexHull(layer: GisLayer): FeatureCollection {
  const clean = cleanFeatureCollection(layer.geojson)
  if (clean.features.length === 0) return EMPTY_FC
  const r = turfConvex(clean)
  return r ? fc([r]) : EMPTY_FC
}

/** 全要素外接矩形面。 / Bounding-box polygon of all features. */
export function opBBoxPolygon(layer: GisLayer): FeatureCollection {
  // 用 layer.bbox 而不是重算 geojson 的：大图层（duckTable）的 geojson 只是上图抽样， / Use layer.bbox instead of recomputing from geojson: for large layers (duckTable) the geojson is only a display sample,
  // 重算会给出**系统性偏小**的外接矩形；layer.bbox 在全量物化层上就等于 geojson bbox，所以是严格更优。 / and recomputing would give a **systematically too-small** bbox; layer.bbox equals the geojson bbox on fully materialized layers, so it is strictly better.
  const b = layer.bbox ?? bboxOf(layer.geojson)
  if (!b) return EMPTY_FC
  return fc([turfBboxPolygon(b as [number, number, number, number])])
}

/**
 * 溶解：按 field 分组后每组 union 为一个要素；不传 field 则全部合并为一个要素。
 * 手写实现（groupBy + union），不用 @turf/dissolve（仅面、慢、字段缺失抛错）。
 *
 * Dissolve: group by field and union each group into one feature; without field, merge everything into one feature.
 * Hand-written (groupBy + union) instead of @turf/dissolve (polygons only, slow, throws on missing fields).
 */
export function opDissolve(layer: GeoInput, field: string | undefined): FeatureCollection {
  const clean = cleanFeatureCollection(layer.geojson)
  if (clean.features.length === 0) return EMPTY_FC
  if (!field) {
    const r = unionFC(clean)
    return r ? fc([r]) : EMPTY_FC
  }
  const groups = new Map<string, Feature[]>()
  for (const f of clean.features) {
    const v = f.properties?.[field]
    const key = v == null || v === '' ? '<无>' : String(v)
    const arr = groups.get(key)
    if (arr) arr.push(f)
    else groups.set(key, [f])
  }
  const out: Feature[] = []
  for (const [key, feats] of groups) {
    const r = unionFC(fc(feats))
    if (r) out.push({ ...r, properties: { ...(r.properties ?? {}), [field]: key } })
  }
  return fc(out)
}

/** 简化（Douglas-Peucker）。tolerance 单位 = 坐标度数（WGS84），非米。 / Simplify (Douglas-Peucker). tolerance is in coordinate degrees (WGS84), not meters. */
export function opSimplify(layer: GeoInput, tolerance: number, highQuality: boolean): FeatureCollection {
  const clean = cleanFeatureCollection(layer.geojson)
  if (clean.features.length === 0) return EMPTY_FC
  const r = turfSimplify(clean, { tolerance, highQuality })
  return r ? normalizeFC(r) : EMPTY_FC
}

/** 拆分多部件要素为单部件（MultiPolygon→Polygon 等）。 / Explode multi-part features into single-part ones (MultiPolygon -> Polygon, etc.). */
export function opExplode(layer: GisLayer): FeatureCollection {
  const clean = cleanFeatureCollection(layer.geojson)
  if (clean.features.length === 0) return EMPTY_FC
  const r = turfFlatten(clean)
  return r ? normalizeFC(r) : EMPTY_FC
}

// ---- 叠加类操作（仅面；每侧先 union 成一个要素，再把两侧放进同一集合交给 turf） ---- / ---- Overlay operations (polygons only; union each side into one feature first, then pass both sides to turf in one collection) ----
// turf v7 的 intersect/difference/union 都收 FeatureCollection：intersect=公共交、difference= / turf v7's intersect/difference/union all accept a FeatureCollection: intersect = common intersection, difference =
// 第一个减其余、union=全部合并。所以先每侧 union 成单要素，再把 [ua, ub] 放进一个集合。 / the first minus the rest, union = merge everything. So union each side into a single feature first, then put [ua, ub] into one collection.

/** 交集：保留两图层重叠部分。 / Intersection: keeps the overlapping part of both layers. */
export function opIntersect(a: GeoInput, b: GeoInput): FeatureCollection {
  return overlayFC(a.geojson, b.geojson, (ua, ub) => {
    try {
      return turfIntersect(fc([ua, ub])) ?? null
    } catch {
      return null
    }
  })
}

/** 裁剪：保留 layer 在 overlay 范围内的部分（属性取 layer）。 / Clip: keeps the part of layer inside overlay (attributes come from layer). */
export function opClip(layer: GeoInput, overlay: GeoInput): FeatureCollection {
  return opIntersect(layer, overlay)
}

/** 差集：从 layer 减去 overlay 覆盖的区域。 / Difference: subtracts the area covered by overlay from layer. */
export function opDifference(layer: GeoInput, overlay: GeoInput): FeatureCollection {
  const ua = unionFC(layer.geojson)
  if (!ua) return EMPTY_FC
  const ub = unionFC(overlay.geojson)
  if (!ub) return layer.geojson
  try {
    const r = turfDifference(fc([ua, ub]))
    return r ? fc([r]) : EMPTY_FC
  } catch {
    return EMPTY_FC
  }
}

/** 并集：两图层全部要素合并为一个（面）。 / Union: merges all features of both layers into one (polygon). */
export function opUnion(a: GeoInput, b: GeoInput): FeatureCollection {
  const combined = fc([...a.geojson.features, ...b.geojson.features])
  const r = unionFC(combined)
  return r ? fc([r]) : EMPTY_FC
}

function overlayFC(
  a: FeatureCollection,
  b: FeatureCollection,
  combine: (ua: Feature<Polygon | MultiPolygon>, ub: Feature<Polygon | MultiPolygon>) => Feature | null,
): FeatureCollection {
  const ua = unionFC(a)
  const ub = unionFC(b)
  if (!ua || !ub) return EMPTY_FC
  const r = combine(ua, ub)
  return r ? fc([r]) : EMPTY_FC
}

// ---- 查询类操作 ---- / ---- Query operations ----

export type SelectOperator =
  | 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte'
  | 'contains' | 'starts_with' | 'ends_with' | 'in' | 'is_null' | 'not_null'

/** 按属性字段值筛选要素。value 对 is_null/not_null 忽略；in 用逗号分隔多个值。 / Filters features by attribute field value. value is ignored for is_null/not_null; in uses comma-separated values. */
export function opSelectByValue(
  layer: GisLayer,
  field: string,
  operator: SelectOperator,
  value: string | undefined,
): FeatureCollection {
  const out: Feature[] = []
  for (const f of layer.geojson.features) {
    if (matchSelect(f?.properties?.[field], operator, value)) out.push(f)
  }
  return fc(out)
}

export function matchSelect(actual: unknown, operator: SelectOperator, value: string | undefined): boolean {
  const isNull = actual == null || actual === ''
  switch (operator) {
    case 'is_null': return isNull
    case 'not_null': return !isNull
    case 'in': {
      if (!value) return false
      return value.split(',').map((s) => s.trim()).some((v) => normEq(actual, v))
    }
  }
  if (isNull) return false
  // 数值比较：两边都可解析为数字时按数值比较，否则按字符串。 / Numeric comparison: compare numerically when both sides parse as numbers, otherwise compare as strings.
  const an = typeof actual === 'number' ? actual : Number(actual)
  const vn = value === undefined || value === '' ? NaN : Number(value)
  if (Number.isFinite(an) && Number.isFinite(vn)) {
    switch (operator) {
      case 'eq': return an === vn
      case 'neq': return an !== vn
      case 'gt': return an > vn
      case 'gte': return an >= vn
      case 'lt': return an < vn
      case 'lte': return an <= vn
      default: break
    }
  }
  const s = String(actual)
  switch (operator) {
    case 'eq': return s === value
    case 'neq': return s !== value
    case 'contains': return value !== undefined && s.includes(value)
    case 'starts_with': return value !== undefined && s.startsWith(value)
    case 'ends_with': return value !== undefined && s.endsWith(value)
    default: return false
  }
}

function normEq(a: unknown, v: string): boolean {
  if (String(a) === v) return true
  const an = typeof a === 'number' ? a : Number(a)
  const vn = Number(v)
  return Number.isFinite(an) && Number.isFinite(vn) ? an === vn : false
}

export type JoinRelation = 'contains' | 'within' | 'intersects'

/**
 * 空间连接：对 target 每个要素统计与 join 中满足 relation 的要素数，写入 _joinCount
 * （并复制首个匹配要素的 name 到 _joinName）。用 bbox 预过滤避免全量布尔计算。
 *
 * Spatial join: for each target feature, count the join features satisfying relation and write the count to _joinCount
 * (and copy the first match's name to _joinName). A bbox prefilter avoids full boolean computation.
 */
export function opSpatialJoin(
  target: GeoInput,
  join: GeoInput,
  relation: JoinRelation,
): FeatureCollection {
  const joinFeatures = join.geojson.features
  const joinBboxes: BBox[] = joinFeatures.map((f) => {
    try {
      return turfBbox(f)
    } catch {
      return [Infinity, Infinity, -Infinity, -Infinity]
    }
  })
  const out: Feature[] = []
  for (const tf of target.geojson.features) {
    if (!tf?.geometry) continue
    let tb: BBox
    try {
      tb = turfBbox(tf)
    } catch {
      continue
    }
    let count = 0
    let firstName: unknown = null
    for (let i = 0; i < joinFeatures.length; i++) {
      const jf = joinFeatures[i]
      const jb = joinBboxes[i]
      if (!jf || !jb || !bboxOverlap(tb, jb)) continue
      let m = false
      try {
        m = relation === 'contains'
          ? booleanContains(tf, jf)
          : relation === 'within'
            ? booleanWithin(tf, jf)
            : booleanIntersects(tf, jf)
      } catch {
        m = false
      }
      if (m) {
        count++
        if (firstName == null) firstName = jf.properties?.name ?? null
      }
    }
    const props: Record<string, unknown> = { ...(tf.properties ?? {}), _joinCount: count }
    if (firstName != null) props._joinName = firstName
    out.push({ ...tf, properties: props })
  }
  return fc(out)
}

function bboxOverlap(a: BBox, b: BBox): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1]
}

// ---- 矢量扩展（功能 4）---- / ---- Vector extensions (feature 4) ----

/**
 * Chaikin 平滑（角切）：每段取 0.75/0.25 两个点，线保端点、环保闭合。iterations 1–5。
 * 仅处理线/面（Point/MultiPoint 原样返回），只保留 x/y。
 *
 * Chaikin smoothing (corner cutting): take the 0.75/0.25 points of each segment, preserving line endpoints and polygon closure. iterations 1-5.
 * Handles lines/polygons only (Point/MultiPoint returned as-is) and keeps only x/y.
 */
export function opSmooth(layer: GisLayer, iterations: number): FeatureCollection {
  const clean = cleanFeatureCollection(layer.geojson)
  if (clean.features.length === 0) return EMPTY_FC
  const it = Math.max(1, Math.min(5, Math.floor(iterations) || 1))
  const out = clean.features.map((f) => {
    const g = f.geometry
    if (!g) return f
    return { ...f, geometry: smoothGeometry(g, it) }
  })
  return fc(out)
}

function smoothGeometry(g: Geometry, iterations: number): Geometry {
  switch (g.type) {
    case 'LineString':
      return { type: 'LineString', coordinates: chaikin(g.coordinates, false, iterations) }
    case 'MultiLineString':
      return { type: 'MultiLineString', coordinates: g.coordinates.map((l) => chaikin(l, false, iterations)) }
    case 'Polygon':
      return { type: 'Polygon', coordinates: g.coordinates.map((ring) => chaikin(ring, true, iterations)) }
    case 'MultiPolygon':
      return { type: 'MultiPolygon', coordinates: g.coordinates.map((poly) => poly.map((ring) => chaikin(ring, true, iterations))) }
    default:
      return g
  }
}

function chaikin(pts: number[][], closed: boolean, iterations: number): number[][] {
  const strip = closed && pts.length > 1 && pts[0]?.[0] === pts[pts.length - 1]?.[0] && pts[0]?.[1] === pts[pts.length - 1]?.[1]
  let cur = (strip ? pts.slice(0, -1) : pts).map((p) => [p[0] ?? 0, p[1] ?? 0])
  for (let k = 0; k < iterations; k++) {
    const m = cur.length
    if (m < 3) break
    const out: number[][] = []
    if (closed) {
      for (let i = 0; i < m; i++) {
        const a = cur[i]!
        const b = cur[(i + 1) % m]!
        out.push([0.75 * a[0]! + 0.25 * b[0]!, 0.75 * a[1]! + 0.25 * b[1]!])
        out.push([0.25 * a[0]! + 0.75 * b[0]!, 0.25 * a[1]! + 0.75 * b[1]!])
      }
      out.push([out[0]![0]!, out[0]![1]!])
    } else {
      for (let i = 0; i < m - 1; i++) {
        const a = cur[i]!
        const b = cur[i + 1]!
        out.push([0.75 * a[0]! + 0.25 * b[0]!, 0.75 * a[1]! + 0.25 * b[1]!])
        out.push([0.25 * a[0]! + 0.75 * b[0]!, 0.25 * a[1]! + 0.75 * b[1]!])
      }
      out[0] = cur[0]!
      out[out.length - 1] = cur[m - 1]!
    }
    cur = out
  }
  return cur
}

/** WGS84 ↔ Web Mercator 重投影（非变异）。mercator 为米制，供链式量算（直接上图会偏离视野）。 / WGS84 <-> Web Mercator reprojection (non-mutating). Mercator is metric, intended for chained measurements (showing it directly would drift out of view). */
export function opReproject(layer: GisLayer, to: 'mercator' | 'wgs84'): FeatureCollection {
  const clean = cleanFeatureCollection(layer.geojson)
  if (clean.features.length === 0) return EMPTY_FC
  const r = to === 'mercator' ? toMercator(clean) : toWgs84(clean)
  return r ? normalizeFC(r) : EMPTY_FC
}

/** 规则方格网（@turf/square-grid）。bbox 校验 + cellSize>0。 / Regular square grid (@turf/square-grid). bbox validation + cellSize>0. */
/**
 * 规则格网的**格数**——必须与 `squareGrid` 内部的算法逐字一致,否则上限就成了摆设。
 *
 * `squareGrid` 实为 `rectangleGrid`,`@turf/rectangle-grid` 里是:
 * ```
 * cellWidthDeg = convertLength(cellWidth, units, 'degrees')
 * columns = Math.floor(|east - west| / cellWidthDeg)
 * rows    = Math.floor(|north - south| / cellHeightDeg)
 * ```
 * 所以这里**复用 turf 自己的 `convertLength`** 而不是自己写单位换算 —— 自己写就会分叉
 * (turf 的 factors 表、度数换算精度都可能不同),分叉了要么拦不住、要么误拦。
 *
 * **Cell count** of a regular grid -- must match the algorithm inside `squareGrid` exactly, otherwise the limit is meaningless.
 * `squareGrid` is actually `rectangleGrid`; `@turf/rectangle-grid` does:
 * ```
 * cellWidthDeg = convertLength(cellWidth, units, 'degrees')
 * columns = Math.floor(|east - west| / cellWidthDeg)
 * rows = Math.floor(|north - south| / cellHeightDeg)
 * ```
 * So this **reuses turf's own `convertLength`** instead of writing unit conversion itself -- a local implementation would diverge (turf's factors table
 * and degree-conversion precision may differ), and divergence means either failing to block or blocking valid input.
 */
export function regularGridCellCount(bbox: BBox, cellSize: number, unit: string): number {
  const [w, s, e, n] = bbox
  const cellDeg = convertLength(cellSize, unit as Units, 'degrees')
  if (!(cellDeg > 0)) return Number.POSITIVE_INFINITY // 极小格距 → 视作无限格,交给上限拦 / Tiny cell spacing -> treat as infinitely many cells and let the limit block it
  const columns = Math.floor(Math.abs(e - w) / cellDeg)
  const rows = Math.floor(Math.abs(n - s) / cellDeg)
  return columns * rows
}

/**
 * 生成规则方格网。
 *
 * ⚠️ 本算子的规模**与图层无关** —— 由 bbox + cellSize 直接决定。`cellSize` 传 0.0001 覆盖全国
 * 就是 10⁸ 个格子,turf 会在主线程直接 OOM,而 `timeoutMs` 对同步代码毫无作用。
 * 所以这里有一道**防荒谬输入的硬上限**(不是性能门控):超了直接拒绝并告诉用户怎么改。
 *
 * Generates a regular square grid.
 * WARNING: this operator's size is **independent of the layer** -- it is determined directly by bbox + cellSize. A `cellSize` of 0.0001 covering the
 * whole country means 10^8 cells; turf would OOM the main thread, and `timeoutMs` has no effect on synchronous code.
 * So there is a **hard limit against absurd input** here (not a performance gate): exceeding it is rejected outright with guidance on how to change it.
 */
export function opRegularGrid(bbox: BBox, cellSize: number, unit: string): FeatureCollection {
  const [w, s, e, n] = bbox
  if (![w, s, e, n].every((v) => Number.isFinite(v)) || w >= e || s >= n) {
    throw new Error('bbox 非法：需为 [west, south, east, north] 且 w<e、s<n')
  }
  if (!(cellSize > 0)) throw new Error('cellSize 必须为正数')
  const cells = regularGridCellCount(bbox, cellSize, unit)
  if (cells > MAX_REGULAR_GRID_CELLS) {
    throw new Error(regularGridTooDenseMessage(cells, bbox, unit))
  }
  const grid = squareGrid(bbox, cellSize, { units: unit as Units })
  return grid ? normalizeFC(grid) : EMPTY_FC
}

/** 格网过密时的中文提示（工具层与算子层共用，保证两处文案一致）。 / Chinese message for an overly dense grid (shared by the tool layer and the operator layer so the wording stays consistent). */
export function regularGridTooDenseMessage(cells: number, bbox: BBox, unit: string): string {
  // 反推"刚好不超限"所需的格边长（面积比开方），给用户一个可直接照做的数。 / Back-compute the cell size needed to "just stay under the limit" (square root of the area ratio), giving the user an actionable number.
  const [w, s, e, n] = bbox
  const areaDeg = Math.abs(e - w) * Math.abs(n - s)
  const needDeg = Math.sqrt(areaDeg / MAX_REGULAR_GRID_CELLS)
  const suggested = convertLength(needDeg, 'degrees', unit as Units)
  // 建议值向上取一位有效小数，避免"照着填还是差一点" / Round the suggestion up to one significant decimal so "following it still slightly exceeds" cannot happen
  const nice = suggested >= 1 ? Math.ceil(suggested * 10) / 10 : Math.ceil(suggested * 1000) / 1000
  return `格网过密：当前会生成约 ${cells.toLocaleString('en-US')} 个格子，超过上限 `
    + `${MAX_REGULAR_GRID_CELLS.toLocaleString('en-US')}。请把 cellSize 调大到 ${nice}（当前单位 ${unit}）以上，或缩小 bbox 范围。`
}

/** 泰森多边形（@turf/voronoi）。仅点，≥3 点；bbox 默认图层范围外扩 10%。 / Voronoi polygons (@turf/voronoi). Points only, at least 3; bbox defaults to the layer extent expanded by 10%. */
export function opVoronoi(layer: GeoInput, bbox?: BBox): FeatureCollection {
  const clean = cleanFeatureCollection(layer.geojson)
  const points = clean.features.filter((f) => f?.geometry?.type === 'Point')
  if (points.length < 3) throw new Error('泰森多边形至少需要 3 个点要素')
  const b = bbox ?? expandBBox(bboxOf(layer.geojson), 0.1)
  if (!b) throw new Error('无法确定计算范围，请传 bbox')
  const r = voronoi(fc(points as Feature<Point>[]), { bbox: b })
  return r ? normalizeFC(r) : EMPTY_FC
}

function expandBBox(b: BBox | null, ratio: number): BBox | null {
  if (!b) return null
  const [w, s, e, n] = b
  const dx = (e - w) * ratio
  const dy = (n - s) * ratio
  return [w - dx, s - dy, e + dx, n + dy]
}

/** 属性键连接（inner join）：target 要素按 targetField 匹配 join 图层 joinField（默认同名），
 *  命中首条时并入其属性（target 属性优先），无命中丢弃，null/空键跳过。
 *
 * Attribute-key join (inner join): target features match the join layer's joinField (defaults to the same name) by targetField;
 * on the first hit, merge its attributes (target attributes win); no hit is dropped; null/empty keys are skipped.
 */
export function opAttributeJoin(
  target: GisLayer,
  join: GisLayer,
  targetField: string,
  joinField: string | undefined,
): FeatureCollection {
  const jf = joinField ?? targetField
  const hasField = (l: GisLayer, f: string): boolean => l.geojson.features.some((x) => f in (x.properties ?? {}))
  if (!hasField(target, targetField)) throw new Error(`目标图层没有字段 ${targetField}`)
  if (!hasField(join, jf)) throw new Error(`连接图层没有字段 ${jf}`)
  const index = new Map<string, Record<string, unknown>>()
  for (const j of join.geojson.features) {
    const k = j.properties?.[jf]
    if (k == null || k === '') continue
    const key = String(k)
    if (!index.has(key)) index.set(key, j.properties ?? {})
  }
  const out: Feature[] = []
  for (const t of target.geojson.features) {
    const tk = t.properties?.[targetField]
    if (tk == null || tk === '') continue
    const jp = index.get(String(tk))
    if (!jp) continue
    out.push({ ...t, properties: { ...jp, ...(t.properties ?? {}) } })
  }
  return fc(out)
}

/** 按位置筛选：overlay（图层，任一满足即保留）或 bbox（构造 bbox 面）二选一。 / Filter by location: overlay (a layer; keep if any feature satisfies) or bbox (constructs a bbox polygon), exactly one. */
export function opSelectByLocation(
  layer: GeoInput,
  relation: JoinRelation,
  overlay?: GeoInput,
  bbox?: BBox,
): FeatureCollection {
  if (Boolean(overlay) === Boolean(bbox)) throw new Error('overlay 与 bbox 必须且只能提供一个')
  let targets: Feature[]
  if (overlay) {
    targets = overlay.geojson.features
  } else {
    const [w, s, e, n] = bbox ?? [NaN, NaN, NaN, NaN]
    if (![w, s, e, n].every((v) => Number.isFinite(v)) || w >= e || s >= n) throw new Error('bbox 非法')
    targets = [turfBboxPolygon(bbox as BBox)]
  }
  const out: Feature[] = []
  for (const f of layer.geojson.features) {
    if (!f?.geometry) continue
    let hit = false
    for (const t of targets) {
      if (!t?.geometry) continue
      try {
        // 语义：保留「要素 f 与目标 t 满足 relation」——within/contains 以 f 为被测对象。 / Semantics: keep "feature f and target t satisfy relation" -- for within/contains, f is the tested object.
        const m = relation === 'contains'
          ? booleanContains(f, t)
          : relation === 'within'
            ? booleanWithin(f, t)
            : booleanIntersects(f, t)
        if (m) {
          hit = true
          break
        }
      } catch {
        // 几何异常跳过 / Skip geometrically invalid features
      }
    }
    if (hit) out.push(f)
  }
  return fc(out)
}

// ---- 属性编辑（原地改要素属性，调用方负责 bump rev） ---- / ---- Attribute editing (mutates feature properties in place; the caller is responsible for bumping rev) ----

/** 给图层属性写字段：全部要素，或仅匹配 filter（复用 select 的字段算子）。返回改动数。 / Writes a field to layer properties: all features, or only those matching filter (reusing select's field operators). Returns the number of changes. */
export function opSetAttribute(
  layer: GisLayer,
  field: string,
  value: number | string | boolean,
  filter?: { field: string; operator: SelectOperator; value?: string },
): number {
  let count = 0
  for (const f of layer.geojson.features) {
    if (filter && !matchSelect(f?.properties?.[filter.field], filter.operator, filter.value)) continue
    f.properties = { ...(f.properties ?? {}), [field]: value }
    count++
  }
  return count
}

/** 给全部要素赋顺序号字段（start..start+n-1，缺省 0 基）。返回要素数。 / Assigns a sequence-number field to all features (start..start+n-1, 0-based by default). Returns the feature count. */
export function opAddSequence(layer: GisLayer, field: string, start = 0): number {
  layer.geojson.features.forEach((f, i) => {
    f.properties = { ...(f.properties ?? {}), [field]: start + i }
  })
  return layer.geojson.features.length
}

/** 给全部要素新增一列空字段（值 null）；已存在该字段的要素跳过。返回实际新增的要素数。 / Adds an empty column (value null) to all features; features that already have the field are skipped. Returns the number of features actually updated. */
export function opAddColumn(layer: GisLayer, field: string): number {
  let count = 0
  layer.geojson.features.forEach((f) => {
    if (field in (f.properties ?? {})) return
    f.properties = { ...(f.properties ?? {}), [field]: null }
    count++
  })
  return count
}

// ---- OD 矩阵 ---- / ---- OD matrix ----

/** 提取图层里的点坐标（Point 单点、MultiPoint 展开多点）。 / Extracts point coordinates from a layer (single Point, or MultiPoint expanded into multiple points). */
function pointsOf(layer: GisLayer): Array<{ coord: [number, number]; props: Record<string, unknown> }> {
  const out: Array<{ coord: [number, number]; props: Record<string, unknown> }> = []
  for (const f of layer.geojson.features) {
    const g = f.geometry
    if (!g) continue
    if (g.type === 'Point') {
      out.push({ coord: [g.coordinates[0] ?? NaN, g.coordinates[1] ?? NaN], props: f.properties ?? {} })
    } else if (g.type === 'MultiPoint') {
      for (const c of g.coordinates) {
        out.push({ coord: [c[0] ?? NaN, c[1] ?? NaN], props: f.properties ?? {} })
      }
    }
  }
  return out
}

/**
 * OD 矩阵：origin 图层每个点连到 destination 图层最近的 topN 个点，生成有向线要素
 * （properties 携带 flow：缺省=起点→终点大圆距离米；传 flowField 时取起点图层的该数值字段）。
 * 同图层配对时跳过坐标完全相同的自环；总对数受 maxPairs 硬上限钳制（nearest 优先）。
 *
 * OD matrix: connects every point in the origin layer to the nearest topN points in the destination layer, producing directed line features
 * (properties carry flow: by default the great-circle distance in meters from origin to destination; with flowField, the value of that numeric field
 * from the origin layer).
 * When origin and destination are the same layer, self-loops with identical coordinates are skipped; the total pair count is capped by maxPairs (nearest
 * first).
 */
export function opODMatrix(
  origin: GisLayer,
  destination: GisLayer,
  topN: number,
  maxPairs: number,
  flowField?: string | null,
): FeatureCollection {
  const origins = pointsOf(origin)
  const dests = pointsOf(destination)
  const same = origin.id === destination.id
  const out: Feature[] = []
  let pairs = 0
  for (const o of origins) {
    if (pairs >= maxPairs) break
    const scored: Array<{ d: (typeof dests)[number]; dist: number }> = []
    for (const d of dests) {
      if (same && o.coord[0] === d.coord[0] && o.coord[1] === d.coord[1]) continue // 同图层自环 / Self-loop within the same layer
      scored.push({ d, dist: turfDistance(o.coord, d.coord, { units: 'meters' }) })
    }
    scored.sort((a, b) => a.dist - b.dist)
    for (const s of scored.slice(0, topN)) {
      if (pairs >= maxPairs) break
      const rawFlow = flowField ? o.props[flowField] : undefined
      const flow = flowField && rawFlow != null ? Number(rawFlow) : s.dist
      out.push({
        type: 'Feature',
        properties: { ...s.d.props, flow: Number.isFinite(flow) ? Math.round(flow * 100) / 100 : s.dist },
        geometry: { type: 'LineString', coordinates: [o.coord, s.d.coord] },
      })
      pairs++
    }
  }
  return fc(out)
}
