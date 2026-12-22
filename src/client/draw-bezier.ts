/**
 * 贝塞尔控制点折线 → TerraDraw 可接收的平滑曲线要素。
 * TerraDraw addFeatures 要求 properties.mode 且坐标精度不超过 coordinatePrecision（默认 9 位小数）；
 * @turf/bezier-spline 的输出缺少 mode 且插值坐标可能超过 9 位小数，直接加入会被校验拒绝并导致曲线消失。
 *
 * Convert a Bézier control polyline into a TerraDraw-valid smooth line feature.
 * TerraDraw's addFeatures validates properties.mode and coordinate precision (default 9 decimals);
 * @turf/bezier-spline returns neither, so adding its output directly is rejected and the drawn curve vanishes.
 */
import { bezierSpline } from '@turf/bezier-spline'
import type { Feature, Geometry, LineString } from 'geojson'

export interface BezierFeatureLike {
  id?: string | number
  type?: string
  properties: Record<string, unknown> & { mode?: string }
  geometry: Geometry
}

/** 将控制点 LineString 平滑为 TerraDraw 合法要素（保留原 id / 属性 / mode，并四舍五入到 9 位小数）。 */
export function toBezierSplineFeature<T extends BezierFeatureLike>(feat: T): T | null {
  if (feat.geometry.type !== 'LineString') return null
  const control = { type: 'Feature', properties: {}, geometry: feat.geometry } as Feature<LineString>
  const curved = bezierSpline(control, { sharpness: 0.85, resolution: 5000 })
  const coordinates = curved.geometry.coordinates
    .map(([lng, lat]) => [
      Math.round((lng ?? 0) * 1e9) / 1e9,
      Math.round((lat ?? 0) * 1e9) / 1e9,
    ] as [number, number])
  if (coordinates.length < 2) return null
  return {
    ...feat,
    type: 'Feature',
    properties: {
      ...feat.properties,
      ...curved.properties,
      mode: feat.properties.mode || 'linestring',
    },
    geometry: { type: 'LineString', coordinates },
  } as T
}
