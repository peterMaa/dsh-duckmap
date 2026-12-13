import type { JSX } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import styles from './webgis.module.css'
import type { WebgisT } from './webgis-i18n.js'
import type {
  ChartLabelMode,
  ChartSizeMode,
  ChartSymbolSpec,
  ChartSymbolType,
  LayerSummary,
  LayerVisualStyle,
  StylePresetId,
  ThematicSpec,
} from './gis-types.js'
import {
  applyPresetToStyle,
  CHART_SERIES_COLORS,
  CONTINUOUS_COLOR_RAMPS,
  continuousRampGradient,
  DEFAULT_CONTINUOUS_RAMP_ID,
  defaultChartSymbol,
  defaultVisualStyle,
  formatGraduatedRange,
  getContinuousRamp,
  isDefaultVisualStyle,
  MAP_STYLE_PRESETS,
  pickDefaultLabelField,
  sampleContinuousRamp,
} from '../map-style-presets.js'
import { sessionUrl } from './sessionUrl.js'
import { DEFAULT_CLUSTER_TOLERANCE_M } from '../coincident-cluster.js'

const PERSIST_DEBOUNCE_MS = 180
/** 本地拖动/改色后的回显保护期，防止 1s 轮询在请求落盘前把控件弹回旧值。 / Local guard window after slider/color edits so 1s polling does not snap controls back before persistence completes. */
const LOCAL_GUARD_MS = 700

type SymbologyMode = 'single' | 'graduated' | 'cluster'
type GraduatedMethod = 'jenks' | 'quantile' | 'equal'

/** 根据标签主色明度自动选对比度高的光晕色（浅字配深晕、深字配白晕）。 / Pick high-contrast halo color automatically from label luminance (dark halo for light text, white halo for dark text). */
function autoHaloColor(hex: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  if (!m) return '#ffffff'
  const n = parseInt(m[1]!, 16)
  const r = (n >> 16) & 255
  const g = (n >> 8) & 255
  const b = n & 255
  const luminance = 0.299 * r + 0.587 * g + 0.114 * b
  return luminance >= 165 ? '#0f172a' : '#ffffff'
}

/** 格式化线宽：1.50 → 1.5px，1.75 → 1.75px，2.00 → 2px。 / Format stroke width: 1.50 -> 1.5px, 1.75 -> 1.75px, 2.00 -> 2px. */
function fmtWidthPx(w: number): string {
  return `${w.toFixed(2).replace(/\.00$/, '').replace(/(\.\d)0$/, '$1')}px`
}

/** 从 LayerSummary 派生当前有效 visualStyle（缺省回退至「简单线条」并继承图层底色）。 / Derive effective visualStyle from LayerSummary (falls back to default preset inheriting layer colors). */
function resolveInitialStyle(layer: LayerSummary): LayerVisualStyle {
  const detected = pickDefaultLabelField(layer.labelFields)
  if (layer.visualStyle) {
    return {
      ...layer.visualStyle,
      ...(layer.visualStyle.labelField ? {} : detected ? { labelField: detected } : {}),
    }
  }
  return defaultVisualStyle({
    strokeColor: layer.color,
    fillColor: layer.fillColor ?? layer.color,
    strokeWidth: layer.pointStrokeWidth,
    labelField: detected,
  })
}

/** 计算每一级的可读区间文案（如 `2 – 2.56`）。 / Build human-readable range labels for each graduated class (e.g. `2 – 2.56`). */
function classRangeLabels(th: ThematicSpec): string[] {
  const n = th.colors.length
  const out: string[] = []
  for (let i = 0; i < n; i++) {
    const lo = i === 0 ? (th.min ?? null) : (th.breaks[i - 1] ?? null)
    const hi = i === n - 1 ? (th.max ?? null) : (th.breaks[i] ?? null)
    out.push(formatGraduatedRange(lo, hi))
  }
  return out
}

export interface StyleDrawerProps {
  layer: LayerSummary
  sessionId?: string
  t: WebgisT
  onClose: () => void
  /** 60fps 乐观即时应用 visualStyle（直接刷新 MapLibre/Deck 画布并同步本地 layers 摘要）。 / 60fps optimistic visualStyle update (refreshes MapLibre/Deck canvas immediately and syncs local layer summary). */
  onOptimisticStyle: (layerId: string, next: LayerVisualStyle, clearThematic: boolean) => void
  /** 60fps 乐观即时应用分级色彩（ThematicSpec 或 undefined）。 / 60fps optimistic graduated color update (ThematicSpec or undefined). */
  onOptimisticThematic: (layerId: string, thematic: ThematicSpec | undefined) => void
  /** 乐观同步叠加图表符号配置（ChartSymbolSpec 或 undefined）。 / Optimistic overlay chart symbol sync (ChartSymbolSpec or undefined). */
  onOptimisticChart: (layerId: string, chart: ChartSymbolSpec | undefined) => void
  /** 乐观同步聚合显示设置（开关 / 重合值）：立即用缓存数据重建气泡，不重拉数据。 / Optimistic coincident-cluster sync (enabled / tolerance): rebuilds bubbles immediately from cached data. */
  onOptimisticCluster: (layerId: string, patch: { cluster?: boolean; clusterTolerance?: number }) => void
}

/**
 * 地图样式 / 符号系统右侧抽屉（全局唯一，与 AttributeDrawer 互斥）：
 * - 主要符号系统切换：单一符号（8 套预设 + 自定义色）/ 分级色彩（选字段、方法、分类数、8 套连续色带、反转色带、单级重改填充色）
 * - 通用边界、填充透明度、描边宽度（地名标注在图层面板右键菜单的「显示标注」里）
 * - 叠加图表符号（饼形 / 条形、多字段、按总和缩放或固定、4 种标注模式、背景与轮廓）
 *
 * Map Style / Symbology right drawer (singleton):
 * - Primary symbology: Single Symbol (8 presets + custom colors) / Graduated Colors (field, method, classes, 8 continuous ramps, reverse, per-class color override) / Cluster (for point layers)
 * - Border toggle, fill opacity, and stroke width (feature labels live in LayerPanel's "Show Labels" context submenu)
 * - Overlay chart symbols (pie / bar, multi-field, sum-scaled or fixed size, 4 label modes, background & outline)
 */
export function StyleDrawer(props: StyleDrawerProps): JSX.Element {
  const { layer, sessionId, t, onClose, onOptimisticStyle, onOptimisticThematic, onOptimisticChart, onOptimisticCluster } = props
  const isEn = t('meta.lang') === 'en'
  const labelFields = layer.labelFields ?? []
  const numericFields = layer.numericFields ?? []
  const isBigDeckArrow = layer.renderer === 'deck' && layer.dataFormat === 'arrow'
  const hasPolygon = layer.geometryTypes.some((g) => g.includes('Polygon'))
  const hasPoint = layer.geometryTypes.some((g) => g.includes('Point'))
  const hasLine = layer.geometryTypes.some((g) => g.includes('LineString'))
  const isLineOnly = hasLine && !hasPolygon && !hasPoint
  // ---- 聚合显示（重合值归并）：纯点、maplibre、原始点模式的图层才可用 / Coincident clustering: available only for pure-point MapLibre layers in 'points' mode ----
  const canCluster = layer.geometryTypes.length > 0
    && layer.geometryTypes.every((g) => g === 'Point' || g === 'MultiPoint')
    && layer.renderer !== 'deck'
    && (layer.mode ?? 'points') === 'points'
  /** 聚合显示当前开关（跟随图层摘要：乐观更新与 1s 轮询都会刷新这个 prop）。 / Current cluster enabled state (follows layer summary from optimistic updates and 1s polling). */
  const clusterOn = layer.cluster === true

  // ---- 单一符号与通用样式草稿 / Single-symbol & common visual style draft ----
  const [draft, setDraft] = useState<LayerVisualStyle>(() => resolveInitialStyle(layer))
  // ---- 主要符号系统模式（单一符号 | 分级色彩） / Primary symbology mode (single | graduated) ----
  const [mode, setMode] = useState<SymbologyMode>(() =>
    layer.thematic && layer.thematic.method !== 'category' ? 'graduated' : 'single',
  )
  /** 主要符号系统展示态：聚合开启时第三张卡片激活（与单一/分级互斥）。 / Active primary symbology card: 'cluster' overrides single/graduated when clustering is on. */
  const activeMode: SymbologyMode = clusterOn ? 'cluster' : mode
  // ---- 分级色彩草稿状态 / Graduated colors draft state ----
  const [gradField, setGradField] = useState<string>(() => layer.thematic?.field || numericFields[0] || '')
  const [gradMethod, setGradMethod] = useState<GraduatedMethod>(() =>
    layer.thematic?.method === 'quantile' || layer.thematic?.method === 'equal' ? layer.thematic.method : 'jenks',
  )
  const [gradClasses, setGradClasses] = useState<number>(() =>
    layer.thematic && layer.thematic.colors.length >= 2 ? layer.thematic.colors.length : 5,
  )
  const [gradRamp, setGradRamp] = useState<string>(() =>
    getContinuousRamp(layer.thematic?.ramp)?.id ?? DEFAULT_CONTINUOUS_RAMP_ID,
  )
  const [gradReversed, setGradReversed] = useState<boolean>(() => layer.thematic?.reversed === true)
  const [gradSpec, setGradSpec] = useState<ThematicSpec | undefined>(() => layer.thematic)
  const [gradErr, setGradErr] = useState<string>('')
  const [gradBusy, setGradBusy] = useState<boolean>(false)
  /** 图 2 风格的「填充对象」选择：'all' 表示全部级，数字下标表示指定某一级。 / Target class selector for fill override: 'all' for all classes, or numeric index for a single class. */
  const [fillTarget, setFillTarget] = useState<'all' | number>('all')

  // ---- 叠加图表符号草稿 / Overlay chart symbol draft ----
  const [chartDraft, setChartDraft] = useState<ChartSymbolSpec | undefined>(() => layer.chartSymbol)

  // ---- 聚合显示（重合值）草稿：跟随图层摘要回显，输入期本地保护 / Cluster tolerance draft: follows layer summary with local edit guard ----
  const [tolDraft, setTolDraft] = useState<string>(() => String(layer.clusterTolerance ?? DEFAULT_CLUSTER_TOLERANCE_M))

  const lastEditAtRef = useRef<number>(0)
  const lastChartEditAtRef = useRef<number>(0)
  const lastLayerIdRef = useRef<string>(layer.id)
  const pendingStyleRef = useRef<{ layerId: string; style: LayerVisualStyle; clearThematic: boolean } | null>(null)
  const styleTimerRef = useRef<number | null>(null)
  const pendingChartRef = useRef<{ layerId: string; chart: ChartSymbolSpec | null } | null>(null)
  const chartTimerRef = useRef<number | null>(null)
  const thematicReqSeq = useRef<number>(0)
  const lastClusterEditAtRef = useRef<number>(0)
  const pendingClusterRef = useRef<{ layerId: string; patch: { cluster?: boolean; clusterTolerance?: number } } | null>(null)
  const clusterTimerRef = useRef<number | null>(null)

  const sendStylePersist = (layerId: string, style: LayerVisualStyle, clearThematic: boolean): void => {
    void fetch(sessionUrl(sessionId, '/webgis/layer-action'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: layerId,
        action: 'set-style',
        visualStyle: style,
        ...(clearThematic ? { clearThematic: true } : {}),
      }),
    }).catch((err: unknown) => {
      console.warn('[StyleDrawer] 保存地图样式失败', err)
    })
  }

  const sendChartPersist = (layerId: string, chart: ChartSymbolSpec | null): void => {
    void fetch(sessionUrl(sessionId, '/webgis/layer-action'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: layerId,
        action: 'set-chart',
        chartSymbol: chart,
      }),
    }).catch((err: unknown) => {
      console.warn('[StyleDrawer] 保存图表符号失败', err)
    })
  }

  // ---- 聚合显示（重合值归并）提交：乐观更新（用缓存数据重建气泡）+ 落盘 update-props / Submit cluster settings: optimistic bubble rebuild from cache + persist via update-props ----
  const sendClusterPersist = (layerId: string, patch: { cluster?: boolean; clusterTolerance?: number }): void => {
    void fetch(sessionUrl(sessionId, '/webgis/layer-action'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: layerId, action: 'update-props', ...patch }),
    }).catch((err: unknown) => {
      console.warn('[StyleDrawer] 保存聚合显示设置失败', err)
    })
  }

  /** 开关是离散动作：立即乐观重建 + 落盘，无需防抖。 / Toggle is discrete: rebuild optimistically and persist immediately without debounce. */
  const applyCluster = (patch: { cluster?: boolean; clusterTolerance?: number }): void => {
    onOptimisticCluster(layer.id, patch)
    sendClusterPersist(layer.id, patch)
  }

  /** 重合值输入：防抖 180ms 提交，连续敲键盘只触发一次气泡重建与一次落盘。 / Debounce tolerance input by 180ms so rapid typing triggers a single bubble rebuild and persist. */
  const commitTolerance = (raw: string): void => {
    const n = Math.round(Number(raw))
    const tol = Number.isFinite(n) && n > 0 ? Math.max(1, Math.min(10_000, n)) : DEFAULT_CLUSTER_TOLERANCE_M
    lastClusterEditAtRef.current = Date.now()
    pendingClusterRef.current = { layerId: layer.id, patch: { cluster: true, clusterTolerance: tol } }
    if (clusterTimerRef.current !== null) window.clearTimeout(clusterTimerRef.current)
    clusterTimerRef.current = window.setTimeout(() => {
      clusterTimerRef.current = null
      const p = pendingClusterRef.current
      if (!p) return
      pendingClusterRef.current = null
      onOptimisticCluster(p.layerId, p.patch)
      sendClusterPersist(p.layerId, p.patch)
    }, PERSIST_DEBOUNCE_MS)
  }

  const flushPending = (): void => {
    if (styleTimerRef.current !== null) {
      window.clearTimeout(styleTimerRef.current)
      styleTimerRef.current = null
    }
    const ps = pendingStyleRef.current
    if (ps) {
      pendingStyleRef.current = null
      sendStylePersist(ps.layerId, ps.style, ps.clearThematic)
    }
    if (chartTimerRef.current !== null) {
      window.clearTimeout(chartTimerRef.current)
      chartTimerRef.current = null
    }
    const pc = pendingChartRef.current
    if (pc) {
      pendingChartRef.current = null
      sendChartPersist(pc.layerId, pc.chart)
    }
    if (clusterTimerRef.current !== null) {
      window.clearTimeout(clusterTimerRef.current)
      clusterTimerRef.current = null
    }
    const pcl = pendingClusterRef.current
    if (pcl) {
      pendingClusterRef.current = null
      sendClusterPersist(pcl.layerId, pcl.patch)
    }
  }

  // 切换绑定图层时重置草稿并冲刷上一层队列 / Flush pending edits for previous layer and reset drafts when bound layer changes
  useEffect(() => {
    if (lastLayerIdRef.current !== layer.id) {
      flushPending()
      lastLayerIdRef.current = layer.id
      lastEditAtRef.current = 0
      lastChartEditAtRef.current = 0
      lastClusterEditAtRef.current = 0
      setDraft(resolveInitialStyle(layer))
      const isGrad = !!layer.thematic && layer.thematic.method !== 'category'
      setMode(isGrad ? 'graduated' : 'single')
      setGradSpec(layer.thematic)
      setGradField(layer.thematic?.field || (layer.numericFields?.[0] ?? ''))
      setGradMethod(layer.thematic?.method === 'quantile' || layer.thematic?.method === 'equal' ? layer.thematic.method : 'jenks')
      setGradClasses(layer.thematic && layer.thematic.colors.length >= 2 ? layer.thematic.colors.length : 5)
      setGradRamp(getContinuousRamp(layer.thematic?.ramp)?.id ?? DEFAULT_CONTINUOUS_RAMP_ID)
      setGradReversed(layer.thematic?.reversed === true)
      setGradErr('')
      setFillTarget('all')
      setChartDraft(layer.chartSymbol)
      setTolDraft(String(layer.clusterTolerance ?? DEFAULT_CLUSTER_TOLERANCE_M))
      return
    }
    if (Date.now() - lastEditAtRef.current > LOCAL_GUARD_MS) {
      setDraft(resolveInitialStyle(layer))
      if (layer.thematic && layer.thematic.method !== 'category') {
        setGradSpec(layer.thematic)
      }
    }
    if (Date.now() - lastChartEditAtRef.current > LOCAL_GUARD_MS) {
      setChartDraft(layer.chartSymbol)
    }
    if (Date.now() - lastClusterEditAtRef.current > LOCAL_GUARD_MS) {
      setTolDraft(String(layer.clusterTolerance ?? DEFAULT_CLUSTER_TOLERANCE_M))
    }
  }, [layer.id, layer.visualStyle, layer.thematic, layer.chartSymbol, layer.color, layer.fillColor, layer.pointStrokeWidth, layer.labelFields, layer.numericFields, layer.clusterTolerance])

  useEffect(() => () => flushPending(), [])

  // ---- 提交单一符号/通用视觉样式 / Commit single-symbol & common visual style ----
  const commitStyle = (next: LayerVisualStyle, opts: { clearThematic?: boolean; immediate?: boolean } = {}): void => {
    const clearThematic = opts.clearThematic === true
    lastEditAtRef.current = Date.now()
    setDraft(next)
    onOptimisticStyle(layer.id, next, clearThematic)
    if (clearThematic) setGradSpec(undefined)
    if (opts.immediate) {
      if (styleTimerRef.current !== null) {
        window.clearTimeout(styleTimerRef.current)
        styleTimerRef.current = null
      }
      pendingStyleRef.current = null
      sendStylePersist(layer.id, next, clearThematic)
      return
    }
    const prevPending = pendingStyleRef.current
    pendingStyleRef.current = {
      layerId: layer.id,
      style: next,
      clearThematic: clearThematic || (prevPending?.layerId === layer.id && prevPending.clearThematic),
    }
    if (styleTimerRef.current !== null) window.clearTimeout(styleTimerRef.current)
    styleTimerRef.current = window.setTimeout(() => {
      styleTimerRef.current = null
      const p = pendingStyleRef.current
      if (!p) return
      pendingStyleRef.current = null
      sendStylePersist(p.layerId, p.style, p.clearThematic)
    }, PERSIST_DEBOUNCE_MS)
  }

  // ---- 提交分级色彩到 Host 计算断点与着色 / Submit graduated color request to host to compute class breaks & palette ----
  const requestGraduated = async (params: {
    field: string
    method: GraduatedMethod
    classes: number
    ramp: string
    reversed: boolean
    colors?: string[]
  }): Promise<void> => {
    if (!params.field) {
      setGradErr(t('style.gradNoNumericFields'))
      return
    }
    const seq = ++thematicReqSeq.current
    setGradBusy(true)
    setGradErr('')
    lastEditAtRef.current = Date.now()
    try {
      const res = await fetch(sessionUrl(sessionId, '/webgis/layer-action'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: layer.id,
          action: 'set-thematic',
          field: params.field,
          method: params.method,
          classes: params.classes,
          ramp: params.ramp,
          reversed: params.reversed,
          ...(params.colors ? { colors: params.colors } : {}),
        }),
      })
      const body = await res.json().catch(() => ({})) as { ok?: boolean; thematic?: ThematicSpec; message?: string }
      if (seq !== thematicReqSeq.current) return
      if (!res.ok || !body.ok || !body.thematic) {
        setGradErr(body.message || t('style.gradCalcFailed'))
        return
      }
      setGradSpec(body.thematic)
      onOptimisticThematic(layer.id, body.thematic)
    } catch (err) {
      if (seq === thematicReqSeq.current) {
        setGradErr(err instanceof Error ? err.message : t('style.gradCalcFailed'))
      }
    } finally {
      if (seq === thematicReqSeq.current) setGradBusy(false)
    }
  }

  const switchSymbologyMode = (nextMode: SymbologyMode): void => {
    if (nextMode === activeMode) return
    setGradErr('')
    if (nextMode === 'cluster') {
      // 开启「聚合显示」：与分级色彩互斥，先清专题配色；气泡按重合值归并（重合值默认 100 米，可调） / Enable clustering: mutually exclusive with graduated colors -> clear thematic first; merge coincident points within tolerance (default 100m)
      if (layer.thematic) {
        lastEditAtRef.current = Date.now()
        setGradSpec(undefined)
        onOptimisticThematic(layer.id, undefined)
        void fetch(sessionUrl(sessionId, '/webgis/layer-action'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: layer.id, action: 'set-thematic', thematic: null }),
        }).catch(() => {})
      }
      applyCluster({ cluster: true, clusterTolerance: layer.clusterTolerance ?? DEFAULT_CLUSTER_TOLERANCE_M })
      return
    }
    // 从聚合显示切回单一/分级：关闭聚合（mode 状态只记单一/分级，聚合激活态由 clusterOn 派生） / Switch back from cluster to single/graduated: disable clustering (active cluster state derives from clusterOn)
    if (clusterOn) applyCluster({ cluster: false })
    setMode(nextMode)
    if (nextMode === 'single') {
      lastEditAtRef.current = Date.now()
      setGradSpec(undefined)
      onOptimisticThematic(layer.id, undefined)
      void fetch(sessionUrl(sessionId, '/webgis/layer-action'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: layer.id, action: 'set-thematic', thematic: null }),
      }).catch(() => {})
      return
    }
    // 切换至「分级色彩」：默认给一个不透明一点的填充可见度（若当前为极淡 15%，用户可再微调） / Switch to graduated colors: boost fillOpacity to 0.72 if currently very faint (< 0.25)
    const targetField = gradField && numericFields.includes(gradField) ? gradField : (numericFields[0] ?? '')
    if (!targetField) {
      setGradErr(t('style.gradNoNumericFields'))
      return
    }
    setGradField(targetField)
    if (draft.fillOpacity < 0.25) {
      commitStyle({ ...draft, fillOpacity: 0.72 }, { immediate: true })
    }
    void requestGraduated({
      field: targetField,
      method: gradMethod,
      classes: gradClasses,
      ramp: gradRamp,
      reversed: gradReversed,
    })
  }

  const onChangeGradField = (field: string): void => {
    setGradField(field)
    setFillTarget('all')
    void requestGraduated({ field, method: gradMethod, classes: gradClasses, ramp: gradRamp, reversed: gradReversed })
  }

  const onChangeGradMethod = (method: GraduatedMethod): void => {
    setGradMethod(method)
    setFillTarget('all')
    void requestGraduated({ field: gradField, method, classes: gradClasses, ramp: gradRamp, reversed: gradReversed })
  }

  const onChangeGradClasses = (raw: number): void => {
    const classes = Math.max(2, Math.min(12, Math.round(raw || 5)))
    setGradClasses(classes)
    setFillTarget('all')
    void requestGraduated({ field: gradField, method: gradMethod, classes, ramp: gradRamp, reversed: gradReversed })
  }

  const onSelectGradRamp = (rampId: string): void => {
    setGradRamp(rampId)
    if (gradSpec && gradSpec.field === gradField) {
      // 乐观即时刷新颜色，同时落盘 / Refresh ramp colors optimistically and persist to host
      const nextColors = sampleContinuousRamp(rampId, gradSpec.colors.length, gradReversed)
      const nextSpec: ThematicSpec = { ...gradSpec, colors: nextColors, ramp: rampId, reversed: gradReversed }
      lastEditAtRef.current = Date.now()
      setGradSpec(nextSpec)
      onOptimisticThematic(layer.id, nextSpec)
      void requestGraduated({
        field: gradField, method: gradMethod, classes: gradSpec.colors.length,
        ramp: rampId, reversed: gradReversed, colors: nextColors,
      })
    } else {
      void requestGraduated({ field: gradField, method: gradMethod, classes: gradClasses, ramp: rampId, reversed: gradReversed })
    }
  }

  const onToggleReverseRamp = (): void => {
    const nextRev = !gradReversed
    setGradReversed(nextRev)
    if (gradSpec && gradSpec.colors.length > 0) {
      const nextColors = [...gradSpec.colors].reverse()
      const nextSpec: ThematicSpec = { ...gradSpec, colors: nextColors, reversed: nextRev }
      lastEditAtRef.current = Date.now()
      setGradSpec(nextSpec)
      onOptimisticThematic(layer.id, nextSpec)
      void requestGraduated({
        field: gradField, method: gradMethod, classes: gradSpec.colors.length,
        ramp: gradRamp, reversed: nextRev, colors: nextColors,
      })
    } else if (gradField) {
      void requestGraduated({ field: gradField, method: gradMethod, classes: gradClasses, ramp: gradRamp, reversed: nextRev })
    }
  }

  const updateClassColor = (index: number | 'all', hex: string): void => {
    if (!gradSpec || gradSpec.colors.length === 0) return
    const nextColors = index === 'all'
      ? gradSpec.colors.map(() => hex)
      : gradSpec.colors.map((c, i) => (i === index ? hex : c))
    const nextSpec: ThematicSpec = { ...gradSpec, colors: nextColors }
    lastEditAtRef.current = Date.now()
    setGradSpec(nextSpec)
    onOptimisticThematic(layer.id, nextSpec)
    void requestGraduated({
      field: gradSpec.field,
      method: gradSpec.method === 'quantile' || gradSpec.method === 'equal' ? gradSpec.method : 'jenks',
      classes: nextColors.length,
      ramp: gradRamp,
      reversed: gradReversed,
      colors: nextColors,
    })
  }

  // ---- 单一符号控件回调 / Single-symbol control callbacks ----
  const onSelectPreset = (presetId: StylePresetId): void => {
    const next = applyPresetToStyle(presetId, draft)
    commitStyle(next, { clearThematic: true, immediate: true })
  }

  const onToggleBorder = (): void => {
    commitStyle({ ...draft, showBorder: !draft.showBorder }, { immediate: true })
  }

  const onFillOpacityChange = (pct: number): void => {
    const fillOpacity = Math.max(0, Math.min(1, Math.round(pct) / 100))
    commitStyle({ ...draft, fillOpacity })
  }

  const onStrokeWidthChange = (w: number): void => {
    const strokeWidth = Math.max(0, Math.min(6, Math.round(w * 100) / 100))
    commitStyle({ ...draft, strokeWidth })
  }

  const onStrokeColorChange = (strokeColor: string): void => {
    commitStyle({ ...draft, strokeColor })
  }

  const onFillColorChange = (fillColor: string): void => {
    const { palette: _drop, ...rest } = draft
    commitStyle({ ...rest, presetId: 'custom', fillColor }, { clearThematic: true })
  }

  const onLabelColorChange = (labelColor: string): void => {
    commitStyle({ ...draft, labelColor, labelHaloColor: autoHaloColor(labelColor) })
  }

  // ---- 叠加图表符号回调 / Overlay chart symbol callbacks ----
  const commitChart = (next: ChartSymbolSpec | undefined, immediate = false): void => {
    lastChartEditAtRef.current = Date.now()
    setChartDraft(next)
    onOptimisticChart(layer.id, next)
    if (immediate) {
      if (chartTimerRef.current !== null) {
        window.clearTimeout(chartTimerRef.current)
        chartTimerRef.current = null
      }
      pendingChartRef.current = null
      sendChartPersist(layer.id, next ?? null)
      return
    }
    pendingChartRef.current = { layerId: layer.id, chart: next ?? null }
    if (chartTimerRef.current !== null) window.clearTimeout(chartTimerRef.current)
    chartTimerRef.current = window.setTimeout(() => {
      chartTimerRef.current = null
      const p = pendingChartRef.current
      if (!p) return
      pendingChartRef.current = null
      sendChartPersist(p.layerId, p.chart)
    }, PERSIST_DEBOUNCE_MS)
  }

  const onAddChart = (): void => {
    if (numericFields.length === 0) return
    commitChart(defaultChartSymbol(numericFields), true)
  }

  const onRemoveChart = (): void => {
    commitChart(undefined, true)
  }

  const onChartTypeChange = (type: ChartSymbolType): void => {
    if (!chartDraft) return
    commitChart({ ...chartDraft, type }, true)
  }

  const onChartFieldChange = (idx: number, field: string): void => {
    if (!chartDraft) return
    const nextFields = chartDraft.fields.map((s, i) => (i === idx ? { ...s, field } : s))
    commitChart({ ...chartDraft, fields: nextFields }, true)
  }

  const onChartColorChange = (idx: number, color: string): void => {
    if (!chartDraft) return
    const nextFields = chartDraft.fields.map((s, i) => (i === idx ? { ...s, color } : s))
    commitChart({ ...chartDraft, fields: nextFields })
  }

  const onChartAddField = (): void => {
    if (!chartDraft || numericFields.length === 0 || chartDraft.fields.length >= 12) return
    const used = new Set(chartDraft.fields.map((f) => f.field))
    const nextField = numericFields.find((f) => !used.has(f)) ?? numericFields[0]!
    const color = CHART_SERIES_COLORS[chartDraft.fields.length % CHART_SERIES_COLORS.length]!
    commitChart({ ...chartDraft, fields: [...chartDraft.fields, { field: nextField, color }] }, true)
  }

  const onChartRemoveField = (idx: number): void => {
    if (!chartDraft || chartDraft.fields.length <= 1) return
    commitChart({ ...chartDraft, fields: chartDraft.fields.filter((_, i) => i !== idx) }, true)
  }

  const onResetDefault = (): void => {
    const detected = pickDefaultLabelField(labelFields)
    const def = defaultVisualStyle(detected ? { labelField: detected } : undefined)
    setMode('single')
    setGradSpec(undefined)
    setGradErr('')
    commitStyle(def, { clearThematic: true, immediate: true })
    if (chartDraft) commitChart(undefined, true)
  }

  const rangeLabels = useMemo(() => (gradSpec ? classRangeLabels(gradSpec) : []), [gradSpec])

  const selectedFillColor = useMemo(() => {
    if (!gradSpec || gradSpec.colors.length === 0) return '#3b82f6'
    if (fillTarget === 'all') return gradSpec.colors[Math.floor(gradSpec.colors.length / 2)] ?? gradSpec.colors[0]!
    return gradSpec.colors[fillTarget] ?? gradSpec.colors[0]!
  }, [gradSpec, fillTarget])

  const atDefault = isDefaultVisualStyle(draft) && !gradSpec && !layer.thematic && !chartDraft
  const opacityPct = Math.round(draft.fillOpacity * 100)

  return (
    <aside className={styles.styleDrawer} aria-label={t('style.drawerTitle')}>
      <div className={styles.attrDrawerHead}>
        <div className={styles.attrDrawerTitle} title={layer.name}>
          {t('style.headerTitle', { name: layer.name })}
        </div>
        <button
          type="button"
          className={styles.attrDrawerClose}
          onClick={onClose}
          title={t('attr.close')}
          aria-label={t('attr.close')}
        >
          ×
        </button>
      </div>

      <div className={styles.styleDrawerBody}>
        {/* 0. 主要符号系统切换：单一符号 | 分级色彩 | 聚合显示（纯点图层） / 0. Primary symbology switcher: Single Symbol | Graduated Colors | Cluster (point layers) */}
        <section className={styles.styleSection}>
          <div className={styles.styleSectionTitle}>{t('style.symbologyTitle')}</div>
          <div
            className={styles.styleModeGrid}
            style={canCluster ? { gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' } : undefined}
          >
            <button
              type="button"
              className={`${styles.styleModeCard}${activeMode === 'single' ? ` ${styles.styleModeCardActive}` : ''}`}
              onClick={() => switchSymbologyMode('single')}
              aria-pressed={activeMode === 'single'}
            >
              <span className={styles.styleModeIconSingle} aria-hidden="true" />
              <span className={styles.styleModeLabel}>{t('style.modeSingle')}</span>
            </button>
            <button
              type="button"
              className={`${styles.styleModeCard}${activeMode === 'graduated' ? ` ${styles.styleModeCardActive}` : ''}`}
              onClick={() => switchSymbologyMode('graduated')}
              aria-pressed={activeMode === 'graduated'}
            >
              <span className={styles.styleModeIconGrad} aria-hidden="true">
                <i style={{ background: '#fef0d9' }} />
                <i style={{ background: '#fc8d59' }} />
                <i style={{ background: '#b30000' }} />
              </span>
              <span className={styles.styleModeLabel}>{t('style.modeGraduated')}</span>
            </button>
            {canCluster && (
              <button
                type="button"
                className={`${styles.styleModeCard}${activeMode === 'cluster' ? ` ${styles.styleModeCardActive}` : ''}`}
                onClick={() => switchSymbologyMode('cluster')}
                aria-pressed={activeMode === 'cluster'}
              >
                <svg viewBox="0 0 24 18" width="24" height="18" aria-hidden="true">
                  <circle cx="9" cy="9" r="7" fill="currentColor" />
                  <circle cx="19" cy="5.5" r="3.4" fill="currentColor" opacity="0.55" />
                  <circle cx="18.5" cy="13.5" r="2.6" fill="currentColor" opacity="0.4" />
                </svg>
                <span className={styles.styleModeLabel}>{t('style.modeCluster')}</span>
              </button>
            )}
          </div>
        </section>

        {/* 1A. 单一符号：8 套着色方案预设 / 1A. Single Symbol: 8 color scheme presets */}
        {activeMode === 'single' && (
          <section className={styles.styleSection}>
            <div className={styles.styleSectionTitle}>{t('style.presetsTitle')}</div>
            <div className={styles.stylePresetGrid}>
              {MAP_STYLE_PRESETS.map((preset) => {
                const active = draft.presetId === preset.id
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className={`${styles.stylePresetCard}${active ? ` ${styles.stylePresetCardActive}` : ''}`}
                    onClick={() => onSelectPreset(preset.id)}
                    aria-pressed={active}
                  >
                    <span className={styles.styleSwatches} aria-hidden="true">
                      {preset.swatches.map((hex, idx) => (
                        <span
                          key={idx}
                          className={styles.styleSwatchDot}
                          style={{ backgroundColor: hex }}
                        />
                      ))}
                    </span>
                    <span className={styles.stylePresetName}>
                      {isEn ? preset.nameEn : preset.nameZh}
                    </span>
                  </button>
                )
              })}
            </div>
          </section>
        )}

        {/* 1B. 分级色彩：字段、方法、分类数、8 套连续色带 + 反转色带 + 单级重改填充色 / 1B. Graduated Colors: field, method, class count, 8 continuous ramps + reverse + per-class color override */}
        {activeMode === 'graduated' && (
          <section className={styles.styleSection}>
            {numericFields.length === 0 ? (
              <div className={styles.styleHint}>{t('style.gradNoNumericFields')}</div>
            ) : (
              <>
                <div className={styles.styleRow}>
                  <label className={styles.styleRowLabel} htmlFor={`grad-field-${layer.id}`}>
                    {t('style.gradField')}
                  </label>
                  <select
                    id={`grad-field-${layer.id}`}
                    className={styles.styleSelect}
                    value={gradField}
                    onChange={(e) => onChangeGradField(e.target.value)}
                  >
                    {numericFields.map((f) => (
                      <option key={f} value={f}>{f}</option>
                    ))}
                  </select>
                </div>

                <div className={styles.styleRow}>
                  <label className={styles.styleRowLabel} htmlFor={`grad-method-${layer.id}`}>
                    {t('style.gradMethod')}
                  </label>
                  <select
                    id={`grad-method-${layer.id}`}
                    className={styles.styleSelect}
                    value={gradMethod}
                    onChange={(e) => onChangeGradMethod(e.target.value as GraduatedMethod)}
                  >
                    <option value="jenks">{t('style.methodJenks')}</option>
                    <option value="quantile">{t('style.methodQuantile')}</option>
                    <option value="equal">{t('style.methodEqual')}</option>
                  </select>
                </div>

                <div className={styles.styleRow}>
                  <label className={styles.styleRowLabel} htmlFor={`grad-classes-${layer.id}`}>
                    {t('style.gradClasses')}
                  </label>
                  <input
                    id={`grad-classes-${layer.id}`}
                    type="number"
                    className={styles.styleNumInput}
                    min={2}
                    max={12}
                    step={1}
                    value={gradClasses}
                    onChange={(e) => onChangeGradClasses(Number(e.target.value))}
                  />
                </div>

                <div className={styles.styleRow}>
                  <span className={styles.styleSectionTitle}>{t('style.gradRampTitle')}</span>
                  <button
                    type="button"
                    className={`${styles.styleMiniBtn}${gradReversed ? ` ${styles.styleMiniBtnActive}` : ''}`}
                    onClick={onToggleReverseRamp}
                    aria-pressed={gradReversed}
                  >
                    {t('style.gradReverseRamp')}
                  </button>
                </div>

                <div className={styles.styleRampGrid}>
                  {CONTINUOUS_COLOR_RAMPS.map((ramp) => {
                    const active = gradRamp === ramp.id
                    return (
                      <button
                        key={ramp.id}
                        type="button"
                        className={`${styles.styleRampBtn}${active ? ` ${styles.styleRampBtnActive}` : ''}`}
                        title={isEn ? ramp.nameEn : ramp.nameZh}
                        aria-label={isEn ? ramp.nameEn : ramp.nameZh}
                        aria-pressed={active}
                        onClick={() => onSelectGradRamp(ramp.id)}
                      >
                        <span
                          className={styles.styleRampBar}
                          style={{ background: continuousRampGradient(ramp, gradReversed) }}
                        />
                      </button>
                    )
                  })}
                </div>

                {gradErr && <div className={styles.styleError}>{gradErr}</div>}

                {/* 分级区间列表：每级点击色块直接重新改填充颜色 / Graduated class list: click swatch on each class to override its fill color */}
                {gradSpec && gradSpec.colors.length > 0 && (
                  <>
                    <div className={styles.styleClassList}>
                      {gradSpec.colors.map((hex, idx) => (
                        <div key={idx} className={styles.styleClassRow}>
                          <label
                            className={styles.styleClassSwatch}
                            style={{ backgroundColor: hex }}
                            title={t('style.gradPickClassColor')}
                          >
                            <input
                              type="color"
                              className={styles.styleColorInput}
                              value={hex}
                              onChange={(e) => updateClassColor(idx, e.target.value)}
                              aria-label={`${rangeLabels[idx] ?? idx + 1}`}
                            />
                          </label>
                          <span className={styles.styleClassRange}>{rangeLabels[idx] ?? `#${idx + 1}`}</span>
                        </div>
                      ))}
                    </div>

                    {/* 图 2 风格：填充对象快捷改色（所有分类 / 任意单级） / Quick fill override box (all classes or any single class) */}
                    <div className={styles.styleFillOverrideBox}>
                      <div className={styles.styleRow}>
                        <span className={styles.styleRowLabel}>{t('style.gradFillTarget')}</span>
                        <select
                          className={styles.styleSelect}
                          value={String(fillTarget)}
                          onChange={(e) => {
                            const v = e.target.value
                            setFillTarget(v === 'all' ? 'all' : Number(v))
                          }}
                        >
                          <option value="all">{t('style.gradAllClasses')}</option>
                          {rangeLabels.map((lbl, idx) => (
                            <option key={idx} value={String(idx)}>{lbl}</option>
                          ))}
                        </select>
                      </div>
                      <label className={styles.styleFillColorWide} style={{ backgroundColor: selectedFillColor }}>
                        <input
                          type="color"
                          className={styles.styleColorInput}
                          value={selectedFillColor}
                          onChange={(e) => updateClassColor(fillTarget, e.target.value)}
                          aria-label={t('style.gradFillTarget')}
                        />
                      </label>
                    </div>
                  </>
                )}
                {gradBusy && <div className={styles.styleHint}>{t('attr.loading')}</div>}
              </>
            )}
          </section>
        )}

        {/* 1C. 聚合显示（纯点图层）：开关 + 重合值（米）+ 重合统计提示；放大不拆散、点击气泡看明细 / 1C. Coincident cluster (pure-point layers): toggle + tolerance (m) + stats; stays merged on zoom, click bubble for details */}
        {canCluster && activeMode === 'cluster' && (
          <section className={styles.styleSection}>
            <div className={styles.styleRow}>
              <span className={styles.styleRowLabel}>{t('style.clusterEnabled')}</span>
              <button
                type="button"
                role="switch"
                aria-checked={clusterOn}
                className={`${styles.styleSwitch}${clusterOn ? ` ${styles.styleSwitchOn}` : ''}`}
                onClick={() => applyCluster({ cluster: !clusterOn, ...(clusterOn ? {} : { clusterTolerance: layer.clusterTolerance ?? DEFAULT_CLUSTER_TOLERANCE_M }) })}
              >
                <span className={styles.styleSwitchThumb} />
              </button>
            </div>
            {clusterOn && (
              <>
                <div className={styles.styleRow}>
                  <span className={styles.styleRowLabel}>{t('style.clusterTolerance')}</span>
                  <span className={styles.styleToleranceWrap}>
                    <input
                      type="number"
                      min={1}
                      max={10000}
                      step={1}
                      className={styles.styleNumInput}
                      value={tolDraft}
                      onChange={(e) => {
                        setTolDraft(e.target.value)
                        commitTolerance(e.target.value)
                      }}
                      aria-label={t('style.clusterTolerance')}
                    />
                    <span className={styles.styleToleranceUnit}>{t('style.clusterToleranceUnit')}</span>
                  </span>
                </div>
                <div className={styles.styleHint}>{t('style.clusterHint')}</div>
                {layer.clusterStats && layer.clusterStats.total > 0 && (
                  <div className={styles.styleHint}>
                    {t('style.clusterStats', {
                      total: layer.clusterStats.total,
                      coincident: layer.clusterStats.coincident,
                      pct: Math.round((layer.clusterStats.coincident / layer.clusterStats.total) * 100),
                    })}
                  </div>
                )}
                <div className={styles.styleHint}>{t('style.clusterZoomHint')}</div>
              </>
            )}
          </section>
        )}

        {/* 2. 边界显示（地名标注已移到图层面板的右键菜单「显示标注」） / 2. Border visibility (feature labels moved to LayerPanel "Show Labels" context submenu) */}
        <section className={styles.styleSection}>
          <div className={styles.styleSectionTitle}>{t('style.borderSection')}</div>

          <div className={styles.styleRow}>
            <span className={styles.styleRowLabel}>{t('style.showBorder')}</span>
            <button
              type="button"
              role="switch"
              aria-checked={draft.showBorder}
              className={`${styles.styleSwitch}${draft.showBorder ? ` ${styles.styleSwitchOn}` : ''}`}
              onClick={onToggleBorder}
            >
              <span className={styles.styleSwitchThumb} />
            </button>
          </div>
        </section>

        {/* 3. 填充透明度 & 描边宽度 / 3. Fill opacity & stroke width */}
        <section className={styles.styleSection}>
          <div className={styles.styleSliderRow} title={isLineOnly ? t('style.fillOnlyPolygonOrPoint') : undefined}>
            <span className={`${styles.styleSliderLabel}${isLineOnly ? ` ${styles.styleMuted}` : ''}`}>
              {t('style.fillOpacity')}
            </span>
            <input
              type="range"
              className={styles.styleRange}
              min={0}
              max={100}
              step={1}
              value={opacityPct}
              disabled={isLineOnly}
              onChange={(e) => onFillOpacityChange(Number(e.target.value))}
              aria-label={t('style.fillOpacity')}
            />
            <span className={styles.styleSliderVal}>{opacityPct}%</span>
          </div>

          <div className={styles.styleSliderRow}>
            <span className={styles.styleSliderLabel}>{t('style.strokeWidth')}</span>
            <input
              type="range"
              className={styles.styleRange}
              min={0}
              max={5}
              step={0.25}
              value={Math.min(5, draft.strokeWidth)}
              onChange={(e) => onStrokeWidthChange(Number(e.target.value))}
              aria-label={t('style.strokeWidth')}
            />
            <span className={styles.styleSliderVal}>{fmtWidthPx(draft.strokeWidth)}</span>
          </div>
        </section>

        {/* 4. 自定义颜色（单一符号：线条/填充/地名；分级色彩：线条/地名） / 4. Custom colors (Single: stroke/fill/label; Graduated/Cluster: stroke/label) */}
        <section className={styles.styleSection}>
          <div className={styles.styleSectionTitle}>{t('style.customColors')}</div>
          <div className={activeMode === 'single' ? styles.styleColorGrid : styles.styleColorGridTwo}>
            <label className={styles.styleColorItem}>
              <span className={styles.styleColorLabel}>{t('style.colorStroke')}</span>
              <span className={styles.styleColorBox} style={{ backgroundColor: draft.strokeColor }}>
                <input
                  type="color"
                  className={styles.styleColorInput}
                  value={draft.strokeColor}
                  onChange={(e) => onStrokeColorChange(e.target.value)}
                  aria-label={t('style.colorStroke')}
                />
              </span>
            </label>

            {activeMode === 'single' && (
              <label
                className={`${styles.styleColorItem}${isLineOnly ? ` ${styles.styleMuted}` : ''}`}
                title={isLineOnly ? t('style.fillOnlyPolygonOrPoint') : undefined}
              >
                <span className={styles.styleColorLabel}>{t('style.colorFill')}</span>
                <span className={styles.styleColorBox} style={{ backgroundColor: draft.fillColor }}>
                  <input
                    type="color"
                    className={styles.styleColorInput}
                    value={draft.fillColor}
                    disabled={isLineOnly}
                    onChange={(e) => onFillColorChange(e.target.value)}
                    aria-label={t('style.colorFill')}
                  />
                </span>
              </label>
            )}

            <label className={styles.styleColorItem}>
              <span className={styles.styleColorLabel}>{t('style.colorLabel')}</span>
              <span className={styles.styleColorBox} style={{ backgroundColor: draft.labelColor }}>
                <input
                  type="color"
                  className={styles.styleColorInput}
                  value={draft.labelColor}
                  onChange={(e) => onLabelColorChange(e.target.value)}
                  aria-label={t('style.colorLabel')}
                />
              </span>
            </label>
          </div>
        </section>

        {/* 5. 叠加图表符号（图 3：饼形/条形、多字段、按总和缩放/固定、4 种标注、背景与轮廓） / 5. Overlay chart symbols (pie/bar, multi-field, sum-scaled/fixed size, 4 label modes, background & outline) */}
        <section className={styles.styleSection}>
          <div className={styles.styleRow}>
            <span className={styles.styleSectionTitle}>{t('style.chartSection')}</span>
            {chartDraft?.enabled ? (
              <button type="button" className={styles.styleMiniBtn} onClick={onRemoveChart}>
                {t('style.chartRemove')}
              </button>
            ) : (
              <button
                type="button"
                className={styles.styleMiniBtn}
                disabled={isBigDeckArrow || numericFields.length === 0}
                onClick={onAddChart}
              >
                {t('style.chartAdd')}
              </button>
            )}
          </div>

          {!chartDraft?.enabled && (isBigDeckArrow || numericFields.length === 0) && (
            <div className={styles.styleHint}>
              {isBigDeckArrow ? t('style.chartDisabledBig') : t('style.gradNoNumericFields')}
            </div>
          )}

          {chartDraft?.enabled && (
            <>
              <div className={styles.styleRow}>
                <span className={styles.styleRowLabel}>{t('style.chartType')}</span>
                <div className={styles.styleSegGroup} role="group" aria-label={t('style.chartType')}>
                  {(['pie', 'bar'] as const).map((tp) => (
                    <button
                      key={tp}
                      type="button"
                      className={`${styles.styleSegBtn}${chartDraft.type === tp ? ` ${styles.styleSegBtnActive}` : ''}`}
                      onClick={() => onChartTypeChange(tp)}
                      aria-pressed={chartDraft.type === tp}
                    >
                      {t(tp === 'pie' ? 'style.chartPie' : 'style.chartBar')}
                    </button>
                  ))}
                </div>
              </div>

              <div className={styles.styleSubLabel}>{t('style.chartFields')}</div>
              <div className={styles.styleChartFieldList}>
                {chartDraft.fields.map((series, idx) => (
                  <div key={idx} className={styles.styleChartFieldRow}>
                    <select
                      className={styles.styleChartFieldSelect}
                      value={series.field}
                      onChange={(e) => onChartFieldChange(idx, e.target.value)}
                    >
                      {numericFields.map((f) => (
                        <option key={f} value={f}>{f}</option>
                      ))}
                    </select>
                    <label className={styles.styleChartColorBox} style={{ backgroundColor: series.color }}>
                      <input
                        type="color"
                        className={styles.styleColorInput}
                        value={series.color}
                        onChange={(e) => onChartColorChange(idx, e.target.value)}
                        aria-label={series.field}
                      />
                    </label>
                    {chartDraft.fields.length > 1 && (
                      <button
                        type="button"
                        className={styles.styleChartDelBtn}
                        onClick={() => onChartRemoveField(idx)}
                        title={t('style.chartRemoveField')}
                        aria-label={t('style.chartRemoveField')}
                      >
                        ×
                      </button>
                    )}
                  </div>
                ))}
                <button
                  type="button"
                  className={styles.styleAddFieldBtn}
                  disabled={chartDraft.fields.length >= 12 || numericFields.length === 0}
                  onClick={onChartAddField}
                >
                  {t('style.chartAddField')}
                </button>
              </div>

              {/* 大小（按总和缩放 / 固定） / Size (scaled by sum / fixed) */}
              <div className={styles.styleRow}>
                <span className={styles.styleRowLabel}>{t('style.chartSize')}</span>
                <select
                  className={styles.styleSelect}
                  value={chartDraft.sizeMode}
                  onChange={(e) => commitChart({ ...chartDraft, sizeMode: e.target.value as ChartSizeMode }, true)}
                >
                  <option value="sum">{t('style.chartSizeSum')}</option>
                  <option value="fixed">{t('style.chartSizeFixed')}</option>
                </select>
              </div>

              {chartDraft.sizeMode === 'sum' ? (
                <div className={styles.styleSizePairRow}>
                  <label className={styles.styleSizeBox}>
                    <span>{t('style.chartMinSize')}</span>
                    <input
                      type="number"
                      className={styles.styleNumInputSm}
                      min={8}
                      max={96}
                      value={chartDraft.minSize}
                      onChange={(e) => {
                        const minSize = Math.max(8, Math.min(96, Number(e.target.value) || 8))
                        commitChart({ ...chartDraft, minSize, maxSize: Math.max(minSize, chartDraft.maxSize) })
                      }}
                    />
                    <em>px</em>
                  </label>
                  <label className={styles.styleSizeBox}>
                    <span>{t('style.chartMaxSize')}</span>
                    <input
                      type="number"
                      className={styles.styleNumInputSm}
                      min={12}
                      max={120}
                      value={chartDraft.maxSize}
                      onChange={(e) => {
                        const maxSize = Math.max(chartDraft.minSize, Math.min(120, Number(e.target.value) || 48))
                        commitChart({ ...chartDraft, maxSize })
                      }}
                    />
                    <em>px</em>
                  </label>
                </div>
              ) : (
                <div className={styles.styleSizePairRow}>
                  <label className={styles.styleSizeBox}>
                    <span>{t('style.chartFixedPx')}</span>
                    <input
                      type="number"
                      className={styles.styleNumInputSm}
                      min={12}
                      max={120}
                      value={chartDraft.fixedSize}
                      onChange={(e) => {
                        const fixedSize = Math.max(12, Math.min(120, Number(e.target.value) || 32))
                        commitChart({ ...chartDraft, fixedSize })
                      }}
                    />
                    <em>px</em>
                  </label>
                </div>
              )}

              {/* 标注（无 / Value / 百分比 / Value 和百分比） / Chart labels (None / Value / Percent / Value & Percent) */}
              <div className={styles.styleRow}>
                <span className={styles.styleRowLabel}>{t('style.chartLabel')}</span>
                <select
                  className={styles.styleSelect}
                  value={chartDraft.labelMode}
                  onChange={(e) => commitChart({ ...chartDraft, labelMode: e.target.value as ChartLabelMode }, true)}
                >
                  <option value="none">{t('style.chartLabelNone')}</option>
                  <option value="value">{t('style.chartLabelValue')}</option>
                  <option value="percent">{t('style.chartLabelPercent')}</option>
                  <option value="value_percent">{t('style.chartLabelValuePercent')}</option>
                </select>
              </div>

              {/* 背景与轮廓 / Background & outline */}
              <div className={styles.styleRow}>
                <label className={styles.styleCheckLabel}>
                  <input
                    type="checkbox"
                    checked={chartDraft.showBackground}
                    onChange={(e) => commitChart({ ...chartDraft, showBackground: e.target.checked }, true)}
                  />
                  <span>{t('style.chartBackground')}</span>
                </label>
                <label className={styles.styleColorBox} style={{ backgroundColor: chartDraft.backgroundColor }}>
                  <input
                    type="color"
                    className={styles.styleColorInput}
                    value={chartDraft.backgroundColor}
                    disabled={!chartDraft.showBackground}
                    onChange={(e) => commitChart({ ...chartDraft, backgroundColor: e.target.value })}
                    aria-label={t('style.chartBackground')}
                  />
                </label>
              </div>

              <div className={styles.styleRow}>
                <span className={styles.styleRowLabel}>{t('style.chartOutline')}</span>
                <div className={styles.styleOutlineRight}>
                  <label className={styles.styleColorBox} style={{ backgroundColor: chartDraft.outlineColor }}>
                    <input
                      type="color"
                      className={styles.styleColorInput}
                      value={chartDraft.outlineColor}
                      onChange={(e) => commitChart({ ...chartDraft, outlineColor: e.target.value })}
                      aria-label={t('style.chartOutline')}
                    />
                  </label>
                  <input
                    type="number"
                    className={styles.styleNumInputSm}
                    min={0}
                    max={4}
                    step={0.25}
                    value={chartDraft.outlineWidth}
                    onChange={(e) => {
                      const outlineWidth = Math.max(0, Math.min(4, Number(e.target.value) || 0))
                      commitChart({ ...chartDraft, outlineWidth })
                    }}
                  />
                  <span className={styles.styleUnit}>px</span>
                </div>
              </div>
            </>
          )}
        </section>
      </div>

      <div className={styles.styleDrawerFoot}>
        <button
          type="button"
          className={styles.styleResetBtn}
          disabled={atDefault}
          onClick={onResetDefault}
        >
          {t('style.resetDefault')}
        </button>
      </div>
    </aside>
  )
}
