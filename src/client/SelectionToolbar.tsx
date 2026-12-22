import type { JSX } from 'react'
/**
 * 左侧常驻「地图工具」栏（基于 MapLibre 原生 IControl 挂载在 top-left，紧贴 NavigationControl 下方）
 * + SVG 拉框/套索实时绘制覆层 + 地图底部手势提示胶囊。
 *
 * 交互规范：
 * - 默认收起为紧凑的「地图工具」图标按钮（收起态若有非平移工具激活或存在选中要素，角落显示状态点/计数角标）
 * - 点击顶部工具图标，下方工具列表（平移、空间选择、按属性选择、测量、清空选择、缩放至选中、属性表）平滑下拉展开/收起
 * - 默认鼠标状态：平移（`pan`）
 * - 空间选择默认子模式：单击点选（`select-point`），支持向右展开切换「点选 / 拉框 / 套索」
 * - 拉框（`select-box`）与套索（`select-lasso`）：左键按下开启绘制，松开左键立即闭合触发选择
 * - 测量：点击激活/结束测距测面（与空间选择互斥）
 * - 清空选择：清空全部图层的选中要素，并将鼠标复位为默认平移
 * - Esc：拖拽中取消当前手势；非拖拽时退出选择模式回到平移
 *
 * Left-docked "Map Tools" bar (mounted via MapLibre IControl at top-left below NavigationControl)
 * + real-time SVG box/lasso drawing overlay + bottom gesture hint pill.
 * - Collapsed by default into a compact toolbox button (shows badge/dot when features are selected or a tool is active)
 * - Expands into Pan, Spatial Select (Point / Box / Lasso flyout), Select by Attributes, Measure, Clear, Zoom to Selection, and Attribute Table
 * - Esc cancels active drag or returns to default pan mode
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { IControl, Map as MapLibreMap } from 'maplibre-gl'
import type { Polygon } from 'geojson'
import type { WebgisT } from './webgis-i18n.js'
import type { MapInteractionMode, SpatialSelectMode } from './use-map-selection.js'
import styles from './selection.module.css'

/** 拉框 / 套索松手后回调给上层的空间查询载荷。 / Spatial query payload passed to parent when box/lasso drag ends. */
export interface SpatialDragResult {
  kind: 'box' | 'lasso'
  /** 屏幕像素外接框 [[minX, minY], [maxX, maxY]]。 / Screen pixel bounding box [[minX, minY], [maxX, maxY]]. */
  screenBbox: [[number, number], [number, number]]
  /** 屏幕像素顶点（拉框 4 角；套索闭合顶点序列）。 / Screen pixel vertices (4 corners for box; closed vertex ring for lasso). */
  screenPolygon: Array<[number, number]>
  /** 当前地图坐标系下的闭合地理多边形（高德 GCJ-02 底图需由上层转 WGS-84）。 / Closed geographic polygon in current map CRS (caller converts GCJ-02 to WGS-84 if needed). */
  mapPolygon: Polygon
  /** 修饰键决定的集合组合方式：默认 new；Shift=add；Ctrl/Cmd=remove。 / Selection combine mode from modifier keys: default 'new'; Shift='add'; Ctrl/Cmd='remove'. */
  combineMode: 'new' | 'add' | 'remove'
}

export interface SelectionToolbarProps {
  /** MapLibre 地图实例（传 state 或在地图就绪后触发重渲染即可自动挂载 IControl）。 / MapLibre map instance (mounts IControl automatically once ready). */
  map: MapLibreMap | null
  /** 当前会话 id（切换/新开会话时自动复位为默认收起态）。 / Current session ID (resets toolbar to collapsed on session switch). */
  sessionId?: string
  /** 地图容器实时宽度（px），用于工具提示条窄屏自动收起与拉宽自动展开。 / Real-time map container width (px) for auto-collapsing/expanding gesture hints. */
  mapWidth?: number
  /** 地图容器实时高度（px）。 / Real-time map container height (px). */
  mapHeight?: number
  mode: MapInteractionMode
  lastSpatialMode: SpatialSelectMode
  totalSelected: number
  /** 测量工具是否处于激活态。 / Whether the measure tool is active. */
  measuring?: boolean
  /** 底部属性浮窗是否打开（决定底部手势提示胶囊是否上移避让）。 / Whether the bottom attribute drawer is open (raises bottom gesture hint pill). */
  bottomDrawerOpen?: boolean
  t?: WebgisT
  onModeChange: (mode: MapInteractionMode) => void
  onSpatialDragEnd: (result: SpatialDragResult) => void
  onOpenAttrSelect: () => void
  onToggleMeasure?: () => void
  onOpenCompare?: () => void
  onExportSelected?: () => void
  onClearSelection: () => void
  onZoomToSelection: () => void
  onToggleBottomDrawer?: () => void
}

/** 轻量 MapLibre 原生 IControl 容器，将 React 图标栏挂载进 .maplibregl-ctrl-top-left。 / Lightweight MapLibre IControl container that portals the React toolbar into .maplibregl-ctrl-top-left. */
class PortalControl implements IControl {
  private container: HTMLDivElement | null = null
  private readonly onMount: (el: HTMLDivElement | null) => void

  constructor(onMount: (el: HTMLDivElement | null) => void) {
    this.onMount = onMount
  }

  onAdd(): HTMLElement {
    const el = document.createElement('div')
    el.className = 'maplibregl-ctrl'
    el.style.pointerEvents = 'auto'
    this.container = el
    this.onMount(el)
    return el
  }

  onRemove(): void {
    this.onMount(null)
    this.container?.remove()
    this.container = null
  }
}

// ---- 内联 SVG 图标（对齐 RustGIS 视觉语言，零外部图标库依赖） / Inline SVG icons (aligned with RustGIS visual style, zero external icon dependencies) ----

/** 地图工具箱总开关图标（折叠/展开入口）。 / Map toolbox master toggle icon (collapse/expand entry). */
function ToolboxIcon(): JSX.Element {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z" />
    </svg>
  )
}

function PanIcon(): JSX.Element {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 11V6a2 2 0 0 0-4 0v4" />
      <path d="M14 10V4a2 2 0 0 0-4 0v6" />
      <path d="M10 10V6a2 2 0 0 0-4 0v8" />
      <path d="M18 11a2 2 0 1 1 4 0v3a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.9-5.9-2.3L3.3 16.9a2 2 0 0 1 2.8-2.8L6 14" />
    </svg>
  )
}

function PointSelectIcon(): JSX.Element {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3" y="3" width="12" height="12" rx="1.5" stroke="#3b82f6" strokeWidth="1.7" strokeDasharray="3 2" fill="rgba(59,130,246,0.18)" />
      <path d="M11 10.5 14 21l2.2-4.1L20.5 15 11 10.5Z" fill="currentColor" stroke="rgba(15,23,42,0.55)" strokeWidth="0.8" strokeLinejoin="round" />
    </svg>
  )
}

function BoxSelectIcon(): JSX.Element {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3.5" y="4.5" width="17" height="15" rx="1.5" stroke="#3b82f6" strokeWidth="1.8" strokeDasharray="3.5 2.5" fill="rgba(59,130,246,0.18)" />
      <circle cx="3.5" cy="4.5" r="1.6" fill="currentColor" />
      <circle cx="20.5" cy="19.5" r="1.6" fill="currentColor" />
    </svg>
  )
}

function LassoSelectIcon(): JSX.Element {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M5.5 14.5C3.2 12.2 3.8 7.6 7.4 5.6c3.7-2.1 9.6-1.5 11.7 1.7 2 3 .3 7.5-3.4 9.1-3.3 1.5-7.8 1-10.2-1.9Z"
        stroke="#3b82f6"
        strokeWidth="1.8"
        strokeDasharray="3.2 2.2"
        fill="rgba(59,130,246,0.18)"
      />
      <circle cx="7.5" cy="17.5" r="2.2" stroke="currentColor" strokeWidth="1.6" />
      <path d="M9.2 19.2 11.5 21.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  )
}

function AttrSelectIcon(): JSX.Element {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3" y="4" width="14" height="12" rx="1.5" stroke="currentColor" strokeWidth="1.6" />
      <path d="M3 8h14M8 8v8" stroke="currentColor" strokeWidth="1.4" />
      <path d="M3 5.5A1.5 1.5 0 0 1 4.5 4h11A1.5 1.5 0 0 1 17 5.5V8H3V5.5Z" fill="#3b82f6" />
      <path d="M13.5 12h7.5l-2.9 3.6V20l-1.7-1.1v-3.3L13.5 12Z" fill="#60a5fa" stroke="rgba(15,23,42,0.5)" strokeWidth="0.7" strokeLinejoin="round" />
    </svg>
  )
}

/** 尺子 / 测距图标（合入左侧地图工具栏）。 / Ruler / measure icon (integrated into left map toolbar). */
function MeasureIcon(): JSX.Element {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21.3 8.7 15.3 2.7a1 1 0 0 0-1.4 0L2.7 13.9a1 1 0 0 0 0 1.4l6 6a1 1 0 0 0 1.4 0l11.2-11.2a1 1 0 0 0 0-1.4Z" fill="rgba(245,158,11,0.16)" />
      <path d="m7.5 10.5 2 2" />
      <path d="m10.5 7.5 2 2" />
      <path d="m13.5 4.5 2 2" />
      <path d="m4.5 13.5 2 2" />
    </svg>
  )
}

/** 卷帘对比图标：左右分割对比 / Swipe compare icon: split sides */
function CompareIcon(): JSX.Element {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4.5" width="18" height="15" rx="2" fill="rgba(59,130,246,0.14)" />
      <path d="M12 3v18" strokeDasharray="2.5 2" />
      <path d="m8.2 10 2 2-2 2M15.8 10l-2 2 2 2" />
    </svg>
  )
}

function ClearSelectIcon(): JSX.Element {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3.5" y="4" width="13.5" height="13.5" rx="1.5" stroke="currentColor" strokeWidth="1.6" strokeDasharray="3 2.2" />
      <circle cx="17.2" cy="17.2" r="4.6" fill="#ef4444" />
      <path d="m15.4 15.4 3.6 3.6m0-3.6-3.6 3.6" stroke="#ffffff" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  )
}

/** 「所选要素」工具图标（虚线框 + 勾选） / "Selected features" tool icon (dashed box with check) */
function SelectedFeaturesIcon(): JSX.Element {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3.5" y="4" width="17" height="16" rx="2.5" stroke="currentColor" strokeWidth="1.6" strokeDasharray="3 2" fill="rgba(59,130,246,0.14)" />
      <path d="m8 12.2 2.6 2.6L16.2 9" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** 导出要素小图标（下载箭头） / Export features mini icon (download arrow) */
function ExportSmallIcon(): JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 4v10" />
      <path d="m8 10.5 4 4 4-4" />
      <path d="M5 19h14" />
    </svg>
  )
}

function ZoomToSelIcon(): JSX.Element {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3.5" y="4" width="9.5" height="9.5" rx="1.2" fill="rgba(56,189,248,0.28)" stroke="#0ea5e9" strokeWidth="1.5" />
      <circle cx="13.2" cy="13.2" r="5" stroke="currentColor" strokeWidth="1.8" fill="rgba(56,189,248,0.12)" />
      <path d="m17 17 3.8 3.8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}

function TableDrawerIcon(): JSX.Element {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3" y="4.5" width="18" height="15" rx="1.6" stroke="currentColor" strokeWidth="1.6" />
      <path d="M3 9h18M9 9v10.5M3 14h18" stroke="currentColor" strokeWidth="1.4" />
      <path d="M3 6.1A1.6 1.6 0 0 1 4.6 4.5h14.8A1.6 1.6 0 0 1 21 6.1V9H3V6.1Z" fill="#3b82f6" />
    </svg>
  )
}

function InfoSmallIcon(): JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9.5" />
      <path d="M12 16v-4.5" />
      <circle cx="12" cy="8" r="0.7" fill="currentColor" stroke="none" />
    </svg>
  )
}

type DragState =
  | { kind: 'box'; sx: number; sy: number; cx: number; cy: number }
  | { kind: 'lasso'; pts: Array<[number, number]> }

export function SelectionToolbar(props: SelectionToolbarProps): JSX.Element {
  const {
    map,
    sessionId,
    mapWidth = 0,
    mode,
    lastSpatialMode,
    totalSelected,
    measuring = false,
    bottomDrawerOpen = false,
    t,
    onModeChange,
    onSpatialDragEnd,
    onOpenAttrSelect,
    onToggleMeasure,
    onOpenCompare,
    onExportSelected,
    onClearSelection,
    onZoomToSelection,
    onToggleBottomDrawer,
  } = props

  const isEn = t?.('meta.lang') === 'en'
  const [portalHost, setPortalHost] = useState<HTMLDivElement | null>(null)
  /** 默认收起为单一「地图工具」图标；点击后平滑下拉展开工具列表。 / Collapsed into a single "Map Tools" icon by default; smoothly expands tool list on click. */
  const [expanded, setExpanded] = useState(false)
  /** 展开动画完成后开启 overflow:visible，防止右侧空间选择子菜单被裁切。 / Enable overflow:visible after expand animation finishes so right spatial flyout is not clipped. */
  const [overflowVisible, setOverflowVisible] = useState(false)
  const [flyoutOpen, setFlyoutOpen] = useState(false)
  const [selectedFlyoutOpen, setSelectedFlyoutOpen] = useState(false)
  const [drag, setDrag] = useState<DragState | null>(null)
  const [tipNaturalW, setTipNaturalW] = useState(0)
  const [tipPeekOpen, setTipPeekOpen] = useState(false)
  const tipMeasureRef = useRef<HTMLSpanElement>(null)
  const dragRef = useRef<DragState | null>(null)
  const flyoutTimerRef = useRef<number | null>(null)
  const selectedFlyoutTimerRef = useRef<number | null>(null)
  const onSpatialDragEndRef = useRef(onSpatialDragEnd)
  onSpatialDragEndRef.current = onSpatialDragEnd
  const onModeChangeRef = useRef(onModeChange)
  onModeChangeRef.current = onModeChange
  const modeRef = useRef(mode)
  modeRef.current = mode
  const measuringRef = useRef(measuring)
  measuringRef.current = measuring

  // 切换或新开会话时自动收起工具栏并关闭弹出子菜单 / Auto-collapse toolbar and close flyout on session switch
  useEffect(() => {
    setExpanded(false)
    setOverflowVisible(false)
    setFlyoutOpen(false)
    setSelectedFlyoutOpen(false)
  }, [sessionId])

  // 展开动画结束后才允许子菜单溢出，收起瞬间立刻切回 overflow:hidden 并关子菜单 / Allow flyout overflow only after expand animation finishes; revert to overflow:hidden immediately on collapse
  useEffect(() => {
    if (!expanded) {
      setOverflowVisible(false)
      setFlyoutOpen(false)
      setSelectedFlyoutOpen(false)
      return
    }
    const timer = window.setTimeout(() => setOverflowVisible(true), 240)
    return () => window.clearTimeout(timer)
  }, [expanded])

  // 1) 挂载 MapLibre 原生 top-left IControl（紧贴 NavigationControl 下方） / Mount native MapLibre top-left IControl (right below NavigationControl)
  useEffect(() => {
    if (!map) {
      setPortalHost(null)
      return
    }
    const ctrl = new PortalControl(setPortalHost)
    map.addControl(ctrl, 'top-left')
    return () => {
      try { map.removeControl(ctrl) } catch { /* map 已卸载 / map already unmounted */ }
      setPortalHost(null)
    }
  }, [map])

  // 2) 同步地图交互态：拉框/套索禁用 dragPan 与 boxZoom，平移/点选恢复；统一管理光标避免测量切入时被旧 cleanup 清空 / Sync map interaction state: disable dragPan & boxZoom in box/lasso mode, restore in pan/point mode, and manage cursor
  useEffect(() => {
    if (!map) return
    const canvas = map.getCanvas()
    const isDragMode = mode === 'select-box' || mode === 'select-lasso'
    try {
      if (isDragMode) {
        map.dragPan.disable()
        map.boxZoom.disable()
      } else {
        map.dragPan.enable()
        map.boxZoom.enable()
      }
    } catch { /* 地图销毁期忽略 / Ignore during map teardown */ }

    if (canvas) {
      canvas.style.cursor = measuring
        ? 'crosshair'
        : isDragMode
          ? 'crosshair'
          : mode === 'select-point'
            ? 'pointer'
            : ''
    }

    return () => {
      try {
        map.dragPan.enable()
        map.boxZoom.enable()
      } catch { /* 忽略 / Ignore */ }
      if (canvas && !measuringRef.current) canvas.style.cursor = ''
    }
  }, [map, mode, measuring])

  // 3) 拉框 / 套索指针事件（按住左键开启，松开左键闭合触发选择）+ Esc 取消 / Box & lasso pointer events (hold left button to draw, release to close & select) + Esc to cancel
  useEffect(() => {
    if (!map) return
    const isDragMode = mode === 'select-box' || mode === 'select-lasso'
    const canvas = map.getCanvas()

    const cancelDrag = (): void => {
      dragRef.current = null
      setDrag(null)
    }

    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      if (dragRef.current) {
        e.preventDefault()
        cancelDrag()
        return
      }
      if (modeRef.current !== 'pan') {
        e.preventDefault()
        setFlyoutOpen(false)
        onModeChangeRef.current('pan')
      }
    }
    window.addEventListener('keydown', onKeyDown)

    if (!isDragMode || !canvas) {
      cancelDrag()
      return () => { window.removeEventListener('keydown', onKeyDown) }
    }

    const activeKind: 'box' | 'lasso' = mode === 'select-box' ? 'box' : 'lasso'

    const relPoint = (ev: PointerEvent): [number, number] => {
      const rect = canvas.getBoundingClientRect()
      const x = Math.max(0, Math.min(rect.width, ev.clientX - rect.left))
      const y = Math.max(0, Math.min(rect.height, ev.clientY - rect.top))
      return [x, y]
    }

    const onPointerMove = (ev: PointerEvent): void => {
      const cur = dragRef.current
      if (!cur) return
      const [x, y] = relPoint(ev)
      if (cur.kind === 'box') {
        const next: DragState = { kind: 'box', sx: cur.sx, sy: cur.sy, cx: x, cy: y }
        dragRef.current = next
        setDrag(next)
      } else {
        const last = cur.pts[cur.pts.length - 1]
        if (last && (x - last[0]) * (x - last[0]) + (y - last[1]) * (y - last[1]) < 9) return
        const next: DragState = { kind: 'lasso', pts: [...cur.pts, [x, y]] }
        dragRef.current = next
        setDrag(next)
      }
    }

    const finishDrag = (ev: PointerEvent | null): void => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
      const cur = dragRef.current
      dragRef.current = null
      setDrag(null)
      if (!cur || !ev) return

      const combineMode: 'new' | 'add' | 'remove' = ev.shiftKey
        ? 'add'
        : (ev.ctrlKey || ev.metaKey)
          ? 'remove'
          : 'new'

      if (cur.kind === 'box') {
        const [ex, ey] = relPoint(ev)
        const minX = Math.min(cur.sx, ex)
        const maxX = Math.max(cur.sx, ex)
        const minY = Math.min(cur.sy, ey)
        const maxY = Math.max(cur.sy, ey)
        if (maxX - minX < 4 && maxY - minY < 4) return
        const corners: Array<[number, number]> = [
          [minX, minY],
          [maxX, minY],
          [maxX, maxY],
          [minX, maxY],
          [minX, minY],
        ]
        const ring = corners.map((pt) => {
          const ll = map.unproject(pt)
          return [ll.lng, ll.lat]
        })
        onSpatialDragEndRef.current({
          kind: 'box',
          screenBbox: [[minX, minY], [maxX, maxY]],
          screenPolygon: corners,
          mapPolygon: { type: 'Polygon', coordinates: [ring] },
          combineMode,
        })
        return
      }

      // lasso
      const pts = cur.pts
      if (pts.length < 3) return
      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      for (const [px, py] of pts) {
        if (px < minX) minX = px
        if (px > maxX) maxX = px
        if (py < minY) minY = py
        if (py > maxY) maxY = py
      }
      if (maxX - minX < 4 && maxY - minY < 4) return
      const closedScreen: Array<[number, number]> = [...pts, pts[0]!]
      const ring = closedScreen.map((pt) => {
        const ll = map.unproject(pt)
        return [ll.lng, ll.lat]
      })
      onSpatialDragEndRef.current({
        kind: 'lasso',
        screenBbox: [[minX, minY], [maxX, maxY]],
        screenPolygon: closedScreen,
        mapPolygon: { type: 'Polygon', coordinates: [ring] },
        combineMode,
      })
    }

    const onPointerUp = (ev: PointerEvent): void => finishDrag(ev)
    const onPointerCancel = (): void => finishDrag(null)

    const onPointerDown = (ev: PointerEvent): void => {
      if (ev.button !== 0) return
      ev.preventDefault()
      setFlyoutOpen(false)
      const [x, y] = relPoint(ev)
      const initial: DragState = activeKind === 'box'
        ? { kind: 'box', sx: x, sy: y, cx: x, cy: y }
        : { kind: 'lasso', pts: [[x, y]] }
      dragRef.current = initial
      setDrag(initial)
      window.addEventListener('pointermove', onPointerMove)
      window.addEventListener('pointerup', onPointerUp)
      window.addEventListener('pointercancel', onPointerCancel)
    }

    canvas.addEventListener('pointerdown', onPointerDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      canvas.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
      cancelDrag()
    }
  }, [map, mode])

  useEffect(() => () => {
    if (flyoutTimerRef.current != null) window.clearTimeout(flyoutTimerRef.current)
    if (selectedFlyoutTimerRef.current != null) window.clearTimeout(selectedFlyoutTimerRef.current)
  }, [])

  const cancelCloseSelectedFlyout = (): void => {
    if (selectedFlyoutTimerRef.current != null) {
      window.clearTimeout(selectedFlyoutTimerRef.current)
      selectedFlyoutTimerRef.current = null
    }
  }

  const scheduleCloseSelectedFlyout = (): void => {
    cancelCloseSelectedFlyout()
    selectedFlyoutTimerRef.current = window.setTimeout(() => {
      selectedFlyoutTimerRef.current = null
      setSelectedFlyoutOpen(false)
    }, 180)
  }

  const openFlyout = (): void => {
    if (!expanded) return
    setSelectedFlyoutOpen(false)
    if (flyoutTimerRef.current != null) {
      window.clearTimeout(flyoutTimerRef.current)
      flyoutTimerRef.current = null
    }
    setFlyoutOpen(true)
  }

  const scheduleCloseFlyout = (): void => {
    if (flyoutTimerRef.current != null) window.clearTimeout(flyoutTimerRef.current)
    flyoutTimerRef.current = window.setTimeout(() => {
      flyoutTimerRef.current = null
      setFlyoutOpen(false)
    }, 180)
  }

  const isSpatialActive = mode === 'select-point' || mode === 'select-box' || mode === 'select-lasso'
  const currentSpatial: SpatialSelectMode = isSpatialActive ? mode : lastSpatialMode
  const hasActiveTool = measuring || isSpatialActive

  const spatialIcon = currentSpatial === 'select-box'
    ? <BoxSelectIcon />
    : currentSpatial === 'select-lasso'
      ? <LassoSelectIcon />
      : <PointSelectIcon />

  const spatialModeName = currentSpatial === 'select-box'
    ? (isEn ? 'Box Select' : '拉框选择')
    : currentSpatial === 'select-lasso'
      ? (isEn ? 'Lasso Select' : '套索选择')
      : (isEn ? 'Point Select' : '单击点选')

  const badgeText = totalSelected > 999 ? '999+' : String(totalSelected)

  const spatialOptions: Array<{ id: SpatialSelectMode; label: string; tip: string; icon: JSX.Element }> = [
    {
      id: 'select-point',
      label: isEn ? 'Point Select' : '单击点选择',
      tip: isEn ? 'Click feature to select (Shift to add, Ctrl/Cmd to remove)' : '单击地图要素进行选择（Shift 添加，Ctrl/Cmd 移除）',
      icon: <PointSelectIcon />,
    },
    {
      id: 'select-box',
      label: isEn ? 'Box Select' : '拉框选择（四边形）',
      tip: isEn ? 'Drag rectangle with left mouse button, release to select' : '按住左键拖拽四边形，松开触发选择',
      icon: <BoxSelectIcon />,
    },
    {
      id: 'select-lasso',
      label: isEn ? 'Lasso Select' : '拉套索选择',
      tip: isEn ? 'Hold left mouse button to draw freehand polygon, release to select' : '按住左键自由拉多边形，松开闭合触发选择',
      icon: <LassoSelectIcon />,
    },
  ]

  const toggleTitle = expanded
    ? (t?.('toolbar.collapse') ?? (isEn ? 'Collapse map tools' : '收起地图工具'))
    : (t?.('toolbar.title') ?? (isEn ? 'Map tools' : '地图工具'))

  const measureTip = t?.('measure.titleHint')
    ?? (isEn ? 'Measure: click to draw line for length, close loop for area' : '测量：点击画线测长，点回起点闭合成面')

  const toolbarNode = (
    <div
      className={styles.ctrlWrap}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      {/* 顶部「地图工具」折叠/展开主图标按钮（默认收起） / Top "Map Tools" master collapse/expand button (collapsed by default) */}
      <button
        type="button"
        className={`${styles.ctrlBtn}${
          !expanded && measuring
            ? ` ${styles.ctrlBtnMeasureActive}`
            : (!expanded && isSpatialActive)
              ? ` ${styles.ctrlBtnActive}`
              : ''
        }`}
        title={toggleTitle}
        aria-label={toggleTitle}
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <ToolboxIcon />
        <svg
          className={`${styles.ctrlToggleChevron}${expanded ? ` ${styles.ctrlToggleChevronOpen}` : ''}`}
          viewBox="0 0 10 10"
          fill="none"
          aria-hidden="true"
        >
          <path d="M2 3.5 5 6.8 8 3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        {/* 收起态状态反馈：有选中显示计数角标，否则若有非平移工具激活显示状态点 / Collapsed status feedback: show count badge if selected, or active dot if a non-pan tool is active */}
        {!expanded && totalSelected > 0 && <span className={styles.ctrlBadge}>{badgeText}</span>}
        {!expanded && totalSelected === 0 && hasActiveTool && (
          <span
            className={`${styles.ctrlStatusDot}${measuring ? ` ${styles.ctrlStatusDotMeasure}` : ''}`}
            aria-hidden="true"
          />
        )}
      </button>

      {/* 平滑下拉展开的工具清单 / Smoothly expanding dropdown tool list */}
      <div
        className={`${styles.ctrlDrawer}${expanded ? ` ${styles.ctrlDrawerOpen}` : ''}${overflowVisible ? ` ${styles.ctrlDrawerOverflowVisible}` : ''}`}
        aria-hidden={!expanded}
      >
        <div className={styles.ctrlDivider} />

        {/* 平移（默认鼠标状态） / Pan (default cursor mode) */}
        <button
          type="button"
          className={`${styles.ctrlBtn}${mode === 'pan' && !measuring ? ` ${styles.ctrlBtnActive}` : ''}`}
          title={isEn ? 'Pan Map (Default, Esc to return)' : '平移地图（默认，Esc 返回）'}
          aria-label={isEn ? 'Pan Map' : '平移地图'}
          tabIndex={expanded ? 0 : -1}
          onClick={() => {
            setFlyoutOpen(false)
            setSelectedFlyoutOpen(false)
            if (measuring) onToggleMeasure?.()
            onModeChange('pan')
          }}
        >
          <PanIcon />
        </button>

        {/* 空间选择（默认单击点选；悬停/点击展开点选/拉框/套索子菜单） / Spatial Select (defaults to Point Select; hover/click opens Point/Box/Lasso flyout) */}
        <div
          className={styles.spatialAnchor}
          onMouseEnter={openFlyout}
          onMouseLeave={scheduleCloseFlyout}
        >
          <button
            type="button"
            className={`${styles.ctrlBtn}${isSpatialActive ? ` ${styles.ctrlBtnActive}` : ''}`}
            title={isEn
              ? `Spatial Select (${spatialModeName})`
              : `空间选择（当前：${spatialModeName}，悬停或点击切换）`}
            aria-label={isEn ? 'Spatial Select' : '空间选择'}
            tabIndex={expanded ? 0 : -1}
            onClick={() => {
              setSelectedFlyoutOpen(false)
              if (!isSpatialActive) {
                onModeChange(lastSpatialMode)
              } else {
                setFlyoutOpen((v) => !v)
              }
            }}
          >
            {spatialIcon}
            <span className={styles.ctrlCornerArrow} aria-hidden="true" />
          </button>

          {expanded && flyoutOpen && (
            <div className={styles.spatialFlyout} role="menu">
              {spatialOptions.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="menuitem"
                  className={`${styles.spatialFlyoutItem}${mode === opt.id ? ` ${styles.spatialFlyoutItemActive}` : ''}`}
                  title={opt.tip}
                  onClick={() => {
                    onModeChange(opt.id)
                    setFlyoutOpen(false)
                  }}
                >
                  {opt.icon}
                  <span>{opt.label}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* 按属性选择 / Select by Attributes */}
        <button
          type="button"
          className={styles.ctrlBtn}
          title={isEn ? 'Select by Attributes' : '按属性选择要素'}
          aria-label={isEn ? 'Select by Attributes' : '按属性选择'}
          tabIndex={expanded ? 0 : -1}
          onClick={() => {
            setFlyoutOpen(false)
            setSelectedFlyoutOpen(false)
            onOpenAttrSelect()
          }}
        >
          <AttrSelectIcon />
        </button>

        {/* 测量（合入地图工具栏，尺子图标 + 激活态高亮） / Measure (integrated into map toolbar with ruler icon & active state) */}
        {onToggleMeasure && (
          <button
            type="button"
            className={`${styles.ctrlBtn}${measuring ? ` ${styles.ctrlBtnMeasureActive}` : ''}`}
            title={measureTip}
            aria-label={t?.('measure.title') ?? (isEn ? 'Measure' : '测量')}
            tabIndex={expanded ? 0 : -1}
            onClick={() => {
              setFlyoutOpen(false)
              setSelectedFlyoutOpen(false)
              onToggleMeasure()
            }}
          >
            <MeasureIcon />
          </button>
        )}

        {/* 卷帘对比（左右分屏对比两个/多组图层） / Swipe compare (split-compare two/multiple layer sets) */}
        {onOpenCompare && (
          <button
            type="button"
            className={styles.ctrlBtn}
            title={t?.('compare.toolbarTip') ?? (isEn ? 'Swipe compare: choose left and right layers' : '卷帘对比：选择左右图层并排查看')}
            aria-label={t?.('compare.title') ?? (isEn ? 'Swipe Compare' : '卷帘对比')}
            tabIndex={expanded ? 0 : -1}
            onClick={() => {
              setFlyoutOpen(false)
              setSelectedFlyoutOpen(false)
              setExpanded(false)
              onOpenCompare()
            }}
          >
            <CompareIcon />
          </button>
        )}

        <div className={styles.ctrlDivider} />

        {/* 所选要素（点击展开二级菜单：清空选中 / 导出要素） / Selected features (click opens submenu: Clear selection / Export features) */}
        <div
          className={styles.spatialAnchor}
          onMouseEnter={cancelCloseSelectedFlyout}
          onMouseLeave={scheduleCloseSelectedFlyout}
        >
          <button
            type="button"
            className={`${styles.ctrlBtn}${selectedFlyoutOpen || totalSelected > 0 ? ` ${styles.ctrlBtnActive}` : ''}`}
            title={t?.('toolbar.selectedFeaturesTip') ?? (isEn ? 'Selected features: clear selection or export features' : '所选要素：清空选中或导出要素')}
            aria-label={t?.('toolbar.selectedFeatures') ?? (isEn ? 'Selected Features' : '所选要素')}
            aria-haspopup="menu"
            aria-expanded={selectedFlyoutOpen}
            tabIndex={expanded ? 0 : -1}
            onClick={() => {
              setFlyoutOpen(false)
              setSelectedFlyoutOpen((v) => !v)
            }}
          >
            <SelectedFeaturesIcon />
            <span className={styles.ctrlCornerArrow} aria-hidden="true" />
            {totalSelected > 0 && <span className={styles.ctrlBadge}>{badgeText}</span>}
          </button>
          {expanded && selectedFlyoutOpen && (
            <div className={styles.spatialFlyout} role="menu">
              <button
                type="button"
                role="menuitem"
                className={styles.spatialFlyoutItem}
                title={isEn ? 'Clear selection and return to pan' : '清空所有选中要素并恢复平移'}
                onClick={() => {
                  setSelectedFlyoutOpen(false)
                  onClearSelection()
                }}
              >
                <ClearSelectIcon />
                <span>{t?.('toolbar.clearSelection') ?? (isEn ? 'Clear Selection' : '清空选中')}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className={styles.spatialFlyoutItem}
                disabled={(totalSelected ?? 0) === 0}
                style={{
                  opacity: (totalSelected ?? 0) === 0 ? 0.45 : 1,
                  cursor: (totalSelected ?? 0) === 0 ? 'default' : 'pointer',
                }}
                title={(totalSelected ?? 0) === 0
                  ? (t?.('layer.exportFeaturesEmpty') ?? (isEn ? 'Select features on the map first' : '请先在地图中选择要素'))
                  : (t?.('toolbar.exportSelection') ?? (isEn ? 'Export Features' : '导出要素'))}
                onClick={() => {
                  if ((totalSelected ?? 0) === 0) return
                  setSelectedFlyoutOpen(false)
                  onExportSelected?.()
                }}
              >
                <ExportSmallIcon />
                <span>{t?.('toolbar.exportSelection') ?? (isEn ? 'Export Features' : '导出要素')}</span>
              </button>
            </div>
          )}
        </div>

        {/* 缩放至选中 / Zoom to Selection */}
        <button
          type="button"
          className={styles.ctrlBtn}
          disabled={totalSelected === 0}
          title={isEn ? 'Zoom to Selected Features' : '缩放至选中要素'}
          aria-label={isEn ? 'Zoom to Selection' : '缩放至选中'}
          tabIndex={expanded ? 0 : -1}
          onClick={() => {
            setFlyoutOpen(false)
            setSelectedFlyoutOpen(false)
            onZoomToSelection()
          }}
        >
          <ZoomToSelIcon />
        </button>

        {/* 可选：打开/收起底部选中属性表 / Optional: toggle bottom selected-features attribute drawer */}
        {onToggleBottomDrawer && (
          <button
            type="button"
            className={`${styles.ctrlBtn}${bottomDrawerOpen ? ` ${styles.ctrlBtnActive}` : ''}`}
            disabled={totalSelected === 0 && !bottomDrawerOpen}
            title={isEn ? 'Selected Features Attribute Table' : '查看选中要素属性表'}
            aria-label={isEn ? 'Attribute Table' : '属性表'}
            tabIndex={expanded ? 0 : -1}
            onClick={() => {
              setFlyoutOpen(false)
              setSelectedFlyoutOpen(false)
              onToggleBottomDrawer()
            }}
          >
            <TableDrawerIcon />
          </button>
        )}
      </div>
    </div>
  )

  const hintText = mode === 'select-box' || mode === 'select-lasso'
    ? (isEn
      ? 'Drag area · Release to select · Shift add · Ctrl/Cmd remove · Esc cancel'
      : '拖动区域 · 松开以选择 · Shift 添加 · Ctrl/Cmd 移除 · Esc 取消')
    : mode === 'select-point'
      ? (isEn
        ? 'Click feature to select · Shift add · Ctrl/Cmd remove · Esc cancel'
        : '单击要素以选择 · Shift 添加 · Ctrl/Cmd 移除 · Esc 取消')
      : ''

  // 实时测量当前提示文字（中英文自适应）的自然宽度，保证窄地图下零溢出收起、拉宽即时恢复完整文字条 / Measure natural width of hint text (zh/en adaptive) so narrow maps collapse cleanly and wider maps restore the full pill
  useLayoutEffect(() => {
    if (!hintText) {
      setTipNaturalW(0)
      setTipPeekOpen(false)
      return
    }
    const el = tipMeasureRef.current
    if (el) {
      const w = Math.ceil(el.offsetWidth)
      if (w > 0) setTipNaturalW(w)
    }
  }, [hintText])

  const tipCollapsed = Boolean(hintText && mapWidth > 0 && tipNaturalW > 0 && mapWidth < tipNaturalW + 24)

  // 地图拉宽恢复完整文字条或切换提示文案时自动关闭手动展开的气泡 / Auto-close manually opened popover when map widens enough or hint text changes
  useEffect(() => {
    if (!tipCollapsed) setTipPeekOpen(false)
  }, [tipCollapsed, hintText])

  return (
    <>
      {portalHost && createPortal(toolbarNode, portalHost)}

      {/* 隐藏测量节点：实时获取完整提示条真实宽度 / Hidden measurement node: measures natural width of the full gesture hint pill */}
      {hintText && (
        <span ref={tipMeasureRef} className={styles.gestureHintMeasure} aria-hidden="true">
          {hintText}
        </span>
      )}

      {/* SVG 拉框 / 套索绘制覆层 / SVG box & lasso drawing overlay */}
      {drag && (
        <svg className={styles.dragSvgOverlay} aria-hidden="true">
          {drag.kind === 'box' ? (
            <rect
              className={styles.dragShape}
              x={Math.min(drag.sx, drag.cx)}
              y={Math.min(drag.sy, drag.cy)}
              width={Math.abs(drag.cx - drag.sx)}
              height={Math.abs(drag.cy - drag.sy)}
            />
          ) : drag.pts.length >= 2 ? (
            <polygon
              className={styles.dragShape}
              points={drag.pts.map(([px, py]) => `${px},${py}`).join(' ')}
            />
          ) : null}
        </svg>
      )}

      {/* 地图底部手势提示：宽屏显示完整胶囊，窄屏自动收起为 28×28 ⓘ 图标按钮（点击/悬停可看完整提示） / Bottom gesture hint: full pill on wide screens, auto-collapses to 28x28 ⓘ button on narrow screens */}
      {hintText && (tipCollapsed ? (
        <div
          className={`${styles.gestureHintCollapsedWrap}${bottomDrawerOpen ? ` ${styles.gestureHintCollapsedWrapRaised}` : ''}`}
          role="status"
        >
          {tipPeekOpen && (
            <div className={styles.gestureHintPopover} onClick={() => setTipPeekOpen(false)}>
              {hintText}
            </div>
          )}
          <button
            type="button"
            className={styles.gestureHintIconBtn}
            title={hintText}
            aria-label={hintText}
            aria-expanded={tipPeekOpen}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation()
              setTipPeekOpen((v) => !v)
            }}
          >
            <InfoSmallIcon />
          </button>
        </div>
      ) : (
        <div
          className={`${styles.gestureHintPill}${bottomDrawerOpen ? ` ${styles.gestureHintPillRaised}` : ''}`}
          role="status"
        >
          {hintText}
        </div>
      ))}
    </>
  )
}
