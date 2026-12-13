/**
 * deck.gl 出图图层构造：弧线图 / 轨迹图（原生 TripsLayer）/ 围墙图 / 辐射图。
 * deck.gl visualization layer builders: arc / trips (native TripsLayer) / wall / radial.
 *
 * 依赖 @deck.gl/layers + @deck.gl/geo-layers（不拉 aggregation-layers，热力图仍是 maplibre 原生）。
 * 图层由客户端 MapView 在 deck 模式下注册进 deck 注册表，本模块负责把「图层几何 + 出图参数」转成
 * deck Layer 实例（纯配置层，可 Node 直接单测）：
 * Uses `@deck.gl/layers` + `@deck.gl/geo-layers` (heatmaps stay native in MapLibre).
 * Converts layer geometry + visualization params into deck Layer instances (pure config, Node-testable):
 *
 * - arc    弧线图：LineString 每段首尾点连弧（OD 流向），ArcLayer
 *          Arc map: connects start/end of each LineString (OD flow) via ArcLayer
 * - trips  轨迹图：@deck.gl/geo-layers 原生 TripsLayer（GPU 渐变发光拖尾），支持归一化时间戳防止
 *                  float32 精度丢失，并可选叠加半透明全路径静态底线（PathLayer）
 *          Trips map: native TripsLayer with GPU glowing trails, normalized timestamps for float32 precision, and optional static base PathLayer
 * - wall   围墙图：面要素拉伸成 3D 半透明围栏/AOI 块（deck 9.3.11 无 WallLayer，用 PolygonLayer extruded 等效），
 *                  PolygonLayer
 *          Wall map: extrudes polygons into 3D translucent AOI blocks via extruded PolygonLayer
 * - radial 辐射图：点要素绕点画米制半径圆（影响范围），ScatterplotLayer
 *          Radial map: draws meter-radius influence circles around points via ScatterplotLayer
 *
 * 权重/半径/高度缺省都按图层 bbox 自动推算，用户/AI 可经 modeParams 覆盖（radius/height/width/speed/trail/basePath）。
 * Default weights/radii/heights are derived from layer bbox and overridable via `modeParams`.
 */
import { ArcLayer, PathLayer, PolygonLayer, ScatterplotLayer } from '@deck.gl/layers'
import { TripsLayer } from '@deck.gl/geo-layers'
import type { Layer } from '@deck.gl/core'
import type { Feature, FeatureCollection, LineString, Point, Polygon } from 'geojson'
import { layerOpacityOf } from './map-render-spec.js'

export type DeckChartMode = 'arc' | 'trips' | 'wall' | 'radial'

/** 一个 deck 出图层所需的最小规格（图层注册表摘要 + 客户端数据缓存 + 出图参数）。 / Minimal spec for a deck visualization layer (registry summary + client data cache + chart params). */
export interface DeckChartSpec {
  /** 图层 id（与图层注册表一致）。 / Layer ID (matches layer registry). */
  id: string
  mode: DeckChartMode
  geojson: FeatureCollection
  bbox: [number, number, number, number] | null
  color: string
  visible: boolean
  /** 出图数值参数：radius=辐射半径米、height=围墙高米、width=线宽像素、speed/trail/fadeTrail/basePath=轨迹动画。 / Numeric chart params: radius (m), height (m), width (px), speed/trail/fadeTrail/basePath (trips animation). */
  params?: Record<string, number>
  /** 图层属性「显示」页的整体不透明度（0.05~1，缺省 1）；作为乘数叠加到本图层的全部 deck 层。 / Overall layer opacity (0.05~1, default 1) multiplied across all deck sublayers. */
  opacity?: number
  /** 可见范围（min/max zoom）；deck.gl 无原生缩放范围，下发时据此门控 visible（见 DeckController）。 / Zoom visibility range (min/max zoom); gates `visible` on dispatch in DeckController. */
  zoomRange?: { min?: number; max?: number }
}

/** 预处理后的单条轨迹数据（时间戳已归一化为从 0 起的相对值，避免 WebGL float32 精度抖动）。 / Preprocessed single trip (timestamps normalized from 0 to avoid WebGL float32 precision jitter). */
export interface PreparedTrip {
  path: [number, number, number][]
  /** 归一化时间戳：(raw - tMin) / timeScale。 / Normalized timestamps: `(raw - tMin) / timeScale`. */
  timestamps: number[]
  /** 原始时间戳（未平移，用于调试/校验）。 / Raw unshifted timestamps (for debugging/validation). */
  rawTimestamps: number[]
  /** 单条轨迹 RGB 颜色（支持 vendor / properties.color 覆盖）。 / Per-trip RGB color (supports vendor / properties.color override). */
  color: [number, number, number]
}

/** 整层轨迹预处理缓存（仅在图层数据/颜色变化时计算一次，rAF 播放期零重建）。 / Layer-wide preprocessed trips cache (computed once on data/color change; zero rebuild during rAF playback). */
export interface PreparedTripsDataset {
  trips: PreparedTrip[]
  /** 原始最小时间戳（合成索引时为 0）。 / Raw minimum timestamp (0 when synthesized from index). */
  tMin: number
  /** 原始最大时间戳。 / Raw maximum timestamp. */
  tMax: number
  /** 时间单位缩放：unix-ms 为 1000（转为秒），其余为 1。 / Time unit scale: 1000 for unix-ms (to seconds), 1 otherwise. */
  timeScale: number
  /** 归一化后的周期总长：max(1, (tMax - tMin) / timeScale)。 / Normalized loop duration: `max(1, (tMax - tMin) / timeScale)`. */
  loopLength: number
  /** 自动识别的时间格式，用于播放条格式化时间读数。 / Auto-detected timestamp kind for playback bar formatting. */
  timeKind: 'unix-ms' | 'unix-s' | 'day-s' | 'relative'
  /** 是否来自数据自带的真实时间戳。 / Whether timestamps come from real data attributes. */
  hasRealTimestamps: boolean
}

/** TripsLayer 播放期覆盖参数（来自底部播放控制条或缓存）。 / TripsLayer playback override options (from playback bar or cache). */
export interface TripsRenderOptions {
  /** 预计算缓存（避免 rAF 每帧重扫 GeoJSON）。 / Precomputed dataset cache (avoids rescanning GeoJSON each rAF frame). */
  prepared?: PreparedTripsDataset
  /** 拖尾长度（归一化时间单位）；未传则优先取 spec.params.trail，其次 15% loopLength。 / Trail length in normalized time units; falls back to `spec.params.trail`, then 15% of `loopLength`. */
  trailLength?: number
  /** 拖尾占周期比例（0.02~1），在未显式给 trailLength 且未给 params.trail 时生效。 / Trail fraction of loop (0.02~1) when neither `trailLength` nor `params.trail` is set. */
  trailFraction?: number
  /** 是否叠加半透明全路径静态底线（可选开关）。 / Whether to overlay a translucent full-path static base line. */
  showBasePath?: boolean
}

/** #rrggbb / #rgb → [r, g, b]；非法输入回退默认橙红 #f97316（与 RESULT_COLORS[0] 一致）。 / Parse #rrggbb / #rgb to [r, g, b]; fall back to #f97316 on invalid input. */
function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '')
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h
  const n = parseInt(full, 16)
  if (!Number.isFinite(n) || full.length !== 6) return [249, 115, 22]
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

/** 从属性中提取单条轨迹颜色（支持 hex、RGB 数组、以及 Deck.gl 官方 NYC Taxi 示例 vendor=0/1）。 / Extract per-trip color from feature properties (hex, RGB array, or NYC Taxi `vendor=0/1`). */
function tripColorFor(
  props: Record<string, unknown> | null | undefined,
  fallbackRgb: [number, number, number],
): [number, number, number] {
  if (!props) return fallbackRgb
  const c = props.color
  if (typeof c === 'string' && /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(c.trim())) {
    return hexToRgb(c.trim())
  }
  if (Array.isArray(c) && c.length >= 3 && c.slice(0, 3).every((v) => typeof v === 'number' && Number.isFinite(v))) {
    return [
      Math.max(0, Math.min(255, Math.round(c[0] as number))),
      Math.max(0, Math.min(255, Math.round(c[1] as number))),
      Math.max(0, Math.min(255, Math.round(c[2] as number))),
    ]
  }
  if (props.vendor !== undefined && props.vendor !== null && props.vendor !== '') {
    const v = Number(props.vendor)
    if (v === 0) return [253, 128, 93]
    if (v === 1) return [23, 184, 190]
  }
  return fallbackRgb
}

/** bbox 短边换算成米（局部米制，规避球面经纬度直接取样形变）。 / Convert bbox shorter side to local meters (avoids spherical lng/lat distortion). */
function bboxShortMeters(bbox: [number, number, number, number] | null): number | null {
  if (!bbox) return null
  const [w, s, e, n] = bbox
  const midLat = (s + n) / 2
  const mPerDegLon = 111320 * Math.cos((midLat * Math.PI) / 180)
  const mPerDegLat = 110540
  return Math.min((e - w) * mPerDegLon, (n - s) * mPerDegLat)
}

// ---- 几何提取 ---- / ---- Geometry extraction ----

/** 坐标对是否有效（x/y 为有限数）。非法坐标（NaN/undefined）会让 deck 图层渲染抛错、中断 interleaved 帧。 / Validate finite [x, y] coordinate pair (NaN/undefined breaks interleaved deck frames). */
function validPos(p: number[] | undefined | null): boolean {
  return !!p && Number.isFinite(p[0]) && Number.isFinite(p[1])
}

/** 只留 LineString / 展开 MultiLineString 成多条 LineString（弧线/轨迹吃线）；含非法坐标的线整条跳过。空/缺数据返回空数组。 / Keep LineStrings and flatten MultiLineStrings (skipping lines with invalid coords). */
function lineFeatures(fc: FeatureCollection | undefined | null): Feature<LineString>[] {
  const out: Feature<LineString>[] = []
  for (const f of fc?.features ?? []) {
    if (!f?.geometry) continue
    if (f.geometry.type === 'LineString') {
      if (f.geometry.coordinates.length >= 2 && f.geometry.coordinates.every((c) => validPos(c))) {
        out.push(f as Feature<LineString>)
      }
    } else if (f.geometry.type === 'MultiLineString') {
      for (const coords of f.geometry.coordinates) {
        if (coords.length >= 2 && coords.every((c) => validPos(c))) {
          out.push({ ...f, geometry: { type: 'LineString', coordinates: coords } } as Feature<LineString>)
        }
      }
    }
  }
  return out
}

/** 只留 Polygon / MultiPolygon（围墙吃面；getPolygon 原样喂 coordinates 即可处理两者）；含非法坐标的面整块跳过。空/缺数据返回空数组。 / Keep Polygons / MultiPolygons for wall layers (skipping polygons with invalid coords). */
function polygonFeatures(fc: FeatureCollection | undefined | null): Feature<Polygon>[] {
  const out: Feature<Polygon>[] = []
  for (const f of fc?.features ?? []) {
    if (!f?.geometry) continue
    if (f.geometry.type === 'Polygon') {
      if (f.geometry.coordinates.every((ring) => ring.every((c) => validPos(c)))) out.push(f as unknown as Feature<Polygon>)
    } else if (f.geometry.type === 'MultiPolygon') {
      if (f.geometry.coordinates.every((poly) => poly.every((ring) => ring.every((c) => validPos(c))))) {
        out.push(f as unknown as Feature<Polygon>)
      }
    }
  }
  return out
}

/** 只留 Point（辐射吃点）；非法坐标的点跳过。空/缺数据返回空数组。 / Keep valid Point features for radial layers. */
function pointFeatures(fc: FeatureCollection | undefined | null): Feature<Point>[] {
  const out: Feature<Point>[] = []
  for (const f of fc?.features ?? []) {
    if (f?.geometry?.type === 'Point' && validPos(f.geometry.coordinates)) out.push(f as Feature<Point>)
  }
  return out
}

// ---- 出图参数默认值 ---- / ---- Default visualization parameters ----

/** 围墙高度（米）：bbox 短边比例钳制 40–500m（突出 AOI，比蜂窝柱略高）。 / Wall height in meters: clamped to 40-500m proportional to bbox short side. */
export function wallHeightFor(bbox: [number, number, number, number] | null, params?: Record<string, number>): number {
  if (params?.height) return params.height
  const short = bboxShortMeters(bbox)
  if (short == null) return 200
  return Math.max(40, Math.min(500, short * 0.05))
}

/** 辐射圆半径（米）：bbox 短边约 1/10（覆盖整个图层范围），可经 params.radius 覆盖。 / Radial circle radius in meters (~1/10 of bbox short side, overridable via `params.radius`). */
export function radialRadiusFor(bbox: [number, number, number, number] | null, params?: Record<string, number>): number {
  if (params?.radius) return params.radius
  const short = bboxShortMeters(bbox)
  if (short == null) return 50000
  return Math.max(500, short / 10)
}

/** 轨迹动画相位（0~1，到 1 回绕）：tripsTime 为已流逝时间（秒，可无限增长），speed 为相位每秒增速。
 *  注意：tripsTime 必须在外部「持续累加、不取模」，这里才乘 speed 再取模——否则相位上限会被压成 speed。
 *  Trips animation phase (0~1 wrap-around): `tripsTime` must accumulate monotonically outside without modulo before multiplying by `speed`. */
export function tripsProgress(tripsTime: number, speed = 0.1): number {
  const v = (tripsTime * speed) % 1
  return v < 0 ? v + 1 : v
}

/** 从一条线要素提取原始路径与时间戳（支持 properties.timestamps/time/times、4D 坐标 [lng,lat,alt,t]、缺省按索引合成）。 / Extract raw 3D path and timestamps from a LineString (properties.timestamps/time/times, 4D coords, or index fallback). */
function extractRawTrip(
  f: Feature<LineString>,
  fallbackRgb: [number, number, number],
): { path: [number, number, number][]; rawTimestamps: number[]; color: [number, number, number]; real: boolean } {
  const coords = f.geometry.coordinates
  const path = coords.map((c) => [c[0]!, c[1]!, Number.isFinite(c[2]) ? c[2]! : 0] as [number, number, number])
  const props = f.properties as Record<string, unknown> | null | undefined
  const tsProp = props?.timestamps ?? props?.time ?? props?.times
  let rawTimestamps: number[] | null = null
  let real = false
  if (Array.isArray(tsProp) && tsProp.length === path.length) {
    const nums = tsProp.map((v) => (typeof v === 'string' && /[-:T]/.test(v) ? Date.parse(v) : Number(v)))
    if (nums.every((n) => Number.isFinite(n))) {
      rawTimestamps = nums
      real = true
    }
  }
  if (!rawTimestamps && coords.every((c) => c.length >= 4 && Number.isFinite(c[3]))) {
    rawTimestamps = coords.map((c) => c[3]!)
    real = true
  }
  if (!rawTimestamps) {
    rawTimestamps = path.map((_, i) => i)
  }
  return {
    path,
    rawTimestamps,
    color: tripColorFor(props, fallbackRgb),
    real,
  }
}

/**
 * 预处理整层轨迹数据：
 * 1. 计算全局 tMin/tMax 与时间格式类型；
 * 2. 将所有时间戳平移并缩放为 `[0, loopLength]` 相对值，规避 WebGL float32 对 Unix 时间戳的精度截断；
 * 3. 保留原始 tMin/timeScale 供底部播放时间轴准确还原真实时钟读数。
 * Preprocess layer-wide trips dataset: detect tMin/tMax & format, shift/scale timestamps into `[0, loopLength]`
 * to avoid WebGL float32 Unix timestamp truncation, and keep `tMin`/`timeScale` for clock readout formatting.
 */
export function prepareTripsDataset(
  fc: FeatureCollection | undefined | null,
  colorHex: string,
): PreparedTripsDataset {
  const fallbackRgb = hexToRgb(colorHex)
  const lines = lineFeatures(fc)
  if (lines.length === 0) {
    return {
      trips: [],
      tMin: 0,
      tMax: 1,
      timeScale: 1,
      loopLength: 1,
      timeKind: 'relative',
      hasRealTimestamps: false,
    }
  }

  const rawList = lines.map((f) => extractRawTrip(f, fallbackRgb))
  let tMin = Infinity
  let tMax = -Infinity
  let hasRealTimestamps = false
  for (const item of rawList) {
    if (item.real) hasRealTimestamps = true
    for (const t of item.rawTimestamps) {
      if (t < tMin) tMin = t
      if (t > tMax) tMax = t
    }
  }
  if (!Number.isFinite(tMin) || !Number.isFinite(tMax)) {
    tMin = 0
    tMax = 1
  }

  let timeKind: PreparedTripsDataset['timeKind'] = 'relative'
  let timeScale = 1
  if (hasRealTimestamps) {
    if (tMin >= 1e12) {
      timeKind = 'unix-ms'
      timeScale = 1000
    } else if (tMin >= 1e9) {
      timeKind = 'unix-s'
    } else if (tMin >= 0 && tMax <= 86400 * 2 && tMax >= 60) {
      timeKind = 'day-s'
    }
  }

  const span = (tMax - tMin) / timeScale
  const loopLength = span > 0 ? span : 1
  // 若数据原本就从 0 开始（或接近 0 且非 Unix 大数），保留原刻度便于外部直觉对齐；大基数则平移到 0 保 float32 精度。 / Keep 0-based scale for small relative values; shift large/Unix timestamps to 0 for float32 precision.
  const shiftBase = (timeKind === 'unix-ms' || timeKind === 'unix-s' || Math.abs(tMin) > 1e5) ? tMin : 0
  const effectiveLoop = shiftBase === 0 ? Math.max(1, tMax / timeScale) : loopLength

  const trips: PreparedTrip[] = rawList.map((item) => ({
    path: item.path,
    rawTimestamps: item.rawTimestamps,
    timestamps: item.rawTimestamps.map((t) => (t - shiftBase) / timeScale),
    color: item.color,
  }))

  return {
    trips,
    tMin: shiftBase,
    tMax,
    timeScale,
    loopLength: effectiveLoop,
    timeKind,
    hasRealTimestamps,
  }
}

/** 将归一化进度（0~1）格式化为人类可读的时间轴读数（如 05:56 / 16:41 / 08:30:12 / 42%）。 / Format normalized progress (0~1) into a human-readable timeline label (e.g. 05:56 / 08:30:12 / 42%). */
export function formatTripsTimestamp(dataset: PreparedTripsDataset | null | undefined, progress: number): string {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0))
  if (!dataset || !dataset.hasRealTimestamps) {
    return `${Math.round(clamped * 100)}%`
  }
  const raw = dataset.tMin + clamped * dataset.loopLength * dataset.timeScale
  const pad2 = (n: number): string => String(Math.floor(n)).padStart(2, '0')
  if (dataset.timeKind === 'unix-ms' || dataset.timeKind === 'unix-s') {
    const ms = dataset.timeKind === 'unix-ms' ? raw : raw * 1000
    const d = new Date(ms)
    const spanSec = (dataset.tMax - dataset.tMin) / dataset.timeScale
    if (spanSec > 86400) {
      return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
    }
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
  }
  if (dataset.timeKind === 'day-s') {
    const totalSec = Math.max(0, Math.floor(raw))
    const hh = Math.floor(totalSec / 3600) % 24
    const mm = Math.floor((totalSec % 3600) / 60)
    const ss = totalSec % 60
    return dataset.loopLength >= 3600 ? `${pad2(hh)}:${pad2(mm)}` : `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`
  }
  return `T ${Math.round(raw)}`
}

// ---- 图层构造 ---- / ---- Layer builders ----

/** 弧线流量字段候选（opt-in：spec.params.flow 为真才启用映射，避免现有弧线图层因带 value/count 字段意外变色）。 / Candidate flow fields for arcs (opt-in via `spec.params.flow`). */
const FLOW_FIELDS = ['flow', 'value', 'volume', 'count'] as const

/** 取一条线要素的流量值：命中候选字段且可解析为数值时返回该值，否则 NaN。 / Extract numeric flow value from candidate properties, or NaN if absent. */
function flowOf(f: Feature<LineString>): number {
  for (const k of FLOW_FIELDS) {
    const v = f.properties?.[k]
    const n = typeof v === 'number' ? v : Number(v)
    if (Number.isFinite(n)) return n
  }
  return NaN
}

/** 一批线要素的流量峰值；全缺失/全非正返回 0（调用方据此退化为常量样式）。 / Peak flow across line features; returns 0 if all missing/non-positive (falls back to constant styling). */
function maxFlowOf(data: Feature<LineString>[]): number {
  let max = 0
  for (const f of data) {
    const n = flowOf(f)
    if (Number.isFinite(n) && n > max) max = n
  }
  return max
}

/** 弧线图：LineString 首点 → 末点连弧（OD 流向），颜色=图层色（起点实、终点透）。
 *  params.greatCircle 开启大圆（沿地球表面最短路径，OD 流向图标准画法）；
 *  params.flow 开启流量映射：线宽 1~1+width 像素、颜色深浅随 flow/value/volume/count 字段（缺省常量，兼容旧行为）。
 *  Arc layer: connects LineString start -> end (OD flow); supports `params.greatCircle` and `params.flow` width/alpha scaling. */
function makeArcLayer(spec: DeckChartSpec): ArcLayer {
  const [r, g, b] = hexToRgb(spec.color)
  const data = lineFeatures(spec.geojson)
  const flowEnabled = Boolean(spec.params?.flow)
  const maxFlow = flowEnabled ? maxFlowOf(data) : 0
  // 流量映射需要字段有值；全缺失/全 0 时退化为常量（不崩、保持旧样式）。 / Degrade gracefully to constant width/color when flow values are missing or zero.
  const useFlow = flowEnabled && maxFlow > 0
  const baseWidth = spec.params?.width ?? 2
  const peakWidth = spec.params?.width ?? 6
  return new ArcLayer({
    id: `deck-${spec.id}-arc`,
    data,
    getSourcePosition: (f) => f.geometry.coordinates[0] as [number, number],
    getTargetPosition: (f) => f.geometry.coordinates[f.geometry.coordinates.length - 1] as [number, number],
    getSourceColor: useFlow
      ? (f: Feature<LineString>) => [r, g, b, 150 + Math.round((flowOf(f) / maxFlow) * 105)]
      : [r, g, b, 220],
    getTargetColor: useFlow
      ? (f: Feature<LineString>) => [r, g, b, 60 + Math.round((flowOf(f) / maxFlow) * 90)]
      : [r, g, b, 110],
    getWidth: useFlow
      ? (f: Feature<LineString>) => 1 + (flowOf(f) / maxFlow) * peakWidth
      : baseWidth,
    widthUnits: 'pixels',
    greatCircle: Boolean(spec.params?.greatCircle),
    opacity: layerOpacityOf(spec),
    visible: spec.visible,
    pickable: false,
  })
}

/**
 * 轨迹图（原生 @deck.gl/geo-layers TripsLayer）：
 * - 默认按 Deck.gl 官方示例呈现 GPU 渐变发光拖尾（fadeTrail + capRounded + jointRounded）；
 * - 支持可选叠加半透明全路径静态底线（options.showBasePath 或 spec.params.basePath = 1）；
 * - progress（0~1）映射为 currentTime = progress * loopLength；传入预计算 dataset 时 rAF 期零重建数组。
 * Trips layer (native TripsLayer): GPU glowing fade trail with rounded caps/joints, optional static base PathLayer,
 * and zero array allocation per rAF tick when `options.prepared` is supplied.
 */
function makeTripsLayers(
  spec: DeckChartSpec,
  progress: number,
  options?: TripsRenderOptions,
): Layer[] {
  const [r, g, b] = hexToRgb(spec.color)
  const dataset = options?.prepared ?? prepareTripsDataset(spec.geojson, spec.color)
  const clampedProgress = Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0))
  const currentTime = clampedProgress * dataset.loopLength
  const defaultFraction = options?.trailFraction ?? 0.15
  const rawTrail = options?.trailLength
    ?? (spec.params?.trail && spec.params.trail > 0 ? spec.params.trail / dataset.timeScale : undefined)
    ?? Math.max(0.25, dataset.loopLength * defaultFraction)
  const trailLength = Math.max(0.05, rawTrail)
  const fadeTrail = spec.params?.fadeTrail === 0 ? false : true
  const width = spec.params?.width ?? 3
  const showBasePath = options?.showBasePath ?? Boolean(spec.params?.basePath)

  const out: Layer[] = []
  if (showBasePath) {
    out.push(new PathLayer<PreparedTrip>({
      id: `deck-${spec.id}-trips-base`,
      data: dataset.trips,
      getPath: (d) => d.path,
      getColor: [r, g, b, 58],
      widthUnits: 'pixels',
      getWidth: Math.max(1, width * 0.55),
      widthMinPixels: 1,
      capRounded: true,
      jointRounded: true,
      opacity: layerOpacityOf(spec),
      visible: spec.visible,
      pickable: false,
    }))
  }

  out.push(new TripsLayer<PreparedTrip>({
    id: `deck-${spec.id}-trips`,
    data: dataset.trips,
    getPath: (d) => d.path,
    getTimestamps: (d) => d.timestamps,
    getColor: (d) => d.color,
    currentTime,
    trailLength,
    fadeTrail,
    widthUnits: 'pixels',
    getWidth: width,
    widthMinPixels: 2,
    capRounded: true,
    jointRounded: true,
    opacity: 0.92 * layerOpacityOf(spec),
    visible: spec.visible,
    pickable: false,
  }))

  return out
}

/** 围墙图：面要素拉伸成 3D 半透明围栏（deck 9.3.11 无 WallLayer，PolygonLayer extruded 等效 AOI 块）。
 *  高度可经 params.height 覆盖；描边宽可经 params.width（像素）覆盖，缺省 2。
 *  Wall layer: extrudes polygons into 3D translucent fences via PolygonLayer (`params.height`, `params.width`). */
function makeWallLayer(spec: DeckChartSpec): PolygonLayer {
  const [r, g, b] = hexToRgb(spec.color)
  const height = wallHeightFor(spec.bbox, spec.params)
  return new PolygonLayer({
    id: `deck-${spec.id}-wall`,
    data: polygonFeatures(spec.geojson),
    getPolygon: (f) => f.geometry.coordinates,
    extruded: true,
    wireframe: false,
    getElevation: height,
    getFillColor: [r, g, b, 130],
    getLineColor: [r, g, b, 255],
    lineWidthMinPixels: spec.params?.width ?? 2,
    stroked: true,
    opacity: 0.85 * layerOpacityOf(spec),
    visible: spec.visible,
    pickable: false,
  })
}

/** 辐射图：点要素绕点画米制半径圆（影响范围），fill 透 + stroke 实，半径可经 params.radius 覆盖。 / Radial layer: meter-radius influence circles around points (translucent fill + solid stroke, overridable via `params.radius`). */
function makeRadialLayer(spec: DeckChartSpec): ScatterplotLayer {
  const [r, g, b] = hexToRgb(spec.color)
  const radius = radialRadiusFor(spec.bbox, spec.params)
  return new ScatterplotLayer({
    id: `deck-${spec.id}-radial`,
    data: pointFeatures(spec.geojson),
    getPosition: (f) => f.geometry.coordinates as [number, number],
    getRadius: radius,
    radiusUnits: 'meters',
    filled: true,
    stroked: true,
    getFillColor: [r, g, b, 55],
    getLineColor: [r, g, b, 230],
    lineWidthMinPixels: 2,
    opacity: layerOpacityOf(spec),
    visible: spec.visible,
    pickable: false,
  })
}

/** 按 mode 分发出图图层。trips 需要外部传入当前动画进度（0~1）与可选播放控制项。 / Dispatch deck chart layers by mode (`trips` takes current animation progress 0~1 and optional playback controls). */
export function makeDeckChartLayers(
  spec: DeckChartSpec,
  progress = 0,
  tripsOptions?: TripsRenderOptions,
): Layer[] {
  switch (spec.mode) {
    case 'arc':
      return [makeArcLayer(spec)]
    case 'trips':
      return makeTripsLayers(spec, progress, tripsOptions)
    case 'wall':
      return [makeWallLayer(spec)]
    case 'radial':
      return [makeRadialLayer(spec)]
  }
}
