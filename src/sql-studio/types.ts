/**
 * SQL Console 服务端内部类型与 HTTP 契约镜像。
 * SQL Console host-side internal types and HTTP contract mirrors.
 */
import type { Feature, FeatureCollection, Geometry } from 'geojson'
import type { ResolvedWorkDir } from '../host-workdir.js'

export type SqlServiceKind = 'wfs' | 'ogc-api-features' | 'arcgis-featureserver' | 'wms'

export interface SqlServiceField {
  name: string
  /** DuckDB 化后的类型提示。 / DuckDB-normalized type hint. */
  type: string
  /** 服务原始字段类型。 / Original service field type. */
  sourceType?: string
}

export interface ColumnMeta {
  name: string
  type: string
  role: 'geometry' | 'lon' | 'lat' | 'other'
  estimated?: boolean
}

export interface SqlOnlineServiceCache {
  tableName: string
  loadedAt: number
  loadedBbox: [number, number, number, number]
  rowCount: number
  truncated: boolean
  truncatedReason?: 'rowCap' | 'timeout' | 'pagingUnsupported' | 'byteLimit' | 'error'
  sourceMatched?: number
  stale?: boolean
  staleByViewport?: boolean
  lastUsedAt?: number
}

export interface SqlOnlineService {
  id: string
  kind: SqlServiceKind
  name: string
  url: string
  version?: string
  layerId: string
  layerName?: string
  geometryField?: string
  crs: string
  fields: SqlServiceField[]
  rowCap: number
  wmsOnly?: boolean
  wms?: { queryable: boolean; crsList?: string[]; bbox?: [number, number, number, number] }
  sqlName: string
  cache?: SqlOnlineServiceCache
  lastError?: string
  createdAt: number
  /** 内部探测摘要（用于列表展示与能力判断）。 / Internal probe summary (for list rendering & capability checks). */
  features?: { supported: boolean; geometryType?: string; formats?: string[] }
  /** ArcGIS 服务级元数据（查询用）。 / ArcGIS layer-level metadata (for querying). */
  meta?: {
    objectIdField?: string
    maxRecordCount?: number
    supportedQueryFormats?: string
    capabilities?: string
    layerUrl?: string
    geometryType?: string
  }
  /** WFS 输出格式偏好 / 分页能力（运行时更新）。 / WFS output format preference / paging capability (updated at runtime). */
  wfs?: {
    formats?: string[]
    outputFormat?: string
    useGml?: boolean
    axisFallback?: boolean
    crs?: string
  }
  /** OGC collections URL。 / OGC collections URL. */
  collectionsUrl?: string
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
  columns: ColumnMeta[]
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
  persisted?: boolean
}

export interface StudioAttachedDatabaseEntry {
  id: string
  alias: string
  name: string
  kind: 'duckdb' | 'sqlite'
  filePath: string
  realPath: string
  readOnly: true
  status: 'ready' | 'error'
  error?: string
  tables: CatalogAttachedTable[]
  createdAt: number
}

export interface StudioSaveDatabaseResult {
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
  /** 客户端自带的关联 id（用于跨取消/排队竞态匹配）。 / Client-supplied correlation id (for cancel/queue race matching). */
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

export interface StudioLayerView {
  layerId: string
  sqlName: string
  mode: 'duckTable' | 'geojson'
  sourceTable?: string
  rev: number
  featureCount: number
  status: 'pending' | 'syncing' | 'ready' | 'error'
  error?: string
  columns?: ColumnMeta[]
  geometryColumn?: string
  coordColumns?: { lon: string; lat: string }
  rowCount?: number
  viewCreated?: boolean
  /** 该图层是否已有待重建的 TEMP VIEW（duckTable rev 变化等）。 / Whether the TEMP VIEW needs rebuild. */
  viewDirty?: boolean
}

export interface StudioMountEntry {
  id: string
  sqlName: string
  objectKind: 'view' | 'table'
  item: CatalogExternalItem
  /** `.duckdb` 挂载关联的 attach 引用键与别名。 / Attach reference key and alias for `.duckdb` mounts. */
  attachAlias?: string
  attachPath?: string
  createdAt: number
  warnings?: string[]
}

export interface StudioSession {
  id: string
  conn: import('./session-conn.js').SessionConn
  tmpDir: string
  layerViews: Map<string, StudioLayerView>
  mounts: Map<string, StudioMountEntry>
  databases: Map<string, StudioAttachedDatabaseEntry>
  databasesRestoredFor?: string
  services: Map<string, SqlOnlineService>
  serviceSeq: number
  mountSeq: number
  mountsLoadedFromAttach?: Map<string, string>
  usedNames: Set<string>
  pinnedTables: Set<string>
  lastUsedAt: number
  disposed: boolean
  loadingServices: Map<string, Promise<SqlOnlineService>>
  activeLoads: number
  createdAt: number
}

/** 适配器统一产出结构。 / Unified structure produced by service adapters. */
export interface FetchedFeatures {
  fields: SqlServiceField[]
  features: Array<{ properties: Record<string, unknown>; geometry: Geometry | null }>
  totalReturned: number
  serverMatched?: number
  truncatedReason?: 'rowCap' | 'timeout' | 'pagingUnsupported' | 'byteLimit'
  pagesFetched: number
  warnings?: string[]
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

export interface ProbeResult {
  kind: SqlServiceKind
  version?: string
  layers: ProbeLayer[]
  warnings?: string[]
  collectionsUrl?: string
}

export interface StudioServiceDeps {
  engine: import('../duckdb/engine.js').DuckDbEngine
  fetch: StudioFetchFn
  now: () => number
  tmpDirFor: (session: StudioSession) => string
  ensureSpatial: () => Promise<boolean>
}

export interface StudioFetchResult {
  buffer: Buffer
  contentType: string
  finalUrl: string
  status?: number
}

export interface StudioFetchOptions {
  maxBytes: number
  timeoutMs?: number
  rejectHtml?: boolean
  allowedContentTypes?: string[]
  method?: 'GET' | 'POST'
  body?: string
}

export type StudioFetchFn = (url: string, opts: StudioFetchOptions) => Promise<StudioFetchResult>

/** 管理器宿主依赖注入（便于单测与去 DSH 耦合）。 / Manager host dependencies (for unit tests & DSH decoupling). */
export interface SqlStudioHostDeps {
  engine: import('../duckdb/engine.js').DuckDbEngine
  /** 取会话地图状态。 / Resolve session map state. */
  stateFor: (sessionId: string) => import('../session-state.js').WebgisState
  /** 解析会话工作区目录。 / Resolve session workspace directory. */
  sessionWorkDir: (sessionId: string, clientCwdHint?: string) => Promise<ResolvedWorkDir | undefined>
  /** 可注入抓取实现（默认 fetchData）。 / Injectable fetch implementation (defaults to fetchData). */
  fetch?: StudioFetchFn
  /** 可注入时间源（测试用）。 / Injectable clock (tests). */
  now?: () => number
  /** 临时目录根（默认 os.tmpdir()/dsh-duckmap-duckdb/sql-studio）。 / Temp directory root. */
  tmpRoot?: string
  /** 附加数据库持久化文件；缺省时不持久化。 / Persisted attached-database registry file; persistence disabled when omitted. */
  databasesFile?: string
  /** 查询超时。 / Query timeout. */
  queryTimeoutMs?: number
  /** 结果字节预算。 / Result byte budget. */
  resultMaxBytes?: number
  /** 会话销毁后通知（插件外部钩子）。 / Post-dispose notification hook. */
  onSessionDisposed?: (sessionId: string) => void
}

export interface StudioGuardContext {
  /** 本会话允许引用的关系名（sqlName，大小写不敏感）。 / Allowed relation names for this session (case-insensitive). */
  allowedRelations: Iterable<string>
  /** 已附加只读数据库白名单：catalog(小写) → schema(小写) → 表名(小写) 列表。 / Attached read-only database whitelist. */
  allowedDatabases?: Record<string, Record<string, string[]>>
  /** 允许读取的文件根目录（realpath 后用于子树包含判断）。 / Allowed file roots (realpath'd subtree containment). */
  allowedPathRoots?: string[]
  /** 允许精确读取的文件绝对路径（realpath 后精确匹配）。 / Allowed exact file paths (realpath'd exact match). */
  allowedExactPaths?: string[]
  /** 相对路径解析基准（工作区根）。 / Base directory for resolving relative paths (workspace root). */
  workspaceRoot?: string
  /** 可注入 realpath（测试用）；返回 null 表示不存在/失败。 / Injectable realpath (tests); null means missing/failure. */
  realpath?: (p: string) => Promise<string | null>
  /** 可注入 `extractStatements` 二次校验（返回语句数）。 / Injectable `extractStatements` secondary check (returns statement count). */
  countStatements?: (sql: string) => Promise<number> | number
  maxSqlBytes?: number
  /** 附加扩展守卫（只能追加拒绝）。 / Extension guards (may only add rejections). */
  extraGuards?: Array<{ id: string; check: (sql: string, ctx: StudioGuardContext) => { ok: true } | { ok: false; code: string; message: string } }>
}

export interface StudioGuardResult {
  sql: string
  statementKind: 'select' | 'values' | 'with' | 'explain' | 'describe' | 'summarize' | 'show'
  relations: string[]
  filePaths: string[]
}

export interface StudioWmsQueryBody {
  serviceId: string
  mapViewport3857: [number, number, number, number]
  width: number
  height: number
  pixel: { x: number; y: number }
  infoFormat?: string
}

export interface StudioWmsQueryResponse {
  serviceId: string
  kind: 'json' | 'text'
  features?: Array<{ properties: Record<string, unknown> }>
  text?: string
  truncated?: boolean
  wasHtml?: boolean
}

export type StudioGeometryInput = Geometry | Feature | FeatureCollection

/** 工作文件类型（查询 .sql / 笔记本 .nb / 看板 .dash）。 / Studio document kinds (query .sql / notebook .nb / dashboard .dash). */
export type WorkspaceDocKind = 'sql' | 'nb' | 'dash'

export interface WorkspaceDocValidationError {
  path: string
  code: string
  message: string
}

export interface WorkspaceDocValidation {
  ok: boolean
  errors: WorkspaceDocValidationError[]
}

export interface WorkspaceDocMeta {
  path: string
  kind: WorkspaceDocKind
  size: number
  mtimeMs: number
  hash?: string
  validation?: WorkspaceDocValidation
}

export interface FilesListResponse {
  entries: WorkspaceDocMeta[]
  truncated: boolean
  scannedAt: number
}

export interface FilesReadResponse {
  path: string
  kind: WorkspaceDocKind
  content: string
  size: number
  mtimeMs: number
  hash: string
  validation: WorkspaceDocValidation
}

export interface FilesWriteResponse {
  path: string
  kind: WorkspaceDocKind
  size: number
  mtimeMs: number
  hash: string
  created: boolean
  warnings?: string[]
}

export interface FilesStatEntry {
  path: string
  exists: boolean
  kind?: WorkspaceDocKind
  size?: number
  mtimeMs?: number
  error?: string
}

export interface FilesStatResponse {
  stats: FilesStatEntry[]
  checkedAt: number
}
