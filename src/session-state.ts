/**
 * 按 DSH 会话隔离的地图状态存储（MapSessionStateStore）。
 *
 * 修复「全局状态串会话、串用户」：dataset/navigate/pick/图层 等进程内状态按
 * `sessionId` 键独立维护，一个会话加载数据、点击地图或清图层不会影响另一个会话。
 *
 * 两个写入来源共用同一个键：
 * - Agent 工具：`exec.agent?.id` 即会话 id（会话销毁时状态一并回收）；
 * - 浏览器客户端：fetch 携带 `?session=<会话 id>`，host 路由用同一键解析。
 *
 * 未带会话 id 的请求（curl / 无 agent 直调）落入 `anon` 桶，永不回收。
 */
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { BaseMapCrs } from './basemaps.js'
import type { GeoViewport } from './geo.js'
import type { GisLayer } from './geo-processing.js'

/** 宽松的 GeoJSON 结构（FeatureCollection / Feature / Geometry）。 */
export type GeoJson = { type: string; [key: string]: unknown }

export interface DatasetInfo {
  name: string
  geojson: GeoJson
  featureCount: number
}

export interface NavigateIntent {
  id: number
  lng: number
  lat: number
  zoom?: number
}

/** 点击提取到的矢量要素（供模型识别位置属性）。 */
export interface PickFeature {
  id: number | string | null
  layer: string
  source: string
  geometryType: string | null
  properties: Record<string, unknown>
}

/** 点击时截取的地图模块截图：附件引用 + 换算所需的全部元信息。 */
export interface PickScreenshot {
  /** 已持久化到附件服务的图片引用（含宽高/字节数）。 */
  ref: ImageAttachmentRef
  /** 截图像素 / 地图模块 css 像素 比例（截图像素 = css 像素 × scale）。 */
  scale: number
  /** 关注位置在截图图像里的像素位置（原点左上角，x 向右 y 向下）。捕获时即画面中心。 */
  pin: { x: number; y: number }
  /** 图上是否真的画了红点：仅用户手动点击底图时为 true；捕获当前视野时图为"干净"的。 */
  pinned?: boolean
  /** 截图那一刻的地图视口，用于像素↔经纬度换算（不依赖当前 live map）。 */
  viewport: GeoViewport
}

/**
 * 用户最近一次地图位置（点击或按请求捕获的图框中心；只保留最后一次，新记录覆盖旧记录）。
 * `captureSeq`：由 host 发起「捕获当前视图」请求（state.capture）时，客户端回传的关联序号，
 * 用于 `webgis_get_pick` 等待期间把「本次捕获结果」和「用户恰好点了一下」区分开。
 */
export interface PickState {
  id: number
  lng: number
  lat: number
  features: PickFeature[]
  /** 点击/捕获时截取的地图截图；截图失败时为 null（仅坐标/要素仍有效）。 */
  screenshot: PickScreenshot | null
  /** 关联的捕获请求序号；来自用户点击时为 undefined。 */
  captureSeq?: number
}

/** AI 出图工具下发的出图请求参数（客户端据此预填出图弹窗）。 */
export interface ExportRequestParams {
  title?: string
  /** 限定导出的图层 id（缺省=全部可见层）。 */
  layerIds?: string[]
  legend?: boolean
  north?: boolean
  scale?: boolean
  note?: string
  extent?: 'view' | 'all'
  /** 副标题（显示在标题下方）。 */
  subtitle?: string
  /** 纸张 id：window / letter / legal / tabloid / A5 … A0 / fhd / uhd；缺省 A4。 */
  paper?: string
  /** 方向：portrait / landscape；只有纸张可选。 */
  orientation?: 'portrait' | 'landscape'
  /** 分辨率（DPI）：96 / 150 / 300。 */
  dpi?: number
  /** 布局样式：classic / editorial / mapRight / mapLeft。 */
  style?: string
}

export interface ExportImageResult {
  /** 关联的出图请求 seq（GUI 手动导出时是自增 id）。 */
  id: number
  ref: ImageAttachmentRef
  width: number
  height: number
  title?: string
}

/** AI 工具下发的「导出底图矢量要素」请求参数（客户端按当前视窗提取后回传）。 */
export interface BasemapExportParams {
  /** MVT 的 source-layer 名（如 'waterway'）；**不传 = 导出全部内容图层并按几何分组**。 */
  sourceLayer?: string
  /** 只保留 name 包含该串的要素。 */
  name?: string
  /** 只保留 class 命中的要素。 */
  classes?: string[]
  /** 按 (图层, name) 归组（每条河一个要素）。 */
  group?: boolean
}

/** 一组同几何类型的输出（对应一个结果图层）。 */
export interface BasemapExportGroup {
  kind: 'point' | 'line' | 'polygon'
  geojson: GeoJson
  featureCount: number
  sourceLayers: string[]
}

/** 客户端回传的底图要素提取结果（geojson 已是经纬度坐标）。 */
export interface BasemapExportResult {
  id: number
  /** 点/线/面分组，空组不出现。 */
  groups: BasemapExportGroup[]
  source: string
  rawCount: number
  dedupedCount: number
  usedLayers: string[]
  /** 当前缩放级别下不存在的图层（用于提示用户放大后会更多）。 */
  missingLayers: string[]
  names: string[]
  classes: Record<string, number>
  note?: string
}

/** 会话当前激活的底图状态（客户端切换时同步上报；导入 .rgis 工程时由服务端写回并驱动客户端切换）。 */
export interface SessionBasemapSpec {
  /** 单调序号：客户端根据新 seq（配合 source === 'project'）识别工程导入触发的底图切换指令。 */
  seq: number
  /** 底图标识（'default' | 'amap-img' | 'tianditu-vec' | 'tianditu-img' | 'esri-imagery' | 'openfreemap-liberty' | 'custom'）。 */
  id: string
  name?: string
  kind?: 'raster' | 'style'
  /** 脱敏后的瓦片/样式 URL（天地图保留 {tk} 占位，绝不含真实密钥）。 */
  url?: string
  /** 脱敏后的注记瓦片 URL（可选）。 */
  labelUrl?: string
  crs?: BaseMapCrs
  tileSize?: number
  /** 写入来源：'client' = 用户切换底图同步；'project' = 打开 .rgis 工程下发恢复指令。 */
  source: 'client' | 'project'
}

/** 服务端大表选中集合令牌（用于未物化 DuckDB 大图层的空间/属性选择与后续按选中导出）。 */
export interface ServerSelectionToken {
  id: string
  layerId: string
  /** 命中的 DuckDB 稳定行号（__rid）列表（中小规模命中直接缓存行号）。 */
  rids?: number[]
  /** 可选：DuckDB SQL WHERE 谓词（大规模命中时按需复算，避免内存持有百万行号）。 */
  whereSql?: string
  /** 选中要素总数。 */
  totalCount: number
  createdAt: number
}

/** 地图右侧/底部 iframe 分屏面板条目（宿主机签发只读令牌 URL，客户端沙箱渲染；支持 HTML / 图片 / MP4）。 */
export interface HtmlPaneEntry {
  id: string
  title: string
  /** 宿主机令牌化只读路由，例如 `/webgis/html-pane/<token>/index.html`。 */
  url: string
  /** 媒体形态：html（沙箱 iframe）/ image（图片）/ video（MP4 视频）。 */
  mediaKind?: 'html' | 'image' | 'video'
  /** 可选原始宿主机路径（用于去重与展示）。 */
  sourcePath?: string
  createdAt: number
}

/** 单层可折叠图层分组文件夹（随 .rgis 持久化在 metadata.dsh.layerGroups）。 */
export interface LayerGroup {
  id: string
  name: string
  collapsed?: boolean
}

/** 单个会话的完整地图状态（默认数据集 + 导航意图 + 最近点击 + 底图 + 服务端选择令牌 + HTML 分屏 + 图层注册表 + 分组）。 */
export interface WebgisState {
  dataset: DatasetInfo | null
  navigate: NavigateIntent | null
  pick: PickState | null
  /** 近期由截图工具交给模型的截图，按编号保留反投影视口。 */
  screenshots: Map<number, PickScreenshot>
  /** host 发起「捕获当前视图」请求（无点击记录时由 webgis_get_pick 设置，客户端轮询消费）。 */
  capture: { seq: number; pick?: PickState } | null
  /** 客户端上报的捕获失败信息（一次一报，读取后清空）。 */
  captureError: string | null
  /**
   * 客户端最近一次拉取 `/webgis/state` 的时刻（由该路由写入，`null` = 从未拉过）。
   *
   * 用途：把「等客户端回传」类超时从**不可诊断**变成可诊断 —— 超时到底是
   * ①客户端根本没挂载（从未拉状态）②客户端掉线了（很久没拉）还是
   * ③客户端在正常轮询、只是没完成这次操作（该去查它自己的报错），
   * 这三种成因的处置完全不同，而原先只有一句"超时"。
   */
  lastClientPollAt: number | null
  /** host 发起的出图请求（AI 工具 webgis_export_map 设置；客户端见新 seq → 打开出图弹窗并预填）。 */
  exportRequest: { seq: number; params: ExportRequestParams } | null
  /** 出图等待被打断的原因（用户关掉了出图弹窗）→ 等待者立刻返回，不必干等 60s 超时。 */
  exportError: string | null
  /** 最近一次出图结果（附件引用；AI 工具 webgis_get_export_map 读取）。 */
  referencePrompt: { seq: number; text: string; sessionId: string } | null
  exportImage: ExportImageResult | null
  /** host 发起的「导出底图矢量要素」请求（AI 工具 webgis_export_basemap 设置；客户端见新 seq → 提取后回传）。 */
  basemapRequest: { seq: number; params: BasemapExportParams } | null
  /** 客户端回传的提取结果（等待者消费后保留，便于诊断）。 */
  basemapResult: BasemapExportResult | null
  /** 提取失败原因（客户端上报，等待者立刻返回而不用干等超时）。 */
  basemapError: string | null
  /** 当前会话激活的底图（供工程导出持久化，及重开 .rgis 时驱动客户端自动加载对应底图）。 */
  basemap: SessionBasemapSpec | null
  /** 当前地图名称：打开 .rgis 工程或保存后为文件名（不含后缀）；未保存时为空。 */
  mapName?: string | null
  /** 服务端大表选中集合令牌表（key = serverSelectionId），供大图层空间/属性选择与导出选中要素使用。 */
  selectionTokens: Map<string, ServerSelectionToken>
  /** 地图分屏 HTML iframe 面板列表（由对话拖入、右键打开或 Agent 工具写入）。 */
  htmlPanes: HtmlPaneEntry[]
  /** 最近一次要求聚焦翻页到的 HTML 分屏面板 id。 */
  htmlPaneFocusId: string | null
  /** HTML 分屏单调版本号，供客户端轮询做增量同步。 */
  htmlPanesSeq: number
  /** 单层可折叠图层分组文件夹列表。 */
  layerGroups: LayerGroup[]
  /**
   * 图层注册表（source-agnostic）：`dataset` 是基础数据集层，GIS 结果工具（webgis_buffer 等）
   * 产出 `result_<n>` 图层；PostGIS 查询结果产出 `db_<n>`。客户端靠每层的 rev 做变更检测。
   */
  layers: GisLayer[]
}

/** 无会话 id 的请求共享此桶（curl / 无 agent 直调兜底；永不回收）。 */
const ANON_KEY = 'anon'

export function emptyWebgisState(): WebgisState {
  return {
    dataset: null, navigate: null, pick: null, screenshots: new Map(), capture: null, captureError: null, lastClientPollAt: null,
    exportRequest: null, exportImage: null, exportError: null, referencePrompt: null,
    basemapRequest: null, basemapResult: null, basemapError: null,
    basemap: null, selectionTokens: new Map(),
    htmlPanes: [], htmlPaneFocusId: null, htmlPanesSeq: 0,
    layerGroups: [],
    layers: [],
  }
}

/**
 * 会话状态存储：以 session id 为键，懒创建 + 会话销毁回收。
 * `seed` 在首次创建该会话状态时调用一次（可注入默认数据集等），返回独立副本。
 */
export class SessionStateStore {
  private readonly map = new Map<string, WebgisState>()

  constructor(private readonly seed: () => WebgisState = emptyWebgisState) {}

  /** 取某会话的状态；不存在则按 seed 新建。会话 id 为空时落 anon 桶。 */
  get(sessionId: string | null | undefined): WebgisState {
    const key = sessionId && sessionId.trim() !== '' ? sessionId : ANON_KEY
    let st = this.map.get(key)
    if (!st) {
      st = this.seed()
      this.map.set(key, st)
    }
    return st
  }

  has(sessionId: string | null | undefined): boolean {
    const key = sessionId && sessionId.trim() !== '' ? sessionId : ANON_KEY
    return this.map.has(key)
  }

  /** 会话销毁时回收其状态；anon 桶不回收（无会话生命周期）。 */
  dispose(sessionId: string | null | undefined): void {
    const key = sessionId && sessionId.trim() !== '' ? sessionId : ANON_KEY
    if (key === ANON_KEY) return
    this.map.delete(key)
  }

  /** 全部会话状态（用于默认数据集加载后补发到已有会话）。 */
  all(): WebgisState[] {
    return [...this.map.values()]
  }

  get size(): number {
    return this.map.size
  }
}
