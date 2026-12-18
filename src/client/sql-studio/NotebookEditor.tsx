/**
 * 笔记本标签主容器：运行控制（单格/全部/停止/错误策略）、添加单元格、4 种导出、快照状态与文件工具栏。
 * Notebook tab container: runner controls (single/run-all/stop/on-error), add cells, 4 exports, DocToolbar.
 */
import type { JSX } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FeatureCollection } from 'geojson'
import {
  exportFileNameFor,
  exportNotebookHtml,
  exportNotebookIpynb,
  exportNotebookMarkdown,
  formatJsonText,
  serializeNotebook,
  type DocCachedResult,
  type NotebookCell as NotebookCellModel,
  type NotebookSqlCell,
} from '../../studio-docs/index.js'
import type { SqlStudioBridge, StudioT } from './types.js'
import {
  addNotebookCell,
  applyNotebookSourceValidation,
  moveNotebookCell,
  notebookResultLookup,
  removeNotebookCell,
  setNotebookSourceText,
  updateNotebookCell,
  validateNotebookSource,
  type NotebookTabState,
} from './tabs.js'
import { studioApi, StudioApiError } from './api.js'
import { getStudioRuntime } from './runtime.js'
import { isStudioCancelledError } from './query-queue.js'
import { DocToolbar } from './DocToolbar.js'
import { JsonDocEditor } from './JsonDocEditor.js'
import { NotebookCell, type CellResultData } from './NotebookCell.js'
import { triggerDownload } from './download.js'
import styles from './sql-studio.module.css'

export interface NotebookEditorProps {
  tab: NotebookTabState
  t: StudioT
  sessionId?: string
  saving: boolean
  bridge: SqlStudioBridge
  onTabUpdate: (updater: (tab: NotebookTabState) => NotebookTabState) => void
  onSave: () => void
  onSaveAs: () => void
  onRename: () => void
  onDelete: () => void
  onCopyPath: () => void
  onToast: (msg: string, tone?: 'info' | 'error') => void
  onRefreshCatalog?: () => void
  onRefreshStatus?: () => void
}

type ExportKind = 'htmlFull' | 'htmlReport' | 'ipynb' | 'md'

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function isCancelLike(err: unknown): boolean {
  if (isStudioCancelledError(err)) return true
  if (!err || typeof err !== 'object') return false
  const e = err as { code?: unknown; status?: unknown; name?: unknown }
  return e.code === 'QUERY_CANCELLED' || e.code === 'ABORTED' || e.status === 499 || e.name === 'AbortError'
}

export function NotebookEditor({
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
  onRefreshCatalog,
  onRefreshStatus,
}: NotebookEditorProps): JSX.Element {
  const tabRef = useRef(tab)
  tabRef.current = tab
  const runActiveRef = useRef(false)
  const runSeqRef = useRef(0)
  const [menu, setMenu] = useState<'add' | 'export' | null>(null)
  const toolbarExtraRef = useRef<HTMLSpanElement | null>(null)
  const [mountingCellId, setMountingCellId] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const pendingSourceSeqRef = useRef(0)
  const sourceTimerRef = useRef<number | null>(null)
  const owner = `notebook:${tab.id}`
  const sessionKey = sessionId ?? 'default'

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (sourceTimerRef.current !== null) window.clearTimeout(sourceTimerRef.current)
      getStudioRuntime().queryQueue.cancelOwner(owner)
      try {
        const mb = getStudioRuntime().mapBridge
        if (mb) mb.highlight(null, { source: `notebook:${tab.id}` })
        else bridge.highlight(null, { source: `notebook:${tab.id}` })
      } catch {
        /* ignore */
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!menu) return
    const onDown = (ev: MouseEvent): void => {
      const el = toolbarExtraRef.current
      if (el && ev.target instanceof Node && !el.contains(ev.target)) setMenu(null)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [menu])

  const patchRuntime = useCallback((cellId: string, patch: Partial<NotebookTabState['results'][string]> | ((prev: NotebookTabState['results'][string] | undefined) => Partial<NotebookTabState['results'][string]>)) => {
    onTabUpdate((current) => {
      const prev = current.results[cellId]
      const delta = typeof patch === 'function' ? patch(prev) : patch
      return {
        ...current,
        results: {
          ...current.results,
          [cellId]: { status: 'idle', ...(prev ?? {}), ...delta } as NotebookTabState['results'][string],
        },
      }
    })
  }, [onTabUpdate])

  const doHighlight = useCallback((fc: FeatureCollection | null, opts: { fit?: boolean } = {}) => {
    const source = `notebook:${tab.id}`
    const mb = getStudioRuntime().mapBridge
    try {
      if (mb) mb.highlight(fc, { fit: opts.fit, source })
      else bridge.highlight(fc, { fit: opts.fit, source })
    } catch {
      /* ignore */
    }
  }, [bridge, tab.id])

  const runCellTask = useCallback(async (cellId: string): Promise<{ ok: boolean; cancelled: boolean }> => {
    const current = tabRef.current
    const cell = current.doc.cells.find((c) => c.id === cellId)
    if (!cell || cell.type !== 'sql') return { ok: false, cancelled: false }
    const sql = cell.source.trim()
    if (!sql) {
      onToast(t('studio.emptySql'), 'error')
      return { ok: false, cancelled: false }
    }
    const queue = getStudioRuntime().queryQueue
    const vp = bridge.getViewport()
    const maxRows = cell.maxRows ?? current.doc.meta.defaultMaxRows
    onTabUpdate((cur) => ({
      ...cur,
      results: {
        ...cur.results,
        [cellId]: { ...(cur.results[cellId] ?? { status: 'queued' as const }), status: 'queued', error: undefined },
      },
    }))
    try {
      const res = await queue.run({ sessionId: sessionKey, owner }, async (ctx) => {
        patchRuntime(cellId, { status: 'running', error: undefined })
        return studioApi.query(
          sessionId,
          {
            sql,
            ...(maxRows !== undefined ? { maxRows } : {}),
            viewport: { bbox: vp.bboxWgs84, zoom: vp.zoom, sizePx: vp.sizePx },
            clientQueryId: ctx.clientQueryId,
          },
          ctx.signal,
        )
      })
      patchRuntime(cellId, (prev) => ({
        ...(prev ?? {}),
        status: 'success',
        result: res,
        error: undefined,
        ranAt: Date.now(),
        stale: false,
        fromSnapshot: false,
      }))
      return { ok: true, cancelled: false }
    } catch (err) {
      if (isCancelLike(err)) {
        patchRuntime(cellId, (prev) => ({ ...(prev ?? {}), status: 'cancelled', error: undefined }))
        return { ok: false, cancelled: true }
      }
      const code = err instanceof StudioApiError ? err.code : ''
      patchRuntime(cellId, (prev) => ({ ...(prev ?? {}), status: 'error', error: { code, message: errText(err) }, result: undefined, stale: false }))
      return { ok: false, cancelled: false }
    }
  }, [bridge, onTabUpdate, onToast, owner, patchRuntime, sessionId, sessionKey, t])

  const runSingle = useCallback(async (cellId: string) => {
    if (runActiveRef.current) return
    runActiveRef.current = true
    const seq = ++runSeqRef.current
    onTabUpdate((cur) => ({ ...cur, runMode: 'single', runOwner: owner, activeCellId: cellId }))
    await runCellTask(cellId)
    if (mountedRef.current && runSeqRef.current === seq) {
      runActiveRef.current = false
      onTabUpdate((cur) => ({ ...cur, runMode: null, runOwner: null }))
    } else {
      runActiveRef.current = false
    }
  }, [onTabUpdate, owner, runCellTask])

  const runAll = useCallback(async () => {
    if (runActiveRef.current) return
    const current = tabRef.current
    const sqlCells = current.doc.cells.filter((c): c is NotebookSqlCell => c.type === 'sql' && c.source.trim().length > 0)
    if (sqlCells.length === 0) {
      onToast(t('studio.emptySql'), 'error')
      return
    }
    runActiveRef.current = true
    const seq = ++runSeqRef.current
    onTabUpdate((cur) => ({ ...cur, runMode: 'all', runOwner: owner }))
    let stoppedByFailure = false
    for (const cell of sqlCells) {
      if (!mountedRef.current || runSeqRef.current !== seq) break
      const out = await runCellTask(cell.id)
      if (out.cancelled) break
      if (!out.ok) {
        if (tabRef.current.onError === 'stop') {
          const sqlIndex = tabRef.current.doc.cells.filter((c) => c.type === 'sql').findIndex((c) => c.id === cell.id) + 1
          onToast(t('studio.nbRunFailedAt').replace('{index}', String(sqlIndex)), 'error')
          stoppedByFailure = true
          break
        }
      }
    }
    if (mountedRef.current && runSeqRef.current === seq) {
      runActiveRef.current = false
      onTabUpdate((cur) => ({ ...cur, runMode: null, runOwner: null }))
      if (!stoppedByFailure && tabRef.current.onError === 'stop') {
        // 全部成功时给出轻量完成提示
        const anyError = Object.values(tabRef.current.results).some((r) => r.status === 'error')
        if (!anyError) onToast(t('studio.nbRunAllDone'))
      }
    } else {
      runActiveRef.current = false
    }
  }, [onTabUpdate, onToast, owner, runCellTask, t])

  const stopAll = useCallback(() => {
    if (!runActiveRef.current) return
    getStudioRuntime().queryQueue.cancelOwner(owner)
    onTabUpdate((cur) => {
      const results: NotebookTabState['results'] = {}
      for (const [id, rt] of Object.entries(cur.results)) {
        results[id] = rt.status === 'queued' || rt.status === 'running'
          ? { ...rt, status: 'cancelled', error: undefined }
          : rt
      }
      return { ...cur, results }
    })
  }, [onTabUpdate, owner])

  const validateSourceNow = useCallback((text: string): void => {
    const result = validateNotebookSource(text)
    onTabUpdate((cur) => {
      if (cur.sourceText !== text) return cur
      return applyNotebookSourceValidation(cur, text, result)
    })
  }, [onTabUpdate])

  const handleSourceChange = useCallback((next: string): void => {
    onTabUpdate((cur) => setNotebookSourceText(cur, next))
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
        sourceText: serializeNotebook(cur.doc),
        validationErrors: [],
      }))
      return
    }
    if (sourceTimerRef.current !== null) {
      window.clearTimeout(sourceTimerRef.current)
      sourceTimerRef.current = null
    }
    pendingSourceSeqRef.current += 1
    const result = validateNotebookSource(current.sourceText)
    if (!result.ok) {
      onTabUpdate((cur) => applyNotebookSourceValidation(cur, cur.sourceText, result))
      onToast(t('studio.dashInvalidPreviewKept').replace('{count}', String(result.errors.length)), 'error')
    } else {
      onTabUpdate((cur) => {
        const validated = applyNotebookSourceValidation(cur, cur.sourceText, result)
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
    const result = validateNotebookSource(current.sourceText)
    onTabUpdate((cur) => applyNotebookSourceValidation(cur, cur.sourceText, result))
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

  const activeTarget = useMemo((): NotebookSqlCell | null => {
    const cells = tab.doc.cells
    const idx = cells.findIndex((c) => c.id === tab.activeCellId)
    if (idx < 0) {
      return cells.find((c): c is NotebookSqlCell => c.type === 'sql' && c.source.trim().length > 0) ?? null
    }
    const active = cells[idx]!
    if (active.type === 'sql') return active.source.trim() ? active : null
    for (let i = idx + 1; i < cells.length; i++) {
      const c = cells[i]!
      if (c.type === 'sql') return c
    }
    return null
  }, [tab.doc.cells, tab.activeCellId])

  const runActive = (): void => {
    if (!activeTarget || runActiveRef.current) return
    void runSingle(activeTarget.id)
  }

  const handleAddCell = (type: 'sql' | 'markdown', afterId?: string | null): void => {
    onTabUpdate((cur) => addNotebookCell(cur, type, afterId ?? cur.activeCellId).tab)
    setMenu(null)
  }

  const handleDeleteCell = (cell: NotebookCellModel): void => {
    if (cell.source.trim().length > 0 && typeof window !== 'undefined' && typeof window.confirm === 'function') {
      if (!window.confirm(t('studio.nbDeleteConfirm'))) return
    }
    onTabUpdate((cur) => removeNotebookCell(cur, cell.id))
  }

  const buildExportLookup = (current: NotebookTabState): { lookup: Record<string, DocCachedResult | undefined>; usedSnapshot: boolean } => {
    const lookup = notebookResultLookup(current)
    let usedSnapshot = false
    for (const cell of current.doc.cells) {
      if (cell.type !== 'sql') continue
      const rt = current.results[cell.id]
      if (lookup[cell.id] && !(rt?.result && rt.status === 'success')) usedSnapshot = true
      if (!lookup[cell.id]) {
        const snap = current.doc.snapshot?.cells?.[cell.id]
        if (snap) {
          lookup[cell.id] = snap
          usedSnapshot = true
        }
      }
    }
    return { lookup, usedSnapshot }
  }

  const handleExport = async (kind: ExportKind): Promise<void> => {
    setMenu(null)
    const current = tabRef.current
    const { lookup, usedSnapshot } = buildExportLookup(current)
    try {
      const baseName = current.filePath
        ? (current.filePath.split('/').pop() ?? current.title).replace(/\.[^.]+$/, '')
        : (current.doc.meta.title || current.title)
      let text = ''
      let ext: 'html' | 'ipynb' | 'md' = 'html'
      let mime = 'text/html;charset=utf-8'
      if (kind === 'htmlFull' || kind === 'htmlReport') {
        text = exportNotebookHtml(current.doc, lookup, { mode: kind === 'htmlFull' ? 'full' : 'report' })
        ext = 'html'
        mime = 'text/html;charset=utf-8'
      } else if (kind === 'ipynb') {
        text = exportNotebookIpynb(current.doc, lookup)
        ext = 'ipynb'
        mime = 'application/json;charset=utf-8'
      } else {
        text = exportNotebookMarkdown(current.doc, lookup)
        ext = 'md'
        mime = 'text/markdown;charset=utf-8'
      }
      const filename = exportFileNameFor(baseName, ext)
      triggerDownload(filename, text, mime)
      onToast(t('studio.nbExportDone').replace('{name}', filename))
      if (usedSnapshot) onToast(t('studio.nbExportSnapshotNote'))
    } catch (err) {
      onToast(t('studio.nbExportError').replace('{msg}', errText(err)), 'error')
    }
  }

  const mountCell = async (cell: NotebookSqlCell, _data: CellResultData): Promise<void> => {
    if (mountingCellId) return
    const sql = cell.source.trim()
    if (!sql) {
      onToast(t('studio.emptySql'), 'error')
      return
    }
    setMountingCellId(cell.id)
    try {
      const res = await studioApi.mountResult(sessionId, { sql, ...(cell.title ? { name: cell.title } : {}) })
      bridge.refreshState()
      onRefreshCatalog?.()
      onRefreshStatus?.()
      onToast(
        res.truncated
          ? t('studio.mountedTruncated').replace('{n}', String(res.featureCount))
          : t('studio.mountedToMap').replace('{n}', String(res.featureCount)),
      )
    } catch (err) {
      onToast(errText(err), 'error')
    } finally {
      if (mountedRef.current) setMountingCellId(null)
    }
  }

  const runningAll = tab.runMode === 'all'
  const runningAny = tab.runMode !== null

  return (
    <div className={styles.editorPane} data-notebook-editor={tab.id}>
      <DocToolbar
        tab={tab}
        t={t}
        saving={saving}
        onSave={onSave}
        onSaveAs={onSaveAs}
        onRename={onRename}
        onDelete={onDelete}
        onCopyPath={onCopyPath}
      >
        <span className={styles.tbMenuRef} ref={toolbarExtraRef}>
          <button
            type="button"
            className={styles.miniBtn}
            onClick={runActive}
            disabled={runningAny || !activeTarget || tab.viewMode === 'source'}
            title={t('studio.nbRunCellHint')}
            data-nb-run=""
          >
            ▷ {t('studio.nbRun')}
          </button>
          {runningAll ? (
            <button type="button" className={`${styles.miniBtn} ${styles.dangerBtn}`} onClick={stopAll} title={t('studio.nbStopHint')} data-nb-stop="">
              ■ {t('studio.nbStop')}
            </button>
          ) : (
            <button
              type="button"
              className={styles.miniBtn}
              onClick={() => void runAll()}
              disabled={runningAny || tab.viewMode === 'source'}
              title={t('studio.nbRunAllHint')}
              data-nb-run-all=""
            >
              ▷▷ {t('studio.nbRunAll')}
            </button>
          )}
          {runningAny && !runningAll && (
            <button type="button" className={`${styles.miniBtn} ${styles.dangerBtn}`} onClick={stopAll} title={t('studio.nbStopHint')} data-nb-stop-single="">
              ■ {t('studio.nbStop')}
            </button>
          )}
          <label className={styles.inlineSelectLabel}>
            <span>{t('studio.nbOnError')}</span>
            <select
              className={styles.cellSelect}
              value={tab.onError}
              onChange={(e) => onTabUpdate((cur) => ({ ...cur, onError: e.target.value === 'continue' ? 'continue' : 'stop' }))}
              data-nb-on-error=""
            >
              <option value="stop">{t('studio.nbOnErrorStop')}</option>
              <option value="continue">{t('studio.nbOnErrorContinue')}</option>
            </select>
          </label>
          <button
            type="button"
            className={`${styles.miniBtn} ${tab.viewMode === 'source' ? styles.segBtnActive : ''}`}
            onClick={toggleViewMode}
            title={tab.viewMode === 'source' ? t('studio.dashPreviewMode') : t('studio.dashSourceMode')}
            data-nb-source-toggle=""
          >
            &lt;&gt;
          </button>
          <span className={styles.tbMenuWrap}>
            <button type="button" className={styles.miniBtn} onClick={() => setMenu((m) => (m === 'add' ? null : 'add'))} data-nb-add="">
              + {t('studio.nbAdd')} ▾
            </button>
            {menu === 'add' && (
              <div className={styles.tbDropMenu} role="menu">
                <button type="button" className={styles.tbDropItem} onClick={() => handleAddCell('sql')} data-nb-add-sql="">
                  {t('studio.nbAddSql')}
                </button>
                <button type="button" className={styles.tbDropItem} onClick={() => handleAddCell('markdown')} data-nb-add-md="">
                  {t('studio.nbAddMarkdown')}
                </button>
              </div>
            )}
          </span>
          <span className={styles.tbMenuWrap}>
            <button type="button" className={styles.miniBtn} onClick={() => setMenu((m) => (m === 'export' ? null : 'export'))} data-nb-export="">
              ↑ {t('studio.nbExport')} ▾
            </button>
            {menu === 'export' && (
              <div className={styles.tbDropMenu} role="menu">
                <button type="button" className={styles.tbDropItem} onClick={() => void handleExport('htmlFull')} data-export-kind="htmlFull">
                  {t('studio.nbExportHtmlFull')}
                </button>
                <button type="button" className={styles.tbDropItem} onClick={() => void handleExport('htmlReport')} data-export-kind="htmlReport">
                  {t('studio.nbExportHtmlReport')}
                </button>
                <button type="button" className={styles.tbDropItem} onClick={() => void handleExport('ipynb')} data-export-kind="ipynb">
                  {t('studio.nbExportIpynb')}
                </button>
                <button type="button" className={styles.tbDropItem} onClick={() => void handleExport('md')} data-export-kind="md">
                  {t('studio.nbExportMd')}
                </button>
              </div>
            )}
          </span>
        </span>
      </DocToolbar>
      {(() => {
        const errors = tab.validationErrors.length > 0 ? tab.validationErrors : (tab.loadErrors ?? [])
        if (errors.length === 0) return null
        return (
          <div className={styles.docErrorBanner} data-nb-load-errors="" data-nb-source-errors={tab.validationErrors.length}>
            <strong>
              {tab.validationErrors.length > 0
                ? t('studio.dashSourceErrors').replace('{count}', String(tab.validationErrors.length))
                : t('studio.docInvalidTitle')}
            </strong>
            {tab.viewMode === 'preview' && tab.validationErrors.length > 0 && (
              <span> · {t('studio.dashInvalidPreviewKept').replace('{count}', String(tab.validationErrors.length))}</span>
            )}
            <ul>
              {errors.slice(0, 5).map((e, i) => (
                <li key={`${e.path}-${i}`}>{e.path}: {e.message}</li>
              ))}
            </ul>
          </div>
        )
      })()}
      {tab.missing && <div className={styles.docWarnBanner}>{t('studio.fileMissingBanner')}</div>}
      {tab.viewMode === 'source' ? (
        <div className={styles.dashSourceWrap} data-nb-source-mode="">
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
      <div className={styles.nbCells} data-nb-cells="">
        {tab.doc.cells.map((cell, idx) => {
          const sqlIndex = cell.type === 'sql'
            ? tab.doc.cells.slice(0, idx + 1).filter((c) => c.type === 'sql').length
            : 0
          return (
            <div key={cell.id}>
              <NotebookCell
                cell={cell}
                cellIndex={idx}
                sqlIndex={sqlIndex}
                total={tab.doc.cells.length}
                t={t}
                runtime={cell.type === 'sql' ? tab.results[cell.id] : undefined}
                active={tab.activeCellId === cell.id}
                onSelect={() => {
                  if (tab.activeCellId !== cell.id) onTabUpdate((cur) => ({ ...cur, activeCellId: cell.id }))
                }}
                onSourceChange={(source) => {
                  onTabUpdate((cur) => updateNotebookCell(cur, cell.id, { source }))
                }}
                onUpdateCell={(patch) => {
                  onTabUpdate((cur) => updateNotebookCell(cur, cell.id, patch))
                }}
                onRun={() => { void runSingle(cell.id) }}
                onStop={stopAll}
                canSingleStop={tab.runMode === 'single' && tab.results[cell.id]?.status === 'running'}
                onMoveUp={() => onTabUpdate((cur) => moveNotebookCell(cur, cell.id, 'up'))}
                onMoveDown={() => onTabUpdate((cur) => moveNotebookCell(cur, cell.id, 'down'))}
                onDelete={() => handleDeleteCell(cell)}
                onHighlightGeo={(fc) => doHighlight(fc, { fit: true })}
                onMountToMap={(sqlCell, data) => { void mountCell(sqlCell, data) }}
                mounting={mountingCellId === cell.id}
              />
              <div className={styles.cellInsertBar}>
                <button type="button" className={styles.cellInsertBtn} onClick={() => handleAddCell('sql', cell.id)} data-nb-insert-sql={cell.id}>
                  + SQL
                </button>
                <button type="button" className={styles.cellInsertBtn} onClick={() => handleAddCell('markdown', cell.id)} data-nb-insert-md={cell.id}>
                  + Markdown
                </button>
              </div>
            </div>
          )
        })}
      </div>
      )}
    </div>
  )
}
