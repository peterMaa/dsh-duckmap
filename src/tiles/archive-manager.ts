/**
 * 本地瓦片归档管理器：128-bit 令牌（一归档一令牌）、句柄池（上限 16，空闲 60s 自动关闭并从磁盘惰性重开）、
 * 图层引用计数、128MB 瓦片 LRU、每归档 ≤4096 negative cache、损坏瓦片限频日志、归属临时文件清理。
 * Local tile archive manager: 128-bit tokens (one per archive), handle pool (max 16, idle auto-close after 60s with lazy reopen),
 * per-layer reference counts, 128MB tile LRU, per-archive <=4096 negative cache, rate-limited corrupt tile logs, owned temp cleanup.
 */
import { randomBytes } from 'node:crypto'
import { copyFile, mkdir, realpath, rm, rmdir, stat } from 'node:fs/promises'
import { extname, dirname, join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { assignSublayerColors, colorForSublayerId } from '../tile-style.js'
import { TileArchiveError, errMessage } from './errors.js'
import { openMbtiles, type MbtilesHandle } from './mbtiles.js'
import { contentTypeForFormat } from './meta.js'
import { findVectorTileFeatures, TileCorruptError, type TileFeatureHit } from './mvt.js'
import { openPmtiles, type PmTilesHandle } from './pmtiles.js'
import type {
  TileFormat, TileJsonDoc, TileKind, TileMetadata, TileProvider, VectorTileGeometryKind, VectorTileSublayer,
} from './types.js'

type ArchiveHandle = MbtilesHandle | PmTilesHandle

/** 句柄池同时打开上限。 / Max simultaneously open handles in the pool. */
export const MAX_OPEN_HANDLES = 16
/** 空闲句柄自动关闭时间（毫秒）。 / Idle handle auto-close delay (ms). */
export const HANDLE_IDLE_MS = 60_000
/** 全局瓦片 LRU 字节上限。 / Global tile LRU byte limit. */
export const TILE_LRU_MAX_BYTES = 128 * 1024 * 1024
/** 每归档 negative cache 条目上限（FIFO 逐出）。 / Per-archive negative cache entry cap (FIFO eviction). */
export const NEGATIVE_CACHE_MAX = 4096
/** 损坏瓦片日志限频窗口（毫秒）。 / Corrupt tile log rate-limit window (ms). */
const CORRUPT_LOG_WINDOW_MS = 60_000

interface ArchiveRecord {
  archiveId: string
  provider: TileProvider
  /** 调用方传入的来源路径（展示 / 工程持久化语义）。 / Source path from caller (display / project persistence semantics). */
  sourcePath: string
  /** 用于打开的规范化真实路径（可能是归属临时副本）。 / Canonical real path used for opening (may be an owned temp copy). */
  filePath: string
  realPath: string
  /** 归属临时文件（上传副本）：释放时删除。 / Owned temp file (uploaded copy): deleted on release. */
  ownedTempFile: string | null
  token: string
  metadata: TileMetadata
  handle: ArchiveHandle | null
  opening: Promise<ArchiveHandle> | null
  layerIds: Set<string>
  negative: Set<string>
  cacheKeys: Set<string>
  pending: number
  lastAccess: number
  idleTimer: ReturnType<typeof setTimeout> | null
  corruptCount: number
  corruptLastLog: number
}

const archivesByToken = new Map<string, ArchiveRecord>()
const archivesById = new Map<string, ArchiveRecord>()
const archivesByKey = new Map<string, ArchiveRecord>()
const pendingCloses = new Set<Promise<void>>()

// ---- Global tile LRU -------------------------------------------------------------------------------------------------
const tileLru = new Map<string, { data: Uint8Array; size: number }>()
let tileLruBytes = 0

function lruKey(rec: ArchiveRecord, z: number, x: number, y: number): string {
  return `${rec.archiveId}|${z}/${x}/${y}`
}

function lruGet(key: string): Uint8Array | null {
  const e = tileLru.get(key)
  if (!e) return null
  tileLru.delete(key)
  tileLru.set(key, e)
  return e.data
}

function lruSet(rec: ArchiveRecord, key: string, data: Uint8Array): void {
  const size = data.byteLength
  if (size > TILE_LRU_MAX_BYTES) return
  const prev = tileLru.get(key)
  if (prev) {
    tileLru.delete(key)
    tileLruBytes -= prev.size
  }
  tileLru.set(key, { data, size })
  rec.cacheKeys.add(key)
  tileLruBytes += size
  while (tileLruBytes > TILE_LRU_MAX_BYTES && tileLru.size > 0) {
    const oldestKey = tileLru.keys().next().value as string | undefined
    if (oldestKey === undefined) break
    const e = tileLru.get(oldestKey)
    tileLru.delete(oldestKey)
    if (!e) continue
    tileLruBytes -= e.size
    const sep = oldestKey.indexOf('|')
    const aid = sep > 0 ? oldestKey.slice(0, sep) : ''
    archivesById.get(aid)?.cacheKeys.delete(oldestKey)
  }
}

function purgeRecordCache(rec: ArchiveRecord): void {
  for (const k of rec.cacheKeys) {
    const e = tileLru.get(k)
    if (e) {
      tileLru.delete(k)
      tileLruBytes -= e.size
    }
  }
  rec.cacheKeys.clear()
}

// ---- Negative cache (FIFO) --------------------------------------------------------------------------------------------
function negativeHas(rec: ArchiveRecord, key: string): boolean {
  return rec.negative.has(key)
}

function negativeAdd(rec: ArchiveRecord, key: string): void {
  if (rec.negative.has(key)) return
  if (rec.negative.size >= NEGATIVE_CACHE_MAX) {
    const first = rec.negative.values().next().value as string | undefined
    if (first !== undefined) rec.negative.delete(first)
  }
  rec.negative.add(key)
}

// ---- Handle lifecycle -------------------------------------------------------------------------------------------------
function closeHandle(rec: ArchiveRecord): void {
  if (rec.idleTimer) {
    clearTimeout(rec.idleTimer)
    rec.idleTimer = null
  }
  const h = rec.handle
  rec.handle = null
  if (!h) return
  try {
    const r = h.close() as unknown
    if (r && typeof (r as Promise<void>).then === 'function') {
      const p = (r as Promise<void>).catch(() => {}).finally(() => { pendingCloses.delete(p) })
      pendingCloses.add(p)
    }
  } catch { /* ignore */ }
}

function scheduleIdle(rec: ArchiveRecord): void {
  if (rec.idleTimer) clearTimeout(rec.idleTimer)
  const t = setTimeout(() => {
    rec.idleTimer = null
    if (!archivesById.has(rec.archiveId)) return
    if (rec.pending > 0 || Date.now() - rec.lastAccess < HANDLE_IDLE_MS) {
      scheduleIdle(rec)
      return
    }
    // 空闲关闭句柄（保留归档记录与令牌；下次取瓦片惰性重开）/ Idle-close handle (keeps record + token; lazily reopened on next tile)
    closeHandle(rec)
  }, HANDLE_IDLE_MS)
  t.unref?.()
  rec.idleTimer = t
}

function openHandlesCount(): number {
  let n = 0
  for (const rec of archivesById.values()) if (rec.handle && !rec.handle.closed) n++
  return n
}

/** 句柄池满时淘汰最久未用且无进行中请求的句柄（保留记录，可惰性重开）。 / Evict the LRU idle handle when the pool is full (record stays, reopened lazily). */
function evictForPool(protect: ArchiveRecord | null): void {
  while (openHandlesCount() > MAX_OPEN_HANDLES) {
    let victim: ArchiveRecord | null = null
    for (const rec of archivesById.values()) {
      if (rec === protect) continue
      if (!rec.handle || rec.handle.closed) continue
      if (rec.pending > 0) continue
      if (!victim || rec.lastAccess < victim.lastAccess) victim = rec
    }
    if (!victim) break
    closeHandle(victim)
  }
}

async function ensureHandle(rec: ArchiveRecord): Promise<ArchiveHandle> {
  if (rec.handle && !rec.handle.closed) return rec.handle
  if (rec.opening) return rec.opening
  const p = (async () => {
    const h = rec.provider === 'mbtiles'
      ? await openMbtiles(rec.filePath)
      : await openPmtiles(rec.filePath)
    rec.handle = h
    rec.metadata = h.metadata
    evictForPool(rec)
    return h
  })().finally(() => { rec.opening = null })
  rec.opening = p
  return p
}

function disposeRecord(rec: ArchiveRecord): void {
  archivesByToken.delete(rec.token)
  archivesById.delete(rec.archiveId)
  const byKey = `${rec.provider}:${rec.realPath}`
  if (archivesByKey.get(byKey) === rec) archivesByKey.delete(byKey)
  if (rec.idleTimer) {
    clearTimeout(rec.idleTimer)
    rec.idleTimer = null
  }
  purgeRecordCache(rec)
  rec.negative.clear()
  rec.layerIds.clear()
  closeHandle(rec)
  if (rec.ownedTempFile) {
    const file = rec.ownedTempFile
    rec.ownedTempFile = null
    void rm(file, { force: true })
      .then(() => rmdir(dirname(file)))
      .catch(() => {})
  }
}

// ---- Path helpers -----------------------------------------------------------------------------------------------------
function isInside(rootReal: string, targetReal: string): boolean {
  if (targetReal === rootReal) return true
  const rootWithSep = rootReal.endsWith(sep) ? rootReal : rootReal + sep
  return targetReal.startsWith(rootWithSep)
}

// ---- Registration -----------------------------------------------------------------------------------------------------
export interface RegisterTileArchiveOptions {
  provider: TileProvider
  sourcePath: string
  layerId?: string
  /** 若提供：要求真实路径位于该工作区根内（workspaceOnly）。 / If given: require real path inside this workspace root (workspaceOnly). */
  workspaceRoot?: string
  /** 若为 true：把文件复制到插件归属临时目录，记录释放时删除（用于浏览器上传的临时文件）。 / If true: copy into a plugin-owned temp file deleted on release (for browser-uploaded temp files). */
  ownsSource?: boolean
  /** 可选：预先打开得到的元数据（暂未使用）。 / Reserved. */
  displaySourcePath?: string
}

export interface RegisteredTileArchive {
  archiveId: string
  provider: TileProvider
  token: string
  urlTemplate: string
  metadata: TileMetadata
  sourcePath: string
  realPath: string
}

function tileUrlTemplate(token: string, format: TileFormat): string {
  return `/webgis/tiles/${token}/{z}/{x}/{y}.${format}`
}

/**
 * 登记一个本地瓦片归档并签发（或复用）令牌；同 provider+realpath 的多个图层共用一个记录与令牌。
 * Register a local tile archive and issue (or reuse) a token; multiple layers on the same provider+realpath share one record and token.
 */
export async function registerTileArchive(opts: RegisterTileArchiveOptions): Promise<RegisteredTileArchive> {
  const provider = opts.provider
  if (provider !== 'mbtiles' && provider !== 'pmtiles') {
    throw new TileArchiveError('TILE_FORMAT_UNSUPPORTED', `不支持的瓦片归档类型：${String(provider)}`)
  }
  const rawSource = opts.sourcePath
  let st: Awaited<ReturnType<typeof stat>> | null = null
  try {
    st = await stat(rawSource)
  } catch {
    st = null
  }
  if (!st) throw new TileArchiveError('TILE_ARCHIVE_NOT_FOUND', `找不到瓦片归档文件：${rawSource}`)
  if (!st.isFile()) throw new TileArchiveError('TILE_ARCHIVE_INVALID', `瓦片归档路径不是文件：${rawSource}`)
  let real = rawSource
  try { real = await realpath(rawSource) } catch { real = resolve(rawSource) }
  if (opts.workspaceRoot) {
    let rootReal = resolve(opts.workspaceRoot)
    try { rootReal = await realpath(opts.workspaceRoot) } catch { /* keep resolved */ }
    if (!isInside(rootReal, real)) {
      throw new TileArchiveError('PATH_OUTSIDE_WORKSPACE', '仅允许加载当前工作区内的文件')
    }
  }

  const existing = archivesByKey.get(`${provider}:${real}`)
  if (existing) {
    if (opts.layerId) existing.layerIds.add(opts.layerId)
    existing.lastAccess = Date.now()
    if (existing.layerIds.size > 0) scheduleIdle(existing)
    return {
      archiveId: existing.archiveId,
      provider,
      token: existing.token,
      urlTemplate: tileUrlTemplate(existing.token, existing.metadata.format),
      metadata: existing.metadata,
      sourcePath: existing.sourcePath,
      realPath: existing.realPath,
    }
  }

  const archiveId = `arc_${randomBytes(8).toString('hex')}`
  const token = randomBytes(16).toString('hex')
  let filePath = real
  let ownedTempFile: string | null = null
  try {
    if (opts.ownsSource) {
      const dir = join(tmpdir(), 'dsh-duckmap-tiles')
      await mkdir(dir, { recursive: true })
      const ext = extname(rawSource) || (provider === 'mbtiles' ? '.mbtiles' : '.pmtiles')
      ownedTempFile = join(dir, `${archiveId}${ext}`)
      await copyFile(real, ownedTempFile)
      filePath = ownedTempFile
    }
    const handle = provider === 'mbtiles' ? await openMbtiles(filePath) : await openPmtiles(filePath)
    const rec: ArchiveRecord = {
      archiveId,
      provider,
      sourcePath: opts.displaySourcePath ?? opts.sourcePath,
      filePath,
      realPath: real,
      ownedTempFile,
      token,
      metadata: handle.metadata,
      handle,
      opening: null,
      layerIds: new Set(opts.layerId ? [opts.layerId] : []),
      negative: new Set(),
      cacheKeys: new Set(),
      pending: 0,
      lastAccess: Date.now(),
      idleTimer: null,
      corruptCount: 0,
      corruptLastLog: 0,
    }
    archivesByToken.set(token, rec)
    archivesById.set(archiveId, rec)
    archivesByKey.set(`${provider}:${real}`, rec)
    evictForPool(rec)
    if (rec.layerIds.size > 0) scheduleIdle(rec)
    return {
      archiveId,
      provider,
      token,
      urlTemplate: tileUrlTemplate(token, rec.metadata.format),
      metadata: rec.metadata,
      sourcePath: rec.sourcePath,
      realPath: rec.realPath,
    }
  } catch (err) {
    const h = archivesByToken.get(token)?.handle
    if (h) closeHandle(archivesByToken.get(token)!)
    archivesByToken.delete(token)
    archivesById.delete(archiveId)
    if (ownedTempFile) {
      void rm(ownedTempFile, { force: true }).then(() => rmdir(dirname(ownedTempFile!))).catch(() => {})
    }
    if (err instanceof TileArchiveError) throw err
    throw new TileArchiveError('TILE_ARCHIVE_INVALID', `打开瓦片归档失败：${errMessage(err)}`)
  }
}

/** 为图层追加引用某个已登记令牌（例如同归档生成多个图层）。 / Add a layer reference to an existing token (e.g. multiple layers from one archive). */
export function attachTileLayerRef(token: string, layerId: string): boolean {
  const rec = archivesByToken.get(token)
  if (!rec) return false
  rec.layerIds.add(layerId)
  rec.lastAccess = Date.now()
  scheduleIdle(rec)
  return true
}

/** 释放图层对瓦片归档的引用；引用归零时吊销令牌、关闭句柄、清理缓存与归属临时文件。返回令牌是否已被吊销。 / Release a layer's reference; revokes token, closes handle, purges cache/temp when refs hit zero. Returns whether the token was revoked. */
export function releaseTileLayer(layer: { id?: string; tile?: { token?: string } } | null | undefined): boolean {
  const token = layer?.tile?.token
  if (!token) return false
  const rec = archivesByToken.get(token)
  if (!rec) return false
  const layerId = layer?.id
  if (layerId) rec.layerIds.delete(layerId)
  if (rec.layerIds.size === 0) {
    disposeRecord(rec)
    return true
  }
  rec.lastAccess = Date.now()
  scheduleIdle(rec)
  return false
}

/** 直接按令牌释放全部引用（例如强制回收）。返回是否找到并吊销。 / Force-release all refs by token. */
export function releaseTileToken(token: string): boolean {
  const rec = archivesByToken.get(token)
  if (!rec) return false
  disposeRecord(rec)
  return true
}

/** 令牌 → 归档摘要（路由做格式/类型校验用）。 / Token -> archive summary (for route format/kind validation). */
export interface TileArchiveInfo {
  archiveId: string
  provider: TileProvider
  token: string
  format: TileFormat
  tileKind: TileKind
  metadata: TileMetadata
  sourcePath: string
  layerCount: number
}

export function getTileArchiveInfo(token: string): TileArchiveInfo | undefined {
  const rec = archivesByToken.get(token)
  if (!rec) return undefined
  return {
    archiveId: rec.archiveId,
    provider: rec.provider,
    token: rec.token,
    format: rec.metadata.format,
    tileKind: rec.metadata.tileKind,
    metadata: rec.metadata,
    sourcePath: rec.sourcePath,
    layerCount: rec.layerIds.size,
  }
}

/** 令牌是否仍有效。 / Whether a token is still active. */
export function hasTileArchiveToken(token: string): boolean {
  return archivesByToken.has(token)
}

/**
 * 按令牌读取瓦片字节（带 LRU / negative cache / 惰性重开）：
 * - 令牌未知/已吊销：抛 TileArchiveError('TILE_ARCHIVE_NOT_FOUND')；
 * - 归档缺失该瓦片：返回 null（HTTP 层映射 204）；
 * - 瓦片损坏/解压超限：抛 TileCorruptError（HTTP 层映射 404）。
 * Fetch tile bytes by token (with LRU / negative cache / lazy reopen).
 */
export async function getTileBytesByToken(token: string, z: number, x: number, y: number): Promise<Uint8Array | null> {
  const rec = archivesByToken.get(token)
  if (!rec) throw new TileArchiveError('TILE_ARCHIVE_NOT_FOUND', '瓦片令牌无效或已失效')
  const key = lruKey(rec, z, x, y)
  const cached = lruGet(key)
  if (cached) {
    rec.lastAccess = Date.now()
    return cached
  }
  if (negativeHas(rec, `${z}/${x}/${y}`)) return null
  rec.pending += 1
  rec.lastAccess = Date.now()
  try {
    const handle = await ensureHandle(rec)
    let data: Uint8Array | null
    try {
      data = await handle.getTile(z, x, y)
    } catch (err) {
      rec.corruptCount += 1
      const now = Date.now()
      if (now - rec.corruptLastLog > CORRUPT_LOG_WINDOW_MS) {
        rec.corruptLastLog = now
        console.warn(`[webgis] 损坏瓦片（${rec.provider} ${rec.sourcePath}）z=${z} x=${x} y=${y}: ${errMessage(err)}（累计 ${rec.corruptCount}）`)
      }
      if (err instanceof TileCorruptError) throw err
      if (err instanceof TileArchiveError) throw err
      throw new TileCorruptError(`瓦片读取失败：${errMessage(err)}`)
    }
    if (!data || data.byteLength === 0) {
      negativeAdd(rec, `${z}/${x}/${y}`)
      return null
    }
    lruSet(rec, key, data)
    return data
  } finally {
    rec.pending -= 1
    rec.lastAccess = Date.now()
    scheduleIdle(rec)
  }
}

/** 令牌 → 下发用 content-type（路由用）。 / Token -> content-type for responses. */
export function tileContentType(token: string): string | undefined {
  const rec = archivesByToken.get(token)
  return rec ? contentTypeForFormat(rec.metadata.format) : undefined
}

/** 构造 TileJSON 3.0.0 文档（tiles 用相对前缀 basePath）。 / Build a TileJSON 3.0.0 document (tiles use relative basePath). */
export function buildTileJsonByToken(token: string, basePath = ''): TileJsonDoc | undefined {
  const rec = archivesByToken.get(token)
  if (!rec) return undefined
  const m = rec.metadata
  const base = basePath.replace(/\/+$/, '')
  const vectorLayers = m.vector_layers?.map((v) => {
    const fields: Record<string, string> = {}
    for (const f of v.fields ?? []) fields[f] = 'String'
    return {
      id: v.id,
      ...(v.description ? { description: v.description } : {}),
      ...(v.minzoom !== undefined ? { minzoom: v.minzoom } : {}),
      ...(v.maxzoom !== undefined ? { maxzoom: v.maxzoom } : {}),
      ...(v.geometryType && v.geometryType !== 'unknown' ? { geometry_type: v.geometryType } : {}),
      fields,
    }
  })
  return {
    tilejson: '3.0.0',
    tiles: [`${base}/webgis/tiles/${token}/{z}/{x}/{y}.${m.format}`],
    scheme: 'xyz',
    ...(m.name ? { name: m.name } : {}),
    ...(m.description ? { description: m.description } : {}),
    ...(m.attribution ? { attribution: m.attribution } : {}),
    ...(m.bounds ? { bounds: m.bounds } : {}),
    ...(m.minzoom !== undefined ? { minzoom: m.minzoom } : {}),
    ...(m.maxzoom !== undefined ? { maxzoom: m.maxzoom } : {}),
    ...(vectorLayers && vectorLayers.length > 0 ? { vector_layers: vectorLayers } : {}),
  }
}

/** 按令牌在指定瓦片内检索矢量要素（/feature 端点）。 / Find vector features in a tile by token (/feature endpoint). */
export async function findTileFeaturesByToken(
  token: string,
  z: number,
  x: number,
  y: number,
  opts: { sourceLayer?: string; featureId?: number | string; properties?: string[] } = {},
): Promise<TileFeatureHit[]> {
  const rec = archivesByToken.get(token)
  if (!rec) throw new TileArchiveError('TILE_ARCHIVE_NOT_FOUND', '瓦片令牌无效或已失效')
  if (rec.metadata.tileKind !== 'vector') {
    throw new TileArchiveError('TILE_FORMAT_UNSUPPORTED', '仅矢量瓦片归档支持要素检索')
  }
  const data = await getTileBytesByToken(token, z, x, y)
  if (!data) return []
  return findVectorTileFeatures(data, z, x, y, opts)
}

/**
 * 由归档元数据构造客户端渲染用 sublayer 列表（确定性色板按 id 稳定散列）。
 * Build client-rendering sublayers from archive metadata (deterministic palette hashed by id).
 */
export function vectorSublayersFromMetadata(
  metadata: TileMetadata,
  selectedIds?: string[] | null,
): VectorTileSublayer[] {
  const all = metadata.vector_layers ?? []
  const wanted = selectedIds && selectedIds.length > 0 ? new Set(selectedIds) : null
  const picked = wanted ? all.filter((v) => wanted.has(v.id)) : all
  const sublayers: VectorTileSublayer[] = picked.map((v) => ({
    id: v.id,
    geometryType: (v.geometryType ?? 'unknown') as VectorTileGeometryKind,
    ...(v.fields && v.fields.length > 0 ? { fields: v.fields.slice(0, 40) } : {}),
    visible: true,
    color: colorForSublayerId(v.id),
    opacity: 1,
    ...(v.minzoom !== undefined ? { minzoom: v.minzoom } : {}),
    ...(v.maxzoom !== undefined ? { maxzoom: v.maxzoom } : {}),
  }))
  return assignSublayerColors(sublayers)
}

/** 关闭所有瓦片归档：吊销全部令牌、关闭全部句柄、清理缓存与归属临时文件（插件卸载用）。 / Close all tile archives: revoke all tokens, close all handles, purge caches/owned temps (plugin unload). */
export async function closeAllTiles(): Promise<void> {
  for (const rec of [...archivesById.values()]) disposeRecord(rec)
  // 等所有异步关闭完成（PMTiles FileHandle）/ Await all async closes (PMTiles FileHandle)
  while (pendingCloses.size > 0) {
    await Promise.all([...pendingCloses])
  }
}

/** 测试/诊断：归档管理器当前状态（不含敏感内容）。 / Tests/diagnostics: archive manager state (no secrets). */
export interface TileArchiveDebugState {
  tokens: string[]
  records: Array<{
    archiveId: string
    provider: TileProvider
    sourcePath: string
    handleOpen: boolean
    layerIds: string[]
    negativeEntries: number
    cachedEntries: number
  }>
  openHandles: number
  pendingCloses: number
  lruBytes: number
  lruEntries: number
}

export function getTileArchiveDebugState(): TileArchiveDebugState {
  const records: TileArchiveDebugState['records'] = []
  for (const rec of archivesById.values()) {
    records.push({
      archiveId: rec.archiveId,
      provider: rec.provider,
      sourcePath: rec.sourcePath,
      handleOpen: Boolean(rec.handle && !rec.handle.closed),
      layerIds: [...rec.layerIds],
      negativeEntries: rec.negative.size,
      cachedEntries: rec.cacheKeys.size,
    })
  }
  return {
    tokens: [...archivesByToken.keys()],
    records,
    openHandles: openHandlesCount(),
    pendingCloses: pendingCloses.size,
    lruBytes: tileLruBytes,
    lruEntries: tileLru.size,
  }
}

/** 测试专用：同步清空全部归档状态（不作为生产 API）。 / Test-only: synchronously clear all archive state. */
export async function __resetTileArchivesForTests(): Promise<void> {
  await closeAllTiles()
  tileLru.clear()
  tileLruBytes = 0
}
