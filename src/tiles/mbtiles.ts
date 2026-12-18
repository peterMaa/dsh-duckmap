/**
 * MBTiles 只读归档：Node 内置 node:sqlite（零 native 依赖）只读点查、TMS Y 轴翻转、
 * 元数据解析、format 归一与嗅探、缺失 vector_layers 自动采样发现、gzip 解压防炸弹上限。
 * MBTiles read-only archive: Node built-in node:sqlite point lookups (zero native deps), TMS Y-flip,
 * metadata parsing, format normalization + sniffing, auto-discovery sampling when vector_layers is missing, and bounded gzip decompression.
 */
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { statSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { combineGeometryKinds } from '../tile-style.js'
import { TileArchiveError, errMessage } from './errors.js'
import { discoverVectorLayers, decompressTileBytes, isGzipBytes, parseVectorTile } from './mvt.js'
import { mergeFields, normalizeFormatName, normalizeVectorLayersMeta, parseBounds, parseInt0 } from './meta.js'
import type { TileFormat, TileKind, TileMetadata, TileVectorLayerMeta, VectorTileGeometryKind } from './types.js'

/** MBTiles 归档句柄（统一与 PMTiles 句柄一致的异步接口）。 / MBTiles archive handle (async interface unified with the PMTiles handle). */
export interface MbtilesHandle {
  readonly provider: 'mbtiles'
  readonly filePath: string
  readonly metadata: TileMetadata
  /** 返回可直接下发的瓦片字节（矢量已解压）；缺失返回 null；损坏抛 TileCorruptError。 / Return ready-to-serve tile bytes (vector decompressed); null if missing; throws TileCorruptError if corrupt. */
  getTile(z: number, x: number, y: number): Promise<Uint8Array | null>
  /** 采样最多 4 个真实瓦片字节（用于发现矢量 source-layer）。 / Sample up to 4 real tile byte payloads (for vector source-layer discovery). */
  sampleTiles(): Promise<Uint8Array[]>
  close(): void
  readonly closed: boolean
}

function sniffRasterOrVector(bytes: Uint8Array): TileFormat | null {
  if (bytes.byteLength >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png'
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpg'
  if (
    bytes.byteLength >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return 'webp'
  if (isGzipBytes(bytes)) return 'pbf'
  // 裸 protobuf：尝试按 MVT 解析 / Raw protobuf: try parsing as MVT
  try {
    parseVectorTile(bytes)
    return 'pbf'
  } catch {
    return null
  }
}

function toUint8(v: unknown): Uint8Array | null {
  if (v == null) return null
  if (v instanceof Uint8Array) return v
  if (v instanceof ArrayBuffer) return new Uint8Array(v)
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
  return null
}

/**
 * 只读打开 MBTiles 归档并读取元数据（同步执行；不整包读取）。
 * Open an MBTiles archive read-only and read metadata (synchronous; never reads the whole file).
 */
export async function openMbtiles(filePath: string): Promise<MbtilesHandle> {
  let fileStat: Awaited<ReturnType<typeof stat>>
  try {
    fileStat = await stat(filePath)
  } catch {
    throw new TileArchiveError('TILE_ARCHIVE_NOT_FOUND', `找不到 MBTiles 文件：${filePath}`)
  }
  if (!fileStat.isFile()) {
    throw new TileArchiveError('TILE_ARCHIVE_INVALID', `MBTiles 路径不是文件：${filePath}`)
  }
  if (fileStat.size < 100) {
    throw new TileArchiveError('TILE_ARCHIVE_INVALID', '该 MBTiles 文件为空或已损坏')
  }
  let db: DatabaseSync
  try {
    db = new DatabaseSync(filePath, { readOnly: true })
    db.exec('PRAGMA query_only = ON')
  } catch (err) {
    throw new TileArchiveError('TILE_ARCHIVE_INVALID', `无法以只读方式打开 MBTiles：${errMessage(err)}`)
  }

  let closed = false
  let stmtGet: StatementSync | null = null
  let stmtSample: StatementSync | null = null
  const closeDb = (): void => {
    if (closed) return
    closed = true
    try { stmtGet = null } catch { /* ignore */ }
    try { stmtSample = null } catch { /* ignore */ }
    try { db.close() } catch { /* ignore */ }
  }

  try {
    // 1) 校验 tiles 表/视图存在 / Verify tiles table or view exists
    let tilesKind: string | null = null
    try {
      const row = db.prepare("SELECT type FROM sqlite_master WHERE name = 'tiles' AND type IN ('table', 'view') LIMIT 1").get() as { type?: string } | undefined
      tilesKind = row?.type ?? null
    } catch (err) {
      throw new TileArchiveError('TILE_ARCHIVE_INVALID', `该 MBTiles 不含瓦片表或瓦片为空（${errMessage(err)}）`)
    }
    if (!tilesKind) {
      throw new TileArchiveError('TILE_ARCHIVE_INVALID', '该 MBTiles 不含瓦片表或瓦片为空')
    }
    let tileCount = 0
    try {
      const row = db.prepare('SELECT COUNT(*) AS c FROM tiles').get() as { c?: number | bigint } | undefined
      tileCount = Number(row?.c ?? 0)
    } catch (err) {
      throw new TileArchiveError('TILE_ARCHIVE_INVALID', `该 MBTiles 不含瓦片表或瓦片为空（${errMessage(err)}）`)
    }
    if (!Number.isFinite(tileCount) || tileCount <= 0) {
      throw new TileArchiveError('TILE_ARCHIVE_INVALID', '该 MBTiles 不含瓦片表或瓦片为空')
    }

    // 2) 读 metadata 表（可能不存在，容错）/ Read metadata table (may be absent; tolerate)
    const meta: Record<string, string> = {}
    try {
      const rows = db.prepare('SELECT name, value FROM metadata').all() as Array<{ name?: unknown; value?: unknown }>
      for (const r of rows) {
        if (typeof r.name === 'string' && r.name) {
          meta[r.name] = r.value == null ? '' : String(r.value)
        }
      }
    } catch {
      // metadata 表缺失：继续走嗅探 / metadata table missing: continue with sniffing
    }

    // 3) zoom 范围回退 / zoom range fallback
    let minzoom = parseInt0(meta.minzoom)
    let maxzoom = parseInt0(meta.maxzoom)
    if (minzoom === undefined || maxzoom === undefined) {
      try {
        const zr = db.prepare('SELECT MIN(zoom_level) AS mn, MAX(zoom_level) AS mx FROM tiles').get() as { mn?: number | bigint | null; mx?: number | bigint | null } | undefined
        if (minzoom === undefined && zr?.mn != null) minzoom = Number(zr.mn)
        if (maxzoom === undefined && zr?.mx != null) maxzoom = Number(zr.mx)
      } catch { /* ignore */ }
    }

    // 4) 采样少量瓦片字节：用于格式嗅探与矢量图层发现（最多 4 个）/ Sample a few tile bytes: format sniff + vector layer discovery (up to 4)
    const sampleRows: Uint8Array[] = []
    const sampleAtZoom = (z: number | undefined): void => {
      if (sampleRows.length >= 4) return
      try {
        const rows = z !== undefined
          ? db.prepare('SELECT tile_data FROM tiles WHERE zoom_level = ? LIMIT ?').all(z, 4 - sampleRows.length)
          : db.prepare('SELECT tile_data FROM tiles LIMIT ?').all(4 - sampleRows.length)
        for (const r of rows as Array<{ tile_data?: unknown }>) {
          const bytes = toUint8(r.tile_data)
          if (bytes && bytes.byteLength > 0) sampleRows.push(bytes)
        }
      } catch { /* ignore */ }
    }
    const sampleZ = maxzoom ?? undefined
    sampleAtZoom(sampleZ)
    if (sampleRows.length === 0) sampleAtZoom(undefined)

    // 5) 格式判定：metadata.format → metadata.type/嗅探首瓦片 / Format determination: metadata.format -> sniff first tile
    let format: TileFormat | null = normalizeFormatName(meta.format)
    if (!format && (meta.type === 'pbf' || meta.type === 'mvt')) format = 'pbf'
    if (!format) {
      for (const bytes of sampleRows) {
        const sniffed = sniffRasterOrVector(bytes)
        if (sniffed) { format = sniffed; break }
      }
    }
    if (!format) {
      throw new TileArchiveError('TILE_FORMAT_UNSUPPORTED', `无法识别 MBTiles 瓦片格式（metadata.format=${meta.format ?? '未设置'}）`)
    }
    const tileKind: TileKind = format === 'pbf' ? 'vector' : 'raster'

    // 6) metadata.json → vector_layers / json metadata -> vector_layers
    let vectorLayers: TileVectorLayerMeta[] | undefined
    let jsonName: string | undefined
    let jsonDescription: string | undefined
    let jsonAttribution: string | undefined
    let jsonVersion: string | undefined
    if (meta.json) {
      try {
        const parsed = JSON.parse(meta.json) as Record<string, unknown>
        vectorLayers = normalizeVectorLayersMeta(parsed.vector_layers)
        if (typeof parsed.name === 'string' && parsed.name) jsonName = parsed.name
        if (typeof parsed.description === 'string' && parsed.description) jsonDescription = parsed.description
        if (typeof parsed.attribution === 'string' && parsed.attribution) jsonAttribution = parsed.attribution
        if (typeof parsed.version === 'string' && parsed.version) jsonVersion = parsed.version
      } catch { /* 忽略坏 json 元数据 / ignore malformed json metadata */ }
    }

    // 7) 矢量：缺失 vector_layers 时采样发现；有 vector_layers 时用采样补齐 geometryType/字段 / Vector: sample-discover when vector_layers missing; refine geometryType/fields when present
    if (tileKind === 'vector' && sampleRows.length > 0) {
      const discovered = discoverVectorLayers(sampleRows, true)
      if (discovered.length > 0) {
        if (!vectorLayers) {
          vectorLayers = discovered.map((d) => ({
            id: d.id,
            fields: d.fields,
            geometryType: d.geometryType,
            featureCount: d.featureCount,
          }))
        } else {
          const byId = new Map(discovered.map((d) => [d.id, d]))
          const seen = new Set<string>()
          vectorLayers = vectorLayers.map((v) => {
            seen.add(v.id)
            const d = byId.get(v.id)
            if (!d) return v
            const fields = mergeFields(v.fields, d.fields)
            return { ...v, geometryType: d.geometryType, ...(fields ? { fields } : {}) }
          })
          for (const d of discovered) {
            if (!seen.has(d.id)) {
              vectorLayers.push({ id: d.id, fields: d.fields, geometryType: d.geometryType, featureCount: d.featureCount })
            }
          }
        }
      }
    }

    const bounds = parseBounds(meta.bounds)
    const scheme = meta.scheme === 'xyz' ? 'xyz' : 'tms'
    const metadata: TileMetadata = {
      ...(meta.name || jsonName ? { name: meta.name || jsonName } : {}),
      ...(meta.description || jsonDescription ? { description: meta.description || jsonDescription } : {}),
      ...(meta.attribution || jsonAttribution ? { attribution: meta.attribution || jsonAttribution } : {}),
      ...(meta.version || jsonVersion ? { version: meta.version || jsonVersion } : {}),
      format,
      tileKind,
      ...(bounds ? { bounds } : {}),
      ...(minzoom !== undefined ? { minzoom } : {}),
      ...(maxzoom !== undefined ? { maxzoom } : {}),
      scheme,
      tileSize: tileKind === 'vector' ? 512 : 256,
      ...(vectorLayers && vectorLayers.length > 0 ? { vector_layers: vectorLayers } : {}),
    }

    // 8) 预编译点查语句 / Prepare point-lookup statement
    try {
      stmtGet = db.prepare('SELECT tile_data FROM tiles WHERE zoom_level = ? AND tile_column = ? AND tile_row = ? LIMIT 1')
    } catch (err) {
      throw new TileArchiveError('TILE_ARCHIVE_INVALID', `MBTiles tiles 表结构无效：${errMessage(err)}`)
    }

    const tms = scheme === 'tms'
    const readRowBytes = (z: number, x: number, rowY: number): Uint8Array | null => {
      if (closed || !stmtGet) return null
      const row = stmtGet.get(z, x, rowY) as { tile_data?: unknown } | undefined
      if (!row) return null
      const bytes = toUint8(row.tile_data)
      if (!bytes || bytes.byteLength === 0) return null
      return bytes
    }

    const handle: MbtilesHandle = {
      provider: 'mbtiles',
      filePath,
      metadata,
      get closed() { return closed },
      async getTile(z: number, x: number, y: number): Promise<Uint8Array | null> {
        if (closed) return null
        const rowY = tms ? (2 ** z) - 1 - y : y
        const raw = readRowBytes(z, x, rowY)
        if (!raw) return null
        if (tileKind === 'vector') {
          return decompressTileBytes(raw).data
        }
        return raw
      },
      async sampleTiles(): Promise<Uint8Array[]> {
        if (closed) return []
        const out: Uint8Array[] = []
        const zs: number[] = []
        if (maxzoom !== undefined) zs.push(maxzoom)
        if (minzoom !== undefined && minzoom !== maxzoom) zs.push(minzoom)
        for (const z of zs) {
          if (out.length >= 4) break
          try {
            const rows = db.prepare('SELECT tile_data FROM tiles WHERE zoom_level = ? LIMIT ?').all(z, 4 - out.length) as Array<{ tile_data?: unknown }>
            for (const r of rows) {
              const bytes = toUint8(r.tile_data)
              if (!bytes) continue
              if (tileKind === 'vector') {
                try { out.push(decompressTileBytes(bytes).data) } catch { /* skip corrupt sample */ }
              } else out.push(bytes)
            }
          } catch { /* ignore */ }
        }
        return out
      },
      close: closeDb,
    }
    return handle
  } catch (err) {
    closeDb()
    if (err instanceof TileArchiveError) throw err
    throw new TileArchiveError('TILE_ARCHIVE_INVALID', `读取 MBTiles 失败：${errMessage(err)}`)
  }
}

/** 供 sniff 轻量判断：文件是否像 MBTiles（同步读取文件头 + 只读 sqlite 快速检查）。 / Lightweight sniff helper: whether a file looks like MBTiles (sync header + quick read-only sqlite probe). */
export function quickProbeMbtiles(filePath: string): { ok: true; hasTiles: boolean } | { ok: false } {
  try {
    const st = statSync(filePath)
    if (!st.isFile() || st.size < 100) return { ok: false }
    const db = new DatabaseSync(filePath, { readOnly: true })
    try {
      const row = db.prepare("SELECT name FROM sqlite_master WHERE name = 'tiles' AND type IN ('table', 'view') LIMIT 1").get() as { name?: string } | undefined
      const hasTiles = Boolean(row?.name)
      const meta = db.prepare("SELECT name FROM sqlite_master WHERE name = 'metadata' AND type IN ('table', 'view') LIMIT 1").get() as { name?: string } | undefined
      return { ok: true, hasTiles: hasTiles && Boolean(meta?.name) || hasTiles }
    } finally {
      db.close()
    }
  } catch {
    return { ok: false }
  }
}

/** 合并几何类型（暴露给其他模块复用）。 / Re-exported helper for combining geometry kinds. */
export { combineGeometryKinds as combineMvtGeometryKinds }
export type { VectorTileGeometryKind }
