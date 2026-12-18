/**
 * 停靠面板看板容器：读文件 → 校验/快照占位 → 队列化刷新全部 SQL 卡片 → 实时卡片网格 / JSON 源码模式。
 * Dock-pane dashboard container: read file, validate/snapshot placeholders, queued refresh of all SQL cards,
 * live card grid, and on-demand JSON source mode (loads sqlstudio chunk lazily).
 */
import type { ComponentType, JSX } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FeatureCollection } from 'geojson'
import {
  parseDashboardText,
  serializeDashboard,
  toCachedResult,
  validateDashboardDoc,
  type DashboardCard,
  type DashboardFile,
  type DocCachedResult,
  type DocValidationError,
} from '../../studio-docs/index.js'
import type { WebgisT } from '../webgis-i18n.js'
import { ensure } from '../chunk-loader.js'
import { getStudioRuntime } from '../sql-studio/runtime.js'
import { isStudioCancelledError } from '../sql-studio/query-queue.js'
import { StudioApiError } from '../sql-studio/api.js'
import { triggerDownload } from '../sql-studio/download.js'
import { DashCardsView, type DashCardRuntimeView } from './DashCardsView.js'
import { readDashFile, statDashFile, isFileMissingError, queryDashCard } from './dash-api.js'
import { dashboardExportFileName, renderDashboardHtml } from './dashboard-html.js'
import styles from './dash.module.css'

export interface DashPaneInfo {
  id: string
  title: string
  sourcePath?: string
  sourceMtimeMs?: number
  mediaKind?: string
}

export interface DashPaneProps {
  pane: DashPaneInfo
  sessionId?: string
  t: WebgisT
  width: number
  height: number
  active: boolean
  reloadSeq?: number
}

interface JsonEditorApiProps {
  value: string
  onChange: (next: string) => void
  errors?: DocValidationError[]
  t: WebgisT
  height?: number | string
  showToolbar?: boolean
  onFormat?: () => void
  onValidate?: () => void
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+/g, '/')
}

function resultsToLookup(doc: DashboardFile | null, results: Record<string, DashCardRuntimeView>): Record<string, DocCachedResult | undefined> {
  const out: Record<string, DocCachedResult | undefined> = {}
  if (!doc) return out
  for (const card of doc.cards) {
    if (card.type === 'markdown') continue
    const rt = results[card.id]
    if (rt?.status === 'success' && rt.result) {
      out[card.id] = toCachedResult({
        columns: rt.result.columns,
        rows: rt.result.rows,
        rowCount: rt.result.rowCount,
        truncated: rt.result.truncated,
        ...(rt.result.truncatedReason ? { truncatedReason: rt.result.truncatedReason } : {}),
        elapsedMs: rt.result.elapsedMs ?? 0,
        ranAt: rt.ranAt ? new Date(rt.ranAt).toISOString() : new Date().toISOString(),
      })
    } else if (rt?.snapshot) {
      out[card.id] = rt.snapshot
    } else if (doc.snapshot?.cards[card.id]) {
      out[card.id] = doc.snapshot.cards[card.id]
    }
  }
  return out
}

function hasAnyData(doc: DashboardFile, results: Record<string, DashCardRuntimeView>): { total: number; missing: number } {
  let total = 0
  let missing = 0
  for (const card of doc.cards) {
    if (card.type === 'markdown') continue
    total += 1
    const rt = results[card.id]
    const ok = (rt?.status === 'success' && Boolean(rt.result)) || Boolean(rt?.snapshot) || Boolean(doc.snapshot?.cards[card.id])
    if (!ok) missing += 1
  }
  return { total, missing }
}

function updatedLabel(now: number, lastUpdatedAt: number | undefined, snapshotAt: string | undefined, t: WebgisT): string {
  let ts = lastUpdatedAt
  if (ts === undefined && snapshotAt) {
    const parsed = Date.parse(snapshotAt)
    if (Number.isFinite(parsed)) ts = parsed
  }
  if (ts === undefined) return t('studio.dashNotRefreshed')
  const diff = Math.max(0, now - ts)
  if (diff < 60_000) return t('studio.dashUpdatedJustNow')
  if (diff < 3_600_000) return t('studio.dashUpdatedMinutesAgo').replace('{n}', String(Math.floor(diff / 60_000)))
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return t('studio.dashUpdatedAt').replace('{time}', `${hh}:${mm}`)
}

export function DashPane({ pane, sessionId, t, width, height, active, reloadSeq }: DashPaneProps): JSX.Element {
  const runtime = getStudioRuntime()
  const owner = `dash:pane:${pane.id}`
  const highlightSource = `dash:${pane.id}`
  const sessionKey = sessionId ?? 'default'

  const [localPath, setLocalPath] = useState<string | undefined>(undefined)
  const effectivePath = localPath ?? pane.sourcePath ?? ''
  const pathRef = useRef(effectivePath)
  pathRef.current = effectivePath

  const [doc, setDoc] = useState<DashboardFile | null>(null)
  const docRef = useRef<DashboardFile | null>(null)
  docRef.current = doc
  const [results, setResults] = useState<Record<string, DashCardRuntimeView>>({})
  const resultsRef = useRef(results)
  resultsRef.current = results
  const [loading, setLoading] = useState(true)
  const [missing, setMissing] = useState(false)
  const [invalidErrors, setInvalidErrors] = useState<DocValidationError[]>([])
  const [mtimeMs, setMtimeMs] = useState<number | undefined>(undefined)
  const mtimeRef = useRef<number | undefined>(undefined)
  mtimeRef.current = mtimeMs

  const [refreshing, setRefreshing] = useState(false)
  const refreshingRef = useRef(false)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | undefined>(undefined)
  const [tick, setTick] = useState(0)

  const [viewMode, setViewMode] = useState<'preview' | 'source'>('preview')
  const [sourceText, setSourceText] = useState('')
  const [validationErrors, setValidationErrors] = useState<DocValidationError[]>([])
  const [sourceEditor, setSourceEditor] = useState<ComponentType<JsonEditorApiProps> | null>(null)
  const [sourceLoading, setSourceLoading] = useState(false)
  const [sourceLoadFailed, setSourceLoadFailed] = useState(false)

  const [notice, setNotice] = useState<string | null>(null)
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const showNotice = useCallback((text: string) => {
    setNotice(text)
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = setTimeout(() => setNotice(null), 3200)
  }, [])

  const runIdRef = useRef(0)
  const loadSeqRef = useRef(0)
  const pollBusyRef = useRef(false)
  const openSeqRef = useRef(0)
  const lastReloadSeqRef = useRef(reloadSeq ?? 0)

  useEffect(() => {
    const timer = setInterval(() => setTick((v) => v + 1), 30_000)
    return () => clearInterval(timer)
  }, [])

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
    }
  }, [])

  const updateCardState = useCallback((cardId: string, state: Partial<DashCardRuntimeView>) => {
    setResults((prev) => ({ ...prev, [cardId]: { ...(prev[cardId] ?? { status: 'idle' }), ...state } as DashCardRuntimeView }))
  }, [])

  const clearHighlight = useCallback(() => {
    try {
      runtime.mapBridge?.highlight(null, { source: highlightSource })
    } catch {
      /* ignore */
    }
  }, [runtime, highlightSource])

  const stopRefresh = useCallback(
    (markCancelled = true) => {
      runIdRef.current += 1
      refreshingRef.current = false
      runtime.queryQueue.cancelOwner(owner)
      setRefreshing(false)
      setProgress(null)
      if (markCancelled) {
        setResults((prev) => {
          const next: Record<string, DashCardRuntimeView> = {}
          for (const [id, st] of Object.entries(prev)) {
            next[id] = st.status === 'queued' || st.status === 'running'
              ? { ...st, status: 'cancelled' }
              : st
          }
          return next
        })
      }
    },
    [runtime, owner],
  )

  const refreshCards = useCallback(
    async (targetDoc: DashboardFile, singleCardId?: string) => {
      if (refreshingRef.current) return
      const dataCards = targetDoc.cards.filter(
        (c): c is Exclude<DashboardCard, { type: 'markdown' }> => c.type !== 'markdown' && (!singleCardId || c.id === singleCardId),
      )
      if (dataCards.length === 0) {
        if (!singleCardId) setLastUpdatedAt(Date.now())
        return
      }
      const myRun = ++runIdRef.current
      refreshingRef.current = true
      setRefreshing(true)
      setProgress({ done: 0, total: dataCards.length })
      setResults((prev) => {
        const next = { ...prev }
        for (const c of dataCards) {
          next[c.id] = { status: 'queued', ...(next[c.id]?.snapshot ? { snapshot: next[c.id]!.snapshot } : {}) }
        }
        return next
      })
      let done = 0
      let successCount = 0
      try {
        for (const card of dataCards) {
          if (runIdRef.current !== myRun) return
          updateCardState(card.id, { status: 'running', error: undefined })
          try {
            const vp = runtime.mapBridge?.getViewport()
            const res = await runtime.queryQueue.run({ sessionId: sessionKey, owner }, (ctx) =>
              queryDashCard(
                sessionId,
                {
                  sql: card.sql,
                  maxRows: card.maxRows ?? 1000,
                  ...(vp ? { viewport: vp } : {}),
                  clientQueryId: ctx.clientQueryId,
                },
                ctx.signal,
              ),
            )
            if (runIdRef.current !== myRun) return
            updateCardState(card.id, {
              status: 'success',
              result: res,
              snapshot: undefined,
              error: undefined,
              ranAt: Date.now(),
              fromSnapshot: false,
            })
            successCount += 1
          } catch (err) {
            if (runIdRef.current !== myRun) return
            if (isStudioCancelledError(err)) {
              updateCardState(card.id, { status: 'cancelled' })
              return
            }
            const code = err instanceof StudioApiError ? err.code : undefined
            const message = err instanceof Error ? err.message : String(err)
            updateCardState(card.id, { status: 'error', error: { ...(code ? { code } : {}), message } })
          } finally {
            done += 1
            if (runIdRef.current === myRun) setProgress({ done, total: dataCards.length })
          }
        }
        if (runIdRef.current === myRun) {
          if (successCount > 0 || dataCards.length === 0) setLastUpdatedAt(Date.now())
        }
      } finally {
        if (runIdRef.current === myRun) {
          refreshingRef.current = false
          setRefreshing(false)
          setProgress(null)
        }
      }
    },
    [runtime, owner, sessionKey, sessionId, updateCardState],
  )

  const refreshCardsRef = useRef(refreshCards)
  refreshCardsRef.current = refreshCards

  const loadFromDisk = useCallback(
    async (reason: 'initial' | 'reload' | 'sync') => {
      const path = pathRef.current
      if (!path) {
        setMissing(true)
        setLoading(false)
        return
      }
      const seq = ++loadSeqRef.current
      setLoading(true)
      setMissing(false)
      setInvalidErrors([])
      try {
        const res = await readDashFile(sessionId, path)
        if (seq !== loadSeqRef.current) return
        const parsed = parseDashboardText(res.content)
        if (!parsed.ok) {
          setDoc(null)
          setInvalidErrors(parsed.errors)
          setLoading(false)
          return
        }
        const nextDoc = parsed.doc
        docRef.current = nextDoc
        setDoc(nextDoc)
        setMtimeMs(res.mtimeMs)
        setSourceText(serializeDashboard(nextDoc))
        setValidationErrors([])
        setInvalidErrors([])
        // 先用快照占位
        const initialResults: Record<string, DashCardRuntimeView> = {}
        for (const card of nextDoc.cards) {
          if (card.type === 'markdown') continue
          const snap = nextDoc.snapshot?.cards[card.id]
          if (snap) initialResults[card.id] = { status: 'success', snapshot: snap, fromSnapshot: true }
        }
        resultsRef.current = initialResults
        setResults(initialResults)
        setLoading(false)
        const wantRefresh =
          reason === 'reload' || reason === 'sync' ? true : nextDoc.meta.refreshOnOpen !== false
        if (wantRefresh && active) {
          void refreshCardsRef.current(nextDoc)
        }
      } catch (err) {
        if (seq !== loadSeqRef.current) return
        setLoading(false)
        if (isFileMissingError(err)) {
          setMissing(true)
          setDoc(null)
        } else {
          setDoc(null)
          setInvalidErrors([{ path: '$', code: 'LOAD_FAILED', message: err instanceof Error ? err.message : String(err) }])
        }
      }
    },
    [sessionId, active],
  )
  const loadRef = useRef(loadFromDisk)
  loadRef.current = loadFromDisk

  // 路径 / reloadSeq 变化：重读并刷新
  useEffect(() => {
    if (!effectivePath) {
      setMissing(true)
      setLoading(false)
      return
    }
    const reloadChanged = (reloadSeq ?? 0) !== lastReloadSeqRef.current
    lastReloadSeqRef.current = reloadSeq ?? 0
    const reason: 'initial' | 'reload' = reloadChanged ? 'reload' : 'initial'
    void loadFromDisk(reason)
  }, [effectivePath, reloadSeq, loadFromDisk])

  // 激活状态 / 卸载：停止刷新、清理高亮
  useEffect(() => {
    if (!active) {
      stopRefresh(true)
    }
    return () => {
      // 注意：path/reload 重跑时也会清理
      runIdRef.current += 1
      refreshingRef.current = false
      runtime.queryQueue.cancelOwner(owner)
      clearHighlight()
    }
  }, [active, runtime, owner, clearHighlight, stopRefresh])

  // 文档事件总线
  useEffect(() => {
    const offSaved = runtime.bus.on('doc:saved', (payload) => {
      const p = payload as { filePath?: string; source?: string }
      if (!p?.filePath) return
      if (p.source && p.source.startsWith('dash:')) return
      if (normalizePath(p.filePath) === normalizePath(pathRef.current)) void loadRef.current('sync')
    })
    const offRenamed = runtime.bus.on('doc:renamed', (payload) => {
      const p = payload as { oldPath?: string; newPath?: string }
      if (!p?.oldPath || !p.newPath) return
      if (normalizePath(p.oldPath) === normalizePath(pathRef.current)) {
        setLocalPath(normalizePath(p.newPath))
        pathRef.current = normalizePath(p.newPath)
      }
    })
    const offDeleted = runtime.bus.on('doc:deleted', (payload) => {
      const p = payload as { path?: string }
      if (!p?.path) return
      if (normalizePath(p.path) === normalizePath(pathRef.current)) {
        setDoc(null)
        setMissing(true)
        setLoading(false)
      }
    })
    const offExternal = runtime.bus.on('doc:externalChanged', (payload) => {
      const p = payload as { filePath?: string }
      if (!p?.filePath) return
      if (normalizePath(p.filePath) === normalizePath(pathRef.current)) void loadRef.current('sync')
    })
    return () => {
      offSaved()
      offRenamed()
      offDeleted()
      offExternal()
    }
  }, [runtime])

  // 外部变更轮询（3s，仅 active 且页面可见）
  useEffect(() => {
    if (!active || !effectivePath) return
    const check = async (): Promise<void> => {
      if (pollBusyRef.current) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      pollBusyRef.current = true
      try {
        const st = await statDashFile(sessionId, pathRef.current)
        if (!st) return
        if (!st.exists) {
          setDoc(null)
          setMissing(true)
          setLoading(false)
          return
        }
        if (st.mtimeMs !== undefined && mtimeRef.current !== undefined && st.mtimeMs !== mtimeRef.current) {
          void loadRef.current('sync')
        }
      } catch {
        // 忽略轮询失败
      } finally {
        pollBusyRef.current = false
      }
    }
    const timer = setInterval(() => void check(), 3000)
    const onFocus = (): void => void check()
    window.addEventListener('focus', onFocus)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [active, effectivePath, sessionId])

  // 源码模式：按需加载编辑器
  const loadSourceEditor = useCallback(async () => {
    setSourceLoading(true)
    setSourceLoadFailed(false)
    try {
      const api = await ensure('sqlstudio')
      const C = api.JsonDocEditor as ComponentType<JsonEditorApiProps> | undefined
      if (!C) throw new Error('JsonDocEditor missing')
      setSourceEditor(() => C)
    } catch {
      setSourceLoadFailed(true)
    } finally {
      setSourceLoading(false)
    }
  }, [])

  const toggleSourceMode = useCallback(() => {
    if (viewMode === 'preview') {
      if (docRef.current) setSourceText(serializeDashboard(docRef.current))
      setViewMode('source')
      if (!sourceEditor && !sourceLoading) void loadSourceEditor()
    } else {
      setViewMode('preview')
    }
  }, [viewMode, sourceEditor, sourceLoading, loadSourceEditor])

  // 源码实时校验（200ms 防抖）；有效时同步 doc
  useEffect(() => {
    if (viewMode !== 'source' || !sourceEditor) return
    const timer = setTimeout(() => {
      let parsed: unknown
      try {
        parsed = JSON.parse(sourceText)
      } catch (err) {
        setValidationErrors([{ path: '$', code: 'JSON_PARSE', message: `JSON 解析失败：${err instanceof Error ? err.message : String(err)}` }])
        return
      }
      const res = validateDashboardDoc(parsed)
      if (res.ok) {
        docRef.current = res.doc
        setDoc(res.doc)
        setValidationErrors([])
      } else {
        setValidationErrors(res.errors)
      }
    }, 200)
    return () => clearTimeout(timer)
  }, [sourceText, viewMode, sourceEditor])

  const handleHighlightRow = useCallback(
    (cardId: string, fc: FeatureCollection | null, card: DashboardCard) => {
      if (!fc || fc.features.length === 0) return
      const fit = card.type === 'table' ? card.geometry?.fit !== false : true
      runtime.mapBridge?.highlight(fc, { fit, source: highlightSource })
    },
    [runtime, highlightSource],
  )

  const handleExportHtml = useCallback(() => {
    if (!docRef.current) return
    try {
      const lookup = resultsToLookup(docRef.current, resultsRef.current)
      const { total, missing } = hasAnyData(docRef.current, resultsRef.current)
      const html = renderDashboardHtml(docRef.current, lookup)
      const name = dashboardExportFileName(docRef.current, 'html')
      triggerDownload(name, html, 'text/html;charset=utf-8')
      if (total > 0 && missing > 0) showNotice(t('studio.dashExportNoData'))
      else showNotice(t('studio.dashExportDone').replace('{name}', name))
    } catch (err) {
      showNotice(t('studio.dashExportError').replace('{msg}', err instanceof Error ? err.message : String(err)))
    }
  }, [t, showNotice])

  const openInStudio = useCallback(() => {
    const p = pathRef.current
    if (!p) return
    openSeqRef.current += 1
    runtime.mapBridge?.openStudioDoc({ filePath: p, kind: 'dash', seq: openSeqRef.current })
  }, [runtime])

  const now = Date.now()
  void tick
  const updatedText = useMemo(
    () => updatedLabel(now, lastUpdatedAt, doc?.snapshot?.capturedAt, t),
    [now, lastUpdatedAt, doc?.snapshot?.capturedAt, t, tick],
  )
  const busy = refreshing
  const title = doc?.meta.title || pane.title || 'Dashboard'

  const toolbar = (
    <div className={styles.dashPaneToolbar} data-dash-pane-toolbar="">
      <span className={styles.dashPaneTitle} title={effectivePath || pane.title}>{title}</span>
      <span className={styles.dashPaneUpdated} title={lastUpdatedAt ? new Date(lastUpdatedAt).toLocaleString() : (doc?.snapshot?.capturedAt ?? '')}>
        {updatedText}
      </span>
      <span className={styles.statusSpacer} />
      {busy ? (
        <button type="button" className={styles.dashPaneBtn} onClick={() => stopRefresh(true)} title={t('studio.dashStopRefresh')}>
          ■ {progress ? t('studio.dashRefreshing').replace('{done}', String(progress.done)).replace('{total}', String(progress.total)) : t('studio.dashRefresh')}
        </button>
      ) : (
        <button
          type="button"
          className={styles.dashPaneBtn}
          onClick={() => docRef.current && void refreshCardsRef.current(docRef.current)}
          disabled={!doc}
          title={t('studio.dashRefresh')}
          aria-label={t('studio.dashRefresh')}
        >
          ↻ {t('studio.dashRefresh')}
        </button>
      )}
      <button
        type="button"
        className={`${styles.dashPaneBtn} ${viewMode === 'source' ? styles.dashPaneBtnActive : ''}`}
        onClick={toggleSourceMode}
        disabled={!doc && viewMode !== 'source'}
        title={viewMode === 'source' ? t('studio.dashPreviewMode') : t('studio.dashSourceMode')}
        aria-pressed={viewMode === 'source'}
      >
        {'<>'}
      </button>
      <button type="button" className={styles.dashPaneBtn} onClick={handleExportHtml} disabled={!doc} title={t('studio.dashExportHtml')}>
        ↑
      </button>
      <button type="button" className={styles.dashPaneBtn} onClick={openInStudio} disabled={!effectivePath} title={t('iframe.dashEditInStudio')}>
        {t('iframe.dashEditInStudio')}
      </button>
      <button type="button" className={styles.dashPaneBtn} onClick={() => void loadFromDisk('reload')} title={t('iframe.dashReload')} aria-label={t('iframe.dashReload')}>
        ⟳
      </button>
    </div>
  )

  if (missing) {
    return (
      <div className={styles.dashPaneRoot} style={{ height }} data-dash-pane={pane.id}>
        <div className={styles.dashStateBox}>
          <div className={styles.dashStateTitle}>{t('iframe.dashMissing')}</div>
          <div className={styles.dashStateDesc}>{effectivePath}</div>
          <div className={styles.dashStateActions}>
            <button type="button" className={styles.miniBtn} onClick={() => void loadFromDisk('reload')}>{t('iframe.dashReload')}</button>
            <button type="button" className={styles.miniBtn} onClick={openInStudio}>{t('iframe.dashOpenInStudio')}</button>
          </div>
        </div>
      </div>
    )
  }

  if (invalidErrors.length > 0 && !doc) {
    return (
      <div className={styles.dashPaneRoot} style={{ height }} data-dash-pane={pane.id}>
        <div className={styles.dashStateBox} role="alert">
          <div className={styles.dashStateTitle}>{t('iframe.dashInvalidTitle')}</div>
          <div className={styles.dashStateDesc}>{t('iframe.dashInvalidDesc')}</div>
          <ul className={styles.dashStateErrors}>
            {invalidErrors.slice(0, 6).map((e, i) => (
              <li key={i}><code>{e.path}</code> {e.message}</li>
            ))}
          </ul>
          <div className={styles.dashStateActions}>
            <button type="button" className={styles.miniBtn} onClick={() => void loadFromDisk('reload')}>{t('iframe.dashReload')}</button>
            <button type="button" className={styles.miniBtn} onClick={openInStudio}>{t('iframe.dashOpenInStudio')}</button>
          </div>
        </div>
      </div>
    )
  }

  if (loading && !doc) {
    return (
      <div className={styles.dashPaneRoot} style={{ height }} data-dash-pane={pane.id}>
        <div className={styles.dashStateBox}>
          <div className={styles.dashStateDesc}>{t('studio.loading')}</div>
        </div>
      </div>
    )
  }

  return (
    <div className={styles.dashPaneRoot} style={{ height }} data-dash-pane={pane.id} data-view-mode={viewMode}>
      {toolbar}
      {viewMode === 'source' ? (
        <div className={styles.dashSourceWrap}>
          {sourceLoading && <div className={styles.dashStateDesc}>{t('iframe.sourceLoading')}</div>}
          {sourceLoadFailed && !sourceEditor && (
            <div className={styles.dashStateBox} role="alert">
              <div className={styles.dashStateDesc}>{t('iframe.sourceLoadFailed')}</div>
              <button type="button" className={styles.miniBtn} onClick={() => void loadSourceEditor()}>{t('iframe.retry')}</button>
            </div>
          )}
          {sourceEditor
            ? (() => {
                const Editor = sourceEditor
                return (
                  <Editor
                    value={sourceText}
                    onChange={setSourceText}
                    errors={validationErrors}
                    t={t}
                    height={Math.max(160, height - 96)}
                    showToolbar
                  />
                )
              })()
            : null}
        </div>
      ) : (
        <div className={styles.dashPaneBody}>
          {validationErrors.length > 0 && (
            <div className={styles.dashWarningBanner} role="status">
              {t('studio.dashInvalidPreviewKept').replace('{count}', String(validationErrors.length))}
            </div>
          )}
          {doc && (
            <DashCardsView
              doc={doc}
              results={results}
              t={t}
              compact={width > 0 && width < 620}
              editable={false}
              onCardRefresh={(cardId) => {
                if (docRef.current) void refreshCardsRef.current(docRef.current, cardId)
              }}
              onCardRetry={(cardId) => {
                if (docRef.current) void refreshCardsRef.current(docRef.current, cardId)
              }}
              onHighlightRow={handleHighlightRow}
            />
          )}
        </div>
      )}
      {notice && (
        <div className={styles.dashPaneNotice} role="status">{notice}</div>
      )}
    </div>
  )
}
