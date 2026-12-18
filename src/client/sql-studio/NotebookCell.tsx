/**
 * 笔记本单元格：Markdown 安全预览/编辑、SQL 编辑器/运行/结果表/图表/结果上图/快照标记。
 * Notebook cell: safe Markdown preview/edit, SQL editor/run/results/chart/mount-to-map/snapshot badge.
 */
import type { JSX } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FeatureCollection } from 'geojson'
import type { DocCachedResult, DocChartSpec, NotebookSqlCell } from '../../studio-docs/index.js'
import type { StudioJsonValue, StudioQueryColumn, StudioT } from './types.js'
import type { CellRuntime } from './tabs.js'
import { detectSpatialColumns } from './sql-utils.js'
import { SqlEditor } from './SqlEditor.js'
import { ResultGrid } from './ResultGrid.js'
import { MarkdownView } from './markdown-react.js'
import { loadDashChunk } from './lazy-dash.js'
import styles from './sql-studio.module.css'

export interface CellResultData {
  columns: StudioQueryColumn[]
  rows: StudioJsonValue[][]
  rowCount: number
  elapsedMs: number
  truncated?: boolean
  truncatedReason?: 'maxRows' | 'byteLimit'
  source: 'live' | 'snapshot'
}

export function cellResultData(rt?: CellRuntime): CellResultData | null {
  if (rt?.result) {
    return {
      columns: rt.result.columns ?? [],
      rows: rt.result.rows ?? [],
      rowCount: rt.result.rowCount ?? rt.result.rows?.length ?? 0,
      elapsedMs: rt.result.elapsedMs ?? 0,
      truncated: rt.result.truncated,
      truncatedReason: rt.result.truncatedReason,
      source: 'live',
    }
  }
  const snap = rt?.snapshot
  if (snap) return cachedToData(snap)
  return null
}

export function cachedToData(snap: DocCachedResult): CellResultData {
  return {
    columns: snap.columns.map((c) => ({ ...c })) as StudioQueryColumn[],
    rows: snap.rows as StudioJsonValue[][],
    rowCount: snap.rowCount ?? snap.rows.length,
    elapsedMs: snap.elapsedMs ?? 0,
    truncated: snap.truncated,
    truncatedReason: snap.truncatedReason,
    source: 'snapshot',
  }
}

type ChartFigureComp = (props: {
  columns: StudioQueryColumn[]
  rows: StudioJsonValue[][]
  kind: 'bar' | 'line' | 'scatter' | 'pie'
  xField?: string
  yField?: string
  height?: number
  emptyText?: string
  ariaLabel?: string
}) => JSX.Element

let chartFigureCache: ChartFigureComp | null = null

const CHART_KINDS: Array<'bar' | 'line' | 'scatter' | 'pie'> = ['bar', 'line', 'scatter', 'pie']

export interface NotebookCellProps {
  cell: NotebookSqlCell | { id: string; type: 'markdown'; source: string }
  cellIndex: number
  sqlIndex: number
  total: number
  t: StudioT
  runtime?: CellRuntime
  active: boolean
  onSelect: () => void
  onSourceChange: (source: string) => void
  onUpdateCell: (patch: Partial<Pick<NotebookSqlCell, 'title' | 'chart' | 'cacheResult' | 'maxRows'>>) => void
  onRun: () => void
  onStop?: () => void
  canSingleStop?: boolean
  onMoveUp: () => void
  onMoveDown: () => void
  onDelete: () => void
  onHighlightGeo: (fc: FeatureCollection | null) => void
  onMountToMap: (cell: NotebookSqlCell, data: CellResultData) => void
  mounting?: boolean
}

export function NotebookCell({
  cell,
  cellIndex,
  sqlIndex,
  total,
  t,
  runtime,
  active,
  onSelect,
  onSourceChange,
  onUpdateCell,
  onRun,
  onStop,
  canSingleStop,
  onMoveUp,
  onMoveDown,
  onDelete,
  onHighlightGeo,
  onMountToMap,
  mounting,
}: NotebookCellProps): JSX.Element {
  const cardRef = useRef<HTMLDivElement | null>(null)
  const [mdEditing, setMdEditing] = useState(false)
  const [mdDraft, setMdDraft] = useState(cell.type === 'markdown' ? cell.source : '')
  const [mdPreview, setMdPreview] = useState(cell.type === 'markdown' ? cell.source : '')
  const mdTextareaRef = useRef<HTMLTextAreaElement | null>(null)
  const [chartOpen, setChartOpen] = useState(false)
  const [chartFigure, setChartFigure] = useState<ChartFigureComp | null>(chartFigureCache)
  const [chartLoadError, setChartLoadError] = useState<string | null>(null)

  const data = useMemo(() => (cell.type === 'sql' ? cellResultData(runtime) : null), [cell.type, runtime])
  const columns = data?.columns ?? []
  const spatial = useMemo(() => detectSpatialColumns(columns), [columns])
  const hasSpatial = spatial.geometryIdx >= 0 || (spatial.lonIdx >= 0 && spatial.latIdx >= 0)
  const sqlCell = cell.type === 'sql' ? cell : null
  const chart = sqlCell?.chart ?? null
  const status = runtime?.status ?? 'idle'
  const running = status === 'running' || status === 'queued'

  // Markdown 编辑：300ms 防抖安全预览
  useEffect(() => {
    if (!mdEditing) return
    const timer = window.setTimeout(() => setMdPreview(mdDraft), 300)
    return () => window.clearTimeout(timer)
  }, [mdDraft, mdEditing])

  // 自动增高 textarea
  useEffect(() => {
    const ta = mdTextareaRef.current
    if (!ta || !mdEditing) return
    ta.style.height = 'auto'
    ta.style.height = `${Math.min(480, Math.max(96, ta.scrollHeight + 2))}px`
  }, [mdDraft, mdEditing])

  const commitMd = useCallback(() => {
    setMdEditing(false)
    if (cell.type === 'markdown' && mdDraft !== cell.source) onSourceChange(mdDraft)
  }, [cell, mdDraft, onSourceChange])

  // 点击单元格外部结束 Markdown 编辑
  useEffect(() => {
    if (!mdEditing) return
    const onDown = (ev: MouseEvent): void => {
      const el = cardRef.current
      if (el && ev.target instanceof Node && !el.contains(ev.target)) commitMd()
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [mdEditing, commitMd])

  // 惰性加载 ChartFigure
  useEffect(() => {
    if (!chart || chartFigure) return
    let alive = true
    void loadDashChunk()
      .then((mod) => {
        if (!alive) return
        const comp = (mod.ChartFigure ?? (mod.default as Record<string, unknown> | undefined)?.ChartFigure) as ChartFigureComp | undefined
        if (typeof comp === 'function' || (comp && typeof comp === 'object')) {
          chartFigureCache = comp
          setChartFigure(() => comp)
        }
      })
      .catch((err: unknown) => {
        if (alive) setChartLoadError(err instanceof Error ? err.message : String(err))
      })
    return () => { alive = false }
  }, [chart, chartFigure])

  const openChartConfig = (): void => {
    setChartOpen((v) => !v)
  }

  const patchChart = (patch: Partial<DocChartSpec>): void => {
    if (!sqlCell) return
    const base: DocChartSpec = {
      kind: chart?.kind ?? 'bar',
      xField: chart?.xField ?? '',
      yField: chart?.yField ?? '',
    }
    const next = { ...base, ...patch }
    const cleaned: DocChartSpec = {
      kind: next.kind,
      ...(next.xField ? { xField: next.xField } : {}),
      ...(next.yField ? { yField: next.yField } : {}),
    }
    onUpdateCell({ chart: cleaned })
  }

  const chartFieldValid = (): boolean => {
    if (!chart || !data) return false
    if (!chart.xField || !chart.yField) return false
    const names = new Set(data.columns.map((c) => c.name))
    return names.has(chart.xField) && names.has(chart.yField)
  }

  if (cell.type === 'markdown') {
    return (
      <div
        ref={cardRef}
        className={`${styles.nbCell} ${styles.nbCellMd} ${active ? styles.nbCellActive : ''}`}
        data-notebook-cell={cell.id}
        data-cell-type="markdown"
        onMouseDown={onSelect}
      >
        <div className={styles.cellHeader}>
          <span className={styles.cellTypeBadge}>MD</span>
          <span className={styles.cellIndex}>#{cellIndex + 1}</span>
          <span className={styles.statusSpacer} />
          <div className={styles.cellActions}>
            <button
              type="button"
              className={styles.cellActionBtn}
              onClick={() => {
                if (mdEditing) commitMd()
                else { setMdDraft(cell.source); setMdPreview(cell.source); setMdEditing(true) }
              }}
              data-md-edit=""
            >
              {mdEditing ? `✓ ${t('studio.nbDone')}` : `✎ ${t('studio.nbEdit')}`}
            </button>
            <button type="button" className={styles.cellActionBtn} onClick={onMoveUp} disabled={cellIndex === 0} title={t('studio.nbMoveUp')}>↑</button>
            <button type="button" className={styles.cellActionBtn} onClick={onMoveDown} disabled={cellIndex === total - 1} title={t('studio.nbMoveDown')}>↓</button>
            <button type="button" className={`${styles.cellActionBtn} ${styles.cellActionDanger}`} onClick={onDelete} title={t('studio.nbDeleteCell')}>🗑</button>
          </div>
        </div>
        {mdEditing ? (
          <div className={styles.mdEditorSplit}>
            <textarea
              ref={mdTextareaRef}
              className={styles.mdEditor}
              value={mdDraft}
              onChange={(e) => setMdDraft(e.target.value)}
              placeholder={t('studio.nbMarkdownPh')}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault()
                  commitMd()
                } else if (e.key === 'Tab') {
                  e.preventDefault()
                  const ta = e.currentTarget
                  const start = ta.selectionStart
                  const end = ta.selectionEnd
                  const next = `${mdDraft.slice(0, start)}  ${mdDraft.slice(end)}`
                  setMdDraft(next)
                  window.requestAnimationFrame(() => {
                    ta.selectionStart = ta.selectionEnd = start + 2
                  })
                }
              }}
              data-md-textarea=""
            />
            <div className={styles.mdEditorPreview}>
              <MarkdownView source={mdPreview} className={styles.mdView} />
            </div>
          </div>
        ) : (
          <div className={styles.mdPreviewBox} onDoubleClick={() => { setMdDraft(cell.source); setMdPreview(cell.source); setMdEditing(true) }}>
            {cell.source.trim() ? (
              <MarkdownView source={cell.source} className={styles.mdView} />
            ) : (
              <div className={styles.mdPlaceholder}>{t('studio.nbMarkdownPh')}</div>
            )}
          </div>
        )}
      </div>
    )
  }

  if (!sqlCell) return <></>
  const dataCard = data
  const showSnapshotBadge = Boolean(dataCard && dataCard.source === 'snapshot' && !runtime?.result)
  const lines = sqlCell.source.split('\n').length
  const editorHeight = Math.min(360, Math.max(64, lines * 20 + 18))

  return (
    <div
      ref={cardRef}
      className={`${styles.nbCell} ${styles.nbCellSql} ${active ? styles.nbCellActive : ''} ${status === 'error' ? styles.nbCellError : ''} ${running ? styles.nbCellRunning : ''}`}
      data-notebook-cell={cell.id}
      data-cell-type="sql"
      onMouseDown={onSelect}
    >
      <div className={styles.cellHeader}>
        <span className={styles.cellTypeBadge}>SQL</span>
        <span className={styles.cellIndex}>{sqlIndex}</span>
        <input
          className={styles.cellTitleInput}
          value={sqlCell.title ?? ''}
          placeholder={`SQL ${sqlIndex}`}
          onChange={(e) => onUpdateCell({ title: e.target.value || undefined })}
          data-cell-title=""
        />
        <span className={styles.statusSpacer} />
        <div className={styles.cellActions}>
          <button
            type="button"
            className={`${styles.cellActionBtn} ${chartOpen ? styles.cellActionActive : ''}`}
            onClick={openChartConfig}
            title={t('studio.nbChartConfig')}
            data-cell-chart-btn=""
          >
            📊
          </button>
          <button type="button" className={styles.cellActionBtn} onClick={onMoveUp} disabled={cellIndex === 0} title={t('studio.nbMoveUp')}>↑</button>
          <button type="button" className={styles.cellActionBtn} onClick={onMoveDown} disabled={cellIndex === total - 1} title={t('studio.nbMoveDown')}>↓</button>
          <button type="button" className={`${styles.cellActionBtn} ${styles.cellActionDanger}`} onClick={onDelete} title={t('studio.nbDeleteCell')}>🗑</button>
        </div>
      </div>
      <div className={styles.cellSqlRow}>
        <button
          type="button"
          className={styles.cellRunBtn}
          onClick={() => {
            if (running && canSingleStop && onStop) onStop()
            else onRun()
          }}
          disabled={running && !canSingleStop}
          title={running && canSingleStop ? t('studio.nbStopHint') : t('studio.nbRunCellHint')}
          data-cell-run=""
        >
          {running ? (canSingleStop ? '■' : '…') : '▷'}
        </button>
        <div className={styles.cellSqlEditor}>
          <SqlEditor
            value={sqlCell.source}
            onChange={onSourceChange}
            onRun={onRun}
            placeholder={t('studio.nbSqlPh')}
            language="sql"
            height={editorHeight}
            ariaLabel={`SQL ${sqlIndex}`}
          />
        </div>
      </div>
      {chartOpen && (
        <div className={styles.cellChartConfig} data-chart-config="">
          {!dataCard ? (
            <span className={styles.cellChartHint}>{t('studio.nbChartNeedRun')}</span>
          ) : (
            <>
              <label className={styles.cellChartField}>
                <span>{t('studio.nbChartType')}</span>
                <select
                  className={styles.cellSelect}
                  value={chart?.kind ?? 'bar'}
                  onChange={(e) => patchChart({ kind: e.target.value as DocChartSpec['kind'] })}
                  data-chart-kind=""
                >
                  {CHART_KINDS.map((k) => (
                    <option key={k} value={k}>{t(`studio.chartType${k === 'bar' ? 'Bar' : k === 'line' ? 'Line' : k === 'scatter' ? 'Scatter' : 'Pie'}`)}</option>
                  ))}
                </select>
              </label>
              <label className={styles.cellChartField}>
                <span>{t('studio.nbChartX')}</span>
                <select
                  className={styles.cellSelect}
                  value={chart?.xField ?? ''}
                  onChange={(e) => patchChart({ xField: e.target.value })}
                  data-chart-x=""
                >
                  <option value="">—</option>
                  {dataCard.columns.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
                </select>
              </label>
              <label className={styles.cellChartField}>
                <span>{t('studio.nbChartY')}</span>
                <select
                  className={styles.cellSelect}
                  value={chart?.yField ?? ''}
                  onChange={(e) => patchChart({ yField: e.target.value })}
                  data-chart-y=""
                >
                  <option value="">—</option>
                  {dataCard.columns.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
                </select>
              </label>
            </>
          )}
        </div>
      )}
      <div className={styles.cellResultArea}>
        {runtime?.status === 'queued' && <div className={styles.cellStatusLine}>{t('studio.nbQueued')}</div>}
        {runtime?.status === 'running' && <div className={styles.cellStatusLine}>{t('studio.nbRunningCell')}</div>}
        {runtime?.status === 'cancelled' && <div className={styles.cellStatusLine}>{t('studio.nbCancelled')}</div>}
        {runtime?.status === 'error' && runtime.error && (
          <div className={styles.cellErrorBox} data-cell-error="">
            <span className={styles.cellErrorCode}>{runtime.error.code || 'ERROR'}</span>
            <span>{runtime.error.message}</span>
          </div>
        )}
        {!runtime && <div className={styles.cellStatusLine}>{t('studio.nbNotRun')}</div>}
        {runtime && runtime.status !== 'error' && runtime.status !== 'queued' && runtime.status !== 'running' && !dataCard && (
          <div className={styles.cellStatusLine}>{runtime.status === 'cancelled' ? t('studio.nbCancelled') : t('studio.nbNotRun')}</div>
        )}
        {dataCard && runtime?.status !== 'error' && (
          <>
            <div className={styles.cellMetaLine}>
              <span>
                {dataCard.rowCount} {t('studio.rowsUnit')} · {Math.round(dataCard.elapsedMs)}ms
                {dataCard.truncated ? ` · ${dataCard.truncatedReason === 'byteLimit' ? t('studio.statusTruncatedBytes') : t('studio.statusTruncatedRows')}` : ''}
              </span>
              {showSnapshotBadge && <span className={styles.cellBadgeSnapshot}>{t('studio.nbSnapshotBadge')}</span>}
              {runtime?.stale && <span className={styles.cellBadgeStale}>{t('studio.nbStaleResult')}</span>}
            </div>
            {chart && (
              <div className={styles.cellChartWrap} data-cell-chart="">
                {!chartFieldValid() ? (
                  <div className={styles.cellChartHint}>{t('studio.nbChartFieldMissing')}</div>
                ) : chartFigure ? (
                  <ChartFigureComponent
                    comp={chartFigure}
                    columns={dataCard.columns}
                    rows={dataCard.rows}
                    kind={chart.kind}
                    xField={chart.xField}
                    yField={chart.yField}
                    emptyText={t('studio.chartEmpty')}
                  />
                ) : chartLoadError ? (
                  <div className={styles.cellChartHint}>{chartLoadError}</div>
                ) : (
                  <div className={styles.cellChartHint}>…</div>
                )}
              </div>
            )}
            {dataCard.rows.length > 0 && (
              <div className={styles.cellTableWrap}>
                <ResultGrid
                  columns={dataCard.columns}
                  rows={dataCard.rows}
                  t={t}
                  compact
                  onHighlightRow={(fc) => onHighlightGeo(fc)}
                />
              </div>
            )}
          </>
        )}
        <div className={styles.cellFooter}>
          <label className={styles.cellCheck} title={t('studio.nbCacheResult')}>
            <input
              type="checkbox"
              checked={Boolean(sqlCell.cacheResult)}
              onChange={(e) => onUpdateCell({ cacheResult: e.target.checked || undefined })}
              data-cell-cache=""
            />
            <span>{t('studio.nbCacheResult')}</span>
          </label>
          <span className={styles.statusSpacer} />
          <button
            type="button"
            className={styles.miniBtn}
            onClick={() => { if (dataCard) onMountToMap(sqlCell, dataCard) }}
            disabled={!dataCard || !hasSpatial || Boolean(mounting)}
            title={hasSpatial ? t('studio.nbMountToMap') : t('studio.nbNoGeometry')}
            data-cell-mount=""
          >
            🗺 {mounting ? t('studio.mountingToMap') : t('studio.nbMountToMap')}
          </button>
        </div>
      </div>
    </div>
  )
}

function ChartFigureComponent({ comp, ...props }: {
  comp: ChartFigureComp
  columns: StudioQueryColumn[]
  rows: StudioJsonValue[][]
  kind: 'bar' | 'line' | 'scatter' | 'pie'
  xField?: string
  yField?: string
  emptyText?: string
}): JSX.Element {
  return comp(props)
}
