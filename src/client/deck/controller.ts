/**
 * deck.gl 运行时控制器（将进入 deck chunk）：把 MapView 里散落的 deck 运行时逻辑抽成单一类。
 * deck.gl runtime controller (bundled in `deck` chunk): consolidates MapView's deck runtime logic into one class.
 *
 * 管理三块状态：
 * Manages three state areas:
 *  - deck 出图（arc/trips/wall/radial 特效）：MapboxOverlay（interleaved 共享 maplibre WebGL 上下文）
 *    + 注册表 + 图层实例缓存 + trips 轨迹 rAF 动画循环；
 *    Visualization layers (arc/trips/wall/radial): interleaved MapboxOverlay + registry + layer cache + trips rAF loop;
 *  - deck 原始数据路径（>10 万点/大文件 arrow / materialized geojson）：zoom 分级密度拉取 / 预取、
 *    arrow 表缓存、rebuild 合并 spec；
 *    Raw large-layer path (>100k features Arrow / materialized GeoJSON): zoom-tiered fetch/prefetch, Arrow table cache, spec rebuild;
 *  - 点选回查（overlay.pickObject proxy + arrow 表暴露给 MapView 做行号/坐标回查）。
 *    Click picking (`overlay.pickObject` proxy + Arrow table exposure for row/coordinate lookup).
 *
 * 边界：本模块值 import deck-charts / geoarrow-charts / @deck.gl / apache-arrow / render-policy /
 * sessionUrl——它就是要进 deck chunk 的那块运行时。MapView（gis chunk）只经本控制器拿结果，
 * 不再直接碰这些重型模块；maplibre 仅以 type import（编译期擦除，不复制运行时）。
 * Boundary: value-imports heavy deck/Arrow dependencies for `deck.js`; MapLibre is type-imported only.
 */
import { MapboxOverlay } from '@deck.gl/mapbox'
import type { Layer as DeckLayer } from '@deck.gl/core'
import {
  formatTripsTimestamp,
  makeDeckChartLayers,
  prepareTripsDataset,
  tripsProgress,
  type DeckChartSpec,
  type PreparedTripsDataset,
} from '../deck-charts.js'
import { makeGeoArrowLayers, makeRawGeojsonLayers, type GeoArrowSpec } from '../geoarrow-charts.js'
import { inZoomRange } from '../map-render-spec.js'
import { makeSelectionLayers } from '../deck-selection.js'
import { tableFromIPC, type Table } from 'apache-arrow'
import { arrowCountForZoom, nextArrowCount } from '../../render-policy.js'
import { sessionUrl } from '../sessionUrl.js'
import { type Bbox } from './viewport.js'
import {
  autoRetryEligible, decideRawSync, RawLayerRuntime, RAW_RETRY_DELAY_MS, windowFromBbox,
  type RawSyncDecision,
} from './raw-runtime.js'
import type { LayerSummary } from '../gis-types.js'
import type { FeatureCollection } from 'geojson'
import type { Map as MapLibreMap } from 'maplibre-gl'

/** MapView 经构造传入的宿主回调：把 controller 从 React ref 闭包里解耦。 / Host callbacks passed by MapView to decouple the controller from React ref closures. */
export interface DeckControllerHost {
  /** 当前会话 id（MapView 的 sessionRef 快照；随渲染更新，网络回调经它读最新值）。 / Current session ID getter (always reads latest sessionRef value). */
  getSessionId(): string | undefined
  /** 按图层 id 读 MapView 的 geojson 数据缓存（raw geojson rebuild 时复用，避免重复拉取）。 / Read MapView's GeoJSON cache by layer ID to avoid refetching on rebuild. */
  getCachedData?(id: string): FeatureCollection | undefined
  /** arrow 回退成功后把抽样 geojson 写回 MapView 缓存（颜色/可见性 rebuild 也能复用）。 / Write fallback sampled GeoJSON back into MapView's cache when Arrow fetch fails. */
  onArrowFallbackGeojson?(id: string, fc: FeatureCollection): void
  /** 错误日志出口（默认 console.warn 语义；MapView 一般不传）。 / Optional error logger (defaults to `console.warn`). */
  onError?(msg: string, ...args: unknown[]): void
}

/**
 * deck 拾取半径（像素）。deck 默认是精确命中（radius 0），大数据点层里半径几像素的圆点很难点中。
 * 8px 与 maplibre 侧的 PICK_TOLERANCE_PX 保持一致 —— 两条渲染路径的手感不该有差别。
 * Deck picking tolerance in pixels (matches MapLibre's 8px `PICK_TOLERANCE_PX` for consistent click feel).
 */
const DECK_PICK_RADIUS_PX = 8

/** deck overlay 点选命中信息（MapView 只消费这三个字段；缺 overlay/异常返回 null）。 / Deck overlay pick hit result consumed by MapView. */
export interface DeckPickHit {
  picked: boolean
  layer: { id?: string } | null
  index: number
}

/** 轨迹动画播放条状态快照（由 DeckController 维护，供底部 TripsPlaybackBar 订阅）。 / Trips playback bar state snapshot maintained by DeckController. */
export interface TripsPlaybackSnapshot {
  /** 是否存在至少一个可见的 trips 图层。 / Whether at least one visible `trips` layer exists. */
  active: boolean
  playing: boolean
  /** 当前全局播放进度（0~1）。 / Current global playback progress (0~1). */
  progress: number
  /** 播放倍速（0.5 / 1 / 2 / 5 / 10）。 / Playback speed multiplier (0.5 / 1 / 2 / 5 / 10). */
  speedMultiplier: number
  /** 拖尾占周期比例（0.05 ~ 0.6）。 / Trail length as a fraction of loop duration (0.05 ~ 0.6). */
  trailFraction: number
  /** 是否叠加半透明全路径静态底线。 / Whether translucent full-path static base lines are shown. */
  showBasePath: boolean
  /** 播完是否循环。 / Whether playback loops at the end. */
  loop: boolean
  /** 主轨迹图层格式化后的当前时间读数（如 05:56 / 42%）。 / Formatted current timestamp label of the primary trips layer. */
  timeLabel: string
  /** 当前可见的 trips 图层数量。 / Number of currently visible trips layers. */
  layerCount: number
}

/**
 * deck.gl 运行时控制器。
 *
 * 构造只收 host 回调（不含 map）：map 在建图后经 {@link setMap} 注入，保证 controller 不依赖
 * React 渲染顺序，也让「map 引用」只存在于运行时、不进 deck chunk 的静态图。
 * deck.gl runtime controller. Receives host callbacks on construction; MapLibre map is injected later via {@link setMap}.
 */

export class DeckController {
  private readonly host: DeckControllerHost
  /** maplibre map（MapView 建图后 setMap 注入；ensureOverlay/syncRawTiers/upsertRaw 需要）。 / MapLibre map instance injected via `setMap`. */
  private map: MapLibreMap | null = null
  /** deck.gl 出图：MapboxOverlay（interleaved 共享 maplibre WebGL 上下文）+ 出图注册表。 / Interleaved MapboxOverlay sharing MapLibre's WebGL context. */
  private overlay: MapboxOverlay | null = null
  /** deck 出图注册表：图层 id → 出图 spec（仅 deck 模式图层在此；其余模式走 maplibre 渲染）。 / Deck chart registry: layer ID -> DeckChartSpec. */
  private deckRegistry: Record<string, DeckChartSpec> = {}
  /** deck 图层缓存：图层 id → 已构造的 deck 层实例（同步时整体下发，避免每帧重建）。 / Built deck layer instances cached by layer ID. */
  private deckLayerCache: Record<string, DeckLayer[]> = {}
  /** 各 deck 层实例的「本应可见性」（图层开关，不含可见范围门控）；门控克隆后据此还原，避免把门控结果当成基准。 / Base visibility per deck layer before zoom-range gating. */
  private layerBaseVisible: WeakMap<DeckLayer, boolean> = new WeakMap()
  /** 点选高亮的几何（deck 命中的要素）。deck 层总在同步时**追加在最后**（最顶），
   *  因为 maplibre 侧的 gis-sel 压不过 deck 的 group 自定义层。 / Selected feature geometry rendered on top of all deck layers. */
  private selection: unknown = null
  /** raw 原始数据路径（>10 万点/arrow 大文件）各层的运行时状态：id → RawLayerRuntime。
   *  收敛原先散落的 rawDeckRegistry/rawTableCache/rawTiers/rawFetching/lastViewKey/pendingRaw/
   *  lastAutoRetryAt/rawRetryTimers/windowOf/rawPrefetchCache/rawManaged——删除/清理只需删这一个条目。
   *  Per-layer raw Arrow/GeoJSON runtime state (`id -> RawLayerRuntime`). */
  private raw: Map<string, RawLayerRuntime> = new Map()
  /** 最近一次收到的图层摘要列表（refreshRawLayers/syncRawTiers/viewportRefresh/upsertRaw 时更新）。
   *  尾随补拉 / 失败空闲重试据此取「该层最新摘要」重新决策，避免用发起请求时的陈旧闭包。
   *  Latest layer summaries used by trailing coalesced fetches and idle auto-retries. */
  private lastLayers: LayerSummary[] = []
  /** 轨迹动画已流逝时间（秒，**不取模**持续累加——相位在 tripsProgress 里乘 speed 后再取模）。 / Monotonically accumulated trips elapsed time in seconds (modulo applied inside `tripsProgress`). */
  private tripsTime = 0
  private tripsRaf: number | null = null
  /** 预处理后的轨迹数据缓存（id → PreparedTripsDataset），仅在 upsertOut 时重建，rAF 播放零分配。 / Preprocessed trips dataset cache rebuilt only on `upsertOut`. */
  private tripsDatasetCache: Record<string, PreparedTripsDataset> = {}
  /** 轨迹播放控制态（底部播放条双向同步）。 / Trips playback control state synced with the bottom playback bar. */
  private tripsPlaying = true
  private tripsSpeedMultiplier = 1
  private tripsTrailFraction = 0.15
  private tripsShowBasePath = false
  private tripsLoop = true
  private tripsListeners: Set<(snap: TripsPlaybackSnapshot) => void> = new Set()
  private lastTripsNotifyAt = 0

  constructor(host: DeckControllerHost) {
    this.host = host
  }

  /** 注入 maplibre map（MapView 建图后调用；换图时也可重注入）。 / Inject MapLibre map instance after creation or recreation. */
  setMap(map: MapLibreMap | null): void {
    this.map = map
  }

  /** 错误日志出口：host 有 onError 走它，否则 console.warn（原 MapView 直接 console.warn 的语义）。 / Route warnings through `host.onError` or `console.warn`. */
  private warn(msg: string, ...args: unknown[]): void {
    if (this.host.onError) this.host.onError(msg, ...args)
    else console.warn(msg, ...args)
  }

  /** 取（或懒建）某 id 的 raw 运行时。仅在「主动管理该层」的写路径调用，避免只读检查误建空条目。 / Get or lazily create `RawLayerRuntime` for `id` (write paths only). */
  private rawOf(id: string): RawLayerRuntime {
    let rt = this.raw.get(id)
    if (!rt) {
      rt = new RawLayerRuntime(id)
      this.raw.set(id, rt)
    }
    return rt
  }

  /** 只读取某 id 的 raw 运行时（不存在返回 undefined；只读检查用，不误建）。 / Read-only lookup for `RawLayerRuntime` without creating empty entries. */
  private rawGet(id: string): RawLayerRuntime | undefined {
    return this.raw.get(id)
  }

  // ---- deck 出图（arc/trips/wall/radial 特效） ---- / ---- Deck chart layers (arc/trips/wall/radial) ----

  /** 构造单个图层的 deck 出图层（缓存到 deckLayerCache）。trips 复用预计算缓存并透传播放参数。 / Build and cache deck chart layers for a single spec (reusing preprocessed cache for `trips`). */
  private buildLayer(spec: DeckChartSpec): void {
    if (spec.mode === 'trips') {
      const prepared = this.tripsDatasetCache[spec.id] ?? prepareTripsDataset(spec.geojson, spec.color)
      this.tripsDatasetCache[spec.id] = prepared
      const baseSpeed = spec.params?.speed ?? 0.1
      const rawPhase = this.tripsTime * baseSpeed
      const progress = this.tripsLoop
        ? tripsProgress(this.tripsTime, baseSpeed)
        : Math.max(0, Math.min(1, rawPhase))
      const showBasePath = this.tripsShowBasePath || Boolean(spec.params?.basePath)
      this.deckLayerCache[spec.id] = makeDeckChartLayers(spec, progress, {
        prepared,
        trailFraction: this.tripsTrailFraction,
        showBasePath,
      })
      return
    }
    this.deckLayerCache[spec.id] = makeDeckChartLayers(spec, 0)
  }

  /** 确保 deck overlay 存在：map 样式已就绪或已加载即创建（MapLibre 的 map.loaded() 在底图瓦片加载中会返回 false）。 / Lazily create interleaved MapboxOverlay once map style or tiles are loaded. */
  ensureOverlay(): MapboxOverlay | null {
    if (this.overlay) return this.overlay
    const map = this.map
    if (!map || (!map.isStyleLoaded() && !map.loaded())) return null
    try {
      const overlay = new MapboxOverlay({
        interleaved: true,
        // deck 出图渲染错误（如个别要素坐标非法）默认会让 interleaved 帧中断、整图停画， / A deck rendering error (e.g. one feature with invalid coordinates) aborts the interleaved frame and freezes the whole map by default,
        // 只有刷新网页才恢复——挂 onError 把错误拦截为日志，其余图层继续渲染。 / recoverable only by reloading the page — attaching onError intercepts it as a log entry so the other layers keep rendering.
        onError: (error) => { this.warn('[MapView] deck.gl 渲染错误（已拦截，避免整帧中断）', error) },
      })
      map.addControl(overlay)
      this.overlay = overlay
      return overlay
    } catch (err) {
      this.warn('[MapView] deck.gl overlay 初始化失败', err)
      return null
    }
  }

  /** 图层叠放顺序（来自注册表数组顺序，末尾 = 最上层）。deck 内没有 moveLayer，只能靠数组次序。 / Layer stacking order (last = topmost; deck orders strictly by array position). */
  private order: string[] = []
  private orderKey = ''

  /** 设置 deck 图层的绘制顺序；顺序变化时才重新下发（避免每轮 setProps 触发重绘）。 / Update deck layer draw order and re-sync only when order actually changes. */
  setOrder(ids: string[]): void {
    const key = ids.join('|')
    if (key === this.orderKey) return
    this.orderKey = key
    this.order = ids
    this.syncLayers()
  }

  /** 把注册表里的全部 deck 图层一次性下发到 MapboxOverlay（缺 overlay 则尝试惰性创建，避免注册早于 load 被丢）。
   *  按 order 排序；order 里没有的层（如 Arrow raw 层）排在后面。点选高亮层永远追加在最后。
   *  Push all cached deck layers to MapboxOverlay sorted by `order`, with selection highlight layers appended last. */
  syncLayers(): void {
    const overlay = this.ensureOverlay()
    if (!overlay) return
    const cache = this.deckLayerCache
    const ordered = this.order.filter((id) => cache[id] !== undefined)
    const seen = new Set(ordered)
    const rest = Object.keys(cache).filter((id) => !seen.has(id))
    const zoom = this.map?.getZoom()
    const layers = [...ordered, ...rest].flatMap((id) => (cache[id] ?? []).map((layer) => this.gateZoomRange(id, layer, zoom)))
    const sel = makeSelectionLayers(this.selection)
    overlay.setProps({ layers: sel.length ? [...layers, ...sel] : layers })
  }

  /** 某 id 的可见范围（deck 出图注册表优先，其次 raw 注册表）；无限制返回 undefined。 / Get zoom range for `id` (from deck chart registry or raw registry). */
  private zoomRangeOf(id: string): { min?: number; max?: number } | undefined {
    return this.deckRegistry[id]?.zoomRange ?? this.rawGet(id)?.spec?.zoomRange
  }

  /**
   * 可见范围门控：deck.gl 图层没有原生 minzoom / maxzoom，下发前按当前地图缩放级别改写 `visible`。
   * 无可见范围或可见性未变时原样返回同一实例（不产生新对象）；`zoom` 未知（地图未就绪）时不门控。
   * Gate deck layer `visible` prop against `zoomRange` at current map zoom (cloning only when visibility changes).
   */
  private gateZoomRange(id: string, layer: DeckLayer, zoom: number | undefined): DeckLayer {
    const zr = this.zoomRangeOf(id)
    if (!zr || zoom == null) return layer
    const base = this.layerBaseVisible.get(layer) ?? layer.props.visible
    this.layerBaseVisible.set(layer, base)
    const next = base && inZoomRange(zr, zoom)
    return next === layer.props.visible ? layer : layer.clone({ visible: next })
  }

  /** 缩放变化后重新施加可见范围门控（仅当存在带可见范围的 deck 层时才重新下发）。 / Re-evaluate zoom-range visibility gating on zoom change when any layer has a `zoomRange`. */
  applyZoomRange(): void {
    if (!this.map) return
    if (!Object.keys(this.deckLayerCache).some((id) => this.zoomRangeOf(id))) return
    this.syncLayers()
  }

  /** deck 命中要素的高亮（支持单几何或跨图层多要素 FeatureCollection）；空值等同清除。 / Set deck selection highlight geometry (single geometry or FeatureCollection; null clears). */
  setSelection(geometry: unknown): void {
    this.selection = geometry ?? null
    this.syncLayers()
  }

  /** 清除 deck 侧点选高亮（没有高亮时不重下发，避免空转）。 / Clear deck selection highlight (no-op if already empty). */
  clearSelection(): void {
    if (this.selection == null) return
    this.selection = null
    this.syncLayers()
  }

  /** 注册/更新一个 deck 出图层：登记 spec + 预处理轨迹缓存 + 重建层 + 下发；轨迹层则启动动画循环。 / Register or update a deck chart layer, rebuild cache, sync overlay, and start trips loop if needed. */
  upsertOut(spec: DeckChartSpec): void {
    this.deckRegistry[spec.id] = spec
    if (spec.mode === 'trips') {
      this.tripsDatasetCache[spec.id] = prepareTripsDataset(spec.geojson, spec.color)
      if (spec.params?.basePath !== undefined) {
        this.tripsShowBasePath = Boolean(spec.params.basePath)
      }
    } else {
      delete this.tripsDatasetCache[spec.id]
    }
    this.buildLayer(spec)
    this.syncLayers()
    this.startTripsLoop()
    this.notifyTripsListeners(true)
  }

  /** 移除一个 deck 出图层（模式切回 maplibre / 图层删除）。同时清掉 raw 三件套与 raw 运行期取数状态
   *  （尾随合并 / 失败重试定时器 / 在途），语义与原 removeDeckLayer 一致。
   *  Remove a deck layer (chart + raw runtime state + timers) when deleted or switched back to MapLibre. */
  removeOut(id: string): void {
    const rt = this.rawGet(id)
    if (!this.deckRegistry[id] && !this.deckLayerCache[id] && rt?.spec == null
      && !(rt?.hasRuntime() ?? false) && !(rt?.managed ?? false)) return
    const wasTrips = this.deckRegistry[id]?.mode === 'trips'
    delete this.deckRegistry[id]
    delete this.deckLayerCache[id]
    delete this.tripsDatasetCache[id]
    if (rt) rt.clearRetryTimer()
    this.raw.delete(id)
    this.syncLayers()
    if (wasTrips) this.notifyTripsListeners(true)
  }

  /** 清掉某 id 的「deck 原始数据路径」（arrow/geojson）注册表与表缓存：切到 deck 出图 / maplibre 形态前调用，
   *  避免 syncRawTiers/rebuild 把旧形态画回去。
   *  Clear raw Arrow/GeoJSON runtime state for `id` before switching to deck chart or MapLibre rendering. */
  clearRaw(id: string): void {
    const rt = this.rawGet(id)
    if (rt) rt.clearRetryTimer()
    this.raw.delete(id)
  }

  /** 清掉某 id 的「deck 出图」注册表（arc/trips/wall/radial）：切到 raw / maplibre 形态前调用，
   *  防止 trips 动画/同步循环每帧把旧出图层覆盖回 deckLayerCache（把新 raw 层顶掉）。
   *  Clear deck chart registry entry for `id` before switching to raw or MapLibre rendering. */
  clearOut(id: string): void {
    const wasTrips = this.deckRegistry[id]?.mode === 'trips'
    delete this.deckRegistry[id]
    delete this.tripsDatasetCache[id]
    if (wasTrips) this.notifyTripsListeners(true)
  }

  // ---- deck 原始数据路径（>10 万点图层 / arrow 大文件） ---- / ---- Deck raw data path (>100k features / Arrow files) ----

  /** deck 出图注册表里某 id 的当前可见性（无注册返回 undefined；供 MapView 判断「只有变化才重建」）。 / Current visibility of `id` in deck chart registry (undefined if unregistered). */
  outVisibleOf(id: string): boolean | undefined {
    return this.deckRegistry[id]?.visible
  }

  /** deck 原始数据路径注册表里某 id 的当前可见性（无注册返回 undefined；供 MapView 判断「只有变化才重建」）。 / Current visibility of `id` in raw deck registry (undefined if unregistered). */
  rawVisibleOf(id: string): boolean | undefined {
    return this.rawGet(id)?.spec?.visible
  }

  /** 该 id 是否已注册 raw 原始数据路径（MapView 据此决定 rebuild vs upsert）。 / Whether `id` has active raw spec data registered. */
  hasRaw(id: string): boolean {
    return this.rawGet(id)?.spec != null
  }

  /** raw arrow 图层当前缓存表（点选属性回查用；无表返回 null）。 / Cached Arrow Table for `id` (used for click attribute lookup). */
  arrowTableFor(id: string): Table | null {
    return this.rawGet(id)?.table ?? null
  }

  /** 后台预取下一档（zoom 放大临近阈值时数据提前备好，跨档免等待；失败忽略）。仅无 bbox 全量路径使用。 / Background prefetch next zoom tier (full non-bbox path only; failures ignored). */
  private prefetchRawNext(id: string, totalCount: number, tier: number): void {
    const next = nextArrowCount(tier, totalCount)
    const rt = this.rawGet(id)
    if (next == null || rt?.prefetch[next]) return
    void (async () => {
      try {
        const res = await fetch(sessionUrl(this.host.getSessionId(), `/webgis/arrow?id=${encodeURIComponent(id)}&max=${next}`), { cache: 'no-store' })
        if (res.ok) {
          const t = tableFromIPC(new Uint8Array(await res.arrayBuffer()))
          const r = this.rawGet(id)
          if (r) r.prefetch[next] = t
        }
      } catch {
        // 预取失败忽略（下次跨档再拉） / Ignore prefetch errors (will fetch normally on tier transition)
      }
    })()
  }

  /** 当前视野 bbox（map 存在且 loaded → getBounds 直接算；**不再外扩**，外扩只在覆盖判定时按需做）。
   *  map 未就绪 / 取界失败返回 null = 走旧全档位路径（bbox=null）。
   *  Current unpadded viewport bbox (returns null when map is unready, falling back to full-tier path). */
  private currentViewBbox(): Bbox | null {
    const map = this.map
    if (!map || !map.loaded()) return null
    try {
      const b = map.getBounds()
      return { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() }
    } catch {
      return null
    }
  }

  /** 按「档位 + 当前视野」拉取 arrow 表并下发（zoom 分级密度 + 视口裁剪）：成功替换图层缓存并 sync，返回 true；
   *  失败不动旧图层，返回 false。同层**串行**：同键在途去重直接返回；异键在途不再并发起第二个请求，把新键记入
   *  pendingRaw 做**尾随合并**（本请求结束后的 finally 里补拉最新一次），调用方照旧视为「当前未就绪」即可。
   *  陈旧结果丢弃（已被清理/取代时不再写入），`windowOf/lastViewKey` 只在成功时写入。带视野（bbox）路径不预取
   *  下一档（视野会变，预取价值低）；无 bbox 全量路径保留预取。
   *  Fetch Arrow table by zoom tier + optional viewport bbox with per-layer serialization and trailing coalescing. */
  private async fetchRawArrow(s: LayerSummary, spec: GeoArrowSpec, tier: number, bbox: string | null): Promise<boolean> {
    const id = s.id
    const rt = this.rawOf(id)
    const key = `${tier}|${bbox ?? ''}`
    const inFlight = rt.fetching
    if (inFlight != null) {
      // 同层已有在途请求（同键去重 / 异键尾随合并）：都不新起第二个请求。 / Serialize per layer: dedupe same key or coalesce different key into `pending`.
      if (inFlight === key) return false // 同键在途去重（保持既有） / Same key already in flight
      rt.pending = key // 异键在途 → 只记入尾随合并队列，等当前请求结束再补拉最新 / Record trailing key to fetch after current request finishes
      return false
    }
    rt.fetching = key
    let failed = false
    try {
      const q = bbox ? `&bbox=${bbox}` : ''
      const res = await fetch(sessionUrl(this.host.getSessionId(), `/webgis/arrow?id=${encodeURIComponent(id)}&max=${tier}${q}`), { cache: 'no-store' })
      if (!res.ok) throw new Error(`status ${res.status}`)
      const table = tableFromIPC(new Uint8Array(await res.arrayBuffer()))
      if (rt.fetching !== key) return false // 已被清理/取代，丢弃陈旧结果 / Cleared or superseded; discard stale response
      rt.table = table
      rt.tier = tier
      rt.lastViewKey = key
      rt.spec = spec
      this.deckLayerCache[id] = makeGeoArrowLayers(spec, table)
      this.syncLayers()
      if (!bbox) this.prefetchRawNext(id, s.totalCount ?? 0, tier)
      return true
    } catch (err) {
      failed = true
      if (rt.fetching === key) this.warn('[MapView] Arrow 分档拉取失败', id, tier, err)
      return false
    } finally {
      // 收尾只属于「本请求仍是该层当前在途（owner）」的请求；已被取代/清理的陈旧请求在此静默退出， / Cleanup applies only while this request still owns `rt.fetching`; superseded or cleared stale requests exit silently here,
      // 由取代它的请求（或 removeOut/clearRaw 的清理）统一负责后续，避免在串行之外再堆叠。 / leaving the follow-up to the request that replaced them (or to removeOut/clearRaw cleanup) so nothing piles up outside the serial pipeline.
      const wasOwner = rt.fetching === key
      if (wasOwner) rt.fetching = null
      if (wasOwner) {
        const pendingKey = rt.pending
        if (pendingKey != null) {
          rt.pending = null
          // 尾随合并：pending 与「当前已渲染键」不同才补拉（用 lastLayers 最新摘要重算，不走陈旧闭包）； / Trailing merge: pull again only when the pending key differs from the currently rendered key (recomputed from the latest lastLayers summary, not a stale closure);
          // pending 与同键在途已被入口短路，故此处只需跟 lastViewKey 比。有 pending 即视为本次已由补拉接管， / the entry point already short-circuits a pending pull for the same key, so only lastViewKey matters here. A pending pull counts as having taken over,
          // 即使本请求失败也不再额外安排空闲重试（补拉若再失败，由补拉自己的 finally 处理）。 / so even a failed request schedules no extra idle retry (if the trailing pull fails too, its own finally handles it).
          if (pendingKey !== rt.lastViewKey) this.pullLatestRawLayer(id)
        } else if (failed) {
          // 失败且无 pending / 无在途 → 空闲单次重试（内部再做 raw arrow 层校验与冷却），解决「停下不渲染」。 / Schedule single idle retry on failure when no trailing pull took over.
          this.scheduleRawAutoRetry(id)
        }
      }
    }
  }

  /** raw deck 图层的统一 spec 构造（颜色/可见性/半径 + 地图样式 + 面图层的自托管 earcut worker URL）。 / Build unified `GeoArrowSpec` for raw deck layers (color/visibility/radius/thematic/style + self-hosted earcut worker URL). */
  private rawArrowSpec(s: LayerSummary): GeoArrowSpec {
    return {
      id: s.id,
      color: s.visualStyle?.fillColor ?? s.fillColor ?? s.color,
      visible: s.visible,
      radius: s.pointRadius,
      // 专题配色：断点与颜色由 host 算好，这里只把配置带给图层构造（见 thematicLut）。 / Thematic styling: breaks & colors precomputed by host.
      ...(s.thematic ? { thematic: s.thematic } : {}),
      ...(s.visualStyle ? { visualStyle: s.visualStyle } : {}),
      ...(s.opacity != null ? { opacity: s.opacity } : {}),
      ...(s.zoomRange ? { zoomRange: s.zoomRange } : {}),
      earcutWorkerUrl: sessionUrl(this.host.getSessionId(), '/webgis/earcut-worker.js'),
    }
  }

  /** deck 原始数据路径（>10 万点图层）：按 Arrow（/webgis/arrow 二进制）或 geojson（materialized 大层）直接吃 deck 原始点。
   *  首次/数据变更经 {@link syncRawLayer} force=true 走同一「zoom 档 + 视野门控」核心（忽略覆盖/同键去重，必拉一次）；
   *  Arrow 拉取失败回退 geojson 原始点（arrow 图层此前不拉 geojson，失败时补拉抽样兜底）；图层实例缓存进 deckLayerCache。
   *  Upsert a raw large layer via binary Arrow (`/webgis/arrow`) or materialized GeoJSON, falling back to sampled GeoJSON if Arrow fails. */
  async upsertRaw(s: LayerSummary, geojson: FeatureCollection | null): Promise<void> {
    this.rememberLayer(s) // 记录该层最新摘要：后续尾随补拉/失败空闲重试据此找该层（而非陈旧闭包） / Record latest summary for trailing pulls and auto-retries
    // 先登记「raw 管理意图」再拉数据：spec（=已出数据）在首次 Arrow 失败且 geojson 兜底也没有时会一直为空， / Mark the raw "management intent" before fetching: spec (= rendered data) stays empty when the first Arrow fetch fails and there is no GeoJSON fallback,
    // 若 retry/refresh 都只看 spec，首拉失败就永远不自愈；managed 让「失败空闲重试」与「pan/zoom 重触发」都生效。 / and if retry/refresh only looked at spec a failed first fetch could never heal; managed makes both idle retry and pan/zoom re-trigger work.
    // removeOut/clearRaw/dispose 会删除整条 runtime——图层被删/切形态后不再重试/重拉。 / removeOut/clearRaw/dispose delete the whole runtime, so a removed or re-shaped layer is never retried or refetched.
    const rt = this.rawOf(s.id)
    rt.managed = true
    const spec = this.rawArrowSpec(s)
    let fc = geojson
    if (s.dataFormat === 'arrow') {
      const zoom = this.map?.getZoom() ?? 0
      if (!(await this.syncRawLayer(s, zoom, false, true))) {
        // 兜底渲染的是全量抽样 geojson（不再是某视野窗口的 arrow），清掉窗口避免后续覆盖跳过误判 / Clear viewport window when falling back to full sampled GeoJSON
        rt.window = null
        // Arrow 失败兜底：补拉抽样 geojson（进 MapView dataCache，颜色/可见性 rebuild 也能复用） / Fallback: fetch sampled GeoJSON and cache in MapView
        if (!fc) {
          try {
            const gres = await fetch(sessionUrl(this.host.getSessionId(), `/webgis/gis-result?id=${encodeURIComponent(s.id)}`), { cache: 'no-store' })
            if (gres.ok) {
              fc = (await gres.json()) as FeatureCollection
              this.host.onArrowFallbackGeojson?.(s.id, fc)
            }
          } catch (err) {
            this.warn('[MapView] Arrow 回退 geojson 也失败', s.id, err)
          }
        }
      }
    }
    if (fc) {
      this.deckLayerCache[s.id] = makeRawGeojsonLayers(spec, fc)
      rt.spec = spec
      this.syncLayers()
    }
  }

  /** 依决策执行（fetch / 预取换档 / skip）；返回是否已具备有效渲染数据。
   *  fetch 失败保持旧渲染层与 window 不变并返回 false（由调用方决定兜底）。
   *  Execute raw sync decision (`fetch` / `consume` prefetch / `skip`); returns true when valid render data is ready. */
  private async applyRawSync(s: LayerSummary, spec: GeoArrowSpec, tier: number, d: RawSyncDecision): Promise<boolean> {
    if (d.kind === 'skip') return true
    const rt = this.rawOf(s.id)
    if (d.kind === 'consume') {
      const prefetched = rt.prefetch[tier]
      if (!prefetched) return true
      delete rt.prefetch[tier]
      rt.table = prefetched
      rt.tier = tier
      rt.lastViewKey = `${tier}|`
      rt.spec = spec
      this.deckLayerCache[s.id] = makeGeoArrowLayers(spec, prefetched)
      this.syncLayers()
      this.prefetchRawNext(s.id, s.totalCount ?? 0, tier)
      return true
    }
    const ok = await this.fetchRawArrow(s, spec, tier, d.bbox)
    if (ok && d.bbox != null) {
      // 记录本次成功拉到的取数窗口（bbox 即 need 的 3 位小数序列化；覆盖判定带 COVER_MARGIN_DEG 补偿舍入） / Record fetched viewport window on success
      rt.window = windowFromBbox(d.bbox, tier)
    }
    return ok
  }

  /** 单层统一取数核心（zoomend / moveend 防抖 / 首拉都汇到这；各自幂等）。
   *  force=true：忽略覆盖/同键去重强制拉（首拉、数据变更），但门控仍决定带不带 bbox。
   *  Unified per-layer fetch core for `zoomend`, debounced `moveend`, and initial load (`force=true` bypasses coverage/dedupe). */
  private async syncRawLayer(s: LayerSummary, zoom: number, allowPrefetchConsume: boolean, force = false): Promise<boolean> {
    if (s.dataFormat !== 'arrow' || s.renderer !== 'deck') return true
    const spec = this.rawArrowSpec(s)
    const tier = arrowCountForZoom(zoom, s.totalCount ?? 0)
    const view = this.currentViewBbox()
    const d = decideRawSync(this.rawOf(s.id), s, tier, zoom, view, allowPrefetchConsume, force)
    return this.applyRawSync(s, spec, tier, d)
  }

  /** 记录某层最新摘要（upsertRaw 单层场景）：已存在则原位替换，否则追加（refreshRawLayers 走整表替换）。 / Upsert single layer summary into `lastLayers`. */
  private rememberLayer(s: LayerSummary): void {
    const i = this.lastLayers.findIndex((l) => l.id === s.id)
    if (i >= 0) this.lastLayers[i] = s
    else this.lastLayers.push(s)
  }

  /** 用 lastLayers 里该层**最新**摘要重走一次统一取数核心（不强制、不走预取换档）：尾随合并补拉 / 失败空闲重试共用入口。
   *  图层已不在 lastLayers / 已非 raw arrow / 已不在 raw 管理态（图层被删/切形态）→ 忽略。
   *  Re-run `syncRawLayer` using the latest summary in `lastLayers` (shared by trailing pulls and idle retries). */
  private pullLatestRawLayer(id: string): boolean {
    const rt = this.rawOf(id)
    if (rt.fetching) return false // 已有在途（含刚被其它路径启动的），避免在串行之外再堆叠 / Already in flight
    const s = this.lastLayers.find((l) => l.id === id)
    if (!s || s.dataFormat !== 'arrow' || s.renderer !== 'deck') return false
    if (!rt.managed) return false // 不再要求已出数据：首拉失败（spec 空）也要允许重试 / Allow retry even when initial fetch failed (`spec` is still null)
    const zoom = this.map?.getZoom() ?? 0
    void this.syncRawLayer(s, zoom, false)
    return true
  }

  /** 失败空闲重试：一次 fetch 失败且无尾随合并接管时，延迟 ~800ms 用最新摘要补拉一次（解决「停下不渲染直至再平移」）。
   *  冷却：距上次**实际执行**的自动重试 <1500ms 不再自动重试；用户手动平移/缩放触发的正常决策不走这里、不受冷却限制。
   *  Schedule a delayed (~800ms) idle auto-retry after a failed fetch, subject to a 1500ms cooldown. */
  private scheduleRawAutoRetry(id: string): void {
    const s = this.lastLayers.find((l) => l.id === id)
    if (!s || s.dataFormat !== 'arrow' || s.renderer !== 'deck') return
    const rt = this.rawOf(id)
    if (!autoRetryEligible(rt, Date.now())) return // 在途 / 待合并 / 已有定时器 / 冷却中 / 非管理态 / Ineligible (in-flight, pending, timer active, cooling down, or unmanaged)
    rt.retryTimer = window.setTimeout(() => {
      rt.retryTimer = null
      rt.lastAutoRetryAt = Date.now() // 实际执行时刻计入冷却，慢失败也不会死循环 / Record actual execution timestamp for cooldown
      this.pullLatestRawLayer(id)
    }, RAW_RETRY_DELAY_MS)
  }

  /** 统一刷新入口：遍历 raw arrow 层按「当前 zoom 档 + 视野」逐层取数。
   *  zoomend 驱动的 syncRawTiers 与 moveend 防抖驱动的 viewportRefresh 都汇到这里；去重由
   *  decideRawSync 的 lastViewKey / fetching / window 覆盖判定兜底，同键/窗口内不再重复拉。
   *  Refresh all managed raw Arrow layers for the current zoom tier and viewport. */
  private refreshRawLayers(layers: LayerSummary[], allowPrefetchConsume: boolean): void {
    this.lastLayers = layers // 记录最新摘要：尾随补拉 / 失败空闲重试按它找该层最新摘要（而非陈旧闭包） / Store latest layer summaries
    const map = this.map
    if (!map) return
    const zoom = map.getZoom()
    // 遍历「raw 管理意图」而非已出数据：首次失败后 spec 为空的层（从未出过数据）平移/缩放也能重新触发拉取。 / Iterate `managed` entries so layers whose first fetch failed still retry on pan/zoom.
    for (const rt of this.raw.values()) {
      if (!rt.managed) continue
      const s = layers.find((l) => l.id === rt.id)
      if (!s || s.dataFormat !== 'arrow' || s.renderer !== 'deck') continue
      void this.syncRawLayer(s, zoom, allowPrefetchConsume)
    }
  }

  /** zoom 分级密度：缩放结束 → 汇入统一取数核心（跨档/跨窗口才重拉；同档且在窗口内由覆盖判定跳过）。 / Sync raw zoom tiers on `zoomend` (allows consuming prefetched tables). */
  syncRawTiers(layers: LayerSummary[]): void {
    this.refreshRawLayers(layers, true)
  }

  /** 视野变化（pan/zoom moveend，外部已做 ~350ms 尾随防抖）：汇入统一取数核心。
   *  小平移仍在已加载窗口内 → 覆盖判定跳过（零请求零替换）；跨出窗口才拉新窗口并替换该层。
   *  Refresh raw layers on debounced `moveend` (skips fetch if still within covered window). */
  viewportRefresh(layers: LayerSummary[]): void {
    this.refreshRawLayers(layers, false)
  }

  /** 重建 raw deck 图层（可见性/颜色/地图样式变更时用缓存数据，避免重新拉取）。geojson 从 host.getCachedData 读（与 dataCache 同一份）。 / Rebuild raw deck layers from cached Arrow table or GeoJSON on style/visibility change. */
  rebuildRaw(s: LayerSummary): void {
    const rt = this.rawGet(s.id)
    const existing = rt?.spec
    if (!rt || !existing) return
    const spec = this.rawArrowSpec(s)
    const table = rt.table
    const geojson = this.host.getCachedData?.(s.id)
    if (table) this.deckLayerCache[s.id] = makeGeoArrowLayers(spec, table)
    else if (geojson) this.deckLayerCache[s.id] = makeRawGeojsonLayers(spec, geojson)
    rt.spec = spec
    this.syncLayers()
  }

  // ---- 点选回查 + 轨迹动画 ---- / ---- Click picking + trips animation ----

  /** proxy overlay.pickObject：deck 层在 maplibre queryRenderedFeatures 里查不到，需同步像素拾取。
   *  缺 overlay 返回 null；pick 异常拦截为日志（避免中断点击处理）。
   *  Proxy `overlay.pickObject` for synchronous pixel picking on deck layers. */
  pickObject(x: number, y: number): DeckPickHit | null {
    if (!this.overlay) return null
    try {
      const hit = this.overlay.pickObject({ x, y, radius: DECK_PICK_RADIUS_PX })
      if (hit) return { picked: hit.picked, layer: hit.layer, index: hit.index }
      return null
    } catch (err) {
      this.warn('[MapView] deck pick 失败', err)
      return null
    }
  }

  /** 可见的轨迹图层列表（按注册顺序）。 / Visible `trips` layer specs in registration order. */
  private visibleTripsSpecs(): DeckChartSpec[] {
    return Object.values(this.deckRegistry).filter((s) => s.mode === 'trips' && s.visible)
  }

  /** 是否还有可见的轨迹图层（驱动动画循环）。 / Whether any visible `trips` layer exists to keep the animation loop running. */
  private hasVisibleTrips(): boolean {
    return this.visibleTripsSpecs().length > 0
  }

  /** 构造当前轨迹播放状态快照（供底部 TripsPlaybackBar 渲染）。 / Build current trips playback state snapshot for `TripsPlaybackBar`. */
  getTripsSnapshot(): TripsPlaybackSnapshot {
    const visible = this.visibleTripsSpecs()
    const primary = visible[0]
    const baseSpeed = primary?.params?.speed ?? 0.1
    const rawPhase = this.tripsTime * baseSpeed
    const progress = this.tripsLoop
      ? tripsProgress(this.tripsTime, baseSpeed)
      : Math.max(0, Math.min(1, rawPhase))
    const ds = primary ? this.tripsDatasetCache[primary.id] : undefined
    return {
      active: visible.length > 0,
      playing: this.tripsPlaying,
      progress,
      speedMultiplier: this.tripsSpeedMultiplier,
      trailFraction: this.tripsTrailFraction,
      showBasePath: this.tripsShowBasePath || Boolean(primary?.params?.basePath),
      loop: this.tripsLoop,
      timeLabel: formatTripsTimestamp(ds, progress),
      layerCount: visible.length,
    }
  }

  /** 订阅轨迹播放条快照（立即推送一次初始态，返回取消订阅函数）。 / Subscribe to trips playback snapshots (pushes initial snapshot immediately; returns unsubscribe fn). */
  onTripsSnapshot(cb: (snap: TripsPlaybackSnapshot) => void): () => void {
    this.tripsListeners.add(cb)
    cb(this.getTripsSnapshot())
    return () => {
      this.tripsListeners.delete(cb)
    }
  }

  private notifyTripsListeners(force = false): void {
    if (this.tripsListeners.size === 0) return
    const now = performance.now()
    if (!force && now - this.lastTripsNotifyAt < 65) return
    this.lastTripsNotifyAt = now
    const snap = this.getTripsSnapshot()
    for (const cb of this.tripsListeners) {
      try { cb(snap) } catch { /* ignore */ }
    }
  }

  /** 立刻按当前 tripsTime / 选项重绘全部轨迹层（暂停或拖动时间轴时也能即时响应）。 / Immediately rebuild and sync all trips layers at current `tripsTime` (for pause/scrub responsiveness). */
  private redrawTripsNow(): void {
    for (const spec of Object.values(this.deckRegistry)) {
      if (spec.mode !== 'trips') continue
      this.buildLayer(spec)
    }
    this.syncLayers()
  }

  /** 播放 / 暂停切换。 / Toggle play / pause. */
  setTripsPlaying(playing: boolean): void {
    this.tripsPlaying = playing
    if (playing) {
      // 非循环模式下若已播到终点，再次点击播放从头开始 / Restart from 0 when pressing play at the end in non-loop mode
      const primary = this.visibleTripsSpecs()[0]
      const baseSpeed = primary?.params?.speed ?? 0.1
      if (!this.tripsLoop && this.tripsTime * baseSpeed >= 1) {
        this.tripsTime = 0
      }
      this.startTripsLoop()
    } else if (this.tripsRaf != null) {
      cancelAnimationFrame(this.tripsRaf)
      this.tripsRaf = null
    }
    this.notifyTripsListeners(true)
  }

  /** 手动拖动时间轴到指定进度（0~1）。 / Scrub timeline manually to a normalized progress (0~1). */
  setTripsProgress(progress: number): void {
    const p = Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0))
    const primary = this.visibleTripsSpecs()[0]
    const baseSpeed = Math.max(1e-4, primary?.params?.speed ?? 0.1)
    this.tripsTime = p / baseSpeed
    this.redrawTripsNow()
    this.notifyTripsListeners(true)
  }

  /** 设置播放倍速（0.25~20）。 / Set playback speed multiplier (0.25~20). */
  setTripsSpeedMultiplier(mult: number): void {
    if (!Number.isFinite(mult) || mult <= 0) return
    this.tripsSpeedMultiplier = Math.max(0.25, Math.min(20, mult))
    this.notifyTripsListeners(true)
  }

  /** 设置拖尾占周期比例（0.03~0.8）。 / Set trail fraction of loop duration (0.03~0.8). */
  setTripsTrailFraction(frac: number): void {
    if (!Number.isFinite(frac)) return
    this.tripsTrailFraction = Math.max(0.03, Math.min(0.8, frac))
    this.redrawTripsNow()
    this.notifyTripsListeners(true)
  }

  /** 切换是否叠加半透明全路径静态底线。 / Toggle translucent full-path static base line overlay. */
  setTripsShowBasePath(show: boolean): void {
    this.tripsShowBasePath = show
    // 同步清理图层级 basePath 覆盖，让开关可双向生效 / Sync per-layer `basePath` param so the toggle works bidirectionally
    for (const spec of Object.values(this.deckRegistry)) {
      if (spec.mode === 'trips' && spec.params?.basePath !== undefined) {
        spec.params = { ...spec.params, basePath: show ? 1 : 0 }
      }
    }
    this.redrawTripsNow()
    this.notifyTripsListeners(true)
  }

  /** 切换循环播放。 / Toggle loop playback. */
  setTripsLoop(loop: boolean): void {
    this.tripsLoop = loop
    this.notifyTripsListeners(true)
  }

  /** 轨迹动画循环：rAF 推进 tripsTime → 复用预计算缓存更新 TripsLayer currentTime → 下发；无可见轨迹或暂停时自停。 / rAF trips animation loop: advance `tripsTime`, update `currentTime` via cached dataset, and self-stop when paused or hidden. */
  private startTripsLoop(): void {
    if (this.tripsRaf != null) return
    if (!this.tripsPlaying || !this.hasVisibleTrips()) return
    let last = performance.now()
    const step = (now: number): void => {
      const dt = Math.min(0.1, (now - last) / 1000)
      last = now
      this.tripsTime += dt * this.tripsSpeedMultiplier
      const primary = this.visibleTripsSpecs()[0]
      const baseSpeed = primary?.params?.speed ?? 0.1
      if (!this.tripsLoop && this.tripsTime * baseSpeed >= 1) {
        this.tripsTime = 1 / Math.max(1e-4, baseSpeed)
        this.tripsPlaying = false
        this.redrawTripsNow()
        this.tripsRaf = null
        this.notifyTripsListeners(true)
        return
      }
      this.redrawTripsNow()
      this.notifyTripsListeners(false)
      if (this.tripsPlaying && this.hasVisibleTrips()) this.tripsRaf = requestAnimationFrame(step)
      else this.tripsRaf = null
    }
    this.tripsRaf = requestAnimationFrame(step)
  }

  /** 卸载清理：取消轨迹动画循环与全部失败空闲重试定时器、清空 raw 运行期取数状态、置空 overlay/map 引用
   *  （不做 map.remove——地图生命周期归 MapView）。
   *  Dispose controller: cancel rAF & retry timers, clear caches/listeners, and release overlay/map refs (MapView owns `map.remove`). */
  dispose(): void {
    if (this.tripsRaf != null) cancelAnimationFrame(this.tripsRaf)
    this.tripsRaf = null
    this.tripsDatasetCache = {}
    this.tripsListeners.clear()
    for (const rt of this.raw.values()) rt.clearRetryTimer()
    this.raw.clear()
    this.selection = null
    this.lastLayers = []
    this.overlay = null
    this.map = null
  }
}
