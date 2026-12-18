/**
 * MVT 矢量瓦片解码工具：gzip 解包（带压缩炸弹上限）、@mapbox/vector-tile 解码、
 * source-layer/几何类型/字段发现，以及 /webgis/tiles/<token>/feature 的要素检索。
 * MVT vector tile helpers: gzip decompression with bomb limits, @mapbox/vector-tile decoding,
 * source-layer / geometry type / field discovery, and feature lookup for /webgis/tiles/<token>/feature.
 */
import { gunzipSync } from 'node:zlib'
import { PbfReader } from 'pbf'
import { VectorTile, type VectorTileFeature } from '@mapbox/vector-tile'
import type { Feature } from 'geojson'
import { combineGeometryKinds, mvtTypeToKind } from '../tile-style.js'
import type { VectorTileGeometryKind } from './types.js'

/** 压缩前单瓦片上限 16MB。 / Max compressed tile size: 16MB. */
export const MAX_COMPRESSED_TILE_BYTES = 16 * 1024 * 1024
/** 解压后单瓦片上限 32MB（防 gzip 炸弹）。 / Max decompressed tile size: 32MB (gzip bomb guard). */
export const MAX_DECOMPRESSED_TILE_BYTES = 32 * 1024 * 1024

/** 瓦片损坏（坏 gzip / 超限 / PBF 解析失败）。 / Corrupt tile (bad gzip / over limit / PBF parse failure). */
export class TileCorruptError extends Error {
  readonly code = 'TILE_CORRUPT'
  constructor(message: string) {
    super(message)
    this.name = 'TileCorruptError'
  }
}

/** 字节是否 gzip 魔数（1F 8B）。 / Whether bytes start with the gzip magic (1F 8B). */
export function isGzipBytes(b: Uint8Array): boolean {
  return b.byteLength >= 2 && b[0] === 0x1f && b[1] === 0x8b
}

/**
 * 解包单瓦片：gzip 解压（输出上限 32MB）或原样返回；压缩前 >16MB 视为损坏。
 * Decompress a single tile: gunzip (output capped at 32MB) or pass through; >16MB input is treated as corrupt.
 */
export function decompressTileBytes(input: Uint8Array): { data: Uint8Array; gzip: boolean } {
  if (input.byteLength > MAX_COMPRESSED_TILE_BYTES) {
    throw new TileCorruptError(`瓦片体积过大（${input.byteLength} 字节，超过 16MB 上限）`)
  }
  if (isGzipBytes(input)) {
    try {
      const out = gunzipSync(input, { maxOutputLength: MAX_DECOMPRESSED_TILE_BYTES })
      if (out.byteLength > MAX_DECOMPRESSED_TILE_BYTES) {
        throw new TileCorruptError('瓦片解压后超过 32MB 上限')
      }
      return { data: new Uint8Array(out.buffer, out.byteOffset, out.byteLength), gzip: true }
    } catch (err) {
      if (err instanceof TileCorruptError) throw err
      const msg = err instanceof Error ? err.message : String(err)
      if (/maxOutputLength|buffer|larger than/i.test(msg)) {
        throw new TileCorruptError('瓦片解压后超过 32MB 上限')
      }
      throw new TileCorruptError(`瓦片 gzip 解压失败：${msg}`)
    }
  }
  if (input.byteLength > MAX_DECOMPRESSED_TILE_BYTES) {
    throw new TileCorruptError('瓦片超过 32MB 上限')
  }
  return { data: input, gzip: false }
}

/** 已解码 MVT 图层摘要。 / Decoded MVT layer summary. */
export interface DecodedMvtLayer {
  name: string
  geometryType: VectorTileGeometryKind
  fields: string[]
  featureCount: number
}

/** 解析 MVT 瓦片对象（不做 gunzip；调用方先 decompressTileBytes）。 / Parse an MVT tile object (no gunzip; call decompressTileBytes first). */
export function parseVectorTile(bytes: Uint8Array): VectorTile {
  try {
    return new VectorTile(new PbfReader(bytes))
  } catch (err) {
    throw new TileCorruptError(`MVT 解析失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

/** 列出 MVT 瓦片内的 source-layer、几何类型与字段。 / List source-layers, geometry kinds, and fields inside an MVT tile. */
export function decodeVectorTileLayers(bytes: Uint8Array): { layers: DecodedMvtLayer[]; tile: VectorTile } {
  const tile = parseVectorTile(bytes)
  const layers: DecodedMvtLayer[] = []
  for (const [name, layer] of Object.entries(tile.layers)) {
    const kinds: VectorTileGeometryKind[] = []
    const fields = new Set<string>()
    let featureCount = 0
    try {
      featureCount = layer.length
      for (let i = 0; i < layer.length; i++) {
        const f = layer.feature(i)
        kinds.push(mvtTypeToKind(f.type))
        const props = f.properties ?? {}
        for (const k of Object.keys(props)) fields.add(k)
      }
    } catch (err) {
      throw new TileCorruptError(`MVT 图层「${name}」要素解析失败：${err instanceof Error ? err.message : String(err)}`)
    }
    layers.push({
      name,
      geometryType: combineGeometryKinds(kinds),
      fields: [...fields].slice(0, 40),
      featureCount,
    })
  }
  return { layers, tile }
}

/** 发现结果（按 source-layer 聚合多次采样）。 / Discovery result aggregated over multiple sampled tiles. */
export interface DiscoveredVectorLayer {
  id: string
  geometryType: VectorTileGeometryKind
  fields: string[]
  featureCount: number
}

/**
 * 从最多 4 个瓦片采样发现 source-layer 集合、几何类型与字段并集（供缺失 vector_layers 时回退）。
 * Discover source-layers, geometry kinds, and field union from up to 4 sampled tiles (fallback when vector_layers is missing).
 */
export function discoverVectorLayers(tileBytesList: Uint8Array[], isGzipped = true): DiscoveredVectorLayer[] {
  const acc = new Map<string, { kinds: VectorTileGeometryKind[]; fields: Set<string>; featureCount: number }>()
  for (const raw of tileBytesList.slice(0, 4)) {
    let bytes = raw
    if (isGzipped) {
      try {
        bytes = decompressTileBytes(raw).data
      } catch {
        continue
      }
    }
    let layers: DecodedMvtLayer[]
    try {
      layers = decodeVectorTileLayers(bytes).layers
    } catch {
      continue
    }
    for (const l of layers) {
      let cur = acc.get(l.name)
      if (!cur) {
        cur = { kinds: [], fields: new Set(), featureCount: 0 }
        acc.set(l.name, cur)
      }
      cur.kinds.push(l.geometryType)
      for (const f of l.fields) cur.fields.add(f)
      cur.featureCount += l.featureCount
    }
  }
  const out: DiscoveredVectorLayer[] = []
  for (const [id, v] of acc) {
    out.push({
      id,
      geometryType: combineGeometryKinds(v.kinds),
      fields: [...v.fields].slice(0, 40),
      featureCount: v.featureCount,
    })
  }
  out.sort((a, b) => a.id.localeCompare(b.id))
  return out
}

/** /feature 端点返回的要素。 / Feature returned by the /feature endpoint. */
export interface TileFeatureHit {
  id: number | string | null
  sourceLayer: string
  geometryType: string
  properties: Record<string, unknown>
  geometry: Feature['geometry'] | null
}

/** JSON 安全的 MVT 属性归一化。 / Normalize MVT properties to JSON-safe values. */
function jsonSafeProps(props: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = v
    else out[k] = String(v)
  }
  return out
}

/**
 * 在瓦片中按 sourceLayer / featureId / 属性匹配检索要素（用于权威属性回填）。
 * Find features in a tile matching sourceLayer / featureId / properties (authoritative attribute lookup).
 */
export function findVectorTileFeatures(
  bytes: Uint8Array,
  z: number,
  x: number,
  y: number,
  opts: { sourceLayer?: string; featureId?: number | string; properties?: string[] } = {},
): TileFeatureHit[] {
  const { layers } = decodeVectorTileLayers(bytes)
  const tile = parseVectorTile(bytes)
  const hits: TileFeatureHit[] = []
  for (const layerName of layers.map((l) => l.name)) {
    if (opts.sourceLayer && layerName !== opts.sourceLayer) continue
    const layer = tile.layers[layerName]
    if (!layer) continue
    for (let i = 0; i < layer.length; i++) {
      const f: VectorTileFeature = layer.feature(i)
      if (opts.featureId !== undefined && opts.featureId !== null && opts.featureId !== '') {
        if (String(f.id ?? '') !== String(opts.featureId)) continue
      }
      if (opts.properties && opts.properties.length > 0) {
        const props = f.properties ?? {}
        if (!opts.properties.every((k) => Object.prototype.hasOwnProperty.call(props, k))) continue
      }
      let geometry: Feature['geometry'] | null = null
      try {
        const gj = f.toGeoJSON(x, y, z)
        geometry = (gj.geometry ?? null) as Feature['geometry'] | null
      } catch {
        geometry = null
      }
      hits.push({
        id: f.id ?? null,
        sourceLayer: layerName,
        geometryType: mvtTypeToKind(f.type) === 'point' ? 'Point'
          : mvtTypeToKind(f.type) === 'line' ? 'LineString'
            : mvtTypeToKind(f.type) === 'polygon' ? 'Polygon' : 'Unknown',
        properties: jsonSafeProps(f.properties as Record<string, unknown>),
        geometry,
      })
    }
  }
  return hits
}
