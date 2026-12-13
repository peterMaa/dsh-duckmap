/**
 * 中国常用坐标系转换（纯数学无网络开销，host 与 client 共用）：
 * - WGS-84 ↔ GCJ-02（国家测绘局加密坐标 / 火星坐标，高德地图底图与地理编码接口使用）
 * - BD-09 → GCJ-02 / WGS-84（百度地图坐标导入转正）
 *
 * 架构约定：dsh-duckmap 全栈内存态、DuckDB、PostGIS 与 GeoJSON 导出始终以标准 WGS-84 为唯一真源；
 * 仅在前端激活 GCJ-02 底图渲染/交互拾取时做双向无损变换，以及导入显式 GCJ-02/BD-09 数据源时归一至 WGS-84。
 *
 * Common Chinese coordinate system conversions (pure math, no network; shared by host and client):
 * - WGS-84 <-> GCJ-02 (encrypted "Mars" coordinates used by AMap basemaps and geocoding APIs).
 * - BD-09 -> GCJ-02 / WGS-84 (normalizes imported Baidu Map coordinates).
 *
 * Architecture rule: in-memory state, DuckDB, PostGIS and GeoJSON exports in dsh-duckmap always use standard
 * WGS-84 as the single source of truth. Conversions happen only when rendering/interacting with a GCJ-02
 * basemap in the frontend, and when normalizing imported GCJ-02/BD-09 datasets to WGS-84.
 */

const PI = Math.PI
const X_PI = (PI * 3000.0) / 180.0
/** 克拉索夫斯基椭球长半轴（m）。 / Krasovsky 1940 ellipsoid semi-major axis (m). */
const A = 6378245.0
/** 第一偏心率平方。 / First eccentricity squared. */
const EE = 0.00669342162296594323

/** 粗略判断是否在中国境外（境外不做 GCJ-02 偏移）。 / Rough check for coordinates outside China (no GCJ-02 offset applied abroad). */
export function outOfChina(lng: number, lat: number): boolean {
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return true
  return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271
}

function transformLat(x: number, y: number): number {
  let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x))
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0
  ret += ((20.0 * Math.sin(y * PI) + 40.0 * Math.sin((y / 3.0) * PI)) * 2.0) / 3.0
  ret += ((160.0 * Math.sin((y / 12.0) * PI) + 320 * Math.sin((y * PI) / 30.0)) * 2.0) / 3.0
  return ret
}

function transformLng(x: number, y: number): number {
  let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x))
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0
  ret += ((20.0 * Math.sin(x * PI) + 40.0 * Math.sin((x / 3.0) * PI)) * 2.0) / 3.0
  ret += ((150.0 * Math.sin((x / 12.0) * PI) + 300.0 * Math.sin((x / 30.0) * PI)) * 2.0) / 3.0
  return ret
}

function delta(lng: number, lat: number): [number, number] {
  let dLat = transformLat(lng - 105.0, lat - 35.0)
  let dLng = transformLng(lng - 105.0, lat - 35.0)
  const radLat = (lat / 180.0) * PI
  let magic = Math.sin(radLat)
  magic = 1 - EE * magic * magic
  const sqrtMagic = Math.sqrt(magic)
  dLat = (dLat * 180.0) / (((A * (1 - EE)) / (magic * sqrtMagic)) * PI)
  dLng = (dLng * 180.0) / ((A / sqrtMagic) * Math.cos(radLat) * PI)
  return [dLng, dLat]
}

/** WGS-84 → GCJ-02（高德火星坐标）。境外原样返回。 / WGS-84 -> GCJ-02 (AMap "Mars" coordinates); returned unchanged outside China. */
export function wgs84ToGcj02(lng: number, lat: number): [number, number] {
  if (outOfChina(lng, lat)) return [lng, lat]
  const [dLng, dLat] = delta(lng, lat)
  return [lng + dLng, lat + dLat]
}

/** GCJ-02 → WGS-84（两步不动点精确反解，往返误差 < 1e-7° ≈ 0.01m）。境外原样返回。 / GCJ-02 -> WGS-84 (accurate inverse via fixed-point iteration, round-trip error < 1e-7 deg ~ 0.01 m); returned unchanged outside China. */
export function gcj02ToWgs84(lng: number, lat: number): [number, number] {
  if (outOfChina(lng, lat)) return [lng, lat]
  let wLng = lng
  let wLat = lat
  for (let i = 0; i < 3; i++) {
    const [gLng, gLat] = wgs84ToGcj02(wLng, wLat)
    wLng += lng - gLng
    wLat += lat - gLat
  }
  return [wLng, wLat]
}

/** BD-09（百度坐标）→ GCJ-02。 / BD-09 (Baidu coordinates) -> GCJ-02. */
export function bd09ToGcj02(bdLng: number, bdLat: number): [number, number] {
  const x = bdLng - 0.0065
  const y = bdLat - 0.006
  const z = Math.sqrt(x * x + y * y) - 0.00002 * Math.sin(y * X_PI)
  const theta = Math.atan2(y, x) - 0.000003 * Math.cos(x * X_PI)
  return [z * Math.cos(theta), z * Math.sin(theta)]
}

/** BD-09（百度坐标）→ WGS-84。 / BD-09 (Baidu coordinates) -> WGS-84. */
export function bd09ToWgs84(bdLng: number, bdLat: number): [number, number] {
  const [gLng, gLat] = bd09ToGcj02(bdLng, bdLat)
  return gcj02ToWgs84(gLng, gLat)
}

function mapCoordsRecursive(coords: unknown, fn: (lng: number, lat: number) => [number, number]): unknown {
  if (!Array.isArray(coords) || coords.length === 0) return coords
  if (typeof coords[0] === 'number' && typeof coords[1] === 'number') {
    const [nlng, nlat] = fn(coords[0], coords[1])
    return coords.length > 2 ? [nlng, nlat, ...coords.slice(2)] : [nlng, nlat]
  }
  return coords.map((item) => mapCoordsRecursive(item, fn))
}

/**
 * 递归非原地转换任意 GeoJSON 对象（FeatureCollection / Feature / Geometry）中的所有坐标对，保留高程与全部属性。
 *
 * Recursively convert every coordinate pair in any GeoJSON object (FeatureCollection / Feature / Geometry)
 * without mutating the input, preserving elevation and all other properties.
 */
export function transformGeoJsonCoords<T>(geo: T, fn: (lng: number, lat: number) => [number, number]): T {
  if (!geo || typeof geo !== 'object') return geo
  const g = geo as Record<string, unknown>
  const type = g.type
  if (type === 'FeatureCollection' && Array.isArray(g.features)) {
    return {
      ...g,
      features: g.features.map((f) => transformGeoJsonCoords(f, fn)),
    } as T
  }
  if (type === 'Feature') {
    return {
      ...g,
      geometry: g.geometry ? transformGeoJsonCoords(g.geometry, fn) : g.geometry,
    } as T
  }
  if (type === 'GeometryCollection' && Array.isArray(g.geometries)) {
    return {
      ...g,
      geometries: g.geometries.map((sub) => transformGeoJsonCoords(sub, fn)),
    } as T
  }
  if ('coordinates' in g && Array.isArray(g.coordinates)) {
    return {
      ...g,
      coordinates: mapCoordsRecursive(g.coordinates, fn),
    } as T
  }
  return geo
}
