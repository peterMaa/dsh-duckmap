/**
 * 地图出图「版式/图例」纯逻辑：无 DOM，可 node 单测。
 * 实际 canvas 绘制在 ExportMapDialog / MapView 里按这里算出的几何/色块/刻度进行。
 * 本模块不得运行时 import 任何 i18n/locale 值（node 单测直接 import）；本地化文案以
 * 可选 `t` 函数参数注入，缺省保持中文原样（tests 锁定该默认值）。
 *
 * Pure layout/legend logic for map export: no DOM access, unit-testable under Node.
 * Actual canvas drawing happens in ExportMapDialog / MapView using the geometry, color chips, and ticks computed here.
 * This module must not import any i18n/locale values at runtime (Node unit tests import it directly); localized copy is injected through the optional `t` function parameter, defaulting to the original Chinese strings (locked by tests).
 */
import type { WebgisT } from './webgis-i18n.js'
import { colorForSublayerId } from '../tile-style.js'

/** 出图图例的来源图层（结构兼容 MapView 的 LayerSummary，只取需要的字段）。 / Source layer for export legend items (structurally compatible with MapView's LayerSummary; only required fields are read). */
export interface LegendSource {
  id: string
  name: string
  visible?: boolean
  /** 是否在图例中显示；缺省 true（false 时从图例排除）。 / Whether to include this layer in the legend; defaults to true (false excludes it). */
  showLegend?: boolean
  color?: string
  fillColor?: string
  visualStyle?: { fillColor?: string; strokeColor?: string; showBorder?: boolean }
  geometryTypes?: string[]
  materialized?: boolean
  featureCount?: number
  totalCount?: number
  /** 本地离线瓦片层元数据（mode === 'tile'）。 / Local offline tile layer metadata (mode === 'tile'). */
  tile?: {
    provider: string
    tileKind: string
    minzoom?: number
    maxzoom?: number
    sublayers?: Array<{ id: string; label?: string; visible?: boolean; color?: string; geometryType?: string }>
  }
}

export type LegendKind = 'fill' | 'line' | 'circle'

export interface LegendItem {
  name: string
  /** 主色块（面=填充、点=圆填充、线=线色）。 / Primary color chip (polygon = fill, point = circle fill, line = stroke color). */
  fill: string
  /** 描边/线色（面/点的边界；线图例即线色）。 / Stroke/line color (polygon/point border; for line features this is the color shown in the legend). */
  stroke: string
  kind: LegendKind
  /** 抽样注记（如“共 130176，抽样”），无则空。 / Sampling note (e.g. "130176 total, sampled"); empty when not sampled. */
  note: string
}

/** 图层几何 → 图例形态：面优先，其次线，最后点。 / Layer geometry -> legend shape: polygon first, then line, finally point. */
function kindOf(geometryTypes: string[] | undefined): LegendKind {
  if (geometryTypes?.some((t) => t === 'Polygon' || t === 'MultiPolygon')) return 'fill'
  if (geometryTypes?.some((t) => t === 'LineString' || t === 'MultiLineString')) return 'line'
  return 'circle'
}

/**
 * 从图层摘要生成图层级图例项（保持图层顺序）。
 * opts.ids：仅列指定 id 的层；缺省列全部。仅列可见层（visible!==false）。
 *
 * Build layer-level legend items from layer summaries, preserving layer order.
 * opts.ids limits output to the given layer ids (all by default); only visible layers (visible!==false) are included.
 */
export function legendItemsFromLayers(
  layers: readonly LegendSource[],
  opts: { ids?: readonly string[]; t?: WebgisT } = {},
): LegendItem[] {
  const selected = opts.ids ? new Set(opts.ids) : null
  const items: LegendItem[] = []
  for (const layer of layers) {
    if (layer.visible === false) continue
    if (layer.showLegend === false) continue
    if (selected && !selected.has(layer.id)) continue
    if (layer.tile) {
      const tile = layer.tile
      const prov = tile.provider === 'mbtiles' ? 'MBTiles' : tile.provider === 'pmtiles' ? 'PMTiles' : String(tile.provider ?? '')
      const hasZoom = tile.minzoom != null || tile.maxzoom != null
      const zoomSuffix = hasZoom
        ? (opts.t
            ? opts.t('legend.tileZoom', { min: String(tile.minzoom ?? 0), max: String(tile.maxzoom ?? 24) })
            : `（z${tile.minzoom ?? 0}–z${tile.maxzoom ?? 24}）`)
        : ''
      const provLabel = opts.t
        ? opts.t('legend.tileProvider', { provider: prov })
        : `${prov} 瓦片`
      if (tile.tileKind === 'vector') {
        for (const sl of tile.sublayers ?? []) {
          if (sl.visible === false) continue
          const col = sl.color && /^#[0-9a-fA-F]{3,8}$/.test(sl.color) ? sl.color : colorForSublayerId(sl.id)
          const g = String(sl.geometryType ?? '').toLowerCase()
          const kind: LegendKind = g.includes('polygon') ? 'fill' : g.includes('line') ? 'line' : 'circle'
          items.push({
            name: `${layer.name} · ${sl.label || sl.id}`,
            fill: col,
            stroke: col,
            kind,
            note: provLabel + zoomSuffix,
          })
        }
      } else {
        const col = layer.fillColor ?? layer.color ?? '#64748b'
        items.push({
          name: layer.name,
          fill: col,
          stroke: layer.visualStyle?.strokeColor ?? layer.color ?? col,
          kind: 'fill',
          note: provLabel + zoomSuffix,
        })
      }
      continue
    }
    const kind = kindOf(layer.geometryTypes)
    const fill = layer.visualStyle?.fillColor ?? layer.fillColor ?? layer.color ?? '#f97316'
    const stroke = layer.visualStyle?.showBorder === false
      ? fill
      : (layer.visualStyle?.strokeColor ?? layer.color ?? fill)
    const sampled = layer.materialized === false && layer.totalCount != null && layer.featureCount != null
      && layer.totalCount > layer.featureCount
    items.push({
      name: layer.name,
      fill,
      stroke,
      kind,
      // 有 t 走本地化注记；无 t（node 单测/旧调用）保持中文原样。 / Use the localized note when `t` is provided; keep the original Chinese for Node tests/legacy callers without `t`.
      note: sampled
        ? (opts.t
            ? opts.t('legend.sampled', { total: layer.totalCount, count: layer.featureCount })
            : `（共 ${layer.totalCount}，抽样 ${layer.featureCount}）`)
        : '',
    })
  }
  return items
}

/** 指北针外轮廓点集（中心 cx,cy；size=总高度一半），画 fill 后即得箭头。 / North-arrow outline points (center cx,cy; size = half the total height); filling them yields the arrow. */
export function northArrowPath(cx: number, cy: number, size: number): Array<[number, number]> {
  const s = size
  return [
    [cx, cy - s],
    [cx + s * 0.34, cy - s * 0.2],
    [cx + s * 0.24, cy + s * 0.08],
    [cx + s * 0.46, cy + s * 0.6],
    [cx, cy + s * 0.32],
    [cx - s * 0.46, cy + s * 0.6],
    [cx - s * 0.24, cy + s * 0.08],
    [cx - s * 0.34, cy - s * 0.2],
  ]
}

/** 米数 → 刻度标签（<1000 m 用 m，否则 km）。 / Meters -> scale label (use m below 1000, otherwise km). */
export function formatMeters(meters: number): string {
  if (meters >= 1000) {
    const km = meters / 1000
    return `${km % 1 === 0 ? String(km) : km.toFixed(1)} km`
  }
  return `${Math.round(meters)} m`
}

/**
 * 比例尺单段：挑一个「刚好装得下、又接近 35% 带宽」的圆整米数（1/2/5×10^k）。
 * 返回 meters 及换算像素，供绘制与标签。
 *
 * One scale-bar segment: pick a round meter value (1/2/5 x 10^k) that fits and stays near 35% of the available width.
 * Returns the meter value plus the corresponding pixel length for drawing and labeling.
 */
export function scalebarBar(
  metersPerPixel: number,
  maxWidthPx: number,
  fraction = 0.35,
): { meters: number; pixels: number; label: string } {
  const safe = Math.max(0.001, metersPerPixel)
  const targetM = Math.max(1, maxWidthPx * fraction * safe)
  const maxM = maxWidthPx * safe
  const e = Math.floor(Math.log10(targetM))
  for (const d of [5, 2, 1]) {
    const cand = d * 10 ** e
    if (cand <= maxM) {
      const pixels = cand / safe
      return { meters: cand, pixels, label: formatMeters(cand) }
    }
  }
  const cand = 10 ** (e - 1)
  return { meters: cand, pixels: cand / safe, label: formatMeters(cand) }
}

/** 导出文件名：清洗非法字符，空标题兜底，追加日期。非法则 ASCII 化处理保留中文。 / Export filename: strip illegal characters, fall back when the title is empty, and append the date; illegal characters are replaced with underscores and Chinese characters are preserved. */
export function exportFilename(title: string | undefined, now: Date = new Date()): string {
  const date = now.toISOString().slice(0, 10)
  const base = (title ?? '')
    .replace(/[\x00-\x1f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
  const name = base === '' ? 'webgis-map' : base
  return `${name}-${date}.png`
}

/** 一个排版矩形。 / A layout rectangle. */
export interface LayoutRect { x: number; y: number; w: number; h: number }

/** 图例行（含色块坐标；name 文本由绘制方 measureText 定位）。 / Legend row (including chip geometry; the `name` label is positioned by the renderer via measureText). */
export interface LegendRowLayout extends LayoutRect {
  fill: string
  stroke: string | null
  kind: LegendKind
}

export interface ExportLayout {
  margin: number
  title?: LayoutRect
  legend?: { box: LayoutRect; rows: LegendRowLayout[] }
  north?: LayoutRect
  scale?: LayoutRect
  note?: LayoutRect
}

/** 把标题/图例/指北针/比例尺/注记摆进画布，返回各矩形（图例含逐行）。确定性、便于单测。 / Lay out the title/legend/north arrow/scale bar/note on the canvas and return their rectangles (legend includes per-row layout). Deterministic and unit-test friendly. */
export function layoutBoxes(
  w: number,
  h: number,
  items: readonly LegendItem[],
  opts: { title?: string; legend?: boolean; north?: boolean; scale?: boolean; note?: string },
): ExportLayout {
  const out: ExportLayout = { margin: 0 }
  if (w <= 0 || h <= 0) return out
  const m = Math.max(8, Math.round(Math.min(w, h) * 0.02))
  out.margin = m

  const titleH = opts.title ? Math.max(22, Math.round(h * 0.045)) : 0
  if (opts.title && titleH > 0) {
    out.title = { x: m, y: m, w: Math.max(0, w - 2 * m), h: titleH }
  }

  // 图例行高必须跟随实际字号：绘制端字号是 outW * 0.018（4K 下约 69px）， / Legend row height must follow the actual font size: the renderer uses outW * 0.018 (about 69px at 4K),
  // 旧公式 (w+h)*0.006 在 4K 下只有 36px，字比行高，相邻两行会叠字。 / while the old formula (w+h)*0.006 yielded only 36px at 4K, making text overlap between adjacent rows.
  const legendFontPx = Math.max(10, Math.round(w * 0.018))
  const rowH = Math.max(18, Math.round(legendFontPx * 1.6))
  const pad = Math.max(6, rowH * 0.5)
  const legendRows = opts.legend
    ? items.map((it) => ({ x: 0, y: 0, w: 0, h: rowH, fill: it.fill, stroke: it.stroke, kind: it.kind }))
    : []
  if (legendRows.length > 0) {
    const rowW = Math.round(w * 0.3)
    const boxH = pad * 2 + legendRows.length * rowH
    const legendX = m
    const legendY = Math.max(0, h - m - boxH - (opts.scale ? Math.max(20, rowH) : 0))
    legendRows.forEach((r, i) => {
      r.x = legendX + pad
      r.y = legendY + pad + i * rowH
      r.w = rowW - pad * 2
    })
    out.legend = { box: { x: legendX, y: legendY, w: rowW, h: boxH }, rows: legendRows }
  }

  if (opts.north) {
    const size = Math.max(16, Math.round(Math.min(w, h) * 0.03))
    const n = size * 1.6
    const top = (out.title ? out.title.y + out.title.h + m : m)
    out.north = { x: Math.max(0, w - m - n), y: top, w: n, h: n }
  }

  if (opts.scale) {
    const barH = Math.max(14, Math.round(rowH * 0.6))
    const y = h - m - barH
    out.scale = { x: m, y, w: Math.min(w * 0.3, 240), h: barH }
  }

  if (opts.note) {
    const nh = Math.max(14, Math.round(rowH * 0.7))
    out.note = {
      x: m,
      y: Math.max(0, (out.scale ? out.scale.y - nh - m * 0.5 : h - m - nh)),
      w: Math.max(0, w - 2 * m),
      h: nh,
    }
  }
  return out
}

/* ---------------- 纸张 / 方向 / 分辨率 / 布局样式 / Paper, orientation, resolution & layout styles ---------------- */

export type ExportPaperId =
  | 'window' | 'letter' | 'legal' | 'tabloid' | 'A5' | 'A4' | 'A3' | 'A2' | 'A1' | 'A0' | 'fhd' | 'uhd'
export type ExportOrientation = 'portrait' | 'landscape'
export type ExportLayoutStyle = 'classic' | 'editorial' | 'mapRight' | 'mapLeft'

export const EXPORT_LAYOUT_STYLES: readonly ExportLayoutStyle[] = ['classic', 'editorial', 'mapRight', 'mapLeft']
export const EXPORT_DPIS: readonly number[] = [96, 150, 300]
/** 输出画布单边上限：超过后按比例缩小（A0、A1 在 300 DPI 下会超过）。 / Maximum output canvas dimension per side; larger sizes are scaled down proportionally (A0/A1 at 300 DPI would exceed it). */
export const MAX_EXPORT_PX = 8192

export interface ExportPaperDef {
  id: ExportPaperId
  /** window=跟随地图窗口；paper=纸张（毫米，可选方向）；screen=屏幕尺寸（像素，固定横向）。 / window = follow the map window; paper = paper size in mm with optional orientation; screen = screen size in pixels with fixed landscape orientation. */
  group: 'window' | 'paper' | 'screen'
  /** 纸张为毫米（短边、长边），屏幕为像素（宽、高），跟随窗口时为 0。 / Paper sizes are in millimeters (short edge, long edge); screen sizes are in pixels (width, height); 0 when following the window. */
  w: number
  h: number
}

export const EXPORT_PAPERS: ReadonlyArray<ExportPaperDef> = [
  { id: 'window', group: 'window', w: 0, h: 0 },
  { id: 'letter', group: 'paper', w: 216, h: 279 },
  { id: 'legal', group: 'paper', w: 216, h: 356 },
  { id: 'tabloid', group: 'paper', w: 279, h: 432 },
  { id: 'A5', group: 'paper', w: 148, h: 210 },
  { id: 'A4', group: 'paper', w: 210, h: 297 },
  { id: 'A3', group: 'paper', w: 297, h: 420 },
  { id: 'A2', group: 'paper', w: 420, h: 594 },
  { id: 'A1', group: 'paper', w: 594, h: 841 },
  { id: 'A0', group: 'paper', w: 841, h: 1189 },
  { id: 'fhd', group: 'screen', w: 1920, h: 1080 },
  { id: 'uhd', group: 'screen', w: 3840, h: 2160 },
]

export function exportPaperOf(id: string): ExportPaperDef {
  return EXPORT_PAPERS.find((p) => p.id === id) ?? EXPORT_PAPERS[0]!
}

/** 只有纸张可以选方向；跟随窗口随地图窗口，屏幕尺寸固定横向。 / Only paper sizes support orientation; the window-follow mode uses the map window and screen sizes are always landscape. */
export function paperSupportsOrientation(id: string): boolean {
  return exportPaperOf(id).group === 'paper'
}

/** 把任意输入（界面、AI 工具参数）收敛成合法的纸张 / 方向 / 分辨率 / 样式。 / Normalize arbitrary input (UI or AI tool parameters) into a valid paper, orientation, resolution, and layout style. */
export function normalizeExportPaper(v: unknown): ExportPaperId {
  return typeof v === 'string' && EXPORT_PAPERS.some((p) => p.id === v) ? (v as ExportPaperId) : 'A4'
}

export function normalizeExportOrientation(v: unknown): ExportOrientation {
  return v === 'landscape' ? 'landscape' : 'portrait'
}

export function normalizeExportDpi(v: unknown): number {
  return typeof v === 'number' && EXPORT_DPIS.includes(v) ? v : 150
}

export function normalizeExportLayoutStyle(v: unknown): ExportLayoutStyle {
  return typeof v === 'string' && (EXPORT_LAYOUT_STYLES as readonly string[]).includes(v) ? (v as ExportLayoutStyle) : 'classic'
}

/**
 * 输出像素：纸张按「毫米 / 25.4 × DPI」换算，方向决定长短边；屏幕尺寸固定；跟随窗口取地图窗口大小。
 * 任一边超过 MAX_EXPORT_PX 时等比缩小。
 *
 * Output pixel size: paper converts mm / 25.4 * DPI with orientation choosing the long/short edges; screen sizes are fixed; window-follow uses the map window size.
 * Scales down proportionally when either side exceeds MAX_EXPORT_PX.
 */
export function exportOutputSize(
  paperId: string,
  orientation: ExportOrientation,
  dpi: number,
  windowSize: { w: number; h: number },
): { w: number; h: number } {
  const paper = exportPaperOf(paperId)
  let w: number
  let h: number
  if (paper.group === 'window') {
    w = Math.max(1, Math.round(windowSize.w))
    h = Math.max(1, Math.round(windowSize.h))
  } else if (paper.group === 'screen') {
    // 屏幕尺寸固定横向 / Screen sizes are always landscape.
    w = paper.w
    h = paper.h
  } else {
    const long = Math.round((Math.max(paper.w, paper.h) / 25.4) * dpi)
    const short = Math.round((Math.min(paper.w, paper.h) / 25.4) * dpi)
    w = orientation === 'landscape' ? long : short
    h = orientation === 'landscape' ? short : long
  }
  const k = Math.max(w, h) / MAX_EXPORT_PX
  if (k > 1) {
    w = Math.floor(w / k)
    h = Math.floor(h / k)
  }
  return { w, h }
}

/** 文字宽度估算（纯逻辑模块里没有 canvas）：中日韩字符按 1 个字号宽，其余按 0.58。 / Text width estimate (no canvas in this pure-logic module): CJK characters count as one em, all others as 0.58 em. */
function estimateTextWidth(text: string, fontPx: number): number {
  let units = 0
  for (const ch of text) units += ch.charCodeAt(0) > 0x2e7f ? 1 : 0.58
  return units * fontPx
}

export interface PageLayoutOpts {
  style: ExportLayoutStyle
  title?: string
  subtitle?: string
  legend?: boolean
  north?: boolean
  scale?: boolean
  note?: string
  /** 定位器（缩小范围的概览图）；只有社论样式会摆放。 / Locator (overview map showing a reduced extent); only the editorial layout places it. */
  locator?: boolean
}

export interface RampStepLayout extends LayoutRect {
  fill: string
  stroke: string
  /** 刻度文字矩形（位于色块下方）。 / Tick label rectangle (below the color chip). */
  label: LayoutRect
}

export interface PageLayout {
  style: ExportLayoutStyle
  margin: number
  /** 正文字号（像素），标题、副标题、注记按它的倍数取。 / Body font size in pixels; title, subtitle, and note sizes are multiples of it. */
  fontPx: number
  map: LayoutRect
  title?: LayoutRect
  subtitle?: LayoutRect
  /** 标题下方的分隔线。 / Divider line below the title. */
  rule?: LayoutRect
  /** 经典样式底部放图例 / 比例尺 / 注记的方框。 / Box at the bottom of the classic style holding the legend / scale bar / note. */
  infoBox?: LayoutRect
  legend?: { box: LayoutRect; rows: LegendRowLayout[]; numbered: boolean }
  /** 色带图例：每个图层一格（模块化样式用）。 / Ramp legend: one step per layer (used by modular styles). */
  ramp?: { box: LayoutRect; steps: RampStepLayout[] }
  north?: LayoutRect
  scale?: LayoutRect
  /** 注记：align 为 'right' 时靠矩形右边绘制。 / Note: when align is 'right', draw it aligned to the right edge of the rectangle. */
  note?: LayoutRect & { align: 'left' | 'right' }
  /** 定位器及其中的当前范围框（相对整幅画布）。 / Locator and its current-extent frame (relative to the full canvas). */
  locator?: { box: LayoutRect; extent: LayoutRect }
}

/**
 * 按布局样式把地图、标题、副标题、图例、色带、指北针、比例尺、注记、定位器摆进画布。
 * 文字和地图分开摆放，地图铺满自己的矩形；返回各矩形，确定性、便于单测。
 *
 * Lay out the map, title, subtitle, legend, ramp, north arrow, scale bar, note, and locator according to the layout style.
 * Text and map occupy separate rectangles, with the map filling its own rectangle; returns deterministic rectangles for unit tests.
 */
export function layoutPage(w: number, h: number, items: readonly LegendItem[], opts: PageLayoutOpts): PageLayout {
  const short = Math.max(1, Math.min(w, h))
  const fs = Math.max(10, Math.round(short * 0.02))
  const m = Math.max(8, Math.round(short * 0.03))
  const gap = Math.round(fs * 0.8)
  const rowH = Math.round(fs * 1.6)
  const pad = Math.round(fs * 0.7)
  const out: PageLayout = { style: opts.style, margin: m, fontPx: fs, map: { x: m, y: m, w: w - 2 * m, h: h - 2 * m } }
  if (w <= 0 || h <= 0) return out
  const R = (x: number, y: number, rw: number, rh: number): LayoutRect => ({ x, y, w: Math.max(0, rw), h: Math.max(0, rh) })

  const hasTitle = Boolean(opts.title)
  const hasSub = Boolean(opts.subtitle)
  const bigTitle = opts.style === 'editorial'
  const titleH = hasTitle ? Math.round(fs * (bigTitle ? 2.6 : 1.9)) : 0
  const subH = hasSub ? Math.round(fs * 1.35) : 0
  const headerH = titleH + subH + (hasTitle || hasSub ? gap : 0)
  if (hasTitle) out.title = R(m, m, w - 2 * m, titleH)
  if (hasSub) out.subtitle = R(m, m + titleH, w - 2 * m, subH)
  const headerBottom = m + headerH

  const noteH = opts.note ? Math.round(fs * 1.2) : 0
  const northSize = Math.round(fs * 1.5)
  const northIn = (map: LayoutRect): LayoutRect =>
    R(map.x + map.w - northSize - gap, map.y + gap, northSize, Math.round(northSize * 1.3))

  const legendRows = (): LegendRowLayout[] =>
    opts.legend && items.length > 0
      ? items.map((it) => ({ x: 0, y: 0, w: 0, h: rowH, fill: it.fill, stroke: it.stroke, kind: it.kind }))
      : []

  if (opts.style === 'classic') {
    const rows = legendRows()
    const infoH = rows.length > 0 || opts.scale || opts.note ? pad * 2 + rowH : 0
    out.map = R(m, headerBottom, w - 2 * m, h - m - infoH - (infoH > 0 ? gap : 0) - headerBottom)
    if (hasTitle || hasSub) out.rule = R(m, headerBottom - Math.round(gap * 0.5), w - 2 * m, Math.max(2, Math.round(fs * 0.06)))
    if (opts.north) out.north = northIn(out.map)
    if (infoH > 0) {
      const box = R(m, h - m - infoH, w - 2 * m, infoH)
      out.infoBox = box
      let cx = box.x + pad
      const midY = box.y + box.h / 2
      if (rows.length > 0) {
        rows.forEach((row, i) => {
          const item = items[i]!
          const chipW = Math.max(6, Math.round(rowH * 0.6))
          const textW = Math.round(estimateTextWidth(item.name + (item.note ? ` ${item.note}` : ''), fs))
          row.x = cx
          row.y = midY - rowH / 2
          row.w = chipW + Math.round(fs * 0.8) + textW
          cx += row.w + gap
        })
        out.legend = { box, rows, numbered: false }
      }
      if (opts.note) {
        const noteW = Math.round(estimateTextWidth(opts.note, Math.round(fs * 0.9)))
        out.note = { ...R(box.x + box.w - pad - noteW, box.y + (box.h - noteH) / 2, noteW, noteH), align: 'right' }
      }
      if (opts.scale) {
        const avail = (out.note ? out.note.x - gap : box.x + box.w - pad) - cx - gap
        out.scale = R(cx + (rows.length > 0 ? gap : 0), box.y + pad, Math.max(fs * 3, Math.min(fs * 7, avail)), rowH)
      }
    }
    return out
  }

  if (opts.style === 'editorial') {
    const colW = Math.round(w * 0.3)
    const colX = w - m - colW
    out.map = R(m, headerBottom, colX - gap - m, h - m - headerBottom)
    if (hasTitle || hasSub) out.rule = R(m, headerBottom - Math.round(gap * 0.5), w - 2 * m, Math.max(3, Math.round(fs * 0.14)))
    if (opts.north) {
      const nh = Math.round(northSize * 1.3)
      out.north = R(out.map.x + gap, out.map.y + out.map.h - gap - nh, northSize, nh)
    }
    if (opts.note) out.note = { ...R(colX, h - m - noteH, colW, noteH), align: 'left' }
    if (opts.scale) out.scale = R(colX, h - m - noteH - (noteH > 0 ? gap : 0) - rowH, colW, rowH)
    let cursor = headerBottom
    if (opts.locator) {
      const lh = Math.round(colW * 0.75)
      out.locator = {
        box: R(colX, cursor, colW, lh),
        // 定位器比主图缩小 3 级：当前范围占定位器的 1/8，居中 / The locator is zoomed out 3 levels from the main map: the current extent occupies 1/8 of it, centered.
        extent: R(colX + colW * 0.4375, cursor + lh * 0.4375, colW * 0.125, lh * 0.125),
      }
      cursor += lh + gap
    }
    const rows = legendRows()
    if (rows.length > 0) {
      const bottom = (out.scale ? out.scale.y - gap : out.note ? out.note.y - gap : h - m)
      const fit = Math.max(0, Math.floor((bottom - cursor) / rowH))
      rows.slice(0, fit).forEach((row, i) => {
        row.x = colX
        row.y = cursor + i * rowH
        row.w = colW
      })
      const kept = rows.slice(0, fit)
      if (kept.length > 0) out.legend = { box: R(colX, cursor, colW, kept.length * rowH), rows: kept, numbered: false }
    }
    return out
  }

  // 模块化-右图 / 模块化-左图：地图占一侧，另一侧是图例面板和色带 / Modular-right / modular-left: the map occupies one side and the legend panel plus ramp occupy the other.
  const mapLeft = opts.style === 'mapLeft'
  const mapTop = mapLeft ? headerBottom : m
  out.map = mapLeft
    ? R(m, mapTop, Math.round(w * 0.58) - m, h - m - (noteH > 0 ? noteH + gap : 0) - mapTop)
    : R(Math.round(w * 0.42), mapTop, w - m - Math.round(w * 0.42), h - m - (noteH > 0 ? noteH + gap : 0) - mapTop)
  // 右图：面板栏在地图左侧；左图：面板栏在地图右侧 / Right-map variant: the panel column is left of the map; left-map variant: the panel column is right of the map.
  const sideX = mapLeft ? Math.round(w * 0.68) : m
  const sideW = mapLeft ? w - m - sideX : out.map.x - gap - m
  // 标题只在「模块化-右图」里与地图并排，宽度不能伸进地图 / The title sits beside the map only in the modular-right layout, so its width must not extend into the map.
  const headerW = (mapLeft ? sideX : out.map.x) - gap - m
  if (out.title) out.title.w = Math.max(0, Math.min(out.title.w, headerW))
  if (out.subtitle) out.subtitle.w = Math.max(0, Math.min(out.subtitle.w, headerW))
  if (opts.north) out.north = northIn(out.map)
  if (opts.note) {
    out.note = { ...R(out.map.x, h - m - noteH, out.map.w, noteH), align: mapLeft ? 'left' : 'right' }
  }
  const scaleH = Math.round(fs * 2.6)
  if (opts.scale) out.scale = R(sideX, h - m - scaleH, Math.min(sideW, fs * 8), scaleH)
  const rows = legendRows()
  const rampH = Math.round(fs * 2.6)
  const rampTop = h - m - (opts.scale ? scaleH + gap : 0) - (rows.length > 0 ? rampH : 0)
  if (rows.length > 0) {
    const stepGap = Math.round(fs * 0.2)
    const stepW = Math.max(1, (sideW - stepGap * (rows.length - 1)) / rows.length)
    const barH = Math.round(fs * 1.1)
    const steps: RampStepLayout[] = rows.map((row, i) => {
      const x = sideX + i * (stepW + stepGap)
      return {
        ...R(x, rampTop, stepW, barH),
        fill: row.fill,
        stroke: row.stroke ?? row.fill,
        label: R(x - stepGap / 2, rampTop + barH + Math.round(fs * 0.25), stepW + stepGap, Math.round(fs * 1.1)),
      }
    })
    out.ramp = { box: R(sideX, rampTop, sideW, rampH), steps }
    // 图例面板在色带上方；放不下的行不显示 / Legend panel sits above the ramp; rows that do not fit are not shown.
    const capH = Math.round(fs * 1.5)
    const panelTop = headerBottom
    const panelW = sideW
    const availRows = Math.max(0, Math.floor((rampTop - gap - panelTop - pad * 2 - capH) / rowH))
    const kept = rows.slice(0, availRows)
    kept.forEach((row, i) => {
      row.x = sideX + pad
      row.y = panelTop + pad + capH + i * rowH
      row.w = panelW - pad * 2
    })
    if (kept.length > 0) out.legend = { box: R(sideX, panelTop, panelW, pad * 2 + capH + kept.length * rowH), rows: kept, numbered: true }
  }
  return out
}
