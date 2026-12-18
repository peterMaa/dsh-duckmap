/**
 * 矢量格式纯 JS 解析器共享工具：WKB 编解码（wkx）、GeoJSON 几何校验与归一化、
 * 属性值归一化、几何类型摘要、proj4 CRS 变换。
 * Shared helpers for pure-JS vector parsers: WKB encode/decode (wkx), GeoJSON geometry validation/normalization,
 * property normalization, geometry-type summary, and proj4 CRS transforms.
 */
import wkx from 'wkx'
import proj4 from 'proj4'
import type { Geometry, Position } from 'geojson'
import { TileArchiveError, errMessage } from '../../tiles/errors.js'

/** 统一 JS 矢量行：GeoJSON 几何 + 属性（WGS84 前）。 / Unified JS vector row: GeoJSON geometry + properties (pre-WGS84 transform). */
export interface JsVectorRow {
  geometry: Geometry | null
  properties: Record<string, string | number | boolean | null>
}

const GEOM_TYPES = new Set([
  'Point', 'MultiPoint', 'LineString', 'MultiLineString', 'Polygon', 'MultiPolygon', 'GeometryCollection',
])

function isPos(p: unknown): p is number[] {
  return Array.isArray(p) && p.length >= 2 && typeof p[0] === 'number' && typeof p[1] === 'number'
    && Number.isFinite(p[0]) && Number.isFinite(p[1])
}

/** 校验并归一化 GeoJSON 几何（非法返回 null）。 / Validate and normalize a GeoJSON geometry (returns null when invalid). */
export function normalizeGeometry(input: unknown): Geometry | null {
  if (!input || typeof input !== 'object') return null
  const o = input as Record<string, unknown>
  const type = o.type
  if (typeof type !== 'string' || !GEOM_TYPES.has(type)) return null
  if (type === 'GeometryCollection') {
    const geoms = Array.isArray(o.geometries)
      ? (o.geometries.map(normalizeGeometry).filter((g): g is Geometry => g != null))
      : []
    if (geoms.length === 0) return null
    return { type: 'GeometryCollection', geometries: geoms }
  }
  const coords = o.coordinates
  if (!Array.isArray(coords)) return null
  if (type === 'Point') {
    if (!isPos(coords)) return null
    return { type: 'Point', coordinates: coords.map(Number) as Position }
  }
  if (type === 'MultiPoint' || type === 'LineString') {
    if (!coords.every(isPos)) return null
    if (type === 'LineString' && coords.length < 2) return null
    return { type, coordinates: coords.map((p) => (p as number[]).map(Number)) } as Geometry
  }
  if (type === 'MultiLineString' || type === 'Polygon') {
    if (!Array.isArray(coords) || coords.length === 0) return null
    const rings: Position[][] = []
    for (const ring of coords) {
      if (!Array.isArray(ring) || !ring.every(isPos)) return null
      if (type === 'Polygon' && ring.length < 3) return null
      rings.push(ring.map((p) => (p as number[]).map(Number)))
    }
    return { type, coordinates: rings } as Geometry
  }
  if (type === 'MultiPolygon') {
    if (!Array.isArray(coords) || coords.length === 0) return null
    const polys: Position[][][] = []
    for (const poly of coords) {
      if (!Array.isArray(poly) || poly.length === 0) return null
      const rings: Position[][] = []
      for (const ring of poly) {
        if (!Array.isArray(ring) || !ring.every(isPos) || ring.length < 3) return null
        rings.push(ring.map((p) => (p as number[]).map(Number)))
      }
      polys.push(rings)
    }
    return { type, coordinates: polys }
  }
  return null
}

/** WKB → GeoJSON 几何（失败返回 null）。 / WKB -> GeoJSON geometry (null on failure). */
export function decodeWkb(wkb: Uint8Array | null | undefined): Geometry | null {
  if (!wkb || wkb.byteLength < 5) return null
  try {
    const g = wkx.Geometry.parse(Buffer.from(wkb.buffer, wkb.byteOffset, wkb.byteLength))
    const gj = g.toGeoJSON() as unknown
    return normalizeGeometry(gj)
  } catch {
    return null
  }
}

/** GeoJSON 几何 → WKB（失败返回 null）。 / GeoJSON geometry -> WKB (null on failure). */
export function encodeWkb(geom: Geometry | null | undefined): Uint8Array | null {
  if (!geom) return null
  try {
    const g = wkx.Geometry.parseGeoJSON(geom as never)
    const wkb = g.toWkb()
    const out = new Uint8Array(wkb.byteLength)
    out.set(wkb)
    return out
  } catch {
    return null
  }
}

/** 属性值归一化为可入 DuckDB 的标量（对象/数组 → JSON 字符串）。 / Normalize property values to DuckDB-safe scalars (objects/arrays -> JSON string). */
export function normalizePropValue(v: unknown): string | number | boolean | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'string') return v
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'boolean') return v
  if (typeof v === 'bigint') return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString()
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString()
  if (typeof v === 'object') {
    try {
      const s = JSON.stringify(v)
      return s === undefined ? null : s
    } catch {
      return String(v)
    }
  }
  return String(v)
}

export function normalizeProperties(obj: Record<string, unknown> | null | undefined): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {}
  if (!obj || typeof obj !== 'object') return out
  for (const [k, v] of Object.entries(obj)) {
    if (!k) continue
    out[k] = normalizePropValue(v)
  }
  return out
}

/** 几何类型名。 / Geometry type name. */
export function geometryTypeOf(geom: Geometry): string {
  return geom.type
}

/** 多几何类型归并：单一类型原样返回，多种类型返回 'Mixed'。 / Summarize geometry types: single type as-is, multiple -> 'Mixed'. */
export function summarizeGeometryTypes(types: Iterable<string>): string {
  const set = new Set<string>()
  for (const t of types) {
    if (t && t !== 'Unknown') set.add(t)
  }
  if (set.size === 0) return 'Unknown'
  if (set.size === 1) return [...set][0]!
  // Point + MultiPoint 等同类族归并 / Collapse same-family types
  const familyOf = (t: string): string => {
    if (t === 'Point' || t === 'MultiPoint') return 'Point'
    if (t === 'LineString' || t === 'MultiLineString') return 'LineString'
    if (t === 'Polygon' || t === 'MultiPolygon') return 'Polygon'
    return t
  }
  const fams = new Set([...set].map(familyOf))
  if (fams.size === 1) return familyOf([...set][0]!)
  return 'Mixed'
}

/** 把 MVT/几何类型风格字符串映射为 GeoJSON 几何类型名。 / Map MVT/geometry-kind strings to GeoJSON geometry type names. */
export function mvtGeometryKindToGeoJsonType(kind: string | undefined): string {
  switch ((kind ?? '').toLowerCase()) {
    case 'point': return 'Point'
    case 'line': return 'LineString'
    case 'polygon': return 'Polygon'
    case 'mixed': return 'Mixed'
    default: return 'Unknown'
  }
}

/** 归一化 CRS 名（4326/CRS84 → null 表示无需转换；EPSG:n 统一大写）。 / Normalize CRS name (4326/CRS84 -> null meaning no transform; EPSG:n uppercased). */
export function normalizeCrsName(crs: string | null | undefined): string | null {
  if (!crs) return null
  const s = crs.trim()
  if (!s) return null
  if (/^(EPSG:)?4326$/i.test(s)) return null
  if (/^(OGC:)?CRS84$/i.test(s)) return null
  if (/urn:ogc:def:crs:OGC:1\.3:CRS84/i.test(s)) return null
  if (/CRS84$/i.test(s) && /ogc/i.test(s)) return null
  const epsg = /^EPSG:(\d+)$/i.exec(s)
  if (epsg) return epsg[1] === '4326' ? null : `EPSG:${epsg[1]}`
  const urn = /urn:ogc:def:crs:EPSG::(\d+)/i.exec(s)
  if (urn) return urn[1] === '4326' ? null : `EPSG:${urn[1]}`
  const url = /\/def\/crs\/EPSG\/[^/]+\/(\d+)/i.exec(s)
  if (url) return url[1] === '4326' ? null : `EPSG:${url[1]}`
  return s
}

function mapPositions(pos: unknown, fn: (p: Position) => Position): unknown {
  if (!Array.isArray(pos)) return pos
  if (pos.length >= 2 && typeof pos[0] === 'number' && typeof pos[1] === 'number') {
    const out = fn(pos as Position)
    for (let i = 2; i < pos.length; i++) out.push(pos[i] as number)
    return out
  }
  return pos.map((p) => mapPositions(p, fn))
}

/** 按坐标映射函数变换几何（递归）。 / Transform a geometry recursively with a coordinate mapping function. */
export function mapGeometry(geom: Geometry, fn: (p: Position) => Position): Geometry {
  if (geom.type === 'GeometryCollection') {
    return { type: 'GeometryCollection', geometries: geom.geometries.map((g) => mapGeometry(g, fn)) }
  }
  const coords = (geom as { coordinates: unknown }).coordinates
  return { ...geom, coordinates: mapPositions(coords, fn) } as Geometry
}

/**
 * 构造 WGS84 变换函数：sourceCrs 为空/4326 返回 null（无需转换）。
 * 非 4326 用 proj4（如提供 WKT/PROJ 定义则先注册）；失败抛中文可操作错误。
 * Build a WGS84 transformer: null when sourceCrs is empty/4326. Non-4326 uses proj4 (registering a supplied WKT/PROJ definition first); throws an actionable error on failure.
 */
export function makeCrsTransformer(
  sourceCrs: string | null | undefined,
  definition?: string | null,
): ((geom: Geometry) => Geometry) | null {
  const normalized = normalizeCrsName(sourceCrs)
  if (!normalized) return null
  try {
    let fromKey = normalized
    if (definition && typeof definition === 'string' && definition.trim()) {
      const def = definition.trim()
      if (!proj4.defs(normalized)) {
        try { proj4.defs(normalized, def) } catch { /* ignore */ }
      }
      if (!proj4.defs(fromKey)) {
        const custom = `__webgis_${normalized.replace(/[^A-Za-z0-9]+/g, '_')}`
        proj4.defs(custom, def)
        fromKey = custom
      }
    }
    const conv = proj4(fromKey, 'EPSG:4326')
    const probe = conv.forward([0, 0])
    if (!Array.isArray(probe) || !Number.isFinite(probe[0]) || !Number.isFinite(probe[1])) {
      throw new Error('投影探测失败')
    }
    return (geom: Geometry) => mapGeometry(geom, (p) => {
      const r = conv.forward([p[0] as number, p[1] as number]) as number[]
      if (!Number.isFinite(r[0]) || !Number.isFinite(r[1])) return [...p]
      return [r[0] as number, r[1] as number]
    })
  } catch (err) {
    throw new TileArchiveError(
      'UNSUPPORTED_FORMAT',
      `不支持的坐标系「${sourceCrs}」：当前无 DuckDB spatial 扩展时无法自动转换（${errMessage(err)}）；请显式传 sourceCrs 或转换为 WGS84 后再加载`,
    )
  }
}

/** 从几何计算并扩展 bbox（[w,s,e,n]）。 / Extend a bbox from a geometry. */
export function extendBboxWithGeometry(
  bbox: [number, number, number, number] | null,
  geom: Geometry,
): [number, number, number, number] | null {
  let out = bbox
  const visit = (coords: unknown): void => {
    if (!Array.isArray(coords)) return
    if (coords.length >= 2 && typeof coords[0] === 'number' && typeof coords[1] === 'number') {
      const x = coords[0] as number
      const y = coords[1] as number
      if (!Number.isFinite(x) || !Number.isFinite(y)) return
      if (!out) out = [x, y, x, y]
      else {
        if (x < out[0]) out[0] = x
        if (y < out[1]) out[1] = y
        if (x > out[2]) out[2] = x
        if (y > out[3]) out[3] = y
      }
      return
    }
    for (const c of coords) visit(c)
  }
  if (geom.type === 'GeometryCollection') {
    for (const g of geom.geometries) out = extendBboxWithGeometry(out, g)
  } else {
    visit((geom as { coordinates: unknown }).coordinates)
  }
  return out
}

/** 校验文本无 DTD/ENTITY（防 XML 实体爆炸）。 / Reject DTD/ENTITY declarations (XML entity expansion guard). */
export function assertNoXmlDtd(text: string, formatLabel: string): void {
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) {
    throw new TileArchiveError('CORRUPT_FILE', `${formatLabel} 包含 DTD/ENTITY 声明，出于安全原因拒绝解析`)
  }
}
