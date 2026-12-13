/**
 * 选中高亮的 **deck.gl 侧**实现（支持单几何、多几何混合与 FeatureCollection），
 * 视觉与 maplibre 侧 `map-highlight.ts` 的 gis-sel 对齐：
 * 面 = 蓝色半透明填充 + 深蓝粗框线；线 = 深蓝粗线；点 = 蓝色圆点（无顶点小圆点）。
 * **deck.gl-side** selection highlight (single geometry, mixed geometries, or FeatureCollection),
 * visually aligned with MapLibre's `gis-sel` in `map-highlight.ts`.
 *
 * 为什么 deck 也要单独有一份：
 * maplibre 的 `moveLayer` 只能调整 **maplibre 自己的** 图层顺序；deck 图层画在 MapboxOverlay 的
 * group 自定义层里（deck.gl 的 `resolveLayerGroups` 在 group 不存在时会 `map.addLayer` 补一个，
 * 补出来的 group 直接落在栈顶），一旦它压在 gis-sel 之上，maplibre 侧怎么置顶都盖不回来 ——
 * 表现就是「高亮面被原图层盖住」。
 * 因此：由 deck 渲染器画的图层命中后由本模块叠放在最顶。
 * Why deck needs its own highlight layers: MapLibre's `moveLayer` cannot reorder above `MapboxOverlay`'s
 * top-level custom group layer, so deck-picked features must be highlighted on top within deck itself.
 *
 * 混合几何分族独立图层 ID：
 * 按几何族拆为 `gis-sel-polygon`、`gis-sel-line`、`gis-sel-point` 三个独立 Deck 图层 ID，
 * 杜绝同时选中点/线/面时因共享同一图层 ID 导致 deck.gl 覆盖或报错。
 * Uses distinct IDs (`gis-sel-polygon`, `gis-sel-line`, `gis-sel-point`) so mixed selections never collide.
 */
import { PathLayer, PolygonLayer, ScatterplotLayer } from '@deck.gl/layers'
import type { Layer } from '@deck.gl/core'

/** 高亮配色（与 map-highlight.ts 保持一致，改一处要两处一起改）。 / Highlight palette (keep in sync with `map-highlight.ts`). */
const FILL: [number, number, number, number] = [59, 130, 246, 128]
const LINE: [number, number, number, number] = [30, 58, 138, 255]
const DOT: [number, number, number, number] = [37, 99, 235, 217]

const LINE_WIDTH = 3.5
const DOT_RADIUS = 7

type Pos = [number, number]
type Ring = Pos[]
type PolyCoords = Ring[]

interface SelectionBuckets {
  points: Pos[]
  paths: Pos[][]
  polygons: PolyCoords[]
}

function isPos(p: unknown): p is Pos {
  return Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1])
}

function toPos(p: unknown): Pos | null {
  if (!isPos(p)) return null
  return [Number(p[0]), Number(p[1])]
}

function toLine(raw: unknown): Pos[] | null {
  if (!Array.isArray(raw) || raw.length < 2) return null
  const pts: Pos[] = []
  for (const item of raw) {
    const pt = toPos(item)
    if (!pt) return null
    pts.push(pt)
  }
  return pts.length >= 2 ? pts : null
}

function toPolygon(raw: unknown): PolyCoords | null {
  if (!Array.isArray(raw) || raw.length === 0) return null
  const rings: Ring[] = []
  for (const ringRaw of raw) {
    if (!Array.isArray(ringRaw) || ringRaw.length < 3) continue
    const ring: Ring = []
    let ok = true
    for (const item of ringRaw) {
      const pt = toPos(item)
      if (!pt) { ok = false; break }
      ring.push(pt)
    }
    if (ok && ring.length >= 3) rings.push(ring)
  }
  return rings.length > 0 ? rings : null
}

/** 递归收集 Geometry / Feature / FeatureCollection / 数组 到点、线、面三个独立桶。 / Recursively collect Geometry / Feature / FeatureCollection / arrays into point, path, and polygon buckets. */
function collectIntoBuckets(input: unknown, buckets: SelectionBuckets): void {
  if (!input) return
  if (Array.isArray(input)) {
    for (const item of input) collectIntoBuckets(item, buckets)
    return
  }
  if (typeof input !== 'object') return
  const obj = input as {
    type?: unknown
    features?: unknown[]
    geometry?: unknown
    geometries?: unknown[]
    coordinates?: unknown
  }
  switch (obj.type) {
    case 'FeatureCollection':
      if (Array.isArray(obj.features)) {
        for (const f of obj.features) collectIntoBuckets(f, buckets)
      }
      return
    case 'Feature':
      collectIntoBuckets(obj.geometry, buckets)
      return
    case 'GeometryCollection':
      if (Array.isArray(obj.geometries)) {
        for (const g of obj.geometries) collectIntoBuckets(g, buckets)
      }
      return
    case 'Point': {
      const pt = toPos(obj.coordinates)
      if (pt) buckets.points.push(pt)
      return
    }
    case 'MultiPoint': {
      if (Array.isArray(obj.coordinates)) {
        for (const item of obj.coordinates) {
          const pt = toPos(item)
          if (pt) buckets.points.push(pt)
        }
      }
      return
    }
    case 'LineString': {
      const line = toLine(obj.coordinates)
      if (line) buckets.paths.push(line)
      return
    }
    case 'MultiLineString': {
      if (Array.isArray(obj.coordinates)) {
        for (const item of obj.coordinates) {
          const line = toLine(item)
          if (line) buckets.paths.push(line)
        }
      }
      return
    }
    case 'Polygon': {
      const poly = toPolygon(obj.coordinates)
      if (poly) buckets.polygons.push(poly)
      return
    }
    case 'MultiPolygon': {
      if (Array.isArray(obj.coordinates)) {
        for (const item of obj.coordinates) {
          const poly = toPolygon(item)
          if (poly) buckets.polygons.push(poly)
        }
      }
      return
    }
    default:
      return
  }
}

/**
 * 单个或多个要素几何 / FeatureCollection → deck 高亮层集合（面 → 线 → 点，自下而上叠加）。
 * null / 空集合 / 未知几何 / 非法坐标返回空数组。
 * Convert single/multiple geometries or FeatureCollection into deck highlight layers (polygon -> line -> point, bottom to top).
 * Returns an empty array for null, empty, unknown, or invalid coordinates.
 */
export function makeSelectionLayers(input: unknown): Layer[] {
  if (!input) return []
  const buckets: SelectionBuckets = { points: [], paths: [], polygons: [] }
  collectIntoBuckets(input, buckets)
  const layers: Layer[] = []

  if (buckets.polygons.length > 0) {
    layers.push(new PolygonLayer({
      id: 'gis-sel-polygon',
      pickable: false,
      visible: true,
      data: buckets.polygons,
      getPolygon: (p) => p,
      filled: true,
      stroked: true,
      getFillColor: FILL,
      getLineColor: LINE,
      getLineWidth: LINE_WIDTH,
      lineWidthUnits: 'pixels',
      lineWidthMinPixels: LINE_WIDTH,
    }))
  }

  if (buckets.paths.length > 0) {
    layers.push(new PathLayer({
      id: 'gis-sel-line',
      pickable: false,
      visible: true,
      data: buckets.paths,
      getPath: (p) => p,
      getColor: LINE,
      getWidth: LINE_WIDTH,
      widthUnits: 'pixels',
      widthMinPixels: LINE_WIDTH,
    }))
  }

  if (buckets.points.length > 0) {
    layers.push(new ScatterplotLayer({
      id: 'gis-sel-point',
      pickable: false,
      visible: true,
      data: buckets.points,
      getPosition: (p) => p,
      getFillColor: DOT,
      getLineColor: LINE,
      stroked: true,
      getLineWidth: 2.5,
      lineWidthUnits: 'pixels',
      getRadius: DOT_RADIUS,
      radiusUnits: 'pixels',
      // 与 maplibre circle 层同语义：半径按像素，最小 7px（缩小时也看得见） / Match MapLibre circle layer: pixel radius with 7px minimum so points stay visible when zoomed out
      radiusMinPixels: DOT_RADIUS,
    }))
  }

  return layers
}
