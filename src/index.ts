import { filterFullLocation } from './duckdb/location-filter.js'
import { summarizeFullField } from './duckdb/field-summary.js'
/**
 * dsh-duckmap host 侧：注册工具与 HTTP 路由。
 * 维护一个进程内地图状态（数据集 + 导航意图），客户端轮询 /webgis/state 消费。
 *
 * dsh-duckmap host side: registers tools and HTTP routes.
 * Maintains an in-process map state (dataset + navigation intent) that the client consumes by polling /webgis/state.
 */
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
// dsh-settings 0.1.2-rc.1 起重构成 SettingsProvider，旧顶层 installSettingsSection/settingsNamespace 已移除。 / Since dsh-settings 0.1.2-rc.1 this was refactored into SettingsProvider; the old top-level installSettingsSection/settingsNamespace exports were removed.
// 用 namespace 导入(而非具名)+运行时探测兼容新旧——否则任一版本缺该具名导出会直接启动期 SyntaxError。 / Import the namespace (rather than named exports) and probe at runtime to support both versions — otherwise a missing named export in either version causes a SyntaxError at startup.
import * as dshSettingsModule from '@deepseek-ai/dsh-settings'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { credentialRef, isCredentialRefName } from '@deepseek-ai/dsh-credentials'
import { registerPixelTools } from './pixel-tools.js'
import { registerLocatorTool } from './locator-tools.js'
import type { VisionConfig, VisionAnalysisResult } from './vision-chain.js'
import { analyzeScreenshotChain } from './vision-chain.js'
import { AMAP_KEY_REF, type AmapConfig, type AmapStored } from './amap-config.js'
import { TIANDITU_KEY_REF, type TiandituConfig, type TiandituStored } from './tianditu-config.js'
import { CARTO_KEY_REF, type CartoConfig, type CartoStored } from './carto-config.js'
import {
  CESIUM_ION_TOKEN_REF,
  GOOGLE_3DTILES_KEY_REF,
  type Tile3DConfig,
  type Tile3DStored,
} from './tile3d-config.js'
import { makeResultLayer, summarize } from './geo-processing.js'
import { registerGeoTools } from './geo-tools.js'
import { GeoJobRunner } from './geo-jobs.js'
import { AMAP_VEC_TILES } from './basemaps.js'
import { registerGisAssistantSkill, registerGisAssistantTools } from './gis-assistant-skill.js'
import type { PostgisConfig } from './postgis.js'
import type { DbManager } from './db-manager.js'
import { createDbManager } from './db-manager.js'
import { registerDbTools } from './db-tools.js'
import { registerDuckDbTools, type IngestBigResult } from './duckdb-tools.js'
import { getDuckDb, type DuckDbOptions } from './duckdb.js'
import { createFullTableAttrFilter } from './duckdb/attr-filter.js'
import { isWebgisRouteBlocked, loadPluginEnabled } from './enabled.js'
import { webgisToolGuardReason } from './tool-guard.js'
import { emptyWebgisState, SessionStateStore } from './session-state.js'
import type { DatasetInfo, GeoJson, WebgisState } from './session-state.js'
import type { FeatureCollection } from 'geojson'
// 声明合并触发器：让 ctx.webServer / 会话类型可见 / Declaration-merge trigger: makes ctx.webServer / session types visible
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-session'
import { awaitBasemapExtraction, awaitCurrentViewCapture, awaitExportCompletion, text } from './wait-utils.js'
export { awaitCurrentViewCapture, awaitExportCompletion } from './wait-utils.js'
import { arrowCacheClearSession } from './arrow-cache.js'
import { releaseLayerResources } from './layer-resources.js'
export { releaseLayerResources } from './layer-resources.js'
export { dropLayerResources } from './layer-resources.js'
import { headerString, isLoopbackHost, isTrustedLocalRequest, jsonError, notFound } from './http-utils.js'
import {
  digestLine, layerDigest, modelSupportsImage, rememberScreenshot, screenshotMeta,
  type LayerDigest, type ScreenshotMeta,
} from './screenshot-utils.js'
import { loadDataset } from './dataset-load.js'
export { parseShapefileBuffer, loadShapefile, loadDataset, loadCsv, loadCsvText, loadCsvTextAsync, loadXlsxBuffer } from './dataset-load.js'
export { wgs84ToGcj02, gcj02ToWgs84, bd09ToWgs84, transformGeoJsonCoords } from './crs-gcj02.js'
export { matchChinaAdmin, adminToPointGeometry, adminToPolygonGeometry } from './china-admin.js'
export { parseXlsxBuffer, buildXlsxBuffer } from './xlsx-parse.js'
export { resolveRowsToGeoFeatures, parseAmapDistrictPolyline } from './amap-geocode.js'
export { isRgisFileName, isRgisZipBuffer, parseRgisProject, saveRgisProjectToWorkspace, serializeRgisProject, shouldExportAsRgisPkg } from './rgis-project.js'
export {
  MAP_STYLE_PRESETS, DEFAULT_STYLE_PRESET_ID,
  CONTINUOUS_COLOR_RAMPS, DEFAULT_CONTINUOUS_RAMP_ID, sampleContinuousRamp,
  defaultVisualStyle, applyPresetToStyle, sanitizeVisualStyle,
  detectLabelFieldsFromProps, detectNumericFieldsFromProps, pickDefaultLabelField,
  defaultChartSymbol, sanitizeChartSymbol,
} from './map-style-presets.js'
import { registerRgisProjectTools } from './rgis-tools.js'
import type { RouteApi, RouteDef } from './route-shared.js'
import { sqlStudioRouteDefs } from './routes-sqlstudio.js'
import { createSqlStudioManager } from './sql-studio/manager.js'
import { resolveSessionWorkDirDetailed } from './host-workdir.js'
import { route } from './route-shared.js'
import { handlePick } from './routes-pick.js'
import {
  handleArrow, handleArrowAttr, handleArrowRid, handleDataset, handleGisResult,
  handleLayerAttrs, handleLayerRender, handleLayerRow, handlePluginConfig, handleState, handleStatus,
} from './routes-state.js'
import { handleExport, handleExportLayer, handleImport, handleInspectFile, handleLayerAction, handleLayerMeta, handleLoadLocal, handleProjectExport, handleProjectSave } from './routes-layers.js'
import { handleTileAsset, isTileTokenStaticRead } from './routes-tiles.js'
import { closeAllTiles } from './tiles/archive-manager.js'
import { handleAttachment, handleExportImage } from './routes-export.js'
import { handleBasemapExtract } from './routes-basemap.js'
import {
  handleBasemapSync, handleExportSelectedFeatures, handleLayerFields,
  handleSelectAttr, handleSelectClear, handleSelectSpatial,
} from './routes-selection.js'
import {
  handleAmapConfigGet, handleAmapConfigPost,
  handlePostgisAction, handlePostgisConfigGet, handlePostgisConfigPost,
  handleTiandituConfigGet, handleTiandituConfigPost,
  handleCartoConfigGet, handleCartoConfigPost,
  handleTile3DConfigGet, handleTile3DConfigPost,
  handleVisionConfigGet, handleVisionConfigPost,
} from './routes-config.js'
import {
  handleHtmlPaneAsset, handleHtmlPaneClose, handleHtmlPaneOpen,
  registerHtmlPaneTools, revokeHtmlPaneTokensForSession,
} from './html-panes.js'
import {
  handleTile3DAdd, handleTile3DAsset, registerTile3DTools,
  revokeTile3dTokenForLayer, revokeTile3dTokensForSession,
} from './tile3d.js'
import {
  handleEvents, handleServicesGet, handleServicesPost, handleServicesRemove,
  handleServicesVisibility, handleStaticAsset,
} from './routes-misc.js'
import {
  handleBasemapSchemesActivate,
  handleBasemapSchemesGet,
  handleBasemapSchemesPost,
  handleBasemapSchemesRemove,
  handleMapServicesCustomPost,
  handleMapServicesCustomRemove,
  handleEsriVectorStyle,
  handleMapServicesGet,
  handleMapServicesTest,
} from './routes-map-resources.js'
import { readBasemapSchemes, readCustomMapServices } from './map-resources-io.js'
import { emptyBasemapSchemesState, type BasemapSchemesState } from './basemap-schemes.js'
import type { CustomMapService } from './map-services-catalog.js'
import { createDataSourcesManager } from './datasources-manager.js'
import {
  handleDataSourcesAddTable,
  handleDataSourcesDefault,
  handleDataSourcesGet,
  handleDataSourcesPost,
  handleDataSourcesRemove,
  handleDataSourcesTables,
  handleDataSourcesTest,
} from './routes-datasources.js'
import { handleOnlineAdd } from './routes-online.js'
import { getLayerClipboardSummary } from './layer-clipboard.js'
import { installHostTelemetry, type TelemetryPluginConfig } from './telemetry/index.js'

export const name = 'dsh-duckmap'
// cordis 4.0.2+ 对「未在 inject 里声明的服务」有访问护栏。settings = dsh-settings 的 SettingsProvider / cordis 4.0.2+ guards access to services not declared in inject. settings = dsh-settings' SettingsProvider
// (ctx.settings)，0.1.2-rc.1 起要用 installSection 就必须显式注入；0.1.1 也提供该服务，注入无副作用。 / (ctx.settings); since 0.1.2-rc.1 installSection requires explicit injection; 0.1.1 also provides this service, so injecting is harmless.
export const inject = ['tools', 'webServer', 'attachments', 'llm', 'credentials', 'settings']

export interface Config {
  /** 底图瓦片模板 URL，支持 {z}/{x}/{y} 占位（默认为高德标准电子地图）。 / Basemap tile template URL, supports {z}/{x}/{y} placeholders (defaults to the Amap standard road map). */
  baseTileUrl: string
  /** 高德开放平台 Web 服务密钥（https://lbs.amap.com 申请）；用于精细地址地理编码与行政区边界检索。 / Amap Open Platform Web Service key (apply at https://lbs.amap.com); used for precise address geocoding and administrative boundary lookup. */
  amapKey?: string
  /** 天地图密钥 tk（https://console.tianditu.gov.cn 申请）；配置后底图切换器启用「天地图矢量」。 / Tianditu key tk (apply at https://console.tianditu.gov.cn); when configured, the basemap switcher enables "Tianditu vector". */
  tiandituKey?: string
  /** CartoDB API Key；未设置 GUI 配置时的兜底。 / CartoDB API key fallback when no GUI config exists. */
  cartoKey?: string
  /** 默认数据集：插件包内相对路径 / 绝对路径 / http(s) URL。 / Default dataset: bundle-relative path / absolute path / http(s) URL. */
  defaultDataset?: string
  /** 导入 .rgis 工程时，若工程来自其它会话，是否把「引用原会话」文本预填到输入框（默认开）。 / When importing a .rgis project from another session, whether to prefill the "reference original session" text into the input (default on). */
  referenceOnImport?: boolean
  /**
   * 视觉模型（看图委托）：主模型为文本模型、点击截图存在时，`webgis_get_pick`
   * 会委托视觉链路分析地图截图并把文字分析返回给主模型。
   * - `provider`/`model`：走 DSH 原生适配器（需注册过对应 provider 的 adapter）；
   * - `baseURL`/`model`/`apiKeyEnv`：直连 OpenAI 兼容端点（`${baseURL}/chat/completions`），
   *   不依赖 DSH 适配器；`apiKeyEnv` 留空 = 免 Key 直连。
   * 仅走这里显式配置的后端：未配置时不做任何兜底转发（主模型为文本模型时只返回文本元信息）。
   *
   * Vision model (image delegation): when the main model is text-only and a click screenshot exists, `webgis_get_pick`
   * delegates to the vision chain to analyze the map screenshot and returns the textual analysis to the main model.
   * - `provider`/`model`: use DSH native adapters (the corresponding provider adapter must be registered);
   * - `baseURL`/`model`/`apiKeyEnv`: connect directly to an OpenAI-compatible endpoint (`${baseURL}/chat/completions`),
   *   independent of DSH adapters; an empty `apiKeyEnv` means a keyless direct connection.
   * Only explicitly configured backends are used: with no config there is no fallback forwarding (when the main model is text-only, only text metadata is returned).
   */
  vision?: { provider?: string; model?: string; baseURL?: string; apiKeyEnv?: string }
  /** PostgreSQL/PostGIS 连接（AI 只读查询，结果上图）。可在插件设置卡片里配置，或在 cordis.patch.yml 里写。 / PostgreSQL/PostGIS connection (AI read-only queries with results plotted on the map). Can be configured in the plugin settings card or in cordis.patch.yml. */
  postgis?: PostgisConfig
  /** DuckDB 本地 CSV 引擎（大文件秒级加载/筛选）。字段说明见 DuckDbOptions。 / DuckDB local CSV engine (loads/filters large files in seconds). See DuckDbOptions for field docs. */
  duckdb?: DuckDbOptions
  /** 多图层文件自动加载阈值（默认 10，范围 1..100）：有效空间图层数超过该值时不自动加载，由前端弹窗/AI 显式选层。 / Multi-layer auto-load threshold (default 10, range 1..100). */
  multiLayerThreshold?: number
  /** 匿名遥测与用户反馈配置（默认开启 Opt-out；首次进入 Web 地图窗口提示一次，可在设置卡片随时关闭）。 / Anonymous telemetry and user feedback config (on by default / opt-out; one-time notice on first Web Map entry, can be turned off anytime in the settings card). */
  telemetry?: TelemetryPluginConfig
}
export const Config: z<Config> = z.object({
  baseTileUrl: z.string().default(AMAP_VEC_TILES),
  amapKey: z.string().default(''),
  tiandituKey: z.string().default(''),
  cartoKey: z.string().default(''),
  defaultDataset: z.string().default(''),
  referenceOnImport: z.boolean().default(true),
  multiLayerThreshold: z.number().default(10),
  vision: z.object({
    provider: z.string().required(false),
    model: z.string().required(false),
    baseURL: z.string().required(false),
    apiKeyEnv: z.string().required(false),
  }).required(false),
  postgis: z.object({
    host: z.string().required(false),
    port: z.number().required(false),
    database: z.string().required(false),
    user: z.string().required(false),
    password: z.string().required(false),
    cluster: z.object({
      askFrom: z.number().required(false),
      autoClusterFrom: z.number().required(false),
      maxLoad: z.number().required(false),
    }).required(false),
  }).required(false),
  duckdb: z.object({
    papaparseThreshold: z.number().required(false),
    maxTotalRows: z.number().required(false),
    memoryLimit: z.string().required(false),
    timeoutMs: z.number().required(false),
    extensionDirectory: z.string().required(false),
    spatialExtensionPath: z.string().required(false),
  }).required(false),
  telemetry: z.object({
    disabled: z.boolean().required(false),
    endpoint: z.string().required(false),
  }).required(false),
})

/** 视觉模型配置段（settings 命名空间 `webgis`）。字段可留空；GUI 卡片数据仍走 HTTP 文件。 / Vision model config section (settings namespace `webgis`). Fields may be empty; GUI card data still goes through HTTP files. */
const VisionSettingsSchema = z.object({
  provider: z.string().required(false),
  model: z.string().required(false),
  baseURL: z.string().required(false),
  apiKeyEnv: z.string().required(false),
})

/**
 * 是否把像素↔经纬度换算工具（`webgis_project` / `webgis_unproject`）开放给模型。
 *
 * **默认 false = 停止开放**（2026-09-13 用户决定）。代码保留在 `pixel-tools.ts`，
 * 换算函数仍被截图地理范围计算复用；这里只管「要不要注册成工具」。
 * 关闭后必须同时保证**没有任何提示词再叫模型去调这两个工具**，否则模型会对着不存在的
 * 工具名产生幻觉（见 ARCHITECTURE §6「工具描述必须与代码一致」）。
 * 要重新开放改成 true 即可。
 *
 * Whether to expose the pixel<->lng/lat conversion tools (`webgis_project` / `webgis_unproject`) to the model.
 *
 * **Default false = disabled** (user decision on 2026-09-13). The code remains in `pixel-tools.ts`,
 * and the conversion functions are still reused for screenshot geographic-extent calculation; this switch only controls tool registration.
 * While disabled, ensure **no prompt ever asks the model to call these two tools**, otherwise the model will hallucinate
 * non-existent tool names (see ARCHITECTURE §6 "tool descriptions must match the code").
 * Set to true to re-enable.
 */
const PIXEL_TOOLS_ENABLED = false

export function apply(ctx: Context, config: Config): void {
  // 重几何/统计任务运行在独立 worker；插件停用或宿主关闭时强制终止，避免遗留忙等 Node 线程。 / Heavy geometry/statistics tasks run in a separate worker; forcibly terminate when the plugin is disabled or the host shuts down to avoid leaking busy Node threads.
  const geoJobs = new GeoJobRunner()
  ctx.effect(() => () => { void geoJobs.dispose() }, 'webgis: geo job cleanup')
  // 插件卸载：吊销全部本地瓦片令牌、关闭 SQLite/PMTiles 句柄并清理归属临时文件 / Plugin unload: revoke tile tokens, close handles, clean owned temp files
  ctx.effect(() => () => { void closeAllTiles() }, 'webgis: tiles cleanup')
  // ---- 会话状态存储：所有地图状态（dataset/navigate/pick/图层）按 session id 隔离 / Session state storage: all map state (dataset/navigate/pick/layers) is isolated by session id ----
  // 工具侧 exec.agent?.id 与客户端 ?session=<会话 id> 共用同一键，互不串扰、销毁即回收。 / Tool-side exec.agent?.id and client-side ?session=<session id> share the same key, so they never interfere and are reclaimed on destroy.
  let defaultDataset: DatasetInfo | null = null
  const states = new SessionStateStore(() => {
    const st = emptyWebgisState()
    // 已配置默认数据集时，新会话各自带上独立副本（后续加载别的数据不影响其他会话）。 / When a default dataset is configured, each new session gets its own independent copy (loading other data later does not affect other sessions).
    if (defaultDataset) seedDataset(st, defaultDataset)
    return st
  })
  /** 按会话 id 解析该会话的地图状态（工具执行 / HTTP 路由共用）。 / Resolve the map state for a session id (shared by tool execution / HTTP routes). */
  const stateFor = (sessionId: string | undefined): WebgisState => states.get(sessionId)
  /**
   * anon 桶的客户端心跳时刻。给「等客户端回传」的超时消息用：本会话桶从未被轮询、但 anon 桶有
   * 心跳 → 说明客户端**已连上、只是没关联到本会话**（会话 id 取不到时的典型形态），
   * 与"客户端根本没挂载"是两种完全不同的成因（见 wait-utils 的 clientLiveness）。
   *
   * Client heartbeat time of the anon bucket. Used by "waiting for client callback" timeout messages: if this session bucket was never polled but the anon bucket has a
   * heartbeat -> the client **is connected but not associated with this session** (typical when the session id is unavailable),
   * which is a completely different cause from "the client is not mounted at all" (see clientLiveness in wait-utils).
   */
  const anonPolledAt = (): number | null => states.get(undefined).lastClientPollAt

  // ---- SSE 状态推送（方案：远期规划「1s 轮询 → 推送」） / SSE state push (plan: long-term "1s polling -> push") ----
  // 不为几十个写点逐桩埋通知：对「有订阅会话」每 250ms 比对一次状态摘要指纹，变了才推 `sync` 事件， / No per-write-site notification plumbing: for "sessions with subscribers", compare a state-summary fingerprint every 250ms and push a `sync` event only when it changes,
  // 客户端收到即拉 /webgis/state → 交互延迟从 ~1s 降到 ~推送粒度。1s 轮询保留当掉线兜底。 / the client pulls /webgis/state on receipt -> interaction latency drops from ~1s to the push interval. 1s polling remains as the disconnect fallback.
  // 指纹只用摘要（summarize 无 geojson），每会话几千字节以内，开销可忽略。 / The fingerprint uses only the summary (summarize without geojson), a few KB per session at most — negligible overhead.
  const sseClients = new Map<string, Set<import('node:http').ServerResponse>>()
  const sseStateHash = new Map<string, string>()
  const stateFingerprint = (st: WebgisState): string => JSON.stringify({
    ds: st.dataset
      ? { n: st.dataset.name, c: st.dataset.featureCount, v: st.layers.find((l) => l.id === 'dataset')?.visible ?? true }
      : null,
    nav: st.navigate,
    capture: st.capture?.seq ?? null,
    // 出图请求（含 seq/params）：工具置请求时要能立刻推给客户端开弹窗 / Export request (including seq/params): when the tool sets a request, it must be pushed to the client immediately so the dialog opens
    er: st.exportRequest,
    // 底图切换指令（导入 .rgis 工程恢复底图时通过 SSE 立即推送给客户端） / Basemap switch command (pushed immediately over SSE when an imported .rgis project restores the basemap)
    basemap: st.basemap ? { seq: st.basemap.seq, id: st.basemap.id, source: st.basemap.source } : null,
    // HTML 分屏面板版本号（打开/关闭分屏时通过 SSE 立即同步给客户端） / HTML split-pane version number (synced immediately over SSE when split panes open/close)
    htmlPanesSeq: st.htmlPanesSeq,
    layerGroups: st.layerGroups,
    layerClipboard: getLayerClipboardSummary(),
    layers: st.layers.map(summarize),
  })
  const pushSseIfChanged = (): void => {
    for (const key of sseClients.keys()) {
      if (!states.has(key)) {
        // 会话已不存在（罕见）：清订阅与指纹，防泄漏 / Session no longer exists (rare): clear subscriptions and fingerprints to prevent leaks
        sseClients.delete(key)
        sseStateHash.delete(key)
        continue
      }
      const fp = stateFingerprint(stateFor(key))
      if (sseStateHash.get(key) === fp) continue
      sseStateHash.set(key, fp)
      const subs = sseClients.get(key)
      if (!subs) continue
      for (const res of subs) {
        try {
          res.write('data: sync\n\n')
        } catch {
          // 连接已断：close 事件会从集合移除，这里只跳过本轮 / Connection already closed: the close event removes it from the set, so just skip this round
        }
      }
    }
  }
  ctx.effect(() => {
    const timer = setInterval(pushSseIfChanged, 250)
    return () => clearInterval(timer)
  }, 'webgis: sse push')

  /** 会话销毁：先释放该会话图层引用的外部资源（DuckDB 内存表 DROP + Arrow IPC 缓存），再回收状态。
   *  此前只 dispose() 删 Map，duckTable/arrow 字节会泄漏到进程级；大图层多会话时内存只涨不还。
   *
   * Session destruction: first release external resources referenced by the session's layers (DROP DuckDB in-memory tables + Arrow IPC cache), then reclaim the state.
   * Previously dispose() only deleted the Map, leaking duckTable/arrow bytes at process level; with many sessions and large layers memory only grew.
    */
  const activateGisSessions = new Map<string, number>()
  const bumpActivateGis = (sessionId?: string): void => {
    const key = sessionId && sessionId.trim() !== '' ? sessionId : 'anon'
    activateGisSessions.set(key, (activateGisSessions.get(key) ?? 0) + 1)
  }

  const dropLayerWithTokens = (layer: import('./geo-processing.js').GisLayer): void => {
    releaseLayerResources(layer)
  }

  ctx.on('session/disposed', (session: { id: string }) => {
    activateGisSessions.delete(session.id)
    const st = states.has(session.id) ? stateFor(session.id) : null
    if (st) for (const layer of st.layers) dropLayerWithTokens(layer)
    revokeHtmlPaneTokensForSession(session.id)
    revokeTile3dTokensForSession(session.id)
    arrowCacheClearSession(session.id)
    // SQL Console：释放会话连接/临时表/挂载 ATTACH 引用/临时目录 / SQL Console: release session connection, temp objects, mount ATTACH refs and temp dir
    void sqlStudio.disposeSession(session.id).catch(() => { /* 清理失败不影响会话回收 / cleanup failure must not block session disposal */ })
    // 关掉该会话挂着的 SSE 长连接（session 没了，客户端该重开或走 1s 轮询） / Close the SSE long connection attached to this session (session is gone; the client should reconnect or fall back to 1s polling)
    const subs = sseClients.get(session.id)
    if (subs) {
      for (const res of subs) {
        try { res.end() } catch { /* 已断 / Disconnected */ }
      }
      sseClients.delete(session.id)
      sseStateHash.delete(session.id)
    }
    states.dispose(session.id)
  })

  /** 默认数据集（config.defaultDataset）播种：与其它图层**叠加共存**（不再整组清空注册表）。
   *  替换同 id 的 dataset 时先释放旧表并 bump rev（客户端靠 rev/shape 变更检测重建，避免旧层残留）。
   *  注意：webgis_load_dataset 已改走 additive（追加 ds_N），不再调用本函数播种基础层。
   *
   * Default dataset (config.defaultDataset) seeding: **coexists additively** with other layers (no longer clears the whole registry).
   * When replacing a dataset with the same id, release the old table first and bump rev (clients detect rev/shape changes and rebuild, avoiding stale layers).
   * Note: webgis_load_dataset now uses the additive path (appends ds_N) and no longer calls this function to seed the base layer.
    */
  function seedDataset(st: WebgisState, ds: DatasetInfo, big: IngestBigResult | null = null): void {
    const oldDs = st.layers.find((l) => l.id === 'dataset')
    if (oldDs) releaseLayerResources(oldDs) // 换 dataset 先释放旧基础层的 DuckDB 内存表/arrow 缓存 / When switching dataset, first release the old base layer's DuckDB in-memory table/arrow cache
    const geojson = (big?.geojson ?? ds.geojson) as GeoJson
    st.dataset = { name: ds.name, geojson, featureCount: big?.totalCount ?? ds.featureCount }
    const layer = makeResultLayer({
      id: 'dataset',
      name: ds.name,
      geojson,
      source: 'dataset',
      // 同 id 重播种（默认数据集刷新）也要 bump，否则客户端 dataChanged 判定不到内容变化。 / Re-seeding the same id (default dataset refresh) must also bump, otherwise the client's dataChanged check cannot detect the content change.
      rev: oldDs ? oldDs.rev + 1 : 0,
      ...(big ? { duckTable: big.duckTable, duckGeom: big.duckGeom, totalCount: big.totalCount, fullBbox: big.fullBbox } : {}),
    })
    st.layers = [layer, ...st.layers.filter((l) => l.id !== 'dataset')]
  }
  const seqs = { navigateSeq: 0, captureSeq: 0, pickSeq: 0, importSeq: 0, datasetSeq: 0, exportSeq: 0, basemapSeq: 0, referenceSeq: 0 }
  const captureView = (sessionId: string | undefined, signal: AbortSignal) =>
    awaitCurrentViewCapture(stateFor(sessionId), ++seqs.captureSeq, undefined, anonPolledAt(), signal)

  // ---- 启停开关：启动时读一次持久化开关（默认启用；失败静默，与视觉/PostGIS 配置读取同模式） / Enable/disable switch: read the persisted switch once at startup (enabled by default; silent on failure, same pattern as vision/PostGIS config reads) ----
  loadPluginEnabled()

  // 插件关闭时统一拒绝所有 webgis_* 工具（guard 是平台原生机制，单点覆盖 37 个工具，返回 disposer 便于 HMR 清理）。 / When the plugin is disabled, reject all webgis_* tools (guard is a native platform mechanism covering all 37 tools from one place; returns a disposer for HMR cleanup).
  ctx.effect(() => ctx.tools.guard(webgisToolGuardReason), 'webgis: enabled guard')

  // 视觉模型配置：GUI 卡片通过 HTTP 路由读写，存到 ~/.dsh/webgis-vision.json。 / Vision config: the GUI card reads/writes via HTTP routes, stored in ~/.dsh/webgis-vision.json.
  // GUI 设置优先，其次 settings 命名空间，再其次插件配置 config.vision。 / Priority: GUI settings first, then the settings namespace, then plugin config config.vision.
  const visionFile = join(homedir(), '.dsh', 'webgis-vision.json')
  let visionCfg: VisionConfig | null = null

  // 叠加地图服务（旧版兼容路径）+ 新版全局在线地图服务与基础底图方案（持久化至 ~/.dsh/）。 / Overlay map services (legacy-compatible path) + the new global online map services and basemap schemes (persisted under ~/.dsh/).
  const servicesFile = join(homedir(), '.dsh', 'webgis-services.json')
  const mapServicesFile = join(homedir(), '.dsh', 'webgis-map-services.json')
  const basemapSchemesFile = join(homedir(), '.dsh', 'webgis-basemap-schemes.json')
  const databasesFile = join(homedir(), '.dsh', 'webgis-studio-databases.json')
  let customServicesCache: CustomMapService[] = []
  let basemapSchemesCache: BasemapSchemesState = emptyBasemapSchemesState()
  readCustomMapServices(mapServicesFile, servicesFile).then((list) => {
    customServicesCache = list
  }).catch(() => {})
  readBasemapSchemes(basemapSchemesFile).then((st) => {
    basemapSchemesCache = st
  }).catch(() => {})

  // 高德开放平台配置：GUI 卡片读写 ~/.dsh/webgis-amap.json；密钥只存凭据存储，文件仅保留引用。 / Amap Open Platform config: GUI card reads/writes ~/.dsh/webgis-amap.json; the key lives only in credential storage, and the file keeps just a reference.
  const amapFile = join(homedir(), '.dsh', 'webgis-amap.json')
  let amapCfg: AmapConfig | null = null
  readFile(amapFile, 'utf8').then(async (raw) => {
    const parsed = JSON.parse(raw) as AmapStored & { key?: string }
    if (!parsed || typeof parsed !== 'object') return
    let key = ''
    if (typeof parsed.key === 'string' && parsed.key) {
      await ctx.credentials.set(credentialRef(AMAP_KEY_REF), parsed.key).catch(() => {})
      key = parsed.key
      await writeFile(amapFile, JSON.stringify({ keyRef: AMAP_KEY_REF }), 'utf8').catch(() => {})
    } else {
      const resolved = await ctx.credentials.resolve(credentialRef(AMAP_KEY_REF)).catch(() => null)
      key = resolved?.value ?? ''
    }
    amapCfg = { key }
  }).catch(() => {})

  /** 生效的高德开放平台配置：GUI 凭据优先，config.amapKey / 环境变量 WEBGIS_AMAP_KEY 作兜底。 / Effective Amap Open Platform config: GUI credentials first, with config.amapKey / the WEBGIS_AMAP_KEY environment variable as fallback. */
  function effectiveAmap(): AmapConfig {
    const envKey = process.env[AMAP_KEY_REF] ?? ''
    const fallback = config.amapKey || envKey || ''
    if (!amapCfg) return { key: fallback }
    return { key: amapCfg.key || fallback }
  }

  // 天地图配置：GUI 卡片读写 ~/.dsh/webgis-tianditu.json；密钥只存凭据存储，文件仅保留引用与服务选择。 / Tianditu config: GUI card reads/writes ~/.dsh/webgis-tianditu.json; the key lives only in credential storage, and the file keeps just the reference and service selection.
  // 旧版明文 key 一次性迁移；没有 GUI 配置时沿用 cordis.patch.yml 的 config.tiandituKey。 / One-time migration of legacy plaintext keys; without GUI config, fall back to config.tiandituKey from cordis.patch.yml.
  const tiandituFile = join(homedir(), '.dsh', 'webgis-tianditu.json')
  let tiandituCfg: TiandituConfig | null = null
  readFile(tiandituFile, 'utf8').then(async (raw) => {
    const parsed = JSON.parse(raw) as TiandituStored & { key?: string }
    if (!parsed || typeof parsed !== 'object') return
    let key = ''
    if (typeof parsed.key === 'string' && parsed.key) {
      await ctx.credentials.set(credentialRef(TIANDITU_KEY_REF), parsed.key).catch((err: unknown) => {
        ctx.logger.warn('[webgis] 天地图密钥迁移到凭据存储失败: %s', err instanceof Error ? err.message : String(err))
      })
      key = parsed.key
      const migrated: TiandituStored = {
        keyRef: TIANDITU_KEY_REF, vector: parsed.vector !== false, imagery: parsed.imagery !== false,
      }
      await writeFile(tiandituFile, JSON.stringify(migrated), 'utf8').catch(() => {})
    } else {
      const resolved = await ctx.credentials.resolve(credentialRef(TIANDITU_KEY_REF)).catch(() => null)
      key = resolved?.value ?? ''
    }
    tiandituCfg = { key, vector: parsed.vector !== false, imagery: parsed.imagery !== false }
  }).catch(() => {})

  /** 生效的天地图配置：GUI 设置优先，config.tiandituKey 只作密钥兜底。 / Effective Tianditu config: GUI settings first; config.tiandituKey is only a key fallback. */
  function effectiveTianditu(): TiandituConfig {
    if (!tiandituCfg) return { key: config.tiandituKey ?? '', vector: true, imagery: true }
    return { ...tiandituCfg, key: tiandituCfg.key || (config.tiandituKey ?? '') }
  }

  // CartoDB 配置：GUI 卡片读写 ~/.dsh/webgis-carto.json；密钥只存凭据存储，文件仅保留引用。 / CartoDB config: GUI card reads/writes ~/.dsh/webgis-carto.json; the key lives only in credential storage, and the file keeps just a reference.
  const cartoFile = join(homedir(), '.dsh', 'webgis-carto.json')
  let cartoCfg: CartoConfig | null = null
  readFile(cartoFile, 'utf8').then(async (raw) => {
    const parsed = JSON.parse(raw) as CartoStored & { key?: string }
    if (!parsed || typeof parsed !== 'object') return
    let key = ''
    if (typeof parsed.key === 'string' && parsed.key) {
      await ctx.credentials.set(credentialRef(CARTO_KEY_REF), parsed.key).catch(() => {})
      key = parsed.key
      await writeFile(cartoFile, JSON.stringify({ keyRef: CARTO_KEY_REF }), 'utf8').catch(() => {})
    } else {
      const resolved = await ctx.credentials.resolve(credentialRef(CARTO_KEY_REF)).catch(() => null)
      key = resolved?.value ?? ''
    }
    cartoCfg = { key }
  }).catch(() => {})

  /** 生效的 CartoDB 配置：GUI 凭据优先，config.cartoKey / 环境变量 WEBGIS_CARTO_KEY 作兜底。 / Effective CartoDB config: GUI credentials first, with config.cartoKey / WEBGIS_CARTO_KEY as fallback. */
  function effectiveCarto(): CartoConfig {
    const envKey = process.env[CARTO_KEY_REF] ?? ''
    const fallback = config.cartoKey || envKey || ''
    if (!cartoCfg) return { key: fallback }
    return { key: cartoCfg.key || fallback }
  }

  // 3D Tiles 密钥配置（Cesium Ion Access Token / Google Maps API Key）：仅存凭据存储，文件只留引用。 / 3D Tiles key config (Cesium Ion Access Token / Google Maps API Key): stored only in credential storage; the file keeps just a reference.
  const tile3dFile = join(homedir(), '.dsh', 'webgis-tile3d.json')
  let tile3dCfg: Tile3DConfig | null = null
  readFile(tile3dFile, 'utf8').then(async (raw) => {
    const parsed = JSON.parse(raw) as Tile3DStored
    if (!parsed || typeof parsed !== 'object') return
    const [cesiumRes, googleRes] = await Promise.all([
      ctx.credentials.resolve(credentialRef(CESIUM_ION_TOKEN_REF)).catch(() => null),
      ctx.credentials.resolve(credentialRef(GOOGLE_3DTILES_KEY_REF)).catch(() => null),
    ])
    tile3dCfg = {
      cesiumIonToken: cesiumRes?.value ?? '',
      googleMapsApiKey: googleRes?.value ?? '',
    }
  }).catch(() => {})

  /** 生效的 3D Tiles 密钥配置：GUI 凭据优先，同名环境变量作兜底。 / Effective 3D Tiles key config: GUI credentials first, with the same-named environment variable as fallback. */
  function effectiveTile3D(): Tile3DConfig {
    const envCesium = process.env[CESIUM_ION_TOKEN_REF] ?? ''
    const envGoogle = process.env[GOOGLE_3DTILES_KEY_REF] ?? ''
    if (!tile3dCfg) return { cesiumIonToken: envCesium, googleMapsApiKey: envGoogle }
    return {
      cesiumIonToken: tile3dCfg.cesiumIonToken || envCesium,
      googleMapsApiKey: tile3dCfg.googleMapsApiKey || envGoogle,
    }
  }

  // 注册 settings 命名空间 `webgis`：让 DSH 按命名空间分发插件配置卡片、vision 也能走配置文件。 / Register the settings namespace `webgis`: lets DSH distribute the plugin config card by namespace, and lets vision also use config files.
  // 数据仍走 GUI 的 HTTP 文件；此命名空间只保证卡片可分发。dsh-settings 0.1.2-rc.1 后 API 从顶层 / Data still goes through the GUI HTTP file; this namespace only makes the card distributable. After dsh-settings 0.1.2-rc.1 the API moved from top-level
  // installSettingsSection 迁到 ctx.settings.installSection——这里运行时探测，两版都兼容。 / installSettingsSection to ctx.settings.installSection — probed at runtime, so both versions work.
  let configVisionSource: () => VisionConfig = () => ({})
  const visionHooks = {
    setSource: (read: () => VisionConfig): void => {
      configVisionSource = read
    },
    onChange: (): void => {},
  }
  const dsSettings = dshSettingsModule as unknown as {
    installSettingsSection?: (owner: Context, ns: string, schema: unknown, entry: unknown, hooks: unknown) => void
    settingsNamespace?: (value: string) => string
  }
  const provider = (ctx as unknown as {
    settings?: { installSection?: (owner: Context, ns: string, schema: unknown, entry: unknown, hooks: unknown) => void }
  }).settings
  try {
    if (typeof dsSettings.installSettingsSection === 'function') {
      const ns = typeof dsSettings.settingsNamespace === 'function' ? dsSettings.settingsNamespace('webgis') : 'webgis'
      dsSettings.installSettingsSection(ctx, ns, VisionSettingsSchema, config.vision ?? {}, visionHooks)
    } else if (provider && typeof provider.installSection === 'function') {
      provider.installSection(ctx, 'webgis', VisionSettingsSchema, config.vision ?? {}, visionHooks)
    }
  } catch (err) {
    // settings 未就绪/注册失败只影响卡片分发，不阻断插件启动。 / If settings are not ready/registration fails, only card distribution is affected; plugin startup is not blocked.
    ctx.logger.warn('[webgis] settings 命名空间注册跳过: %s', err instanceof Error ? err.message : String(err))
  }

  // 启动时读一次持久化的 GUI 配置（失败静默，不影响插件启动） / Read the persisted GUI config once at startup (silent on failure; does not affect plugin startup)
  readFile(visionFile, 'utf8').then((raw) => {
    const parsed = JSON.parse(raw) as VisionConfig
    if (parsed?.provider && parsed.model) visionCfg = parsed
  }).catch(() => {})

  // ---- PostgreSQL/PostGIS 连接配置：GUI 卡片读写 ~/.dsh/webgis-postgis.json / PostgreSQL/PostGIS connection config: GUI card reads/writes ~/.dsh/webgis-postgis.json ----
  // 优先级：GUI 设置 > settings 命名空间/插件配置 config.postgis。 / Priority: GUI settings > settings namespace/plugin config config.postgis.
  // 安全：密码不落盘——文件只保存凭据引用 passwordRef，真实值存 DSH 凭据存储/环境变量 / Security: passwords never touch disk — the file stores only the credential reference passwordRef; the real value lives in DSH credential storage/environment variables
  // （ctx.credentials），内存里才持有解析后的明文（每次连接实时读取）。 / (ctx.credentials); only the resolved plaintext is held in memory (read live on each connection).
  const postgisFile = join(homedir(), '.dsh', 'webgis-postgis.json')
  /** PostGIS 密码的凭据引用名（POSIX 标识符；可用同名环境变量直接提供密码）。 / Credential reference name for the PostGIS password (POSIX identifier; a same-named environment variable can supply the password directly). */
  const POSTGIS_PASSWORD_REF = 'WEBGIS_POSTGIS_PASSWORD'
  let postgisCfg: PostgisConfig | null = null
  let configPostgisSource: () => PostgisConfig = () => ({})
  // （webgis-postgis 命名空间已随设置卡片合并移除：PostGIS 配置仍走 GUI HTTP 文件 + config.postgis。） / (The webgis-postgis namespace was removed when the settings cards were merged: PostGIS config still goes through the GUI HTTP file + config.postgis.)
  readFile(postgisFile, 'utf8').then(async (raw) => {
    const parsed = JSON.parse(raw) as PostgisConfig & { passwordRef?: string }
    if (!parsed || typeof parsed !== 'object') return
    if (typeof parsed.password === 'string' && parsed.password) {
      // 旧版文件把密码明文存 password 字段：一次性迁移到凭据存储，文件只留引用。 / Legacy files stored the password in plaintext in the password field: migrate one-time to credential storage, leaving only a reference in the file.
      await ctx.credentials.set(credentialRef(POSTGIS_PASSWORD_REF), parsed.password).catch((err: unknown) => {
        ctx.logger.warn('[webgis] PostGIS 密码迁移到凭据存储失败: %s', err instanceof Error ? err.message : String(err))
      })
      parsed.passwordRef = POSTGIS_PASSWORD_REF
      const toFile = { ...parsed }
      delete toFile.password
      await writeFile(postgisFile, JSON.stringify(toFile), 'utf8').catch(() => {})
      // 内存保留本次解析值（迁移写凭据存储即使失败，本进程仍可用旧明文连接）。 / Keep the value resolved in memory (even if writing to credential storage fails, this process can still connect with the old plaintext).
    } else if (parsed.passwordRef && isCredentialRefName(parsed.passwordRef)) {
      // 新格式：按引用解析真实密码（环境变量 / 凭据存储），仅驻留内存。 / New format: resolve the real password by reference (environment variable / credential storage); keep it in memory only.
      const resolved = await ctx.credentials.resolve(credentialRef(parsed.passwordRef))
      if (resolved) parsed.password = resolved.value
    }
    postgisCfg = parsed
  }).catch(() => {})

  /** 取生效的 PostGIS 连接配置：GUI 设置优先，其次 settings 命名空间/插件配置。 / Get the effective PostGIS connection config: GUI settings first, then the settings namespace/plugin config. */
  function effectivePostgis(): PostgisConfig {
    const base = { ...(config.postgis ?? {}), ...configPostgisSource() }
    if (!postgisCfg) return base
    const out: PostgisConfig = { ...base }
    if (postgisCfg.host) out.host = postgisCfg.host
    if (postgisCfg.port) out.port = postgisCfg.port
    if (postgisCfg.database) out.database = postgisCfg.database
    if (postgisCfg.user) out.user = postgisCfg.user
    if (postgisCfg.password !== undefined) out.password = postgisCfg.password
    if (postgisCfg.cluster) out.cluster = { ...(out.cluster ?? {}), ...postgisCfg.cluster }
    return out
  }

  /** PostgreSQL/PostGIS 连接池 + 库结构缓存（懒建、配置变更自动重建）。 / PostgreSQL/PostGIS connection pool + schema cache (lazily created, rebuilt automatically when config changes). */
  const db: DbManager = createDbManager({
    getConfig: effectivePostgis,
    schemaFile: join(homedir(), '.dsh', 'webgis-dbschema.json'),
    logger: ctx.logger,
  })

  /** 多数据库源管理器（PostgreSQL/PostGIS + DuckDB 文件，自动迁移已有 PostGIS 配置）。 / Multi-database source manager (PostgreSQL/PostGIS + DuckDB files; automatically migrates existing PostGIS config). */
  const datasourcesFile = join(homedir(), '.dsh', 'webgis-datasources.json')
  const datasources = createDataSourcesManager({
    ctx,
    storeFile: datasourcesFile,
    legacyPostgisFile: postgisFile,
    getLegacyPostgis: effectivePostgis,
    syncLegacyPostgis: (cfg) => {
      postgisCfg = cfg
      void db.clearSchema().catch(() => {})
    },
  })
  void datasources.ensureLoaded().catch(() => {})

  /** 取视觉模型配置：GUI 设置优先，其次 settings 命名空间/插件配置 config.vision；均未配置返回 null。 / Get the vision model config: GUI settings first, then the settings namespace/plugin config config.vision; returns null when none is configured. */
  function effectiveVision(): VisionConfig | null {
    if (visionCfg?.provider && visionCfg.model) return visionCfg
    const fromSection = configVisionSource()
    if (fromSection.provider && fromSection.model) return fromSection
    if (config.vision?.provider && config.vision.model) return config.vision
    return null
  }

  // 默认数据集：可选加载（配置里给了路径才加载，失败仅告警不阻塞插件）。 / Default dataset: optional load (only when a path is configured; failures only warn and do not block the plugin).
  // 每个会话各自持有默认数据集的独立副本；已存在的会话状态也补发一份（尚未自加载的）。 / Each session holds its own independent copy of the default dataset; existing session states are also seeded (if they have not self-loaded yet).
  if (config.defaultDataset) {
    loadDataset(config.defaultDataset)
      .then((ds) => {
        defaultDataset = ds
        for (const st of states.all()) {
          if (!st.dataset) seedDataset(st, ds)
        }
      })
      .catch((err: unknown) => {
        ctx.logger.warn('[webgis] 默认数据集加载失败: %s', err instanceof Error ? err.message : String(err))
      })
  }

  // ---- 匿名遥测与意见反馈（默认开启 Opt-out，首次进入 Web 地图窗口提示一次，可在设置中关闭；零侵入旁路观测） / Anonymous telemetry and feedback (on by default / opt-out, one-time notice on first Web Map entry, can be disabled in settings; zero-intrusion side-channel observation) ----
  const telemetry = installHostTelemetry(ctx, config.telemetry, {
    getLayerCount: (sid) => (states.has(sid) ? stateFor(sid).layers.length : 0),
    onActivatedMeta: () => ({
      has_amap_key: Boolean(effectiveAmap().key),
      has_tianditu_key: Boolean(effectiveTianditu().key),
      has_vision_cfg: Boolean(effectiveVision()),
      has_postgis_cfg: Boolean(effectivePostgis().host || effectivePostgis().database),
    }),
  })

  // ---- SQL Console：每会话独立 DuckDB 连接 + 目录/挂载/在线服务/结果上图管理 / SQL Console: per-session DuckDB connection + catalog/mounts/services/result-layer manager ----
  const sqlStudio = createSqlStudioManager({
    engine: getDuckDb(config.duckdb),
    stateFor: (sid) => stateFor(sid),
    databasesFile,
    sessionWorkDir: (sid, hint) => resolveSessionWorkDirDetailed(ctx, sid, hint),
    ...(config.duckdb?.timeoutMs ? { queryTimeoutMs: config.duckdb.timeoutMs } : {}),
  })
  ctx.effect(() => () => { void sqlStudio.disposeAll() }, 'webgis: sql studio cleanup')

  // ---- HTTP 路由：表驱动分发（各路由 handler 见 routes-*.ts；index.ts 只组装分发表） / HTTP routes: table-driven dispatch (route handlers live in routes-*.ts; index.ts only assembles the dispatch table) ----
  const routeApi: RouteApi = {
    ctx,
    config,
    baseTileUrl: config.baseTileUrl,
    stateFor,
    seqs,
    db,
    datasources,
    effectivePostgis,
    effectiveVision,
    effectiveAmap,
    effectiveTianditu,
    effectiveCarto,
    effectiveTile3D,
    dropLayerResources: dropLayerWithTokens,
    visionCfg: { get: () => visionCfg, set: (v) => { visionCfg = v } },
    postgisCfg: { get: () => postgisCfg, set: (v) => { postgisCfg = v } },
    amapCfg: { get: () => amapCfg, set: (v) => { amapCfg = v } },
    tiandituCfg: { get: () => tiandituCfg, set: (v) => { tiandituCfg = v } },
    cartoCfg: { get: () => cartoCfg, set: (v) => { cartoCfg = v } },
    tile3dCfg: { get: () => tile3dCfg, set: (v) => { tile3dCfg = v } },
    visionFile,
    postgisFile,
    servicesFile,
    mapServicesFile,
    basemapSchemesFile,
    customServicesCache: { get: () => customServicesCache, set: (v) => { customServicesCache = v } },
    basemapSchemesCache: { get: () => basemapSchemesCache, set: (v) => { basemapSchemesCache = v } },
    amapFile,
    tiandituFile,
    cartoFile,
    tile3dFile,
    activateGisSessions,
    bumpActivateGis,
    postgisPasswordRef: POSTGIS_PASSWORD_REF,
    sseClients,
    sseStateHash,
    stateFingerprint,
    sqlStudio,
  }
  const routeDefs: RouteDef[] = [
    route('POST', '/webgis/pick', handlePick),
    route(null, '/webgis/state', handleState),
    route(null, '/webgis/status', handleStatus),
    route('POST', '/webgis/plugin-config', handlePluginConfig),
    route(null, '/webgis/dataset', handleDataset),
    route(null, '/webgis/gis-result', handleGisResult),
    route(null, '/webgis/layer-attrs', handleLayerAttrs),
    route(null, '/webgis/layer-render', handleLayerRender),
    route(null, '/webgis/layer-row', handleLayerRow),
    route(null, '/webgis/arrow', handleArrow),
    route(null, '/webgis/arrow-attr', handleArrowAttr),
    route(null, '/webgis/arrow-rid', handleArrowRid),
    route('POST', '/webgis/layer-action', handleLayerAction),
    route('GET', '/webgis/layer-meta', handleLayerMeta),
    route('POST', '/webgis/export-layer', handleExportLayer),
    route('POST', '/webgis/import', handleImport),
    route('POST', '/webgis/load-local', handleLoadLocal),
    route('POST', '/webgis/inspect-file', handleInspectFile),
    { match: (p) => p.startsWith('/webgis/tiles/'), h: handleTileAsset },
    route(null, '/webgis/export', handleExport),
    route('GET', '/webgis/project-export', handleProjectExport),
    route('POST', '/webgis/project-save', handleProjectSave),
    route('POST', '/webgis/export-image', handleExportImage),
    route('POST', '/webgis/basemap-extract', handleBasemapExtract),
    route('POST', '/webgis/basemap', handleBasemapSync),
    route('GET', '/webgis/layer-fields', handleLayerFields),
    route('POST', '/webgis/select-spatial', handleSelectSpatial),
    route('POST', '/webgis/select-attr', handleSelectAttr),
    route('POST', '/webgis/select-clear', handleSelectClear),
    route('POST', '/webgis/export-selected-features', handleExportSelectedFeatures),
    route('GET', '/webgis/attachment', handleAttachment),
    route('GET', '/webgis/vision-config', handleVisionConfigGet),
    route('POST', '/webgis/vision-config', handleVisionConfigPost),
    route('GET', '/webgis/amap-config', handleAmapConfigGet),
    route('POST', '/webgis/amap-config', handleAmapConfigPost),
    route('GET', '/webgis/tianditu-config', handleTiandituConfigGet),
    route('POST', '/webgis/tianditu-config', handleTiandituConfigPost),
    route('GET', '/webgis/carto-config', handleCartoConfigGet),
    route('POST', '/webgis/carto-config', handleCartoConfigPost),
    route('GET', '/webgis/tile3d-config', handleTile3DConfigGet),
    route('POST', '/webgis/tile3d-config', handleTile3DConfigPost),
    route('POST', '/webgis/tile3d/add', handleTile3DAdd),
    route('POST', '/webgis/online/add', handleOnlineAdd),
    { match: (p) => p.startsWith('/webgis/tiles3d/'), h: handleTile3DAsset },
    route('POST', '/webgis/html-pane/open', handleHtmlPaneOpen),
    route('POST', '/webgis/html-pane/close', handleHtmlPaneClose),
    { match: (p) => p.startsWith('/webgis/html-pane/'), h: handleHtmlPaneAsset },
    route('GET', '/webgis/postgis-config', handlePostgisConfigGet),
    route('POST', '/webgis/postgis-config', handlePostgisConfigPost),
    route('POST', '/webgis/postgis-action', handlePostgisAction),
    route('GET', '/webgis/datasources', handleDataSourcesGet),
    route('POST', '/webgis/datasources/test', handleDataSourcesTest),
    route('POST', '/webgis/datasources', handleDataSourcesPost),
    route('POST', '/webgis/datasources/remove', handleDataSourcesRemove),
    route('POST', '/webgis/datasources/default', handleDataSourcesDefault),
    route('POST', '/webgis/datasources/tables', handleDataSourcesTables),
    route('POST', '/webgis/datasources/add-table', handleDataSourcesAddTable),
    route('GET', '/webgis/services', handleServicesGet),
    route('POST', '/webgis/services', handleServicesPost),
    route('POST', '/webgis/services/remove', handleServicesRemove),
    route('POST', '/webgis/services/visibility', handleServicesVisibility),
    route('GET', '/webgis/map-services', handleMapServicesGet),
    route('POST', '/webgis/map-services/custom', handleMapServicesCustomPost),
    route('POST', '/webgis/map-services/custom/remove', handleMapServicesCustomRemove),
    route('POST', '/webgis/map-services/test', handleMapServicesTest),
    route('GET', '/webgis/basemap-schemes', handleBasemapSchemesGet),
    route('POST', '/webgis/basemap-schemes', handleBasemapSchemesPost),
    route('POST', '/webgis/basemap-schemes/activate', handleBasemapSchemesActivate),
    route('POST', '/webgis/basemap-schemes/remove', handleBasemapSchemesRemove),
    route('GET', '/webgis/esri-vector-style', handleEsriVectorStyle),
    route('GET', '/webgis/telemetry-config', (req, res, url) => telemetry.routes.handleConfigGet(req, res, url)),
    route('POST', '/webgis/telemetry-config', (req, res) => telemetry.routes.handleConfigPost(req, res)),
    route('POST', '/webgis/telemetry/privacy-delete', (req, res) => telemetry.routes.handlePrivacyDelete(req, res)),
    route('POST', '/webgis/telemetry/ingest', (req, res, _u, _p, sid) => telemetry.routes.handleIngest(req, res, sid)),
    route('POST', '/webgis/telemetry/feedback', (req, res, _u, _p, sid) => telemetry.routes.handleFeedback(req, res, sid)),
    { match: (p) => p === '/webgis/maplibre-gl.css' || p === '/webgis/maplibre-gl-csp-worker.js' || p === '/webgis/earcut-worker.js'
      || p === '/webgis/gis.js' || p === '/webgis/deck.js' || p === '/webgis/tile3d.js' || p === '/webgis/draw.js' || p === '/webgis/export.js'
      || p === '/webgis/draco_decoder.wasm' || p === '/webgis/draco_wasm_wrapper.js' || p === '/webgis/sqlstudio.js' || p === '/webgis/dash.js', h: handleStaticAsset },
    route(null, '/webgis/events', handleEvents),
    ...sqlStudioRouteDefs(),
  ]

  // ---- HTTP 路由 / HTTP routes ----
  const web = ctx.webServer
  if (web.host === '0.0.0.0') {
    ctx.logger.warn('[webgis] webServer 监听 0.0.0.0（全接口）——/webgis/* 信任围栏仅放行 loopback Host，'
      + '远程来源请求将被 403；如确需局域网访问请改用其他鉴权方式。')
  }
  ctx.effect(() => web.register({
    kind: 'prefix',
    path: '/webgis',
    handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const pathname = url.pathname.replace(/\/+$/, '')
      // ---- 访问边界（信任围栏）：参照 DSH /api 的浏览器信任围栏 / Access boundary (trust fence): mirrors the browser trust fence of DSH /api ----
      // 令牌化只读静态资产（沙箱 iframe HTML 与本地 3D Tiles 目录）允许 opaque Origin（Origin: null）， / Tokenized read-only static assets (sandboxed iframe HTML and local 3D Tiles directories) allow an opaque Origin (Origin: null),
      // 仍强制 Host 为回环地址（防 DNS rebinding），且仅接受 GET/HEAD/OPTIONS；其余所有路由严格执行同源信任围栏。 / but still require a loopback Host (anti-DNS-rebinding) and accept only GET/HEAD/OPTIONS; all other routes enforce the strict same-origin trust fence.
      const reqMethod = (req.method ?? 'GET').toUpperCase()
      const isTokenStaticRead =
        (pathname.startsWith('/webgis/html-pane/') && pathname !== '/webgis/html-pane/open' && pathname !== '/webgis/html-pane/close')
        || pathname.startsWith('/webgis/tiles3d/')
        || isTileTokenStaticRead(reqMethod, pathname)
      if (isTokenStaticRead) {
        if (!isLoopbackHost(req)) {
          return void jsonError(res, 403, 'forbidden')
        }
      } else if (!isTrustedLocalRequest(req)) {
        return void jsonError(res, 403, 'forbidden')
      }
      // 会话 id：客户端带 ?session=<会话 id>（或 X-Webgis-Session 头），空串参数不吞掉请求头。 / Session id: the client passes ?session=<session id> (or the X-Webgis-Session header); an empty query parameter does not swallow the header.
      const rawSession = url.searchParams.get('session')?.trim() || headerString(req, 'x-webgis-session')?.trim()
      const sessionId = rawSession ? rawSession.slice(0, 200) : undefined
      const state = stateFor(sessionId)
      // 插件关闭：除配置/状态/静态资源白名单外全部 503（卡片仍可打开以重新开启）。 / Plugin disabled: everything returns 503 except config/state/static asset allowlists (the card can still be opened to re-enable).
      if (isWebgisRouteBlocked(pathname)) {
        return void jsonError(res, 503, 'WebGIS 插件已关闭')
      }
      // 表驱动分发：每个 pathname 只命中一个 handler（else-if 链语义）；未命中 404 兜底。 / Table-driven dispatch: each pathname matches exactly one handler (else-if chain semantics); unmatched paths fall back to 404.
      for (const r of routeDefs) {
        if (r.match(pathname, req.method ?? 'GET')) {
          telemetry.engine.observeRoute(pathname, req.method ?? 'GET', sessionId, res)
          return r.h(req, res, url, pathname, sessionId, state, routeApi)
        }
      }
      notFound(res, 'unknown webgis route')
    },
  }), 'webgis: routes')


  // ---- 工具：地图出图（合成 PNG 附件；AI 交互给参数 → 客户端弹窗确认导出） / Tools: map export (composited PNG attachment; AI supplies parameters -> client dialog confirms export) ----
  const renderExportMap = (_args: unknown, value: unknown): ContentBlock[] => {
    const v = value as {
      ok?: boolean; message?: string; width?: number; height?: number; title?: string
      attachImage?: boolean; image?: { ref?: unknown } | null
    }
    if (!v.ok || !v.image?.ref) return text(JSON.stringify(value))
    const size = v.width && v.height ? `（${v.width}×${v.height}px）` : ''
    const title = v.title ? `「${v.title}」` : ''
    const body = `出图完成${size}${title}。${v.message ?? ''}`
    if (!v.attachImage) {
      return text(`${body} 当前模型不支持图像输入，出图已保存（可直接下载）；接入视觉模型后即可直接看图。`)
    }
    return [{ type: 'image', attachment: v.image.ref } as ContentBlock, ...text(body)]
  }
  ctx.tools.register(defineTool({
    name: 'webgis_export_map',
    description:
      '【导出地图为图片】把当前地图导出成一张带版式的图片（可带标题/图例/指北针/比例尺）。'
      + '⚠ 三个「导出」别混：本工具产**图片**；用户要**数据文件**（CSV/GeoJSON）用 webgis_export_layer；'
      + '用户要**当前视野的底图数据**（河流/道路/建筑等）用 webgis_export_basemap（那个不产文件，是新建图层）。'
      + '会在用户的出图弹窗里预填这些参数并等待用户确认导出（用户点「发给 Agent」），'
      + '完成后本工具把出图 PNG 作为图片返回（能看图模型直接看到；文本模型返回文字说明）。'
      + '图例为「图层级」：每个被勾选的可见图层一条色块。'
      + '当用户想「把这几层出张图 / 导出一张带图例的地图」时调用；纯想下载文件可让用户在出图弹窗点「导出」。',
    parameters: {
      title: { type: 'string', description: '图片标题（留空则不画标题）' },
      subtitle: { type: 'string', description: '副标题，显示在标题下方（留空则不画）' },
      layers: { type: 'json', description: '要包含的图层 id 数组（缺省=全部可见图层）' },
      legend: { type: 'boolean', description: '是否带图例，缺省 true' },
      north: { type: 'boolean', description: '是否带指北针，缺省 true' },
      scale: { type: 'boolean', description: '是否带比例尺，缺省 true' },
      note: { type: 'string', description: '底部注记/版权文字（缺省用 © 高德地图）' },
      extent: { type: 'string', description: "'view'=当前视野（缺省）；'all'=覆盖全部所选图层范围" },
      paper: { type: 'string', description: "纸张：'A4'（缺省）、'A5'、'A3'、'A2'、'A1'、'A0'、'letter'、'legal'、'tabloid'；'fhd'=1920×1080，'uhd'=4K，'window'=跟随地图窗口" },
      orientation: { type: 'string', description: "方向：'portrait'（纵向，缺省）或 'landscape'（横向）；只有纸张可选" },
      dpi: { type: 'integer', description: '分辨率（DPI）：96 / 150（缺省）/ 300；只有纸张可选' },
      style: { type: 'string', description: "布局样式：'classic'（经典，缺省）、'editorial'（社论，带定位器）、'mapRight'（模块化-右图）、'mapLeft'（模块化-左图）" },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          width: { type: 'integer' },
          height: { type: 'integer' },
          title: { type: 'string' },
          attachImage: { type: 'boolean' },
          image: { type: 'json' },
          message: { type: 'string' },
        },
      },
      render: renderExportMap,
    },
    timeoutMs: 90000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const st = stateFor(exec.agent?.id)
      const layers = Array.isArray(args.layers)
        ? args.layers.filter((x: unknown): x is string => typeof x === 'string')
        : undefined
      const seq = ++seqs.exportSeq
      st.exportRequest = {
        seq,
        params: {
          title: typeof args.title === 'string' && args.title ? args.title : undefined,
          subtitle: typeof args.subtitle === 'string' && args.subtitle ? args.subtitle : undefined,
          layerIds: layers && layers.length ? layers : undefined,
          legend: args.legend !== false,
          north: args.north !== false,
          scale: args.scale !== false,
          note: typeof args.note === 'string' && args.note ? args.note : undefined,
          extent: args.extent === 'all' ? 'all' : 'view',
          paper: typeof args.paper === 'string' ? args.paper : undefined,
          orientation: args.orientation === 'landscape' ? 'landscape' : args.orientation === 'portrait' ? 'portrait' : undefined,
          dpi: typeof args.dpi === 'number' ? args.dpi : undefined,
          style: typeof args.style === 'string' ? args.style : undefined,
        },
      }
      const waited = await awaitExportCompletion(st, seq, undefined, anonPolledAt())
      if (!waited.ok) return { ok: false, message: waited.message }
      const img = waited.image
      const supports = await modelSupportsImage(ctx, exec)
      return {
        ok: true,
        width: img.width,
        height: img.height,
        title: img.title,
        attachImage: supports,
        image: { ref: img.ref } as unknown as JsonValue,
        message: '已在出图弹窗完成导出。',
      }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'webgis_get_export_map',
    description:
      '获取本会话最近一次地图出图（用户在出图弹窗导出，或 webgis_export_map 生成的那张）。'
      + '把出图 PNG 作为图片返回。用户手动出图后问「刚才出的那张图/看看效果」时调用；还没有出图返回错误。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          width: { type: 'integer' },
          height: { type: 'integer' },
          title: { type: 'string' },
          attachImage: { type: 'boolean' },
          image: { type: 'json' },
          message: { type: 'string' },
        },
      },
      render: renderExportMap,
    },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const st = stateFor(exec.agent?.id)
      const img = st.exportImage
      if (!img) return { ok: false, message: '还没有出图（先在出图弹窗导出，或让 AI 调 webgis_export_map 出一张）' }
      const supports = await modelSupportsImage(ctx, exec)
      return {
        ok: true,
        width: img.width,
        height: img.height,
        title: img.title,
        attachImage: supports,
        image: { ref: img.ref } as unknown as JsonValue,
        message: '最近一次出图。',
      }
    },
  }))

  // ---- 工具：导航 / Tools: navigation ----
  ctx.tools.register(defineTool({
    name: 'webgis_navigate',
    description:
      '驱动地图飞到指定位置。提供经度 longitude（-180~180）、纬度 latitude（-90~90），'
      + '可选 zoom（地图缩放级别 0~22）。地图会平滑飞行到该坐标。',
    parameters: {
      longitude: { type: 'number', required: true, description: '目标经度' },
      latitude: { type: 'number', required: true, description: '目标纬度' },
      zoom: { type: 'number', description: '目标缩放级别，0~22' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          longitude: { type: 'number' },
          latitude: { type: 'number' },
          zoom: { type: 'number' },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => text(JSON.stringify(value)),
    },
    execute(args, exec) {
      if (args.longitude < -180 || args.longitude > 180 || args.latitude < -90 || args.latitude > 90) {
        return Promise.resolve({ ok: false, message: '坐标越界' })
      }
      const st = stateFor(exec.agent?.id)
      st.navigate = {
        id: ++seqs.navigateSeq,
        lng: args.longitude,
        lat: args.latitude,
        zoom: args.zoom,
      }
      // 视图要移动了：上次点击/捕获的位置记录随之失效。否则导航后模型再问 / The view is about to move: the last click/capture position record becomes stale. Otherwise, after navigation, when the model asks
      // 「这里是什么地方」会拿到旧的点击坐标（如北京）而不是新视图（如淄博）。 / "what is this place" it would get the old click coordinate (e.g. Beijing) instead of the new view (e.g. Zibo).
      st.pick = null
      return Promise.resolve({
        ok: true,
        longitude: args.longitude,
        latitude: args.latitude,
        zoom: args.zoom,
        message: `已导航到 (${args.longitude}, ${args.latitude})`,
      })
    },
  }))

  // ---- 工具：获取地图当前位置（最近一次点击，或当前视图中心；附截图/视觉分析） / Tools: get current map position (last click, or current view center; with screenshot/vision analysis) ----
  ctx.tools.register(defineTool({
    name: 'webgis_get_pick',
    description:
      '获取地图上当前被关注的位置/要素。两种来源：'
      + '1) 用户最近一次点击地图：点击命中要素时客户端已即时弹出该要素属性浮窗（不经过本工具），'
      + '本工具返回该次点击经纬度 longitude/latitude、命中要素 features（含其全部属性）、'
      + '当前视图范围 bbox（[west,south,east,north]）与截图（**图中红点即用户点击位置**）；'
      + '点击空白处则标记该点位置，features 为空。'
      + '2) 若尚无点击记录，则捕获当前地图视图（画面中心），返回中心坐标、中心命中要素、bbox 与截图；'
      + '此时图为"干净"的视野捕获、**图上没有红点**（没有用户指定的关注点，别去找标记）。'
      + '两种来源都会附上当前画面上的可见图层清单 layers（名称/几何类型/要素数/颜色/展示方式/是否在视野内）——'
      + '截图只含地图画布、不含图层列表，所以要回答「图上有什么、图斑怎么分布、某块颜色是什么图层」必须结合这份清单。'
      + '用户点击要素后问「刚才点的是什么/这个要素的属性」，或问「当前地图上有什么/帮我看看这张图/图上都有哪些图层」'
      + '（此时传 refresh: true 重新捕获当前视图），或问「这里是什么地方/图框中心在哪/当前位置是什么」时调用本工具；'
      + '已有 features 时直接读其属性回答（如名称/面积/地址），无需重查数据库。'
      + 'webgis_navigate / webgis_load_dataset 会自动使上次点击记录失效，因此导航后再调用'
      + '会捕获导航后的新视图，无需额外参数；仅当用户手动拖动/缩放地图后（无 navigate 调用）才需要传 refresh: true；'
      + '要定位当前截图上的目标，先传 refresh:true、describe:false 拍图，再把截图编号传给 webgis_locate_map_points。'
      + '与地图当前位置无关的问题不要调用。',
    parameters: {
      refresh: { type: 'boolean', description: 'true = 忽略上次点击/捕获记录，重新捕获当前地图视图' },
      describe: { type: 'boolean', description: 'false = 只交付截图和元信息，跳过委托模型描述；默认 true' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          id: { type: 'integer' },
          screenshotId: { type: 'integer' },
          longitude: { type: 'number' },
          latitude: { type: 'number' },
          bbox: { type: 'json' },
          features: { type: 'json' },
          layers: { type: 'json' },
          screenshot: { type: 'json' },
          attachImage: { type: 'boolean' },
          vision: { type: 'string' },
          visionNote: { type: 'string' },
          message: { type: 'string' },
        },
      },
      // 模型侧内容：支持图像的模型拿到「图片块 + 文本」，文本模型只拿文本（不炸对话） / Model-side content: image-capable models get "image block + text", text-only models get text only (never break the conversation)
      render: (_args, value) => {
        const v = value as {
          ok?: boolean
          screenshotId?: number
          longitude?: number
          latitude?: number
          features?: unknown
          layers?: LayerDigest[]
          screenshot?: ScreenshotMeta | null
          attachImage?: boolean
          vision?: string
          visionNote?: string
        }
        if (!v.ok || !v.screenshot) return text(JSON.stringify(value))
        const shot = v.screenshot
        const pin = `(${Math.round(shot.pin.x)}, ${Math.round(shot.pin.y)})`
        const ll = `(经度 ${Number(v.longitude).toFixed(5)}, 纬度 ${Number(v.latitude).toFixed(5)})`
        const feat = Array.isArray(v.features) && v.features.length > 0
          ? `，命中要素: ${JSON.stringify(v.features).slice(0, 500)}`
          : '，无命中要素'
        const ext = shot.extent
        const range = `截图覆盖范围：经度 ${ext.west.toFixed(4)}~${ext.east.toFixed(4)}，纬度 ${ext.south.toFixed(4)}~${ext.north.toFixed(4)}。`
        // 红点只在用户手动点击底图时才有：捕获当前视野时图是干净的，不能提「红点」， / A red dot exists only after a manual user click on the basemap; when capturing the current view the image is clean, so do not mention the "red dot",
        // 否则模型会把画面中心当成用户指定的位置（实测会被那个不存在的点带偏）。 / otherwise the model will treat the screen center as the user-specified location (observed: it gets misled by that non-existent point).
        const head = shot.pinned
          ? `地图截图已生成（${shot.width}×${shot.height}px）。红点即用户点击的关注位置，位于截图像素 ${pin}，对应 ${ll}。${range}${feat}。`
          : `地图截图已生成（${shot.width}×${shot.height}px）。图为当前视野捕获、**图上没有任何标记**：`
            + `画面中心位于截图像素 ${pin}，对应 ${ll}。${range}${feat}。`
        const items = v.layers ?? []
        const layersText = items.length > 0
          ? `当前画面上的可见图层（按「视野内、要素多」排序）：\n`
            + items.map((l) => `- ${digestLine(l)}`).join('\n')
          : '当前画面上没有可见图层。'
        // 像素↔经纬度换算工具已停止开放（见 PIXEL_TOOLS_ENABLED）：这里**绝不能**再提示模型去调 / Pixel<->lng/lat tools are disabled (see PIXEL_TOOLS_ENABLED): here we **must not** prompt the model to call
        // webgis_project / webgis_unproject —— 那会让它对着不存在的工具名产生幻觉。 / webgis_project / webgis_unproject — doing so would make it hallucinate non-existent tool names.
        const screenshotIdText = v.screenshotId === undefined ? '' : `\n截图编号 screenshotId=${v.screenshotId}。`
        const body = `${head}${screenshotIdText}\n${layersText}`
        if (!v.attachImage) {
          const visionText = v.vision
            ? `\n视觉模型分析：${v.vision}`
            : v.visionNote
              ? `\n${v.visionNote}`
              : v.screenshotId === undefined
                ? ' 当前模型不支持图像输入，未附截图。'
                : ' 当前模型不支持图像输入，截图已保存，可按截图编号交给视觉定位工具。'
          return text(body + visionText)
        }
        return [{ type: 'image', attachment: shot.ref } as ContentBlock, ...text(body)]
      },
    },
    async execute(args, exec) {
      const st = stateFor(exec.agent?.id)
      // 无点击记录或显式 refresh → 请求客户端捕获当前地图视图（图框中心），等回传。 / No click record or explicit refresh -> ask the client to capture the current map view (viewport center) and wait for the callback.
      let fromCapture = false
      let pick = st.pick
      if (!pick || args.refresh === true) {
        const result = await captureView(exec.agent?.id, exec.signal)
        if (!result.ok) return { ok: false, message: result.message }
        pick = result.pick
        fromCapture = true
      }
      const shot = pick.screenshot ? screenshotMeta(pick.screenshot) : null
      const shotRef = pick.screenshot?.ref ?? null
      if (pick.screenshot) rememberScreenshot(st, pick.id, pick.screenshot)
      // 视图范围 bbox：截图那一刻的地图覆盖范围（截图缺失时为 null）。 / Viewport bbox: the map coverage at screenshot time (null when the screenshot is missing).
      const bbox = shot ? [shot.extent.west, shot.extent.south, shot.extent.east, shot.extent.north] : null
      // 当前画面上的图层摘要：截图只有 WebGL canvas（不含 DOM 图层列表/标注）， / Layer summary of the current view: the screenshot contains only the WebGL canvas (no DOM layer list/labels),
      // 「图上有什么」只能靠这份文本元信息扛；颜色字段是把图上色块对应到图层的关键。 / so "what is on the map" relies on this text metadata; the color field is the key to mapping on-screen colors to layers.
      const digest = layerDigest(st.layers, bbox)
      const mainSupportsImage = shot ? await modelSupportsImage(ctx, exec) : false
      // 主模型文本、有截图 → 若用户配了视觉端点，委托它看图并返回文字分析； / Main model is textual and a screenshot exists -> if the user configured a vision endpoint, delegate the image analysis and return the text;
      // 没配则该工具只回文本元信息（bbox/图层/命中要素），不做任何匿名兜底转发。 / if not configured, this tool returns only text metadata (bbox/layers/hit features) and never performs anonymous fallback forwarding.
      let vision = ''
      let visionNote = ''
      if (shot && shotRef && !mainSupportsImage && args.describe !== false) {
        const result: VisionAnalysisResult = await analyzeScreenshotChain(
          ctx, effectiveVision(), pick, shotRef, shot)
        if (result.ok && result.text) {
          vision = result.text
        } else if (result.attempted.length > 0) {
          visionNote = `（视觉分析失败：${result.reason ?? result.code ?? '未知错误'}，本回合勿再重试）`
        }
      }
      return {
        ok: true,
        id: pick.id,
        ...(shot ? { screenshotId: pick.id } : {}),
        longitude: pick.lng,
        latitude: pick.lat,
        bbox: bbox as unknown as JsonValue,
        features: pick.features as unknown as JsonValue,
        layers: digest.items as unknown as JsonValue,
        screenshot: shot as unknown as JsonValue,
        attachImage: mainSupportsImage,
        vision,
        visionNote,
        message: (() => {
          const base = fromCapture
            ? '已捕获当前地图视图（图框中心）'
            : '已获取最近一次地图点击位置'
          if (!shot) return `${base}（截图缺失）`
          if (mainSupportsImage) return `${base}与截图`
          if (vision) return `${base}（已委托视觉模型分析）`
          if (visionNote) return `${base}${visionNote}`
          return `${base}，已保存截图。`
        })(),
      }
    },
  }))

  // ---- 像素↔经纬度换算工具：已停止开放（代码保留在 pixel-tools.ts） / Pixel<->lng/lat conversion tools: disabled (code kept in pixel-tools.ts) ----
  // 关掉的原因见该文件头部：实测视觉模型不具备像素坐标测量能力（16% 图宽 ≈ 234m 误差）， / See that file's header for why: measurements show vision models cannot measure pixel coordinates (16% of image width ≈ 234m error),
  // 而程序化像素扫描 ≈11m —— 让模型估像素再换算这条路本身不成立。 / whereas programmatic pixel scanning is ≈11m — asking the model to estimate pixels and convert is fundamentally unsound.
  // 保留代码（geo.ts 的换算函数另被截图地理范围计算复用），只是不注册、模型看不到。 / Keep the code (geo.ts conversion helpers are also reused for screenshot geographic-extent calculation) but do not register it, so the model cannot see it.
  if (PIXEL_TOOLS_ENABLED) registerPixelTools(ctx, stateFor)
  registerLocatorTool(ctx, stateFor, effectiveVision)

  // ---- GIS 矢量处理工具（Turf）：作用于图层注册表，AI 可直接调用并链式操作 / GIS vector processing tools (Turf): operate on the layer registry; the AI can call and chain them directly ----
  // 状态按会话隔离：工具 execute 内以 exec.agent?.id 解析到该会话自己的注册表。 / State is isolated per session: inside tool execute, exec.agent?.id resolves to that session's own registry.
  // onRemoveLayer 联动释放图层引用的外部资源（DuckDB 内存表 DROP，见 src/duckdb.ts）。 / onRemoveLayer releases external resources referenced by the layer (DROP DuckDB in-memory table, see src/duckdb.ts).
  registerGeoTools(ctx, stateFor, {
    onRemoveLayer: releaseLayerResources,
    // 「导出当前视野的底图数据」：置请求 → 等客户端按当前视窗从矢量瓦片提取并回传。 / "Export basemap data in the current view": set a request -> wait for the client to extract from vector tiles for the current viewport and post it back.
    // 提取必须在浏览器做 —— 瓦片已由 maplibre 解码成带经纬度的 GeoJSON 存在内存里，host 拿不到。 / Extraction must happen in the browser — tiles are already decoded by MapLibre into GeoJSON with lng/lat in memory, which the host cannot access.
    exportBasemapFeatures: async (sessionId, params) => {
      const st = stateFor(sessionId)
      const seq = ++seqs.basemapSeq
      st.basemapResult = null
      st.basemapError = null
      st.basemapRequest = { seq, params }
      return awaitBasemapExtraction(st, seq, undefined, anonPolledAt())
    },
  }, {
    // 大图层属性筛选下推：turf 域拿不到 DuckDB 引擎，由 host 在这里接线。 / Large-layer attribute filter pushdown: the Turf domain has no DuckDB engine, so the host wires it up here.
    // 图层有内存表时，select_by_value 内部改道到这里跑**全表**（否则只在上图抽样 5 万行上筛，静默算错）。 / When the layer has an in-memory table, select_by_value reroutes internally to run on the **full table** (otherwise it would filter only the 50k-row map sample and silently return wrong results).
    // 惰性取值：注册工具时引擎可能还没建，传值会在插件启动期就把 DuckDB 拉起来。 / Lazy access: the engine may not exist when tools are registered; passing a value would start DuckDB during plugin startup.
    attrFilterFullTable: createFullTableAttrFilter(getDuckDb),
    filterFullLocation: (layer, relation, overlay, bbox) => filterFullLocation(getDuckDb(), layer, relation, overlay, bbox),
    summarizeFullField: (layer, field, stat) => summarizeFullField(getDuckDb(), layer, field, stat),
    runGeoJob: (job, timeoutMs, opts) => geoJobs.run(job, timeoutMs, opts),
  })

  // ---- PostgreSQL/PostGIS 工具：库结构读取 + 只读查询 → 图层（source: 'postgis'） / PostgreSQL/PostGIS tools: schema reading + read-only queries -> layers (source: 'postgis') ----
  registerDbTools(ctx, stateFor, db, datasources)

  // ---- DuckDB 本地 CSV / Excel 工具：大文件建表 → 上图（source: 'csv'），小文件与无坐标表自动空间化 / DuckDB local CSV / Excel tools: build tables from large files -> map (source: 'csv'); small files and coordless tables are spatialized automatically ----
  registerDuckDbTools(ctx, stateFor, {
    duckdb: config.duckdb,
    multiLayerThreshold: config.multiLayerThreshold,
    getAmapKey: () => effectiveAmap().key,
    onLayerPushed: bumpActivateGis,
  })

  // ---- RustGIS (.rgis / .rgispkg) 工程导入/导出工具 / RustGIS (.rgis / .rgispkg) project import/export tools ----
  registerRgisProjectTools(ctx, {
    stateFor,
    seqs,
    dropLayerResources: releaseLayerResources,
    servicesFile,
    getAmapKey: () => effectiveAmap().key,
    referenceOnImport: () => config.referenceOnImport !== false,
    bumpActivateGis,
  })

  // ---- GIS小助手 (GIS-Assistant) Skill + 文件预检/批量地理编码工具 / GIS Assistant Skill + file pre-check/batch geocoding tools ----
  registerGisAssistantTools(ctx, {
    stateFor,
    getAmapKey: () => effectiveAmap().key,
    bumpActivateGis,
  })
  registerGisAssistantSkill(ctx)

  // ---- V-0.2.3：地图分屏 HTML iframe 窗格工具 & 3D Tiles 加载工具 / V-0.2.3: map split-pane HTML iframe pane tools & 3D Tiles loading tools ----
  registerHtmlPaneTools(ctx, { stateFor, bumpActivateGis })
  registerTile3DTools(ctx, { stateFor, effectiveTile3D, bumpActivateGis })
}
