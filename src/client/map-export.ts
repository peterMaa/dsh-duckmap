/**
 * 地图出图「浏览器侧」：截图（按版式比例临时调整容器重渲、定位器小图）、按布局样式合成 PNG
 * （地图 / 标题 / 副标题 / 图例 / 色带 / 指北针 / 比例尺 / 注记 / 定位器）。
 * 版式与几何来自 export-layout（纯函数）。本模块依赖 DOM canvas，仅在浏览器运行，不做 node 单测。
 *
 * Map export "browser side": screenshots (temporarily resize the container and re-render at the layout aspect ratio; locator thumbnail), and PNG
 * composition per layout style (map / title / subtitle / legend / color ramp / north arrow / scale bar / note / locator).
 * Layout and geometry come from export-layout (pure functions). This module depends on DOM canvas, runs only in the browser, and has no node tests.
 */
import {
  layoutPage,
  northArrowPath,
  scalebarBar,
  type ExportLayoutStyle,
  type LegendItem,
  type LayoutRect,
  type LegendRowLayout,
  type PageLayout,
} from './export-layout.js'
import type { Map as MapLibreMap } from 'maplibre-gl'

export interface ExportComposeOpts {
  /** 标题（空不画）。 / Title (not drawn when empty). */
  title?: string
  /** 副标题，显示在标题下方（空不画）。 / Subtitle displayed under the title (not drawn when empty). */
  subtitle?: string
  legend?: boolean
  north?: boolean
  scale?: boolean
  /** 底图注记（版权等，空不画）。 / Basemap note (copyright etc.; not drawn when empty). */
  note?: string
  /** 每个输出像素对应的米数（比例尺用）。 / Meters represented by each output pixel (used by the scale bar). */
  metersPerPixel?: number
  layoutStyle: ExportLayoutStyle
  /** 是否带定位器；只有社论样式会摆放。 / Whether to include the locator; only the editorial style places it. */
  locator?: boolean
  /** 图例面板的标题文字（跟随界面语言），缺省不画。 / Title text of the legend panel (follows the UI language); not drawn when omitted. */
  legendCaption?: string
}

export interface ExportImageInput {
  raster: HTMLCanvasElement
  /** 输出画布宽高。 / Output canvas width/height. */
  outW: number
  outH: number
  items: LegendItem[]
  opts: ExportComposeOpts
  /** 定位器截图（缩小范围的地图）；没有则不画定位器。 / Locator screenshot (the map zoomed out); no locator is drawn when absent. */
  locatorRaster?: HTMLCanvasElement | null
}

function createCanvas(w: number, h: number): HTMLCanvasElement {
  if (typeof OffscreenCanvas !== 'undefined' && typeof document === 'undefined') {
    const c = new OffscreenCanvas(Math.max(1, Math.round(w)), Math.max(1, Math.round(h)))
    return c as unknown as HTMLCanvasElement
  }
  const c = document.createElement('canvas')
  c.width = Math.max(1, Math.round(w))
  c.height = Math.max(1, Math.round(h))
  return c
}

const SANS = '"PingFang SC", "Microsoft YaHei", system-ui, sans-serif'
const SERIF = '"Songti SC", "STSong", "Noto Serif CJK SC", serif'

/** 文字超出最大宽度时截断并加省略号。 / Truncates text with an ellipsis when it exceeds the max width. */
function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (maxWidth <= 0 || ctx.measureText(text).width <= maxWidth) return text
  let out = text
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) out = out.slice(0, -1)
  return `${out}…`
}

/** 把光栅按「铺满」方式画进矩形（等比放大到两边都盖住，居中裁切）。 / Draws a raster into a rectangle in "cover" mode (uniformly scaled until both sides are covered, center-cropped). */
function drawCover(ctx: CanvasRenderingContext2D, raster: HTMLCanvasElement, rect: LayoutRect): void {
  if (rect.w <= 0 || rect.h <= 0 || raster.width <= 0 || raster.height <= 0) return
  const s = Math.max(rect.w / raster.width, rect.h / raster.height)
  const dw = raster.width * s
  const dh = raster.height * s
  ctx.save()
  ctx.beginPath()
  ctx.rect(rect.x, rect.y, rect.w, rect.h)
  ctx.clip()
  ctx.drawImage(raster, rect.x + (rect.w - dw) / 2, rect.y + (rect.h - dh) / 2, dw, dh)
  ctx.restore()
}

/** 每个输出像素对应几个地图光栅像素（比例尺换算用）。 / How many map raster pixels correspond to one output pixel (used for scale-bar conversion). */
export function exportPixelsPerRasterPixel(layout: PageLayout, raster: HTMLCanvasElement): number {
  if (raster.width <= 0 || raster.height <= 0) return 1
  return Math.max(layout.map.w / raster.width, layout.map.h / raster.height)
}

function roundRectPath(ctx: CanvasRenderingContext2D, rect: LayoutRect, radius: number): void {
  ctx.beginPath()
  ctx.roundRect(rect.x, rect.y, rect.w, rect.h, radius)
}

function drawLegendRow(
  ctx: CanvasRenderingContext2D,
  row: LegendRowLayout,
  item: LegendItem,
  fs: number,
  numbered: boolean,
  index: number,
): void {
  let chipX = row.x
  const chipH = row.h * 0.6
  const chipW = Math.max(6, chipH)
  if (numbered) {
    // 编号圆点与地图上的要素序号对应，这里只做面板里的序号 / Numbered dots correspond to feature indices on the map; this only renders the index inside the panel.
    const r = fs * 0.55
    ctx.beginPath()
    ctx.arc(row.x + r, row.y + row.h / 2, r, 0, Math.PI * 2)
    ctx.fillStyle = '#0f172a'
    ctx.fill()
    ctx.fillStyle = '#fff'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.font = `600 ${Math.round(fs * 0.8)}px ${SANS}`
    ctx.fillText(String(index + 1), row.x + r, row.y + row.h / 2 + 1)
    ctx.textAlign = 'start'
    ctx.textBaseline = 'alphabetic'
    chipX = row.x + fs * 1.6
  }
  const chipY = row.y + row.h * 0.2
  if (item.kind === 'circle') {
    ctx.beginPath()
    ctx.arc(chipX + chipW / 2, row.y + row.h / 2, chipH / 2 - 1, 0, Math.PI * 2)
    ctx.fillStyle = item.fill
    ctx.fill()
    ctx.lineWidth = Math.max(1, fs * 0.06)
    ctx.strokeStyle = item.stroke
    ctx.stroke()
  } else if (item.kind === 'line') {
    ctx.beginPath()
    ctx.moveTo(chipX, row.y + row.h / 2)
    ctx.lineTo(chipX + chipW, row.y + row.h / 2)
    ctx.lineWidth = Math.max(2, chipH / 3)
    ctx.strokeStyle = item.stroke
    ctx.stroke()
  } else {
    ctx.fillStyle = item.fill
    ctx.fillRect(chipX, chipY, chipW, chipH)
    ctx.strokeStyle = item.stroke
    ctx.lineWidth = 1
    ctx.strokeRect(chipX + 0.5, chipY + 0.5, chipW - 1, chipH - 1)
  }
  const textX = chipX + chipW + fs * 0.5
  ctx.fillStyle = '#1e293b'
  ctx.textBaseline = 'middle'
  ctx.font = `400 ${fs}px ${SANS}`
  ctx.fillText(fitText(ctx, item.name + (item.note ? ` ${item.note}` : ''), Math.max(0, row.x + row.w - textX)), textX, row.y + row.h / 2)
  ctx.textBaseline = 'alphabetic'
}

function drawNorth(ctx: CanvasRenderingContext2D, rect: LayoutRect): void {
  const cx = rect.x + rect.w / 2
  const cy = rect.y + rect.h / 2
  const path = northArrowPath(cx, cy, rect.w * 0.3)
  const first = path[0]!
  ctx.beginPath()
  ctx.moveTo(first[0], first[1])
  for (const [x, y] of path.slice(1)) ctx.lineTo(x, y)
  ctx.closePath()
  ctx.fillStyle = 'rgba(13,22,32,0.82)'
  ctx.fill()
  ctx.strokeStyle = '#fff'
  ctx.lineWidth = Math.max(1, rect.w * 0.05)
  ctx.stroke()
  ctx.fillStyle = '#fff'
  ctx.font = `700 ${Math.round(rect.w * 0.45)}px ${SANS}`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText('N', cx, cy - rect.w * 0.42)
  ctx.textAlign = 'start'
  ctx.textBaseline = 'alphabetic'
}

function drawScaleBar(ctx: CanvasRenderingContext2D, rect: LayoutRect, metersPerPixel: number, fs: number): void {
  const bar = scalebarBar(metersPerPixel, rect.w)
  const barY = rect.y + rect.h * 0.25
  const barH = Math.max(3, Math.round(fs * 0.2))
  const seg = bar.pixels / 2
  for (let i = 0; i < 2; i++) {
    ctx.fillStyle = i % 2 === 0 ? '#111827' : '#ffffff'
    ctx.fillRect(rect.x + i * seg, barY, seg, barH)
  }
  ctx.strokeStyle = '#111827'
  ctx.lineWidth = 1
  ctx.strokeRect(rect.x + 0.5, barY + 0.5, bar.pixels - 1, barH - 1)
  ctx.fillStyle = '#1e293b'
  ctx.font = `500 ${Math.round(fs * 0.85)}px ${SANS}`
  ctx.textAlign = 'center'
  ctx.fillText(bar.label, rect.x + bar.pixels / 2, barY + barH + fs * 0.95)
  ctx.textAlign = 'start'
}

function drawPage(
  ctx: CanvasRenderingContext2D,
  layout: PageLayout,
  items: LegendItem[],
  opts: ExportComposeOpts,
  raster: HTMLCanvasElement,
  locatorRaster: HTMLCanvasElement | null,
): void {
  const fs = layout.fontPx
  ctx.textBaseline = 'alphabetic'
  ctx.textAlign = 'start'

  // 地图铺满自己的矩形 / The map fills its own rectangle.
  drawCover(ctx, raster, layout.map)
  ctx.strokeStyle = 'rgba(60,70,80,0.6)'
  ctx.lineWidth = 1
  ctx.strokeRect(layout.map.x + 0.5, layout.map.y + 0.5, layout.map.w - 1, layout.map.h - 1)

  if (layout.title && opts.title) {
    const editorial = layout.style === 'editorial'
    ctx.fillStyle = '#1e293b'
    ctx.font = editorial ? `700 ${Math.round(fs * 2)}px ${SERIF}` : `600 ${Math.round(fs * 1.55)}px ${SANS}`
    ctx.fillText(fitText(ctx, opts.title, layout.title.w), layout.title.x, layout.title.y + layout.title.h * 0.82)
  }
  if (layout.subtitle && opts.subtitle) {
    ctx.fillStyle = '#64748b'
    ctx.font = `400 ${Math.round(fs * 1.1)}px ${SANS}`
    ctx.fillText(fitText(ctx, opts.subtitle, layout.subtitle.w), layout.subtitle.x, layout.subtitle.y + layout.subtitle.h * 0.8)
  }
  if (layout.rule) {
    ctx.fillStyle = '#1e293b'
    ctx.fillRect(layout.rule.x, layout.rule.y, layout.rule.w, layout.rule.h)
  }

  // 经典样式底部的信息方框 / Information box at the bottom of the classic style.
  if (layout.infoBox) {
    ctx.fillStyle = '#ffffff'
    ctx.strokeStyle = '#cbd5e1'
    ctx.lineWidth = Math.max(1, fs * 0.05)
    roundRectPath(ctx, layout.infoBox, fs * 0.3)
    ctx.fill()
    ctx.stroke()
  }
  // 模块化样式的图例面板（白底、阴影、编号） / Legend panel of the modular style (white background, shadow, numbering).
  if (layout.legend?.numbered) {
    const box = layout.legend.box
    ctx.save()
    ctx.shadowColor = 'rgba(15,23,42,0.16)'
    ctx.shadowBlur = fs * 0.9
    ctx.shadowOffsetY = fs * 0.25
    ctx.fillStyle = '#ffffff'
    roundRectPath(ctx, box, fs * 0.7)
    ctx.fill()
    ctx.restore()
    ctx.strokeStyle = 'rgba(15,23,42,0.12)'
    ctx.lineWidth = Math.max(1, fs * 0.05)
    roundRectPath(ctx, box, fs * 0.7)
    ctx.stroke()
    if (opts.legendCaption) {
      ctx.fillStyle = '#0f172a'
      ctx.font = `700 ${fs}px ${SANS}`
      ctx.fillText(fitText(ctx, opts.legendCaption, box.w - fs * 1.4), box.x + fs * 0.7, box.y + fs * 0.7 + fs * 0.95)
    }
  }
  const rows = layout.legend?.rows ?? []
  rows.forEach((row, i) => {
    const item = items[i]
    if (item) drawLegendRow(ctx, row, item, fs, layout.legend!.numbered, i)
  })

  // 色带图例 / Color ramp legend.
  if (layout.ramp) {
    layout.ramp.steps.forEach((step) => {
      ctx.fillStyle = step.fill
      ctx.fillRect(step.x, step.y, step.w, step.h)
      ctx.strokeStyle = step.stroke
      ctx.lineWidth = Math.max(1, fs * 0.06)
      ctx.strokeRect(step.x + 0.5, step.y + 0.5, Math.max(0, step.w - 1), Math.max(0, step.h - 1))
    })
    ctx.fillStyle = '#64748b'
    ctx.font = `400 ${Math.round(fs * 0.8)}px ${SANS}`
    ctx.textAlign = 'center'
    layout.ramp.steps.forEach((step, i) => {
      const item = items[i]
      if (!item) return
      const cx = step.label.x + step.label.w / 2
      ctx.fillText(fitText(ctx, item.name, step.label.w), cx, step.label.y + step.label.h * 0.8)
    })
    ctx.textAlign = 'start'
  }

  if (layout.north) drawNorth(ctx, layout.north)
  if (layout.scale && opts.metersPerPixel && opts.metersPerPixel > 0) {
    drawScaleBar(ctx, layout.scale, opts.metersPerPixel, fs)
  }
  if (layout.note && opts.note) {
    ctx.fillStyle = '#64748b'
    ctx.font = `400 ${Math.round(fs * 0.85)}px ${SANS}`
    const y = layout.note.y + layout.note.h * 0.8
    const text = fitText(ctx, opts.note, layout.note.w)
    const x = layout.note.align === 'right' ? layout.note.x + layout.note.w - ctx.measureText(text).width : layout.note.x
    ctx.fillText(text, x, y)
  }
  if (layout.locator) {
    if (locatorRaster) drawCover(ctx, locatorRaster, layout.locator.box)
    else {
      ctx.fillStyle = '#eef2f7'
      ctx.fillRect(layout.locator.box.x, layout.locator.box.y, layout.locator.box.w, layout.locator.box.h)
    }
    ctx.strokeStyle = '#94a3b8'
    ctx.lineWidth = Math.max(1, fs * 0.1)
    ctx.strokeRect(layout.locator.box.x, layout.locator.box.y, layout.locator.box.w, layout.locator.box.h)
    // 红框标出主图范围 / Red rectangle marking the main map extent.
    const e = layout.locator.extent
    ctx.strokeStyle = '#dc2626'
    ctx.lineWidth = Math.max(2, fs * 0.12)
    ctx.strokeRect(e.x, e.y, e.w, e.h)
  }
}

/** 等 map 空闲（含 3s 兜底超时）。 / Waits until the map is idle (with a 3s fallback timeout). */
export function waitMapIdle(map: MapLibreMap, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, timeoutMs)
    function done(): void {
      clearTimeout(timer)
      resolve()
    }
    map.once('idle', done)
  })
}

/** 把当前 canvas 复制成独立离屏 canvas（原样分辨率）。 / Copies the current canvas into a standalone offscreen canvas (same resolution). */
function rasterCopy(canvas: HTMLCanvasElement): HTMLCanvasElement {
  const out = createCanvas(canvas.width, canvas.height)
  const ctx = out.getContext('2d')
  if (ctx) ctx.drawImage(canvas, 0, 0)
  return out
}

const MAX_CANVAS_PX = 8192

/**
 * 截图：scale=2 时临时把容器放大 2×；给出 aspect（宽/高）时把容器临时调成这个比例，
 * 只扩大不缩小，当前视野不会被裁掉；导出横图时地图因此能铺满页面而不留白边。
 * 超浏览器画布上限自动回退。返回独立 canvas。
 *
 * Screenshot: with scale=2, temporarily enlarge the container 2x; when aspect (width/height) is given, temporarily resize the container to that ratio,
 * only growing and never shrinking so the current view is not cropped; this lets the map fill the page without white margins when exporting landscape
 * images.
 * Automatically falls back when the browser canvas limit is exceeded. Returns a standalone canvas.
 */
export async function captureMapRaster(map: MapLibreMap, scale = 1, aspect?: number): Promise<HTMLCanvasElement | null> {
  const container = map.getContainer()
  const cssW = container.clientWidth
  const cssH = container.clientHeight
  const dpr = window.devicePixelRatio || 1
  const fit = (k: number): { w: number; h: number } => {
    let w = cssW * k
    let h = cssH * k
    if (aspect && aspect > 0) {
      if (w / h > aspect) h = w / aspect
      else w = h * aspect
    }
    return { w: Math.max(1, Math.round(w)), h: Math.max(1, Math.round(h)) }
  }
  const tooBig = (size: { w: number; h: number }): boolean =>
    size.w * dpr > MAX_CANVAS_PX || size.h * dpr > MAX_CANVAS_PX
  let size = fit(scale >= 2 ? 2 : 1)
  if (tooBig(size)) size = fit(1)
  if (tooBig(size)) return rasterCopy(map.getCanvas())
  if (scale < 2 && !aspect) return rasterCopy(map.getCanvas())
  container.style.width = `${size.w}px`
  container.style.height = `${size.h}px`
  try {
    map.resize()
    await waitMapIdle(map)
    return rasterCopy(map.getCanvas())
  } finally {
    container.style.width = ''
    container.style.height = ''
    map.resize()
  }
}

/**
 * 定位器截图：以当前中心把范围缩小 zoomOut 级，用小尺寸容器截一张，再恢复相机与容器。
 * 失败返回 null（出图里不画定位器）。
 *
 * Locator screenshot: zoom out by zoomOut levels around the current center, capture with a small container, then restore the camera and container.
 * Returns null on failure (no locator is drawn in the export).
 */
export async function captureMapLocator(map: MapLibreMap, aspect: number, zoomOut = 3): Promise<HTMLCanvasElement | null> {
  const container = map.getContainer()
  const center = map.getCenter()
  const zoom = map.getZoom()
  const w = Math.min(360, Math.max(80, container.clientWidth))
  const h = Math.max(60, Math.round(w / Math.max(0.2, aspect || 1)))
  try {
    map.jumpTo({ center, zoom: Math.max(0, zoom - zoomOut) })
    container.style.width = `${w}px`
    container.style.height = `${h}px`
    map.resize()
    await waitMapIdle(map)
    return rasterCopy(map.getCanvas())
  } catch {
    return null
  } finally {
    container.style.width = ''
    container.style.height = ''
    map.resize()
    map.jumpTo({ center, zoom })
  }
}

/**
 * 合成出图：按布局样式摆放地图、标题、图例、色带、指北针、比例尺、注记和定位器。
 * 返回新 canvas；导出下载/上传由调用方处理。
 *
 * Composes the export: places the map, title, legend, color ramp, north arrow, scale bar, note, and locator according to the layout style.
 * Returns a new canvas; the caller handles download/upload.
 */
export function composeExportImage(input: ExportImageInput): HTMLCanvasElement {
  const { raster, outW, outH, items, opts, locatorRaster = null } = input
  const out = createCanvas(outW, outH)
  const ctx = out.getContext('2d')
  if (!ctx) return out
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, outW, outH)
  const layout = layoutPage(outW, outH, items, {
    style: opts.layoutStyle,
    title: opts.title,
    subtitle: opts.subtitle,
    legend: opts.legend,
    north: opts.north,
    scale: opts.scale,
    note: opts.note,
    locator: opts.locator && opts.layoutStyle === 'editorial',
  })
  drawPage(ctx, layout, items, opts, raster, locatorRaster)
  return out
}

export function canvasToDataUrl(canvas: HTMLCanvasElement, type = 'image/png'): string {
  return canvas.toDataURL(type)
}
