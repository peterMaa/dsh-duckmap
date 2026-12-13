/**
 * maplibre 渲染规格：几何→图层类型、填充/描边/点样式、热力与蜂窝层、
 * supercluster 聚合圆/数字层，以及图层 id/source 命名与「内容形态」签名。
 * 自 MapView.tsx 拆分。
 *
 * MapLibre render spec: geometry -> layer kinds, fill/stroke/point styles, heatmap and hex layers,
 * supercluster cluster circles/count labels, plus layer id/source naming and the "content shape" signature.
 * Split out of MapView.tsx.
 */
import type { ExpressionSpecification, FilterSpecification, LayerSpecification, Map as MapLibreMap } from 'maplibre-gl'
import type { Feature, FeatureCollection } from 'geojson'
import { NO_DATA_COLOR, type DisplayMode, type LayerSummary, type LayerVisualStyle, type ThematicSpec } from './gis-types.js'
import { labelSizePx } from '../map-style-presets.js'

export type RenderKind = 'fill' | 'line' | 'circle'

/** 按几何类型决定该图层渲染哪几类 maplibre layer。 / Decide which MapLibre layer kinds to render from the geometry types. */
export function renderKinds(types: string[]): RenderKind[] {
  const k: RenderKind[] = []
  if (types.some((t) => t.includes('Polygon'))) k.push('fill')
  if (types.some((t) => t.includes('LineString'))) k.push('line')
  if (types.some((t) => t.includes('Point'))) k.push('circle')
  return k.length > 0 ? k : ['circle']
}

/** 渲染样式（color 为整体底色；fillColor 覆盖填充、pointRadius/strokeWidth 控制点位大小与描边）。 / Render style (`color` is the base color; `fillColor` overrides fills, `pointRadius`/`strokeWidth` control point size and stroke). */
export interface RenderStyle {
  color: string
  pointRadius?: number
  pointStrokeWidth?: number
  fillColor?: string
  /** 专题配色：设置后填充色由**字段值**决定，覆盖 fillColor/color。 / Thematic coloring: when set, fill color is driven by **field values**, overriding fillColor/color. */
  thematic?: ThematicSpec
  /** 地图样式面板配置的视觉样式（预设模板 / 色板 / 透明度 / 描边 / 地名）。 / Visual style configured in the map style panel (preset template / palette / opacity / stroke / labels). */
  visualStyle?: LayerVisualStyle
  /** 图层属性「显示」页的整体不透明度（0.05~1，缺省 1）；作为乘数叠加到本图层的全部渲染层。 / Overall opacity from the layer properties "Display" tab (0.05-1, default 1), multiplied into every render layer of this layer. */
  opacity?: number
}

/** 图层整体不透明度（非法值按 1 处理）。 / Overall layer opacity (invalid values fall back to 1). */
export function layerOpacityOf(style: { opacity?: number }): number {
  const op = style.opacity
  return typeof op === 'number' && Number.isFinite(op) ? Math.max(0, Math.min(1, op)) : 1
}

/**
 * 可见范围判定：与 maplibre 的 minzoom / maxzoom 语义一致（min ≤ zoom < max），缺省边界为 0 与 24。
 * deck.gl 图层没有原生缩放范围，deck 路径用它在下发图层时门控 `visible`。
 *
 * Zoom-range predicate matching MapLibre minzoom/maxzoom semantics (min <= zoom < max), with default bounds 0 and 24.
 * deck.gl layers have no native zoom range, so the deck path uses this to gate `visible` when pushing layers.
 */
export function inZoomRange(zr: { min?: number; max?: number } | undefined, zoom: number): boolean {
  if (!zr) return true
  return zoom >= (zr.min ?? 0) && zoom < (zr.max ?? 24)
}

/** 可见范围 → maplibre 层的 minzoom / maxzoom。缺省边界显式写成 0 / 24，因此清除范围后调用方可直接覆盖复位。 / Zoom range -> MapLibre minzoom/maxzoom. Default bounds are written explicitly as 0 / 24, so callers can reset by overwriting after clearing a range. */
export function zoomRangeZoomProps(zr: { min?: number; max?: number } | undefined): { minzoom: number; maxzoom: number } {
  return { minzoom: zr?.min ?? 0, maxzoom: zr?.max ?? 24 }
}

/**
 * 专题配色 → maplibre 数据驱动表达式。
 *
 * ⚠ **缺值必须单独判**：`['get', field]` 拿不到值时是 null，若直接喂给 `step` 会被当成
 * 最小值从而落进第一级 —— 那正是「把没有值画成值很小」的静默误导。所以数值型外面套
 * `case` 判空走中性灰；分类型的 `match` 末位兜底天然覆盖缺值。
 *
 * 返回 maplibre ExpressionSpecification，但本模块不引 maplibre 类型（客户端 chunk 外），故用 unknown。
 *
 * Thematic spec -> MapLibre data-driven expression.
 *
 * Warning: **missing values must be checked separately**. `['get', field]` yields null when absent, and feeding
 * that straight into `step` treats it as the minimum and puts it in the first class - the silent "draw missing as
 * tiny values" lie. So numeric specs wrap the expression in a `case` that renders null as neutral gray; categorical
 * `match` specs cover missing values through their final fallback.
 *
 * Returns a MapLibre ExpressionSpecification, but this module does not import MapLibre types (it lives outside the
 * client chunk), hence `unknown`.
 */
export function thematicPaint(spec: ThematicSpec): unknown {
  const get: unknown[] = ['get', spec.field]
  if (spec.categories && spec.categories.length > 0) {
    const args: unknown[] = ['match', ['to-string', get]]
    spec.categories.forEach((cat, i) => {
      args.push(cat, spec.colors[i] ?? NO_DATA_COLOR)
    })
    args.push(NO_DATA_COLOR) // 兜底：未列出的取值与缺值都落这里 / Fallback: unlisted values and missing values both land here
    return args
  }
  const step: unknown[] = ['step', ['number', get, 0], spec.colors[0] ?? NO_DATA_COLOR]
  spec.breaks.forEach((b, i) => {
    step.push(b, spec.colors[i + 1] ?? NO_DATA_COLOR)
  })
  // to-string(null) === ''，用它判「该要素在这个字段上没有值」 / to-string(null) === '', used to detect "no value for this field"
  return ['case', ['==', ['to-string', get], ''], NO_DATA_COLOR, step]
}

/**
 * 多要素循环色板 → maplibre 表达式（零额外属性带宽）：
 * 优先按轻量渲染键 `__i` 取模循环分配颜色，无 `__i` 时退回 GeoJSON `['id']`。
 *
 * Multi-feature cycling palette -> MapLibre expression (zero extra attribute bandwidth):
 * cycles colors modulo the lightweight render key `__i`, falling back to GeoJSON `['id']` when `__i` is absent.
 */
export function palettePaint(palette: readonly string[]): unknown {
  if (palette.length === 0) return '#60a5fa'
  if (palette.length === 1) return palette[0]!
  const idxExpr: unknown[] = [
    '%',
    ['abs', ['floor', ['to-number', ['coalesce', ['get', RENDER_ROW_KEY], ['id'], 0], 0]]],
    palette.length,
  ]
  const args: unknown[] = ['match', idxExpr]
  palette.forEach((c, i) => {
    args.push(i, c)
  })
  args.push(palette[0]!)
  return args
}

/** 填充色优先级：专题配色 > 多要素循环色板 > visualStyle.fillColor > fillColor > color。 / Fill color priority: thematic > multi-feature palette > visualStyle.fillColor > fillColor > color. */
function fillPaintOf(style: RenderStyle): unknown {
  if (style.thematic) return thematicPaint(style.thematic)
  const vs = style.visualStyle
  if (vs?.palette && vs.palette.length > 0) return palettePaint(vs.palette)
  return vs?.fillColor ?? style.fillColor ?? style.color
}

/** 线条/描边色：优先 visualStyle.strokeColor，缺省 color。 / Line/stroke color: visualStyle.strokeColor when present, otherwise color. */
function strokeColorOf(style: RenderStyle): string {
  return style.visualStyle?.strokeColor ?? style.color
}

/** 渲染一个普通要素层；聚合模式下 circle 层带 filter 排除聚合点（!has point_count）。
 *  fill 层填充=fillPaintOf、透明度=visualStyle.fillOpacity(默认0.45)；
 *  line 层线色/线宽受 visualStyle 控制；circle 层填充与描边均支持 visualStyle。
 *
 * Build a regular feature layer. In cluster mode the circle layer filters out cluster points (!has point_count):
 * the fill layer's paint/opacity come from fillPaintOf/visualStyle.fillOpacity (default 0.45);
 * the line layer's color/width follow visualStyle; the circle layer supports visualStyle for fill and stroke.
 */
export function makeRenderLayer(id: string, srcId: string, kind: RenderKind, style: RenderStyle, filter?: FilterSpecification): LayerSpecification {
  const base = filter ? { filter } : {}
  const vs = style.visualStyle
  const op = layerOpacityOf(style)
  if (kind === 'fill') {
    const showBorder = vs ? vs.showBorder : true
    return {
      ...base,
      id,
      type: 'fill',
      source: srcId,
      paint: {
        'fill-color': fillPaintOf(style) as never,
        'fill-opacity': (vs ? vs.fillOpacity : 0.45) * op,
        'fill-outline-color': showBorder ? strokeColorOf(style) : 'rgba(0, 0, 0, 0)',
      },
    }
  }
  if (kind === 'line') {
    const lineColor = style.thematic
      ? thematicPaint(style.thematic)
      : vs?.palette && vs.palette.length > 0
        ? palettePaint(vs.palette)
        : strokeColorOf(style)
    return {
      ...base,
      id,
      type: 'line',
      source: srcId,
      ...(vs && !vs.showBorder ? { layout: { visibility: 'none' as const } } : {}),
      paint: {
        'line-color': lineColor as never,
        'line-width': vs ? vs.strokeWidth : 2,
        'line-opacity': op,
      },
    }
  }
  return {
    ...base,
    id,
    type: 'circle',
    source: srcId,
    paint: {
      'circle-color': fillPaintOf(style) as never,
      'circle-opacity': (vs ? vs.fillOpacity : 1) * op,
      'circle-radius': style.pointRadius ?? 2,
      'circle-stroke-width': vs ? (vs.showBorder ? vs.strokeWidth : 0) : (style.pointStrokeWidth ?? 1),
      'circle-stroke-color': strokeColorOf(style),
    },
  }
}

/** 面图层外轮廓层：支持 visualStyle 自定义颜色/线宽/边界开关；未配置 visualStyle 时保持原有压暗描边。 / Polygon outline layer: visualStyle customizes color/width/border toggle; without visualStyle it keeps the original darkened outline. */
export function makeOutlineLayer(id: string, srcId: string, style: RenderStyle, visible = true): LayerSpecification {
  const vs = style.visualStyle
  const show = visible && (vs ? vs.showBorder : true)
  return {
    id,
    type: 'line',
    source: srcId,
    layout: { visibility: show ? 'visible' : 'none' },
    paint: {
      'line-color': vs ? vs.strokeColor : darkenHex(style.fillColor ?? style.color, 0.55),
      'line-width': vs ? vs.strokeWidth : (style.pointStrokeWidth ?? 1),
      'line-opacity': layerOpacityOf(style),
    },
  }
}

/** 地名/要素文本标注层（symbol）：中文依赖 MapView 的 localIdeographFontFamily 渲染。 / Place/feature label layer (symbol): Chinese glyphs rely on MapView's localIdeographFontFamily. */
export function makeLabelLayer(
  id: string,
  srcId: string,
  style: RenderStyle,
  labelField: string,
  visible = true,
): LayerSpecification {
  const vs = style.visualStyle
  const show = visible && !!vs?.showLabels && !!labelField
  return {
    id,
    type: 'symbol',
    source: srcId,
    layout: {
      visibility: show ? 'visible' : 'none',
      'text-field': ['to-string', ['coalesce', ['get', labelField], '']],
      'text-font': ['Noto Sans Regular'],
      'text-size': labelSizePx(vs?.labelSize),
      'text-allow-overlap': false,
      'text-padding': 4,
      'text-max-width': 10,
    },
    paint: {
      'text-color': vs?.labelColor ?? '#1e293b',
      'text-halo-color': vs?.labelHaloColor ?? '#ffffff',
      'text-halo-width': 1.2,
      'text-halo-blur': 0.5,
      'text-opacity': layerOpacityOf(style),
    },
  }
}

/**
 * 乐观 60fps 即时样式应用（供 StyleDrawer 拖动滑块/改色/选预设时直接作用于当前 MapLibre 画布，
 * 无需等待 180ms 防抖保存与 1s 轮询回显）。
 *
 * Optimistic 60fps style application (lets StyleDrawer sliders/color pickers/presets act directly on the live
 * MapLibre canvas without waiting for the 180ms debounced save and 1s polling echo).
 */
export function applyVisualStyleToMap(
  map: MapLibreMap | null,
  layerId: string,
  vs: LayerVisualStyle,
  opts: { visible?: boolean; thematic?: ThematicSpec; labelField?: string; opacity?: number } = {},
): void {
  if (!map) return
  const visible = opts.visible !== false
  const op = layerOpacityOf({ opacity: opts.opacity })
  const fillExpr = opts.thematic
    ? thematicPaint(opts.thematic)
    : vs.palette && vs.palette.length > 0
      ? palettePaint(vs.palette)
      : vs.fillColor
  const safe = (fn: () => void) => {
    try { fn() } catch { /* 样式重载期间图层可能暂缺，忽略由 syncLayers 兜底 / Layers may be missing during a style reload; ignore and let syncLayers recover */ }
  }

  // 1) 面填充层 / 1) Polygon fill layer
  const fillId = RID(layerId, 'fill')
  if (map.getLayer(fillId)) {
    safe(() => {
      map.setPaintProperty(fillId, 'fill-color', fillExpr as never)
      map.setPaintProperty(fillId, 'fill-opacity', vs.fillOpacity * op)
      map.setPaintProperty(fillId, 'fill-outline-color', vs.showBorder ? vs.strokeColor : 'rgba(0, 0, 0, 0)')
    })
  }
  // 2) 面外轮廓层 / 2) Polygon outline layer
  const outlineId = RID(layerId, 'outline')
  if (map.getLayer(outlineId)) {
    safe(() => {
      map.setLayoutProperty(outlineId, 'visibility', visible && vs.showBorder ? 'visible' : 'none')
      map.setPaintProperty(outlineId, 'line-color', vs.strokeColor)
      map.setPaintProperty(outlineId, 'line-width', vs.strokeWidth)
    })
  }
  // 3) 线图层 / 3) Line layer
  const lineId = RID(layerId, 'line')
  if (map.getLayer(lineId)) {
    const lineExpr = opts.thematic
      ? thematicPaint(opts.thematic)
      : vs.palette && vs.palette.length > 0
        ? palettePaint(vs.palette)
        : vs.strokeColor
    safe(() => {
      map.setLayoutProperty(lineId, 'visibility', visible && vs.showBorder ? 'visible' : 'none')
      map.setPaintProperty(lineId, 'line-color', lineExpr as never)
      map.setPaintProperty(lineId, 'line-width', vs.strokeWidth)
    })
  }
  // 4) 点图层（含 dataset 的 data-points） / 4) Point layer (including the dataset's data-points)
  const circleIds = layerId === 'dataset' ? ['data-points', RID(layerId, 'circle')] : [RID(layerId, 'circle')]
  for (const cid of circleIds) {
    if (!map.getLayer(cid)) continue
    safe(() => {
      map.setPaintProperty(cid, 'circle-color', fillExpr as never)
      map.setPaintProperty(cid, 'circle-opacity', vs.fillOpacity * op)
      map.setPaintProperty(cid, 'circle-stroke-width', vs.showBorder ? vs.strokeWidth : 0)
      map.setPaintProperty(cid, 'circle-stroke-color', vs.strokeColor)
    })
  }
  // 5) 地名标注层（已挂载时直接更新字号/颜色/字段/显隐；尚未挂载由 syncLayers 补建） / 5) Label layer (update size/color/field/visibility if mounted; syncLayers creates it otherwise)
  const labelId = RID(layerId, 'label')
  if (map.getLayer(labelId)) {
    const field = opts.labelField ?? vs.labelField
    safe(() => {
      map.setLayoutProperty(labelId, 'visibility', visible && vs.showLabels && !!field ? 'visible' : 'none')
      if (field) map.setLayoutProperty(labelId, 'text-field', ['to-string', ['coalesce', ['get', field], '']])
      map.setLayoutProperty(labelId, 'text-size', labelSizePx(vs.labelSize))
      map.setPaintProperty(labelId, 'text-color', vs.labelColor)
      map.setPaintProperty(labelId, 'text-halo-color', vs.labelHaloColor ?? '#ffffff')
    })
  }
}

/** 简单压暗十六进制色（f 比例 <1 更暗）；非法输入原样返回。供面图层外轮廓与填充色区分（同色时边界不可见）。 / Darken a hex color by factor f (f < 1 is darker); invalid input is returned unchanged. Used to distinguish polygon outlines from fills (identical colors make borders invisible). */
export function darkenHex(hex: string, f = 0.55): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim())
  if (!m) return hex
  const n = parseInt(m[1]!, 16)
  const r = Math.round(((n >> 16) & 255) * f)
  const g = Math.round(((n >> 8) & 255) * f)
  const b = Math.round((n & 255) * f)
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`
}

/** 扫出要素集里 density 属性的峰值（无 density 属性返回 0）。 / Scan the peak `density` value in a feature collection (0 when no density property exists). */
export function maxDensityOf(geo: FeatureCollection): number {
  let max = 0
  for (const f of geo.features) {
    const d = Number(f?.properties?.density)
    if (Number.isFinite(d) && d > max) max = d
  }
  return max
}

/** 蜂窝柱最大高度（米）：按图层 bbox 短边比例钳制 40–200m，避免大尺度失真。 / Max hex column height (meters): 2% of the bbox short side, clamped to 40-200m to avoid distortion at large scales. */
export function hexHeightFor(bbox: [number, number, number, number] | null): number {
  if (!bbox) return 100
  const [w, s, e, n] = bbox
  const midLat = (s + n) / 2
  const mPerDegLon = 111320 * Math.cos((midLat * Math.PI) / 180)
  const mPerDegLat = 110540
  const short = Math.min((e - w) * mPerDegLon, (n - s) * mPerDegLat)
  return Math.max(40, Math.min(200, short * 0.02))
}

/** 平面热力图：maplibre 原生 heatmap 层。weight 按 density 归一化到 [0,1]；无 density 则按点数计数（weight=1）。 / Flat heatmap: native MapLibre heatmap layer. Weight normalizes density to [0,1]; without density each point counts as 1 (weight=1). */
export function makeHeatLayer(id: string, srcId: string, maxDensity: number, opacity = 1): LayerSpecification {
  const weight: ExpressionSpecification | number = maxDensity > 0
    ? ['case', ['has', 'density'],
        ['interpolate', ['linear'], ['get', 'density'], 0, 0, maxDensity, 1],
        1]
    : 1
  return {
    id,
    type: 'heatmap',
    source: srcId,
    paint: {
      'heatmap-weight': weight,
      'heatmap-intensity': 1,
      'heatmap-color': ['interpolate', ['linear'], ['heatmap-density'],
        0, 'rgba(0, 0, 0, 0)',
        0.1, 'rgba(35, 74, 135, 0.55)',
        0.3, 'rgb(48, 142, 178)',
        0.5, 'rgb(120, 198, 121)',
        0.7, 'rgb(254, 221, 87)',
        0.9, 'rgb(244, 110, 50)',
        1, 'rgb(170, 20, 20)'] as ExpressionSpecification,
      'heatmap-radius': ['interpolate', ['linear'], ['zoom'], 0, 10, 6, 20, 12, 34] as ExpressionSpecification,
      'heatmap-opacity': 0.85 * layerOpacityOf({ opacity }),
    },
  }
}

/** 蜂窝热力图：六边形柱（fill-extrusion），柱高=density 归一化×maxHeight，颜色热色带。 / Hex heatmap: hexagonal columns (fill-extrusion), height = normalized density * maxHeight, colored with a heat ramp. */
export function makeHexLayer(id: string, srcId: string, maxDensity: number, maxHeight: number, opacity = 1): LayerSpecification {
  const h = maxDensity > 0 ? maxHeight : 0
  return {
    id,
    type: 'fill-extrusion',
    source: srcId,
    paint: {
      'fill-extrusion-color': maxDensity > 0
        ? ['interpolate', ['linear'], ['get', 'density'],
            0, '#234a87', maxDensity * 0.25, '#308eb2', maxDensity * 0.5, '#78c679',
            maxDensity * 0.75, '#fedd57', maxDensity, '#f06e32'] as ExpressionSpecification
        : '#234a87',
      'fill-extrusion-height': maxDensity > 0
        ? ['interpolate', ['linear'], ['get', 'density'], 0, 0, maxDensity, h] as ExpressionSpecification
        : 0,
      'fill-extrusion-base': 0,
      'fill-extrusion-opacity': 0.82 * layerOpacityOf({ opacity }),
      'fill-extrusion-vertical-gradient': false,
    },
  }
}

/** 聚合圈最大半径（px），随数量增长。 / Cluster circle radius stops (px), growing with feature count. */
export const CLUSTER_BASE_RADIUS: Array<[number, number]> = [
  [0, 34], [100, 46], [1000, 60], [10000, 74], [100000, 92],
]

/** 把 #rrggbb 往白色（percent>0）或黑色（percent<0）方向调亮/调暗，用于生成加深色阶。 / Lighten (percent > 0) or darken (percent < 0) a #rrggbb color, used to generate darker shades. */
export function shadeColor(hex: string, percent: number): string {
  const h = hex.replace('#', '')
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h
  const num = parseInt(full, 16)
  if (!Number.isFinite(num) || full.length !== 6) return hex
  const amt = Math.round(2.55 * percent)
  const r = Math.min(255, Math.max(0, (num >> 16) + amt))
  const g = Math.min(255, Math.max(0, ((num >> 8) & 0xff) + amt))
  const b = Math.min(255, Math.max(0, (num & 0xff) + amt))
  return `#${((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1)}`
}

/** 圈色：以图层基色为基准，数量越大颜色越深（浅色 → 基色 → 深色）。 / Cluster circle color: based on the layer color, darker as the count grows (light -> base -> dark). */
export function clusterColorFor(base: string): ExpressionSpecification {
  const stops: Array<[number, string]> = [
    [0, shadeColor(base, 42)],
    [10, shadeColor(base, 20)],
    [100, base],
    [1000, shadeColor(base, -22)],
    [10000, shadeColor(base, -45)],
  ]
  return ['interpolate', ['linear'], ['get', 'point_count'], ...stops.flat()] as ExpressionSpecification
}

/** 圈半径：按 point_count 插值（数量越大圈越大）。 / Circle radius interpolated by point_count (larger counts yield larger circles). */
export function clusterRadius(): ExpressionSpecification {
  return ['interpolate', ['linear'], ['get', 'point_count'], ...CLUSTER_BASE_RADIUS.flat()] as ExpressionSpecification
}

/** supercluster 聚合圈：单层 circle + circle-blur 羽化边缘（内发光），点击放大（见 click handler）。 / supercluster circle: single circle layer with circle-blur feathered edge (inner glow); clicking zooms in (see click handler). */
export function makeClusterLayer(id: string, srcId: string, color: string, opacity = 1): LayerSpecification {
  return {
    id,
    type: 'circle',
    source: srcId,
    filter: ['has', 'point_count'],
    paint: {
      'circle-color': clusterColorFor(color),
      'circle-radius': clusterRadius(),
      'circle-blur': 1,
      'circle-opacity': layerOpacityOf({ opacity }),
    },
  }
}

/** 重合气泡（聚合显示）圈半径：数量越大圈越大（重合组规模通常远小于全图聚合，档位比 supercluster 小一档）。 / Coincident bubble radius stops (cluster display): larger counts yield larger bubbles (coincident groups are far smaller than global clusters, so stops are one notch below supercluster's). */
export const COINCIDENT_CLUSTER_RADIUS: Array<[number, number]> = [
  [0, 15], [10, 20], [100, 26], [1000, 34], [10000, 44],
]

/**
 * 聚合显示气泡层（重合值归并模式）：实心圆 + 白描边（区别于 supercluster 的羽化光圈）。
 * 气泡要素带 __cluster=true / point_count / point_count_abbreviated / __members（见 coincident-cluster.ts）；
 * 点击气泡弹成员明细（见 MapView click handler），不再放大拆散。
 *
 * Coincident-cluster bubble layer (merge-by-coincidence mode): solid circle + white stroke (unlike supercluster's
 * feathered glow). Bubble features carry __cluster=true / point_count / point_count_abbreviated / __members
 * (see coincident-cluster.ts); clicking a bubble shows its members (see MapView click handler) instead of splitting on zoom.
 */
export function makeCoincidentClusterLayer(id: string, srcId: string, color: string, opacity = 1): LayerSpecification {
  return {
    id,
    type: 'circle',
    source: srcId,
    filter: ['==', ['get', '__cluster'], true],
    paint: {
      'circle-color': clusterColorFor(color),
      'circle-radius': ['interpolate', ['linear'], ['get', 'point_count'], ...COINCIDENT_CLUSTER_RADIUS.flat()] as ExpressionSpecification,
      'circle-stroke-width': 2.5,
      'circle-stroke-color': 'rgba(255, 255, 255, 0.85)',
      'circle-opacity': layerOpacityOf({ opacity }),
    },
  }
}

/** 聚合圈中心数字：官方 supercluster 模式（symbol + text-field 取 point_count_abbreviated，如 1.2k）。 / Cluster count label: official supercluster mode (symbol + text-field reading point_count_abbreviated, e.g. 1.2k). */
export function makeClusterCountLayer(id: string, srcId: string, opacity = 1): LayerSpecification {
  return {
    id,
    type: 'symbol',
    source: srcId,
    filter: ['has', 'point_count'],
    layout: {
      'text-field': ['get', 'point_count_abbreviated'],
      'text-font': ['Noto Sans Regular'],
      'text-size': ['interpolate', ['linear'], ['get', 'point_count'], 0, 12, 1000, 14, 100000, 18],
      'text-allow-overlap': true,
      'text-ignore-placement': true,
    },
    paint: {
      'text-color': '#ffffff',
      'text-halo-color': 'rgba(0, 0, 0, 0.55)',
      'text-halo-width': 1.5,
      'text-opacity': layerOpacityOf({ opacity }),
    },
  }
}

export const LAYER_KINDS: RenderKind[] = ['fill', 'line', 'circle']

/**
 * 乐观 60fps 即时专题分级配色更新（供「分级色彩」调整单级填充色/反转色带时立即刷新画布）。
 *
 * Optimistic 60fps thematic class-color update (refreshes the canvas immediately when a per-class fill or the
 * ramp direction changes in Graduated Colors).
 */
export function applyThematicToMap(
  map: MapLibreMap | null,
  layerId: string,
  thematic: ThematicSpec | undefined,
  fallbackColor: string,
): void {
  if (!map) return
  const expr = thematic ? thematicPaint(thematic) : fallbackColor
  const safe = (fn: () => void) => {
    try { fn() } catch { /* ignore */ }
  }
  const fillId = RID(layerId, 'fill')
  if (map.getLayer(fillId)) safe(() => map.setPaintProperty(fillId, 'fill-color', expr as never))
  const lineId = RID(layerId, 'line')
  if (map.getLayer(lineId)) safe(() => map.setPaintProperty(lineId, 'line-color', expr as never))
  const circleIds = layerId === 'dataset' ? ['data-points', RID(layerId, 'circle')] : [RID(layerId, 'circle')]
  for (const cid of circleIds) {
    if (map.getLayer(cid)) safe(() => map.setPaintProperty(cid, 'circle-color', expr as never))
  }
}

/** 一个图层的全部可能渲染层后缀（普通 fill/line/circle + 聚合 + 平面热力 heat + 蜂窝 hex + 面描边 outline + 地名 label + 图表 chart）。 / All possible render-layer suffixes for a layer (regular fill/line/circle + cluster + flat heatmap heat + hex + polygon outline + label + chart). */
export const ALL_RENDER_SUFFIXES: string[] = [...LAYER_KINDS, 'cluster', 'cluster-count', 'heat', 'hex', 'outline', 'label', 'chart']

/** 渲染轻量 GeoJSON（/webgis/layer-render）每个要素自带的键：稳定行号（= layer.geojson.features 下标）与所属图层 id。 / Keys carried by each feature in lightweight render GeoJSON (/webgis/layer-render): the stable row number (= index in layer.geojson.features) and the owning layer id. */
export const RENDER_ROW_KEY = '__i'

export const RENDER_LAYER_KEY = '__layer'

/**
 * 构造「原始行号 → 要素」的查找函数，供按行号高亮、定位选中项时从客户端缓存里取要素。
 * 渲染轻量缓存（/webgis/layer-render）与未过滤的全量缓存的数组下标就是行号；
 * 经定义查询过滤的全量缓存（/webgis/gis-result）只含匹配要素，每个要素带 __i（原始行号），按它建表查找。
 *
 * Build a "original row number -> feature" lookup so row-based highlighting and selected-item location can
 * fetch features from the client cache. For the lightweight render cache (/webgis/layer-render) and the unfiltered
 * full cache, the array index is the row number; the definition-query-filtered full cache (/webgis/gis-result)
 * contains only matching features, each carrying __i (the original row number), so build the map from that.
 */
export function rowLookupOf(fc: FeatureCollection): (row: number) => Feature | undefined {
  const first = fc.features[0]
  if (!(first && typeof first.properties?.[RENDER_ROW_KEY] === 'number')) {
    return (row) => fc.features[row]
  }
  const byRow = new Map<number, Feature>()
  for (const f of fc.features) {
    const row = f.properties?.[RENDER_ROW_KEY]
    if (typeof row === 'number') byRow.set(row, f)
  }
  return (row) => byRow.get(row)
}

/** deck.gl 出图的展示方式（弧线/轨迹/围墙/辐射）；这些模式走 deck 注册表渲染，不建 maplibre 层。
 *  注意：tile3d 由独立懒 chunk（tile3d.js）渲染，不进入常规 deck 图表管线。
 *
 * deck.gl display modes (arc/trips/wall/radial); these render through the deck registry and create no MapLibre layers.
 * Note: tile3d is rendered by a separate lazy chunk (tile3d.js) and stays outside the regular deck chart pipeline.
 */
export const DECK_MODES: ReadonlySet<DisplayMode> = new Set(['arc', 'trips', 'wall', 'radial'])

export const SRC = (id: string) => `gis-${id}`

export const RID = (id: string, kind: string) => `gis-${id}-${kind}`

/** 蜂窝归并结果专用 source（与原图层 source 分开，避免污染 points 数据）。 / Dedicated source for hex aggregation results (separate from the layer source so the points data stays clean). */
export const SRC_HEX = (id: string) => `gis-${id}-hex`

/** 叠加图表符号专用点 source（锚定在各要素质心/位置，独立于原几何 source）。 / Dedicated point source for overlay chart symbols (anchored at feature centroids/positions, independent of the original geometry source). */
export const SRC_CHART = (id: string) => `gis-${id}-chart`

/** 图层“内容形态”签名：rev 之外的渲染关键属性变化也驱动重建（同 id 换数据集/几何形态/渲染器时兜底）。
 *  若不比较这些，换 dataset 时 rev 都归 0、颜色样式又恰好相同 → 变更判定 miss、旧层残留新数据不拉。
 *
 * Layer "content shape" signature: render-relevant property changes beyond `rev` also trigger a rebuild (covers
 * replacing the dataset/geometry kind/renderer under the same id). Without comparing these, swapping the dataset
 * resets rev to 0 while colors happen to match, so change detection misses it and the stale layer never fetches new data.
 */
export function layerShapeKey(s: {
  geometryTypes?: string[]; renderer?: string; dataFormat?: string; name?: string; source?: string
}): string {
  return JSON.stringify({ gt: s.geometryTypes, ren: s.renderer, df: s.dataFormat, name: s.name, src: s.source })
}
