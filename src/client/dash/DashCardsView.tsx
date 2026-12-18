/**
 * 看板卡片纯展示层（12 栏响应式网格）：KPI / 图表 / 表格 / Markdown；Studio 与停靠面板共用。
 * Presentational dashboard card grid (12-column responsive): KPI / chart / table / Markdown shared by Studio and dock pane.
 */
import type { CSSProperties, JSX } from 'react'
import { useMemo, useState } from 'react'
import type { Feature, FeatureCollection, Geometry } from 'geojson'
import {
  formatKpiValue,
  type DashboardCard,
  type DashboardFile,
  type DocCachedResult,
  type DocResultColumn,
} from '../../studio-docs/index.js'
import type { WebgisT } from '../webgis-i18n.js'
import { MarkdownView } from '../sql-studio/markdown-react.js'
import { ChartFigure } from './ChartFigure.js'
import styles from './dash.module.css'

export type DashCardAction = 'refresh' | 'edit' | 'delete' | 'retry'

export type DashViewResult = {
  columns: DocResultColumn[]
  rows: unknown[][]
  rowCount: number
  truncated?: boolean
  truncatedReason?: 'maxRows' | 'byteLimit'
  elapsedMs?: number
  ranAt?: number | string
}

export interface DashCardRuntimeView {
  status: 'idle' | 'queued' | 'running' | 'success' | 'error' | 'cancelled'
  result?: DashViewResult
  snapshot?: DocCachedResult
  error?: { code?: string; message: string }
  ranAt?: number
  stale?: boolean
  fromSnapshot?: boolean
}

export interface DashCardsViewProps {
  doc: DashboardFile
  results?: Record<string, DashCardRuntimeView | undefined>
  cardStates?: Record<string, DashCardRuntimeView | undefined>
  t: WebgisT
  compact?: boolean
  editable?: boolean
  selectedCardId?: string | null
  onSelectCard?: (cardId: string) => void
  onCardAction?: (action: DashCardAction, card: DashboardCard) => void
  onCardRefresh?: (cardId: string) => void
  onCardEdit?: (card: DashboardCard) => void
  onCardDelete?: (card: DashboardCard) => void
  onCardRetry?: (cardId: string) => void
  onHighlightRow?: (cardId: string, geojson: FeatureCollection | null, card: DashboardCard) => void
}

const GEOMETRY_NAME_RE = /^(geom|geometry|the_geom|geojson|shape|wkb_geometry)$/i
const LON_NAME_RE = /^(lon|lng|long|longitude|x|经度)$/i
const LAT_NAME_RE = /^(lat|latitude|y|纬度)$/i

function isGeometryCol(c: DocResultColumn): boolean {
  return !!c.isGeometry || /^GEOMETRY/i.test((c.type ?? '').trim())
}

function toNum(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  return null
}

function displayCell(v: unknown, nullText: string): string {
  if (v === null || v === undefined) return nullText
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  try {
    return JSON.stringify(v) ?? String(v)
  } catch {
    return String(v)
  }
}

function parseGeomValue(v: unknown): Geometry | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'object' && !Array.isArray(v) && typeof (v as { type?: unknown }).type === 'string') {
    return v as Geometry
  }
  if (typeof v === 'string') {
    const s = v.trim()
    if (s.startsWith('{')) {
      try {
        const parsed = JSON.parse(s) as unknown
        if (parsed && typeof parsed === 'object' && typeof (parsed as { type?: unknown }).type === 'string') {
          return parsed as Geometry
        }
      } catch {
        return null
      }
    }
  }
  return null
}

interface SpatialInfo {
  geomIdx: number
  lonIdx: number
  latIdx: number
}

function detectGeom(columns: DocResultColumn[]): SpatialInfo {
  let geomIdx = columns.findIndex(isGeometryCol)
  if (geomIdx < 0) geomIdx = columns.findIndex((c) => GEOMETRY_NAME_RE.test((c.name ?? '').trim()))
  let lonIdx = -1
  let latIdx = -1
  for (let i = 0; i < columns.length; i++) {
    const n = (columns[i]?.name ?? '').trim()
    if (lonIdx < 0 && LON_NAME_RE.test(n)) lonIdx = i
    if (latIdx < 0 && LAT_NAME_RE.test(n)) latIdx = i
  }
  return { geomIdx, lonIdx, latIdx }
}

function rowToGeoJson(columns: DocResultColumn[], row: unknown[], sp: SpatialInfo): FeatureCollection | null {
  const hasGeom = sp.geomIdx >= 0
  const hasLonLat = sp.lonIdx >= 0 && sp.latIdx >= 0
  if (!hasGeom && !hasLonLat) return null
  const properties: Record<string, unknown> = {}
  for (let c = 0; c < columns.length; c++) {
    if (hasGeom && c === sp.geomIdx) continue
    properties[columns[c]!.name] = row[c] ?? null
  }
  let geometry: Geometry | null = null
  if (hasGeom) {
    geometry = parseGeomValue(row[sp.geomIdx])
  } else {
    const lon = toNum(row[sp.lonIdx])
    const lat = toNum(row[sp.latIdx])
    if (lon !== null && lat !== null && lon >= -180 && lon <= 180 && lat >= -90 && lat <= 90) {
      geometry = { type: 'Point', coordinates: [lon, lat] }
    }
  }
  if (!geometry) return null
  const feature: Feature = { type: 'Feature', properties, geometry }
  return { type: 'FeatureCollection', features: [feature] }
}

function resolveCardResult(
  doc: DashboardFile,
  cardId: string,
  state: DashCardRuntimeView | undefined,
): { res: DashViewResult; source: 'live' | 'snapshot' } | null {
  if (state?.status === 'error') return null
  if (state?.result) return { res: state.result, source: 'live' }
  const snap = state?.snapshot ?? doc.snapshot?.cards[cardId]
  if (snap) return { res: snap, source: 'snapshot' }
  return null
}

function defaultCardTitle(card: DashboardCard, t: WebgisT): string {
  if (card.title) return card.title
  if (card.type === 'markdown') return ''
  if (card.type === 'kpi') return 'KPI'
  if (card.type === 'chart') return t('studio.chartTab')
  return t('studio.resultTab')
}

export function DashCardsView(props: DashCardsViewProps): JSX.Element {
  const {
    doc,
    results,
    cardStates,
    t,
    compact = false,
    editable = false,
    selectedCardId,
    onSelectCard,
    onCardAction,
    onCardRefresh,
    onCardEdit,
    onCardDelete,
    onCardRetry,
    onHighlightRow,
  } = props

  const merged = cardStates ?? results ?? {}

  const emit = (action: DashCardAction, card: DashboardCard): void => {
    onCardAction?.(action, card)
    if (action === 'refresh') onCardRefresh?.(card.id)
    else if (action === 'edit') onCardEdit?.(card)
    else if (action === 'delete') onCardDelete?.(card)
    else if (action === 'retry') onCardRetry?.(card.id)
  }

  if (doc.cards.length === 0) {
    return <div className={styles.dashEmpty}>{t('studio.dashEmpty')}</div>
  }

  const lang = (() => {
    try {
      return t('meta.lang') === 'en' ? 'en' : 'zh'
    } catch {
      return 'zh'
    }
  })()
  const locale = lang === 'en' ? 'en-US' : 'zh-CN'
  const nullText = t('studio.nullValue')

  return (
    <div className={`${styles.dashGrid} ${compact ? styles.dashGridCompact : ''}`} data-dash-cards="">
      {doc.cards.map((card) => {
        const state = merged[card.id]
        const title = defaultCardTitle(card, t)
        const w = Math.max(1, Math.min(12, card.layout.w))
        const lh = card.layout.h
        const cardStyle: CSSProperties = {
          gridColumn: `span ${w}`,
          ...(lh ? { minHeight: `${lh * 150}px` } : {}),
        }
        const resolved = resolveCardResult(doc, card.id, state)
        const busy = state?.status === 'queued' || state?.status === 'running'
        const errored = state?.status === 'error'
        const canRefresh = Boolean(onCardAction || onCardRefresh)
        const showEditDelete = editable || Boolean(onCardEdit || onCardDelete)
        const cardClass = [
          styles.dashCard,
          card.type === 'kpi' ? styles.dashCardKpi : '',
          card.type === 'chart' ? styles.dashCardChart : '',
          card.type === 'table' ? styles.dashCardTable : '',
          card.type === 'markdown' ? styles.dashCardMarkdown : '',
          card.type === 'markdown' && card.variant === 'callout' ? styles.dashVariantCallout : '',
          card.type === 'markdown' && card.variant === 'heading' ? styles.dashVariantHeading : '',
          selectedCardId === card.id ? styles.dashCardSelected : '',
          compact ? styles.dashCardCompact : '',
        ].filter(Boolean).join(' ')
        return (
          <section
            key={card.id}
            className={cardClass}
            style={cardStyle}
            data-dash-card={card.id}
            data-card-type={card.type}
            onClick={onSelectCard ? () => onSelectCard(card.id) : undefined}
          >
            {card.type !== 'markdown' || title ? (
              <header className={styles.dashCardHeader}>
                <h3 className={styles.dashCardTitle}>{title}</h3>
                <div className={styles.dashCardStatus}>
                  {busy && (
                    <span className={styles.dashBadge}>
                      {state?.status === 'queued' ? t('studio.nbQueued') : t('studio.nbRunningCell')}
                    </span>
                  )}
                  {state?.stale && <span className={styles.dashBadge}>{t('studio.nbStaleResult')}</span>}
                  {resolved?.source === 'snapshot' && !busy && (
                    <span className={`${styles.dashBadge} ${styles.dashBadgeSnapshot}`}>{t('studio.dashSnapshotBadge')}</span>
                  )}
                </div>
                <div className={styles.dashCardActions}>
                  {card.type !== 'markdown' && canRefresh && (
                    <button
                      type="button"
                      className={styles.dashCardBtn}
                      title={t('studio.dashRefreshCard')}
                      aria-label={t('studio.dashRefreshCard')}
                      onClick={(e) => {
                        e.stopPropagation()
                        emit('refresh', card)
                      }}
                    >
                      ↻
                    </button>
                  )}
                  {showEditDelete && (
                    <>
                      <button
                        type="button"
                        className={styles.dashCardBtn}
                        title={t('studio.dashEditCard')}
                        aria-label={t('studio.dashEditCard')}
                        onClick={(e) => {
                          e.stopPropagation()
                          emit('edit', card)
                        }}
                      >
                        ✎
                      </button>
                      <button
                        type="button"
                        className={`${styles.dashCardBtn} ${styles.dashCardBtnDanger}`}
                        title={t('studio.dashDeleteCard')}
                        aria-label={t('studio.dashDeleteCard')}
                        onClick={(e) => {
                          e.stopPropagation()
                          emit('delete', card)
                        }}
                      >
                        🗑
                      </button>
                    </>
                  )}
                </div>
              </header>
            ) : null}

            {card.type === 'markdown' ? (
              <div className={styles.dashMarkdownBody}>
                <MarkdownView source={card.markdown} />
              </div>
            ) : errored ? (
              <div className={styles.dashCardError} role="alert">
                <span>
                  {(state?.error?.code ? `${state.error.code}: ` : '') + (state?.error?.message ?? t('studio.dashRefreshFailed'))}
                </span>
                <button
                  type="button"
                  className={styles.miniBtn}
                  onClick={(e) => {
                    e.stopPropagation()
                    emit('retry', card)
                  }}
                >
                  {t('studio.dashRetryCard')}
                </button>
              </div>
            ) : !resolved ? (
              <div className={styles.dashUnrefreshed}>
                {busy ? (state?.status === 'queued' ? t('studio.nbQueued') : t('studio.nbRunningCell')) : t('studio.dashNotRefreshed')}
              </div>
            ) : card.type === 'kpi' ? (
              <KpiCardBody
                card={card}
                res={resolved.res}
                t={t}
                lang={lang}
                locale={locale}
                nullText={nullText}
              />
            ) : card.type === 'chart' ? (
              <ChartFigure
                columns={resolved.res.columns}
                rows={resolved.res.rows}
                kind={card.chart.kind}
                xField={card.chart.xField}
                yField={card.chart.yField}
                emptyText={t('studio.nbChartFieldMissing')}
                ariaLabel={title || t('studio.chartTab')}
              />
            ) : (
              <DashTableBody
                card={card}
                columns={resolved.res.columns}
                rows={resolved.res.rows}
                rowCount={resolved.res.rowCount}
                t={t}
                nullText={nullText}
                compact={compact}
                onHighlightRow={(fc) => onHighlightRow?.(card.id, fc, card)}
              />
            )}

            {card.type !== 'markdown' && resolved?.source === 'snapshot' && !busy && (
              <div className={styles.dashCardFootNote}>{t('studio.dashSnapshotBadge')}</div>
            )}
          </section>
        )
      })}
    </div>
  )
}

function KpiCardBody({
  card,
  res,
  t,
  lang,
  locale,
  nullText,
}: {
  card: Extract<DashboardCard, { type: 'kpi' }>
  res: DashViewResult
  t: WebgisT
  lang: 'zh' | 'en'
  locale: string
  nullText: string
}): JSX.Element {
  const row = res.rows[0]
  let valIdx = card.valueField ? res.columns.findIndex((c) => c.name === card.valueField) : -1
  if (valIdx < 0) {
    valIdx = res.columns.findIndex((c) => c.isNumeric || /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|FLOAT|DOUBLE|DECIMAL|NUMERIC)/i.test(c.type ?? ''))
  }
  if (valIdx < 0) valIdx = 0
  const raw = row ? row[valIdx] : null
  const valueText = raw === null || raw === undefined ? t('studio.dashNotRefreshed') : formatKpiValue(raw, card.format, lang, locale)
  let subtitle: string | null = null
  if (card.subtitleField && row) {
    const sIdx = res.columns.findIndex((c) => c.name === card.subtitleField)
    if (sIdx >= 0) subtitle = displayCell(row[sIdx], nullText)
  }
  return (
    <div className={styles.dashKpiBody}>
      <div className={styles.dashKpiValue}>{valueText}</div>
      {subtitle !== null && <div className={styles.dashKpiSub}>{subtitle}</div>}
    </div>
  )
}

function DashTableBody({
  card,
  columns,
  rows,
  rowCount,
  t,
  nullText,
  compact,
  onHighlightRow,
}: {
  card: Extract<DashboardCard, { type: 'table' }>
  columns: DocResultColumn[]
  rows: unknown[][]
  rowCount: number
  t: WebgisT
  nullText: string
  compact: boolean
  onHighlightRow: (fc: FeatureCollection | null) => void
}): JSX.Element {
  const [page, setPage] = useState(0)
  const spatial = useMemo(() => detectGeom(columns), [columns])
  const hasSpatial = spatial.geomIdx >= 0 || (spatial.lonIdx >= 0 && spatial.latIdx >= 0)
  const highlightEnabled = hasSpatial && card.geometry?.highlight !== false && typeof onHighlightRow === 'function'
  const showCols = useMemo(() => {
    let cols = columns.map((c, i) => ({ c, i }))
    if (card.columns && card.columns.length > 0) {
      const wanted = new Set(card.columns)
      cols = cols.filter(({ c }) => wanted.has(c.name))
      if (cols.length === 0) cols = columns.map((c, i) => ({ c, i }))
    } else if (compact) {
      const nonGeom = cols.filter(({ c }) => !isGeometryCol(c))
      cols = nonGeom.length > 0 ? nonGeom : cols
    }
    return cols
  }, [columns, card.columns, compact])
  const pageSize = Math.max(1, Math.min(500, card.pageSize ?? (compact ? 20 : 50)))
  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize))
  const safePage = Math.max(0, Math.min(totalPages - 1, page))
  const start = safePage * pageSize
  const shown = rows.slice(start, start + pageSize)
  const paginate = !compact && totalPages > 1
  return (
    <div className={styles.dashTableBody}>
      <div className={styles.dashTableWrap}>
        <table className={styles.dashTable}>
          <thead>
            <tr>
              {showCols.map(({ c, i }) => (
                <th key={`${c.name}-${i}`} title={`${c.name} · ${c.type}`}>{c.name}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((row, ri) => {
              const origIdx = start + ri
              const clickable = highlightEnabled
              return (
                <tr
                  key={origIdx}
                  className={clickable ? styles.dashTableRowClickable : undefined}
                  onClick={
                    clickable
                      ? () => {
                          const fc = rowToGeoJson(columns, row, spatial)
                          onHighlightRow(fc)
                        }
                      : undefined
                  }
                  title={clickable ? t('studio.clickRowHint') : undefined}
                >
                  {showCols.map(({ c, i }) => {
                    const v = row[i]
                    const isNull = v === null || v === undefined
                    return (
                      <td key={`${c.name}-${i}`} className={isNull ? styles.dashTableCellNull : undefined} title={isNull ? nullText : displayCell(v, nullText)}>
                        {displayCell(v, nullText)}
                      </td>
                    )
                  })}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <div className={styles.dashTableFooter}>
        <span>{t('studio.rowsShown').replace('{n}', String(Math.max(rowCount, rows.length)))}</span>
        <span className={styles.statusSpacer} />
        {paginate && (
          <span className={styles.dashPager}>
            <button
              type="button"
              className={styles.miniBtn}
              disabled={safePage <= 0}
              onClick={(e) => {
                e.stopPropagation()
                setPage(safePage - 1)
              }}
              aria-label={t('iframe.prevPage')}
            >
              ‹
            </button>
            <span>{safePage + 1}/{totalPages}</span>
            <button
              type="button"
              className={styles.miniBtn}
              disabled={safePage >= totalPages - 1}
              onClick={(e) => {
                e.stopPropagation()
                setPage(safePage + 1)
              }}
              aria-label={t('iframe.nextPage')}
            >
              ›
            </button>
          </span>
        )}
      </div>
    </div>
  )
}
