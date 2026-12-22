/**
 * 路由拆分共享类型：RouteApi = apply() 闭包内分发给各域路由 handler 的共享对象。
 * 拆分自 src/index.ts：HTTP 路由改为表驱动分发后，各 routes-*.ts 只依赖本文件的
 * 类型/helper 与其它扁平模块（http-utils / dataset-load / ...），不再看到 apply 闭包细节。
 * Shared types for split routes: RouteApi is the shared context passed from apply() to domain route handlers.
 * Extracted from src/index.ts: with table-driven HTTP routing, routes-*.ts only depend on types/helpers here
 * and flat modules (http-utils / dataset-load / ...) without exposing apply() closure internals.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ServerResponse } from 'node:http'
import type { Config } from './index.js'
import type { DbManager } from './db-manager.js'
import type { GisLayer } from './geo-processing.js'
import type { PostgisConfig } from './postgis.js'
import type { AmapConfig } from './amap-config.js'
import type { TiandituConfig } from './tianditu-config.js'
import type { CartoConfig } from './carto-config.js'
import type { Tile3DConfig } from './tile3d-config.js'
import type { VisionConfig } from './vision-chain.js'
import type { WebgisState } from './session-state.js'
import type { CustomMapService } from './map-services-catalog.js'
import type { BasemapSchemesState } from './basemap-schemes.js'
import type { DataSourcesManager } from './datasources-manager.js'
import type { SqlStudioManager } from './sql-studio/manager.js'

/** 出图/导入/点选/导航的自增序号（路由与工具共用同一对象，保持原递增语义）。 / Monotonic sequence counters for export/import/pick/navigate (shared between routes and tools). */
export interface Seqs {
  pickSeq: number
  importSeq: number
  exportSeq: number
  navigateSeq: number
  basemapSeq: number
  referenceSeq: number
}

/** apply 闭包内路由 handler 需要的全部共享对象（能拿到同一组 api 字段即可）。 / All shared dependencies from the apply() closure required by route handlers. */
export interface RouteApi {
  ctx: Context
  config: Config
  /** 当前配置的默认底图瓦片模板 URL（等价于 config.baseTileUrl，供工程/底图序列化复用）。 / Configured default basemap tile template URL (equivalent to config.baseTileUrl, reused for project/basemap serialization). */
  baseTileUrl: string
  stateFor: (sessionId?: string) => WebgisState
  seqs: Seqs
  db: DbManager
  datasources: DataSourcesManager
  effectivePostgis: () => PostgisConfig
  effectiveVision: () => VisionConfig | null
  effectiveAmap: () => AmapConfig
  effectiveTianditu: () => TiandituConfig
  effectiveCarto: () => CartoConfig
  effectiveTile3D: () => Tile3DConfig
  /** GUI 3D Tiles 密钥配置（Cesium Ion / Google 3D Tiles）。 / GUI 3D Tiles key config (Cesium Ion / Google 3D Tiles). */
  tile3dCfg: { get: () => Tile3DConfig | null; set: (cfg: Tile3DConfig) => void }
  tile3dFile: string
  /** GUI 高德开放平台配置（内存态）：路由读写；effectiveAmap 读取同一变量。 / GUI AMap Open Platform config (in-memory): read/written by routes and read by effectiveAmap. */
  amapCfg: { get: () => AmapConfig | null; set: (cfg: AmapConfig) => void }
  amapFile: string
  /** 会话激活 GIS 窗口信号（会话 id → 自增序号；前端轮询 /webgis/status 监听自动展开左侧地图）。 / Session GIS pane activation signal (sessionId -> monotonic seq; frontend polls /webgis/status to auto-open map). */
  activateGisSessions: Map<string, number>
  bumpActivateGis: (sessionId?: string) => void
  /** GUI 天地图配置（内存态）：路由读写；effectiveTianditu 读取同一变量。 / GUI Tianditu config (in-memory): read/written by routes and read by effectiveTianditu. */
  tiandituCfg: { get: () => TiandituConfig | null; set: (cfg: TiandituConfig) => void }
  tiandituFile: string
  /** GUI CartoDB 配置（内存态）：路由读写；effectiveCarto 读取同一变量。 / GUI CartoDB config (in-memory): read/written by routes and read by effectiveCarto. */
  cartoCfg: { get: () => CartoConfig | null; set: (cfg: CartoConfig) => void }
  cartoFile: string
  dropLayerResources: (layer: GisLayer) => void
  /** GUI 视觉配置（内存态）：路由读写；effectiveVision/工具读取同一变量。 / GUI vision model config (in-memory): read/written by routes and read by effectiveVision/tools. */
  visionCfg: { get: () => VisionConfig | null; set: (cfg: VisionConfig | null) => void }
  /** GUI PostGIS 配置（内存态）：路由读写；effectivePostgis 读取同一变量。 / GUI PostGIS config (in-memory): read/written by routes and read by effectivePostgis. */
  postgisCfg: { get: () => PostgisConfig | null; set: (cfg: PostgisConfig | null) => void }
  visionFile: string
  postgisFile: string
  servicesFile: string
  mapServicesFile: string
  basemapSchemesFile: string
  customServicesCache: { get: () => CustomMapService[]; set: (v: CustomMapService[]) => void }
  basemapSchemesCache: { get: () => BasemapSchemesState; set: (v: BasemapSchemesState) => void }
  postgisPasswordRef: string
  sseClients: Map<string, Set<ServerResponse>>
  sseStateHash: Map<string, string>
  stateFingerprint: (st: WebgisState) => string
  /** SQL Console 会话管理器。 / SQL Console session manager. */
  sqlStudio: SqlStudioManager
}

/** 单条路由 handler：命中后负责写完整响应（返回 void/Promise<void>）。 / Single route handler: writes the full HTTP response when matched (returns void | Promise<void>). */
export type RouteHandler = (
  req: import('node:http').IncomingMessage,
  res: ServerResponse,
  url: URL,
  pathname: string,
  sessionId: string | undefined,
  state: WebgisState,
  api: RouteApi,
) => void | Promise<void>

/** 路由匹配谓词：pathname + method（method 用 'GET'/'POST'/null=任意）。 / Route matcher predicate: pathname + method ('GET' | 'POST' | null for any). */
export type RouteMatcher = (pathname: string, method: string) => boolean

export interface RouteDef {
  match: RouteMatcher
  h: RouteHandler
}

/** 构造一条精确 path 匹配的路由（method=null 表示任意方法）。 / Build an exact-path route definition (method=null matches any HTTP method). */
export const route = (method: 'GET' | 'POST' | null, path: string, h: RouteHandler): RouteDef => ({
  match: (p, m) => p === path && (method === null || m === method),
  h,
})
