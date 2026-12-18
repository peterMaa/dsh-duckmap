/**
 * 自建固定行高虚拟滚动结果表格：排序 / 前端过滤 / 行点击上图 / CSV·GeoJSON 导出（支持 5 万行）。
 * Self-built fixed-row-height virtual table: sort, filter, row-click highlight, CSV/GeoJSON export.
 */
import type { JSX } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { FeatureCollection } from 'geojson'
import type { StudioJsonValue, StudioQueryColumn, StudioT } from './types.js'
import {
  buildCsv,
  columnIsNumeric,
  computeVirtualWindow,
  detectSpatialColumns,
  formatCell,
  resultToGeoJson,
  sortRows,
  filterRows,
  isGeometrySqlType,
} from './sql-utils.js'
import styles from './sql-studio.module.css'

const ROW_HEIGHT = 26

export interface ResultGridProps {
  columns: StudioQueryColumn[]
  rows: StudioJsonValue[][]
  t: StudioT
  /** 行点击高亮回调（传入单行转成的 FeatureCollection；无几何时为 null）。 */
  onHighlightRow?: (fc: FeatureCollection | null) => void
  /** 当前选中行（原始行号），用于样式。 */
  selectedRow?: number | null
  onSelectRow?: (rowIndex: number | null) => void
  /** 紧凑模式（笔记本/看板）：隐藏过滤/导出工具栏与页脚，高度上限 320px，保留排序与几何行点击。 */
  compact?: boolean
}

export function ResultGrid({ columns, rows, t, onHighlightRow, selectedRow, onSelectRow, compact }: ResultGridProps): JSX.Element {
  const [filter, setFilter] = useState('')
  const [sortCol, setSortCol] = useState<number | null>(null)
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc')
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportH, setViewportH] = useState(240)
  const scrollRef = useRef<HTMLDivElement | null>(null)

  // 过滤 + 排序后的行（保留原始行号用于选中态）
  const indexedRows = useMemo(() => {
    const filtered = filterRows(rows, filter)
    let ordered: StudioJsonValue[][]
    if (sortCol !== null && columns[sortCol]) {
      ordered = sortRows(filtered, sortCol, sortDir, columnIsNumeric(columns[sortCol]!))
    } else {
      ordered = filtered
    }
    return ordered
  }, [rows, columns, filter, sortCol, sortDir])

  const spatial = useMemo(() => detectSpatialColumns(columns), [columns])
  const hasSpatial = spatial.geometryIdx >= 0 || (spatial.lonIdx >= 0 && spatial.latIdx >= 0)

  const colWidths = useMemo(() => {
    return columns.map((col, ci) => {
      const numeric = columnIsNumeric(col)
      const geom = isGeometrySqlType(col.type) || col.isGeometry
      let maxLen = col.name.length
      for (let i = 0; i < Math.min(rows.length, 60); i++) {
        const s = formatCell(rows[i]![ci] ?? null)
        if (s.length > maxLen) maxLen = s.length
        if (maxLen > 40) break
      }
      if (geom) return 220
      if (numeric) return Math.max(88, Math.min(140, maxLen * 7 + 24))
      return Math.max(96, Math.min(260, maxLen * 7.2 + 24))
    })
  }, [columns, rows])

  const totalWidth = useMemo(() => colWidths.reduce((a, b) => a + b, 0), [colWidths])

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const update = (): void => {
      setViewportH(el.clientHeight || 240)
    }
    update()
    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(update)
      ro.observe(el)
    }
    return () => {
      ro?.disconnect()
    }
  }, [])

  useEffect(() => {
    // 结果切换时回到顶部
    setSortCol(null)
    setSortDir('asc')
    setFilter('')
    setScrollTop(0)
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }, [rows])

  const win = computeVirtualWindow({
    scrollTop,
    viewportHeight: viewportH,
    rowHeight: ROW_HEIGHT,
    totalRows: indexedRows.length,
    overscan: 10,
  })

  const handleSort = (ci: number): void => {
    if (sortCol === ci) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))
    } else {
      setSortCol(ci)
      setSortDir('asc')
    }
  }

  const download = (name: string, content: string, mime: string): void => {
    try {
      const blob = new Blob([content], { type: mime })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = name
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 2000)
    } catch {
      // 下载失败静默忽略（无 DOM 环境/被阻止）
    }
  }

  const exportCsv = (): void => {
    const csv = buildCsv(columns, indexedRows)
    download(`sql-result-${Date.now()}.csv`, `\uFEFF${csv}`, 'text/csv;charset=utf-8')
  }

  const exportGeoJson = (): void => {
    const fc = resultToGeoJson(columns, indexedRows)
    if (!fc) return
    download(`sql-result-${Date.now()}.geojson`, JSON.stringify(fc), 'application/geo+json')
  }

  const handleRowClick = (row: StudioJsonValue[], displayIdx: number): void => {
    onSelectRow?.(displayIdx)
    if (onHighlightRow) {
      const fc = resultToGeoJson(columns, [row])
      onHighlightRow(fc)
    }
  }

  const shown = indexedRows.slice(win.start, win.end)

  return (
    <div className={`${styles.gridWrap} ${compact ? styles.gridWrapCompact : ''}`} data-compact={compact ? '1' : undefined}>
      {!compact && (
      <div className={styles.resultToolbar}>
        <input
          className={styles.filterInput}
          type="text"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder={t('studio.filterPh')}
          aria-label={t('studio.filterPh')}
        />
        <span className={styles.resultSummary}>
          {filter.trim()
            ? `${indexedRows.length} / ${rows.length}`
            : t('studio.rowsShown').replace('{n}', String(rows.length))}
        </span>
        <span className={styles.statusSpacer} />
        <button type="button" className={styles.miniBtn} onClick={exportCsv} disabled={rows.length === 0}>
          {t('studio.exportCsv')}
        </button>
        <button
          type="button"
          className={styles.miniBtn}
          onClick={exportGeoJson}
          disabled={rows.length === 0 || !hasSpatial}
          title={hasSpatial ? '' : t('studio.exportGeoJsonEmpty')}
        >
          {t('studio.exportGeoJson')}
        </button>
      </div>
      )}
      <div
        ref={scrollRef}
        className={styles.gridScroll}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        data-studio-grid=""
      >
        <div className={styles.gridInner} style={{ width: Math.max(totalWidth, 1) }}>
          <div className={styles.gridHeader} style={{ width: Math.max(totalWidth, 1) }}>
            {columns.map((col, ci) => (
              <div
                key={`${col.name}-${ci}`}
                className={styles.gridHeadCell}
                style={{ width: colWidths[ci] ?? 120, minWidth: colWidths[ci] ?? 120 }}
                onClick={() => handleSort(ci)}
                title={`${col.name} · ${col.type}`}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{col.name}</span>
                {sortCol === ci && <span className={styles.gridSortMark}>{sortDir === 'asc' ? '▲' : '▼'}</span>}
                <span className={styles.gridHeadType}>{col.type}</span>
              </div>
            ))}
          </div>
          <div className={styles.gridRows} style={{ height: win.totalHeight }}>
            {shown.map((row, i) => {
              const displayIdx = win.start + i
              const top = (win.start + i) * ROW_HEIGHT
              const isSelected = selectedRow === displayIdx
              const clickable = Boolean(onHighlightRow)
              return (
                <div
                  key={displayIdx}
                  className={`${styles.gridRow} ${isSelected ? styles.gridRowSelected : ''} ${clickable ? styles.gridRowClickable : ''}`}
                  style={{ top, width: Math.max(totalWidth, 1) }}
                  onClick={() => handleRowClick(row, displayIdx)}
                  title={clickable && hasSpatial ? t('studio.clickRowHint') : undefined}
                >
                  {columns.map((col, ci) => {
                    const v = row[ci] ?? null
                    const numeric = columnIsNumeric(col)
                    const geom = isGeometrySqlType(col.type) || col.isGeometry
                    const isNull = v === null || v === undefined
                    const text = isNull ? t('studio.nullValue') : formatCell(v)
                    return (
                      <div
                        key={ci}
                        className={`${styles.gridCell} ${isNull ? styles.gridCellNull : ''} ${numeric && !isNull ? styles.gridCellNum : ''} ${geom ? styles.gridCellGeom : ''}`}
                        style={{ width: colWidths[ci] ?? 120, minWidth: colWidths[ci] ?? 120 }}
                        title={text}
                      >
                        {text}
                      </div>
                    )
                  })}
                </div>
              )
            })}
          </div>
        </div>
      </div>
      {!compact && (
      <div className={styles.gridFooter}>
        <span>
          {t('studio.rowsShown').replace('{n}', String(rows.length))}
          {indexedRows.length !== rows.length ? ` · ${indexedRows.length} ${t('studio.filteredShort')}` : ''}
        </span>
        <span className={styles.statusSpacer} />
        <span>{t('studio.fixedRowHint').replace('{h}', String(ROW_HEIGHT))}</span>
      </div>
      )}
    </div>
  )
}
