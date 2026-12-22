/**
 * 纯 SVG 图表：柱状图 / 折线图 / 散点图 / 饼图 + 字段选择。
 * Pure SVG charts: bar / line / scatter / pie with field selectors.
 */
import type { JSX } from 'react'
import { useEffect, useMemo, useState } from 'react'
import type { StudioJsonValue, StudioQueryColumn, StudioT } from './types.js'
import {
  buildCategorySeries,
  buildPieSeries,
  buildScatterSeries,
  columnIsNumeric,
  niceAxis,
  pickDefaultChartFields,
  tickValues,
} from './sql-utils.js'
import styles from './sql-studio.module.css'

type ChartType = 'bar' | 'line' | 'scatter' | 'pie'

const PALETTE = ['#2563eb', '#0d9488', '#f59e0b', '#dc2626', '#7c3aed', '#0891b2', '#65a30d', '#db2777', '#475569', '#ea580c']

const W = 620
const H = 300
const PAD_L = 54
const PAD_R = 16
const PAD_T = 16
const PAD_B = 46
const PLOT_W = W - PAD_L - PAD_R
const PLOT_H = H - PAD_T - PAD_B

function fmtTick(n: number): string {
  if (!Number.isFinite(n)) return ''
  const abs = Math.abs(n)
  if (abs >= 1e9) return `${(n / 1e9).toFixed(1)}e9`
  if (abs >= 1e7) return `${(n / 1e6).toFixed(0)}M`
  if (abs >= 1e5) return `${(n / 1e3).toFixed(0)}k`
  if (Number.isInteger(n)) return String(n)
  return n.toFixed(2)
}

function shortLabel(s: string, max = 10): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

export interface ChartPanelProps {
  columns: StudioQueryColumn[]
  rows: StudioJsonValue[][]
  t: StudioT
}

export function ChartPanel({ columns, rows, t }: ChartPanelProps): JSX.Element {
  const defaults = useMemo(() => pickDefaultChartFields(columns), [columns])
  const [chartType, setChartType] = useState<ChartType>('bar')
  const [xIdx, setXIdx] = useState<number>(defaults.x)
  const [yIdx, setYIdx] = useState<number>(defaults.y)

  useEffect(() => {
    setXIdx(defaults.x)
    setYIdx(defaults.y)
  }, [defaults.x, defaults.y, columns])

  const numericCols = useMemo(() => columns.map((c, i) => ({ c, i })).filter(({ c }) => columnIsNumeric(c)), [columns])
  const hasNumeric = numericCols.length > 0

  const yOptions = useMemo(() => {
    if (chartType === 'pie') return numericCols
    return numericCols
  }, [chartType, numericCols])

  const series = useMemo(() => {
    if (!hasNumeric || yIdx < 0 || yIdx >= columns.length) return []
    if (xIdx < 0 || xIdx >= columns.length) return []
    if (chartType === 'scatter') return buildScatterSeries(rows, xIdx, yIdx, 800)
    if (chartType === 'pie') return buildPieSeries(rows, xIdx, yIdx, 10)
    return buildCategorySeries(rows, xIdx, yIdx, 40)
  }, [rows, columns, xIdx, yIdx, chartType, hasNumeric])

  const typeButtons: Array<{ key: ChartType; label: string }> = [
    { key: 'bar', label: t('studio.chartTypeBar') },
    { key: 'line', label: t('studio.chartTypeLine') },
    { key: 'scatter', label: t('studio.chartTypeScatter') },
    { key: 'pie', label: t('studio.chartTypePie') },
  ]

  const toolbar = (
    <div className={styles.chartToolbar}>
      <div className={styles.chartTypeGroup} role="group" aria-label={t('studio.chartTab')}>
        {typeButtons.map((b) => (
          <button
            key={b.key}
            type="button"
            className={`${styles.chartTypeBtn} ${chartType === b.key ? styles.chartTypeBtnActive : ''}`}
            onClick={() => setChartType(b.key)}
          >
            {b.label}
          </button>
        ))}
      </div>
      <label className={styles.toolbarField}>
        {chartType === 'pie' ? t('studio.chartLabel') : t('studio.chartX')}
        <select
          className={styles.chartSelect}
          value={xIdx}
          onChange={(e) => setXIdx(Number(e.target.value))}
          aria-label={t('studio.chartX')}
        >
          {columns.map((c, i) => (
            <option key={i} value={i}>
              {c.name}
            </option>
          ))}
        </select>
      </label>
      <label className={styles.toolbarField}>
        {t('studio.chartY')}
        <select
          className={styles.chartSelect}
          value={yIdx}
          onChange={(e) => setYIdx(Number(e.target.value))}
          aria-label={t('studio.chartY')}
        >
          {(yOptions.length > 0 ? yOptions : columns.map((c, i) => ({ c, i }))).map(({ c, i }) => (
            <option key={i} value={i}>
              {c.name}
            </option>
          ))}
        </select>
      </label>
    </div>
  )

  if (rows.length === 0) {
    return (
      <div className={styles.chartPanel}>
        {toolbar}
        <div className={styles.chartEmpty}>{t('studio.noResult')}</div>
      </div>
    )
  }

  if (!hasNumeric) {
    return (
      <div className={styles.chartPanel}>
        {toolbar}
        <div className={styles.chartEmpty}>{t('studio.chartNeedNumeric')}</div>
      </div>
    )
  }

  if (series.length === 0) {
    return (
      <div className={styles.chartPanel}>
        {toolbar}
        <div className={styles.chartEmpty}>{t('studio.chartEmpty')}</div>
      </div>
    )
  }

  let svg: JSX.Element
  if (chartType === 'pie') {
    const total = series.reduce((s, d) => s + Math.max(0, d.value), 0)
    const cx = W * 0.36
    const cy = H * 0.5
    const r = Math.min(H * 0.36, 120)
    let acc = -Math.PI / 2
    svg = (
      <svg className={styles.chartSvg} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={t('studio.chartTypePie')}>
        {series.map((d, i) => {
          const frac = total > 0 ? Math.max(0, d.value) / total : 0
          const a0 = acc
          const a1 = acc + frac * Math.PI * 2
          acc = a1
          const color = PALETTE[i % PALETTE.length]!
          if (frac <= 0) return null
          if (frac >= 0.9999) {
            return <circle key={i} cx={cx} cy={cy} r={r} fill={color} />
          }
          const x0 = cx + r * Math.cos(a0)
          const y0 = cy + r * Math.sin(a0)
          const x1 = cx + r * Math.cos(a1)
          const y1 = cy + r * Math.sin(a1)
          const large = a1 - a0 > Math.PI ? 1 : 0
          return (
            <path
              key={i}
              d={`M ${cx} ${cy} L ${x0} ${y0} A ${r} ${r} 0 ${large} 1 ${x1} ${y1} Z`}
              fill={color}
              stroke="var(--st-chart-pie-stroke, #ffffff)"
              strokeWidth={1}
            />
          )
        })}
        {series.map((d, i) => {
          const ly = 40 + i * 21
          const color = PALETTE[i % PALETTE.length]!
          const pct = total > 0 ? ((Math.max(0, d.value) / total) * 100).toFixed(1) : '0'
          return (
            <g key={`legend-${i}`} transform={`translate(${W * 0.66}, ${ly})`}>
              <rect x={0} y={-9} width={11} height={11} rx={2} fill={color} />
              <text x={16} y={0} fontSize={11} fill="var(--st-chart-legend, #334155)">
                {shortLabel(d.label, 16)} — {fmtTick(d.value)} ({pct}%)
              </text>
            </g>
          )
        })}
      </svg>
    )
  } else if (chartType === 'scatter') {
    const xs = series.map((d) => d.x ?? 0)
    const ys = series.map((d) => d.value)
    const xAxis = niceAxis(Math.min(...xs), Math.max(...xs), 5)
    const yAxis = niceAxis(Math.min(...ys), Math.max(...ys), 5)
    const sx = (v: number): number => PAD_L + ((v - xAxis.min) / (xAxis.max - xAxis.min || 1)) * PLOT_W
    const sy = (v: number): number => PAD_T + PLOT_H - ((v - yAxis.min) / (yAxis.max - yAxis.min || 1)) * PLOT_H
    const xt = tickValues(xAxis.min, xAxis.max, xAxis.step)
    const yt = tickValues(yAxis.min, yAxis.max, yAxis.step)
    svg = (
      <svg className={styles.chartSvg} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={t('studio.chartTypeScatter')}>
        {yt.map((v) => (
          <g key={`yt-${v}`}>
            <line x1={PAD_L} x2={W - PAD_R} y1={sy(v)} y2={sy(v)} stroke="var(--st-chart-grid, #e2e8f0)" strokeWidth={1} />
            <text x={PAD_L - 6} y={sy(v) + 3} fontSize={10} fill="var(--st-chart-label, #64748b)" textAnchor="end">
              {fmtTick(v)}
            </text>
          </g>
        ))}
        {xt.map((v) => (
          <g key={`xt-${v}`}>
            <line x1={sx(v)} x2={sx(v)} y1={PAD_T} y2={PAD_T + PLOT_H} stroke="var(--st-chart-grid-sub, #f1f5f9)" strokeWidth={1} />
            <text x={sx(v)} y={H - PAD_B + 16} fontSize={10} fill="var(--st-chart-label, #64748b)" textAnchor="middle">
              {fmtTick(v)}
            </text>
          </g>
        ))}
        <line x1={PAD_L} x2={W - PAD_R} y1={PAD_T + PLOT_H} y2={PAD_T + PLOT_H} stroke="var(--st-chart-axis, #94a3b8)" strokeWidth={1} />
        <line x1={PAD_L} x2={PAD_L} y1={PAD_T} y2={PAD_T + PLOT_H} stroke="var(--st-chart-axis, #94a3b8)" strokeWidth={1} />
        {series.map((d, i) => (
          <circle key={i} cx={sx(d.x ?? 0)} cy={sy(d.value)} r={3} fill="var(--st-chart-primary, #2563eb)" fillOpacity={0.75}>
            <title>{`(${d.x ?? 0}, ${d.value})`}</title>
          </circle>
        ))}
        <text x={W / 2} y={H - 6} fontSize={10} fill="var(--st-chart-label, #64748b)" textAnchor="middle">
          {columns[xIdx]?.name}
        </text>
        <text
          x={12}
          y={H / 2}
          fontSize={10}
          fill="var(--st-chart-label, #64748b)"
          textAnchor="middle"
          transform={`rotate(-90 12 ${H / 2})`}
        >
          {columns[yIdx]?.name}
        </text>
      </svg>
    )
  } else {
    const vals = series.map((d) => d.value)
    const yAxis = niceAxis(Math.min(0, ...vals), Math.max(0, ...vals), 5)
    const sy = (v: number): number => PAD_T + PLOT_H - ((v - yAxis.min) / (yAxis.max - yAxis.min || 1)) * PLOT_H
    const yt = tickValues(yAxis.min, yAxis.max, yAxis.step)
    const stepX = PLOT_W / Math.max(1, series.length)
    const barW = Math.max(2, Math.min(46, stepX * 0.68))
    const labelEvery = Math.max(1, Math.ceil(series.length / 14))
    const points = series.map((d, i) => ({
      x: PAD_L + stepX * i + stepX / 2,
      y: sy(d.value),
    }))
    const pathD = points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(2)} ${p.y.toFixed(2)}`).join(' ')
    const zeroY = sy(0)
    svg = (
      <svg className={styles.chartSvg} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={chartType === 'bar' ? t('studio.chartTypeBar') : t('studio.chartTypeLine')}>
        {yt.map((v) => (
          <g key={`yt-${v}`}>
            <line x1={PAD_L} x2={W - PAD_R} y1={sy(v)} y2={sy(v)} stroke="var(--st-chart-grid, #e2e8f0)" strokeWidth={1} />
            <text x={PAD_L - 6} y={sy(v) + 3} fontSize={10} fill="var(--st-chart-label, #64748b)" textAnchor="end">
              {fmtTick(v)}
            </text>
          </g>
        ))}
        {chartType === 'bar' ? (
          series.map((d, i) => {
            const x = PAD_L + stepX * i + (stepX - barW) / 2
            const y = Math.min(sy(d.value), zeroY)
            const h = Math.max(1, Math.abs(zeroY - sy(d.value)))
            return (
              <rect key={i} x={x} y={y} width={barW} height={h} fill="var(--st-chart-primary, #2563eb)" fillOpacity={0.85} rx={2}>
                <title>{`${d.label}: ${fmtTick(d.value)}`}</title>
              </rect>
            )
          })
        ) : (
          <g>
            <path d={pathD} fill="none" stroke="var(--st-chart-primary, #2563eb)" strokeWidth={2} />
            {points.map((p, i) => (
              <circle key={i} cx={p.x} cy={p.y} r={3} fill="var(--st-chart-dot-fill, #ffffff)" stroke="var(--st-chart-primary, #2563eb)" strokeWidth={1.6}>
                <title>{`${series[i]!.label}: ${fmtTick(series[i]!.value)}`}</title>
              </circle>
            ))}
          </g>
        )}
        <line x1={PAD_L} x2={W - PAD_R} y1={zeroY} y2={zeroY} stroke="var(--st-chart-axis, #94a3b8)" strokeWidth={1} />
        {series.map((d, i) =>
          i % labelEvery === 0 ? (
            <text
              key={`xl-${i}`}
              x={PAD_L + stepX * i + stepX / 2}
              y={PAD_T + PLOT_H + 15}
              fontSize={10}
              fill="var(--st-chart-label, #64748b)"
              textAnchor="middle"
            >
              {shortLabel(d.label, 8)}
            </text>
          ) : null,
        )}
        <text x={W / 2} y={H - 5} fontSize={10} fill="var(--st-chart-label, #64748b)" textAnchor="middle">
          {columns[xIdx]?.name}
        </text>
        <text
          x={12}
          y={H / 2}
          fontSize={10}
          fill="var(--st-chart-label, #64748b)"
          textAnchor="middle"
          transform={`rotate(-90 12 ${H / 2})`}
        >
          {columns[yIdx]?.name}
        </text>
      </svg>
    )
  }

  return (
    <div className={styles.chartPanel}>
      {toolbar}
      <div className={styles.chartSvgWrap}>{svg}</div>
      {series.length >= 40 && (chartType === 'bar' || chartType === 'line') && (
        <div className={styles.modalHint}>{t('studio.chartTooMany')}</div>
      )}
    </div>
  )
}
