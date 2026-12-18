/**
 * 进程级全局图层剪贴板（支持同会话与跨会话粘贴，切换会话不清空）+ 图层元数据探测工具。
 * Process-wide global layer clipboard (supports intra- and cross-session paste, preserved across session switches) + layer metadata inspection utilities.
 */
import type { FeatureCollection } from 'geojson'
import { makeResultLayer, type DisplayMode, type GisLayer, type LayerReloadSource, type RasterLayerSpec } from './geo-processing.js'
import type { WebgisState } from './session-state.js'
import { DEFAULT_LAYER_WHERE, parseWhereExpr, evaluateWhereExpr, normalizeLayerWhere } from './where-expr.js'

export interface LayerClipboardEntry {
  name: string
  mode: DisplayMode
  source: string
  color: string
  fillColor?: string
  pointRadius?: number
  pointStrokeWidth?: number
  cluster: boolean
  /** 聚合显示重合值（米）。 / Cluster coincidence tolerance in meters. */
  clusterTolerance?: number
  modeParams?: Record<string, number>
  visualStyle?: GisLayer['visualStyle']
  thematic?: GisLayer['thematic']
  chartSymbol?: GisLayer['chartSymbol']
  raster?: RasterLayerSpec
  selectable?: boolean
  showLegend?: boolean
  zoomRange?: { min?: number; max?: number }
  where?: string
  /** 可重新加载的数据来源（数据库源图层）；只含数据源编号与表名，不含凭据。 / Reloadable data source (DB-backed layers); stores only source ID and table name without credentials. */
  reload?: LayerReloadSource
  /** 本地文件的加载路径（仅用于展示）。 / Local file load path (for display only). */
  sourcePath?: string
  opacity?: number
  geojson: FeatureCollection
  copiedAt: number
}

export interface LayerClipboardSummary {
  hasItem: boolean
  name?: string
  mode?: DisplayMode
}

export interface LayerFieldMeta {
  name: string
  type: string
  sample: string
}

export interface LayerMetadataResponse {
  id: string
  name: string
  source: string
  mode: DisplayMode
  geometryTypes: string[]
  featureCount: number
  totalCount: number
  materialized: boolean
  crs: string
  bbox: [number, number, number, number] | null
  groupId?: string
  raster?: RasterLayerSpec
  tile3d?: GisLayer['tile3d']
  tile?: GisLayer['tile']
  sourceGroup?: GisLayer['sourceGroup']
  /** 符号系统摘要：后端按 thematic / chartSymbol / visualStyle / 单符号 归纳成一句话。 / One-line symbology summary derived from thematic / chartSymbol / visualStyle / single symbol. */
  symbologySummary: string
  /** 保存位置：内存 / DuckDB 表 / 本地文件 / PostGIS / 在线服务 等。 / Storage origin: in-memory / DuckDB table / local file / PostGIS / online service, etc. */
  origin: string
  /** 是否可选（参与点击查询/框选）；缺省 true。 / Whether selectable in click/box queries (default true). */
  selectable: boolean
  /** 是否在出图图例中显示；缺省 true。 / Whether shown in exported map legend (default true). */
  showLegend: boolean
  /** 可见范围（maplibre minzoom/maxzoom）；缺省无限制。 / Visible zoom range (MapLibre minzoom/maxzoom; unrestricted by default). */
  zoomRange?: { min?: number; max?: number }
  /** 查询条件（SQL WHERE 表达式）；缺省值 1=1，表示全选。全选时不在图层上保存。 / Definition query (SQL WHERE expression); defaults to '1=1' (match all, not persisted on layer). */
  where: string
  /** 查询条件过滤后的要素数（仅查询条件非全选时计算；缺省 = featureCount）。 / Feature count after applying definition query (computed only when non-default; defaults to featureCount). */
  filteredCount?: number
  /** 是否可从数据源重新加载（数据库源图层）。 / Whether reloadable from the underlying data source (DB-backed layers). */
  reloadable: boolean
  /** 数据来自的文件名或表名：数据库源图层为表名，本地文件图层为文件名；其余图层没有。 / Source table name (for DB layers) or filename (for local file layers), if applicable. */
  sourceName?: string
  /** 本地文件的加载路径（按宿主机路径加载的图层才有）。 / Host file path for layers loaded from local disk. */
  sourcePath?: string
  /** 矢量层整体不透明度（0.05~1，缺省 1）。 / Overall vector layer opacity (0.05~1, default 1). */
  opacity?: number
  fields: LayerFieldMeta[]
}

let globalClipboard: LayerClipboardEntry | null = null
let copyLayerSeq = 0

function deepClone<T>(v: T): T {
  return structuredClone(v)
}

/** 将指定图层深拷贝到进程级全局剪贴板（不依赖原图层或原会话的 DuckDB 句柄，跨会话安全）。 / Deep-clone a layer into the process-wide global clipboard (independent of original DuckDB handles, cross-session safe). */
export function copyLayerToClipboard(layer: GisLayer): LayerClipboardSummary {
  if (layer.mode === 'tile3d') {
    throw new Error('3D Tiles 图层暂不支持复制粘贴')
  }
  if (layer.mode === 'tile') {
    throw new Error('瓦片图层暂不支持复制粘贴（令牌不可复制，请重新加载源文件）')
  }
  globalClipboard = {
    name: layer.name,
    mode: layer.mode,
    source: layer.source,
    color: layer.color,
    ...(layer.fillColor !== undefined ? { fillColor: layer.fillColor } : {}),
    ...(layer.pointRadius !== undefined ? { pointRadius: layer.pointRadius } : {}),
    ...(layer.pointStrokeWidth !== undefined ? { pointStrokeWidth: layer.pointStrokeWidth } : {}),
    cluster: layer.cluster,
    ...(layer.clusterTolerance !== undefined ? { clusterTolerance: layer.clusterTolerance } : {}),
    ...(layer.modeParams ? { modeParams: deepClone(layer.modeParams) } : {}),
    ...(layer.visualStyle ? { visualStyle: deepClone(layer.visualStyle) } : {}),
    ...(layer.thematic ? { thematic: deepClone(layer.thematic) } : {}),
    ...(layer.chartSymbol ? { chartSymbol: deepClone(layer.chartSymbol) } : {}),
    ...(layer.raster ? { raster: deepClone(layer.raster) } : {}),
    ...(layer.selectable === false ? { selectable: false } : {}),
    ...(layer.showLegend === false ? { showLegend: false } : {}),
    ...(layer.zoomRange ? { zoomRange: deepClone(layer.zoomRange) } : {}),
    ...(layer.where ? { where: layer.where } : {}),
    ...(layer.reload ? { reload: { ...layer.reload } } : {}),
    ...(layer.sourcePath ? { sourcePath: layer.sourcePath } : {}),
    ...(layer.opacity != null ? { opacity: layer.opacity } : {}),
    geojson: deepClone(layer.geojson),
    copiedAt: Date.now(),
  }
  return getLayerClipboardSummary()
}

export function getLayerClipboardSummary(): LayerClipboardSummary {
  if (!globalClipboard) return { hasItem: false }
  return { hasItem: true, name: globalClipboard.name, mode: globalClipboard.mode }
}

/** 清空全局剪贴板（主要供单测使用）。 / Clear the global layer clipboard (primarily for unit tests). */
export function clearLayerClipboard(): void {
  globalClipboard = null
}

/** 从全局剪贴板深拷贝一份新独立图层粘贴到目标会话（支持同会话/跨会话多次粘贴）。 / Paste a deep-cloned independent layer from the global clipboard into the target session (supports repeated intra-/cross-session pastes). */
export function pasteLayerFromClipboard(
  state: WebgisState,
  afterLayerId?: string,
): GisLayer | null {
  if (!globalClipboard) return null
  const clip = globalClipboard
  const id = `copy_${Date.now().toString(36)}_${++copyLayerSeq}`
  const baseName = clip.name.replace(/\s*副本(\s*\d+)?$/, '').trim() || clip.name
  let candidateName = `${baseName} 副本`
  const existingNames = new Set(state.layers.map((l) => l.name))
  let idx = 2
  while (existingNames.has(candidateName)) {
    candidateName = `${baseName} 副本 ${idx++}`
  }

  const targetIdx = afterLayerId ? state.layers.findIndex((l) => l.id === afterLayerId) : -1
  const inheritedGroupId = targetIdx >= 0 ? state.layers[targetIdx]?.groupId : undefined

  let newLayer: GisLayer
  if (clip.mode === 'raster' && clip.raster) {
    newLayer = {
      id,
      name: candidateName,
      geojson: { type: 'FeatureCollection', features: [] },
      featureCount: 0,
      bbox: null,
      visible: true,
      color: clip.color,
      rev: 1,
      source: clip.source,
      geometryTypes: ['Raster'],
      cluster: false,
      mode: 'raster',
      materialized: true,
      renderer: 'maplibre',
      dataFormat: 'geojson',
      raster: deepClone(clip.raster),
      ...(inheritedGroupId ? { groupId: inheritedGroupId } : {}),
    }
  } else {
    newLayer = makeResultLayer({
      id,
      name: candidateName,
      geojson: deepClone(clip.geojson),
      source: clip.source,
      color: clip.color,
      cluster: clip.cluster,
      mode: clip.mode,
      ...(clip.modeParams ? { modeParams: deepClone(clip.modeParams) } : {}),
    })
    if (clip.fillColor !== undefined) newLayer.fillColor = clip.fillColor
    if (clip.pointRadius !== undefined) newLayer.pointRadius = clip.pointRadius
    if (clip.pointStrokeWidth !== undefined) newLayer.pointStrokeWidth = clip.pointStrokeWidth
    if (clip.visualStyle) newLayer.visualStyle = deepClone(clip.visualStyle)
    if (clip.thematic) newLayer.thematic = deepClone(clip.thematic)
    if (clip.chartSymbol) newLayer.chartSymbol = deepClone(clip.chartSymbol)
    if (clip.selectable === false) newLayer.selectable = false
    if (clip.showLegend === false) newLayer.showLegend = false
    if (clip.zoomRange) newLayer.zoomRange = deepClone(clip.zoomRange)
    // 剪贴板里的查询条件为空或等于全选条件（1=1）时不保存 / Do not persist empty or match-all (1=1) where filter from clipboard
    const pastedWhere = normalizeLayerWhere(clip.where)
    if (pastedWhere) newLayer.where = pastedWhere
    if (clip.reload) newLayer.reload = { ...clip.reload }
    if (typeof clip.sourcePath === 'string' && clip.sourcePath) newLayer.sourcePath = clip.sourcePath
    if (clip.opacity != null) newLayer.opacity = clip.opacity
    // 聚合显示：显式还原开关（false 也要覆盖 makeResultLayer 的重合点自动检测）与重合值 / Restore explicit cluster toggle (even false overrides makeResultLayer auto-detection) and tolerance
    if (typeof clip.cluster === 'boolean') newLayer.cluster = clip.cluster
    if (clip.clusterTolerance != null) newLayer.clusterTolerance = clip.clusterTolerance
    if (inheritedGroupId) newLayer.groupId = inheritedGroupId
  }

  const next = state.layers.slice()
  if (targetIdx >= 0) {
    // state.layers 末尾在地图最上层：插入到目标图层上方（targetIdx + 1） / state.layers end is topmost on map: insert directly above target layer (targetIdx + 1)
    next.splice(targetIdx + 1, 0, newLayer)
  } else {
    next.push(newLayer)
  }
  state.layers = next
  return newLayer
}

function inferFieldType(values: unknown[]): string {
  let hasNum = false
  let hasStr = false
  let hasBool = false
  let hasObj = false
  for (const v of values) {
    if (v == null || v === '') continue
    if (typeof v === 'number' && Number.isFinite(v)) hasNum = true
    else if (typeof v === 'boolean') hasBool = true
    else if (typeof v === 'object') hasObj = true
    else hasStr = true
  }
  if (hasObj) return 'JSON'
  if (hasStr) return 'String'
  if (hasNum) return 'Number'
  if (hasBool) return 'Boolean'
  return 'Null'
}

function formatSample(v: unknown): string {
  if (v == null) return ''
  if (typeof v === 'string') return v.length > 60 ? `${v.slice(0, 60)}…` : v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  try {
    const s = JSON.stringify(v)
    return s.length > 60 ? `${s.slice(0, 60)}…` : s
  } catch {
    return String(v)
  }
}

/** 符号系统分类方法可读名称。 / Human-readable labels for thematic classification methods. */
const CLASSIFY_METHOD_LABELS: Record<string, string> = {
  jenks: '自然断点',
  quantile: '分位数',
  equal: '等间距',
  category: '分类',
  manual: '自定义区间',
}

/** 图表符号类型可读名称。 / Human-readable labels for chart symbol types. */
const CHART_TYPE_LABELS: Record<string, string> = {
  pie: '饼形',
  bar: '条形',
}

/** 样式预设 id → 中文名（与 map-style-presets.ts 的 MAP_STYLE_PRESETS 对齐）。 / Style preset ID → Chinese display name (aligned with MAP_STYLE_PRESETS in map-style-presets.ts). */
const PRESET_NAME_ZH: Record<string, string> = {
  'simple-line': '简单线条',
  'colorful-border': '缤纷边界',
  'cyber-neon': '赛博霓虹',
  'aurora-ice': '极光冰蓝',
  'forest-earth': '森林大地',
  'warm-sunset': '暖阳热土',
  'high-contrast': '高对比度',
  'royal-prism': '优雅紫韵',
}

/** 归纳图层的符号系统配置为一句可读摘要。 / Summarize a layer's symbology configuration into a single readable phrase. */
function summarizeSymbology(layer: GisLayer): string {
  if (layer.mode === 'tile' && layer.tile) {
    if (layer.tile.tileKind === 'vector') {
      const total = layer.tile.sublayers?.length ?? 0
      const visible = layer.tile.sublayers?.filter((s) => s.visible !== false).length ?? 0
      return `矢量瓦片 (${total} 个子图层，${visible} 个可见)`
    }
    return '栅格瓦片'
  }
  if (layer.thematic) {
    const t = layer.thematic
    const methodLabel = CLASSIFY_METHOD_LABELS[t.method] ?? t.method
    if (t.method === 'category') {
      return `分类色彩: ${t.field} (${(t.categories ?? []).length} 类)`
    }
    return `分级色彩: ${t.field} (${methodLabel}, ${t.colors.length} 级)`
  }
  if (layer.chartSymbol?.enabled) {
    const typeLabel = CHART_TYPE_LABELS[layer.chartSymbol.type] ?? layer.chartSymbol.type
    const fieldCount = layer.chartSymbol.fields.length
    return `图表符号: ${typeLabel} (${fieldCount} 个字段)`
  }
  if (layer.visualStyle) {
    const presetName = PRESET_NAME_ZH[layer.visualStyle.presetId] ?? layer.visualStyle.presetId
    return `预设样式: ${presetName}`
  }
  return '单符号'
}

/** 归纳图层的保存位置/数据来源为一句可读描述。 / Summarize a layer's storage location / data origin into a readable phrase. */
function summarizeOrigin(layer: GisLayer): string {
  if (layer.mode === 'tile' && layer.tile) {
    const prov = layer.tile.provider === 'mbtiles' ? 'MBTiles' : 'PMTiles'
    const kind = layer.tile.tileKind === 'vector' ? '矢量' : '栅格'
    const src = layer.tile.sourcePath ?? layer.sourcePath
    return `本地${kind}瓦片 (${prov}${src ? `: ${src}` : ''})`
  }
  if (layer.mode === 'raster' && layer.raster) {
    return layer.source === 'online-raster' ? '在线栅格服务' : '栅格瓦片服务'
  }
  if (layer.mode === 'tile3d' && layer.tile3d) {
    const prov = layer.tile3d.provider
    if (layer.tile3d.sourcePath) return `3D Tiles (本地: ${layer.tile3d.sourcePath})`
    if (prov === 'cesium-ion') return '3D Tiles (Cesium Ion)'
    if (prov === 'google') return '3D Tiles (Google 实景)'
    return '3D Tiles 服务'
  }
  if (layer.duckTable) {
    return `DuckDB 内存表: ${layer.duckTable}`
  }
  switch (layer.source) {
    case 'postgis': return 'PostGIS 查询结果'
    case 'dataset': return '基础数据集'
    case 'gis-result': return '空间分析结果'
    case 'import': return '本地文件导入'
    case 'csv': return '本地 CSV 导入'
    case 'geojson': return 'GeoJSON 导入'
    case 'shp': return 'Shapefile 导入'
    case 'draw': return '绘制要素'
    case 'rgis': case 'project': return 'RustGIS 工程导入'
    case 'copy': return '剪贴板粘贴'
    case 'online-url': case 'online-raster': case 's3': return '在线服务导入'
    default: return layer.source || '内存'
  }
}

/** 计算定义查询过滤后的要素数（基于 GeoJSON 抽样数据；DuckDB 大图层仅为抽样集的过滤计数）。 / Count features matching the definition query (evaluated on in-memory GeoJSON; sample-only for unmaterialized DuckDB layers). */
function computeFilteredCount(layer: GisLayer): number {
  try {
    const ast = parseWhereExpr(layer.where!)
    const feats = layer.geojson?.features ?? []
    return feats.filter((f) => evaluateWhereExpr(ast, f.properties as Record<string, unknown> | null | undefined)).length
  } catch {
    return layer.featureCount
  }
}

/** 图层数据来自的文件名或表名：数据库源图层取表名，本地文件图层取路径里的文件名（兼容 Windows 路径分隔符）。 / Return source table name (DB layers) or basename (local file layers, supporting Windows separators). */
function sourceNameOf(layer: GisLayer): string | undefined {
  if (layer.reload?.kind === 'db') return layer.reload.table
  if (!layer.sourcePath) return undefined
  return layer.sourcePath.split(/[\\/]/).pop() || undefined
}

/** 构造右键「属性...」弹窗所需的完整图层元数据与字段结构。 / Build full layer metadata and field schema for the layer "Properties..." dialog. */
export function inspectLayerMetadata(layer: GisLayer): LayerMetadataResponse {
  const feats = (layer.geojson?.features ?? []).slice(0, 120)
  const colValues = new Map<string, unknown[]>()
  for (const f of feats) {
    const props = f?.properties as Record<string, unknown> | null | undefined
    if (!props) continue
    for (const [k, v] of Object.entries(props)) {
      if (k.startsWith('__')) continue
      let arr = colValues.get(k)
      if (!arr) {
        arr = []
        colValues.set(k, arr)
      }
      arr.push(v)
    }
  }
  const fields: LayerFieldMeta[] = []
  if (layer.mode === 'tile' && layer.tile) {
    const seen = new Set<string>()
    for (const sl of layer.tile.sublayers ?? []) {
      for (const f of sl.fields ?? []) {
        if (seen.has(f)) continue
        seen.add(f)
        fields.push({ name: f, type: 'String', sample: `子图层 ${sl.label ?? sl.id}` })
      }
    }
  } else {
    for (const [name, vals] of colValues.entries()) {
      const firstNonNull = vals.find((v) => v != null && v !== '')
      fields.push({
        name,
        type: inferFieldType(vals),
        sample: formatSample(firstNonNull),
      })
    }
  }
  const bbox = layer.bbox && layer.bbox.length >= 4
    ? [layer.bbox[0], layer.bbox[1], layer.bbox[2], layer.bbox[3]] as [number, number, number, number]
    : null
  return {
    id: layer.id,
    name: layer.name,
    source: layer.source,
    mode: layer.mode,
    geometryTypes: layer.geometryTypes,
    featureCount: layer.featureCount,
    totalCount: layer.totalCount ?? layer.featureCount,
    materialized: layer.materialized,
    crs: 'EPSG:4326 (WGS-84)',
    bbox,
    ...(layer.groupId ? { groupId: layer.groupId } : {}),
    ...(layer.raster ? { raster: layer.raster } : {}),
    ...(layer.tile3d ? { tile3d: layer.tile3d } : {}),
    ...(layer.tile ? { tile: layer.tile } : {}),
    ...(layer.sourceGroup ? { sourceGroup: layer.sourceGroup } : {}),
    symbologySummary: summarizeSymbology(layer),
    origin: summarizeOrigin(layer),
    selectable: layer.selectable !== false,
    showLegend: layer.showLegend !== false,
    ...(layer.zoomRange ? { zoomRange: layer.zoomRange } : {}),
    where: layer.where ?? DEFAULT_LAYER_WHERE,
    /** 是否可从数据源重新加载（数据库源图层）：应用查询条件时按新条件重新查询，其余图层只在已加载数据上过滤。 / Whether reloadable from DB source (re-queries DB on filter change; other layers filter loaded features in memory). */
    reloadable: layer.reload?.kind === 'db',
    ...(sourceNameOf(layer) ? { sourceName: sourceNameOf(layer) } : {}),
    ...(layer.sourcePath ? { sourcePath: layer.sourcePath } : {}),
    ...(layer.where && layer.where.trim() ? { filteredCount: computeFilteredCount(layer) } : {}),
    ...(layer.mode !== 'raster' && layer.mode !== 'tile3d'
      ? { opacity: layer.opacity ?? layer.tile?.opacity ?? 1 }
      : {}),
    fields,
  }
}
