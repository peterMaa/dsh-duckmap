/**
 * 看板卡片新增/编辑对话框：类型/标题/宽度/高度、SQL 测试运行、KPI/图表/表格/Markdown 专属字段与实时预览。
 * Dashboard card add/edit dialog with test-run, field pickers and live Markdown preview.
 */
import type { JSX } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  DASH_FORMAT,
  DOC_SCHEMA_VERSION,
  validateDashboardDoc,
  type DashboardCard,
  type DocCachedResult,
  type DocChartSpec,
  type DocResultColumn,
} from '../../studio-docs/index.js'
import type { StudioQueryResponse, StudioT, StudioViewport } from './types.js'
import { studioApi, StudioApiError } from './api.js'
import { getStudioRuntime } from './runtime.js'
import { isStudioCancelledError } from './query-queue.js'
import { SqlEditor } from './SqlEditor.js'
import { MarkdownView } from './markdown-react.js'
import styles from './sql-studio.module.css'

export type CardType = DashboardCard['type']

export interface DashboardCardDialogProps {
  t: StudioT
  tabId: number
  sessionId?: string
  card: DashboardCard | null
  initialType?: CardType
  existingResult?: StudioQueryResponse | DocCachedResult | null
  getViewport?: () => StudioViewport | undefined
  onCancel: () => void
  onSave: (card: DashboardCard) => void
  onDelete?: (card: DashboardCard) => void
  onTypeChange?: (type: CardType) => void
}

const CARD_TYPES: CardType[] = ['kpi', 'chart', 'table', 'markdown']
const CHART_KINDS: Array<DocChartSpec['kind']> = ['bar', 'line', 'scatter', 'pie']

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function isCancelLike(err: unknown): boolean {
  if (isStudioCancelledError(err)) return true
  if (!err || typeof err !== 'object') return false
  const e = err as { code?: unknown; status?: unknown; name?: unknown }
  return e.code === 'QUERY_CANCELLED' || e.code === 'ABORTED' || e.status === 499 || e.name === 'AbortError'
}

function clampIntStr(raw: string, min: number, max: number): number | undefined {
  const n = Number(raw)
  if (!Number.isFinite(n) || raw.trim() === '') return undefined
  return Math.max(min, Math.min(max, Math.round(n)))
}

function newCardId(): string {
  return `k_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

export function DashboardCardDialog({
  t,
  tabId,
  sessionId,
  card,
  initialType,
  existingResult,
  getViewport,
  onCancel,
  onSave,
  onDelete,
  onTypeChange,
}: DashboardCardDialogProps): JSX.Element {
  const lang = t('meta.lang')
  const type: CardType = card?.type ?? initialType ?? 'kpi'
  const isNew = !card
  const [title, setTitle] = useState(card?.title ?? '')
  const [w, setW] = useState(card?.layout.w ?? (type === 'markdown' ? 12 : 6))
  const [h, setH] = useState<string>(card?.layout.h !== undefined ? String(card.layout.h) : '')
  const [sql, setSql] = useState(card && card.type !== 'markdown' ? card.sql : '')
  const [maxRows, setMaxRows] = useState(
    card && card.type !== 'markdown' && card.maxRows !== undefined ? String(card.maxRows) : '',
  )
  const [valueField, setValueField] = useState(card?.type === 'kpi' ? card.valueField ?? '' : '')
  const [subtitleField, setSubtitleField] = useState(card?.type === 'kpi' ? card.subtitleField ?? '' : '')
  const [decimals, setDecimals] = useState(card?.type === 'kpi' && card.format?.decimals !== undefined ? String(card.format.decimals) : '')
  const [prefix, setPrefix] = useState(card?.type === 'kpi' ? card.format?.prefix ?? '' : '')
  const [suffix, setSuffix] = useState(card?.type === 'kpi' ? card.format?.suffix ?? '' : '')
  const [compact, setCompact] = useState(card?.type === 'kpi' ? Boolean(card.format?.compact) : false)
  const [chartKind, setChartKind] = useState<DocChartSpec['kind']>(card?.type === 'chart' ? card.chart.kind : 'bar')
  const [xField, setXField] = useState(card?.type === 'chart' ? card.chart.xField : '')
  const [yField, setYField] = useState(card?.type === 'chart' ? card.chart.yField : '')
  const [allColumns, setAllColumns] = useState(card?.type === 'table' ? !card.columns : true)
  const [pickedColumns, setPickedColumns] = useState<string[]>(card?.type === 'table' ? card.columns ?? [] : [])
  const [pageSize, setPageSize] = useState(card?.type === 'table' && card.pageSize !== undefined ? String(card.pageSize) : '')
  const [geomHighlight, setGeomHighlight] = useState(card?.type === 'table' ? card.geometry?.highlight !== false : true)
  const [geomFit, setGeomFit] = useState(card?.type === 'table' ? card.geometry?.fit !== false : true)
  const [markdown, setMarkdown] = useState(card?.type === 'markdown' ? card.markdown : '')
  const [variant, setVariant] = useState<'note' | 'callout' | 'heading'>(card?.type === 'markdown' ? card.variant ?? 'note' : 'note')
  const [testResult, setTestResult] = useState<StudioQueryResponse | null>(null)
  const [testing, setTesting] = useState(false)
  const [testError, setTestError] = useState<string | null>(null)
  const [localError, setLocalError] = useState<string | null>(null)
  const [validationErrors, setValidationErrors] = useState<Array<{ path: string; message: string }>>([])
  const owner = `card-dialog:${tabId}:${card?.id ?? 'new'}`
  const ownerRef = useRef(owner)
  ownerRef.current = owner
  const mountedRef = useRef(true)
  const sessionKey = sessionId ?? 'default'

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      getStudioRuntime().queryQueue.cancelOwner(ownerRef.current)
    }
  }, [])

  // 已有卡片结果列作下拉来源
  const baseColumns = useMemo((): DocResultColumn[] => {
    if (testResult) return testResult.columns.map((c) => ({ name: c.name, type: c.type, isGeometry: c.isGeometry, isNumeric: c.isNumeric }))
    if (existingResult) return existingResult.columns.map((c) => ({ name: c.name, type: c.type, isGeometry: c.isGeometry, isNumeric: c.isNumeric }))
    return []
  }, [testResult, existingResult])

  const availableColumns = useMemo(() => {
    const names = baseColumns.map((c) => c.name)
    const extra = pickedColumns.filter((c) => !names.includes(c))
    return [...names, ...extra]
  }, [baseColumns, pickedColumns])

  const runTest = async (): Promise<void> => {
    if (testing) return
    const clean = sql.trim()
    if (!clean) {
      setLocalError(t('studio.dashCardNoSql'))
      return
    }
    setTesting(true)
    setTestError(null)
    setLocalError(null)
    try {
      const maxN = clampIntStr(maxRows, 1, type === 'kpi' ? 100 : 5000)
      const res = await getStudioRuntime().queryQueue.run({ sessionId: sessionKey, owner }, async (ctx) => {
        const vp = getViewport?.()
        return studioApi.query(
          sessionId,
          {
            sql: clean,
            ...(maxN !== undefined ? { maxRows: maxN } : {}),
            ...(vp ? { viewport: vp } : {}),
            clientQueryId: ctx.clientQueryId,
          },
          ctx.signal,
        )
      })
      if (!mountedRef.current) return
      setTestResult(res)
      setTestError(null)
    } catch (err) {
      if (!mountedRef.current) return
      if (isCancelLike(err)) {
        setTestError(t('studio.cancelled'))
      } else {
        const msg = err instanceof StudioApiError ? err.message : errText(err)
        setTestError(t('studio.dashCardTestFailed').replace('{msg}', msg))
      }
    } finally {
      if (mountedRef.current) setTesting(false)
    }
  }

  const toggleColumn = (name: string): void => {
    setPickedColumns((prev) => (prev.includes(name) ? prev.filter((x) => x !== name) : [...prev, name]))
  }

  const buildCard = (): DashboardCard | null => {
    const base = {
      id: card?.id ?? newCardId(),
      ...(title.trim() ? { title: title.trim().slice(0, 200) } : {}),
      layout: { w: Math.max(1, Math.min(12, Math.round(w))), ...(h ? { h: Math.max(1, Math.min(4, Number(h))) } : {}) },
    }
    if (type === 'markdown') {
      return { ...base, type: 'markdown', markdown, variant }
    }
    const cleanSql = sql.trim()
    if (!cleanSql) {
      setLocalError(t('studio.dashCardNoSql'))
      return null
    }
    const maxN = maxRows.trim() === '' ? undefined : clampIntStr(maxRows, 1, type === 'kpi' ? 100 : 5000)
    if (type === 'kpi') {
      const fmt: { decimals?: number; prefix?: string; suffix?: string; compact?: boolean } = {}
      if (decimals.trim() !== '') {
        const d = clampIntStr(decimals, 0, 6)
        if (d !== undefined) fmt.decimals = d
      }
      if (prefix.trim()) fmt.prefix = prefix.trim().slice(0, 16)
      if (suffix.trim()) fmt.suffix = suffix.trim().slice(0, 16)
      if (compact) fmt.compact = true
      return {
        ...base,
        type: 'kpi',
        sql: cleanSql,
        ...(valueField.trim() ? { valueField: valueField.trim().slice(0, 128) } : {}),
        ...(subtitleField.trim() ? { subtitleField: subtitleField.trim().slice(0, 128) } : {}),
        ...(Object.keys(fmt).length > 0 ? { format: fmt } : {}),
        ...(maxN !== undefined ? { maxRows: maxN } : {}),
      }
    }
    if (type === 'chart') {
      if (!xField.trim() || !yField.trim()) {
        setLocalError(t('studio.nbChartFieldMissing'))
        return null
      }
      return {
        ...base,
        type: 'chart',
        sql: cleanSql,
        chart: { kind: chartKind, xField: xField.trim().slice(0, 128), yField: yField.trim().slice(0, 128) },
        ...(maxN !== undefined ? { maxRows: maxN } : {}),
      }
    }
    const columns = allColumns ? undefined : pickedColumns.filter((c) => c.trim() !== '')
    const pSize = pageSize.trim() === '' ? undefined : clampIntStr(pageSize, 1, 500)
    return {
      ...base,
      type: 'table',
      sql: cleanSql,
      ...(columns && columns.length > 0 ? { columns } : {}),
      ...(pSize !== undefined ? { pageSize: pSize } : {}),
      ...(maxN !== undefined ? { maxRows: maxN } : {}),
      geometry: { highlight: geomHighlight, fit: geomFit },
    }
  }

  const handleSave = (): void => {
    setLocalError(null)
    setValidationErrors([])
    const built = buildCard()
    if (!built) return
    const now = new Date().toISOString()
    const check = validateDashboardDoc({
      format: DASH_FORMAT,
      schemaVersion: DOC_SCHEMA_VERSION,
      meta: { title: 'validation', createdAt: now, updatedAt: now },
      cards: [built],
    })
    if (!check.ok) {
      setValidationErrors(check.errors.map((e) => ({ path: e.path, message: e.message })))
      return
    }
    onSave(built)
  }

  const kindLabel = (k: DocChartSpec['kind']): string => {
    return k === 'bar' ? t('studio.chartTypeBar') : k === 'line' ? t('studio.chartTypeLine') : k === 'scatter' ? t('studio.chartTypeScatter') : t('studio.chartTypePie')
  }

  const typeLabel = (ct: CardType): string => {
    return ct === 'kpi' ? t('studio.dashAddKpi') : ct === 'chart' ? t('studio.dashAddChart') : ct === 'table' ? t('studio.dashAddTable') : t('studio.dashAddMarkdown')
  }

  const datalistId = `card-fields-${tabId}-${card?.id ?? 'new'}`

  return (
    <div className={styles.modalOverlay} onMouseDown={onCancel} role="presentation">
      <div
        className={`${styles.modalDialog} ${styles.modalDialogWide}`}
        onMouseDown={(e) => e.stopPropagation()}
        role="dialog"
        aria-label={isNew ? t('studio.dashAddCard') : t('studio.dashEditCard')}
        data-card-dialog=""
        data-card-type={type}
      >
        <div className={styles.modalHeader}>
          <span className={styles.modalTitle}>
            {isNew ? t('studio.dashAddCard') : t('studio.dashEditCard')} · {typeLabel(type)}
          </span>
          <button type="button" className={styles.studioIconBtn} onClick={onCancel} aria-label={t('studio.close')}>×</button>
        </div>
        <div className={`${styles.modalBody} ${styles.cardDialogBody}`}>
          <div className={styles.cardDialogGrid}>
            {isNew && (
              <div className={styles.formRow}>
                <span className={styles.formLabel}>{t('studio.dashCardType')}</span>
                <div className={styles.segBtns}>
                  {CARD_TYPES.map((ct) => (
                    <button
                      key={ct}
                      type="button"
                      className={`${styles.segBtn} ${ct === type ? styles.segBtnActive : ''}`}
                      onClick={() => onTypeChange?.(ct)}
                      data-card-type-btn={ct}
                    >
                      {typeLabel(ct)}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <label className={styles.formRow}>
              <span className={styles.formLabel}>{t('studio.dashCardTitle')}</span>
              <input
                className={styles.textInput}
                value={title}
                maxLength={200}
                placeholder={t('studio.dashCardTitlePh')}
                onChange={(e) => setTitle(e.target.value)}
                data-card-title-input=""
              />
            </label>
            <div className={styles.formTwoCols}>
              <label className={styles.formRow}>
                <span className={styles.formLabel}>{t('studio.dashCardWidth')}</span>
                <div className={styles.rangeRow}>
                  <input
                    type="range"
                    min={1}
                    max={12}
                    value={w}
                    onChange={(e) => setW(Number(e.target.value))}
                    data-card-width-range=""
                  />
                  <input
                    className={styles.numInput}
                    type="number"
                    min={1}
                    max={12}
                    value={w}
                    onChange={(e) => setW(clampIntStr(e.target.value, 1, 12) ?? 1)}
                    data-card-width=""
                  />
                  <span className={styles.formHint}>{t('studio.dashCardWidthHint')}</span>
                </div>
              </label>
              <label className={styles.formRow}>
                <span className={styles.formLabel}>{t('studio.dashCardHeight')}</span>
                <select className={styles.cellSelect} value={h} onChange={(e) => setH(e.target.value)} data-card-height="">
                  <option value="">—</option>
                  {[1, 2, 3, 4].map((n) => <option key={n} value={n}>{n}</option>)}
                </select>
              </label>
            </div>

            {type !== 'markdown' && (
              <>
                <div className={styles.formRow}>
                  <span className={styles.formLabel}>{t('studio.dashCardSql')}</span>
                  <SqlEditor
                    value={sql}
                    onChange={(v) => { setSql(v); setLocalError(null) }}
                    onRun={() => void runTest()}
                    placeholder={t('studio.dashCardSqlPh')}
                    language="sql"
                    height={180}
                    ariaLabel={t('studio.dashCardSql')}
                  />
                </div>
                <div className={styles.cardTestRow}>
                  <button type="button" className={styles.miniBtn} onClick={() => void runTest()} disabled={testing} data-card-test="inspect">
                    ▷ {testing ? t('studio.dashCardTesting') : t('studio.dashCardTestRun')}
                  </button>
                  {testResult && (
                    <span className={styles.cardTestMeta}>
                      {t('studio.dashCardTestResult').replace('{n}', String(testResult.rowCount ?? testResult.rows.length))}
                    </span>
                  )}
                  {!testResult && <span className={styles.cardTestMeta}>{t('studio.dashCardNoResult')}</span>}
                  <span className={styles.statusSpacer} />
                  <label className={styles.inlineSelectLabel}>
                    <span>{t('studio.dashCardMaxRows')}</span>
                    <input
                      className={styles.numInput}
                      type="number"
                      min={1}
                      max={type === 'kpi' ? 100 : 5000}
                      value={maxRows}
                      onChange={(e) => setMaxRows(e.target.value)}
                      data-card-maxrows=""
                    />
                  </label>
                </div>
                {testError && <div className={styles.formError}>{testError}</div>}
                {testResult && baseColumns.length > 0 && (
                  <div className={styles.cardTestCols}>
                    {baseColumns.map((c) => (
                      <span key={c.name} className={styles.fieldChip} title={c.type}>{c.name}</span>
                    ))}
                  </div>
                )}
                {testResult && testResult.rows.length > 0 && baseColumns.length > 0 && (
                  <div className={styles.cardTestPreview}>
                    <table className={styles.cardTestTable}>
                      <thead>
                        <tr>
                          {baseColumns.slice(0, 8).map((c) => <th key={c.name}>{c.name}</th>)}
                        </tr>
                      </thead>
                      <tbody>
                        {testResult.rows.slice(0, 5).map((row, ri) => (
                          <tr key={ri}>
                            {baseColumns.slice(0, 8).map((c, ci) => (
                              <td key={c.name}>{row[ci] === null || row[ci] === undefined ? 'NULL' : typeof row[ci] === 'object' ? JSON.stringify(row[ci]) : String(row[ci])}</td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <datalist id={datalistId}>
                  {availableColumns.map((c) => <option key={c} value={c} />)}
                </datalist>
              </>
            )}

            {type === 'kpi' && (
              <div className={styles.cardSection}>
                <div className={styles.cardSectionTitle}>KPI</div>
                <div className={styles.formTwoCols}>
                  <label className={styles.formRow}>
                    <span className={styles.formLabel}>{t('studio.dashCardValueField')}</span>
                    <input className={styles.textInput} list={datalistId} value={valueField} placeholder={t('studio.dashCardFieldPh')} onChange={(e) => setValueField(e.target.value)} data-kpi-value="" />
                  </label>
                  <label className={styles.formRow}>
                    <span className={styles.formLabel}>{t('studio.dashCardSubtitleField')}</span>
                    <input className={styles.textInput} list={datalistId} value={subtitleField} placeholder={t('studio.dashCardFieldPh')} onChange={(e) => setSubtitleField(e.target.value)} data-kpi-subtitle="" />
                  </label>
                </div>
                <div className={styles.formThreeCols}>
                  <label className={styles.formRow}>
                    <span className={styles.formLabel}>{t('studio.dashCardDecimalPlaces')}</span>
                    <input className={styles.numInput} type="number" min={0} max={6} value={decimals} placeholder="0-6" onChange={(e) => setDecimals(e.target.value)} data-kpi-decimals="" />
                  </label>
                  <label className={styles.formRow}>
                    <span className={styles.formLabel}>{t('studio.dashCardPrefix')}</span>
                    <input className={styles.textInput} value={prefix} maxLength={16} onChange={(e) => setPrefix(e.target.value)} data-kpi-prefix="" />
                  </label>
                  <label className={styles.formRow}>
                    <span className={styles.formLabel}>{t('studio.dashCardSuffix')}</span>
                    <input className={styles.textInput} value={suffix} maxLength={16} onChange={(e) => setSuffix(e.target.value)} data-kpi-suffix="" />
                  </label>
                </div>
                <label className={styles.cellCheck}>
                  <input type="checkbox" checked={compact} onChange={(e) => setCompact(e.target.checked)} data-kpi-compact="" />
                  <span>{t('studio.dashCardCompact')}</span>
                </label>
              </div>
            )}
            {type === 'chart' && (
              <div className={styles.cardSection}>
                <div className={styles.cardSectionTitle}>{t('studio.chartTab')}</div>
                <div className={styles.formThreeCols}>
                  <label className={styles.formRow}>
                    <span className={styles.formLabel}>{t('studio.dashCardKind')}</span>
                    <select className={styles.cellSelect} value={chartKind} onChange={(e) => setChartKind(e.target.value as DocChartSpec['kind'])} data-chart-kind-input="">
                      {CHART_KINDS.map((k) => <option key={k} value={k}>{kindLabel(k)}</option>)}
                    </select>
                  </label>
                  <label className={styles.formRow}>
                    <span className={styles.formLabel}>{t('studio.dashCardXField')}</span>
                    <input className={styles.textInput} list={datalistId} value={xField} placeholder={t('studio.dashCardFieldPh')} onChange={(e) => setXField(e.target.value)} data-chart-x-input="" />
                  </label>
                  <label className={styles.formRow}>
                    <span className={styles.formLabel}>{t('studio.dashCardYField')}</span>
                    <input className={styles.textInput} list={datalistId} value={yField} placeholder={t('studio.dashCardFieldPh')} onChange={(e) => setYField(e.target.value)} data-chart-y-input="" />
                  </label>
                </div>
              </div>
            )}
            {type === 'table' && (
              <div className={styles.cardSection}>
                <div className={styles.cardSectionTitle}>{t('studio.dashCardColumns')}</div>
                <div className={styles.formTwoCols}>
                  <label className={styles.cellCheck}>
                    <input type="radio" checked={allColumns} onChange={() => setAllColumns(true)} data-table-all-cols="" />
                    <span>{t('studio.dashCardColumnsAll')}</span>
                  </label>
                  <label className={styles.cellCheck}>
                    <input type="radio" checked={!allColumns} onChange={() => setAllColumns(false)} data-table-pick-cols="" />
                    <span>{t('studio.dashCardColumnsPick')}</span>
                  </label>
                </div>
                {!allColumns && (
                  availableColumns.length > 0 ? (
                    <div className={styles.colPickList}>
                      {availableColumns.map((c) => (
                        <label key={c} className={styles.cellCheck}>
                          <input type="checkbox" checked={pickedColumns.includes(c)} onChange={() => toggleColumn(c)} />
                          <span>{c}</span>
                        </label>
                      ))}
                    </div>
                  ) : (
                    <input
                      className={styles.textInput}
                      value={pickedColumns.join(',')}
                      placeholder="col1, col2"
                      onChange={(e) => setPickedColumns(e.target.value.split(',').map((s) => s.trim()).filter(Boolean))}
                    />
                  )
                )}
                <div className={styles.formTwoCols}>
                  <label className={styles.formRow}>
                    <span className={styles.formLabel}>{t('studio.dashCardPageSize')}</span>
                    <input className={styles.numInput} type="number" min={1} max={500} value={pageSize} placeholder="20" onChange={(e) => setPageSize(e.target.value)} data-table-page-size="" />
                  </label>
                  <div className={styles.formRow}>
                    <span className={styles.formLabel}>{t('studio.dashCardHighlightGeom')}</span>
                    <label className={styles.cellCheck}>
                      <input type="checkbox" checked={geomHighlight} onChange={(e) => setGeomHighlight(e.target.checked)} data-table-geom-highlight="" />
                      <span>{t('studio.dashCardHighlightGeom')}</span>
                    </label>
                    <label className={styles.cellCheck}>
                      <input type="checkbox" checked={geomFit} onChange={(e) => setGeomFit(e.target.checked)} data-table-geom-fit="" />
                      <span>{t('studio.dashCardFitGeom')}</span>
                    </label>
                  </div>
                </div>
              </div>
            )}
            {type === 'markdown' && (
              <>
                <div className={styles.formTwoCols}>
                  <label className={styles.formRow}>
                    <span className={styles.formLabel}>{t('studio.dashCardVariant')}</span>
                    <select className={styles.cellSelect} value={variant} onChange={(e) => setVariant(e.target.value as 'note' | 'callout' | 'heading')} data-md-variant="">
                      <option value="note">{lang === 'en' ? 'Note' : '注释'}</option>
                      <option value="callout">{lang === 'en' ? 'Callout' : '提示'}</option>
                      <option value="heading">{lang === 'en' ? 'Heading' : '标题'}</option>
                    </select>
                  </label>
                </div>
                <div className={styles.mdEditorSplit}>
                  <textarea
                    className={styles.mdEditor}
                    value={markdown}
                    placeholder={t('studio.dashCardMarkdownPh')}
                    onChange={(e) => setMarkdown(e.target.value)}
                    style={{ minHeight: 140, maxHeight: 320 }}
                    data-md-input=""
                  />
                  <div className={styles.mdEditorPreview}>
                    <MarkdownView source={markdown} className={styles.mdView} />
                  </div>
                </div>
              </>
            )}
            {localError && <div className={styles.formError}>{localError}</div>}
            {validationErrors.length > 0 && (
              <div className={styles.formError}>
                <strong>{t('studio.docInvalidTitle')}</strong>
                <ul>
                  {validationErrors.map((e, i) => <li key={i}>{e.path}: {e.message}</li>)}
                </ul>
              </div>
            )}
            {isNew && type === 'markdown' && (
              <div className={styles.formHint}>{t('studio.dashCardMarkdown')}</div>
            )}
          </div>
          <div className={styles.modalActions}>
            <button type="button" className={styles.primaryBtn} onClick={handleSave} data-card-save="">
              {t('studio.dashCardSave')}
            </button>
            <button type="button" className={styles.secondaryBtn} onClick={onCancel}>
              {t('studio.cancel')}
            </button>
            {!isNew && card && onDelete && (
              <button
                type="button"
                className={`${styles.secondaryBtn} ${styles.dangerBtn}`}
                onClick={() => onDelete(card)}
                data-card-delete=""
              >
                {t('studio.dashCardDelete')}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
