/**
 * 叠加图表符号（饼形 / 条形）纯逻辑 + Canvas2D HiDPI MapLibre 渲染器。
 * Pure logic + Canvas2D HiDPI MapLibre renderer for overlay chart symbols (pie / bar).
 *
 * 采用 MapLibre 原生 `symbol` 图层 + 动态 `map.addImage(..., { pixelRatio: 2 })`：
 * Uses native MapLibre `symbol` layers + dynamic `map.addImage(..., { pixelRatio: 2 })`:
 * - 自动被 `map.getCanvas().toDataURL()` 捕获 → 「导出 PNG」与「发给 Agent」零额外改造即可带出清晰图表；
 *   Automatically captured by `map.getCanvas().toDataURL()` -> crisp charts in PNG export & Send-to-Agent;
 * - 60fps WebGL 缩放平移 + 自动跟随图层 z-order 与显隐开关；
 *   60fps WebGL pan/zoom + follows layer z-order and visibility toggles automatically;
 * - 纯逻辑函数（锚点计算、尺寸缩放、数值/百分比格式化）无 DOM 依赖，可直接 Node 单测。
 *   Pure functions (anchor computation, size scaling, number/percent formatting) have zero DOM dependencies for Node unit tests.
 */
import type { Map as MapLibreMap } from 'maplibre-gl'
import type { Feature, FeatureCollection, Geometry, Position } from 'geojson'
import type { ChartLabelMode, ChartSymbolSpec } from './gis-types.js'
import { RID, SRC_CHART } from './map-render-spec.js'

/** 单层最多绘制的图表符号数量（超出时按总和降序取前 N 个，防止撑爆 WebGL 纹理图集）。 / Max chart symbols rendered per layer (top N by sum descending to avoid overflowing the WebGL sprite atlas). */
export const MAX_CHART_FEATURES = 400

/** 射线法判断点是否在闭合环内。 / Ray-casting point-in-ring test. */
function pointInRing(x: number, y: number, ring: readonly Position[]): boolean {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i]![0]!, yi = ring[i]![1]!
    const xj = ring[j]![0]!, yj = ring[j]![1]!
    const intersect = (yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-12) + xi
    if (intersect) inside = !inside
  }
  return inside
}

/** 计算单个闭合环的面积与质心；若质心落在凹多边形外，沿水平中线取最长内弦中点。 / Compute area and centroid of a closed ring; if centroid falls outside a concave polygon, use midpoint of longest horizontal interior chord. */
function ringAnchor(ring: readonly Position[]): { point: [number, number]; area: number } | null {
  if (!ring || ring.length < 3) return null
  let area2 = 0
  let cx = 0
  let cy = 0
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
  for (let i = 0; i < ring.length; i++) {
    const [x0, y0] = ring[i]!
    const [x1, y1] = ring[(i + 1) % ring.length]!
    if (x0! < minX) minX = x0!
    if (x0! > maxX) maxX = x0!
    if (y0! < minY) minY = y0!
    if (y0! > maxY) maxY = y0!
    const cross = x0! * y1! - x1! * y0!
    area2 += cross
    cx += (x0! + x1!) * cross
    cy += (y0! + y1!) * cross
  }
  const absArea = Math.abs(area2) * 0.5
  let px = absArea > 1e-12 ? cx / (3 * area2) : (minX + maxX) * 0.5
  let py = absArea > 1e-12 ? cy / (3 * area2) : (minY + maxY) * 0.5
  if (!Number.isFinite(px) || !Number.isFinite(py)) return null
  if (!pointInRing(px, py, ring)) {
    // 凹面兜底：在水平中线 y=midY 处求所有交点，取最长内部线段中点 / Concave fallback: intersect horizontal midline y=midY and pick midpoint of longest interior span
    const midY = (minY + maxY) * 0.5
    const xs: number[] = []
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i]![0]!, yi = ring[i]![1]!
      const xj = ring[j]![0]!, yj = ring[j]![1]!
      if ((yi > midY) !== (yj > midY)) {
        xs.push(xi + ((midY - yi) * (xj - xi)) / (yj - yi))
      }
    }
    xs.sort((a, b) => a - b)
    let bestSpan = -1
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const span = xs[k + 1]! - xs[k]!
      if (span > bestSpan) {
        bestSpan = span
        px = (xs[k]! + xs[k + 1]!) * 0.5
        py = midY
      }
    }
  }
  return { point: [px, py], area: absArea }
}

/** 计算任意 GeoJSON 几何体的图表锚点（点→原位，线→最长折线中点，面→最大外环内部质心）。 / Compute chart anchor for any GeoJSON geometry (Point -> self, Line -> midpoint of longest polyline, Polygon -> interior centroid of largest outer ring). */
export function featureAnchor(geom: Geometry | null | undefined): [number, number] | null {
  if (!geom) return null
  switch (geom.type) {
    case 'Point': {
      const [x, y] = geom.coordinates
      return Number.isFinite(x) && Number.isFinite(y) ? [x!, y!] : null
    }
    case 'MultiPoint': {
      if (geom.coordinates.length === 0) return null
      let sx = 0, sy = 0, n = 0
      for (const p of geom.coordinates) {
        if (Number.isFinite(p[0]) && Number.isFinite(p[1])) { sx += p[0]!; sy += p[1]!; n++ }
      }
      return n > 0 ? [sx / n, sy / n] : null
    }
    case 'LineString': {
      const pts = geom.coordinates
      if (pts.length === 0) return null
      const mid = pts[Math.floor(pts.length / 2)]!
      return Number.isFinite(mid[0]) && Number.isFinite(mid[1]) ? [mid[0]!, mid[1]!] : null
    }
    case 'MultiLineString': {
      let best: Position[] = []
      for (const line of geom.coordinates) {
        if (line.length > best.length) best = line
      }
      if (best.length === 0) return null
      const mid = best[Math.floor(best.length / 2)]!
      return Number.isFinite(mid[0]) && Number.isFinite(mid[1]) ? [mid[0]!, mid[1]!] : null
    }
    case 'Polygon': {
      const res = ringAnchor(geom.coordinates[0] ?? [])
      return res ? res.point : null
    }
    case 'MultiPolygon': {
      let best: { point: [number, number]; area: number } | null = null
      for (const poly of geom.coordinates) {
        const res = ringAnchor(poly[0] ?? [])
        if (res && (!best || res.area > best.area)) best = res
      }
      return best ? best.point : null
    }
    default:
      return null
  }
}

/** 紧凑数值格式化（对齐图 1 柱顶数字：16 / 60 / 2.56 / 1.2k）。 / Compact number formatter for bar/pie labels (e.g. 16 / 60 / 2.56 / 1.2k). */
export function formatChartNumber(v: number): string {
  if (!Number.isFinite(v)) return ''
  const abs = Math.abs(v)
  if (abs >= 1_000_000) return `${Number((v / 1_000_000).toFixed(1))}M`
  if (abs >= 10_000) return `${Number((v / 1000).toFixed(1))}k`
  if (Number.isInteger(v)) return String(v)
  return Number(v.toFixed(abs >= 100 ? 0 : 1)).toString()
}

/** 根据标注模式生成单项标签文本（无 / Value / 百分比 / Value 和百分比）。 / Format item label text by label mode (none / value / percent / value + percent). */
export function formatChartLabel(value: number, total: number, mode: ChartLabelMode): string {
  if (mode === 'none') return ''
  const valStr = formatChartNumber(value)
  if (mode === 'value') return valStr
  const pct = total > 0 ? Math.round((Math.max(0, value) / total) * 100) : 0
  if (mode === 'percent') return `${pct}%`
  return `${valStr}(${pct}%)`
}

export interface ComputedChartItem {
  idx: number
  anchor: [number, number]
  values: number[]
  sum: number
  size: number
}

function toNum(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0
  if (v == null || v === '' || typeof v === 'boolean') return 0
  const n = Number(String(v).trim())
  return Number.isFinite(n) ? n : 0
}

/**
 * 计算图层各要素的图表数据、锚点与最终绘制尺寸（支持「按总和缩放」与「固定」）。
 * 纯函数，可直接 Node 单测。
 * Compute chart values, anchors, and final symbol sizes (sum-scaled or fixed) for layer features.
 * Pure function, directly testable in Node.
 */
export function computeChartItems(
  fc: FeatureCollection,
  spec: ChartSymbolSpec,
  maxItems = MAX_CHART_FEATURES,
): ComputedChartItem[] {
  if (!spec.enabled || spec.fields.length === 0) return []
  const raw: Array<{ idx: number; anchor: [number, number]; values: number[]; sum: number }> = []
  for (let i = 0; i < fc.features.length; i++) {
    const f = fc.features[i] as Feature | undefined
    if (!f?.geometry) continue
    const anchor = featureAnchor(f.geometry)
    if (!anchor) continue
    const props = f.properties ?? {}
    const values = spec.fields.map((s) => Math.max(0, toNum(props[s.field])))
    const sum = values.reduce((a, b) => a + b, 0)
    if (!(sum > 0)) continue
    raw.push({ idx: i, anchor, values, sum })
  }
  if (raw.length === 0) return []
  const picked = raw.length > maxItems
    ? [...raw].sort((a, b) => b.sum - a.sum).slice(0, maxItems)
    : raw
  let minSum = Infinity
  let maxSum = -Infinity
  for (const item of picked) {
    if (item.sum < minSum) minSum = item.sum
    if (item.sum > maxSum) maxSum = item.sum
  }
  const span = maxSum - minSum
  return picked.map((item) => {
    let size = spec.fixedSize
    if (spec.sizeMode === 'sum') {
      const t = span > 1e-12 ? (item.sum - minSum) / span : 0.5
      size = spec.minSize + t * (spec.maxSize - spec.minSize)
    }
    return { ...item, size: Math.max(10, Math.round(size)) }
  })
}

function hexToRgbaCss(hex: string, alpha: number): string {
  const clean = hex.replace(/^#/, '')
  if (clean.length !== 6) return `rgba(255,255,255,${alpha})`
  const r = parseInt(clean.slice(0, 2), 16)
  const g = parseInt(clean.slice(2, 4), 16)
  const b = parseInt(clean.slice(4, 6), 16)
  return `rgba(${r},${g},${b},${alpha})`
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number, y: number, w: number, h: number, r: number,
): void {
  const rr = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + rr, y)
  ctx.arcTo(x + w, y, x + w, y + h, rr)
  ctx.arcTo(x + w, y + h, x, y + h, rr)
  ctx.arcTo(x, y + h, x, y, rr)
  ctx.arcTo(x, y, x + w, y, rr)
  ctx.closePath()
}

function drawHaloText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  fontPx: number,
): void {
  if (!text) return
  ctx.save()
  ctx.font = `600 ${fontPx}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.lineJoin = 'round'
  ctx.lineWidth = 2.6
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)'
  ctx.strokeText(text, x, y)
  ctx.fillStyle = '#1e293b'
  ctx.fillText(text, x, y)
  ctx.restore()
}

/** 用 Canvas2D 以 2× HiDPI 绘制单个条形图或饼图，返回 MapLibre addImage 可直接使用的 ImageData。 / Render a single bar or pie chart at 2x HiDPI via Canvas2D, returning ImageData ready for MapLibre addImage. */
function renderChartImageData(
  spec: ChartSymbolSpec,
  values: readonly number[],
  sum: number,
  size: number,
): { width: number; height: number; data: Uint8ClampedArray } | null {
  if (typeof document === 'undefined') return null
  const dpr = 2
  const hasLabels = spec.labelMode !== 'none'
  const fontPx = size >= 34 ? 10 : 9

  if (spec.type === 'bar') {
    const n = values.length
    const padX = spec.showBackground ? 3 : 1
    const padY = spec.showBackground ? 3 : 1
    const gap = Math.max(1.5, Math.min(3, size * 0.08))
    const barW = Math.max(6, Math.min(18, Math.round((size * 0.95) / Math.max(2, n))))
    const boxW = Math.max(size * 0.72, n * barW + (n - 1) * gap + padX * 2)
    const boxH = Math.max(14, size)
    const extraX = hasLabels ? (spec.labelMode === 'value_percent' ? 22 : 12) : 2
    const extraTop = hasLabels ? 11 : 2
    const extraBot = 2
    const cssW = Math.ceil(boxW + extraX * 2)
    const cssH = Math.ceil(boxH + extraTop + extraBot)

    const canvas = document.createElement('canvas')
    canvas.width = cssW * dpr
    canvas.height = cssH * dpr
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.scale(dpr, dpr)

    const ox = (cssW - boxW) * 0.5
    const oy = extraTop

    if (spec.showBackground) {
      drawRoundedRect(ctx, ox, oy, boxW, boxH, 2.5)
      ctx.fillStyle = hexToRgbaCss(spec.backgroundColor, 0.88)
      ctx.fill()
      if (spec.outlineWidth > 0) {
        ctx.strokeStyle = spec.outlineColor
        ctx.lineWidth = spec.outlineWidth
        ctx.stroke()
      }
    }

    const innerH = Math.max(4, boxH - padY * 2)
    const maxV = Math.max(...values, 1e-9)
    const totalBarsW = n * barW + (n - 1) * gap
    const startX = ox + (boxW - totalBarsW) * 0.5
    const baseY = oy + boxH - padY

    for (let i = 0; i < n; i++) {
      const v = values[i]!
      const bh = v > 0 ? Math.max(2, (v / maxV) * innerH) : 0
      const bx = startX + i * (barW + gap)
      const by = baseY - bh
      if (bh > 0) {
        ctx.fillStyle = spec.fields[i]?.color ?? '#5b84d7'
        ctx.fillRect(bx, by, barW, bh)
        if (spec.outlineWidth > 0) {
          ctx.strokeStyle = spec.outlineColor
          ctx.lineWidth = Math.max(0.5, spec.outlineWidth)
          ctx.strokeRect(bx, by, barW, bh)
        }
      }
      if (hasLabels && v > 0) {
        const lbl = formatChartLabel(v, sum, spec.labelMode)
        const ly = Math.max(fontPx * 0.6, by - fontPx * 0.55)
        drawHaloText(ctx, lbl, bx + barW * 0.5, ly, fontPx)
      }
    }

    const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
    return { width: img.width, height: img.height, data: img.data }
  }

  // ---- 饼形图（Pie）---- / ---- Pie chart ----
  const r = Math.max(6, size * 0.5)
  const margin = hasLabels ? (spec.labelMode === 'value_percent' ? 30 : 20) : 4
  const cssW = Math.ceil((r + margin) * 2)
  const cssH = Math.ceil((r + margin) * 2)

  const canvas = document.createElement('canvas')
  canvas.width = cssW * dpr
  canvas.height = cssH * dpr
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.scale(dpr, dpr)

  const cx = cssW * 0.5
  const cy = cssH * 0.5

  if (spec.showBackground) {
    ctx.beginPath()
    ctx.arc(cx, cy, r + 2.5, 0, Math.PI * 2)
    ctx.fillStyle = hexToRgbaCss(spec.backgroundColor, 0.88)
    ctx.fill()
    if (spec.outlineWidth > 0) {
      ctx.strokeStyle = spec.outlineColor
      ctx.lineWidth = spec.outlineWidth
      ctx.stroke()
    }
  }

  let angle = -Math.PI * 0.5
  const labelPositions: Array<{ text: string; x: number; y: number }> = []
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!
    if (!(v > 0)) continue
    const frac = v / sum
    const sweep = frac * Math.PI * 2
    const endAngle = angle + sweep
    ctx.beginPath()
    ctx.moveTo(cx, cy)
    ctx.arc(cx, cy, r, angle, endAngle)
    ctx.closePath()
    ctx.fillStyle = spec.fields[i]?.color ?? '#5b84d7'
    ctx.fill()
    if (spec.outlineWidth > 0) {
      ctx.strokeStyle = spec.outlineColor
      ctx.lineWidth = Math.max(0.5, spec.outlineWidth)
      ctx.stroke()
    }
    if (hasLabels && frac >= 0.04) {
      const mid = (angle + endAngle) * 0.5
      const lr = r >= 22 && spec.labelMode !== 'value_percent' ? r * 0.62 : r + 9
      labelPositions.push({
        text: formatChartLabel(v, sum, spec.labelMode),
        x: cx + Math.cos(mid) * lr,
        y: cy + Math.sin(mid) * lr,
      })
    }
    angle = endAngle
  }
  for (const lp of labelPositions) {
    drawHaloText(ctx, lp.text, lp.x, lp.y, fontPx)
  }

  const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
  return { width: img.width, height: img.height, data: img.data }
}

/** 记录每个 map 实例下各图层已注册的图表精灵 image id，清理/更新时释放纹理不泄漏。 / Track registered chart sprite image IDs per map and layer to release textures cleanly on clear/update. */
const registeredChartImages = new WeakMap<MapLibreMap, Map<string, string[]>>()
let chartGenSeq = 0

function removeRegisteredImages(map: MapLibreMap, layerId: string): void {
  const byLayer = registeredChartImages.get(map)
  const prev = byLayer?.get(layerId)
  if (!prev) return
  for (const imgId of prev) {
    try {
      if (map.hasImage(imgId)) map.removeImage(imgId)
    } catch { /* ignore */ }
  }
  byLayer!.delete(layerId)
}

/** 移除某图层的叠加图表源、图层及已注册精灵贴图。 / Remove overlay chart source, layer, and registered sprite images for a layer. */
export function clearChartOverlay(map: MapLibreMap | null, layerId: string): void {
  if (!map) return
  const lid = RID(layerId, 'chart')
  const sid = SRC_CHART(layerId)
  try {
    if (map.getLayer(lid)) map.removeLayer(lid)
    if (map.getSource(sid)) map.removeSource(sid)
  } catch { /* ignore */ }
  removeRegisteredImages(map, layerId)
}

/** 同步绘制或更新某图层的叠加图表符号（饼形 / 条形）。 / Synchronously draw or update overlay chart symbols (pie / bar) for a layer. */
export function syncChartOverlay(
  map: MapLibreMap | null,
  layerId: string,
  fc: FeatureCollection | null,
  spec: ChartSymbolSpec | undefined,
  visible: boolean,
): void {
  if (!map) return
  clearChartOverlay(map, layerId)
  if (!fc || !spec || !spec.enabled || spec.fields.length === 0) return

  const items = computeChartItems(fc, spec)
  if (items.length === 0) return

  const gen = ++chartGenSeq
  const createdImgIds: string[] = []
  const pointFeatures: Feature[] = []

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    const imgData = renderChartImageData(spec, item.values, item.sum, item.size)
    if (!imgData) continue
    const imgId = `chart-${layerId}-${gen}-${i}`
    try {
      map.addImage(imgId, imgData, { pixelRatio: 2 })
      createdImgIds.push(imgId)
      pointFeatures.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: item.anchor },
        properties: { __chart_img: imgId },
      })
    } catch {
      // 忽略单条贴图失败 / Ignore individual sprite registration failure
    }
  }

  if (pointFeatures.length === 0) return
  let byLayer = registeredChartImages.get(map)
  if (!byLayer) {
    byLayer = new Map()
    registeredChartImages.set(map, byLayer)
  }
  byLayer.set(layerId, createdImgIds)

  const sid = SRC_CHART(layerId)
  const lid = RID(layerId, 'chart')
  try {
    map.addSource(sid, {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: pointFeatures },
    })
    map.addLayer({
      id: lid,
      type: 'symbol',
      source: sid,
      layout: {
        visibility: visible ? 'visible' : 'none',
        'icon-image': ['get', '__chart_img'],
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
        'icon-anchor': 'center',
      },
    })
  } catch (err) {
    console.warn('[chart-symbols] 添加图表图层失败', layerId, err)
  }
}
