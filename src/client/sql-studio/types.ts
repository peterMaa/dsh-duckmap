/**
 * SQL Console 客户端类型（与服务端 HTTP 契约镜像）。
 * SQL Console client types (mirrors of the server HTTP contract).
 */
import type { Feature, FeatureCollection, Geometry } from 'geojson'
import type { WebgisT } from '../webgis-i18n.js'

export type StudioT = WebgisT

export type SqlServiceKind = 'wfs' | 'ogc-api-features' | 'arcgis-featureserver' | 'wms'

export interface ColumnMeta {
  name: string
  type: string
  role: 'geometry' | 'lon' | 'lat' | 'other'
  estimated?: boolean
}

export interface CatalogLayerItem {
  id: string
  name: string
  sqlName: string
  source: 'layer'
  mode: 'duckTable' | 'geojson'
  status: 'ready' | 'pending' | 'syncing' | 'error'
  error?: string
  featureCount?: number
  rowCount?: number
  columns: ColumnMeta[]
  geometryColumn?: string
  coordColumns?: { lon: string; lat: string }
  crs?: string
  hasDefinitionQuery?: boolean
  rev?: number
  tags: string[]
  spatial: boolean
}

export interface CatalogServiceItem {
  id: string
  kind: SqlServiceKind
  name: string
  url: string
  layerId: string
  sqlName: string
  rowCap: number
  status: 'not_loaded' | 'loading' | 'loaded' | 'error'
  wmsOnly: boolean
  fields: Array<{ name: string; type: string; role?: string }>
  geometryField?: string
  crs: string
  version?: string
  cache?: {
    loadedAt: number
    loadedBbox: [number, number, number, number]
    rowCount: number
    truncated: boolean
    truncatedReason?: string
    sourceMatched?: number
    stale: boolean
    staleByViewport?: boolean
  }
  features?: { supported: boolean; geometryType?: string; formats?: string[] }
  lastError?: string
  spatial: boolean
  tags: string[]
}

export interface CatalogExternalItem {
  id: string
  name: string
  sqlName: string
  source: 'external'
  fileKind: 'csv' | 'parquet' | 'geoparquet' | 'json' | 'ndjson' | 'xlsx' | 'duckdb-table'
  filePath: string
  sheet?: string
  duckdbSourceId?: string
  duckdbSchema?: string
  duckdbTable?: string
  mountRef: string
  status: 'ready' | 'error'
  error?: string
  rowCount?: number
  columns: ColumnMeta[]
  spatial: boolean
  tags: string[]
  warnings?: string[]
}

export interface CatalogAttachedTable {
  name: string
  schema: string
  sqlName: string
  columns: Array<{ name: string; type: string; role?: string }>
  spatial: boolean
}

export interface CatalogAttachedDatabase {
  id: string
  alias: string
  name: string
  kind: 'duckdb' | 'sqlite'
  filePath: string
  readOnly: true
  status: 'ready' | 'error'
  error?: string
  tables: CatalogAttachedTable[]
  createdAt: number
}

export interface AttachDatabaseResponse {
  ok: boolean
  database: CatalogAttachedDatabase
  databases: CatalogAttachedDatabase[]
  warnings?: string[]
}

export interface SaveDatabaseResponse {
  ok: boolean
  path: string
  tableCount: number
  viewCount: number
  bytes: number
  elapsedMs: number
  warnings?: string[]
}

export interface MemoryObjectItem {
  name: string
  kind: 'table' | 'view'
  estimatedRows?: number
  columnCount?: number
  columns?: ColumnMeta[]
  internal: boolean
  spatial?: boolean
  temp?: boolean
}

export interface StudioCatalog {
  apiVersion: 1
  sessionId: string
  capabilities: string[]
  engine: {
    running: boolean
    version?: string
    memoryUsage?: string
    memoryLimit?: string
    threads?: string
    memoryTableCount: number
  }
  layers: CatalogLayerItem[]
  services: CatalogServiceItem[]
  external: CatalogExternalItem[]
  databases?: CatalogAttachedDatabase[]
  memory: {
    stats: { memoryUsage?: string; memoryLimit?: string; tableCount: number; viewCount: number; internalCount: number }
    tables: MemoryObjectItem[]
    views: MemoryObjectItem[]
  }
  uiExtensions?: Array<{ id: string; slot: string; title: string; requiredCapability?: string }>
}

export interface StudioQueryColumn {
  name: string
  type: string
  isGeometry: boolean
  isNumeric: boolean
}

export type StudioJsonValue = string | number | boolean | null | StudioJsonValue[] | { [key: string]: StudioJsonValue }

export interface StudioQueryResponse {
  apiVersion: 1
  queryId: string
  clientQueryId?: string
  statementKind: string
  columns: StudioQueryColumn[]
  rows: StudioJsonValue[][]
  rowCount: number
  truncated: boolean
  truncatedReason?: 'maxRows' | 'byteLimit'
  elapsedMs: number
  warnings?: string[]
  referencedRelations?: string[]
}

export interface StudioProfileColumn {
  columnName: string
  columnType: string
  nullPercentage: number | null
  approxUnique: number | string | null
  min: StudioJsonValue
  max: StudioJsonValue
  avg: StudioJsonValue
  std: StudioJsonValue
  q25: StudioJsonValue
  q50: StudioJsonValue
  q75: StudioJsonValue
  count: number | string | null
}

export interface StudioProfileResponse {
  apiVersion: 1
  columns: StudioProfileColumn[]
  elapsedMs: number
}

export interface StudioStatusResponse {
  apiVersion: 1
  engine: {
    running: boolean
    version?: string
    memoryUsage?: string
    memoryLimit?: string
    threads?: string
    memoryTableCount: number
  }
  externalMountCount: number
  serviceCount: number
  mountedServiceCacheCount: number
  queryRunning: boolean
  queryId?: string
  clientQueryId?: string
}

export interface StudioViewport {
  bbox: [number, number, number, number]
  zoom?: number
  sizePx?: { width: number; height: number }
}

export interface FsBrowseEntry {
  name: string
  path: string
  kind: 'file' | 'dir'
  size?: number
  supported?: boolean
}

export interface FsListResponse {
  rootName?: string
  entries: FsBrowseEntry[]
  truncated?: boolean
  dir?: string
}

export interface ProbeLayer {
  id: string
  title: string
  queryable?: boolean
  crs?: string
  formats?: string[]
  geometryType?: string
  bbox?: [number, number, number, number]
  wms?: { queryable: boolean; crsList?: string[]; bbox?: [number, number, number, number] }
}

export interface ProbeResponse {
  kind: SqlServiceKind
  version?: string
  layers: ProbeLayer[]
  warnings?: string[]
}

export interface MountResultResponse {
  ok?: boolean
  layerId: string
  name: string
  featureCount: number
  bbox?: [number, number, number, number]
  geometrySource: 'geometry' | 'lonlat'
  truncated?: boolean
}

export interface WmsQueryResponse {
  serviceId: string
  kind: 'json' | 'text'
  features?: Array<{ properties: Record<string, unknown> }>
  text?: string
  truncated?: boolean
  wasHtml?: boolean
}

export interface MapViewportSnapshot {
  /** WGS84 经纬度视口 [w,s,e,n]（GCJ-02 底图已反算为 WGS84）。 */
  bboxWgs84: [number, number, number, number]
  /** 地图当前视口的 EPSG:3857 包络 [minx,miny,maxx,maxy]（供 WMS 点查）。 */
  bbox3857: [number, number, number, number]
  zoom: number
  sizePx: { width: number; height: number }
}

export interface WmsPickPayload {
  bbox3857: [number, number, number, number]
  width: number
  height: number
  pixel: { x: number; y: number }
}

/** MapView 注入给 SQL Console 的桥接接口。 / Bridge interface injected by MapView into SQL Console. */
export interface SqlStudioBridge {
  getViewport(): MapViewportSnapshot
  /** 在地图上高亮要素（WGS84 输入，内部处理 GCJ-02 转换）；可请求缩放到范围。 */
  highlight(featureCollection: FeatureCollection | null, opts?: { fit?: boolean; source?: string }): void
  /** 请求一次地图点击拾取（WMS 点查模式）。 */
  startWmsPick(onPick: (payload: WmsPickPayload) => void): void
  cancelWmsPick(): void
  /** 触发一次会话状态刷新（结果图层上图后回显）。 */
  refreshState(): void
  isGcj02(): boolean
}

export interface StudioOpenDocRequest {
  /** 工作区相对 POSIX 路径 */
  filePath: string
  kind: 'sql' | 'nb' | 'dash'
  focusCellId?: string
  focusCardId?: string
  /** 每次打开请求递增序号 */
  seq: number
}

export interface SqlStudioProps {
  sessionId?: string
  t: StudioT
  mode: 'half' | 'full'
  /** 最小化隐藏态（保留已挂载组件与标签/结果状态，不占用地图空间）。 */
  hidden?: boolean
  bridge: SqlStudioBridge
  heightPx?: number
  onHeightChange?: (px: number) => void
  onToggleFull?: () => void
  onMinimize?: () => void
  onClose: () => void
  initialQuery?: string
  /** 初始打开时定位/高亮的图层 sqlName（可选）。 */
  focusSqlName?: string
  /** 外部（停靠看板「在 SQL Console 编辑」等）请求打开工作区文档。 */
  openDocRequest?: StudioOpenDocRequest | null
  sessionCwd?: string
}

export interface StudioEventBus {
  on<T = unknown>(event: string, handler: (payload: T) => void): () => void
  off(event: string, handler: (payload: unknown) => void): void
  emit<T = unknown>(event: string, payload: T): void
}

export interface StudioDocSavedEvent {
  filePath: string
  mtimeMs?: number
  hash?: string
  source?: string
  doc?: unknown
}

export interface StudioDocRenamedEvent {
  oldPath: string
  newPath: string
  mtimeMs?: number
}

export interface StudioDocDeletedEvent {
  path: string
}

export interface StudioDocExternalChangedEvent {
  filePath: string
  mtimeMs?: number
}

/* ---- 工作区文件 HTTP 契约镜像 ---- */
export type FilesDocKind = 'sql' | 'nb' | 'dash'

export interface FilesValidationError {
  path: string
  code: string
  message: string
}

export interface FilesValidation {
  ok: boolean
  errors: FilesValidationError[]
}

export interface FilesMeta {
  path: string
  kind: FilesDocKind
  size: number
  mtimeMs: number
  hash?: string
  validation?: FilesValidation
}

export interface FilesListResponse {
  entries: FilesMeta[]
  truncated: boolean
  scannedAt: number
}

export interface FilesReadResponse {
  path: string
  kind: FilesDocKind
  content: string
  size: number
  mtimeMs: number
  hash: string
  validation: FilesValidation
}

export interface FilesWriteRequest {
  path: string
  content: string
  kind?: FilesDocKind
  expectedMtimeMs?: number | null
  expectedHash?: string
  createDirs?: boolean
}

export interface FilesWriteResponse {
  path: string
  kind: FilesDocKind
  size: number
  mtimeMs: number
  hash: string
  created: boolean
  warnings?: string[]
}

export interface FilesRenameRequest {
  from: string
  to: string
  expectedMtimeMs?: number
  overwrite?: boolean
  createDirs?: boolean
}

export interface FilesRenameResponse {
  from: string
  to: string
  meta: FilesMeta
  panesUpdated?: number
}

export interface FilesDeleteRequest {
  path: string
  expectedMtimeMs?: number
}

export interface FilesDeleteResponse {
  ok: boolean
  path: string
  panesRemoved?: number
}

export interface FilesStatEntry {
  path: string
  exists: boolean
  kind?: FilesDocKind
  size?: number
  mtimeMs?: number
  error?: string
}

export interface FilesStatResponse {
  stats: FilesStatEntry[]
  checkedAt: number
}

export interface OpenHtmlPaneResponse {
  ok: boolean
  pane: {
    id: string
    title: string
    url: string
    mediaKind?: 'html' | 'image' | 'video' | 'dash'
    sourcePath?: string
    sourceMtimeMs?: number
    createdAt: number
  }
  existed?: boolean
  panes: Array<{
    id: string
    title: string
    url: string
    mediaKind?: 'html' | 'image' | 'video' | 'dash'
    sourcePath?: string
    sourceMtimeMs?: number
    createdAt: number
  }>
  focusId?: string | null
  seq?: number
  htmlPanesSeq?: number
  message?: string
}

export interface ResultSetState {
  queryId: string
  sql: string
  columns: StudioQueryColumn[]
  rows: StudioJsonValue[][]
  rowCount: number
  truncated: boolean
  truncatedReason?: 'maxRows' | 'byteLimit'
  elapsedMs: number
  statementKind: string
  warnings?: string[]
}

export type StudioFeature = Feature<Geometry | null>
