/**
 * SQL Console 地图高亮：独立 `sql-studio-highlight` 源 + 面/光晕/线/点四层（橙色系，区别于蓝系选择高亮）。
 * 样式重建后由 MapView 兜底重挂，且被所有拾取入口过滤（不参与属性拾取）。
 *
 * SQL Console map highlight: dedicated `sql-studio-highlight` source plus four layers (orange family,
 * distinct from the blue selection highlight). Re-mounted on style rebuild and excluded from picking.
 */
import type { Feature, FeatureCollection, Geometry } from 'geojson'
import type { GeoJSONSource, Map as MapLibreMap } from 'maplibre-gl'

export const SQL_HL_SRC = 'sql-studio-highlight'
const HL_LINE = '#9a3412'
const HL_FILL = '#f97316'
const HL_DOT = '#ea580c'

const HL_LAYERS: Array<{
  id: string
  type: 'fill' | 'line' | 'circle'
  paint: Record<string, unknown>
  filter?: unknown
}> = [
  {
    id: `${SQL_HL_SRC}-fill`,
    type: 'fill',
    paint: { 'fill-color': HL_FILL, 'fill-opacity': 0.4 },
    filter: ['==', ['geometry-type'], 'Polygon'],
  },
  { id: `${SQL_HL_SRC}-halo`, type: 'line', paint: { 'line-color': HL_LINE, 'line-width': 8, 'line-opacity': 0.3 } },
  { id: `${SQL_HL_SRC}-line`, type: 'line', paint: { 'line-color': HL_DOT, 'line-width': 3.5 } },
  {
    id: `${SQL_HL_SRC}-dot`,
    type: 'circle',
    paint: {
      'circle-color': HL_DOT,
      'circle-radius': 7,
      'circle-opacity': 0.9,
      'circle-stroke-width': 2.5,
      'circle-stroke-color': HL_LINE,
    },
    filter: ['==', ['geometry-type'], 'Point'],
  },
]

export function isSqlStudioHighlightLayerId(id: string | undefined): boolean {
  return typeof id === 'string' && (id === SQL_HL_SRC || id.startsWith(`${SQL_HL_SRC}-`))
}

export function ensureSqlStudioHighlightLayers(map: MapLibreMap): void {
  if (!map.getSource(SQL_HL_SRC)) {
    map.addSource(SQL_HL_SRC, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } as never })
  }
  for (const l of HL_LAYERS) {
    if (map.getLayer(l.id)) {
      for (const [k, v] of Object.entries(l.paint)) {
        try {
          map.setPaintProperty(l.id, k, v as never)
        } catch {
          // 属性不存在于该 map 版本：忽略
        }
      }
      try {
        map.setFilter(l.id, (l.filter ?? null) as never)
      } catch {
        // 忽略
      }
      continue
    }
    map.addLayer({
      id: l.id,
      type: l.type,
      source: SQL_HL_SRC,
      ...(l.filter ? { filter: l.filter } : {}),
      paint: l.paint,
    } as never)
  }
}

export function bringSqlStudioHighlightToTop(map: MapLibreMap): void {
  for (const l of HL_LAYERS) {
    if (map.getLayer(l.id)) {
      try {
        map.moveLayer(l.id)
      } catch {
        // 样式未就绪：忽略
      }
    }
  }
}

function pushGeoms(geom: unknown, out: Feature[]): void {
  if (!geom || typeof geom !== 'object') return
  const g = geom as { type?: unknown; geometries?: unknown[]; coordinates?: unknown }
  if (typeof g.type !== 'string') return
  if (g.type === 'GeometryCollection' && Array.isArray(g.geometries)) {
    for (const child of g.geometries) pushGeoms(child, out)
    return
  }
  if (g.coordinates != null) out.push({ type: 'Feature', properties: {}, geometry: geom as Geometry })
}

/** 设置 SQL Console 高亮（null/空集合清空）；图层自动置顶。 */
export function setSqlStudioHighlight(map: MapLibreMap, fc: FeatureCollection | null | undefined): void {
  const features: Feature[] = []
  if (fc && Array.isArray(fc.features)) {
    for (const f of fc.features) {
      if (f && typeof f === 'object' && f.geometry) pushGeoms(f.geometry, features)
    }
  }
  if (features.length === 0) {
    const src = map.getSource(SQL_HL_SRC) as GeoJSONSource | undefined
    if (src) src.setData({ type: 'FeatureCollection', features: [] } as never)
    return
  }
  ensureSqlStudioHighlightLayers(map)
  const src = map.getSource(SQL_HL_SRC) as GeoJSONSource | undefined
  src?.setData({ type: 'FeatureCollection', features } as never)
  bringSqlStudioHighlightToTop(map)
}

/** 清除 SQL Console 高亮（保留图层复用）。 */
export function clearSqlStudioHighlight(map: MapLibreMap): void {
  const src = map.getSource(SQL_HL_SRC) as GeoJSONSource | undefined
  if (src) src.setData({ type: 'FeatureCollection', features: [] } as never)
}
