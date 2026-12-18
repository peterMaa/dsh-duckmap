/**
 * 可查询在线地图服务（WFS / OGC API Features / ArcGIS FeatureServer / WMS 点查）：
 * - 探测与添加（重新抓取元数据，不信任客户端字段）
 * - 视口 BBOX 抓取 → 临时 GeoJSON 落盘 → session TEMP TABLE 原子替换（事务内 RENAME）
 * - single-flight、会话并发加载上限、15 分钟 TTL 软过期、视口变化提示、LRU 淘汰
 * - 查询前按引用关系自动加载未加载服务（需要 viewport.bbox）
 */
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { quoteIdent } from '../duckdb/geometry.js'
import { allocateSqlName, releaseSqlName } from './naming.js'
import { StudioError } from './errors.js'
import type {
  CatalogServiceItem,
  FetchedFeatures,
  ProbeLayer,
  ProbeResult,
  SqlOnlineService,
  SqlServiceField,
  SqlServiceKind,
  StudioFetchFn,
  StudioSession,
  StudioViewport,
  StudioWmsQueryBody,
  StudioWmsQueryResponse,
} from './types.js'
import { validateBbox, normalizeServiceUrl } from './adapters/common.js'
import { probeWfs, describeWfsLayer, wfsFetchFeatures } from './adapters/wfs.js'
import { probeOgc, probeOgcLayer, describeOgcCollection, ogcFetchFeatures, ogcCollectionsUrlOf } from './adapters/ogc-features.js'
import { parseArcgisUrl, arcgisLayerUrl, probeArcgis, describeArcgisLayer, arcgisFetchFeatures } from './adapters/arcgis.js'
import { probeWms, wmsQuery } from './adapters/wms.js'
import {
  STUDIO_MAX_SERVICE_CACHES,
  STUDIO_MAX_SERVICE_CACHE_ROWS,
  STUDIO_MAX_SERVICES,
  STUDIO_SERVICE_LOAD_DEADLINE_MS,
  STUDIO_SERVICE_MAX_PAGE_SIZE,
  STUDIO_SERVICE_TTL_MS,
  STUDIO_SERVICE_DEFAULT_ROW_CAP,
  STUDIO_SERVICE_REQUEST_TIMEOUT_MS,
  STUDIO_MAX_CONCURRENT_SERVICE_LOADS,
} from './limits.js'

export interface ServiceRuntimeDeps {
  fetch: StudioFetchFn
  now: () => number
  ensureSpatial: () => Promise<boolean>
}

const VALID_KINDS: SqlServiceKind[] = ['wfs', 'ogc-api-features', 'arcgis-featureserver', 'wms']

function adapterCtx(deps: ServiceRuntimeDeps): { fetch: StudioFetchFn; now: () => number } {
  return { fetch: deps.fetch, now: deps.now }
}

function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

function clampRowCap(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return STUDIO_SERVICE_DEFAULT_ROW_CAP
  const n = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(n)) return STUDIO_SERVICE_DEFAULT_ROW_CAP
  return Math.max(100, Math.min(STUDIO_SERVICE_DEFAULT_ROW_CAP * 5, Math.floor(n)))
}

function isServiceKind(kind: unknown): kind is SqlServiceKind {
  return typeof kind === 'string' && (VALID_KINDS as string[]).includes(kind)
}

// ---------------------------------------------------------------------------
// 探测
// ---------------------------------------------------------------------------

export interface ProbeServiceInput {
  url: string
  kind?: string
  version?: string
}

/** 探测在线服务协议与图层列表（自动探测时按 URL 特征排序并依次尝试）。 */
export async function probeService(deps: ServiceRuntimeDeps, input: ProbeServiceInput): Promise<ProbeResult> {
  const url = normalizeServiceUrl(input.url)
  const ctx = adapterCtx(deps)
  const requestedKind = input.kind && input.kind !== 'auto' ? input.kind : undefined
  if (requestedKind !== undefined && !isServiceKind(requestedKind)) {
    throw new StudioError('PROTOCOL_UNSUPPORTED', `不支持的协议类型：${String(requestedKind)}`, 400)
  }
  const version = typeof input.version === 'string' && input.version.trim() ? input.version.trim() : undefined

  if (requestedKind) {
    const result = await probeByKind(ctx, requestedKind, url, version)
    if (!result) throw new StudioError('PROTOCOL_UNSUPPORTED', `未识别到 ${requestedKind} 服务`, 400)
    return result
  }

  const isArcgisUrl = parseArcgisUrl(url) !== null
  const order: SqlServiceKind[] = isArcgisUrl
    ? ['arcgis-featureserver', 'ogc-api-features', 'wms']
    : ['wfs', 'ogc-api-features', 'wms']
  let firstError: unknown = null
  for (const kind of order) {
    try {
      const result = await probeByKind(ctx, kind, url, version)
      if (result) return result
    } catch (err) {
      if (err instanceof StudioError && (err.code === 'SSRF_BLOCKED' || err.code === 'INVALID_URL' || err.code === 'SERVICE_TIMEOUT')) {
        throw err
      }
      if (!firstError) firstError = err
    }
  }
  if (firstError instanceof StudioError && firstError.code === 'PROBE_FAILED') throw firstError
  throw new StudioError('PROTOCOL_UNSUPPORTED', '未识别到受支持的在线地图服务协议（WFS / OGC API Features / ArcGIS FeatureServer / WMS）', 400)
}

async function probeByKind(
  ctx: { fetch: StudioFetchFn; now: () => number },
  kind: SqlServiceKind,
  url: string,
  version?: string,
): Promise<ProbeResult | null> {
  switch (kind) {
    case 'wfs':
      return probeWfs(ctx, url, { ...(version ? { version } : {}), timeoutMs: 8000 })
    case 'ogc-api-features':
      return probeOgc(ctx, url, { timeoutMs: 8000 })
    case 'arcgis-featureserver':
      return probeArcgis(ctx, url, { timeoutMs: 8000 })
    case 'wms':
      return probeWms(ctx, url, { ...(version ? { version } : {}), timeoutMs: 8000 })
  }
}

// ---------------------------------------------------------------------------
// 添加 / 删除
// ---------------------------------------------------------------------------

export interface AddServiceInput {
  url: string
  kind: string
  layerId: string
  name?: string
  rowCap?: number
  version?: string
}

function findProbeLayer(probe: ProbeResult, layerId: string): ProbeLayer | undefined {
  const exact = probe.layers.find((l) => l.id === layerId)
  if (exact) return exact
  const lower = layerId.toLowerCase()
  return probe.layers.find((l) => l.id.toLowerCase() === lower)
}

export async function addService(
  session: StudioSession,
  deps: ServiceRuntimeDeps,
  input: AddServiceInput,
): Promise<SqlOnlineService> {
  const url = normalizeServiceUrl(input.url)
  if (!isServiceKind(input.kind)) {
    throw new StudioError('PROTOCOL_UNSUPPORTED', `不支持的协议类型：${String(input.kind)}`, 400)
  }
  const kind = input.kind
  const layerId = typeof input.layerId === 'string' ? input.layerId.trim() : ''
  if (!layerId || layerId.length > 512) {
    throw new StudioError('SERVICE_UNSUPPORTED', '缺少有效的 layerId', 400)
  }
  if (session.services.size >= STUDIO_MAX_SERVICES) {
    throw new StudioError('SERVICE_LIMIT_REACHED', `每个会话最多添加 ${STUDIO_MAX_SERVICES} 个在线服务`, 409)
  }
  const ctx = adapterCtx(deps)
  const versionInput = typeof input.version === 'string' && input.version.trim() ? input.version.trim() : undefined
  const rowCap = clampRowCap(input.rowCap)

  let version: string | undefined
  let layerName: string | undefined
  let layerTitle = layerId
  let fields: SqlServiceField[] = []
  let geometryField: string | undefined
  let crs = 'EPSG:4326'
  let sqlBase = layerId
  let wmsOnly = false
  let wms: SqlOnlineService['wms'] | undefined
  let features: SqlOnlineService['features'] | undefined
  let meta: SqlOnlineService['meta'] | undefined
  let wfsPref: SqlOnlineService['wfs'] | undefined
  let collectionsUrl: string | undefined

  if (kind === 'wfs') {
    const probe = await probeWfs(ctx, url, { ...(versionInput ? { version: versionInput } : {}), timeoutMs: 8000 })
    if (!probe) throw new StudioError('SERVICE_UNSUPPORTED', '该地址不是有效的 WFS 服务', 400)
    const layer = findProbeLayer(probe, layerId)
    if (!layer) throw new StudioError('SERVICE_UNSUPPORTED', `服务中不存在图层「${layerId}」`, 400)
    version = probe.version || versionInput || '2.0.0'
    layerName = layer.id
    layerTitle = layer.title || layer.id
    sqlBase = layer.title || layer.id
    const desc = await describeWfsLayer(ctx, { url, version, layerId, timeoutMs: STUDIO_SERVICE_REQUEST_TIMEOUT_MS })
    fields = desc.fields
    geometryField = desc.geometryField
    const formats = layer.formats ?? []
    wfsPref = { formats, ...(formats.length > 0 ? { outputFormat: formats.find((f) => /json/i.test(f)) } : {}), useGml: false, axisFallback: false, crs: 'CRS84' }
    features = {
      supported: true,
      ...(layer.geometryType ? { geometryType: layer.geometryType } : {}),
      ...(formats.length > 0 ? { formats } : {}),
    }
    crs = layer.crs || 'EPSG:4326'
  } else if (kind === 'ogc-api-features') {
    const info = await probeOgcLayer(ctx, url, layerId, { timeoutMs: 8000 })
    collectionsUrl = info.collectionsUrl
    layerTitle = info.title || layerId
    sqlBase = info.title || layerId
    crs = info.crs
    const desc = await describeOgcCollection(ctx, {
      collectionsUrl: info.collectionsUrl,
      layerId,
      timeoutMs: STUDIO_SERVICE_REQUEST_TIMEOUT_MS,
    })
    fields = desc.fields
    version = versionInput
    features = { supported: true, formats: ['geojson'] }
  } else if (kind === 'arcgis-featureserver') {
    const info = parseArcgisUrl(url)
    if (!info) throw new StudioError('SERVICE_UNSUPPORTED', 'URL 路径不含 /FeatureServer', 400)
    let layerUrl: string
    let effectiveLayerId = layerId
    if (info.layerIdFromUrl && info.layerIdFromUrl === layerId) {
      layerUrl = url
    } else {
      layerUrl = arcgisLayerUrl(info.serviceUrl, layerId)
      effectiveLayerId = layerId
    }
    const layerMeta = await describeArcgisLayer(ctx, { layerUrl, timeoutMs: STUDIO_SERVICE_REQUEST_TIMEOUT_MS })
    fields = layerMeta.fields
    layerName = effectiveLayerId
    layerTitle = layerMeta.name || effectiveLayerId
    sqlBase = layerMeta.name || effectiveLayerId
    geometryField = 'geom'
    crs = 'EPSG:4326'
    const formats = (layerMeta.supportedQueryFormats ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    meta = {
      layerUrl,
      ...(layerMeta.objectIdField ? { objectIdField: layerMeta.objectIdField } : {}),
      ...(layerMeta.maxRecordCount !== undefined ? { maxRecordCount: layerMeta.maxRecordCount } : {}),
      ...(layerMeta.supportedQueryFormats ? { supportedQueryFormats: layerMeta.supportedQueryFormats } : {}),
      ...(layerMeta.capabilities ? { capabilities: layerMeta.capabilities } : {}),
      ...(layerMeta.geometryType ? { geometryType: layerMeta.geometryType } : {}),
    }
    features = {
      supported: true,
      ...(layerMeta.geometryType ? { geometryType: layerMeta.geometryType } : {}),
      ...(formats.length > 0 ? { formats } : {}),
    }
    version = versionInput
  } else {
    // WMS：仅点查
    const probe = await probeWms(ctx, url, { ...(versionInput ? { version: versionInput } : {}), timeoutMs: 8000 })
    if (!probe) throw new StudioError('SERVICE_UNSUPPORTED', '该地址不是有效的 WMS 服务', 400)
    const layer = findProbeLayer(probe, layerId)
    if (!layer) throw new StudioError('SERVICE_UNSUPPORTED', `服务中不存在图层「${layerId}」`, 400)
    if (!layer.wms?.queryable) {
      throw new StudioError('SERVICE_UNSUPPORTED', `WMS 图层「${layerTitle}」未声明 queryable=1，不支持点查`, 400)
    }
    version = probe.version || versionInput || '1.3.0'
    layerName = layer.id
    layerTitle = layer.title || layer.id
    sqlBase = layer.title || layer.id
    wmsOnly = true
    wms = layer.wms
    crs = 'EPSG:3857'
    features = { supported: false }
  }

  const displayName = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 128) : undefined
  const name = displayName || layerTitle || layerId
  const sqlName = allocateSqlName(session.usedNames, displayName || sqlBase || layerName || layerId, 'svc')
  const now = deps.now()
  const service: SqlOnlineService = {
    id: `s${++session.serviceSeq}`,
    kind,
    name,
    url,
    ...(version ? { version } : {}),
    layerId,
    ...(layerName ? { layerName } : {}),
    ...(geometryField ? { geometryField } : {}),
    crs,
    fields,
    rowCap,
    ...(wmsOnly ? { wmsOnly: true } : {}),
    ...(wms ? { wms } : {}),
    sqlName,
    createdAt: now,
    ...(features ? { features } : {}),
    ...(meta ? { meta } : {}),
    ...(wfsPref ? { wfs: wfsPref } : {}),
    ...(collectionsUrl ? { collectionsUrl } : {}),
  }
  session.services.set(service.id, service)
  return service
}

export async function removeService(
  session: StudioSession,
  deps: Pick<ServiceRuntimeDeps, 'now'>,
  serviceId: string,
): Promise<boolean> {
  const svc = session.services.get(serviceId)
  if (!svc) throw new StudioError('SERVICE_NOT_FOUND', '在线服务不存在', 404)
  session.services.delete(serviceId)
  if (!svc.wmsOnly && svc.cache) {
    try {
      await session.conn.execInternal(`DROP TABLE IF EXISTS ${quoteIdent(svc.sqlName)}`)
    } catch {
      /* 连接已关闭等：忽略 */
    }
  }
  releaseSqlName(session.usedNames, svc.sqlName)
  void deps
  return true
}

// ---------------------------------------------------------------------------
// Catalog 投影
// ---------------------------------------------------------------------------

export function serviceToCatalogItem(svc: SqlOnlineService, now: number, loading = false): CatalogServiceItem {
  const cache = svc.cache
  const ttlExpired = cache ? now - cache.loadedAt > STUDIO_SERVICE_TTL_MS : false
  const staleByViewport = cache?.staleByViewport === true
  const stale = !!(cache && (cache.stale || ttlExpired || staleByViewport))
  let status: CatalogServiceItem['status']
  if (loading) status = 'loading'
  else if (cache) status = 'loaded'
  else if (svc.lastError) status = 'error'
  else status = 'not_loaded'
  const tags: string[] = []
  switch (svc.kind) {
    case 'wfs':
      tags.push('WFS')
      break
    case 'ogc-api-features':
      tags.push('OGC API')
      break
    case 'arcgis-featureserver':
      tags.push('ArcGIS')
      break
    case 'wms':
      tags.push('WMS 点查')
      break
  }
  if (svc.wmsOnly) tags.push('仅点查')
  else if (status === 'loaded') tags.push('已加载')
  else if (status === 'loading') tags.push('加载中')
  else if (status === 'error') tags.push('加载失败')
  else tags.push('未加载')
  if (stale) tags.push('可能过期')
  if (staleByViewport) tags.push('视口已变化')

  return {
    id: svc.id,
    kind: svc.kind,
    name: svc.name,
    url: svc.url,
    layerId: svc.layerId,
    sqlName: svc.sqlName,
    rowCap: svc.rowCap,
    status,
    wmsOnly: !!svc.wmsOnly,
    fields: svc.fields.map((f) => ({
      name: f.name,
      type: f.type,
      role: svc.geometryField && f.name === svc.geometryField ? 'geometry' : undefined,
    })),
    ...(svc.geometryField ? { geometryField: svc.geometryField } : {}),
    crs: svc.crs,
    ...(svc.version ? { version: svc.version } : {}),
    ...(cache
      ? {
          cache: {
            loadedAt: cache.loadedAt,
            loadedBbox: cache.loadedBbox,
            rowCount: cache.rowCount,
            truncated: cache.truncated,
            ...(cache.truncatedReason ? { truncatedReason: cache.truncatedReason } : {}),
            ...(cache.sourceMatched !== undefined ? { sourceMatched: cache.sourceMatched } : {}),
            stale,
            staleByViewport,
          },
        }
      : {}),
    ...(svc.features ? { features: svc.features } : {}),
    ...(svc.lastError ? { lastError: svc.lastError } : {}),
    spatial: !svc.wmsOnly,
    tags,
  }
}

export function listServiceCatalogItems(session: StudioSession, now: number): CatalogServiceItem[] {
  const items: CatalogServiceItem[] = []
  for (const svc of session.services.values()) {
    items.push(serviceToCatalogItem(svc, now, session.loadingServices.has(svc.id)))
  }
  return items
}

// ---------------------------------------------------------------------------
// 视口加载与缓存管理
// ---------------------------------------------------------------------------

function bboxContains(outer: [number, number, number, number], inner: [number, number, number, number]): boolean {
  const eps = 1e-9
  return (
    outer[0] <= inner[0] + eps &&
    outer[1] <= inner[1] + eps &&
    outer[2] >= inner[2] - eps &&
    outer[3] >= inner[3] - eps
  )
}

let loadStageSeq = 0
let loadFileSeq = 0

function safeProps(props: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined) out[k] = null
    else if (typeof v === 'bigint') out[k] = v.toString()
    else if (v !== null && typeof v === 'object') {
      try {
        out[k] = JSON.stringify(v)
      } catch {
        out[k] = String(v)
      }
    } else out[k] = v
  }
  return out
}

function duckTypeForHint(type: string): string {
  const t = type.toUpperCase()
  if (/^(BIGINT|INTEGER|DOUBLE|BOOLEAN|TIMESTAMP|VARCHAR|DATE|SMALLINT|TINYINT)/.test(t)) return t.split('(')[0]!
  if (/^(INT|NUMERIC|DECIMAL)/.test(t)) return 'BIGINT'
  if (/^(FLOAT|REAL)/.test(t)) return 'DOUBLE'
  if (/^(BOOL)/.test(t)) return 'BOOLEAN'
  if (t === 'GEOMETRY') return 'VARCHAR'
  return 'VARCHAR'
}

async function describeTempRelation(session: StudioSession, name: string): Promise<Array<{ name: string; type: string }>> {
  const res = await session.conn.queryInternal(`DESCRIBE ${quoteIdent(name)}`, { maxRows: 2000 })
  return res.rows.map((r) => ({ name: String(r[0] ?? ''), type: String(r[1] ?? '') }))
}

async function fetchServiceFeatures(
  session: StudioSession,
  deps: ServiceRuntimeDeps,
  svc: SqlOnlineService,
  bbox: [number, number, number, number],
  deadline: number,
): Promise<FetchedFeatures> {
  const ctx = adapterCtx(deps)
  if (svc.kind === 'wfs') {
    const res = await wfsFetchFeatures(ctx, {
      url: svc.url,
      ...(svc.version ? { version: svc.version } : {}),
      layerId: svc.layerId,
      ...(svc.wfs?.formats ? { formats: svc.wfs.formats } : {}),
      ...(svc.wfs?.outputFormat ? { outputFormat: svc.wfs.outputFormat } : {}),
      ...(svc.wfs?.useGml ? { useGml: svc.wfs.useGml } : {}),
      ...(svc.wfs?.axisFallback ? { axisFallback: svc.wfs.axisFallback } : {}),
      rowCap: svc.rowCap,
      bbox,
      deadline,
    })
    if (!svc.wfs) svc.wfs = {}
    if (res.outputFormat) svc.wfs.outputFormat = res.outputFormat
    svc.wfs.useGml = !!res.useGml
    svc.wfs.axisFallback = !!res.axisFallback
    if (res.serviceCrs) svc.wfs.crs = res.serviceCrs
    return res
  }
  if (svc.kind === 'ogc-api-features') {
    return ogcFetchFeatures(ctx, {
      collectionsUrl: svc.collectionsUrl ?? ogcCollectionsUrlOf(svc.url),
      layerId: svc.layerId,
      rowCap: svc.rowCap,
      bbox,
      deadline,
      fieldsHint: svc.fields,
      timeoutMs: STUDIO_SERVICE_REQUEST_TIMEOUT_MS,
    })
  }
  if (svc.kind === 'arcgis-featureserver') {
    const info = parseArcgisUrl(svc.url)
    const layerUrl = svc.meta?.layerUrl ?? (info ? (info.layerIdFromUrl ? svc.url : arcgisLayerUrl(info.serviceUrl, svc.layerId)) : svc.url)
    return arcgisFetchFeatures(ctx, {
      layerUrl,
      rowCap: svc.rowCap,
      bbox,
      deadline,
      fieldsHint: svc.fields,
      ...(svc.meta
        ? {
            meta: {
              ...(svc.meta.objectIdField ? { objectIdField: svc.meta.objectIdField } : {}),
              ...(svc.meta.maxRecordCount !== undefined ? { maxRecordCount: svc.meta.maxRecordCount } : {}),
              ...(svc.meta.supportedQueryFormats ? { supportedQueryFormats: svc.meta.supportedQueryFormats } : {}),
              ...(svc.meta.capabilities ? { capabilities: svc.meta.capabilities } : {}),
              ...(svc.meta.geometryType ? { geometryType: svc.meta.geometryType } : {}),
            },
          }
        : {}),
      timeoutMs: STUDIO_SERVICE_REQUEST_TIMEOUT_MS,
    })
  }
  throw new StudioError('SERVICE_UNSUPPORTED', 'WMS 服务不支持全表加载，仅支持点查', 400)
}

async function evictServiceCaches(session: StudioSession, keepServiceId: string): Promise<void> {
  for (let guard = 0; guard < 64; guard++) {
    const loaded = [...session.services.values()].filter((s) => !s.wmsOnly && s.cache)
    const totalRows = loaded.reduce((sum, s) => sum + (s.cache?.rowCount ?? 0), 0)
    if (loaded.length <= STUDIO_MAX_SERVICE_CACHES && totalRows <= STUDIO_MAX_SERVICE_CACHE_ROWS) break
    const candidates = loaded.filter((s) => s.id !== keepServiceId)
    const pool = candidates.length > 0 ? candidates : loaded
    if (pool.length <= 1 && loaded.length <= 1) break
    pool.sort((a, b) => {
      const ta = a.cache?.lastUsedAt ?? a.cache?.loadedAt ?? 0
      const tb = b.cache?.lastUsedAt ?? b.cache?.loadedAt ?? 0
      return ta - tb
    })
    const victim = pool[0]!
    if (victim.id === keepServiceId) break
    victim.cache = undefined
    try {
      await session.conn.execInternal(`DROP TABLE IF EXISTS ${quoteIdent(victim.sqlName)}`)
    } catch {
      /* 忽略淘汰清理失败 */
    }
  }
}

async function runLoadService(
  session: StudioSession,
  deps: ServiceRuntimeDeps,
  svc: SqlOnlineService,
  bbox: [number, number, number, number],
): Promise<SqlOnlineService> {
  if (!(await deps.ensureSpatial())) {
    throw new StudioError('SERVICE_UNSUPPORTED', 'DuckDB spatial 扩展不可用，无法加载空间服务', 400)
  }
  const deadline = deps.now() + STUDIO_SERVICE_LOAD_DEADLINE_MS
  let fetched: FetchedFeatures
  try {
    fetched = await fetchServiceFeatures(session, deps, svc, bbox, deadline)
  } catch (err) {
    const se = err instanceof StudioError ? err : new StudioError('SERVICE_PARSE_ERROR', `加载空间服务失败：${err instanceof Error ? err.message : String(err)}`, 400)
    svc.lastError = se.message
    throw se
  }
  if (session.services.get(svc.id) !== svc || session.disposed) {
    throw new StudioError('SERVICE_NOT_FOUND', '在线服务已移除', 404)
  }

  await fs.mkdir(session.tmpDir, { recursive: true })
  loadFileSeq += 1
  const stageName = `__studio_svc_stage_${svc.id}_${++loadStageSeq}`
  const filePath = join(session.tmpDir, `svc_${svc.id}_${Date.now()}_${loadFileSeq}.geojson`)
  let committed = false
  try {
    const propertiesFields = fetched.fields.filter((f) => !/^GEOMETRY/i.test(f.type))
    const fc = {
      type: 'FeatureCollection' as const,
      features: fetched.features.map((f) => ({
        type: 'Feature' as const,
        properties: safeProps(f.properties),
        geometry: f.geometry ?? null,
      })),
    }
    await fs.writeFile(filePath, JSON.stringify(fc), 'utf8')

    await session.conn.execInternal(`DROP TABLE IF EXISTS ${quoteIdent(stageName)}`)
    if (fetched.features.length > 0) {
      await session.conn.execInternal(
        `CREATE TEMP TABLE ${quoteIdent(stageName)} AS SELECT * FROM ST_Read(${sqlString(filePath)})`,
      )
    } else {
      const cols: string[] = ['"geom" GEOMETRY']
      const seen = new Set<string>(['geom'])
      for (const f of propertiesFields) {
        const n = f.name
        if (!n || seen.has(n.toLowerCase())) continue
        seen.add(n.toLowerCase())
        cols.push(`${quoteIdent(n)} ${duckTypeForHint(f.type)}`)
      }
      await session.conn.execInternal(`CREATE TEMP TABLE ${quoteIdent(stageName)} (${cols.join(', ')})`)
    }
    const desc = await describeTempRelation(session, stageName)
    await session.conn.execTransaction([
      `DROP TABLE IF EXISTS ${quoteIdent(svc.sqlName)}`,
      `ALTER TABLE ${quoteIdent(stageName)} RENAME TO ${quoteIdent(svc.sqlName)}`,
    ])
    committed = true
    const geomCol = desc.find((c) => /^GEOMETRY/i.test(c.type))?.name
    const geometryField = geomCol ?? svc.geometryField
    const nextFields: SqlServiceField[] = desc
      .filter((c) => !/^GEOMETRY/i.test(c.type) && c.name !== 'OGC_FID')
      .map((c) => ({ name: c.name, type: c.type }))
    if (nextFields.length > 0 || svc.fields.length === 0) svc.fields = nextFields
    if (geometryField) svc.geometryField = geometryField
    const rowCount = fetched.features.length
    const now = deps.now()
    const truncatedReason = fetched.truncatedReason
    svc.cache = {
      tableName: svc.sqlName,
      loadedAt: now,
      loadedBbox: [...bbox] as [number, number, number, number],
      rowCount,
      truncated: !!truncatedReason,
      ...(truncatedReason ? { truncatedReason } : {}),
      ...(fetched.serverMatched !== undefined ? { sourceMatched: fetched.serverMatched } : {}),
      stale: false,
      staleByViewport: false,
      lastUsedAt: now,
    }
    svc.lastError = undefined
    await evictServiceCaches(session, svc.id)
    return svc
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    svc.lastError = msg
    // 事务失败时旧表保留；清理可能残留的 staging 表
    try {
      await session.conn.execInternal(`DROP TABLE IF EXISTS ${quoteIdent(stageName)}`)
    } catch {
      /* ignore */
    }
    if (err instanceof StudioError) throw err
    throw new StudioError('SERVICE_PARSE_ERROR', `加载空间服务失败：${msg.slice(0, 300)}`, 400)
  } finally {
    if (!committed) {
      try {
        await fs.unlink(filePath)
      } catch {
        /* ignore */
      }
    } else {
      try {
        await fs.unlink(filePath)
      } catch {
        /* ignore */
      }
    }
  }
}

export interface LoadServiceOptions {
  bbox: unknown
  zoom?: number
}

/** 按视口加载/刷新服务缓存（single-flight；会话并发加载上限）。 */
export async function loadService(
  session: StudioSession,
  deps: ServiceRuntimeDeps,
  serviceId: string,
  opts: LoadServiceOptions,
): Promise<SqlOnlineService> {
  const svc = session.services.get(serviceId)
  if (!svc) throw new StudioError('SERVICE_NOT_FOUND', '在线服务不存在', 404)
  if (svc.wmsOnly) {
    throw new StudioError('SERVICE_UNSUPPORTED', 'WMS 服务仅支持 GetFeatureInfo 点查，不支持加载缓存表', 400)
  }
  const bbox = validateBbox(opts.bbox)
  const inflight = session.loadingServices.get(serviceId)
  if (inflight) return inflight
  if (session.activeLoads >= STUDIO_MAX_CONCURRENT_SERVICE_LOADS) {
    throw new StudioError('SERVICE_BUSY', `当前会话已有 ${STUDIO_MAX_CONCURRENT_SERVICE_LOADS} 个服务正在加载，请稍后重试`, 409)
  }
  session.activeLoads += 1
  const p = runLoadService(session, deps, svc, bbox).finally(() => {
    session.activeLoads = Math.max(0, session.activeLoads - 1)
    if (session.loadingServices.get(serviceId) === p) session.loadingServices.delete(serviceId)
  })
  session.loadingServices.set(serviceId, p)
  return p
}

/**
 * 查询前根据被引用的关系名自动加载未加载服务 / 标记视口变化。
 * - 无缓存且无 viewport.bbox → SERVICE_NOT_LOADED
 * - 有缓存但当前视口超出 loadedBbox → cache.staleByViewport = true（不阻断）
 */
export async function ensureServicesForQuery(
  session: StudioSession,
  deps: ServiceRuntimeDeps,
  relations: string[],
  viewport?: StudioViewport,
): Promise<void> {
  if (relations.length === 0) return
  const wanted = new Set(relations.map((r) => r.toLowerCase()))
  const now = deps.now()
  for (const svc of session.services.values()) {
    if (svc.wmsOnly) continue
    if (!wanted.has(svc.sqlName.toLowerCase())) continue
    svc.cache && (svc.cache.lastUsedAt = now)
    if (!svc.cache) {
      if (!viewport?.bbox) {
        throw new StudioError('SERVICE_NOT_LOADED', `服务「${svc.name}」尚未按当前视口加载，请先加载后重试`, 400)
      }
      await loadService(session, deps, svc.id, { bbox: viewport.bbox, ...(viewport.zoom !== undefined ? { zoom: viewport.zoom } : {}) })
    } else if (viewport?.bbox) {
      const vp = validateBbox(viewport.bbox)
      svc.cache.staleByViewport = !bboxContains(svc.cache.loadedBbox, vp)
    }
  }
}

export function findServiceBySqlName(session: StudioSession, sqlName: string): SqlOnlineService | undefined {
  const lower = sqlName.toLowerCase()
  for (const svc of session.services.values()) {
    if (svc.sqlName.toLowerCase() === lower) return svc
  }
  return undefined
}

export async function wmsQueryService(
  session: StudioSession,
  deps: ServiceRuntimeDeps,
  body: StudioWmsQueryBody,
): Promise<StudioWmsQueryResponse> {
  const serviceId = typeof body?.serviceId === 'string' ? body.serviceId : ''
  const svc = session.services.get(serviceId)
  if (!svc) throw new StudioError('SERVICE_NOT_FOUND', '在线服务不存在', 404)
  if (!svc.wmsOnly) throw new StudioError('SERVICE_NOT_QUERYABLE', '该服务不是 WMS 点查服务', 400)
  return wmsQuery(adapterCtx(deps), svc, body)
}

export function countMountedServiceCaches(session: StudioSession): number {
  let n = 0
  for (const svc of session.services.values()) if (svc.cache) n += 1
  return n
}

export { STUDIO_SERVICE_MAX_PAGE_SIZE }
