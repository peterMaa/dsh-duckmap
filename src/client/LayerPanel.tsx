import type { JSX } from 'react'
import { type ChangeEvent, type ComponentType, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, useEffect, useRef, useState } from 'react'
import type { Map as MapLibreMap } from 'maplibre-gl'
import styles from './webgis.module.css'
import { sessionUrl } from './sessionUrl.js'
import { ensure } from './chunk-loader.js'
import { hideFileEntryToast, importBrowserFileToGis, openLayerSelectionDialog, showFileEntryToast, summarizeLoadToast } from './file-entry.js'
import { detectClientMediaKind, iframePanesStore, type ServerHtmlPaneEntry } from './html-panes-store.js'
import { AddOnlineServiceModal } from './AddOnlineServiceModal.js'
import { AddDatabaseModal } from './AddDatabaseModal.js'
import { LayerExportModal } from './LayerExportModal.js'
import { LayerPropertiesModal } from './LayerPropertiesModal.js'
import { prefillComposerDraft } from './composer-prefill.js'
import { hideHostSidebar, setChatMinimized, showHostSidebar, useChatMinimized, useHostSidebarCollapsed } from './gis-layout-store.js'
import { defaultVisualStyle, pickDefaultLabelField } from '../map-style-presets.js'
import { gcj02ToWgs84 } from '../crs-gcj02.js'
import type { BaseMapDef } from '../basemaps.js'
import type { DisplayMode, LayerGroup, LayerSummary, LayerVisualStyle } from './gis-types.js'
import type { WebgisT } from './webgis-i18n.js'

/** DrawToolbar（draw 懒 chunk）的 props（镜像自 DrawToolbar.tsx 实际签名）。 / Props of DrawToolbar (draw lazy chunk), mirroring the actual signature in DrawToolbar.tsx. */
interface DrawToolbarProps {
  mapRef: { current: MapLibreMap | null }
  sessionId?: string
  t: WebgisT
  onActiveChange: (active: boolean) => void
  onDone: () => void
}

/** 立即翻转某图层在地图上的显隐（乐观生效，不等服务器回显/轮询；幂等，回显后一致）。
 *  只翻 maplibre 层（含其 source/hex source 与 dataset 的 data source）；deck 特效/raw 层仍走服务器轮询。
 *
 * Instantly flip a layer's map visibility (optimistic, without waiting for server echo/polling; idempotent and
 * consistent once echoed). Only flips MapLibre layers (including their source/hex source and the dataset's data
 * source); deck effects/raw layers still rely on server polling.
 */
function applyMapVisibilityNow(map: MapLibreMap | null, id: string, vis: boolean): void {
  if (!map) return
  const want = vis ? 'visible' : 'none'
  const srcs = new Set([`gis-${id}`, `gis-${id}-hex`, `gis-${id}-raster-src`, `gis-${id}-tile-src`])
  if (id === 'dataset') srcs.add('data')
  for (const l of map.getStyle().layers as Array<{ id: string; source?: string }>) {
    if (l.source && srcs.has(l.source)) {
      try {
        map.setLayoutProperty(l.id, 'visibility', want)
      } catch {
        // 个别层类型无 visibility 属性：忽略 / Some layer kinds have no visibility property: ignore
      }
    }
  }
}

/** 大数显示：zh ≥1 万用「x.x 万」、≥1 亿用「x 亿」，否则原样（与历史逐字一致）；
 *  en 用千分位全数字（GIS 计数需精确，不用 k/M）。
 *
 * Large-number display: zh uses "x.x 万" from 10,000 and "x 亿" from 100,000,000, otherwise the raw number
 * (byte-identical to history); en uses fully grouped digits (GIS counts must be exact, so no k/M).
 */
function fmtCount(n: number, t: WebgisT): string {
  if (t('meta.lang') === 'en') return n.toLocaleString('en-US')
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(1).replace(/\.0$/, '')} 亿`
  if (n >= 10_000) return `${(n / 10_000).toFixed(1).replace(/\.0$/, '')} 万`
  return String(n)
}

/** 图层状态栏的几何类型：归并为点、线、面三类（按点线面排序、去重）；无法归类的类型原样保留。 / Geometry types in the layer status bar: collapsed into point/line/polygon (ordered and deduped); unrecognized types are kept as-is. */
function simpleGeometryTypes(types: string[], t: WebgisT): string {
  const out: string[] = []
  const add = (re: RegExp, key: 'layer.geomPoint' | 'layer.geomLine' | 'layer.geomPolygon'): void => {
    if (types.some((ty) => re.test(ty))) out.push(t(key))
  }
  add(/^Multi?Point$/, 'layer.geomPoint')
  add(/^Multi?LineString$/, 'layer.geomLine')
  add(/^Multi?Polygon$/, 'layer.geomPolygon')
  for (const ty of types) {
    if (!/^Multi?(Point|LineString|Polygon)$/.test(ty) && !out.includes(ty)) out.push(ty)
  }
  return out.join('/')
}

/** 面板默认位置（位于左侧 36px 控件轨右侧 10px，顶边与 NavigationControl 严格 12px 齐平）。 / Default panel position (10px right of the 36px control rail on the left, top edge exactly 12px aligned with NavigationControl). */
const PANEL_POS_DEFAULT = { x: 58, y: 12 }

/** 主程序图标表里的图标名称。 / Icon names in the host icon table. */
type HostIconName = 'panel-left-outline' | 'fullscreen-outline'

/** 右键菜单「显示标注」可调整的三项标注设置。 / The three label settings adjustable from the "Show Labels" context menu. */
type LabelStylePatch = Partial<Pick<LayerVisualStyle, 'showLabels' | 'labelField' | 'labelSize'>>

const LABEL_PATCH_KEYS: Array<keyof LabelStylePatch> = ['showLabels', 'labelField', 'labelSize']

function labelPatchMatches(style: LayerVisualStyle, patch: LabelStylePatch): boolean {
  return LABEL_PATCH_KEYS.every((k) => patch[k] === undefined || style[k] === patch[k])
}

/** 图层当前的完整样式；没有样式时按图层默认色生成（与符号系统抽屉的初始值一致）。 / Full current style of the layer; when absent, generated from the layer's default color (matching the symbol drawer's initial value). */
function resolveLayerStyle(layer: LayerSummary): LayerVisualStyle {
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

/**
 * 主程序原生图标：直接引用主程序图标表里的符号（16 像素），与主界面左上角按钮里的图标相同。
 * 图标表尚未载入时，先用形状相近的线条代替。
 *
 * Host-native icon: references a symbol in the host icon table directly (16px), the same as the icons in the
 * host UI's top-left buttons. When the icon table is not loaded yet, fall back to similarly shaped line icons.
 */
function HostIcon({ name }: { name: HostIconName }): JSX.Element {
  const symbolId = `dsw-icon-${name}-regular`
  if (typeof document !== 'undefined' && document.getElementById(symbolId)) {
    return (
      <svg width="16" height="16" aria-hidden="true">
        <use href={`#${symbolId}`} />
      </svg>
    )
  }
  return name === 'panel-left-outline' ? (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
      <rect x="1.5" y="1.5" width="13" height="13" rx="1" />
      <path d="M5.5 1.5V14.5" />
    </svg>
  ) : (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
      <path d="M6.5 1.5H3.5A2 2 0 0 0 1.5 3.5V6.5" />
      <path d="M1.5 9.5V12.5A2 2 0 0 0 3.5 14.5H6.5" />
      <path d="M9.5 14.5H12.5A2 2 0 0 0 14.5 12.5V9.5" />
      <path d="M14.5 6.5V3.5A2 2 0 0 0 12.5 1.5H9.5" />
    </svg>
  )
}

/** DuckMap 标志（黄色定位标里有一只鸭子），与品牌图标 duckmap-mark.svg 相同。 / DuckMap mark (a duck inside a yellow location pin), identical to the brand icon duckmap-mark.svg. */
function DuckMapMark(): JSX.Element {
  return (
    <svg
      className={styles.duckMapMark}
      width="14"
      height="18"
      viewBox="0 0 240 300"
      aria-hidden="true"
    >
      <path
        fill="#FFC83D"
        fillRule="evenodd"
        d="M32.93,177.22 A110,110 0 1 1 207.07,177.22 L120,290 Z M142.5,96.3 A55,55 0 1 0 131.3,137.9 C154,144 178,145 198,142 C212,140 212,110 198,108 C178,104 158,99 142.5,96.3 Z M111,90 A9,9 0 1 0 93,90 A9,9 0 1 0 111,90 Z"
      />
    </svg>
  )
}

/** 图层折叠悬浮图标：三层堆叠的图层符号。 / Collapsed-panel floating icon: a three-layer stacked layers symbol. */
function LayersIcon(): JSX.Element {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M12 2 2 7l10 5 10-5-10-5z" fill="currentColor" opacity="0.9" />
      <path d="m2 12 10 5 10-5" stroke="currentColor" strokeWidth="1.6" fill="none" />
      <path d="m2 17 10 5 10-5" stroke="currentColor" strokeWidth="1.6" fill="none" />
    </svg>
  )
}

/**
 * 图层面板：列出所有图层（dataset / result_* / db_* / import_*），支持显隐、右键菜单
 * （查看属性 / 导出 geojson|csv|shp / 删除）与文件导入（shp/zip/csv/geojson）。
 * 头部【出图】打开出图弹窗（MapView 持有，也可由 AI 工具 webgis_export_map 触发）；
 * 【创建】按钮按需展开绘图工具条（面板下方），创建要素保存为新图层。
 * 面板可收起为一个可拖动的悬浮图标；操作走 host 路由，变更由 MapView 的 1s 轮询回显。
 *
 * Layer panel: lists all layers (dataset / result_* / db_* / import_*), with visibility toggles, context menus
 * (view attributes / export geojson|csv|shp / delete), and file import (shp/zip/csv/geojson).
 * The header "Export Map" button opens the export dialog (owned by MapView, also triggered by AI tool
 * webgis_export_map); the "Create" button expands the drawing toolbar below the panel on demand, and created
 * features are saved as a new layer. The panel can collapse into a draggable floating icon; operations go through
 * host routes and changes echo back via MapView's 1s polling.
 */
export function LayerPanel(props: {
  layers: LayerSummary[]
  layerGroups?: LayerGroup[]
  /** 地图名称：打开的工程文件名或保存时输入的名称；未保存时为空。 / Map name: the opened project file name or the name entered on save; empty when unsaved. */
  mapName?: string | null
  layerClipboard?: { hasItem: boolean; name?: string; mode?: DisplayMode }
  selectionByLayer?: Record<string, { rowIndices?: number[]; totalCount: number }>
  sessionId?: string
  sessionCwd?: string
  baseMap?: BaseMapDef
  isGcj02?: boolean
  selectedCount?: number
  /** 地图容器实时宽高（px），用于动态防压盖自动收起/拉宽自动展开与拖拽边界钳制。 / Live map container width/height (px), used for overlap-prevention auto-collapse, widen-to-expand, and drag boundary clamping. */
  mapWidth?: number
  mapHeight?: number
  t: WebgisT
  onShowAttributes: (l: LayerSummary) => void
  onShowStyle: (l: LayerSummary) => void
  onZoomToLayer?: (l: LayerSummary) => void
  mapRef: { current: MapLibreMap | null }
  onDrawingActive: (active: boolean) => void
  onExportMap?: () => void
  onAskProjectImportMode?: (fileName: string) => Promise<'merge' | 'replace' | null>
  onZoomToTile3D?: (layerId: string) => void
  onRefreshState?: () => void
  /** 打开 SQL Console（可带图层 id 聚焦/预选）。 / Open SQL Console (optionally focused on a layer id). */
  onOpenSqlStudio?: (layerId?: string) => void
}): JSX.Element {
  /** 新开会话默认收起为精致 36px 胶囊；数据加载成功（图层数增加）时自动展开。 / New sessions start collapsed as a compact 36px pill; expands automatically when data loads successfully (layer count increases). */
  const [open, setOpen] = useState(() => props.layers.length > 0)
  const prevSessionIdRef = useRef(props.sessionId)
  const prevLayerCountRef = useRef(props.layers.length)
  /** 是否因地图容器过窄而触发了自动收起（拉宽到足够容纳时自动恢复展开；用户手动切换立即清零）。 / Whether auto-collapse was triggered because the map container is too narrow (auto-restores once widened enough; any manual toggle clears it immediately). */
  const autoCollapsedByWidthRef = useRef(false)
  /** 用户在窄地图下主动点开面板的显式意图标记（地图再次变窄或拉宽达标后清零）。 / Explicit user-intent marker for opening the panel on a narrow map (cleared when the map narrows again or widens enough). */
  const manualOpenAtNarrowRef = useRef(false)
  const [busy, setBusy] = useState(false)
  /** 清空所有图层二次确认弹框开关。 / Toggle for the clear-all-layers confirmation dialog. */
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false)
  /** DSH 主程序的左侧任务栏是否收起（收起时标题行才显示「显示左侧栏」按钮）。 / Whether the DSH host's left sidebar is collapsed (the title row shows "Show sidebar" only when collapsed). */
  const sidebarCollapsed = useHostSidebarCollapsed()
  /** 对话列是否已最小化（地图全屏）。 / Whether the chat column is minimized (map fullscreen). */
  const chatMinimized = useChatMinimized()
  /** 「保存」弹框开关与用户输入的项目名称。 / "Save" dialog toggle and the project name entered by the user. */
  const [saveDialogOpen, setSaveDialogOpen] = useState(false)
  const [saveProjectName, setSaveProjectName] = useState('')
  /** 「打开」与「添加」下拉菜单及「在线服务 / 数据库源」弹框状态。 / State of the "Open"/"Add" dropdown menus and the "Online services / Database sources" dialogs. */
  const [openMenuPos, setOpenMenuPos] = useState<{ x: number; y: number } | null>(null)
  const [addMenuPos, setAddMenuPos] = useState<{ x: number; y: number } | null>(null)
  const [onlineModalOpen, setOnlineModalOpen] = useState(false)
  const [dbModalOpen, setDbModalOpen] = useState(false)
  const projectFileRef = useRef<HTMLInputElement>(null)
  /** 绘图工具条是否展开（【新建】开关）。 / Whether the drawing toolbar is expanded (the "Create" toggle). */
  const [drawingOpen, setDrawingOpen] = useState(false)
  /** 面板自定义尺寸（null = 自适应：宽度由 CSS 决定、高度随内容）。 / Custom panel size (null = adaptive: width from CSS, height from content). */
  const [size, setSize] = useState<{ w?: number; h?: number } | null>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  /** 最小宽度：与 .layerPanel 默认宽（288px）对齐，保证 5 个等宽按钮在一行内舒适显示、不折行。 / Minimum width: matches the .layerPanel default (288px) so five equal-width buttons fit comfortably on one line without wrapping. */
  const PANEL_MIN_W = 288
  /** 面板右侧安全留白（px）。 / Safe padding on the right side of the panel (px). */
  const PANEL_RIGHT_SAFE = 12
  /** 底部安全区：避免拉到底把左下角底图切换器盖死。 / Bottom safe area: prevents dragging all the way down and covering the bottom-left basemap switcher. */
  const PANEL_BOTTOM_SAFE = 56
  /** 面板/悬浮图标的位置（拖拽更新；null = 默认位，面板与图标共用同一位置）。 / Position of the panel/floating icon (updated by dragging; null = default position, shared by panel and icon). */
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null)
  /** 实时地图容器尺寸快照（供拖拽/缩放闭包读取，兜底 window 尺寸）。 / Live map container size snapshot (read by drag/resize closures, falling back to window dimensions). */
  const availSizeRef = useRef({ w: 1024, h: 768 })
  availSizeRef.current = {
    w: props.mapWidth && props.mapWidth > 0
      ? props.mapWidth
      : (typeof window !== 'undefined' ? window.innerWidth : 1024),
    h: props.mapHeight && props.mapHeight > 0
      ? props.mapHeight
      : (typeof window !== 'undefined' ? window.innerHeight : 768),
  }

  const onDrawingActiveRef = useRef(props.onDrawingActive)
  onDrawingActiveRef.current = props.onDrawingActive
  const panelWidthNow = size?.w ?? PANEL_MIN_W
  const minExpandMapW = PANEL_POS_DEFAULT.x + panelWidthNow + PANEL_RIGHT_SAFE

  // 统一管理会话切换复位与数据加载成功自动展开（避免切换瞬间读到旧会话残余图层误展开）：
  // - 新开/切换会话：默认收起，清理绘制态/菜单/自适应标记；
  // - 同会话内图层数由少变多（0 → >0 拖入/打开/AI 上图/绘制保存）：若当前地图够宽则立即展开，
  //   若当前过窄则保持收起并置 autoCollapsedByWidthRef = true，拉宽后自动展开！
  // Session-switch resets and auto-expand on successful data load are handled together (prevents reading stale
  // layers from the previous session right after a switch):
  // - New/switched session: collapse by default and clear drawing state/menus/adaptive flags;
  // - Same session grows from few to many layers (0 -> >0 via drop/open/AI/created layer): expand immediately if
  //   the map is wide enough, otherwise stay collapsed with autoCollapsedByWidthRef = true and expand once widened.
  useEffect(() => {
    if (prevSessionIdRef.current !== props.sessionId) {
      prevSessionIdRef.current = props.sessionId
      onDrawingActiveRef.current(false)
      setDrawingOpen(false)
      setExportMenuPos(null)
      setSaveMenuPos(null)
      setMenu(null)
      setPos(null)
      setOpen(false)
      autoCollapsedByWidthRef.current = false
      manualOpenAtNarrowRef.current = false
      prevLayerCountRef.current = 0
      return
    }
    const prev = prevLayerCountRef.current
    const cur = props.layers.length
    prevLayerCountRef.current = cur
    if (cur > prev && cur > 0) {
      const mw = props.mapWidth ?? 0
      if (mw > 0 && mw < minExpandMapW) {
        autoCollapsedByWidthRef.current = true
      } else {
        autoCollapsedByWidthRef.current = false
        setOpen(true)
      }
    }
  }, [props.sessionId, props.layers.length, props.mapWidth, minExpandMapW])

  // 地图容器宽度动态变化防压盖：窄时自动收起（或先左移钳制），拉宽至足够容纳后自动恢复展开。 / Handle live map-container width changes against overlap: collapse when narrow (or clamp left first), and auto-expand once widened enough.
  const prevMapWidthRef = useRef(props.mapWidth ?? 0)
  useEffect(() => {
    const mw = props.mapWidth ?? 0
    const prevMw = prevMapWidthRef.current
    prevMapWidthRef.current = mw
    if (mw <= 0) return

    if (mw >= minExpandMapW) {
      manualOpenAtNarrowRef.current = false
      if (!open && autoCollapsedByWidthRef.current) {
        autoCollapsedByWidthRef.current = false
        if (pos && pos.x + panelWidthNow + PANEL_RIGHT_SAFE > mw) {
          const clampedX = Math.max(PANEL_POS_DEFAULT.x, mw - panelWidthNow - PANEL_RIGHT_SAFE)
          if (clampedX !== pos.x) setPos({ x: clampedX, y: pos.y })
        }
        setOpen(true)
        return
      }
      // 展开态若用户曾把面板拖太靠右，随地图变窄自动向左钳制回地图内，杜绝压盖右侧对话窗 / Expanded state: if the user dragged the panel too far right, clamp it back left into the map as the map narrows so it never covers the chat column
      if (open && pos && pos.x + panelWidthNow + PANEL_RIGHT_SAFE > mw) {
        const clampedX = Math.max(PANEL_POS_DEFAULT.x, mw - panelWidthNow - PANEL_RIGHT_SAFE)
        if (clampedX !== pos.x) setPos({ x: clampedX, y: pos.y })
      }
      return
    }

    // mw < minExpandMapW：即使锚定在默认左位置也无法容纳展开面板 / mw < minExpandMapW: the expanded panel does not fit even when anchored at the default left position
    if (open) {
      // 若用户在当前窄宽度下手动点开，只有当地图继续被拖窄时才自动收起；常规变窄立即自动收起 / If the user manually opened the panel at the current narrow width, auto-collapse only when the map narrows further; otherwise narrow maps collapse immediately
      if (manualOpenAtNarrowRef.current && prevMw > 0 && mw >= prevMw) return
      manualOpenAtNarrowRef.current = false
      autoCollapsedByWidthRef.current = true
      onDrawingActiveRef.current(false)
      setDrawingOpen(false)
      setOpenMenuPos(null)
      setExportMenuPos(null)
      setSaveMenuPos(null)
      setMenu(null)
      setOpen(false)
    }
  }, [props.mapWidth, open, pos, panelWidthNow, minExpandMapW])
  /** draw 懒 chunk 加载完成的绘图工具条组件（点「创建」才拉 terra-draw）。 / Drawing toolbar component once the draw lazy chunk has loaded (terra-draw is fetched only when "Create" is clicked). */
  const [DrawToolbarComp, setDrawToolbarComp] = useState<ComponentType<DrawToolbarProps> | null>(null)
  /** 首次展开绘图工具条时按需加载 draw chunk（幂等：已加载/加载中不重复触发）。 / Lazily load the draw chunk on first expansion of the drawing toolbar (idempotent: no repeat trigger while loaded/loading). */
  useEffect(() => {
    if (!drawingOpen || DrawToolbarComp) return
    let cancelled = false
    ensure('draw')
      .then((m) => {
        if (cancelled) return
        const C = m.DrawToolbar as ComponentType<DrawToolbarProps> | undefined
        if (C) setDrawToolbarComp(() => C)
      })
      .catch((err: unknown) => {
        if (!cancelled) console.warn('[webgis] draw chunk 加载失败', err)
      })
    return () => { cancelled = true }
  }, [drawingOpen, DrawToolbarComp])
  /** 右键菜单：目标图层 + 光标坐标。 / Context menu: target layer + cursor coordinates. */
  const [menu, setMenu] = useState<{ layer: LayerSummary; x: number; y: number } | null>(null)
  const [groupSubmenuOpen, setGroupSubmenuOpen] = useState(false)
  const groupSubmenuTimerRef = useRef<number | null>(null)
  const clearGroupSubmenuTimer = (): void => {
    if (groupSubmenuTimerRef.current != null) {
      window.clearTimeout(groupSubmenuTimerRef.current)
      groupSubmenuTimerRef.current = null
    }
  }
  useEffect(() => () => clearGroupSubmenuTimer(), [])
  /** 右键菜单「显示标注」子菜单是否展开。 / Whether the "Show Labels" submenu of the context menu is expanded. */
  const [labelsSubmenuOpen, setLabelsSubmenuOpen] = useState(false)
  /** 标注设置的乐观回显：点击后立即按意图显示，服务器回显一致后清除。 / Optimistic echo of label settings: show the intended state immediately after a click and clear once the server echo matches. */
  const [labelStyleOverride, setLabelStyleOverride] = useState<Record<string, LabelStylePatch>>({})
  const [groupMenu, setGroupMenu] = useState<{ group: LayerGroup; x: number; y: number } | null>(null)
  const [dropGroupId, setDropGroupId] = useState<string | null>(null)
  const [exportLayer, setExportLayer] = useState<LayerSummary | null>(null)
  const [propsLayer, setPropsLayer] = useState<LayerSummary | null>(null)
  const [nameModal, setNameModal] = useState<{
    kind: 'rename-layer' | 'new-group' | 'rename-group'
    targetId?: string
    value: string
  } | null>(null)
  /** 「导出 ▾」头部下拉菜单定位（null = 关闭）。 / Position of the header "Export ▾" dropdown (null = closed). */
  const [exportMenuPos, setExportMenuPos] = useState<{ x: number; y: number } | null>(null)
  /** 「保存 ▾」头部下拉菜单定位（null = 关闭）。 / Position of the header "Save ▾" dropdown (null = closed). */
  const [saveMenuPos, setSaveMenuPos] = useState<{ x: number; y: number } | null>(null)
  /** 「从本地路径加载…」小弹窗状态。 / "Load from local path…" mini-dialog state. */
  const [localPathOpen, setLocalPathOpen] = useState(false)
  const [localPathValue, setLocalPathValue] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)
  /** 拖拽是否发生位移（区分「拖动」与「点击」）。 / Whether a drag actually moved (distinguishes dragging from clicking). */
  const didDrag = useRef(false)
  /** 乐观显隐覆盖：用户点击 checkbox 后立即按意图显示（不等 1s 轮询回显），
   *  服务器确认后（l.visible === override）清除。避免受控 checkbox 被旧值拉回、需点多次。
   *
   * Optimistic visibility override: show the intended state immediately after the checkbox click (without waiting
   * for the 1s polling echo) and clear it once the server confirms (l.visible === override). Prevents the controlled
   * checkbox from snapping back to the old value and requiring multiple clicks.
   */
  const [visOverride, setVisOverride] = useState<Record<string, boolean>>({})
  /** 拖动排序的乐观顺序（服务器数组顺序，从下到上）；轮询回显一致后清除。 / Optimistic order for drag sorting (server array order, bottom to top); cleared once polling echoes the same order. */
  const [orderOverride, setOrderOverride] = useState<string[] | null>(null)
  /** 正在拖动的图层 id 与当前悬停的显示下标（拖拽提示用）。 / Layer id currently being dragged and the hovered display index (for the drag hint). */
  const [dragId, setDragId] = useState<string | null>(null)
  const [dropIndex, setDropIndex] = useState<number | null>(null)

  const action = async (body: Record<string, unknown>): Promise<{ ok?: boolean; message?: string } | null> => {
    try {
      const res = await fetch(sessionUrl(props.sessionId, '/webgis/layer-action'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const out = (await res.json().catch(() => null)) as { ok?: boolean; message?: string } | null
      props.onRefreshState?.()
      return out
    } catch {
      return null
    }
  }

  // 轮询回显后，与服务器一致的乐观值移除（否则覆盖永远残留）。 / After the polling echo, drop optimistic values that match the server (otherwise overrides would linger forever).
  useEffect(() => {
    setVisOverride((prev) => {
      const next: Record<string, boolean> = {}
      for (const [id, v] of Object.entries(prev)) {
        const layer = props.layers.find((l) => l.id === id)
        if (!layer || layer.visible !== v) next[id] = v
      }
      return Object.keys(next).length === Object.keys(prev).length ? prev : next
    })
  }, [props.layers])

  // 标注设置的乐观值：服务器回显一致后移除；图层已不在列表里时也移除。 / Optimistic label values: cleared once the server echo matches; also cleared when the layer is no longer in the list.
  useEffect(() => {
    setLabelStyleOverride((prev) => {
      const next: Record<string, LabelStylePatch> = {}
      for (const [id, patch] of Object.entries(prev)) {
        const layer = props.layers.find((l) => l.id === id)
        if (layer && !labelPatchMatches(resolveLayerStyle(layer), patch)) next[id] = patch
      }
      return Object.keys(next).length === Object.keys(prev).length ? prev : next
    })
  }, [props.layers])

  // 服务端顺序追上乐观顺序后清除覆盖（否则拖动后的本地顺序会永久压住真实顺序）。 / Clear the override once the server order catches up with the optimistic order (otherwise the local order after a drag would permanently mask the real order).
  useEffect(() => {
    setOrderOverride((prev) => {
      if (!prev) return prev
      const ids = props.layers.map((l) => l.id)
      return ids.join('|') === prev.join('|') ? null : prev
    })
  }, [props.layers])

  /**
   * 面板显示顺序：**顶部 = 地图最上层**。
   * 服务端数组约定是从下到上（末尾 = 最上层），所以显示时反转。
   * orderOverride 只记录「数组里仍存在的 id」；新出现的图层追加到末尾（最上层）。
   *
   * Panel display order: **top = topmost map layer**. The server array is defined bottom-to-top (last = topmost),
   * so it is reversed for display. orderOverride records only ids still present in the array; newly appearing
   * layers are appended to the end (topmost).
   */
  const baseLayers = ((): LayerSummary[] => {
    if (!orderOverride) return props.layers
    const byId = new Map(props.layers.map((l) => [l.id, l]))
    const ordered = orderOverride
      .map((id) => byId.get(id))
      .filter((l): l is LayerSummary => l !== undefined)
    const rest = props.layers.filter((l) => !orderOverride.includes(l.id))
    return [...ordered, ...rest]
  })()
  const shownLayers = [...baseLayers].reverse()

  /** 把图层拖到某个显示位置：换算成服务端数组下标后 POST（乐观更新本地顺序）。 / Move a layer to a display position: convert to the server array index and POST (optimistically updating local order). */
  const moveToDisplayIndex = (id: string, displayIndex: number): void => {
    const ids = shownLayers.map((l) => l.id)
    const from = ids.indexOf(id)
    if (from < 0) return
    const to = Math.max(0, Math.min(ids.length - 1, displayIndex))
    if (from === to) return
    const nextDisplay = [...ids]
    nextDisplay.splice(from, 1)
    nextDisplay.splice(to, 0, id)
    const nextBase = [...nextDisplay].reverse() // 显示是从上到下，数组是从下到上 / Display order is top-to-bottom while the array is bottom-to-top
    setOrderOverride(nextBase)
    void action({ id, action: 'move', toIndex: nextBase.indexOf(id) })
  }

  /** 显隐切换：先乐观翻转本地覆盖 + 地图上立即生效（视觉即时，不再等服务器回显/轮询），
   *  再 POST set-visible（幂等、明确目标值；服务器确认后移除覆盖）。
   *
   * Visibility toggle: first flip the local override and apply it on the map immediately (instant visual feedback,
   * no waiting for server echo/polling), then POST set-visible (idempotent, explicit target value; the override is
   * removed once the server confirms).
   */
  const toggleVisible = (l: LayerSummary): void => {
    const next = !(visOverride[l.id] ?? l.visible)
    setVisOverride((o) => ({ ...o, [l.id]: next }))
    applyMapVisibilityNow(props.mapRef.current, l.id, next)
    void action({ id: l.id, action: 'set-visible', visible: next })
  }

  const openSingleHtmlOrMediaFile = async (f: File): Promise<void> => {
    const hostPath = (f as File & { path?: string }).path
    if (/\.dash$/i.test(f.name) || detectClientMediaKind(f.name) === 'dash') {
      if (!hostPath) {
        showFileEntryToast('fail', props.t('entry.dashWorkspaceOnly'), 4500)
        return
      }
      try {
        const res = await fetch(sessionUrl(props.sessionId, '/webgis/html-pane/open'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            path: hostPath,
            title: f.name,
            workspaceOnly: true,
            ...(props.sessionCwd ? { clientCwd: props.sessionCwd } : {}),
          }),
        })
        const body = (await res.json().catch(() => ({}))) as {
          ok?: boolean
          pane?: ServerHtmlPaneEntry
          panes?: ServerHtmlPaneEntry[]
          focusId?: string | null
          seq?: number
          htmlPanesSeq?: number
          message?: string
        }
        if (res.ok && body.ok !== false && (body.pane || Array.isArray(body.panes))) {
          const panes = Array.isArray(body.panes) ? body.panes : undefined
          const seq = body.seq ?? body.htmlPanesSeq ?? Date.now()
          if (body.pane) iframePanesStore.addOrFocusServerPane(body.pane, { ...(panes ? { panes } : {}), seq, focus: true })
          else if (panes) iframePanesStore.syncFromServer(panes, seq, body.focusId ?? null)
          iframePanesStore.openPanel()
          showFileEntryToast('ok', body.message ?? props.t('iframe.opened', { name: f.name }), 3200)
        } else {
          throw new Error(body.message ?? `HTTP ${res.status}`)
        }
      } catch (err) {
        showFileEntryToast('fail', (err instanceof Error ? err.message : String(err)) || props.t('entry.dashWorkspaceOnly'), 4500)
      }
      return
    }
    if (hostPath) {
      try {
        const res = await fetch(sessionUrl(props.sessionId, '/webgis/html-pane/open'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path: hostPath, title: f.name, clientCwd: props.sessionCwd }),
        })
        const body = (await res.json().catch(() => ({}))) as {
          ok?: boolean
          panes?: ServerHtmlPaneEntry[]
          focusId?: string
          seq?: number
          message?: string
        }
        if (res.ok && body.ok && Array.isArray(body.panes)) {
          iframePanesStore.syncFromServer(body.panes, body.seq ?? Date.now(), body.focusId)
          showFileEntryToast('ok', body.message ?? props.t('iframe.opened', { name: f.name }), 3200)
          return
        }
      } catch {
        // fallback to local rendering
      }
    }
    try {
      const mk = detectClientMediaKind(f.name)
      if (mk === 'image' || mk === 'video') {
        iframePanesStore.addLocalMediaPane(f.name, URL.createObjectURL(f), mk)
      } else {
        const html = await f.text()
        iframePanesStore.addLocalPane(f.name, html)
      }
      showFileEntryToast('ok', props.t('iframe.opened', { name: f.name }), 3200)
    } catch {
      // ignore single read failure
    }
  }

  const onFileChange = async (e: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    if (/\.(html?|png|jpe?g|gif|webp|svg|mp4|dash)$/i.test(file.name)) {
      await openSingleHtmlOrMediaFile(file)
      return
    }
    setBusy(true)
    try {
      await importBrowserFileToGis(file, file.name, props.sessionId)
    } finally {
      setBusy(false)
    }
  }

  /** 从本地路径加载（支持大文件与 .gdb 目录；>阈值弹选层框）。 / Load from local path (large files & .gdb directories; selection dialog above threshold). */
  const loadFromLocalPath = async (rawPath: string): Promise<void> => {
    const path = rawPath.trim()
    if (!path) {
      showFileEntryToast('fail', props.t('layer.localPathRequired'), 3000)
      return
    }
    setBusy(true)
    showFileEntryToast('loading', `正在解析并上图：${path}…`)
    try {
      const postLoad = async (payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const res = await fetch(sessionUrl(props.sessionId, '/webgis/load-local'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        })
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
        if (!res.ok || body.ok === false) {
          throw new Error(typeof body.message === 'string' ? body.message : `HTTP ${res.status}`)
        }
        return body
      }
      let body = await postLoad({
        path,
        ...(props.sessionCwd ? { clientCwd: props.sessionCwd } : {}),
      })
      if (body.status === 'needs_selection' && typeof body.runId === 'string' && Array.isArray(body.layers)) {
        const inspect = body as unknown as Parameters<typeof openLayerSelectionDialog>[0]['inspect']
        const out: { body: Record<string, unknown> | null } = { body: null }
        await openLayerSelectionDialog({
          inspect,
          submit: async (layers: string[]) => {
            showFileEntryToast('loading', `正在加载所选 ${layers.length} 个图层…`)
            try {
              out.body = await postLoad({ runId: inspect.runId, layers })
            } catch (err) {
              showFileEntryToast('fail', `上图失败：${err instanceof Error ? err.message : String(err)}`, 6500)
              throw err
            }
          },
        })
        if (!out.body) {
          hideFileEntryToast()
          return
        }
        body = out.body
      }
      const promptText = (body.referencePrompt as { text?: string } | null | undefined)?.text
      if (typeof promptText === 'string' && promptText) {
        prefillComposerDraft(props.sessionId, promptText)
      }
      const summary = summarizeLoadToast(body as unknown as Parameters<typeof summarizeLoadToast>[0], `已上图：${path}`)
      showFileEntryToast(summary.kind, summary.text, summary.kind === 'fail' ? 6500 : 4500)
      setLocalPathOpen(false)
      setLocalPathValue('')
    } catch (err) {
      showFileEntryToast('fail', `上图失败：${err instanceof Error ? err.message : String(err)}`, 6500)
    } finally {
      setBusy(false)
    }
  }

  /** 打开保存工程弹框：默认预填当前地图名称，没有时取最上层图层名或 DuckMap项目。 / Open the save-project dialog: pre-fill the current map name, falling back to the topmost layer name or "DuckMap项目". */
  const openSaveDialog = (): void => {
    const topName = props.mapName?.trim() || props.layers[props.layers.length - 1]?.name?.trim()
    setSaveProjectName(topName || 'DuckMap项目')
    setSaveDialogOpen(true)
  }

  /** 「分析」菜单入口：把空间分析 / SQL 分析指令预填到对话输入框，由用户在 DuckMap Agent 中确认发送。 / Analysis menu: prefill spatial/SQL analysis prompt into the composer draft for confirmation. */
  const prefillAnalysisPrompt = (kind: 'spatial' | 'sql'): void => {
    const prompt = props.t(kind === 'spatial' ? 'analysis.spatialPrompt' : 'analysis.sqlPrompt')
    const ok = prefillComposerDraft(props.sessionId, prompt)
    showFileEntryToast(
      ok ? 'ok' : 'fail',
      props.t(ok ? 'analysis.promptPrefilled' : 'analysis.promptPrefillFailed'),
      4500,
    )
  }

  /** 读取当前地图视野参数（始终归一为标准 WGS-84 写入 .rgis camera，避免高德 GCJ-02 二次偏移）。 / Read current map view parameters (always normalized to standard WGS-84 when writing the .rgis camera, avoiding a second GCJ-02 offset for Amap). */
  const currentViewportParams = (): { lng?: number; lat?: number; zoom?: number } => {
    const map = props.mapRef.current
    if (!map) return {}
    const c = map.getCenter()
    if (!Number.isFinite(c.lng) || !Number.isFinite(c.lat)) return {}
    const [wgsLng, wgsLat] = props.isGcj02 ? gcj02ToWgs84(c.lng, c.lat) : [c.lng, c.lat]
    return {
      lng: Number(wgsLng.toFixed(6)),
      lat: Number(wgsLat.toFixed(6)),
      zoom: Number(map.getZoom().toFixed(2)),
    }
  }

  /** 构造当前底图元数据（供 .rgis 保存与另存为持久化）。 / Build the current basemap metadata (persisted by .rgis save and save-as). */
  const currentBasemapPayload = (): Record<string, unknown> | undefined => {
    const bm = props.baseMap
    if (!bm) return undefined
    return {
      id: bm.id,
      name: bm.name,
      kind: bm.kind,
      url: bm.url,
      ...(bm.labelUrl ? { labelUrl: bm.labelUrl } : {}),
      ...(bm.crs ? { crs: bm.crs } : {}),
      ...(bm.tileSize ? { tileSize: bm.tileSize } : {}),
    }
  }

  /** 保存方式 1：按输入的 {项目名称}，直接保存 {项目名称}_duckmap/ 到当前会话用户工作区目录。 / Save method 1: save {project name}_duckmap/ directly into the current session's user workspace directory using the entered {project name}. */
  const saveToWorkspace = async (): Promise<void> => {
    const name = saveProjectName.trim() || 'DuckMap项目'
    setSaveDialogOpen(false)
    setBusy(true)
    try {
      const vp = currentViewportParams()
      const basemap = currentBasemapPayload()
      const res = await fetch(sessionUrl(props.sessionId, '/webgis/project-save'), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(props.sessionCwd ? { 'x-webgis-cwd': props.sessionCwd } : {}),
        },
        body: JSON.stringify({
          name,
          ...vp,
          ...(basemap ? { basemap, basemapId: props.baseMap?.id } : {}),
          ...(props.sessionCwd ? { clientCwd: props.sessionCwd } : {}),
        }),
      })
      const body = await res.json().catch(() => null) as { ok?: boolean; message?: string } | null
      if (!res.ok || !body?.ok) {
        const msg = body?.message || (res.status === 404 ? '后端插件进程尚未重载新版保存接口，请重启 DSH 后再试' : `HTTP ${res.status}`)
        showFileEntryToast('fail', `保存失败：${msg}`, 6000)
        return
      }
      showFileEntryToast('ok', body.message || `已保存到当前工作目录：${name}_duckmap/`, 5500)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      showFileEntryToast('fail', `保存失败：${msg}`, 5500)
    } finally {
      setBusy(false)
    }
  }

  /** 保存方式 2：按输入的 {项目名称}，另存 {项目名称}.rgis 到用户指定目录（优先原生 Save As 文件选择器，回退浏览器下载）。 / Save method 2: save {project name}.rgis to a user-specified directory (prefers the native Save As file picker, falls back to browser download). */
  const saveAsRgisFile = async (): Promise<void> => {
    const rawName = saveProjectName.trim() || 'DuckMap项目'
    const safeName = rawName.replace(/[\\/:*?"<>|]/g, '_').trim() || 'DuckMap_Project'
    const suggestedName = safeName.toLowerCase().endsWith('.rgis') ? safeName : `${safeName}.rgis`
    setSaveDialogOpen(false)
    const params = new URLSearchParams({ format: 'rgis', name: safeName })
    const vp = currentViewportParams()
    if (vp.lng !== undefined && vp.lat !== undefined) {
      params.set('lng', String(vp.lng))
      params.set('lat', String(vp.lat))
      if (vp.zoom !== undefined) params.set('zoom', String(vp.zoom))
    }
    if (props.baseMap?.id) params.set('basemapId', props.baseMap.id)
    setBusy(true)
    try {
      const url = sessionUrl(props.sessionId, `/webgis/project-export?${params.toString()}`)
      const res = await fetch(url, { cache: 'no-store' })
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { message?: string } | null
        showFileEntryToast('fail', `另存失败：${body?.message || `HTTP ${res.status}`}`, 5500)
        return
      }
      const blob = await res.blob()
      if (blob.size === 0) {
        showFileEntryToast('fail', '导出内容为空，请重试', 4500)
        return
      }
      const picker = (window as unknown as {
        showSaveFilePicker?: (opts: {
          suggestedName?: string
          types?: Array<{ description: string; accept: Record<string, string[]> }>
        }) => Promise<{ createWritable: () => Promise<{ write: (data: Blob) => Promise<void>; close: () => Promise<void> }> }>
      }).showSaveFilePicker
      if (typeof picker === 'function') {
        try {
          const handle = await picker({
            suggestedName,
            types: [{ description: 'RustGIS Project (.rgis)', accept: { 'application/json': ['.rgis'] } }],
          })
          const writable = await handle.createWritable()
          await writable.write(blob)
          await writable.close()
          showFileEntryToast('ok', `已另存为 ${suggestedName}`, 4500)
          return
        } catch (err) {
          // 用户主动取消另存为对话框：静默结束，不再回退触发浏览器下载 / User cancelled the Save As dialog: end silently without falling back to a browser download
          if (err instanceof Error && err.name === 'AbortError') return
          // 宿主环境不允许 File System Access API 时静默回退到 Blob 下载 / Silently fall back to a Blob download when the host environment does not allow the File System Access API
        }
      }
      const blobUrl = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = blobUrl
      a.download = suggestedName
      document.body.appendChild(a)
      a.click()
      a.remove()
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 10_000)
      showFileEntryToast('ok', `已开始另存为 ${suggestedName}`, 4000)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      showFileEntryToast('fail', `另存失败：${msg}`, 5500)
    } finally {
      setBusy(false)
    }
  }

  const clearAll = (): void => {
    for (const l of props.layers) {
      void action({ id: l.id, action: 'remove' })
    }
    void action({ action: 'set-map-name', name: null })
    setClearConfirmOpen(false)
  }

  /** 拖动位置钳制在地图容器内（以实时 mapWidth / mapHeight 为准，防止拖出右边界压盖对话列）。 / Clamp the dragged position inside the map container (using live mapWidth / mapHeight so the panel cannot be dragged past the right edge onto the chat column). */
  const clampPos = (x: number, y: number, w: number): { x: number; y: number } => {
    const { w: aw, h: ah } = availSizeRef.current
    return {
      x: Math.max(0, Math.min(x, Math.max(0, aw - w - PANEL_RIGHT_SAFE))),
      y: Math.max(0, Math.min(y, Math.max(0, ah - 80))),
    }
  }

  // ---- 拖拽定位（面板标题与折叠图标共用）：指针按下记录起点，窗级移动更新位置 ---- / ---- Drag positioning (shared by panel title and collapsed icon): record the start point on pointer down, update position on window-level move ----
  const startDrag = (e: ReactPointerEvent<HTMLElement>): void => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    didDrag.current = false
    const base = pos ?? PANEL_POS_DEFAULT
    const w = size?.w ?? PANEL_MIN_W
    const sx = e.clientX
    const sy = e.clientY
    const onMove = (ev: PointerEvent): void => {
      const dx = ev.clientX - sx
      const dy = ev.clientY - sy
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) didDrag.current = true
      setPos(clampPos(base.x + dx, base.y + dy, w))
    }
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  /**
   * 调整面板大小：右边缘拉宽 / 下边缘拉高 / 右下角双向。
   * 指针事件全部 stopPropagation + pointer capture，防止滑出面板带动底层地图平移；
   * 宽度上限为地图可视宽的 70%，高度预留底部安全区。
   *
   * Resize the panel: right edge widens / bottom edge raises / bottom-right corner both.
   * All pointer events stopPropagation + pointer capture so dragging outside the panel does not pan the underlying map;
   * width is capped at 70% of the map viewport and height reserves the bottom safe area.
   */
  const startResize = (axis: 'x' | 'y' | 'both') => (e: ReactPointerEvent<HTMLSpanElement>): void => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    const base = pos ?? PANEL_POS_DEFAULT
    const startW = size?.w ?? panelRef.current?.offsetWidth ?? PANEL_MIN_W
    const startH = size?.h ?? panelRef.current?.offsetHeight ?? 320
    const sx = e.clientX
    const sy = e.clientY
    const onMove = (ev: PointerEvent): void => {
      const { w: aw, h: ah } = availSizeRef.current
      const maxW = Math.max(PANEL_MIN_W, Math.min(aw * 0.72, aw - base.x - PANEL_RIGHT_SAFE))
      const maxH = Math.max(140, ah - base.y - PANEL_BOTTOM_SAFE)
      setSize((prev) => {
        const w = axis === 'y'
          ? (prev?.w ?? startW)
          : Math.round(Math.min(maxW, Math.max(PANEL_MIN_W, startW + ev.clientX - sx)))
        const h = axis === 'x'
          ? (prev?.h ?? startH)
          : Math.round(Math.min(maxH, Math.max(140, startH + ev.clientY - sy)))
        return { w, h }
      })
    }
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  /** 双击边缘恢复自适应：右边缘只恢复宽度，下边缘只恢复高度。 / Double-click an edge to restore adaptive sizing: the right edge restores width only, the bottom edge height only. */
  const resetSize = (axis: 'x' | 'y' | 'both'): void => {
    setSize((prev) => {
      if (!prev) return prev
      if (axis === 'x') return prev.h === undefined ? null : { h: prev.h }
      if (axis === 'y') return prev.w === undefined ? null : { w: prev.w }
      return null
    })
  }

  /** 点击动作但拖动刚结束（拖动后的 click 不算点击）。 / Click action fired right after a drag ended (a click following a drag does not count as a click). */
  const clickIfNotDragged = (fn: () => void): void => {
    if (didDrag.current) {
      didDrag.current = false
      return
    }
    fn()
  }

  // ---- 图层行与分组文件夹右键菜单（自动钳制视口边界防溢出） ---- / ---- Layer row and group folder context menus (auto-clamped to the viewport to prevent overflow) ----
  const clampMenuPos = (cx: number, cy: number, estH = 360): { x: number; y: number } => {
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800
    return {
      x: Math.max(8, Math.min(cx, vw - 210)),
      y: Math.max(8, Math.min(cy, vh - estH)),
    }
  }
  const openMenu = (e: ReactMouseEvent<HTMLElement>, layer: LayerSummary): void => {
    e.preventDefault()
    e.stopPropagation()
    setGroupMenu(null)
    setGroupSubmenuOpen(false)
    const p = clampMenuPos(e.clientX, e.clientY, 370)
    setMenu({ layer, x: p.x, y: p.y })
  }
  const closeMenu = (): void => {
    setMenu(null)
    setGroupSubmenuOpen(false)
    setLabelsSubmenuOpen(false)
  }
  const openGroupMenu = (e: ReactMouseEvent<HTMLElement>, group: LayerGroup): void => {
    e.preventDefault()
    e.stopPropagation()
    closeMenu()
    const p = clampMenuPos(e.clientX, e.clientY, 160)
    setGroupMenu({ group, x: p.x, y: p.y })
  }
  const submitNameModal = async (): Promise<void> => {
    if (!nameModal) return
    const trimmed = nameModal.value.trim()
    if (!trimmed) return
    const cur = nameModal
    setNameModal(null)
    if (cur.kind === 'rename-layer' && cur.targetId) {
      await action({ id: cur.targetId, action: 'rename', name: trimmed })
    } else if (cur.kind === 'new-group') {
      await action({ action: 'group-create', name: trimmed, ...(cur.targetId ? { id: cur.targetId } : {}) })
    } else if (cur.kind === 'rename-group' && cur.targetId) {
      await action({ action: 'group-rename', groupId: cur.targetId, name: trimmed })
    }
  }

  /** 从 Content-Disposition 解析下载文件名（优先 filename* UTF-8，回退 ASCII filename）。 / Parse the download filename from Content-Disposition (prefer filename* UTF-8, fall back to ASCII filename). */
  const parseDispositionFilename = (header: string | null): string | null => {
    if (!header) return null
    const mStar = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header)
    if (mStar?.[1]) {
      try {
        return decodeURIComponent(mStar[1].trim().replace(/^"|"$/g, ''))
      } catch {
        // fall through
      }
    }
    const mPlain = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\s]+)/i.exec(header)
    return (mPlain?.[1] ?? mPlain?.[2] ?? '').trim() || null
  }

  /**
   * 触发附件下载：统一走 fetch → Blob → ObjectURL，显式指定 download 文件名并校验 HTTP 状态与类型，
   * 避免 Electron / 浏览器直链 `<a download="">` 出现默认名错成 `project-export.json` 或静默吞错空下载。
   *
   * Trigger an attachment download: always via fetch -> Blob -> ObjectURL, explicitly setting the download filename
   * and validating HTTP status and content type, avoiding Electron/browser direct `<a download="">` links
   * defaulting to `project-export.json` or silently swallowing errors into an empty download.
   */
  const downloadUrl = async (url: string, fallbackName: string, expectKind?: 'zip'): Promise<void> => {
    setBusy(true)
    try {
      const res = await fetch(url, { cache: 'no-store' })
      const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
      if (!res.ok) {
        let detail = `HTTP ${res.status}`
        if (contentType.includes('json')) {
          const body = await res.json().catch(() => null) as { message?: string } | null
          if (body?.message) detail = body.message
        } else {
          const txt = await res.text().catch(() => '')
          if (txt.trim()) detail = txt.trim().slice(0, 160)
        }
        showFileEntryToast('fail', `保存失败：${detail}`, 5500)
        return
      }
      if (expectKind === 'zip' && !contentType.includes('zip') && !contentType.includes('octet-stream')) {
        showFileEntryToast('fail', '后端插件进程尚未重载新版 .zip 导出接口，请重启 DSH 后再试', 6000)
        return
      }
      const blob = await res.blob()
      if (blob.size === 0) {
        showFileEntryToast('fail', '导出内容为空，请重试', 4500)
        return
      }
      const filename = parseDispositionFilename(res.headers.get('content-disposition')) || fallbackName
      const blobUrl = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = blobUrl
      a.download = filename
      document.body.appendChild(a)
      a.click()
      a.remove()
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 10_000)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      showFileEntryToast('fail', `保存失败：${msg}`, 5500)
    } finally {
      setBusy(false)
    }
  }

  if (!open) {
    // 折叠态：固定停靠在左上角指北针控件（NavigationControl）下方，像「测量」一样常驻可点。
    // 不参与拖动：拖动位置会让按钮跑出视野/被地图控件遮挡，导致"收起后找不回来"。
    // Collapsed state: docked below the top-left compass control (NavigationControl), always clickable like "Measure".
    // Not draggable: dragging could move the button out of view or behind map controls, making it "lost after collapsing".
    return (
      <button
        type="button"
        className={styles.layerPanelPill}
        style={{ maxWidth: 'calc(100% - 70px)' }}
        onClick={() => {
          autoCollapsedByWidthRef.current = false
          const mw = props.mapWidth ?? 0
          manualOpenAtNarrowRef.current = mw > 0 && mw < minExpandMapW
          if (mw > 0 && pos && pos.x + panelWidthNow + PANEL_RIGHT_SAFE > mw) {
            setPos({ x: Math.max(PANEL_POS_DEFAULT.x, mw - panelWidthNow - PANEL_RIGHT_SAFE), y: pos.y })
          }
          setOpen(true)
        }}
        title={props.t('layer.panelIconTitle')}
      >
        <DuckMapMark />
        <LayersIcon />
        <span>{props.t('layer.panelToggle', { n: String(props.layers.length) })}</span>
        <span className={styles.layerPanelPillArrow} aria-hidden="true">▸</span>
      </button>
    )
  }

  const effPos = pos ?? PANEL_POS_DEFAULT
  const availPanelMaxW = props.mapWidth && props.mapWidth > 0
    ? Math.max(180, props.mapWidth - effPos.x - PANEL_RIGHT_SAFE)
    : undefined

  return (
    <>
      <div
        className={styles.layerStack}
        style={{ left: effPos.x, top: effPos.y }}
      >
        <div
          ref={panelRef}
          className={styles.layerPanel}
          onContextMenu={(e) => e.preventDefault()}
          style={{
            ...(size?.w !== undefined ? { width: size.w } : {}),
            ...(size?.h !== undefined ? { height: size.h } : {}),
            ...(availPanelMaxW !== undefined ? { maxWidth: availPanelMaxW } : {}),
          }}
        >
          <div className={styles.layerPanelHead} onPointerDown={startDrag} title={props.t('layer.panelDragTitle')}>
          <div className={styles.layerPanelTitleRow}>
            <button
              className={styles.layerPanelToggle}
              onClick={() => {
                clickIfNotDragged(() => {
                  // 收起面板必须同时退出【创建】绘制态，并清除自动收起标记以尊重用户手动意图。 / Collapsing the panel must also exit the "Create" drawing state and clear the auto-collapse flag to respect the user's manual intent.
                  autoCollapsedByWidthRef.current = false
                  manualOpenAtNarrowRef.current = false
                  props.onDrawingActive(false)
                  setDrawingOpen(false)
                  setOpen(false)
                })
              }}
              title={props.t('layer.collapseIconTitle')}
            >
              <span className={styles.layerPanelToggleArrow} aria-hidden="true">▴</span>
              <DuckMapMark />
              <span className={styles.layerPanelTitleName}>{props.mapName || props.t('layer.unsavedMap')}</span>
            </button>
            {/* 显示左侧栏：只在 DSH 左侧任务栏收起时出现，样式与图标沿用主程序自己的按钮 / Show sidebar: appears only when the DSH left sidebar is collapsed; style and icon reuse the host's own button */}
            {sidebarCollapsed && (
              <button
                type="button"
                className={styles.layerChromeBtn}
                title={props.t('layer.showSidebar')}
                aria-label={props.t('layer.showSidebar')}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => {
                  if (!showHostSidebar()) showFileEntryToast('fail', props.t('layer.showSidebarFailed'), 4000)
                }}
              >
                <HostIcon name="panel-left-outline" />
              </button>
            )}
            {/* 地图全屏：收起 DSH 左侧任务栏并最小化对话列；再点一次恢复 / Map fullscreen: collapse the DSH left sidebar and minimize the chat column; click again to restore */}
            <button
              type="button"
              className={styles.layerChromeBtn}
              title={props.t(chatMinimized ? 'layer.fullscreenExit' : 'layer.fullscreen')}
              aria-label={props.t(chatMinimized ? 'layer.fullscreenExit' : 'layer.fullscreen')}
              aria-pressed={chatMinimized}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => {
                if (chatMinimized) {
                  setChatMinimized(false)
                  if (!showHostSidebar()) showFileEntryToast('fail', props.t('layer.showSidebarFailed'), 4000)
                } else {
                  if (!hideHostSidebar()) showFileEntryToast('fail', props.t('layer.hideSidebarFailed'), 4000)
                  setChatMinimized(true)
                }
              }}
            >
              <HostIcon name="fullscreen-outline" />
            </button>
          </div>
            <div className={styles.layerPanelHeadActions}>
              <button
                type="button"
                className={styles.layerImportBtn}
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect()
                  clickIfNotDragged(() => {
                    setAddMenuPos(null)
                    setExportMenuPos(null)
                    setSaveMenuPos(null)
                    setOpenMenuPos((prev) => (prev ? null : { x: Math.round(rect.left), y: Math.round(rect.bottom + 4) }))
                  })
                }}
                disabled={busy}
                onPointerDown={(e) => e.stopPropagation()}
              >
                {busy ? props.t('layer.importBusy') : `${props.t('layer.importBtn')} ▾`}
              </button>
              <button
                type="button"
                className={`${styles.layerCreateBtn}${drawingOpen && styles.layerCreateBtnActive ? ` ${styles.layerCreateBtnActive}` : ''}`}
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect()
                  clickIfNotDragged(() => {
                    setOpenMenuPos(null)
                    setExportMenuPos(null)
                    setSaveMenuPos(null)
                    setAddMenuPos((prev) => (prev ? null : { x: Math.round(rect.left), y: Math.round(rect.bottom + 4) }))
                  })
                }}
                title={props.t('layer.addMenuTitle')}
                onPointerDown={(e) => e.stopPropagation()}
              >
                {`${props.t('layer.addBtn')} ▾`}
              </button>
              <button
                type="button"
                className={styles.layerImportBtn}
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect()
                  clickIfNotDragged(() => {
                    setOpenMenuPos(null)
                    setAddMenuPos(null)
                    setSaveMenuPos(null)
                    setExportMenuPos((prev) => (prev ? null : { x: Math.round(rect.left), y: Math.round(rect.bottom + 4) }))
                  })
                }}
                title={props.t('layer.analysisMenuTitle')}
                onPointerDown={(e) => e.stopPropagation()}
              >
                {props.t('layer.analysisBtn')} ▾
              </button>
              <button
                type="button"
                className={styles.layerImportBtn}
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect()
                  clickIfNotDragged(() => {
                    setOpenMenuPos(null)
                    setAddMenuPos(null)
                    setExportMenuPos(null)
                    setSaveMenuPos((prev) => (prev ? null : { x: Math.round(rect.left), y: Math.round(rect.bottom + 4) }))
                  })
                }}
                disabled={busy}
                title={props.t('project.saveMenuTitle')}
                onPointerDown={(e) => e.stopPropagation()}
              >
                {props.t('project.saveBtn')} ▾
              </button>
            </div>
            <input
              ref={projectFileRef}
              type="file"
              accept=".rgis,.rgisx,.rgispkg,.html,.htm"
              hidden
              onChange={(e) => void onFileChange(e)}
            />
            <input
              ref={fileRef}
              type="file"
              accept=".xlsx,.xls,.shp,.zip,.csv,.geojson,.json,.geojsonl,.geojsonseq,.ndjson,.mbtiles,.pmtiles,.parquet,.geoparquet,.gpkg,.kml,.kmz,.gpx,.topojson,.fgb,.tab,.mif,.rgis,.rgisx,.rgispkg"
              hidden
              onChange={(e) => void onFileChange(e)}
            />
          </div>
          <div className={styles.layerSubCard}>
          <div className={styles.layerSubCardHead}>
            <span>{props.t('layer.layersLabel')}</span>
            <span className={styles.layerCountBadge}>{props.layers.length}</span>
          </div>
          <div
            className={styles.layerList}
            onDragOver={(e) => {
              if (!dragId) return
              e.preventDefault()
            }}
            onDrop={(e) => {
              if (!dragId) return
              // 拖到空白列表区：若原图层在分组内则移出分组 / Dropped onto the empty list area: if the original layer was in a group, remove it from the group
              const draggingLayer = shownLayers.find((x) => x.id === dragId)
              if (draggingLayer?.groupId) {
                e.preventDefault()
                void action({ id: dragId, action: 'set-group', groupId: null })
              }
              setDragId(null)
              setDropIndex(null)
              setDropGroupId(null)
            }}
          >
            {shownLayers.length === 0 && (props.layerGroups?.length ?? 0) === 0 && (
              <div className={styles.layerEmpty}>{props.t('layer.empty')}</div>
            )}
            {(() => {
              const groups = props.layerGroups ?? []
              const validGroupIds = new Set(groups.map((g) => g.id))
              const renderLayerRow = (l: LayerSummary, displayIndex: number, indented = false): JSX.Element => (
                <div
                  key={l.id}
                  className={`${styles.layerRow}${indented ? ` ${styles.layerRowIndented}` : ''}${dragId === l.id ? ` ${styles.layerRowDragging}` : ''}${dropIndex === displayIndex && dragId !== null ? ` ${styles.layerRowDropTarget}` : ''}`}
                  onContextMenu={(e) => {
                    if (dragId) e.preventDefault()
                    else openMenu(e, l)
                  }}
                  onDragOver={(e) => {
                    if (!dragId) return
                    e.preventDefault()
                    e.stopPropagation()
                    e.dataTransfer.dropEffect = 'move'
                    if (dropIndex !== displayIndex) setDropIndex(displayIndex)
                    if (dropGroupId !== null) setDropGroupId(null)
                  }}
                  onDragLeave={() => {
                    if (dropIndex === displayIndex) setDropIndex(null)
                  }}
                  onDrop={(e) => {
                    if (!dragId) return
                    e.preventDefault()
                    e.stopPropagation()
                    const id = dragId
                    const draggingLayer = shownLayers.find((x) => x.id === id)
                    setDragId(null)
                    setDropIndex(null)
                    setDropGroupId(null)
                    if (draggingLayer && (draggingLayer.groupId ?? null) !== (l.groupId ?? null)) {
                      void action({ id, action: 'set-group', groupId: l.groupId ?? null })
                    }
                    moveToDisplayIndex(id, displayIndex)
                  }}
                >
                  <span
                    className={styles.layerGrip}
                    title={props.t('layer.dragHint')}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.effectAllowed = 'move'
                      e.dataTransfer.setData('text/plain', l.id)
                      setDragId(l.id)
                    }}
                    onDragEnd={() => {
                      setDragId(null)
                      setDropIndex(null)
                      setDropGroupId(null)
                    }}
                  >⋮⋮</span>
                  <label className={styles.layerVis} title={(visOverride[l.id] ?? l.visible) ? props.t('layer.visOn') : props.t('layer.visOff')}>
                    <input
                      type="checkbox"
                      checked={visOverride[l.id] ?? l.visible}
                      onChange={() => toggleVisible(l)}
                    />
                  </label>
                  <div className={styles.layerRowMain}>
                    <div className={styles.layerRowName} title={l.name}>{l.name}</div>
                    <div className={styles.layerRowMeta}>
                      {l.mode === 'tile3d' ? (
                        <>
                          <span className={styles.layerModeBadge}>3D Tiles</span>
                          {' · '}{l.tile3d?.provider === 'cesium-ion' ? `Cesium #${l.tile3d.ionAssetId ?? ''}` : (l.tile3d?.provider ?? 'url')}
                        </>
                      ) : l.mode === 'raster' ? (
                        <>
                          <span className={styles.layerModeBadge}>{(l.raster?.kind ?? 'xyz').toUpperCase()}</span>
                          {' · '}{props.t('addOnline.rasterBadgeDesc')}
                        </>
                      ) : l.mode === 'tile' && l.tile ? (
                        <>
                          <span className={styles.layerModeBadge} title={l.tile.sourcePath ?? l.tile.title ?? l.name}>
                            {l.tile.provider === 'mbtiles' ? 'MBTiles' : 'PMTiles'}
                          </span>
                          {' · '}{String(l.tile.format ?? '').toUpperCase()}
                          {typeof l.tile.minzoom === 'number' || typeof l.tile.maxzoom === 'number' ? (
                            <>
                              {' · '}{props.t('tile.zoomRange', {
                                min: String(l.tile.minzoom ?? 0),
                                max: String(l.tile.maxzoom ?? 24),
                              })}
                            </>
                          ) : null}
                          {' · '}
                          {l.tile.tileKind === 'vector'
                            ? props.t('tile.sublayersCount', {
                                n: String((l.tile.sublayers ?? []).filter((sl) => sl.visible !== false).length),
                              })
                            : props.t('tile.badgeRaster')}
                          {!l.tile.token || !l.tile.urlTemplate ? (
                            <span className={styles.layerModeBadge} title={props.t('tile.unavailable')}>⚠ {props.t('tile.unavailable')}</span>
                          ) : null}
                        </>
                      ) : (
                        <>
                          {l.where && l.filteredCount != null
                            ? props.t('layer.featureCountFiltered', {
                                x: String(l.filteredCount),
                                y: String(l.totalCount ?? l.featureCount),
                              })
                            : <>
                                {props.t('layer.featureCount', { n: String(l.featureCount) })}
                                {l.materialized === false && l.totalCount != null ? props.t('layer.sampledMeta', { total: fmtCount(l.totalCount, props.t) }) : ''}
                              </>}
                          {/* 状态标记统一排在要素数量之后、图层类型之前；图层类型固定在最后 / Status badges are ordered after the feature count and before the layer type; the layer type stays last */}
                          {l.where && <span className={styles.layerModeBadge}>{props.t('layer.filtered')}</span>}
                          {l.zoomRange && (l.zoomRange.min != null || l.zoomRange.max != null) && (
                            <span className={styles.layerModeBadge}>
                              {props.t('layer.zoomRangeMeta', {
                                min: String(l.zoomRange.min ?? 0),
                                max: String(l.zoomRange.max ?? 24),
                              })}
                            </span>
                          )}
                          {l.mode === 'trips' && <span className={styles.layerModeBadge}>Trips</span>}
                          {l.selectable === false && <span className={styles.layerModeBadge}>{props.t('layer.selectableOff')}</span>}
                          {' · '}{simpleGeometryTypes(l.geometryTypes, props.t)}
                        </>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    className={styles.layerRowMore}
                    title={props.t('layer.rowMore')}
                    aria-label={props.t('layer.rowMore')}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => openMenu(e, l)}
                  >⋯</button>
                </div>
              )

              return (
                <>
                  {groups.map((grp) => {
                    const members = shownLayers
                      .map((l, idx) => ({ l, idx }))
                      .filter(({ l }) => l.groupId === grp.id)
                    const allVis = members.length > 0 && members.every(({ l }) => (visOverride[l.id] ?? l.visible))
                    const anyVis = members.some(({ l }) => (visOverride[l.id] ?? l.visible))
                    return (
                      <div key={grp.id} className={styles.layerGroupBlock}>
                        <div
                          className={`${styles.layerGroupRow}${dropGroupId === grp.id ? ` ${styles.layerRowDropTarget}` : ''}`}
                          onContextMenu={(e) => openGroupMenu(e, grp)}
                          onDragOver={(e) => {
                            if (!dragId) return
                            e.preventDefault()
                            e.stopPropagation()
                            if (dropGroupId !== grp.id) setDropGroupId(grp.id)
                          }}
                          onDragLeave={() => {
                            if (dropGroupId === grp.id) setDropGroupId(null)
                          }}
                          onDrop={(e) => {
                            if (!dragId) return
                            e.preventDefault()
                            e.stopPropagation()
                            const id = dragId
                            setDragId(null)
                            setDropIndex(null)
                            setDropGroupId(null)
                            void action({ id, action: 'set-group', groupId: grp.id })
                          }}
                        >
                          <button
                            type="button"
                            className={styles.layerGroupChevron}
                            onClick={() => void action({ action: 'group-toggle-collapse', groupId: grp.id, collapsed: !grp.collapsed })}
                            aria-label={grp.collapsed ? 'expand' : 'collapse'}
                          >
                            {grp.collapsed ? '▸' : '▾'}
                          </button>
                          <label className={styles.layerVis}>
                            <input
                              type="checkbox"
                              checked={allVis}
                              ref={(el) => {
                                if (el) el.indeterminate = !allVis && anyVis
                              }}
                              onChange={() => {
                                const nextVis = !allVis
                                setVisOverride((prev) => {
                                  const next = { ...prev }
                                  for (const { l } of members) {
                                    next[l.id] = nextVis
                                    applyMapVisibilityNow(props.mapRef.current, l.id, nextVis)
                                  }
                                  return next
                                })
                                void action({ action: 'group-set-visible', groupId: grp.id, visible: nextVis })
                              }}
                            />
                          </label>
                          <span className={styles.layerGroupFolder} aria-hidden="true">📁</span>
                          <span className={styles.layerGroupName} title={grp.name}>
                            {grp.name}
                            <span className={styles.layerGroupCount}>({members.length})</span>
                          </span>
                          <button
                            type="button"
                            className={styles.layerRowMore}
                            onPointerDown={(e) => e.stopPropagation()}
                            onClick={(e) => openGroupMenu(e, grp)}
                          >⋯</button>
                        </div>
                        {!grp.collapsed && members.map(({ l, idx }) => renderLayerRow(l, idx, true))}
                      </div>
                    )
                  })}
                  {shownLayers.map((l, displayIndex) => (
                    l.groupId && validGroupIds.has(l.groupId) ? null : renderLayerRow(l, displayIndex, false)
                  ))}
                </>
              )
            })()}
          </div>
          </div>
          <span
            className={`${styles.layerResizeHandle} ${styles.layerResizeRight}`}
            title={props.t('layer.panelResizeTitle')}
            onPointerDown={startResize('x')}
            onDoubleClick={() => resetSize('x')}
          />
          <span
            className={`${styles.layerResizeHandle} ${styles.layerResizeBottom}`}
            title={props.t('layer.panelResizeTitle')}
            onPointerDown={startResize('y')}
            onDoubleClick={() => resetSize('y')}
          />
          <span
            className={`${styles.layerResizeHandle} ${styles.layerResizeCorner}`}
            title={props.t('layer.panelResizeTitle')}
            onPointerDown={startResize('both')}
            onDoubleClick={() => resetSize('both')}
          />
        </div>
        {drawingOpen && (DrawToolbarComp ? (
          <DrawToolbarComp
            mapRef={props.mapRef}
            sessionId={props.sessionId}
            t={props.t}
            onActiveChange={props.onDrawingActive}
            onDone={() => setDrawingOpen(false)}
          />
        ) : (
          <div className={styles.layerEmpty}>{props.t('layer.drawLoading')}</div>
        ))}
      </div>
      {openMenuPos && (
        <div
          className={styles.layerMenuOverlay}
          onPointerDown={() => setOpenMenuPos(null)}
          onContextMenu={(e) => {
            e.preventDefault()
            setOpenMenuPos(null)
          }}
        >
          <div
            className={styles.layerMenu}
            style={{ left: openMenuPos.x, top: openMenuPos.y }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className={styles.layerMenuItem}
              title={props.t('layer.openProjectTip')}
              onClick={() => {
                setOpenMenuPos(null)
                projectFileRef.current?.click()
              }}
            >
              {props.t('layer.openProject')}
            </button>
            <button
              type="button"
              className={styles.layerMenuItem}
              title={props.t('layer.openMediaTip')}
              onClick={() => {
                setOpenMenuPos(null)
                iframePanesStore.openPanel()
              }}
            >
              {props.t('layer.openMedia')}
            </button>
            <div className={styles.layerMenuDivider} />
            <button
              type="button"
              className={`${styles.layerMenuItem} ${styles.layerMenuItemDanger}`}
              disabled={busy || props.layers.length === 0}
              title={props.t('layer.clearTitle')}
              onClick={() => {
                setOpenMenuPos(null)
                setClearConfirmOpen(true)
              }}
            >
              {props.t('layer.clearBtn')}
            </button>
          </div>
        </div>
      )}
      {addMenuPos && (
        <div
          className={styles.layerMenuOverlay}
          onPointerDown={() => setAddMenuPos(null)}
          onContextMenu={(e) => {
            e.preventDefault()
            setAddMenuPos(null)
          }}
        >
          <div
            className={styles.layerMenu}
            style={{ left: addMenuPos.x, top: addMenuPos.y }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className={styles.layerMenuItem}
              title={props.t('layer.addDataFileTip')}
              onClick={() => {
                setAddMenuPos(null)
                fileRef.current?.click()
              }}
            >
              {props.t('layer.addDataFile')}
            </button>
            <button
              type="button"
              className={styles.layerMenuItem}
              title={props.t('layer.addOnlineTip')}
              onClick={() => {
                setAddMenuPos(null)
                setOnlineModalOpen(true)
              }}
            >
              {props.t('layer.addOnline')}
            </button>
            <button
              type="button"
              className={styles.layerMenuItem}
              title={props.t('layer.addDbTip')}
              onClick={() => {
                setAddMenuPos(null)
                setDbModalOpen(true)
              }}
            >
              {props.t('layer.addDb')}
            </button>
            <button
              type="button"
              className={styles.layerMenuItem}
              title={props.t('layer.addGraphicsTip')}
              onClick={() => {
                setAddMenuPos(null)
                setDrawingOpen((v) => !v)
              }}
            >
              {drawingOpen ? `${props.t('layer.addGraphics')} (${props.t('layer.createBtnClose')})` : props.t('layer.addGraphics')}
            </button>
            <div className={styles.layerMenuDivider} />
            <button
              type="button"
              className={`${styles.layerMenuItem} ${styles.layerMenuItemDanger}`}
              title={props.t('layer.localPathDesc')}
              onClick={() => {
                setAddMenuPos(null)
                setLocalPathValue('')
                setLocalPathOpen(true)
              }}
            >
              {props.t('layer.localPathMenu')}
            </button>
          </div>
        </div>
      )}
      {exportMenuPos && (
        <div
          className={styles.layerMenuOverlay}
          onPointerDown={() => setExportMenuPos(null)}
          onContextMenu={(e) => {
            e.preventDefault()
            setExportMenuPos(null)
          }}
        >
          <div
            className={styles.layerMenu}
            style={{ left: exportMenuPos.x, top: exportMenuPos.y }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className={styles.layerMenuItem}
              title={props.t('layer.spatialAnalysisHint')}
              onClick={() => {
                setExportMenuPos(null)
                prefillAnalysisPrompt('spatial')
              }}
            >
              {props.t('layer.spatialAnalysis')}
            </button>
            <button
              type="button"
              className={styles.layerMenuItem}
              title={props.t('studio.openTitle')}
              onClick={() => {
                setExportMenuPos(null)
                props.onOpenSqlStudio?.()
              }}
            >
              {props.t('studio.openBtn')}
            </button>
          </div>
        </div>
      )}
      {saveMenuPos && (
        <div
          className={styles.layerMenuOverlay}
          onPointerDown={() => setSaveMenuPos(null)}
          onContextMenu={(e) => {
            e.preventDefault()
            setSaveMenuPos(null)
          }}
        >
          <div
            className={styles.layerMenu}
            style={{ left: saveMenuPos.x, top: saveMenuPos.y }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className={styles.layerMenuItem}
              title={props.t('project.saveTitle')}
              onClick={() => {
                setSaveMenuPos(null)
                openSaveDialog()
              }}
            >
              {props.t('project.saveProject')}
            </button>
            <button
              type="button"
              className={styles.layerMenuItem}
              disabled={!props.onExportMap}
              title={props.t('layer.exportMap')}
              onClick={() => {
                setSaveMenuPos(null)
                props.onExportMap?.()
              }}
            >
              {props.t('project.exportMap')}
            </button>
          </div>
        </div>
      )}
      {menu && (() => {
        // 取图层列表里的最新数据（菜单打开期间修改标注设置后，菜单里的控件要跟着更新） / Read the latest data from the layer list (after label settings change while the menu is open, the menu controls must update too)
        const l = props.layers.find((x) => x.id === menu.layer.id) ?? menu.layer
        const isTile3d = l.mode === 'tile3d'
        const isRaster = l.mode === 'raster'
        const isTile = l.mode === 'tile'
        const isVector = !isTile3d && !isRaster && !isTile
        const tileActionDisabledTitle = isTile ? props.t('tile.unsupportedAction') : undefined
        const canPaste = Boolean(props.layerClipboard?.hasItem)
        const groups = props.layerGroups ?? []

        // 「显示标注」：与原符号系统里的地名标签设置相同 / "Show Labels": same place-name label settings as in the original symbology
        const labelFields = l.labelFields ?? []
        const labelsDisabled = (l.renderer === 'deck' && l.dataFormat === 'arrow') || labelFields.length === 0
        const labelsHint = l.renderer === 'deck' && l.dataFormat === 'arrow'
          ? props.t('style.labelsDisabledBig')
          : labelFields.length === 0
            ? props.t('style.labelsNoFields')
            : ''
        const baseStyle = resolveLayerStyle(l)
        const labelOverride = labelStyleOverride[l.id]
        const labelStyle = labelOverride ? { ...baseStyle, ...labelOverride } : baseStyle
        const labelsOn = Boolean(labelStyle.showLabels) && !labelsDisabled
        const activeLabelField = labelStyle.labelField && labelFields.includes(labelStyle.labelField)
          ? labelStyle.labelField
          : (pickDefaultLabelField(labelFields) ?? '')
        const setLabelStyle = (patch: LabelStylePatch): void => {
          setLabelStyleOverride((prev) => ({ ...prev, [l.id]: { ...(prev[l.id] ?? {}), ...patch } }))
          void action({ id: l.id, action: 'set-style', visualStyle: { ...labelStyle, ...patch } })
        }
        const toggleLabels = (): void => {
          if (labelsDisabled) return
          const field = activeLabelField
          setLabelStyle({ showLabels: !labelsOn, ...(field ? { labelField: field } : {}) })
        }
        return (
          <div
            className={styles.layerMenuOverlay}
            onPointerDown={closeMenu}
            onContextMenu={(e) => {
              e.preventDefault()
              closeMenu()
            }}
          >
            <div
              className={styles.layerMenu}
              style={{ left: menu.x, top: menu.y }}
              onPointerDown={(e) => e.stopPropagation()}
            >
              <div className={styles.layerMenuTitle} title={l.name}>
                {l.name}
              </div>

              {(isVector || isTile3d || isTile) && (
                <button
                  type="button"
                  className={styles.layerMenuItem}
                  disabled={(isVector || isTile) && !l.bbox}
                  title={(isVector || isTile) && !l.bbox ? props.t('layer.zoomToLayerDisabled') : undefined}
                  onClick={() => {
                    if (isTile3d) props.onZoomToTile3D?.(l.id)
                    else props.onZoomToLayer?.(l)
                    closeMenu()
                  }}
                >
                  {props.t('layer.zoomToLayer')}
                </button>
              )}

              {isTile && (
                <>
                  <button type="button" className={styles.layerMenuItem} disabled title={tileActionDisabledTitle}>
                    {props.t('layer.attrTable')}
                  </button>
                  <button type="button" className={styles.layerMenuItem} disabled title={tileActionDisabledTitle}>
                    {props.t('layer.symbology')}
                  </button>
                  <button type="button" className={styles.layerMenuItem} disabled title={tileActionDisabledTitle}>
                    {props.t('style.modeGraduated')}
                  </button>
                  <button type="button" className={styles.layerMenuItem} disabled title={tileActionDisabledTitle}>
                    {props.t('layer.chartSymbol')}
                  </button>
                  <button type="button" className={styles.layerMenuItem} disabled title={tileActionDisabledTitle}>
                    {props.t('layer.showLabels')}
                  </button>
                </>
              )}

              {isVector && (
                <>
                  <button
                    type="button"
                    className={styles.layerMenuItem}
                    onClick={() => {
                      props.onShowAttributes(l)
                      closeMenu()
                    }}
                  >
                    {props.t('layer.attrTable')}
                  </button>
                  <button
                    type="button"
                    className={styles.layerMenuItem}
                    onClick={() => {
                      props.onShowStyle(l)
                      closeMenu()
                    }}
                  >
                    {props.t('layer.symbology')}
                  </button>
                  <div
                    className={styles.layerMenuSubWrap}
                    onMouseEnter={() => {
                      setLabelsSubmenuOpen(true)
                      setGroupSubmenuOpen(false)
                    }}
                  >
                    <button
                      type="button"
                      className={`${styles.layerMenuItem} ${styles.layerMenuItemSplit}`}
                      aria-expanded={labelsSubmenuOpen}
                      onClick={() => setLabelsSubmenuOpen((v) => !v)}
                    >
                      <span className={styles.layerMenuItemSplit}>
                        <span>{props.t('layer.showLabels')}</span>
                        {labelsOn && <span aria-hidden="true">✓</span>}
                      </span>
                      <span aria-hidden="true">▸</span>
                    </button>
                    {labelsSubmenuOpen && (
                      <div className={`${styles.layerSubmenu} ${styles.layerSubmenuLabels}`}>
                        <div className={styles.styleRow}>
                          <span className={styles.styleRowLabel}>{props.t('style.showLabels')}</span>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={labelsOn}
                            disabled={labelsDisabled}
                            className={`${styles.styleSwitch}${labelsOn ? ` ${styles.styleSwitchOn}` : ''}`}
                            onClick={toggleLabels}
                          >
                            <span className={styles.styleSwitchThumb} />
                          </button>
                        </div>
                        {labelsHint && <div className={styles.styleHint}>{labelsHint}</div>}
                        <div className={styles.styleRow}>
                          <label className={styles.styleRowLabel} htmlFor={`layer-label-field-${l.id}`}>
                            {props.t('style.labelField')}
                          </label>
                          <select
                            id={`layer-label-field-${l.id}`}
                            className={styles.styleSelect}
                            value={activeLabelField}
                            disabled={labelsDisabled}
                            onChange={(e) => setLabelStyle({ labelField: e.target.value })}
                          >
                            {labelFields.map((f) => (
                              <option key={f} value={f}>{f}</option>
                            ))}
                          </select>
                        </div>
                        <div className={styles.styleRow}>
                          <span className={styles.styleRowLabel}>{props.t('style.labelSize')}</span>
                          <div className={styles.styleSegGroup} role="group" aria-label={props.t('style.labelSize')}>
                            {(['sm', 'md', 'lg'] as const).map((sz) => (
                              <button
                                key={sz}
                                type="button"
                                className={`${styles.styleSegBtn}${labelStyle.labelSize === sz ? ` ${styles.styleSegBtnActive}` : ''}`}
                                onClick={() => setLabelStyle({ labelSize: sz })}
                                aria-pressed={labelStyle.labelSize === sz}
                              >
                                {props.t(sz === 'sm' ? 'style.sizeSm' : sz === 'md' ? 'style.sizeMd' : 'style.sizeLg')}
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </>
              )}

              {!isTile3d && (
                <>
                  {isVector && <div className={styles.layerMenuDivider} />}
                  <button
                    type="button"
                    className={styles.layerMenuItem}
                    disabled={isTile}
                    title={tileActionDisabledTitle}
                    onClick={() => {
                      if (isTile) return
                      void action({ id: l.id, action: 'copy' }).then((r) => {
                        if (r?.ok) showFileEntryToast('ok', r.message ?? props.t('layer.copiedToast', { name: l.name }), 2500)
                      })
                      closeMenu()
                    }}
                  >
                    {props.t('layer.copyLayer')}
                  </button>
                  <button
                    type="button"
                    className={styles.layerMenuItem}
                    disabled={!canPaste}
                    onClick={() => {
                      if (!canPaste) return
                      void action({ id: l.id, afterLayerId: l.id, action: 'paste' }).then((r) => {
                        if (r?.ok) showFileEntryToast('ok', r.message ?? props.t('layer.pastedToast'), 2500)
                      })
                      closeMenu()
                    }}
                  >
                    {props.t('layer.pasteLayer')}
                  </button>
                </>
              )}

              <div className={styles.layerMenuDivider} />

              <button
                type="button"
                className={styles.layerMenuItem}
                onClick={() => {
                  setNameModal({ kind: 'rename-layer', targetId: l.id, value: l.name })
                  closeMenu()
                }}
              >
                {props.t('layer.renameLayer')}
              </button>

              <div
                className={styles.layerMenuSubWrap}
                onMouseEnter={() => {
                  clearGroupSubmenuTimer()
                  setGroupSubmenuOpen(true)
                  setLabelsSubmenuOpen(false)
                }}
                onMouseLeave={() => {
                  clearGroupSubmenuTimer()
                  groupSubmenuTimerRef.current = window.setTimeout(() => {
                    groupSubmenuTimerRef.current = null
                    setGroupSubmenuOpen(false)
                  }, 180)
                }}
              >
                <button
                  type="button"
                  className={`${styles.layerMenuItem} ${styles.layerMenuItemSplit}`}
                  onClick={() => setGroupSubmenuOpen((v) => !v)}
                >
                  <span>{props.t('layer.groupMenu')}</span>
                  <span aria-hidden="true">▸</span>
                </button>
                {groupSubmenuOpen && (
                  <div className={styles.layerSubmenu}>
                    <button
                      type="button"
                      className={styles.layerMenuItem}
                      onClick={() => {
                        setNameModal({ kind: 'new-group', targetId: l.id, value: '' })
                        closeMenu()
                      }}
                    >
                      + {props.t('layer.groupNew')}
                    </button>
                    {groups.length > 0 && <div className={styles.layerMenuDivider} />}
                    {groups.map((g) => (
                      <button
                        key={g.id}
                        type="button"
                        className={`${styles.layerMenuItem} ${styles.layerMenuItemSplit}`}
                        onClick={() => {
                          void action({ id: l.id, action: 'set-group', groupId: g.id })
                          closeMenu()
                        }}
                      >
                        <span>{g.name}</span>
                        {l.groupId === g.id && <span aria-hidden="true">✓</span>}
                      </button>
                    ))}
                    {l.groupId && (
                      <>
                        <div className={styles.layerMenuDivider} />
                        <button
                          type="button"
                          className={styles.layerMenuItem}
                          onClick={() => {
                            void action({ id: l.id, action: 'set-group', groupId: null })
                            closeMenu()
                          }}
                        >
                          {props.t('layer.groupRemoveFrom')}
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>

              {isVector && props.onOpenSqlStudio && (
                <button
                  type="button"
                  className={styles.layerMenuItem}
                  onClick={() => {
                    closeMenu()
                    props.onOpenSqlStudio?.(l.id)
                  }}
                >
                  {props.t('studio.menuOpenLayer')}
                </button>
              )}
              {isVector && (
                <button
                  type="button"
                  className={styles.layerMenuItem}
                  onClick={() => {
                    setExportLayer(l)
                    closeMenu()
                  }}
                >
                  {props.t('layer.exportFeaturesDlg')}
                </button>
              )}
              {isTile && (
                <button type="button" className={styles.layerMenuItem} disabled title={tileActionDisabledTitle}>
                  {props.t('layer.exportFeaturesDlg')}
                </button>
              )}

              <div className={styles.layerMenuDivider} />
              <button
                type="button"
                className={`${styles.layerMenuItem} ${styles.layerMenuItemDanger}`}
                onClick={() => {
                  void action({ id: l.id, action: 'remove' })
                  closeMenu()
                }}
              >
                {props.t('layer.removeShort')}
              </button>

              <div className={styles.layerMenuDivider} />
              <button
                type="button"
                className={styles.layerMenuItem}
                onClick={() => {
                  setPropsLayer(l)
                  closeMenu()
                }}
              >
                {props.t('layer.properties')}
              </button>
            </div>
          </div>
        )
      })()}
      {groupMenu && (
        <div
          className={styles.layerMenuOverlay}
          onPointerDown={() => setGroupMenu(null)}
          onContextMenu={(e) => {
            e.preventDefault()
            setGroupMenu(null)
          }}
        >
          <div
            className={styles.layerMenu}
            style={{ left: groupMenu.x, top: groupMenu.y }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className={styles.layerMenuTitle} title={groupMenu.group.name}>
              📁 {groupMenu.group.name}
            </div>
            <button
              type="button"
              className={styles.layerMenuItem}
              onClick={() => {
                void action({ action: 'group-move', groupId: groupMenu.group.id, direction: 'up' })
                setGroupMenu(null)
              }}
            >
              {props.t('layer.groupMoveUp')}
            </button>
            <button
              type="button"
              className={styles.layerMenuItem}
              onClick={() => {
                void action({ action: 'group-move', groupId: groupMenu.group.id, direction: 'down' })
                setGroupMenu(null)
              }}
            >
              {props.t('layer.groupMoveDown')}
            </button>
            <div className={styles.layerMenuDivider} />
            <button
              type="button"
              className={styles.layerMenuItem}
              onClick={() => {
                setNameModal({ kind: 'rename-group', targetId: groupMenu.group.id, value: groupMenu.group.name })
                setGroupMenu(null)
              }}
            >
              {props.t('layer.groupRename')}
            </button>
            <button
              type="button"
              className={styles.layerMenuItem}
              onClick={() => {
                void action({ action: 'group-ungroup', groupId: groupMenu.group.id })
                setGroupMenu(null)
              }}
            >
              {props.t('layer.groupUngroup')}
            </button>
            <div className={styles.layerMenuDivider} />
            <button
              type="button"
              className={`${styles.layerMenuItem} ${styles.layerMenuItemDanger}`}
              onClick={() => {
                void action({ action: 'group-remove', groupId: groupMenu.group.id })
                setGroupMenu(null)
              }}
            >
              {props.t('layer.groupRemove')}
            </button>
          </div>
        </div>
      )}
      {nameModal && (
        <div
          className={styles.projectModalBackdrop}
          role="dialog"
          aria-modal="true"
          onPointerDown={() => setNameModal(null)}
        >
          <div
            className={styles.projectModalCard}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className={styles.saveModalHead}>
              <div className={styles.projectModalTitle}>
                {nameModal.kind === 'rename-layer'
                  ? props.t('layer.renameTitle')
                  : nameModal.kind === 'new-group'
                    ? props.t('layer.groupNewTitle')
                    : props.t('layer.groupRenameTitle')}
              </div>
              <button type="button" className={styles.attrDrawerClose} onClick={() => setNameModal(null)} aria-label={props.t('attr.close')}>
                ×
              </button>
            </div>
            <input
              type="text"
              className={styles.saveNameInput}
              value={nameModal.value}
              autoFocus
              maxLength={100}
              onChange={(e) => setNameModal((m) => (m ? { ...m, value: e.target.value } : m))}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setNameModal(null)
                // 输入法组字时的回车是确认候选词，不提交 / During IME composition, Enter confirms a candidate and does not submit
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
                if (e.key === 'Enter' && nameModal.value.trim()) void submitNameModal()
              }}
            />
            <div className={styles.projectModalActions}>
              <button type="button" className={styles.projectModalBtn} onClick={() => setNameModal(null)}>
                {props.t('project.cancelBtn')}
              </button>
              <button
                type="button"
                className={`${styles.projectModalBtn} ${styles.projectModalBtnPrimary}`}
                disabled={!nameModal.value.trim()}
                onClick={() => void submitNameModal()}
              >
                {props.t('layer.clearConfirmBtn')}
              </button>
            </div>
          </div>
        </div>
      )}
      <LayerExportModal
        layer={exportLayer}
        selectedRowIndices={exportLayer ? props.selectionByLayer?.[exportLayer.id]?.rowIndices : undefined}
        sessionId={props.sessionId}
        sessionCwd={props.sessionCwd}
        t={props.t}
        onClose={() => setExportLayer(null)}
      />
      <LayerPropertiesModal
        layer={propsLayer}
        sessionId={props.sessionId}
        selectionByLayer={props.selectionByLayer}
        t={props.t}
        onClose={() => setPropsLayer(null)}
        onUpdated={() => props.onRefreshState?.()}
      />
      {localPathOpen && (
        <div
          className={styles.projectModalBackdrop}
          role="dialog"
          aria-modal="true"
          aria-label={props.t('layer.localPathTitle')}
          onPointerDown={() => { if (!busy) setLocalPathOpen(false) }}
        >
          <div
            className={`${styles.projectModalCard} ${styles.localPathModal}`}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className={styles.projectModalTitle}>{props.t('layer.localPathTitle')}</div>
            <div className={styles.projectModalDesc}>{props.t('layer.localPathDesc')}</div>
            <input
              className={styles.localPathInput}
              type="text"
              autoFocus
              value={localPathValue}
              placeholder={props.t('layer.localPathPh')}
              disabled={busy}
              onChange={(e) => setLocalPathValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !busy) void loadFromLocalPath(localPathValue)
                if (e.key === 'Escape' && !busy) setLocalPathOpen(false)
              }}
            />
            <div className={styles.projectModalActions}>
              <button
                type="button"
                className={`${styles.projectModalBtn} ${styles.projectModalBtnGhost}`}
                disabled={busy}
                onClick={() => setLocalPathOpen(false)}
              >
                {props.t('multiLayer.cancel')}
              </button>
              <button
                type="button"
                className={`${styles.projectModalBtn} ${styles.projectModalBtnPrimary}`}
                disabled={busy}
                onClick={() => void loadFromLocalPath(localPathValue)}
              >
                {busy ? props.t('multiLayer.loading') : props.t('layer.localPathLoad')}
              </button>
            </div>
          </div>
        </div>
      )}
      {saveDialogOpen && (
        <div
          className={styles.projectModalBackdrop}
          role="dialog"
          aria-modal="true"
          aria-label={props.t('project.saveDialogTitle')}
          onPointerDown={() => setSaveDialogOpen(false)}
        >
          <div
            className={`${styles.projectModalCard} ${styles.saveProjectModal}`}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className={styles.saveModalHead}>
              <div className={styles.projectModalTitle}>{props.t('project.saveDialogTitle')}</div>
              <button
                type="button"
                className={styles.attrDrawerClose}
                onClick={() => setSaveDialogOpen(false)}
                aria-label={props.t('attr.close')}
              >
                ×
              </button>
            </div>
            <label className={styles.saveNameField}>
              <span className={styles.saveNameLabel}>{props.t('project.saveNameLabel')}</span>
              <input
                type="text"
                className={styles.saveNameInput}
                value={saveProjectName}
                placeholder={props.t('project.saveNamePh')}
                autoFocus
                onChange={(e) => setSaveProjectName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setSaveDialogOpen(false)
                  // 输入法组字时的回车是确认候选词，不触发保存 / During IME composition, Enter confirms a candidate and does not trigger save
                  if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
                  if (e.key === 'Enter' && saveProjectName.trim()) void saveToWorkspace()
                }}
              />
            </label>
            <div className={styles.saveOptionList}>
              <button
                type="button"
                className={`${styles.saveOptionBtn} ${styles.saveOptionBtnPrimary}`}
                disabled={busy}
                onClick={() => void saveToWorkspace()}
              >
                <span className={styles.saveOptionTitle}>
                  {props.t('project.saveWorkspaceTitle')}
                </span>
                <span className={styles.saveOptionDesc}>{props.t('project.saveWorkspaceHint')}</span>
              </button>
              <button
                type="button"
                className={styles.saveOptionBtn}
                disabled={busy}
                onClick={() => void saveAsRgisFile()}
              >
                <span className={styles.saveOptionTitle}>
                  {props.t('project.saveAsTitle')}
                </span>
                <span className={styles.saveOptionDesc}>{props.t('project.saveAsHint')}</span>
              </button>
            </div>
          </div>
        </div>
      )}
      <AddOnlineServiceModal
        open={onlineModalOpen}
        sessionId={props.sessionId}
        sessionCwd={props.sessionCwd}
        t={props.t}
        onClose={() => setOnlineModalOpen(false)}
        onAdded={() => props.onRefreshState?.()}
      />
      <AddDatabaseModal
        open={dbModalOpen}
        sessionId={props.sessionId}
        t={props.t}
        onClose={() => setDbModalOpen(false)}
        onAdded={() => props.onRefreshState?.()}
      />
      {clearConfirmOpen && (
        <div
          className={styles.projectModalBackdrop}
          role="dialog"
          aria-modal="true"
          aria-label={props.t('layer.clearConfirmDesc')}
          onPointerDown={() => setClearConfirmOpen(false)}
        >
          <div
            className={styles.projectModalCard}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className={styles.projectModalTitle}>{props.t('layer.clearConfirmTitle')}</div>
            <div className={styles.projectModalDesc}>{props.t('layer.clearConfirmDesc')}</div>
            <div className={styles.projectModalActions}>
              <button
                type="button"
                className={styles.projectModalBtn}
                onClick={() => setClearConfirmOpen(false)}
              >
                {props.t('layer.clearCancelBtn')}
              </button>
              <button
                type="button"
                className={`${styles.projectModalBtn} ${styles.projectModalBtnDanger}`}
                onClick={clearAll}
              >
                {props.t('layer.clearConfirmBtn')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
