/**
 * deck.gl GeoArrow 图层构造：大文件点/线图层按 Arrow 二进制直吃（@geoarrow/deck.gl-geoarrow）。
 *
 * >10 万图层走「deck 原始数据」渲染路径时，客户端 fetch /webgis/arrow → tableFromIPC 还原 GeoArrow
 * Table（ARROW:extension:name 定位几何列）→ 这里按几何类型构造对应 GeoArrow 图层，挂 MapboxOverlay。
 *
 * - 点 → GeoArrowScatterplotLayer
 * - 线 → GeoArrowPathLayer（无 worker 依赖）
 * - 面 → GeoArrowPolygonLayer（threads 的 node 内置已用 tsdown NODE_SHIMS 垫平，earcut worker 自托管）
 *   —— 三者均可拾取（带 __rid 行号列 → host 按 rowid 回查整行属性）。
 * - host 层：多几何族混合表禁用 Arrow（避免静默只编主族），回退 geojson → 本文件 makeRawGeojsonLayers。
 *
 * 另提供 geojson 兜底渲染（materialized 大层 / 多族混合）：按几何族一族一层 Scatterplot/Path/PolygonLayer。
 *
 * ⚠️ 本模块依赖 @geoarrow/deck.gl-geoarrow（内部无扩展名相对 import，Node ESM 解析不了），
 * 只能经 client bundle（tsdown）验证；纯逻辑在 geoarrow-utils.ts 可 Node 单测。
 *
 * deck.gl GeoArrow layer construction: large point/line layers consume Arrow binary directly (@geoarrow/deck.gl-geoarrow).
 * When layers above 100k use the "deck raw data" rendering path, the client fetches /webgis/arrow -> tableFromIPC restores a GeoArrow Table
 * (ARROW:extension:name locates the geometry column) -> this module builds the matching GeoArrow layer by geometry type and mounts it on MapboxOverlay.
 * - point -> GeoArrowScatterplotLayer
 * - line -> GeoArrowPathLayer (no worker dependency)
 * - polygon -> GeoArrowPolygonLayer (threads' node builtin is shimmed via tsdown NODE_SHIMS; the earcut worker is self-hosted)
 * -- all three are pickable (they carry a __rid row-number column -> the host looks up full-row attributes by rowid).
 * - host side: tables mixing geometry families disable Arrow (to avoid silently encoding only the primary family) and fall back to geojson ->
 * makeRawGeojsonLayers in this file.
 * Also provides geojson fallback rendering (materialized large layers / mixed families): one Scatterplot/Path/PolygonLayer per geometry family.
 * WARNING: this module depends on @geoarrow/deck.gl-geoarrow (extensionless relative imports internally, which Node ESM cannot resolve), so it can only
 * be verified through the client bundle (tsdown); pure logic in geoarrow-utils.ts can be unit-tested in Node.
 */
import { GeoArrowPathLayer, GeoArrowPolygonLayer, GeoArrowScatterplotLayer } from '@geoarrow/deck.gl-geoarrow'
import { PathLayer, PolygonLayer, ScatterplotLayer } from '@deck.gl/layers'
import type { Layer } from '@deck.gl/core'
import type { Table } from 'apache-arrow'
import type { FeatureCollection } from 'geojson'
import { geojsonFamilies, geometryKindOf, hexToRgb, rawLineData, rawPointData, rawPolygonData } from './geoarrow-utils.js'
import { NO_DATA_COLOR, type LayerVisualStyle, type ThematicSpec } from './gis-types.js'
import { layerOpacityOf } from './map-render-spec.js'

export interface GeoArrowSpec {
  id: string
  color: string
  visible: boolean
  /** 点位半径（像素，与 maplibre circle-radius 同语义；缺省 4）。 / Point radius (pixels, same semantics as maplibre circle-radius; default 4). */
  radius?: number
  /** 面图层 earcut worker URL（自托管 /webgis/earcut-worker.js；缺省 null = 主线程 earcut）。 / Earcut worker URL for polygon layers (self-hosted /webgis/earcut-worker.js; null = main-thread earcut). */
  earcutWorkerUrl?: string | null
  /** 专题配色：设置后每个要素按字段值取色，覆盖 color。 / Thematic coloring: when set, each feature is colored by its field value, overriding color. */
  thematic?: ThematicSpec
  /** 地图样式面板配置的视觉样式（透明度 / 描边宽 / 边界显隐 / 色板 / 线条填充色）。 / Visual style configured in the map style panel (opacity / stroke width / boundary visibility / palette / line fill color). */
  visualStyle?: LayerVisualStyle
  /** 图层属性「显示」页的整体不透明度（0.05~1，缺省 1）；作为乘数叠加到填充、描边与专题色。 / Overall opacity from the layer properties "Display" tab (0.05-1, default 1); multiplied into fills, strokes, and thematic colors. */
  opacity?: number
  /** 可见范围（min/max zoom）；deck.gl 无原生缩放范围，下发时据此门控 visible（见 DeckController）。 / Visibility zoom range (min/max zoom); deck.gl has no native zoom range, so visible is gated from this when sent down (see DeckController). */
  zoomRange?: { min?: number; max?: number }
}

/** #[rgb] / #rrggbb → [r,g,b]（失败回中性灰）。 / #[rgb] / #rrggbb -> [r,g,b] (neutral gray on failure). */
function rgbOf(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex).trim())
  if (!m) return [156, 163, 175]
  let h = m[1]!
  if (h.length === 3) h = h.split('').map((c) => c + c).join('')
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
}

/** 编译一份「属性值 → RGB」的判定器（LUT 与 geojson accessor 共用同一套规则）。 / Compiles an "attribute value -> RGB" resolver (the LUT and the geojson accessor share the same rules). */
export function compileThematic(spec: ThematicSpec): (raw: unknown) => [number, number, number] {
  const rgbList = spec.colors.map(rgbOf)
  const noData = rgbOf(NO_DATA_COLOR)
  const byCat = new Map<string, [number, number, number]>()
  if (spec.categories) spec.categories.forEach((c, i) => byCat.set(c, rgbList[i] ?? noData))
  return (raw: unknown): [number, number, number] => {
    if (raw == null || raw === '') return noData // 缺值单独一色，绝不落进任何一级 / Missing values get their own color and never fall into any class.
    if (spec.categories) return byCat.get(String(raw)) ?? noData
    const x = typeof raw === 'number' ? raw : Number(raw)
    if (!Number.isFinite(x)) return noData
    let idx = 0
    while (idx < spec.breaks.length && x > spec.breaks[idx]!) idx++
    return rgbList[idx] ?? noData
  }
}

/**
 * 专题配色 → 逐行颜色查找表（Uint8Array，每行 4 字节 RGBA）。
 *
 * 一次性预计算而非在 accessor 里逐帧判断：65 万行的 accessor 每帧都会跑，
 * 在里面查断点/比字符串会拖垮帧率。字段不在 Arrow schema 里 → 返回 null，
 * 调用方退回单色（**不要**静默画成灰，那会让人以为「全是缺值」）。
 *
 * Thematic coloring -> per-row color lookup table (Uint8Array, 4 RGBA bytes per row).
 * Precomputed once instead of evaluated per frame inside the accessor: the accessor for 650k rows runs every frame, so checking breakpoints/comparing
 * strings there would destroy the frame rate. Field not in the Arrow schema -> return null and let the caller fall back to a single color (**do not**
 * silently paint gray, which would look like "everything is missing").
 */
export function thematicLut(table: Table, spec: ThematicSpec, alpha: number): Uint8Array | null {
  const col = table.getChild(spec.field)
  if (!col) return null
  const n = table.numRows
  const pick = compileThematic(spec)
  const out = new Uint8Array(n * 4)
  for (let i = 0; i < n; i++) {
    const rgb = pick(col.get(i))
    const o = i * 4
    out[o] = rgb[0]; out[o + 1] = rgb[1]; out[o + 2] = rgb[2]; out[o + 3] = alpha
  }
  return out
}

/** 由查表构造 deck accessor。 / Builds a deck accessor from the lookup table. */
function lutAccessor(lut: Uint8Array): (o: unknown, info: { index: number }) => [number, number, number, number] {
  return (_o, info) => {
    const i = info.index * 4
    return [lut[i]!, lut[i + 1]!, lut[i + 2]!, lut[i + 3]!]
  }
}

/** 按循环色板构造逐行 RGBA 查找表（无专题配色且存在 visualStyle.palette 时生效）。 / Builds a per-row RGBA lookup table from a cyclic palette (used when there is no thematic spec but visualStyle.palette exists). */
function paletteLut(numRows: number, palette: readonly string[], alpha: number): Uint8Array {
  const rgbs = palette.map(rgbOf)
  const n = rgbs.length
  const out = new Uint8Array(numRows * 4)
  for (let i = 0; i < numRows; i++) {
    const rgb = rgbs[i % n]!
    const o = i * 4
    out[o] = rgb[0]; out[o + 1] = rgb[1]; out[o + 2] = rgb[2]; out[o + 3] = alpha
  }
  return out
}

/** 按几何类型构造 GeoArrow 图层：点 → Scatterplot；线 → Path；面 → Polygon。 / Builds GeoArrow layers by geometry type: point -> Scatterplot; line -> Path; polygon -> Polygon. */
export function makeGeoArrowLayers(spec: GeoArrowSpec, table: Table): Layer[] {
  const vs = spec.visualStyle
  const [fr, fg, fb] = hexToRgb(vs?.fillColor ?? spec.color)
  const [sr, sg, sb] = hexToRgb(vs?.strokeColor ?? spec.color)
  // 图层整体不透明度：各 alpha 在样式值（或缺省值）基础上统一乘以图层透明度。 / Layer-wide opacity: every alpha is multiplied by the layer opacity on top of the style value (or its default).
  const layerOp = layerOpacityOf(spec)
  const mul = (alpha: number): number => Math.round(alpha * layerOp)
  const fillAlpha = mul(vs ? Math.max(0, Math.min(255, Math.round(vs.fillOpacity * 255))) : 180)
  const pointAlpha = mul(vs ? Math.max(0, Math.min(255, Math.round(vs.fillOpacity * 255))) : 255)
  const strokeAlpha = mul(255)
  const showBorder = vs ? vs.showBorder : true
  const strokeWidth = vs ? vs.strokeWidth : 1
  const lineWidth = vs ? vs.strokeWidth : 2
  const palette = !spec.thematic && vs?.palette && vs.palette.length > 0 ? vs.palette : null

  const pointLut = spec.thematic
    ? thematicLut(table, spec.thematic, pointAlpha)
    : palette
      ? paletteLut(table.numRows, palette, pointAlpha)
      : null
  const pointFillAccessor = pointLut ? lutAccessor(pointLut) : [fr, fg, fb, pointAlpha]
  const lineLut = spec.thematic
    ? thematicLut(table, spec.thematic, strokeAlpha)
    : palette
      ? paletteLut(table.numRows, palette, strokeAlpha)
      : null
  const lineAccessor = lineLut ? lutAccessor(lineLut) : [sr, sg, sb, strokeAlpha]
  const kind = geometryKindOf(table)
  const common = {
    id: `deck-${spec.id}-raw`,
    // @geoarrow/deck.gl-geoarrow 的 data 声明为 RecordBatch；Table 与其有同构 schema/getChildAt，运行时可用（参考项目同法）。 / @geoarrow/deck.gl-geoarrow declares data as RecordBatch; Table has an isomorphic schema/getChildAt and works at runtime (same approach as the reference project).
    data: table as never,
    visible: spec.visible,
    // 全几何可拾取：命中行带 __rid（duckGeom 路径 rowid()）→ MapView 调 /webgis/arrow-rid 回查整行属性。 / All geometries pickable: hit rows carry __rid (rowid() on the duckGeom path) -> MapView calls /webgis/arrow-rid to fetch the full row's attributes.
    pickable: true,
  }
  if (kind === 'point') {
    return [new GeoArrowScatterplotLayer({
      ...common,
      stroked: showBorder && strokeWidth > 0,
      getFillColor: pointFillAccessor as never,
      getLineColor: [sr, sg, sb, strokeAlpha] as never,
      getLineWidth: strokeWidth,
      lineWidthUnits: 'pixels',
      getRadius: spec.radius ?? 4,
      radiusUnits: 'pixels',
    })]
  }
  if (kind === 'line') {
    return [new GeoArrowPathLayer({
      ...common,
      visible: spec.visible && showBorder,
      getColor: lineAccessor as never,
      getWidth: lineWidth,
      widthUnits: 'pixels',
    })]
  }
  if (kind === 'polygon') {
    const polyLut = spec.thematic
      ? thematicLut(table, spec.thematic, fillAlpha)
      : palette
        ? paletteLut(table.numRows, palette, fillAlpha)
        : null
    return [new GeoArrowPolygonLayer({
      ...common,
      filled: true,
      stroked: showBorder && strokeWidth > 0,
      getFillColor: (polyLut ? lutAccessor(polyLut) : [fr, fg, fb, fillAlpha]) as never,
      getLineColor: [sr, sg, sb, strokeAlpha] as never,
      getLineWidth: strokeWidth,
      lineWidthUnits: 'pixels',
      // 自托管 earcut worker（worker 线程池并行剖分，百万面可用）；拿不到则主线程 earcut 兜底。 / Self-hosted earcut worker (worker thread pool triangulates in parallel, usable for millions of polygons); fall back to main-thread earcut when unavailable.
      earcutWorkerUrl: spec.earcutWorkerUrl ?? null,
    })]
  }
  return []
}

/** 全量物化/混合几何的 geojson → deck 原始层：按几何族**一族一层**（点/线/面各自子层），
 *  混合数据不再只画第一种几何；子层 id 带 `-raw-<kind>` 后缀供点击按族定位过滤数组。
 *
 * Full-materialization / mixed-geometry geojson -> deck raw layers: **one layer per geometry family** (separate point/line/polygon sublayers), so mixed
 * data no longer draws only the first geometry type; sublayer ids carry a `-raw-<kind>` suffix so clicks can locate the filtered array by family.
 */
export function makeRawGeojsonLayers(spec: GeoArrowSpec, geojson: FeatureCollection): Layer[] {
  const vs = spec.visualStyle
  const [fr, fg, fb] = hexToRgb(vs?.fillColor ?? spec.color)
  const [sr, sg, sb] = hexToRgb(vs?.strokeColor ?? spec.color)
  const layerOp = layerOpacityOf(spec)
  const mul = (alpha: number): number => Math.round(alpha * layerOp)
  const fillAlpha = mul(vs ? Math.max(0, Math.min(255, Math.round(vs.fillOpacity * 255))) : 180)
  const pointAlpha = mul(vs ? Math.max(0, Math.min(255, Math.round(vs.fillOpacity * 255))) : 255)
  const strokeAlpha = mul(255)
  const showBorder = vs ? vs.showBorder : true
  const strokeWidth = vs ? vs.strokeWidth : 1
  const lineWidth = vs ? vs.strokeWidth : 2
  const paletteRgbs = !spec.thematic && vs?.palette && vs.palette.length > 0 ? vs.palette.map(rgbOf) : null
  // 专题配色：逐要素按属性取值（这条路径的数据量在阈值以内，直接逐帧查表可接受）。 / Thematic coloring: color each feature by attribute (data volume on this path is below the threshold, so per-frame lookup is acceptable).
  const pick = spec.thematic ? compileThematic(spec.thematic) : null
  const field = spec.thematic?.field
  const fillColorOf = (f: { properties?: Record<string, unknown> | null }, idx: number): [number, number, number] => {
    if (pick && field) return pick(f.properties?.[field])
    if (paletteRgbs) return paletteRgbs[idx % paletteRgbs.length]!
    return [fr, fg, fb]
  }
  const lineColorOf = (f: { properties?: Record<string, unknown> | null }, idx: number): [number, number, number] => {
    if (pick && field) return pick(f.properties?.[field])
    if (paletteRgbs) return paletteRgbs[idx % paletteRgbs.length]!
    return [sr, sg, sb]
  }
  const alphaOf = (base: [number, number, number], a: number): [number, number, number, number] => [base[0], base[1], base[2], a]
  const out: Layer[] = []
  for (const kind of geojsonFamilies(geojson)) {
    const id = `deck-${spec.id}-raw-${kind}`
    if (kind === 'line') {
      out.push(new PathLayer({
        id,
        data: rawLineData(geojson),
        getPath: (f) => f.geometry.coordinates,
        getColor: (f, info) => alphaOf(lineColorOf(f, info.index), strokeAlpha) as never,
        getWidth: lineWidth,
        widthUnits: 'pixels',
        visible: spec.visible && showBorder,
        pickable: true,
      }))
    } else if (kind === 'polygon') {
      out.push(new PolygonLayer({
        id,
        data: rawPolygonData(geojson),
        getPolygon: (f) => f.geometry.coordinates,
        stroked: showBorder && strokeWidth > 0,
        getFillColor: (f, info) => alphaOf(fillColorOf(f, info.index), fillAlpha) as never,
        getLineColor: [sr, sg, sb, strokeAlpha] as never,
        getLineWidth: strokeWidth,
        lineWidthUnits: 'pixels',
        visible: spec.visible,
        pickable: true,
      }))
    } else {
      out.push(new ScatterplotLayer({
        id,
        data: rawPointData(geojson),
        getPosition: (f) => f.geometry.coordinates as [number, number],
        stroked: showBorder && strokeWidth > 0,
        getFillColor: (f, info) => alphaOf(fillColorOf(f, info.index), pointAlpha) as never,
        getLineColor: [sr, sg, sb, strokeAlpha] as never,
        getLineWidth: strokeWidth,
        lineWidthUnits: 'pixels',
        getRadius: spec.radius ?? 4,
        radiusUnits: 'pixels',
        visible: spec.visible,
        pickable: true,
      }))
    }
  }
  return out
}
