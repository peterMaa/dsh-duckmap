/**
 * host 侧地图截图相关：模型图像能力探测、截图元信息换算、前端上报截图的解析。
 * 拆分自 src/index.ts：依赖 ctx.attachments / ctx.llm、geo.js 的像素↔经纬度换算与 session-state 类型。
 *
 * Host-side map screenshot helpers: model image-capability probing, screenshot metadata conversion, and
 * parsing of screenshots reported by the frontend.
 * Extracted from src/index.ts: depends on ctx.attachments / ctx.llm, geo.js pixel<->lng/lat conversion,
 * and session-state types.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type { GeoViewport } from './geo.js'
import { unprojectCssToLngLat } from './geo.js'
import type { PickScreenshot, WebgisState } from './session-state.js'
import type { GisLayer } from './geo-processing.js'

/** 工具输出 canonical 值里携带的截图元信息（render 用它构造图片块与换算提示文本）。 / Screenshot metadata carried in the tool output's canonical value (render builds the image block and conversion hint text from it). */
export interface ScreenshotMeta {
  width: number
  height: number
  scale: number
  pin: { x: number; y: number }
  /** 图上是否画了红点（只有用户手动点击底图才画）。决定文案里提不提「红点」。 / Whether a red dot is drawn on the image (only when the user clicked the basemap manually); controls whether the wording mentions the marker. */
  pinned: boolean
  /** 截图四角换算出的地理覆盖范围（文本模型不真看图也能据此推断区域）。 / Geographic extent derived from the screenshot's four corners (lets text-only models infer the area without really seeing the image). */
  extent: { west: number; south: number; east: number; north: number }
  ref: ImageAttachmentRef
}

/** (provider:model) → 是否支持图像输入的缓存，避免每次工具调用都解析模型。 / Cache of (provider:model) -> image-input support, so the model need not be resolved on every tool call. */
const imageCapabilityCache = new Map<string, boolean>()

/** 保留少量已交付截图的引用和视口，不受后续地图点击影响。 / Keep references and viewports of a few already-delivered screenshots so later map clicks cannot alter them. */
export function rememberScreenshot(state: WebgisState, id: number, shot: PickScreenshot): void {
  const screenshots = state.screenshots
  screenshots.delete(id)
  screenshots.set(id, shot)
  if (screenshots.size > 4) screenshots.delete(screenshots.keys().next().value!)
}

/** 一个可见图层在「当前画面」里的摘要。 / Digest of one visible layer as it appears in the current frame. */
export interface LayerDigest {
  id: string
  name: string
  geometryTypes: string[]
  featureCount: number
  /** 画面上这一层的颜色（填充色优先）——**视觉模型靠它把图上的色块对应到具体图层**，所以必须给当前值。 / Color of this layer on screen (fill color preferred) — **vision models map on-image patches to layers by it**, so it must be the current value. */
  color: string
  /** 当前展示方式（points/plane/hex/arc/trips/wall/radial）。 / Current display mode (points/plane/hex/arc/trips/wall/radial). */
  mode: string
  bbox: number[] | null
  /** 是否与当前视野相交（false = 图层可见但此刻不在画面内）。 / Whether it intersects the current view (false = visible layer that is currently off-screen). */
  inView: boolean
  /** 大文件抽样展示时的真实总行数。 / True total row count when a large file is shown as a sample. */
  totalCount?: number
}

export interface LayerDigestResult {
  /** 可见图层（视野内的排在前面）。隐藏图层不在图上，不列入。 / Visible layers, in-view first; hidden layers are not on the map and are excluded. */
  items: LayerDigest[]
  /** 可见但不在当前视野内的图层数。 / Number of visible layers that are outside the current view. */
  offView: number
  /** 已隐藏（不在图上）的图层数。 / Number of hidden layers (not on the map). */
  hidden: number
}

/** 两个 [w,s,e,n] 包围盒是否相交；任一侧缺 bbox 视为无法判断 → 交给调用方按 true 处理。 / Whether two [w,s,e,n] bounding boxes overlap; a missing bbox on either side is indeterminate and handled as true by the caller. */
function bboxOverlaps(a: number[], b: number[]): boolean {
  return !(a[2]! < b[0]! || a[0]! > b[2]! || a[3]! < b[1]! || a[1]! > b[3]!)
}

/**
 * 「当前图上有什么」的图层摘要：只列**可见**图层，按「视野内 → 要素多」排序，
 * 并诚实地报出视野外与已隐藏的数量（不过滤掉、也不假装它们不存在）。
 * bbox 缺任一（视野未知 / 空图层）时按 inView=true 处理 —— 宁可不说，也不误报"不在画面里"。
 *
 * "What is on the map right now" layer digest: lists only **visible** layers, sorted by in-view first and
 * then by feature count, and honestly reports how many are off-view or hidden (neither filtered out nor ignored).
 * A missing bbox (unknown view / empty layer) is treated as inView=true — better silent than a false "off-screen".
 */
export function layerDigest(layers: GisLayer[], view: number[] | null): LayerDigestResult {
  const items: LayerDigest[] = []
  let hidden = 0
  let offView = 0
  for (const l of layers) {
    if (!l.visible) { hidden++; continue }
    const bbox = l.bbox as number[] | null
    const inView = !view || !bbox ? true : bboxOverlaps(bbox, view)
    if (!inView) offView++
    items.push({
      id: l.id,
      name: l.name,
      geometryTypes: l.geometryTypes ?? [],
      featureCount: l.featureCount,
      // 填充色优先：面上看到的色块就是 fillColor（缺省才回落到整体色） / Fill color first: the patch seen on a polygon is fillColor (falls back to the overall color only when unset)
      color: l.fillColor ?? l.color,
      mode: l.mode,
      bbox,
      inView,
      ...(l.materialized === false && l.totalCount != null ? { totalCount: l.totalCount } : {}),
    })
  }
  items.sort((a, b) => (a.inView === b.inView ? b.featureCount - a.featureCount : a.inView ? -1 : 1))
  return { items, offView, hidden }
}

/** 图层摘要 → 给模型看的一行（文本模型/视觉模型都要靠它把色块对上图层）。 / Layer digest to a single model-facing line (both text and vision models rely on it to match color patches to layers). */
export function digestLine(d: LayerDigest): string {
  const kind = d.geometryTypes.length ? d.geometryTypes.join('/') : '无几何'
  const sampled = d.totalCount != null ? `（抽样显示，共 ${d.totalCount} 行）` : ''
  return `${d.name}（id=${d.id}，${kind}，${d.featureCount} 个要素${sampled}，颜色 ${d.color}，展示 ${d.mode}）`
    + (d.inView ? '' : '【不在当前视野内】')
}

/** 查询当前 agent 所用模型是否支持图像输入；未知/解析失败保守返回 false（不附截图，避免文本模型炸对话）。 / Whether the current agent's model accepts image input; unknown or failed resolution conservatively returns false (no screenshot attached, so text-only models don't break the conversation). */
export async function modelSupportsImage(ctx: Context, exec: { agent?: { options?: { provider?: string; model?: string } } }): Promise<boolean> {
  const provider = exec.agent?.options?.provider
  const model = exec.agent?.options?.model
  if (!provider || !model) return false
  const key = `${provider}:${model}`
  const cached = imageCapabilityCache.get(key)
  if (cached !== undefined) return cached
  let supported = false
  try {
    const info = await ctx.llm.resolveModelInfo(provider, model)
    supported = info.inputModalities?.includes('image') ?? false
  } catch {
    supported = false
  }
  imageCapabilityCache.set(key, supported)
  return supported
}

/** 把 PickScreenshot 投影为工具输出可携带的元信息（attachmentId 可 JSON 化，render 再还原成 ImageBlock）。 / Project a PickScreenshot into JSON-safe metadata for the tool output (attachmentId stays serializable; render restores it into an ImageBlock). */
export function screenshotMeta(shot: PickScreenshot): ScreenshotMeta {
  const w = shot.ref.width
  const h = shot.ref.height
  const cssW = w / shot.scale
  const cssH = h / shot.scale
  const corners = [
    unprojectCssToLngLat(shot.viewport, 0, 0),
    unprojectCssToLngLat(shot.viewport, cssW, 0),
    unprojectCssToLngLat(shot.viewport, 0, cssH),
    unprojectCssToLngLat(shot.viewport, cssW, cssH),
  ]
  const lngs = corners.map((c) => c.lng)
  const lats = corners.map((c) => c.lat)
  return {
    width: w,
    height: h,
    scale: shot.scale,
    pin: shot.pin,
    pinned: shot.pinned === true,
    extent: {
      west: Math.min(...lngs),
      east: Math.max(...lngs),
      south: Math.min(...lats),
      north: Math.max(...lats),
    },
    ref: {
      attachmentId: shot.ref.attachmentId,
      mediaType: shot.ref.mediaType,
      bytes: shot.ref.bytes,
      width: w,
      height: h,
      name: shot.ref.name,
    },
  }
}

/** 解析前端上报的截图：base64 dataURL → 附件服务持久化 → PickScreenshot。解析失败返回 null。 / Parse a frontend-reported screenshot: base64 dataURL -> persist via the attachment service -> PickScreenshot; returns null on failure. */
export async function parseScreenshot(ctx: Context, raw: unknown): Promise<PickScreenshot | null> {
  if (!raw || typeof raw !== 'object') return null
  const s = raw as Record<string, unknown>
  const dataUrl = typeof s.dataUrl === 'string' ? s.dataUrl : ''
  const decoded = decodeDataUrl(dataUrl)
  const viewport = parseViewport(s.viewport)
  if (!decoded || !viewport) return null
  const scale = toFiniteNum(s.scale, 1) > 0 ? toFiniteNum(s.scale, 1) : 1
  const p = s.pin as Record<string, unknown> | null
  const pin = p && typeof p === 'object'
    ? { x: toFiniteNum(p.x, 0), y: toFiniteNum(p.y, 0) }
    : { x: 0, y: 0 }
  const ref = await ctx.attachments.saveImage({ data: decoded.bytes, mediaType: decoded.mediaType, name: 'webgis-map' })
  return { ref, scale, pin, viewport, pinned: s.pinned === true }
}

/** 解析并校验截图视口（中心为 [lng, lat] 数组），缺失/非法返回 null。 / Parse and validate a screenshot viewport (center given as [lng, lat]); returns null when missing or invalid. */
export function parseViewport(raw: unknown): GeoViewport | null {
  if (!raw || typeof raw !== 'object') return null
  const v = raw as Record<string, unknown>
  const width = toFiniteNum(v.width, NaN)
  const height = toFiniteNum(v.height, NaN)
  const zoom = toFiniteNum(v.zoom, NaN)
  const bearing = toFiniteNum(v.bearing, 0)
  const pitch = toFiniteNum(v.pitch, 0)
  const centerLng = toFiniteNum(v.centerLng, NaN)
  const centerLat = toFiniteNum(v.centerLat, NaN)
  if (!(width > 0) || !(height > 0) || !(zoom >= 0) || !(zoom <= 30)
    || !Number.isFinite(centerLng) || !Number.isFinite(centerLat)) {
    return null
  }
  return { width, height, zoom, bearing, pitch, centerLng, centerLat }
}

function toFiniteNum(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

/** 解析 base64 dataURL 图片为字节 + 媒体类型；非法返回 null。 / Decode a base64 dataURL image into bytes plus media type; returns null when invalid. */
export function decodeDataUrl(dataUrl: string): { bytes: Uint8Array; mediaType: ImageMediaType } | null {
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(dataUrl)
  if (!m) return null
  const buf = Buffer.from(m[2] ?? '', 'base64')
  if (!buf.length) return null
  return {
    bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
    mediaType: m[1]!.toLowerCase() as ImageMediaType,
  }
}
