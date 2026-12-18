/**
 * 本地离线瓦片归档（MBTiles / PMTiles）类型定义（host 侧；客户端镜像见 src/client/gis-types.ts）。
 * Types for local offline tile archives (MBTiles / PMTiles) on the host side; the client mirror lives in src/client/gis-types.ts.
 */

export type TileProvider = 'mbtiles' | 'pmtiles'
export type TileFormat = 'png' | 'jpg' | 'webp' | 'pbf'
export type TileKind = 'raster' | 'vector'
export type VectorTileGeometryKind = 'point' | 'line' | 'polygon' | 'mixed' | 'unknown'

/** 矢量瓦片内的一个 MVT source-layer（子图层）。 / One MVT source-layer (sublayer) inside a vector tile archive. */
export interface VectorTileSublayer {
  /** MVT source-layer 名（稳定标识）。 / MVT source-layer name (stable identifier). */
  id: string
  label?: string
  geometryType: VectorTileGeometryKind
  /** 字段名并集（截断 ≤40）。 / Union of field names (truncated to <= 40). */
  fields?: string[]
  visible: boolean
  /** 确定性色板分配（tile-style.ts）。 / Deterministic palette color (tile-style.ts). */
  color?: string
  /** 0.05~1，缺省 1。 / 0.05..1, default 1. */
  opacity?: number
  minzoom?: number
  maxzoom?: number
}

/** 下发给客户端的瓦片图层规格（token 为能力凭据；不持久化到 .rgis）。 / Tile layer spec sent to the client (token is a capability credential; never persisted in .rgis). */
export interface TileLayerSpec {
  provider: TileProvider
  tileKind: TileKind
  /** host 内部关联 id（可下发仅作调试标识）。 / Host-internal archive association id (sent for debugging only). */
  archiveId: string
  token: string
  /** `/webgis/tiles/<token>/{z}/{x}/{y}.{ext}`。 */
  urlTemplate: string
  format: TileFormat
  /** 栅格 256；矢量 512。 / 256 for raster; 512 for vector. */
  tileSize: number
  bounds?: [number, number, number, number]
  minzoom?: number
  maxzoom?: number
  scheme: 'tms' | 'xyz'
  title?: string
  attribution?: string
  description?: string
  opacity?: number
  sublayers?: VectorTileSublayer[]
  /** 本地来源路径（仅展示/工程重连）。 / Local source path (display / project reconnection only). */
  sourcePath?: string
}

export interface TileVectorLayerMeta {
  id: string
  title?: string
  description?: string
  minzoom?: number
  maxzoom?: number
  fields?: string[]
  geometryType?: VectorTileGeometryKind
  featureCount?: number
}

/** 归档元数据摘要（inspect 结果与 TileJSON 用）。 / Archive metadata summary (used by inspect results and TileJSON). */
export interface TileMetadata {
  name?: string
  description?: string
  attribution?: string
  version?: string
  format: TileFormat
  tileKind: TileKind
  bounds?: [number, number, number, number]
  minzoom?: number
  maxzoom?: number
  scheme: 'tms' | 'xyz'
  tileSize: number
  vector_layers?: TileVectorLayerMeta[]
}

/** TileJSON 3.0.0 兼容输出。 / TileJSON 3.0.0 compatible output. */
export interface TileJsonDoc {
  tilejson: '3.0.0'
  tiles: string[]
  minzoom?: number
  maxzoom?: number
  bounds?: [number, number, number, number]
  scheme: 'xyz'
  name?: string
  description?: string
  attribution?: string
  vector_layers?: Array<Record<string, unknown>>
}
