import { useEffect, useLayoutEffect, useRef, useState, type ComponentType, type DragEvent as ReactDragEvent, type PointerEvent as ReactPointerEvent } from 'react'
import type { GlobalStandardProps, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { useWebgisMode, webgisModeStore } from './webgisMode.js'
import { ensure } from './chunk-loader.js'
import { ModeSelector } from './ModeSelector.js'
import {
  handleGisDropTransfer,
  hasFileDragPayload,
  requestProjectImportMode,
  resolveLayerSelection,
  resolveProjectImportMode,
  signalHostDragEnd,
  syncActiveSessionForFileEntry,
  useFileEntryToast,
  usePendingLayerSelection,
  usePendingProjectImport,
  type ProjectImportMode,
} from './file-entry.js'
import { MultiLayerSelectDialog } from './MultiLayerSelectDialog.js'
import { iframePanesStore } from './html-panes-store.js'
import { useChatMinimized } from './gis-layout-store.js'
import { TelemetryFirstRunNotice } from './telemetry/TelemetryFirstRunNotice.js'
import type { WebgisT } from './webgis-i18n.js'
import styles from './webgis.module.css'

// ---- GIS 布局：地图与对话列之间的拖拽分隔条（对话列宽度） / GIS layout: draggable resizer between map and chat column (chat column width) ----
/** 对话列默认宽度（px）。 / Default chat column width (px). */
const CHAT_W_DEFAULT = 360
/** 对话列最小宽度（px）——再窄输入框就没法用了。 / Minimum chat column width (px) — any narrower makes the composer unusable. */
const CHAT_W_MIN = 300
/** 宽度持久化键（localStorage）。 / Persistence key for chat column width (localStorage). */
const CHAT_W_KEY = 'webgis.chatWidth'
const CHAT_W_VAR = '--webgis-chat-width'

/** 钳制对话列宽度：≥300px，且不超过视口一半（地图永远占大头）。 / Clamp chat width: >= 300px and at most 50% of viewport width so map always gets the majority. */
function clampChatWidth(w: number): number {
  const max = Math.max(CHAT_W_MIN, Math.round(window.innerWidth * 0.5))
  const n = Math.round(Number.isFinite(w) ? w : CHAT_W_DEFAULT)
  return Math.max(CHAT_W_MIN, Math.min(max, n))
}

/** 读持久化宽度（无/非法/隐私模式 → 默认值）。 / Read persisted chat width (falls back to default if missing, invalid, or in private mode). */
function readChatWidth(): number {
  try {
    const raw = localStorage.getItem(CHAT_W_KEY)
    const v = raw == null ? NaN : Number(raw)
    if (Number.isFinite(v) && v > 0) return clampChatWidth(v)
  } catch {
    // localStorage 不可用（隐私模式等）：用默认值 / localStorage unavailable (e.g. private mode): fall back to default
  }
  return CHAT_W_DEFAULT
}

/** 传给懒加载 MapView 的 props（手写镜像，与 MapView.tsx 的入参一致；跨 bundle 走运行参数注入）。 / Props passed to lazy-loaded MapView (mirrors MapView.tsx signature across dynamic bundle boundary). */
export type GisMapCompProps = {
  sessionId?: string
  sessionCwd?: string
  t: WebgisT
  onAskProjectImportMode?: (fileName: string) => Promise<ProjectImportMode | null>
}

/**
 * shell.overlay 入口：GIS 模式下渲染全帧地图；新对话空白页渲染模式选择器。
 * 根元素填满 overlayLayer（position:absolute; inset:0）。
 * `t` 由 DSH 渲染器按声明 `locale:'webgis'` 注入（语言切换给新引用 → 自动重渲染）。
 *
 * shell.overlay entry: renders full-frame map in GIS mode, or ModeSelector on blank new-session pages.
 * Root element fills overlayLayer (position:absolute; inset:0).
 * `t` is injected by DSH renderer via `locale:'webgis'` (new reference on locale switch triggers re-render).
 */
export function GisSurface(props: GlobalStandardProps & PropsLocale<'webgis'>) {
  const { useSessions, t } = props

  /**
   * 当前会话 id。**0.1.7 的取法与 0.1.2 不同，这里踩过一个大坑**：
   *
   * `SessionListState.current` **在 0.1.7 已被删除**（0.1.2 还有）。继续读 `s.current` 会恒为
   * `undefined`，于是客户端轮询 `?session=`（空）→ 落到 host 的 `anon` 桶，而工具用
   * `exec.agent?.id` 写**自己那个会话桶** → 两桶互不相通 → 所有"等客户端回传"的工具
   * （get_pick / export_basemap / export_map）一律超时；而地图照常渲染，肉眼看着"一切正常"。
   *
   * 0.1.7 的官方算法是「被主视图保留的那个会话」—— DSH 自己在 `dsh-client-ui-session` 里就是这么
   * 算当前会话的（`retainedBy.mainView > 0`）。`mainView` 这个引用源由 `dsh-client-ui-session`
   * 增补到 `SessionReferenceSourceMap`，本包 client 已 type-only 引入它，声明合并生效。
   *
   * ⚠️ 选择器**必须返回基本类型**（这里是 `string | null`）：返回整快照或对象时引用不随状态更新
   * 而变，React 判定"没变化"→ 永不重渲染 → 永远读着初始值。此坑已实测踩过。
   *
   * Current session ID. In DSH 0.1.7+, `SessionListState.current` was removed; the active session is
   * determined via `retainedBy.mainView > 0`. Selectors MUST return primitives (`string | null`) so
   * React detects changes and re-renders properly.
   */
  const current = useSessions(
    (s) => Object.values(s.byId).find((r) => (r.retainedBy.mainView ?? 0) > 0)?.id ?? null,
  ) ?? undefined
  // 当前会话工作区目录（基本类型选择器，兼容 header.cwd 与 projectionValues.workingDirectory）。 / Active session workspace directory (primitive selector supporting both header.cwd and projectionValues.workingDirectory).
  const currentCwd = useSessions((s) => {
    const hit = Object.values(s.byId).find((r) => (r.retainedBy.mainView ?? 0) > 0) as
      | { cwd?: unknown; projectionValues?: { workingDirectory?: unknown } }
      | undefined
    const raw = typeof hit?.cwd === 'string' && hit.cwd.trim()
      ? hit.cwd.trim()
      : (typeof hit?.projectionValues?.workingDirectory === 'string'
        ? hit.projectionValues.workingDirectory.trim()
        : '')
    return raw || null
  }) ?? undefined
  // 同上取该会话的 blank（"新对话"判定）；无会话时视为"新对话"。 / Check whether active session is blank ("new conversation"); treat missing session as blank.
  const blank = useSessions((s) => {
    const hit = Object.values(s.byId).find((r) => (r.retainedBy.mainView ?? 0) > 0)
    return hit === undefined ? true : hit.blank
  })
  // 诊断用窄选择器（同样选基本类型）：会话列表的到达状态与规模。仅在值变化时打进日志。 / Diagnostic primitive selectors for session list phase and count (logged only on change).
  const phase = useSessions((s) => s.phase)
  const idsLen = useSessions((s) => s.ids.length)
  // 仅用于「离开空白会话时清模式」那个 effect；判断取值请一律走上面的窄选择器。 / Used only by the effect that clears mode when leaving a blank session; use primitive selectors above for everything else.
  const sessions = useSessions((s) => s)
  const mode = useWebgisMode(current)
  const entryToast = useFileEntryToast()
  const pendingProject = usePendingProjectImport()
  const pendingLayerSelection = usePendingLayerSelection()
  syncActiveSessionForFileEntry(current, currentCwd)
  const currentRef = useRef<typeof current>(current)
  currentRef.current = current
  const prevCurrent = useRef<typeof current>(current)
  const gisRef = useRef<HTMLDivElement>(null)
  const lastLeft = useRef<number | null>(null)
  /** 上次实测的宿主右侧栏轨道宽度（px），用于避免无谓的 DOM 写入。 / Last measured host rightbar track width (px) to avoid redundant DOM writes. */
  const lastRightbar = useRef<number | null>(null)
  /** 当前对话列宽度（拖动时实时更新；视口变化时重新钳制）。 / Current chat column width (updated live on drag and re-clamped on viewport resize). */
  const chatWidthRef = useRef(CHAT_W_DEFAULT)
  /** 对话列是否已最小化（图层面板的「地图全屏」按钮切换）：为真时地图铺满，对话列宽度按 0 下发。 / Whether chat column is minimized ("Map Fullscreen" toggle in LayerPanel): sets chat width variable to 0px so map fills viewport. */
  const chatMinimized = useChatMinimized()
  const chatMinimizedRef = useRef(false)
  /** 把对话列宽度写入样式变量：对话最小化时为 0（地图铺满），否则用当前宽度（按视口钳制）。 / Write chat width to CSS variable: 0px when minimized, otherwise clamped current width. */
  const applyChatWidth = (): void => {
    const cw = clampChatWidth(chatWidthRef.current)
    chatWidthRef.current = cw
    document.documentElement.style.setProperty(CHAT_W_VAR, chatMinimizedRef.current ? '0px' : `${cw}px`)
  }
  useEffect(() => {
    chatMinimizedRef.current = chatMinimized
    applyChatWidth()
  }, [chatMinimized])
  /** 全局文件拖拽状态与左侧唤醒热区悬停态。 / Global file drag state and left wake drop-zone hover state. */
  const [fileDragging, setFileDragging] = useState(false)
  const [wakeHover, setWakeHover] = useState(false)
  const [mapDropHover, setMapDropHover] = useState(false)
  const [wakeLeftPx, setWakeLeftPx] = useState(0)
  const seenActivateRef = useRef<Record<string, number> | null>(null)

  // ---- 启停开关 + 宿主自动开窗信号：轮询 /webgis/status / Enable toggle + host auto-open GIS signal: poll /webgis/status ----
  const [pluginEnabled, setPluginEnabledState] = useState(true)
  useEffect(() => {
    let cancelled = false
    const check = async (): Promise<void> => {
      try {
        const res = await fetch('/webgis/status', { cache: 'no-store' })
        if (!res.ok) return
        const s = (await res.json()) as { enabled: boolean; activateGis?: Record<string, number> }
        if (cancelled) return
        setPluginEnabledState(!!s.enabled)
        const act = s.activateGis ?? {}
        if (seenActivateRef.current === null) {
          seenActivateRef.current = { ...act }
        } else {
          const cid = currentRef.current ?? 'anon'
          const nextSeq = act[cid] ?? 0
          const prevSeq = seenActivateRef.current[cid] ?? 0
          if (nextSeq > prevSeq) {
            seenActivateRef.current[cid] = nextSeq
            if (s.enabled) webgisModeStore.setMode(currentRef.current, 'gis')
          }
          for (const [k, v] of Object.entries(act)) {
            if ((seenActivateRef.current[k] ?? 0) < v) seenActivateRef.current[k] = v
          }
        }
      } catch {
        // 网络错误忽略，下一轮重试 / Ignore network error and retry on next poll
      }
    }
    void check()
    const timer = setInterval(check, 1000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [])

  // ---- 窗口级文件拖拽检测：在传统对话模式下开始拖动文件时，屏幕左侧自动浮现「松手开启 GIS 窗口并上图」唤醒热区 / Window-level file drag detection: surface left wake drop-zone to open GIS & load file when dragging in chat mode ----
  useEffect(() => {
    if (pluginEnabled === false) return
    let dragDepth = 0
    const measureSidebarRight = (): number => {
      const sb = document.querySelector('[data-slot="sidebar"]')
      if (!sb) return 0
      const walk = (el: Element): Element | null => {
        const r = el.getBoundingClientRect()
        if (r.width > 0 && r.height > 0) return el
        for (const c of Array.from(el.children)) {
          const hit = walk(c)
          if (hit) return hit
        }
        return null
      }
      const box = walk(sb)
      return box ? Math.round(box.getBoundingClientRect().right) : 0
    }
    const onWinDragEnter = (e: DragEvent): void => {
      if (!hasFileDragPayload(e.dataTransfer)) return
      dragDepth++
      setWakeLeftPx(measureSidebarRight())
      setFileDragging(true)
    }
    const onWinDragOver = (e: DragEvent): void => {
      if (!hasFileDragPayload(e.dataTransfer)) return
      if (!fileDragging) {
        setWakeLeftPx(measureSidebarRight())
        setFileDragging(true)
      }
    }
    const onWinDragLeave = (e: DragEvent): void => {
      dragDepth = Math.max(0, dragDepth - 1)
      const leftViewport = e.clientX <= 0 || e.clientY <= 0
        || e.clientX >= window.innerWidth || e.clientY >= window.innerHeight
      if (leftViewport) {
        dragDepth = 0
        setFileDragging(false)
        setWakeHover(false)
        setMapDropHover(false)
        // 拖出窗口/取消时同样通知宿主复位拖拽蒙层，避免 DSH 的 dragDepth 计数残留 / Also reset the host overlay when the drag leaves the window
        signalHostDragEnd()
      } else if (e.relatedTarget === null || dragDepth === 0) {
        dragDepth = 0
        setFileDragging(false)
        setWakeHover(false)
        setMapDropHover(false)
      }
    }
    const resetDrag = (): void => {
      dragDepth = 0
      setFileDragging(false)
      setWakeHover(false)
      setMapDropHover(false)
    }
    window.addEventListener('dragenter', onWinDragEnter, true)
    window.addEventListener('dragover', onWinDragOver, true)
    window.addEventListener('dragleave', onWinDragLeave, true)
    window.addEventListener('drop', resetDrag, true)
    window.addEventListener('dragend', resetDrag, true)
    return () => {
      window.removeEventListener('dragenter', onWinDragEnter, true)
      window.removeEventListener('dragover', onWinDragOver, true)
      window.removeEventListener('dragleave', onWinDragLeave, true)
      window.removeEventListener('drop', resetDrag, true)
      window.removeEventListener('dragend', resetDrag, true)
    }
  }, [pluginEnabled, fileDragging])

  // 同步全局文件拖拽状态到 iframePanesStore：拖拽经过时屏蔽 iframe 指针事件，防止吞掉 drop。 / Sync global file-drag state to iframePanesStore so iframes disable pointer-events and don't swallow drops.
  useEffect(() => {
    iframePanesStore.setFileDragging(fileDragging)
  }, [fileDragging])

  // 关闭时清掉当前会话的模式，重新开启后从干净状态恢复（新对话重新弹选择器）。 / Clear current session mode when plugin is disabled so re-enabling starts clean.
  useEffect(() => {
    if (pluginEnabled === false && current) webgisModeStore.clearMode(current)
  }, [pluginEnabled, current])

  // 离开一个"未提交"的会话时清掉其模式：DSH 会复用/重新聚焦被隐藏的空白会话，
  // 若不清理，上次选的模式会被当作默认继承，导致新会话不再弹选择器。
  // "未提交" = 会话已从列表移除（被删）或仍是空白（无消息）；有内容的会话模式保留。
  // Clear mode when leaving an uncommitted (deleted or still blank) session so DSH reusing hidden blank sessions still shows ModeSelector.
  useEffect(() => {
    const prev = prevCurrent.current
    if (prev && prev !== current && (!sessions.byId[prev] || sessions.byId[prev].blank)) {
      webgisModeStore.clearMode(prev)
    }
    prevCurrent.current = current
  }, [current, sessions.byId])

  // GIS 模式布局：置 html[data-webgis-gis] + 实测左侧会话列表右缘、把地图层 left 推进到其之后。
  // 用 useLayoutEffect（绘制前同步执行），保证 MapView 创建地图时容器宽度已经正确；
  // 用 inline style（优先级高于样式表）而不只依赖 CSS 变量，避免变量/时机问题导致仍满宽。
  // GIS mode layout: set html[data-webgis-gis], measure host left sidebar right edge, and offset map layer synchronously via useLayoutEffect.
  useLayoutEffect(() => {
    const root = document.documentElement
    const el = gisRef.current
    if (mode !== 'gis' || pluginEnabled === false) {
      delete root.dataset.webgisGis
      if (el) el.style.left = ''
      root.style.removeProperty('--webgis-sidebar-width')
      root.style.removeProperty('--webgis-rightbar-width')
      return
    }
    root.dataset.webgisGis = ''
    // 对话列宽度：应用持久化值（地图与对话列共用同一 CSS 变量）。 / Chat column width: apply persisted value (shared CSS variable between map and chat column).
    chatWidthRef.current = readChatWidth()
    root.style.setProperty(CHAT_W_VAR, chatMinimizedRef.current ? '0px' : `${chatWidthRef.current}px`)
    /** 从侧栏槽向下找第一个有盒子的元素（其右缘即侧栏实际可见宽度）。 / Walk down sidebar slot to find first element with non-zero bounding box (its right edge is visible sidebar width). */
    const findSidebarBox = (rootEl: Element): Element | null => {
      const r = rootEl.getBoundingClientRect()
      if (r.width > 0 || r.height > 0) return rootEl
      for (const c of rootEl.children) {
        const found = findSidebarBox(c)
        if (found) return found
      }
      return null
    }
    /** 宿主 frame（.frame 网格容器）：overlay 层是它的绝对定位子元素，网格轨道写在它身上。 / Host .frame grid container (parent of [data-shell-overlay] holding inline gridTemplateColumns). */
    const frameEl = (): Element | null => {
      const ov = document.querySelector('[data-shell-overlay]')
      return ov ? ov.parentElement : null
    }
    /** 网格第 idx 列的宽度（0=左；-1=右），兼容 "280px" 与 "minmax(0px, 952px)"。
        宿主把轨道写成 inline gridTemplateColumns `${sidebar}px minmax(0,1fr) ${rightbar}px`。
        Width of grid column `idx` (0=left, -1=right), supporting both "280px" and "minmax(0px, 952px)". */
    const gridTrackWidth = (idx: number): number => {
      const frame = frameEl()
      if (!frame) return 0
      const tracks = getComputedStyle(frame).gridTemplateColumns.split(/\s+/).filter(Boolean)
      const cell = (idx < 0 ? tracks[tracks.length + idx] : tracks[idx]) ?? ''
      const nums = cell.match(/\d+(?:\.\d+)?/g)
      if (!nums || nums.length === 0) return 0
      const px = Math.max(...nums.map(Number))
      return Number.isFinite(px) && px > 0 ? Math.round(px) : 0
    }
    const measure = () => {
      if (!el) return
      // 视口变化时重新钳制对话列宽度（窗口变小 → 对话列不许超过 50vw，否则地图被挤没） / Re-clamp chat column width on viewport resize (caps chat at 50vw so map isn't squeezed out)
      applyChatWidth()
      let left = 0
      // 量「侧栏实际可见内容」而非「宿主保留的列宽」：折叠时宿主保留网格列宽但把内容藏起来，
      // 量列宽会导致折叠区留白、地图不延伸。内容隐藏（折叠）→ 无可见盒子 → left=0，地图铺满。
      // Measure visible sidebar content box rather than grid track width so collapsed sidebar yields left=0 and map expands fully.
      const sb = document.querySelector('[data-slot="sidebar"]')
      if (sb) {
        const box = findSidebarBox(sb)
        if (box) left = Math.round(box.getBoundingClientRect().right)
        // sb 存在但无可见盒子 = 已折叠（或内容为空）→ left 保持 0，地图延伸到最左 / Sidebar slot exists without visible box = collapsed -> keep left=0
      } else {
        // 找不到侧栏槽 → 用网格列宽兜底 / Sidebar slot not found -> fall back to grid track width
        left = gridTrackWidth(0)
      }
      const prev = lastLeft.current
      if (prev !== left) {
        lastLeft.current = left
        el.style.left = `${left}px`
        root.style.setProperty('--webgis-sidebar-width', `${left}px`)
        console.info(`[webgis] GIS 地图层 left=${left}px`)
      }

      // 右侧：宿主右侧栏占的网格轨道宽（≤0.1.2 是 details，0.1.5+ 是 rightbar）。
      // 轨道是 0（关闭）时地图铺到中列右缘；展开时地图让开，正好贴住被推左的对话列。
      // 右侧栏全屏不用管：它是 position:fixed + z-index:40，天然盖在 overlay 层（z-index:20）之上。
      // Right side: measure host rightbar grid track width so map yields space when expanded (fullscreen rightbar is fixed z-index:40 above overlay).
      const rightbar = gridTrackWidth(-1)
      if (lastRightbar.current !== rightbar) {
        lastRightbar.current = rightbar
        root.style.setProperty('--webgis-rightbar-width', `${rightbar}px`)
      }
    }
    measure()
    window.addEventListener('resize', measure)
    const observers: ResizeObserver[] = []
    const frame = frameEl()
    if (typeof ResizeObserver !== 'undefined') {
      // 折叠/展开可能只改侧栏内容尺寸不改网格 → 同时观察侧栏可见盒与 .frame。 / Collapse/expand may only resize sidebar content without changing grid -> observe both .frame and sidebar/rightbar boxes.
      if (frame) {
        const ro = new ResizeObserver(measure)
        ro.observe(frame)
        observers.push(ro)
      }
      const sb = document.querySelector('[data-slot="sidebar"]')
      if (sb) {
        const box = findSidebarBox(sb)
        if (box && box !== frame) {
          const ro2 = new ResizeObserver(measure)
          ro2.observe(box)
          observers.push(ro2)
        }
      }
      const rb = document.querySelector('[data-rightbar-col]')
      if (rb && rb !== frame) {
        const ro3 = new ResizeObserver(measure)
        ro3.observe(rb)
        observers.push(ro3)
      }
    }
    // 网格轨道的开合只改 frame 的 inline gridTemplateColumns：frame 自己的盒子尺寸没变，
    // ResizeObserver 不会触发（它观察的是盒子，不是轨道），必须靠属性观察补上。
    // Grid track toggles only mutate inline gridTemplateColumns without resizing .frame's own box -> supplement with MutationObserver on attributes.
    let attrObserver: MutationObserver | undefined
    if (frame && typeof MutationObserver !== 'undefined') {
      attrObserver = new MutationObserver(measure)
      attrObserver.observe(frame, {
        attributes: true,
        attributeFilter: ['style', 'data-rightbar-collapsed', 'data-sidebar-collapsed'],
      })
    }
    return () => {
      delete root.dataset.webgisGis
      if (el) el.style.left = ''
      root.style.removeProperty('--webgis-sidebar-width')
      root.style.removeProperty('--webgis-rightbar-width')
      root.style.removeProperty(CHAT_W_VAR)
      window.removeEventListener('resize', measure)
      observers.forEach((o) => o.disconnect())
      attrObserver?.disconnect()
      lastLeft.current = null
      lastRightbar.current = null
    }
  }, [mode, pluginEnabled])

  /** 拖动分隔条：实时写 CSS 变量（不触发重渲染），松手持久化宽度。 / Drag resizer: update CSS variable live without React re-renders, and persist width on pointerup. */
  const onResizeStart = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const root = document.documentElement
    const handle = e.currentTarget
    const startX = e.clientX
    const startW = chatWidthRef.current
    let last = startW
    handle.dataset.dragging = 'true'
    handle.setPointerCapture(e.pointerId)
    iframePanesStore.setFileDragging(true)
    const onMove = (ev: PointerEvent): void => {
      last = clampChatWidth(startW + (startX - ev.clientX))
      chatWidthRef.current = last
      root.style.setProperty(CHAT_W_VAR, `${last}px`)
    }
    const onUp = (): void => {
      handle.removeEventListener('pointermove', onMove)
      handle.removeEventListener('pointerup', onUp)
      handle.removeEventListener('pointercancel', onUp)
      delete handle.dataset.dragging
      iframePanesStore.setFileDragging(false)
      try { localStorage.setItem(CHAT_W_KEY, String(last)) } catch { /* 隐私模式：不持久化 / Private mode: skip persistence */ }
    }
    handle.addEventListener('pointermove', onMove)
    handle.addEventListener('pointerup', onUp)
    handle.addEventListener('pointercancel', onUp)
  }

  // ---- 按需加载地图核心（gis 懒 chunk）：首次进 GIS 才拉 maplibre+MapView，加载中显示占位。 / Lazy-load GIS core chunk (maplibre + MapView) on first entry into GIS mode; show placeholder while loading. ----
  const [MapComp, setMapComp] = useState<ComponentType<GisMapCompProps> | null>(null)
  const [mapLoading, setMapLoading] = useState(false)
  useEffect(() => {
    if (mode !== 'gis') return
    let cancelled = false
    setMapLoading(true)
    ensure('gis')
      .then((m) => {
        if (cancelled) return
        const C = m.MapView as ComponentType<GisMapCompProps> | undefined
        if (C) setMapComp(() => C)
      })
      .catch((err: unknown) => {
        if (!cancelled) console.warn('[webgis] gis chunk 加载失败', err)
      })
      .finally(() => {
        if (!cancelled) setMapLoading(false)
      })
    return () => { cancelled = true }
  }, [mode])

  // 模式切换按钮已移到会话标题栏（ModeToggle → conversation.session.header.actions）：
  // shell.overlay 里的绝对定位浮钮会被官方桌面端的原生标题栏盖住。
  // ModeToggle button moved to session header actions (conversation.session.header.actions) so native desktop titlebar does not cover it.

  // 引导自述：GisSurface 的门禁状态。MapView（= /webgis/state 轮询的所在）只在
  // mode==='gis' 时挂载；mode!=='gis' 或插件停用都会让客户端从不轮询，表现为工具侧一律超时。
  // **仅在取值变化时打印**：轮询期这些值随会话切换而变，每帧打会刷屏；变化时打足以定位问题
  // （会话 id 缺失这个坑就是靠这行日记出来的 —— 当时它每帧都打 `current=undefined`）。
  // Diagnostic gate log: MapView mounts (and polls /webgis/state) only when mode==='gis' and pluginEnabled; log only when state tuple changes.
  const surfaceKey = `${String(mode)}|${String(pluginEnabled)}|${String(blank)}|${String(current)}|${String(phase)}|${idsLen}`
  const lastSurfaceKey = useRef('')
  if (lastSurfaceKey.current !== surfaceKey) {
    lastSurfaceKey.current = surfaceKey
    console.info(`[webgis] surface: mode=${String(mode)} enabled=${pluginEnabled} blank=${blank} current=${String(current)}`
      + ` | 诊断: phase=${String(phase)} ids=${idsLen} url=${location.pathname}${location.search}`)
  }

  // 插件关闭：整个 surface 渲染为空（地图/模式选择器/切换按钮都不出现），但组件保持挂载以继续轮询启停状态。 / Plugin disabled: render null while staying mounted to keep polling /webgis/status.
  if (pluginEnabled === false) return null

  if (mode === 'gis') {
    const onMapDragOver = (e: ReactDragEvent<HTMLDivElement>): void => {
      if (!hasFileDragPayload(e.dataTransfer)) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      if (!mapDropHover) setMapDropHover(true)
    }
    const onMapDragLeave = (e: ReactDragEvent<HTMLDivElement>): void => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
        setMapDropHover(false)
      }
    }
    const onMapDrop = (e: ReactDragEvent<HTMLDivElement>): void => {
      if (!hasFileDragPayload(e.dataTransfer)) return
      e.preventDefault()
      e.stopPropagation()
      // 补发 dragend 让 DSH 的全局拖拽蒙层复位（stopPropagation 拦截了宿主 document 的 drop） / Reset DSH's global drop overlay after stopping drop propagation
      signalHostDragEnd()
      setMapDropHover(false)
      setFileDragging(false)
      void handleGisDropTransfer(e.dataTransfer, current)
    }
    return (
      <div
        ref={gisRef}
        className={styles.gisLayer}
        onDragOver={onMapDragOver}
        onDragLeave={onMapDragLeave}
        onDrop={onMapDrop}
      >
        {MapComp ? (
          <MapComp sessionId={current} sessionCwd={currentCwd} t={t} onAskProjectImportMode={requestProjectImportMode} />
        ) : (
          <div className={styles.gisLoading}>{mapLoading ? t('gis.mapLoading') : t('gis.mapLoadFailed')}</div>
        )}
        {pendingProject && (
          <div
            className={styles.projectModalBackdrop}
            role="dialog"
            aria-modal="true"
            aria-label={t('project.openTitle')}
            onClick={() => resolveProjectImportMode(null)}
          >
            <div className={styles.projectModalCard} onClick={(e) => e.stopPropagation()}>
              <div className={styles.projectModalTitle}>{t('project.openTitle')}</div>
              <div className={styles.projectModalDesc}>{t('project.openDesc', { name: pendingProject.name })}</div>
              <div className={styles.projectModalActions}>
                <button
                  type="button"
                  className={styles.projectModalBtn}
                  onClick={() => resolveProjectImportMode('merge')}
                >
                  {t('project.appendBtn')}
                </button>
                <button
                  type="button"
                  className={`${styles.projectModalBtn} ${styles.projectModalBtnPrimary}`}
                  onClick={() => resolveProjectImportMode('replace')}
                >
                  {t('project.replaceBtn')}
                </button>
                <button
                  type="button"
                  className={`${styles.projectModalBtn} ${styles.projectModalBtnGhost}`}
                  onClick={() => resolveProjectImportMode(null)}
                >
                  {t('project.cancelBtn')}
                </button>
              </div>
            </div>
          </div>
        )}
        <MultiLayerSelectDialog
          pending={pendingLayerSelection}
          t={t}
          onCancel={() => resolveLayerSelection()}
        />
        {entryToast && (
          <div
            className={`${styles.entryToast} ${
              entryToast.kind === 'fail'
                ? styles.entryToastFail
                : entryToast.kind === 'ok'
                  ? styles.entryToastOk
                  : styles.entryToastLoading
            }`}
            role="status"
          >
            {entryToast.text}
          </div>
        )}
        {mapDropHover && (
          <div className={styles.mapDropOverlay}>
            <div className={styles.mapDropCard}>
              <div className={styles.mapDropTitle}>{t('entry.dropMapTitle')}</div>
              <div className={styles.mapDropSub}>{t('entry.dropMapSub')}</div>
            </div>
          </div>
        )}
        {/* 首次进入 Web 地图窗口：一次性匿名使用统计提示（可在设置中关闭） / First entry into the Web Map window: one-time anonymous usage notice (can be turned off in settings) */}
        <TelemetryFirstRunNotice t={t} />
        {/* 地图/对话列分隔条：拖动调整对话列宽度（持久化）。对话最小化时不显示，避免在地图右缘留下无法拖动的细条 / Map/chat resizer: drag to adjust chat column width (persisted); hidden when chat is minimized */}
        {!chatMinimized && (
          <div
            className={styles.chatResizer}
            role="separator"
            aria-orientation="vertical"
            title={t('layout.resizeHint')}
            onPointerDown={onResizeStart}
          />
        )}
      </div>
    )
  }

  // 传统对话模式 / 新对话空白页：当用户拖动文件时，屏幕左侧自动浮现「松手开启 GIS 窗口并上图」唤醒热区（不遮挡右侧聊天输入框附件投递） / Chat mode or blank new-session page: surface left wake drop-zone on file drag without blocking chat attachment drops on the right
  const wakeZone = fileDragging ? (
    <div
      className={`${styles.wakeDropZone}${wakeHover ? ` ${styles.wakeDropZoneActive}` : ''}`}
      style={{ left: `${wakeLeftPx}px` }}
      onDragOver={(e) => {
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        if (!wakeHover) setWakeHover(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setWakeHover(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        e.stopPropagation()
        signalHostDragEnd()
        setWakeHover(false)
        setFileDragging(false)
        void handleGisDropTransfer(e.dataTransfer, current)
      }}
    >
      <div className={styles.wakeDropCard}>
        <div className={styles.wakeDropIcon} aria-hidden="true">🗺️</div>
        <div className={styles.wakeDropTitle}>{t('entry.wakeTitle')}</div>
        <div className={styles.wakeDropSub}>{t('entry.wakeSub')}</div>
      </div>
    </div>
  ) : null

  // 新对话空白页且尚未选模式 → 显示模式选择器（同时保留拖拽唤醒热区） / Blank new session without chosen mode -> show ModeSelector alongside drag wake zone
  if (blank && mode === null) {
    return (
      <>
        <ModeSelector onPick={(m) => webgisModeStore.setMode(current, m)} t={t} />
        {wakeZone}
      </>
    )
  }

  // 传统模式：平时不占空间；拖拽文件时左侧浮现唤醒热区 / Chat mode: takes no space normally; shows left wake zone during file drag
  return wakeZone
}
