/**
 * PMTiles v3 只读归档：官方纯 JS `pmtiles` 库 + Node FileHandle range 读（不整包读）、
 * 自定义限长 decompress、header/type/compression 校验、缺失 vector_layers 时 MVT 采样发现。
 * PMTiles v3 read-only archive: official pure-JS `pmtiles` library + Node FileHandle range reads (never full-file reads),
 * custom bounded decompress, header/type/compression validation, and MVT sampling when vector_layers is missing.
 */
import { open, type FileHandle } from 'node:fs/promises'
import { gunzipSync } from 'node:zlib'
import {
  PMTiles, SharedPromiseCache, Compression, TileType, tileIdToZxy,
  type DecompressFunc, type Header, type RangeResponse, type Source,
} from 'pmtiles'
import { TileArchiveError, errMessage } from './errors.js'
import { decompressTileBytes, discoverVectorLayers, MAX_DECOMPRESSED_TILE_BYTES, TileCorruptError } from './mvt.js'
import { mergeFields, normalizeVectorLayersMeta } from './meta.js'
import type { TileFormat, TileKind, TileMetadata, TileVectorLayerMeta } from './types.js'

/** PMTiles range 读统计（测试断言不整包读用）。 / PMTiles range-read stats (for tests asserting no full-file reads). */
export interface PmTilesStats {
  reads: number
  bytes: number
}

/** Node FileHandle 实现的 PMTiles Source：按 offset/length 精确 range 读。 / PMTiles Source backed by Node FileHandle with exact offset/length range reads. */
export class FileHandleSource implements Source {
  private readonly fh: FileHandle
  private readonly key: string
  readonly stats: PmTilesStats
  constructor(fh: FileHandle, key: string, stats: PmTilesStats) {
    this.fh = fh
    this.key = key
    this.stats = stats
  }
  getKey(): string {
    return this.key
  }
  async getBytes(offset: number, length: number, signal?: AbortSignal): Promise<RangeResponse> {
    if (signal?.aborted) throw new Error('PMTiles 读取已取消')
    const n = Number.isFinite(length) ? Math.max(0, Math.floor(length)) : 0
    if (n === 0) return { data: new ArrayBuffer(0) }
    const buf = Buffer.allocUnsafe(n)
    const { bytesRead } = await this.fh.read(buf, 0, n, offset)
    this.stats.reads += 1
    this.stats.bytes += bytesRead
    if (bytesRead <= 0) {
      throw new Error(`PMTiles range 读取越界（offset=${offset}, length=${length}）`)
    }
    const out = new Uint8Array(bytesRead)
    out.set(buf.subarray(0, bytesRead))
    return { data: out.buffer as ArrayBuffer }
  }
}

function copyBuffer(bytes: Uint8Array): ArrayBuffer {
  const out = new Uint8Array(bytes.byteLength)
  out.set(bytes)
  return out.buffer
}

function gunzipBounded(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength > 64 * 1024 * 1024) {
    throw new TileCorruptError('PMTiles 压缩数据超过 64MB 上限')
  }
  try {
    const out = gunzipSync(bytes, { maxOutputLength: MAX_DECOMPRESSED_TILE_BYTES })
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength)
  } catch (err) {
    if (err instanceof TileCorruptError) throw err
    const msg = errMessage(err)
    if (/maxOutputLength|too large|larger than|Cannot create a Buffer/i.test(msg)) {
      throw new TileCorruptError('PMTiles 瓦片解压后超过 32MB 上限')
    }
    throw new Error(`PMTiles gzip 解压失败：${msg}`)
  }
}

/**
 * 自定义 DecompressFunc：仅支持 None / Gzip；Unknown 按 gzip 魔数嗅探或 passthrough；
 * Brotli/Zstd 明确报错（不静默误读）。
 * Custom DecompressFunc: supports None / Gzip only; Unknown sniffs gzip magic or passes through;
 * Brotli/Zstd raise a clear unsupported error.
 */
export function createPmTilesDecompress(): DecompressFunc {
  return async (buf: ArrayBuffer, compression: Compression): Promise<ArrayBuffer> => {
    const bytes = new Uint8Array(buf)
    if (compression === Compression.None) return copyBuffer(bytes)
    if (compression === Compression.Unknown) {
      if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
        return copyBuffer(gunzipBounded(bytes))
      }
      return copyBuffer(bytes)
    }
    if (compression === Compression.Gzip) {
      return copyBuffer(gunzipBounded(bytes))
    }
    const label = compression === Compression.Brotli ? 'Brotli' : compression === Compression.Zstd ? 'Zstd' : String(compression)
    throw new TileArchiveError('TILE_FORMAT_UNSUPPORTED', `不支持的 PMTiles 压缩方式（${label}），仅支持 None/Gzip`)
  }
}

export interface PmTilesHandle {
  readonly provider: 'pmtiles'
  readonly filePath: string
  readonly metadata: TileMetadata
  readonly header: Header
  readonly stats: PmTilesStats
  getTile(z: number, x: number, y: number): Promise<Uint8Array | null>
  sampleTiles(): Promise<Uint8Array[]>
  close(): Promise<void>
  readonly closed: boolean
}

function headerBounds(header: Header): [number, number, number, number] | undefined {
  const { minLon, minLat, maxLon, maxLat } = header
  if (![minLon, minLat, maxLon, maxLat].every((n) => Number.isFinite(n))) return undefined
  if (minLon >= maxLon || minLat >= maxLat) return undefined
  return [minLon, minLat, maxLon, maxLat]
}

function clampTileCoord(v: number, n: number): number {
  if (!Number.isFinite(v)) return 0
  return Math.max(0, Math.min(n - 1, Math.floor(v)))
}

/**
 * 仅支持 PMTiles v3：range 读 header/元数据，校验 tileType/压缩，矢量缺 vector_layers 时采样发现。
 * PMTiles v3 only: range-read header/metadata, validate tileType/compression, sample-discover vector layers when missing.
 */
export async function openPmtiles(filePath: string): Promise<PmTilesHandle> {
  let fh: FileHandle
  try {
    fh = await open(filePath, 'r')
  } catch {
    throw new TileArchiveError('TILE_ARCHIVE_NOT_FOUND', `找不到 PMTiles 文件：${filePath}`)
  }
  const stats: PmTilesStats = { reads: 0, bytes: 0 }
  let closed = false
  const closeFh = async (): Promise<void> => {
    if (closed) return
    closed = true
    try { await fh.close() } catch { /* ignore */ }
  }
  try {
    const st = await fh.stat()
    if (!st.isFile()) {
      throw new TileArchiveError('TILE_ARCHIVE_INVALID', `PMTiles 路径不是文件：${filePath}`)
    }
    if (st.size < 127) {
      throw new TileArchiveError('TILE_ARCHIVE_INVALID', 'PMTiles 文件过小或已损坏（不足 127 字节头）')
    }
    const decompress = createPmTilesDecompress()
    const source = new FileHandleSource(fh, `file:${filePath}:${st.ino}:${st.size}`, stats)
    const cache = new SharedPromiseCache(64, false, decompress)
    const pm = new PMTiles(source, cache, decompress)

    let header: Header
    try {
      header = await pm.getHeader()
    } catch (err) {
      if (err instanceof TileArchiveError) throw err
      if (err instanceof TileCorruptError) {
        throw new TileArchiveError('TILE_ARCHIVE_INVALID', `PMTiles 头部损坏：${errMessage(err)}`)
      }
      const msg = errMessage(err)
      if (/Wrong magic number/i.test(msg)) {
        throw new TileArchiveError('TILE_ARCHIVE_INVALID', '不是有效的 PMTiles 文件（缺少 PMTiles 魔数）')
      }
      if (/spec version/i.test(msg)) {
        throw new TileArchiveError('TILE_FORMAT_UNSUPPORTED', `仅支持 PMTiles v3：${msg}`)
      }
      throw new TileArchiveError('TILE_ARCHIVE_INVALID', `PMTiles 头部解析失败：${msg}`)
    }
    if (header.specVersion !== 3) {
      throw new TileArchiveError('TILE_FORMAT_UNSUPPORTED', `仅支持 PMTiles v3（当前 v${header.specVersion}）`)
    }

    // 瓦片类型 / tile type
    let format: TileFormat
    let tileKind: TileKind
    switch (header.tileType) {
      case TileType.Mvt:
        format = 'pbf'; tileKind = 'vector'; break
      case TileType.Png:
        format = 'png'; tileKind = 'raster'; break
      case TileType.Jpeg:
        format = 'jpg'; tileKind = 'raster'; break
      case TileType.Webp:
        format = 'webp'; tileKind = 'raster'; break
      case TileType.Avif:
        throw new TileArchiveError('TILE_FORMAT_UNSUPPORTED', 'PMTiles AVIF 瓦片格式不受支持（请使用 PNG/JPEG/WebP 或 MVT）')
      default:
        throw new TileArchiveError('TILE_FORMAT_UNSUPPORTED', `不支持的 PMTiles 瓦片类型（tileType=${header.tileType}）`)
    }

    // 压缩方式校验 / compression validation
    const tc = header.tileCompression
    if (tc !== Compression.None && tc !== Compression.Gzip && tc !== Compression.Unknown) {
      const label = tc === Compression.Brotli ? 'Brotli' : tc === Compression.Zstd ? 'Zstd' : String(tc)
      throw new TileArchiveError('TILE_FORMAT_UNSUPPORTED', `不支持的 PMTiles 瓦片压缩方式（${label}），仅支持 None/Gzip`)
    }
    const ic = header.internalCompression
    if (ic !== Compression.None && ic !== Compression.Gzip && ic !== Compression.Unknown) {
      const label = ic === Compression.Brotli ? 'Brotli' : ic === Compression.Zstd ? 'Zstd' : String(ic)
      throw new TileArchiveError('TILE_FORMAT_UNSUPPORTED', `不支持的 PMTiles 内部压缩方式（${label}）`)
    }

    // 元数据 JSON / metadata JSON (range read)
    let meta: Record<string, unknown> = {}
    if (header.jsonMetadataLength > 0) {
      try {
        const raw = await pm.getMetadata()
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) meta = raw as Record<string, unknown>
      } catch (err) {
        if (err instanceof TileArchiveError) throw err
        if (err instanceof TileCorruptError) {
          throw new TileArchiveError('TILE_ARCHIVE_INVALID', `PMTiles 元数据损坏：${errMessage(err)}`)
        }
        // 元数据 JSON 损坏不阻止出图，忽略 / Ignore corrupt metadata JSON rather than blocking display
      }
    }

    let vectorLayers: TileVectorLayerMeta[] | undefined = normalizeVectorLayersMeta(meta.vector_layers)

    const getTile = async (z: number, x: number, y: number): Promise<Uint8Array | null> => {
      if (closed) return null
      // 越界坐标（非整数、z>26、x/y 超出 2^z）视为瓦片不存在，而不是损坏 / Out-of-range coords are treated as missing, not corrupt
      if (!Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y) || z < 0 || z > 26) return null
      const n = 2 ** z
      if (x < 0 || y < 0 || x >= n || y >= n) return null
      let res: RangeResponse | undefined
      try {
        res = await pm.getZxy(z, x, y)
      } catch (err) {
        if (err instanceof TileCorruptError) throw err
        if (err instanceof TileArchiveError) throw err
        throw new TileCorruptError(`读取 PMTiles 瓦片失败：${errMessage(err)}`)
      }
      if (!res) return null
      const bytes = new Uint8Array(res.data)
      if (bytes.byteLength > MAX_DECOMPRESSED_TILE_BYTES) {
        throw new TileCorruptError('瓦片超过 32MB 上限')
      }
      if (tileKind === 'vector') {
        if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
          return decompressTileBytes(bytes).data
        }
        return bytes
      }
      return bytes
    }

    const sampleTiles = async (): Promise<Uint8Array[]> => {
      if (closed) return []
      const out: Uint8Array[] = []
      const push = async (z: number, x: number, y: number): Promise<void> => {
        if (out.length >= 4) return
        try {
          const t = await getTile(z, x, y)
          if (t && t.byteLength > 0) out.push(t)
        } catch { /* skip corrupt sample */ }
      }
      const coords: Array<[number, number, number]> = []
      const addCoord = (tileId: number): void => {
        if (coords.length >= 4) return
        try {
          const [z, x, y] = tileIdToZxy(tileId)
          if (Number.isFinite(z) && Number.isFinite(x) && Number.isFinite(y)) coords.push([z, x, y])
        } catch { /* skip invalid entry */ }
      }
      try {
        const root = await cache.getDirectory(pm.source, header.rootDirectoryOffset, header.rootDirectoryLength, header)
        for (const e of root) {
          if (e.runLength > 0) addCoord(e.tileId)
          if (coords.length >= 4) break
        }
        if (coords.length === 0) {
          for (const e of root.slice(0, 2)) {
            if (e.runLength === 0 && e.length > 0) {
              try {
                const leaf = await cache.getDirectory(pm.source, header.leafDirectoryOffset + e.offset, e.length, header)
                for (const le of leaf) {
                  if (le.runLength > 0) addCoord(le.tileId)
                  if (coords.length >= 4) break
                }
              } catch { /* skip leaf */ }
            }
            if (coords.length >= 4) break
          }
        }
      } catch { /* fall through to center sampling */ }
      for (const [z, x, y] of coords) await push(z, x, y)
      if (out.length === 0) {
        const z = Math.max(0, Math.min(26, Math.round(header.centerZoom || header.minZoom || 0)))
        const n = 2 ** z
        const cx = clampTileCoord(((header.centerLon + 180) / 360) * n, n)
        const latRad = (header.centerLat * Math.PI) / 180
        const cy = clampTileCoord(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n, n)
        const candidates: Array<[number, number]> = [[cx, cy], [0, 0], [n - 1, 0], [0, n - 1]]
        for (const [x, y] of candidates) {
          if (out.length >= 4) break
          await push(z, clampTileCoord(x, n), clampTileCoord(y, n))
        }
      }
      return out
    }

    // 矢量：缺失 vector_layers → 采样最多 4 个瓦片发现 source-layer / Vector: missing vector_layers -> sample up to 4 tiles
    if (tileKind === 'vector' && (!vectorLayers || vectorLayers.length === 0)) {
      let discovered: ReturnType<typeof discoverVectorLayers> = []
      try {
        const samples = await sampleTiles()
        if (samples.length > 0) discovered = discoverVectorLayers(samples, true)
      } catch { /* discovery failure should not block opening */ }
      if (discovered.length > 0) {
        vectorLayers = discovered.map((d) => ({
          id: d.id,
          fields: d.fields,
          geometryType: d.geometryType,
          featureCount: d.featureCount,
        }))
      }
    } else if (tileKind === 'vector' && vectorLayers) {
      // 保留 metadata 字段，geometryType 缺失时保持 unknown（样式端 mixed/unknown 全量生成）/ keep metadata fields; geometryType stays unknown
      vectorLayers = vectorLayers.map((v) => v)
    }

    const bounds = headerBounds(header)
    const minzoom = Number.isFinite(header.minZoom) ? header.minZoom : undefined
    const maxzoom = Number.isFinite(header.maxZoom) ? header.maxZoom : undefined
    const metadata: TileMetadata = {
      ...(typeof meta.name === 'string' && meta.name ? { name: meta.name } : {}),
      ...(typeof meta.description === 'string' && meta.description ? { description: meta.description } : {}),
      ...(typeof meta.attribution === 'string' && meta.attribution ? { attribution: meta.attribution } : {}),
      ...(typeof meta.version === 'string' && meta.version ? { version: meta.version } : {}),
      format,
      tileKind,
      ...(bounds ? { bounds } : {}),
      ...(minzoom !== undefined ? { minzoom } : {}),
      ...(maxzoom !== undefined ? { maxzoom } : {}),
      scheme: 'xyz',
      tileSize: tileKind === 'vector' ? 512 : 256,
      ...(vectorLayers && vectorLayers.length > 0 ? { vector_layers: vectorLayers } : {}),
    }

    const handle: PmTilesHandle = {
      provider: 'pmtiles',
      filePath,
      metadata,
      header,
      stats,
      get closed() { return closed },
      getTile,
      sampleTiles,
      close: closeFh,
    }
    return handle
  } catch (err) {
    await closeFh()
    if (err instanceof TileArchiveError) throw err
    throw new TileArchiveError('TILE_ARCHIVE_INVALID', `打开 PMTiles 失败：${errMessage(err)}`)
  }
}

export { mergeFields as mergePmTilesFields }
