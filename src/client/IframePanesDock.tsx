import type { ComponentType, JSX } from 'react'
import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  computeIframePageSlice,
  detectClientMediaKind,
  iframePanesStore,
  useIframePanes,
  type ClientHtmlPane,
  type IframeDockSide,
  type IframeMaxVisible,
  type ServerHtmlPaneEntry,
} from './html-panes-store.js'
import { sessionUrl } from './sessionUrl.js'
import { ensure } from './chunk-loader.js'
import { showFileEntryToast } from './file-entry.js'
import type { WebgisT } from './webgis-i18n.js'
import styles from './webgis.module.css'


interface DashPaneInfo {
  id: string
  title: string
  sourcePath?: string
  sourceMtimeMs?: number
  mediaKind?: string
}

interface DashPaneCompProps {
  pane: DashPaneInfo
  sessionId?: string
  t: WebgisT
  width: number
  height: number
  active: boolean
  reloadSeq?: number
}

type DashPaneComp = ComponentType<DashPaneCompProps>

function effectiveWidthForDash(dockWidthPx: number, containerWidth: number): number {
  const maxRightW = containerWidth > 0 ? Math.max(260, Math.round(containerWidth * 0.65)) : 900
  return Math.min(dockWidthPx, maxRightW)
}

function effectiveHeightForDash(dockHeightPx: number, containerHeight: number): number {
  const maxBottomH = containerHeight > 0 ? Math.max(180, Math.round(containerHeight * 0.62)) : 640
  return Math.min(dockHeightPx, maxBottomH)
}

let cachedDashPane: DashPaneComp | null = null

/** 懒加载 assets/dash.js 并渲染看板停靠容器（加载中/失败可重试）。 */
function DashPaneLoader(props: DashPaneCompProps): JSX.Element {
  const [Comp, setComp] = useState<DashPaneComp | null>(cachedDashPane)
  const [err, setErr] = useState<string | null>(null)
  const [retrySeq, setRetrySeq] = useState(0)
  useEffect(() => {
    if (Comp) return
    let alive = true
    setErr(null)
    ensure('dash')
      .then((api) => {
        const C = api.DashPane as DashPaneComp | undefined
        if (typeof C !== 'function') throw new Error('DashPane export missing')
        cachedDashPane = C
        if (alive) setComp(() => C)
      })
      .catch((e: unknown) => {
        if (alive) setErr(e instanceof Error ? e.message : String(e))
      })
    return () => { alive = false }
  }, [Comp, retrySeq])
  if (err) {
    return (
      <div className={styles.iframeEmptyState} data-dash-load-error="">
        <div className={styles.iframeEmptyTitle}>{props.t('iframe.sourceLoadFailed')}</div>
        <div className={styles.iframeEmptyDesc}>{err}</div>
        <button type="button" className={styles.iframeEmptyBtn} onClick={() => { setErr(null); setRetrySeq((n) => n + 1) }}>
          {props.t('iframe.retry')}
        </button>
      </div>
    )
  }
  if (!Comp) {
    return (
      <div className={styles.iframeEmptyState} data-dash-loading="">
        <div className={styles.iframeEmptyDesc}>{props.t('iframe.sourceLoading')}</div>
      </div>
    )
  }
  return <Comp {...props} />
}

export interface IframePanesDockProps {
  sessionId?: string
  sessionCwd?: string
  containerWidth?: number
  containerHeight?: number
  /** 为 true 时由外层 `.collapsedPillsStack` 统一绝对定位与纵向堆叠（不再自行 position:absolute）。 */
  inlinePill?: boolean
  t: WebgisT
}

/**
 * 地图分屏 HTML 视图停靠组件（iframe panes）：
 * - 默认停靠右侧、同屏显示 1 个；顶部菜单栏右侧设置按钮支持切「右侧/底部」及同屏「1/2/3」个；
 * - 超过同屏上限时按页翻页（1-2 → 3-4），非当前页自动卸载（保护浏览器 WebGL 上下文）；
 * - 拖拽调尺寸与全局文件拖拽时自动给 iframe 加 pointer-events:none，防止事件被吞。
 *
 * Split-screen HTML view dock component (iframe panes):
 * - Docks on the right showing 1 pane by default; header settings switch right/bottom dock and 1/2/3 visible panes;
 * - Paginates when exceeding max visible panes and unmounts inactive pages to protect browser WebGL contexts;
 * - Disables iframe pointer-events during resize or global file drag so events are not swallowed.
 */
export function IframePanesDock({
  sessionId,
  sessionCwd,
  containerWidth = 0,
  containerHeight = 0,
  inlinePill = false,
  t,
}: IframePanesDockProps): JSX.Element | null {
  const snap = useIframePanes()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [resizing, setResizing] = useState(false)
  const [reloadSeq, setReloadSeq] = useState<Record<string, number>>({})
  const settingsRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!settingsOpen) return
    const onDocDown = (e: MouseEvent): void => {
      if (settingsRef.current && !settingsRef.current.contains(e.target as Node)) {
        setSettingsOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setSettingsOpen(false)
    }
    document.addEventListener('mousedown', onDocDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDocDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [settingsOpen])

  if (snap.panes.length === 0 && !snap.panelOpen) return null

  const isBottom = snap.dock === 'bottom'
  const pageInfo = computeIframePageSlice(snap.panes, snap.page, snap.maxVisible, snap.maximizedId)
  const visibleCount = Math.max(1, pageInfo.visible.length)
  const dashPaneWidth = isBottom
    ? Math.max(200, Math.floor((containerWidth > 0 ? containerWidth : 900) / visibleCount) - 18)
    : Math.max(180, effectiveWidthForDash(snap.dockWidthPx, containerWidth) - 18)
  const dashPaneHeight = isBottom
    ? Math.max(140, effectiveHeightForDash(snap.dockHeightPx, containerHeight) - 86)
    : Math.max(160, (containerHeight > 0 ? containerHeight : 560) - 112)

  // 计算安全尺寸，确保地图区域至少保留 260×200 可交互空间 / Compute safe dimensions so the map area retains at least 260×200 interactive space
  const maxRightW = containerWidth > 0 ? Math.max(260, Math.round(containerWidth * 0.65)) : 900
  const maxBottomH = containerHeight > 0 ? Math.max(180, Math.round(containerHeight * 0.62)) : 640
  const effectiveWidth = Math.min(snap.dockWidthPx, maxRightW)
  const effectiveHeight = Math.min(snap.dockHeightPx, maxBottomH)

  const handleClosePane = (pane: ClientHtmlPane): void => {
    iframePanesStore.removePaneOptimistic(pane.id)
    if (pane.origin === 'server') {
      void fetch(sessionUrl(sessionId, '/webgis/html-pane/close'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: pane.id }),
      }).catch(() => {})
    }
  }

  const handleCloseAll = (): void => {
    const hadServer = snap.panes.some((p) => p.origin === 'server')
    iframePanesStore.clearAllOptimistic()
    setSettingsOpen(false)
    if (hadServer) {
      void fetch(sessionUrl(sessionId, '/webgis/html-pane/close'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clearAll: true }),
      }).catch(() => {})
    }
  }

  const handlePickLocalHtml = async (e: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const files = Array.from(e.target.files ?? [])
    e.target.value = ''
    for (const file of files) {
      const hostPath = (file as File & { path?: string }).path
      if (hostPath) {
        try {
          const res = await fetch(sessionUrl(sessionId, '/webgis/html-pane/open'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ path: hostPath, title: file.name, clientCwd: sessionCwd }),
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
            showFileEntryToast('ok', body.message ?? t('iframe.opened', { name: file.name }), 3200)
            continue
          }
        } catch { /* fallback to local */ }
      }
      try {
        const mk = detectClientMediaKind(file.name)
        if (mk === 'dash') {
          showFileEntryToast('fail', /^en/i.test(document.documentElement.lang || '') ? 'Dashboard files must come from the local workspace' : '看板文件需来自本地工作区', 4500)
          continue
        }
        if (mk === 'image' || mk === 'video') {
          const blobUrl = URL.createObjectURL(file)
          iframePanesStore.addLocalMediaPane(file.name, blobUrl, mk)
        } else {
          const htmlText = await file.text()
          iframePanesStore.addLocalPane(file.name, htmlText)
        }
        showFileEntryToast('ok', t('iframe.opened', { name: file.name }), 3200)
      } catch (err) {
        showFileEntryToast('fail', err instanceof Error ? err.message : t('iframe.openFailed'), 4500)
      }
    }
  }

  const onSplitterDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    e.preventDefault()
    const handle = e.currentTarget
    const startPos = isBottom ? e.clientY : e.clientX
    const startSize = isBottom ? effectiveHeight : effectiveWidth
    handle.setPointerCapture(e.pointerId)
    setResizing(true)
    const onMove = (ev: PointerEvent): void => {
      const delta = startPos - (isBottom ? ev.clientY : ev.clientX)
      const next = startSize + delta
      iframePanesStore.setDockSize(snap.dock, next)
    }
    const onUp = (): void => {
      handle.removeEventListener('pointermove', onMove)
      handle.removeEventListener('pointerup', onUp)
      handle.removeEventListener('pointercancel', onUp)
      setResizing(false)
    }
    handle.addEventListener('pointermove', onMove)
    handle.addEventListener('pointerup', onUp)
    handle.addEventListener('pointercancel', onUp)
  }

  // 收起态：贴靠右侧或底部的精致毛玻璃胶囊，不销毁窗格列表、不占地图空间 / Collapsed state: frosted-glass pill docked right or bottom without destroying panes or taking map space
  if (snap.collapsed) {
    return (
      <button
        type="button"
        className={`${styles.iframeCollapsedPill}${inlinePill ? ` ${styles.collapsedPillItem}` : (isBottom ? ` ${styles.iframeCollapsedPillBottom}` : '')}`}
        onClick={() => iframePanesStore.setCollapsed(false)}
        title={t('iframe.expandTip')}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3" y="4" width="18" height="16" rx="2.5" />
          <line x1="12" y1="4" x2="12" y2="20" />
        </svg>
        <span>{t('iframe.title')} ({snap.panes.length})</span>
      </button>
    )
  }

  const rangeText = pageInfo.visible.length > 0
    ? (pageInfo.startIndex === pageInfo.endIndex
      ? `${pageInfo.startIndex + 1}/${snap.panes.length}`
      : `${pageInfo.startIndex + 1}-${pageInfo.endIndex + 1}/${snap.panes.length}`)
    : `0/${snap.panes.length}`

  const dockOptions: Array<{ value: IframeDockSide; label: string }> = [
    { value: 'right', label: t('iframe.dockRight') },
    { value: 'bottom', label: t('iframe.dockBottom') },
  ]
  const countOptions: IframeMaxVisible[] = [1, 2, 3]
  const shieldActive = resizing || snap.fileDragging

  return (
    <aside
      className={`${styles.iframeDock}${isBottom ? ` ${styles.iframeDockBottom}` : ` ${styles.iframeDockRight}`}`}
      style={isBottom ? { height: effectiveHeight } : { width: effectiveWidth }}
      aria-label={t('iframe.title')}
    >
      <div
        className={`${styles.iframeSplitter}${isBottom ? ` ${styles.iframeSplitterHorizontal}` : ` ${styles.iframeSplitterVertical}`}${resizing ? ` ${styles.iframeSplitterActive}` : ''}`}
        role="separator"
        aria-orientation={isBottom ? 'horizontal' : 'vertical'}
        title={t('iframe.resizeTip')}
        onPointerDown={onSplitterDown}
      />

      <div className={styles.iframeDockHeader}>
        <div className={styles.iframeDockTitleGroup}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="3" y="4" width="18" height="16" rx="2.5" />
            <line x1="12" y1="4" x2="12" y2="20" />
          </svg>
          <span className={styles.iframeDockTitle}>{t('iframe.title')}</span>
          <span className={styles.iframeDockCount}>{rangeText}</span>
          <button
            type="button"
            className={styles.iframeIconBtn}
            onClick={() => fileInputRef.current?.click()}
            title={t('iframe.addHtmlTip')}
            aria-label={t('iframe.addHtmlTip')}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" aria-hidden="true">
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".html,.htm,text/html,image/png,image/jpeg,image/gif,image/webp,image/svg+xml,video/mp4,.mp4"
            multiple
            className={styles.hiddenFileInput}
            onChange={(e) => { void handlePickLocalHtml(e) }}
          />
        </div>

        <div className={styles.iframeDockActions}>
          {pageInfo.totalPages > 1 && (
            <div className={styles.iframePager} role="group" aria-label={t('iframe.pagerLabel')}>
              <button
                type="button"
                className={styles.iframeIconBtn}
                disabled={pageInfo.page <= 0}
                onClick={() => iframePanesStore.setPage(pageInfo.page - 1)}
                title={t('iframe.prevPage')}
                aria-label={t('iframe.prevPage')}
              >
                {isBottom ? (
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <polyline points="15 18 9 12 15 6" />
                  </svg>
                ) : (
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <polyline points="18 15 12 9 6 15" />
                  </svg>
                )}
              </button>
              <span className={styles.iframePageNum}>{pageInfo.page + 1}/{pageInfo.totalPages}</span>
              <button
                type="button"
                className={styles.iframeIconBtn}
                disabled={pageInfo.page >= pageInfo.totalPages - 1}
                onClick={() => iframePanesStore.setPage(pageInfo.page + 1)}
                title={t('iframe.nextPage')}
                aria-label={t('iframe.nextPage')}
              >
                {isBottom ? (
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <polyline points="9 18 15 12 9 6" />
                  </svg>
                ) : (
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <polyline points="6 9 12 15 18 9" />
                  </svg>
                )}
              </button>
            </div>
          )}

          <div className={styles.iframeSettingsWrap} ref={settingsRef}>
            <button
              type="button"
              className={`${styles.iframeIconBtn}${settingsOpen ? ` ${styles.iframeIconBtnActive}` : ''}`}
              onClick={() => setSettingsOpen((v) => !v)}
              aria-expanded={settingsOpen}
              title={t('iframe.settingsTip')}
              aria-label={t('iframe.settingsTip')}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <line x1="4" y1="6" x2="20" y2="6" />
                <circle cx="9" cy="6" r="2" fill="currentColor" />
                <line x1="4" y1="12" x2="20" y2="12" />
                <circle cx="15" cy="12" r="2" fill="currentColor" />
                <line x1="4" y1="18" x2="20" y2="18" />
                <circle cx="11" cy="18" r="2" fill="currentColor" />
              </svg>
            </button>

            {settingsOpen && (
              <div className={styles.iframeSettingsPopover} role="dialog" aria-label={t('iframe.settingsTip')}>
                <div className={styles.iframeSettingRow}>
                  <span className={styles.iframeSettingLabel}>{t('iframe.dockPosition')}</span>
                  <div className={styles.iframeSegGroup}>
                    {dockOptions.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        className={`${styles.iframeSegBtn}${snap.dock === opt.value ? ` ${styles.iframeSegBtnActive}` : ''}`}
                        onClick={() => iframePanesStore.setDock(opt.value)}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className={styles.iframeSettingRow}>
                  <span className={styles.iframeSettingLabel}>{t('iframe.maxVisible')}</span>
                  <div className={styles.iframeSegGroup}>
                    {countOptions.map((n) => (
                      <button
                        key={n}
                        type="button"
                        className={`${styles.iframeSegBtn}${snap.maxVisible === n ? ` ${styles.iframeSegBtnActive}` : ''}`}
                        onClick={() => iframePanesStore.setMaxVisible(n)}
                      >
                        {n}
                      </button>
                    ))}
                  </div>
                </div>
                <div className={styles.iframeSettingHint}>{t('iframe.settingsHint')}</div>
              </div>
            )}
          </div>

          <button
            type="button"
            className={styles.iframeIconBtn}
            onClick={() => iframePanesStore.setCollapsed(true)}
            title={t('iframe.collapseTip')}
            aria-label={t('iframe.collapseTip')}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
          </button>

          <button
            type="button"
            className={styles.iframeIconBtn}
            onClick={handleCloseAll}
            title={t('iframe.closeAllTip')}
            aria-label={t('iframe.closeAllTip')}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <line x1="6" y1="6" x2="18" y2="18" />
              <line x1="18" y1="6" x2="6" y2="18" />
            </svg>
          </button>
        </div>
      </div>

      <div className={`${styles.iframePaneList}${isBottom ? ` ${styles.iframePaneListRow}` : ` ${styles.iframePaneListCol}`}`}>
        {pageInfo.visible.length === 0 && (
          <div className={styles.iframeEmptyState}>
            <div className={styles.iframeEmptyTitle}>{t('iframe.emptyTitle')}</div>
            <div className={styles.iframeEmptyDesc}>{t('iframe.emptyDesc')}</div>
            <button
              type="button"
              className={styles.iframeEmptyBtn}
              onClick={() => fileInputRef.current?.click()}
            >
              + {t('iframe.addHtmlTip')}
            </button>
          </div>
        )}
        {pageInfo.visible.map((pane) => {
          const rSeq = reloadSeq[pane.id] ?? 0
          const isMax = snap.maximizedId === pane.id
          return (
            <section key={pane.id} className={styles.iframeSubPane}>
              <header className={styles.iframeSubPaneHeader}>
                <span className={styles.iframeSubPaneTitle} title={pane.sourcePath || pane.title} data-pane-kind={pane.mediaKind}>
                  {pane.mediaKind === 'dash' ? '📊 ' : pane.mediaKind === 'image' ? '🖼 ' : pane.mediaKind === 'video' ? '🎬 ' : ''}
                  {pane.title}
                </span>
                <div className={styles.iframeSubPaneActions}>
                  <button
                    type="button"
                    className={styles.iframeMiniBtn}
                    onClick={() => setReloadSeq((prev) => ({ ...prev, [pane.id]: (prev[pane.id] ?? 0) + 1 }))}
                    title={t('iframe.reloadPane')}
                    aria-label={t('iframe.reloadPane')}
                  >
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                      <polyline points="21 3 21 9 15 9" />
                    </svg>
                  </button>
                  {snap.panes.length > 1 && (
                    <button
                      type="button"
                      className={`${styles.iframeMiniBtn}${isMax ? ` ${styles.iframeMiniBtnActive}` : ''}`}
                      onClick={() => iframePanesStore.toggleMaximize(pane.id)}
                      title={isMax ? t('iframe.restorePane') : t('iframe.maximizePane')}
                      aria-label={isMax ? t('iframe.restorePane') : t('iframe.maximizePane')}
                    >
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        {isMax ? (
                          <>
                            <polyline points="4 14 10 14 10 20" />
                            <polyline points="20 10 14 10 14 4" />
                          </>
                        ) : (
                          <>
                            <polyline points="15 3 21 3 21 9" />
                            <polyline points="9 21 3 21 3 15" />
                          </>
                        )}
                      </svg>
                    </button>
                  )}
                  <button
                    type="button"
                    className={styles.iframeMiniBtn}
                    onClick={() => handleClosePane(pane)}
                    title={t('iframe.closePane')}
                    aria-label={t('iframe.closePane')}
                  >
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" aria-hidden="true">
                      <line x1="6" y1="6" x2="18" y2="18" />
                      <line x1="18" y1="6" x2="6" y2="18" />
                    </svg>
                  </button>
                </div>
              </header>
              <div className={styles.iframeFrameWrap}>
                {pane.mediaKind === 'dash' ? (
                  <DashPaneLoader
                    pane={{
                      id: pane.id,
                      title: pane.title,
                      ...(pane.sourcePath ? { sourcePath: pane.sourcePath } : {}),
                      ...(pane.sourceMtimeMs !== undefined ? { sourceMtimeMs: pane.sourceMtimeMs } : {}),
                      mediaKind: pane.mediaKind,
                    }}
                    sessionId={sessionId}
                    t={t}
                    width={dashPaneWidth}
                    height={dashPaneHeight}
                    active={!snap.collapsed}
                    reloadSeq={rSeq}
                  />
                ) : pane.mediaKind === 'image' ? (
                  <div className={styles.iframeMediaStage}>
                    <img
                      key={`${pane.id}:${rSeq}`}
                      src={pane.url || pane.blobUrl}
                      alt={pane.title}
                      className={styles.iframeMediaImg}
                    />
                  </div>
                ) : pane.mediaKind === 'video' ? (
                  <div className={styles.iframeMediaStage}>
                    <video
                      key={`${pane.id}:${rSeq}`}
                      src={pane.url || pane.blobUrl}
                      controls
                      className={styles.iframeMediaVideo}
                    />
                  </div>
                ) : (
                  <iframe
                    key={`${pane.id}:${rSeq}`}
                    className={styles.iframeElement}
                    title={pane.title}
                    src={pane.url}
                    srcDoc={pane.srcDoc}
                    sandbox="allow-scripts allow-forms allow-downloads allow-popups"
                    style={shieldActive ? { pointerEvents: 'none' } : undefined}
                  />
                )}
              </div>
            </section>
          )
        })}
      </div>
    </aside>
  )
}
