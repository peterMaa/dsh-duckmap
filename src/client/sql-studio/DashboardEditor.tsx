/**
 * 看板标签主容器：刷新/停止（队列串行）、更新时间、预览/JSON 源码双模式、添加/编辑/删除卡片、
 * 推送到「看板/网页/多媒体」停靠面板与离线 HTML 导出。
 * Dashboard tab container: queued refresh/stop, updated time, preview/source modes, cards CRUD, dock push & HTML export.
 */
import type { ComponentType, JSX } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FeatureCollection } from 'geojson'
import {
  exportFileNameFor,
  formatJsonText,
  serializeDashboard,
  type DashboardCard,
  type DocCachedResult,
} from '../../studio-docs/index.js'
import type { SqlStudioBridge, StudioT } from './types.js'
import {
  applyDashboardSourceValidation,
  dashboardResultLookup,
  removeDashboardCard,
  setDashboardSourceText,
  updateDashboardDoc,
  upsertDashboardCard,
  validateDashboardSource,
  type CardRuntime,
  type DashboardTabState,
} from './tabs.js'
import { studioApi, StudioApiError } from './api.js'
import { getStudioRuntime } from './runtime.js'
import { isStudioCancelledError } from './query-queue.js'
import { DocToolbar } from './DocToolbar.js'
import { JsonDocEditor } from './JsonDocEditor.js'
import { ConfirmDialog } from './ConflictDialog.js'
import { DashboardCardDialog, type CardType } from './DashboardCardDialog.js'
import { triggerDownload } from './download.js'
import { loadDashChunk } from './lazy-dash.js'
import styles from './sql-studio.module.css'

export interface DashboardEditorProps {
  tab: DashboardTabState
  t: StudioT
  sessionId?: string
  saving: boolean
  bridge: SqlStudioBridge
  onTabUpdate: (updater: (tab: DashboardTabState) => DashboardTabState) => void
  onSave: () => Promise<string | null>
  onSaveAs: () => void
  onRename: () => void
  onDelete: () => void
  onCopyPath: () => void
  onToast: (msg: string, tone?: 'info' | 'error') => void
  onRefreshCatalog?: () => void
  onRefreshStatus?: () => void
}

type DashCardsViewComp = ComponentType<Record<string, unknown>>

let cardsViewCache: DashCardsViewComp | null = null
const autoRefreshedKeys = new Set<string>()

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function isCancelLike(err: unknown): boolean {
  if (isStudioCancelledError(err)) return true
  if (!err || typeof err !== 'object') return false
  const e = err as { code?: unknown; status?: unknown; name?: unknown }
  return e.code === 'QUERY_CANCELLED' || e.code === 'ABORTED' || e.status === 499 || e.name === 'AbortError'
}

export function DashboardEditor({
  tab,
  t,
  sessionId,
  saving,
  bridge,
  onTabUpdate,
  onSave,
  onSaveAs,
  onRename,
  onDelete,
  onCopyPath,
  onToast,
}: DashboardEditorProps): JSX.Element {
  const tabRef = useRef(tab)
  tabRef.current = tab
  const [cardsView, setCardsView] = useState<DashCardsViewComp | null>(cardsViewCache)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loadSeq, setLoadSeq] = useState(0)
  const [menu, setMenu] = useState<'push' | 'add' | null>(null)
  const toolbarExtraRef = useRef<HTMLSpanElement | null>(null)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [dialog, setDialog] = useState<{ card: DashboardCard | null; initialType: CardType; seq: number } | null>(null)
  const [deleteCard, setDeleteCard] = useState<DashboardCard | null>(null)
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null)
  const [pushing, setPushing] = useState(false)
  const [nowTick, setNowTick] = useState(() => Date.now())
  const refreshingRef = useRef(false)
  const refreshSeqRef = useRef(0)
  const mountedRef = useRef(true)
  const pendingSourceSeqRef = useRef(0)
  const sourceTimerRef = useRef<number | null>(null)
  const owner = `dashboard:${tab.id}`
  const ownerRef = useRef(owner)
  ownerRef.current = owner
  const sessionKey = sessionId ?? 'default'
  const highlightSource = `dash-tab:${tab.id}`

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (sourceTimerRef.current !== null) window.clearTimeout(sourceTimerRef.current)
      getStudioRuntime().queryQueue.cancelOwner(ownerRef.current)
      try {
        const mb = getStudioRuntime().mapBridge
        if (mb) mb.highlight(null, { source: highlightSource })
        else bridge.highlight(null, { source: highlightSource })
      } catch {
        /* ignore */
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 30s 刷新更新时间文案
  useEffect(() => {
    const timer = window.setInterval(() => setNowTick(Date.now()), 30000)
    return () => window.clearInterval(timer)
  }, [])

  // 懒加载 dash chunk 的 DashCardsView
  useEffect(() => {
    if (cardsView) return
    let alive = true
    void loadDashChunk()
      .then((mod) => {
        if (!alive) return
        const comp = (mod.DashCardsView ?? (mod.default as Record<string, unknown> | undefined)?.DashCardsView) as DashCardsViewComp | undefined
        if (comp) {
          cardsViewCache = comp
          setCardsView(() => comp)
          setLoadError(null)
        } else {
          setLoadError(t('iframe.sourceLoadFailed'))
        }
      })
      .catch((err: unknown) => {
        if (alive) setLoadError(errText(err))
      })
    return () => { alive = false }
  }, [cardsView, loadSeq, t])

  // 打开菜单外部关闭
  useEffect(() => {
    if (!menu) return
    const onDown = (ev: MouseEvent): void => {
      const el = toolbarExtraRef.current
      if (el && ev.target instanceof Node && !el.contains(ev.target)) setMenu(null)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [menu])

  const patchCardRuntime = useCallback((cardId: string, updater: (prev: CardRuntime | undefined) => CardRuntime) => {
    onTabUpdate((cur) => ({
      ...cur,
      results: { ...cur.results, [cardId]: updater(cur.results[cardId]) },
    }))
  }, [onTabUpdate])

  const doHighlight = useCallback((fc: FeatureCollection | null, fit: boolean) => {
    const mb = getStudioRuntime().mapBridge
    try {
      if (mb) mb.highlight(fc, { fit, source: highlightSource })
      else bridge.highlight(fc, { fit, source: highlightSource })
    } catch {
      /* ignore */
    }
  }, [bridge, highlightSource])

  const refreshCards = useCallback(async (onlyCardId?: string) => {
    if (refreshingRef.current) return
    const current = tabRef.current
    const targets = current.doc.cards.filter((c): c is Exclude<DashboardCard, { type: 'markdown' }> => (
      c.type !== 'markdown' && (onlyCardId ? c.id === onlyCardId : true)
    ))
    if (targets.length === 0) return
    refreshingRef.current = true
    const seq = ++refreshSeqRef.current
    setProgress({ done: 0, total: targets.length })
    onTabUpdate((cur) => ({ ...cur, refreshing: true, refreshOwner: owner }))

    let done = 0
    let successCount = 0
    let cancelled = false
    const queue = getStudioRuntime().queryQueue

    for (const card of targets) {
      if (!mountedRef.current || refreshSeqRef.current !== seq) { cancelled = true; break }
      const cardDoc = card as Exclude<DashboardCard, { type: 'markdown' }>
      const sql = cardDoc.sql.trim()
      if (!sql) {
        patchCardRuntime(card.id, (prev) => ({
          ...(prev ?? {}),
          status: 'error',
          error: { code: 'EMPTY_SQL', message: t('studio.emptySql') },
        }))
        done += 1
        if (mountedRef.current) setProgress({ done, total: targets.length })
        continue
      }
      patchCardRuntime(card.id, (prev) => ({ ...(prev ?? {}), status: 'queued', error: undefined }))
      try {
        const vp = bridge.getViewport()
        const res = await queue.run({ sessionId: sessionKey, owner }, async (ctx) => {
          patchCardRuntime(card.id, (prev) => ({ ...(prev ?? {}), status: 'running', error: undefined }))
          return studioApi.query(
            sessionId,
            {
              sql,
              ...(cardDoc.maxRows !== undefined ? { maxRows: cardDoc.maxRows } : {}),
              viewport: { bbox: vp.bboxWgs84, zoom: vp.zoom, sizePx: vp.sizePx },
              clientQueryId: ctx.clientQueryId,
            },
            ctx.signal,
          )
        })
        patchCardRuntime(card.id, (prev) => ({
          ...(prev ?? {}),
          status: 'success',
          result: res,
          error: undefined,
          ranAt: Date.now(),
          stale: false,
          fromSnapshot: false,
        }))
        successCount += 1
      } catch (err) {
        if (isCancelLike(err)) {
          patchCardRuntime(card.id, (prev) => ({ ...(prev ?? {}), status: 'cancelled', error: undefined }))
          cancelled = true
        } else {
          const code = err instanceof StudioApiError ? err.code : ''
          patchCardRuntime(card.id, (prev) => ({ ...(prev ?? {}), status: 'error', error: { code, message: errText(err) } }))
        }
      }
      done += 1
      if (mountedRef.current) setProgress({ done, total: targets.length })
      if (cancelled) break
    }

    refreshingRef.current = false
    if (!mountedRef.current) return
    setProgress(null)
    const finishedAt = Date.now()
    onTabUpdate((cur) => ({
      ...cur,
      refreshing: false,
      refreshOwner: null,
      ...(successCount > 0 ? { lastUpdatedAt: finishedAt } : {}),
    }))
  }, [bridge, onTabUpdate, owner, patchCardRuntime, sessionId, sessionKey, t])

  const stopRefresh = useCallback(() => {
    if (!refreshingRef.current) return
    getStudioRuntime().queryQueue.cancelOwner(owner)
    onTabUpdate((cur) => {
      const results: DashboardTabState['results'] = {}
      for (const [id, rt] of Object.entries(cur.results)) {
        results[id] = rt.status === 'queued' || rt.status === 'running'
          ? { ...rt, status: 'cancelled', error: undefined }
          : rt
      }
      return { ...cur, results }
    })
  }, [onTabUpdate, owner])

  // 打开时自动刷新一次（refreshOnOpen !== false 且无任何实时结果）
  useEffect(() => {
    const key = `${tab.id}:${tab.filePath ?? ''}`
    if (tab.doc.meta.refreshOnOpen === false) return
    if (autoRefreshedKeys.has(key)) return
    const hasLiveResult = tab.doc.cards.some((c) => {
      if (c.type === 'markdown') return false
      const rt = tab.results[c.id]
      return Boolean(rt?.result && rt.status === 'success')
    })
    if (hasLiveResult) return
    const hasDataCard = tab.doc.cards.some((c) => c.type !== 'markdown')
    if (!hasDataCard) return
    autoRefreshedKeys.add(key)
    const timer = window.setTimeout(() => { void refreshCards() }, 0)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, tab.filePath])

  const validateSourceNow = useCallback((text: string): void => {
    const result = validateDashboardSource(text)
    onTabUpdate((cur) => {
      if (cur.sourceText !== text) return cur
      return applyDashboardSourceValidation(cur, text, result)
    })
  }, [onTabUpdate])

  const handleSourceChange = useCallback((next: string): void => {
    onTabUpdate((cur) => setDashboardSourceText(cur, next))
    if (sourceTimerRef.current !== null) window.clearTimeout(sourceTimerRef.current)
    const seq = ++pendingSourceSeqRef.current
    sourceTimerRef.current = window.setTimeout(() => {
      sourceTimerRef.current = null
      if (!mountedRef.current || pendingSourceSeqRef.current !== seq) return
      validateSourceNow(next)
    }, 200)
  }, [onTabUpdate, validateSourceNow])

  const toggleViewMode = (): void => {
    const current = tabRef.current
    if (current.viewMode === 'preview') {
      if (sourceTimerRef.current !== null) {
        window.clearTimeout(sourceTimerRef.current)
        sourceTimerRef.current = null
      }
      pendingSourceSeqRef.current += 1
      onTabUpdate((cur) => ({
        ...cur,
        viewMode: 'source',
        sourceText: serializeDashboard(cur.doc),
        validationErrors: [],
      }))
      return
    }
    // 源码 -> 预览：先同步校验
    if (sourceTimerRef.current !== null) {
      window.clearTimeout(sourceTimerRef.current)
      sourceTimerRef.current = null
    }
    pendingSourceSeqRef.current += 1
    const result = validateDashboardSource(current.sourceText)
    if (!result.ok) {
      onTabUpdate((cur) => applyDashboardSourceValidation(cur, cur.sourceText, result))
      onToast(t('studio.dashInvalidPreviewKept').replace('{count}', String(result.errors.length)), 'error')
    } else {
      onTabUpdate((cur) => {
        const validated = applyDashboardSourceValidation(cur, cur.sourceText, result)
        return { ...validated, viewMode: 'preview' }
      })
      return
    }
    onTabUpdate((cur) => ({ ...cur, viewMode: 'preview' }))
  }

  const handleManualValidate = (): void => {
    const current = tabRef.current
    if (sourceTimerRef.current !== null) {
      window.clearTimeout(sourceTimerRef.current)
      sourceTimerRef.current = null
    }
    pendingSourceSeqRef.current += 1
    const result = validateDashboardSource(current.sourceText)
    onTabUpdate((cur) => applyDashboardSourceValidation(cur, cur.sourceText, result))
    if (result.ok) onToast(t('studio.dashSourceValid'))
  }

  const handleFormatSource = (): void => {
    const current = tabRef.current
    const formatted = formatJsonText(current.sourceText)
    if (!formatted.ok) {
      handleManualValidate()
      return
    }
    if (formatted.text !== current.sourceText) handleSourceChange(formatted.text)
  }

  const handleAddCardClick = (type: CardType): void => {
    setMenu(null)
    setDialog({ card: null, initialType: type, seq: Date.now() })
  }

  const handleSaveCard = (card: DashboardCard): void => {
    onTabUpdate((cur) => upsertDashboardCard(cur, card))
    setSelectedCardId(card.id)
    setDialog(null)
  }

  const handleDeleteCard = (card: DashboardCard): void => {
    onTabUpdate((cur) => removeDashboardCard(cur, card.id))
    if (selectedCardId === card.id) setSelectedCardId(null)
    setDeleteCard(null)
    setDialog((d) => (d && d.card && d.card.id === card.id ? null : d))
  }

  const handleCardAction = (action: string, card: DashboardCard): void => {
    if (action === 'refresh' || action === 'retry') void refreshCards(card.id)
    else if (action === 'edit') setDialog({ card, initialType: card.type, seq: Date.now() })
    else if (action === 'delete') setDeleteCard(card)
  }

  // 卡片视图状态映射
  const viewStates = useMemo(() => {
    const out: Record<string, Record<string, unknown>> = {}
    for (const card of tab.doc.cards) {
      const rt = tab.results[card.id]
      if (!rt) continue
      out[card.id] = {
        status: rt.status,
        ...(rt.result
          ? {
              result: {
                columns: rt.result.columns,
                rows: rt.result.rows,
                rowCount: rt.result.rowCount,
                truncated: rt.result.truncated,
                ...(rt.result.truncatedReason ? { truncatedReason: rt.result.truncatedReason } : {}),
                elapsedMs: rt.result.elapsedMs,
                ranAt: rt.ranAt ?? Date.now(),
              },
            }
          : {}),
        ...(rt.snapshot ? { snapshot: rt.snapshot } : {}),
        ...(rt.error ? { error: rt.error } : {}),
        ...(rt.ranAt !== undefined ? { ranAt: rt.ranAt } : {}),
        ...(rt.stale ? { stale: true } : {}),
      }
    }
    return out
  }, [tab.doc.cards, tab.results])

  const updatedText = useMemo(() => {
    const snapTs = tab.doc.snapshot?.capturedAt ? Date.parse(tab.doc.snapshot.capturedAt) : NaN
    const ts = tab.lastUpdatedAt ?? (Number.isFinite(snapTs) ? snapTs : undefined)
    if (!ts) return t('studio.dashNotRefreshed')
    const diffMin = Math.floor(Math.max(0, nowTick - ts) / 60000)
    if (diffMin < 1) return t('studio.dashUpdatedJustNow')
    if (diffMin < 60) return t('studio.dashUpdatedMinutesAgo').replace('{n}', String(diffMin))
    const d = new Date(ts)
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    return t('studio.dashUpdatedAt').replace('{time}', `${hh}:${mm}`)
  }, [tab.lastUpdatedAt, tab.doc.snapshot?.capturedAt, nowTick, t])

  const CardsView = cardsView
  const updatedTooltip = useMemo(() => {
    const snapTs = tab.doc.snapshot?.capturedAt ? Date.parse(tab.doc.snapshot.capturedAt) : NaN
    const ts = tab.lastUpdatedAt ?? (Number.isFinite(snapTs) ? snapTs : undefined)
    return ts ? new Date(ts).toLocaleString() : ''
  }, [tab.lastUpdatedAt, tab.doc.snapshot?.capturedAt])

  const pushToPane = async (): Promise<void> => {
    if (pushing) return
    setPushing(true)
    setMenu(null)
    try {
      const savedPath = await onSave()
      if (!savedPath) return
      const path = savedPath
      const paneBridge = getStudioRuntime().paneBridge
      if (!paneBridge) {
        onToast(t('studio.panePushFailed').replace('{msg}', 'dock bridge unavailable'), 'error')
        return
      }
      paneBridge.openDashboardPane(path, { title: tabRef.current.title, focus: true })
      onToast(t('studio.dashPushDone'))
    } catch (err) {
      onToast(t('studio.panePushFailed').replace('{msg}', errText(err)), 'error')
    } finally {
      if (mountedRef.current) setPushing(false)
    }
  }

  const exportOfflineHtml = async (): Promise<void> => {
    setMenu(null)
    try {
      const mod = await loadDashChunk()
      const render = (mod.renderDashboardHtml ?? (mod.default as Record<string, unknown> | undefined)?.renderDashboardHtml) as
        | ((doc: DashboardTabState['doc'], results: Record<string, DocCachedResult | undefined>, opts?: { includeSql?: boolean }) => string)
        | undefined
      if (typeof render !== 'function') throw new Error('renderDashboardHtml unavailable')
      const current = tabRef.current
      const lookup = dashboardResultLookup(current)
      let missing = false
      for (const card of current.doc.cards) {
        if (card.type === 'markdown') continue
        if (!lookup[card.id]) {
          const snap = current.doc.snapshot?.cards?.[card.id]
          if (snap) lookup[card.id] = snap
          else missing = true
        }
      }
      const html = render(current.doc, lookup)
      const baseName = current.filePath
        ? (current.filePath.split('/').pop() ?? current.title).replace(/\.[^.]+$/, '')
        : (current.doc.meta.title || current.title)
      const filename = exportFileNameFor(baseName, 'html')
      triggerDownload(filename, html, 'text/html;charset=utf-8')
      onToast(t('studio.dashExportDone').replace('{name}', filename))
      if (missing) onToast(t('studio.dashExportNoData'))
    } catch (err) {
      onToast(t('studio.dashExportError').replace('{msg}', errText(err)), 'error')
    }
  }

  const dataCards = tab.doc.cards.filter((c) => c.type !== 'markdown')
  const hasValidationErrors = tab.validationErrors.length > 0
  const dialogCard = dialog?.card ?? null
  const dialogExistingResult = dialogCard ? (tab.results[dialogCard.id]?.result ?? tab.results[dialogCard.id]?.snapshot ?? null) : null

  return (
    <div className={styles.editorPane} data-dashboard-editor={tab.id}>
      <DocToolbar
        tab={tab}
        t={t}
        saving={saving}
        onSave={() => { void onSave() }}
        onSaveAs={onSaveAs}
        onRename={onRename}
        onDelete={onDelete}
        onCopyPath={onCopyPath}
      >
        <span className={styles.tbMenuRef} ref={toolbarExtraRef}>
          <span className={styles.dashUpdatedLabel} title={updatedTooltip} data-dash-updated="">
            {updatedText}
          </span>
          {tab.refreshing ? (
            <>
              <span className={styles.dashProgress} data-dash-progress="">
                {t('studio.dashRefreshing')
                  .replace('{done}', String(progress?.done ?? 0))
                  .replace('{total}', String(progress?.total ?? 0))}
              </span>
              <button type="button" className={`${styles.miniBtn} ${styles.dangerBtn}`} onClick={stopRefresh} title={t('studio.dashStopRefresh')} data-dash-stop="">
                ■ {t('studio.dashStopRefresh')}
              </button>
            </>
          ) : (
            <button
              type="button"
              className={styles.miniBtn}
              onClick={() => void refreshCards()}
              disabled={dataCards.length === 0}
              title={t('studio.dashRefresh')}
              data-dash-refresh=""
            >
              ↻ {t('studio.dashRefresh')}
            </button>
          )}
          <button
            type="button"
            className={`${styles.miniBtn} ${tab.viewMode === 'source' ? styles.segBtnActive : ''}`}
            onClick={toggleViewMode}
            title={tab.viewMode === 'source' ? t('studio.dashPreviewMode') : t('studio.dashSourceMode')}
            data-dash-toggle-source=""
          >
            &lt;&gt;
          </button>
          <button
            type="button"
            className={styles.miniBtn}
            onClick={() => void pushToPane()}
            disabled={pushing}
            title={t('studio.dashOpenInPane')}
            data-dash-open-pane=""
          >
            ⧉
          </button>
          <span className={styles.tbMenuWrap}>
            <button type="button" className={styles.miniBtn} onClick={() => setMenu((m) => (m === 'push' ? null : 'push'))} data-dash-export-btn="">
              ↑ {t('studio.exportTitle')} ▾
            </button>
            {menu === 'push' && (
              <div className={styles.tbDropMenu} role="menu">
                <button type="button" className={styles.tbDropItem} onClick={() => void pushToPane()} disabled={pushing} data-dash-push="">
                  {t('studio.dashPushToPane')}
                </button>
                <button type="button" className={styles.tbDropItem} onClick={() => void exportOfflineHtml()} data-dash-export-html="">
                  {t('studio.dashExportHtml')}
                </button>
              </div>
            )}
          </span>
          <span className={styles.tbMenuWrap}>
            <button
              type="button"
              className={styles.miniBtn}
              onClick={() => setMenu((m) => (m === 'add' ? null : 'add'))}
              disabled={tab.viewMode === 'source'}
              data-dash-add-card=""
            >
              + {t('studio.dashAddCard')} ▾
            </button>
            {menu === 'add' && (
              <div className={styles.tbDropMenu} role="menu">
                <button type="button" className={styles.tbDropItem} onClick={() => handleAddCardClick('kpi')} data-add-card-type="kpi">{t('studio.dashAddKpi')}</button>
                <button type="button" className={styles.tbDropItem} onClick={() => handleAddCardClick('chart')} data-add-card-type="chart">{t('studio.dashAddChart')}</button>
                <button type="button" className={styles.tbDropItem} onClick={() => handleAddCardClick('table')} data-add-card-type="table">{t('studio.dashAddTable')}</button>
                <button type="button" className={styles.tbDropItem} onClick={() => handleAddCardClick('markdown')} data-add-card-type="markdown">{t('studio.dashAddMarkdown')}</button>
              </div>
            )}
          </span>
        </span>
      </DocToolbar>
      {tab.missing && <div className={styles.docWarnBanner}>{t('studio.fileMissingBanner')}</div>}
      {hasValidationErrors && (
        <div className={styles.docErrorBanner} data-dash-errors-banner="">
          <strong>{t('studio.dashSourceErrors').replace('{count}', String(tab.validationErrors.length))}</strong>
          {tab.viewMode === 'preview' && (
            <span> · {t('studio.dashInvalidPreviewKept').replace('{count}', String(tab.validationErrors.length))}</span>
          )}
        </div>
      )}
      {tab.viewMode === 'source' ? (
        <div className={styles.dashSourceWrap} data-dash-source-mode="">
          <div className={styles.dashSourceHint}>{t('studio.dashSourceHint')}</div>
          <JsonDocEditor
            value={tab.sourceText}
            onChange={handleSourceChange}
            errors={tab.validationErrors}
            t={t}
            height="100%"
            onFormat={handleFormatSource}
            onValidate={handleManualValidate}
            ariaLabel={t('studio.dashSourceMode')}
            className={styles.dashJsonEditor}
          />
        </div>
      ) : (
        <div className={styles.dashPreviewScroll} data-dash-preview-mode="">
          {loadError ? (
            <div className={styles.dashStateBox}>
              <div className={styles.dashStateTitle}>{t('iframe.sourceLoadFailed')}</div>
              <div className={styles.dashStateDesc}>{loadError}</div>
              <div className={styles.dashStateActions}>
                <button type="button" className={styles.miniBtn} onClick={() => { setLoadError(null); setLoadSeq((n) => n + 1) }}>
                  {t('iframe.retry')}
                </button>
              </div>
            </div>
          ) : CardsView ? (
            <CardsView
              doc={tab.doc}
              results={viewStates}
              cardStates={viewStates}
              t={t}
              editable
              selectedCardId={selectedCardId}
              onSelectCard={(id: string) => setSelectedCardId(id)}
              onCardAction={handleCardAction}
              onCardRefresh={(id: string) => { void refreshCards(id) }}
              onCardEdit={(card: DashboardCard) => setDialog({ card, initialType: card.type, seq: Date.now() })}
              onCardDelete={(card: DashboardCard) => setDeleteCard(card)}
              onCardRetry={(id: string) => { void refreshCards(id) }}
              onHighlightRow={(cardId: string, fc: FeatureCollection | null, card: DashboardCard) => {
                if (card.type === 'table' && card.geometry?.highlight === false) return
                const fit = card.type === 'table' ? card.geometry?.fit !== false : true
                void cardId
                doHighlight(fc, fit)
              }}
            />
          ) : (
            <div className={styles.dashStateBox}>
              <div className={styles.dashStateDesc}>{t('iframe.sourceLoading')}</div>
            </div>
          )}
          {tab.doc.cards.length === 0 && (
            <div className={styles.dashEmptyAddHint}>
              <button type="button" className={styles.miniBtn} onClick={() => handleAddCardClick('kpi')}>
                + {t('studio.dashAddCard')}
              </button>
            </div>
          )}
        </div>
      )}
      {dialog && (
        <DashboardCardDialog
          key={`${dialog.seq}:${dialog.initialType}:${dialog.card?.id ?? 'new'}`}
          t={t}
          tabId={tab.id}
          sessionId={sessionId}
          card={dialog.card}
          initialType={dialog.initialType}
          existingResult={dialogExistingResult}
          getViewport={() => {
            const vp = bridge.getViewport()
            return { bbox: vp.bboxWgs84, zoom: vp.zoom, sizePx: vp.sizePx }
          }}
          onCancel={() => setDialog(null)}
          onSave={handleSaveCard}
          onDelete={(card) => setDeleteCard(card)}
          onTypeChange={(ct) => setDialog((d) => ({ card: null, initialType: ct, seq: Date.now() + Math.random() }))}
        />
      )}
      {deleteCard && (
        <ConfirmDialog
          t={t}
          title={t('studio.dashDeleteCard')}
          desc={t('studio.dashDeleteCardConfirm').replace('{title}', deleteCard.title ?? t('studio.dashCardUnnamed'))}
          confirmLabel={t('studio.dashCardDelete')}
          danger
          onConfirm={() => handleDeleteCard(deleteCard)}
          onCancel={() => setDeleteCard(null)}
          testId="dash-card-delete"
        />
      )}
    </div>
  )
}
