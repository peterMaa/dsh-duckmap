/**
 * GIS 客户端共享类型（纯类型模块：无任何运行时 import，编译期整体擦除）。
 *
 * MapView 里需要跨模块标注的类型集中放这里（DisplayMode / LayerSummary / FeaturePayload）。
 * 供 deck 控制器与 MapView 共享，避免把 gis 层类型拉进 deck 层造成循环/重复定义。
 */

import type { ChartSymbolSpec, LayerVisualStyle } from '../map-style-presets.js'
export type {
  ChartFieldSeries, ChartLabelMode, ChartSizeMode, ChartSymbolSpec, ChartSymbolType,
  ContinuousColorRamp, ContinuousRampId, LabelSize, LayerVisualStyle, StylePresetId,
} from '../map-style-presets.js'

/** 与 host 端 geo-processing 的 DisplayMode 一致。points/plane/hex=maplibre；arc/trips/wall/radial/tile3d=deck.gl。 */
export type DisplayMode = 'points' | 'plane' | 'hex' | 'arc' | 'trips' | 'wall' | 'radial' | 'tile3d' | 'raster'

export interface RasterLayerSpec {
  kind: 'xyz' | 'wmts' | 'wms'
  url: string
  tileSize?: number
  opacity?: number
}

/** 与 host 端 geo-processing 的 Tile3DSpec 一致（手写镜像）。 */
export interface Tile3DSpec {
  provider: 'url' | 'local' | 'cesium-ion' | 'google'
  url: string
  ionAssetId?: number
  sourcePath?: string
  pointSize?: number
  opacity?: number
  zOffset?: number
}

/**
 * 与 host 端 thematic.ts 的 ThematicSpec 一致（**手写镜像，两边改一处要改两处**）。
 *
 * 不 import host 模块：那会把 thematic → geo-stats → turf 整条链拖进 gis chunk。
 * 客户端只做「值 → 颜色」的查表，断点与颜色全部由 host 算好。
 */
export interface ThematicSpec {
  field: string
  method: 'jenks' | 'quantile' | 'equal' | 'category' | 'manual'
  /** 长度 = breaks.length + 1（数值）或 = categories.length（分类）。 */
  colors: string[]
  /** 数值型：升序内部分界点。 */
  breaks: number[]
  /** 分类型：与 colors 一一对应的取值。 */
  categories?: string[]
  /** 该字段没有值的要素数（单独用中性灰画）。 */
  missing: number
  /** 断点基于抽样的有效值数（仅 jenks 大图层会出现）。 */
  sampledFrom?: number
  ramp: string
  /** 是否反转色带。 */
  reversed?: boolean
  /** 数值字段最小值（展示首级闭合区间）。 */
  min?: number
  /** 数值字段最大值（展示末级闭合区间）。 */
  max?: number
}

/** 与 host 端 thematic.ts 的 NO_DATA_COLOR 一致：缺值专用中性灰，永不参与色带。 */
export const NO_DATA_COLOR = '#9ca3af'

/** 与 host 端 geo-processing 的 LayerSummary 一致。 */
export interface LayerSummary {
  id: string
  name: string
  featureCount: number
  /** 查询条件过滤后的要素数（仅有查询条件且统计完成时下发；总数取 totalCount，无则取 featureCount）。 */
  filteredCount?: number
  bbox: [number, number, number, number] | null
  visible: boolean
  color: string
  rev: number
  source: string
  geometryTypes: string[]
  /** 是否用 supercluster 聚合渲染（仅点要素）。 */
  cluster: boolean
  /** 聚合显示重合值（米）：设置时按重合值把点合并成气泡（放大不拆散、点击看明细）。 */
  clusterTolerance?: number
  /** 重合统计（按当前重合值与定义查询过滤后的要素计算；符号系统提示用）。 */
  clusterStats?: { total: number; coincident: number }
  /** 展示方式；切换不 bump rev（纯展示变更）。 */
  mode: DisplayMode
  /** deck.gl 出图数值参数（radius/height/width/speed/trail）。 */
  modeParams?: Record<string, number>
  /** 点位大小（像素，circle-radius）。 */
  pointRadius?: number
  /** 外轮廓粗细（像素，点描边 + 面边界线宽）。 */
  pointStrokeWidth?: number
  /** 内填充颜色（覆盖 color 用于填充）。 */
  fillColor?: string
  /** 专题配色（按字段上色）；设置时覆盖 color/fillColor 的填充语义。 */
  thematic?: ThematicSpec
  /** 地图样式配置（预设模板 / 边界 / 地名标签 / 填充透明度 / 描边宽度 / 自定义三色）。 */
  visualStyle?: LayerVisualStyle
  /** 叠加图表符号（饼形/条形，支持多数值字段、按总和缩放或固定、数值/百分比标注）。 */
  chartSymbol?: ChartSymbolSpec
  /** 可用作地名标注的属性列名列表（字符串列优先）。 */
  labelFields?: string[]
  /** 数值属性列名列表（供分级色彩与图表符号选择字段）。 */
  numericFields?: string[]
  /** 真实总行数（duckTable 图层 = 内存表行数；图层面板据此显示「共 N 行」抽样标注）。 */
  totalCount?: number
  /** 是否已全量物化（false = geojson 只是抽样，真数据在 duckTable/Arrow 路由）。 */
  materialized?: boolean
  /** 渲染引擎决策（host 算好）：deck = 走 deck 原始数据/特效；maplibre = 走 maplibre 聚合/图层。 */
  renderer?: 'maplibre' | 'deck'
  /** 数据形态：arrow = 走 /webgis/arrow 二进制（大文件 deck 点图层）；geojson = 现有 GeoJSON 拉取。 */
  dataFormat?: 'geojson' | 'arrow'
  /** 3D Tiles 渲染配置（仅 mode === 'tile3d'）。 */
  tile3d?: Tile3DSpec
  /** 在线栅格服务图层配置（仅 mode === 'raster'）。 */
  raster?: RasterLayerSpec
  /** 所属分组文件夹 id（可选）。 */
  groupId?: string
  /** 是否可选（参与点击查询/框选）；缺省 true。 */
  selectable?: boolean
  /** 是否在出图图例中显示；缺省 true。 */
  showLegend?: boolean
  /** 可见范围（maplibre minzoom/maxzoom）；缺省无限制。 */
  zoomRange?: { min?: number; max?: number }
  /** 定义查询（SQL WHERE 表达式）；设置后仅匹配要素参与渲染、属性表与统计。 */
  where?: string
  /** 矢量层整体不透明度（0.05~1，缺省 1）；与样式里的填充透明度相乘后生效。 */
  opacity?: number
}

export interface LayerGroup {
  id: string
  name: string
  collapsed?: boolean
}

/** 与 host 端 PickFeature 约定的要素 payload 结构。 */
export interface FeaturePayload {
  id: number | string | null
  layer: string
  source: string
  geometryType: string | null
  properties: Record<string, unknown>
}
