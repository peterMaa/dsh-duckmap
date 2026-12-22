/**
 * 展示态纯 SVG 图表（bar / line / scatter / pie），与离线导出 chartSvgString 同样的几何逻辑与配色。
 * Presentational pure-SVG chart (bar / line / scatter / pie) matching the offline exporter geometry and palette.
 */
import type { JSX, ReactNode } from 'react'
import { useMemo } from 'react'
import styles from './dash.module.css'

export type ChartFigureKind = 'bar' | 'line' | 'scatter' | 'pie'

export interface ChartFigureColumn {
  name: string
  type?: string
  isGeometry?: boolean
  isNumeric?: boolean
}

export interface ChartFigureProps {
  columns: ChartFigureColumn[]
  rows: unknown[][]
  kind: ChartFigureKind
  xField: string
  yField: string
  /** 最大高度覆盖（默认保持 620x300 比例）。 */
  height?: number
  emptyText?: string
  ariaLabel?: string
}

const PALETTE = ['#2563eb', '#0d9488', '#f59e0b', '#dc2626', '#7c3aed', '#0891b2', '#65a30d', '#db2777', '#475569', '#ea580c']
const W = 620
const H = 300
const PAD_L = 54
const PAD_R = 16
const PAD_T = 16
const PAD_B = 46
const PLOT_W = W - PAD_L - PAD_R
const PLOT_H = H - PAD_T - PAD_B

interface Datum {
  label: string
  value: number
  x?: number
}

function toNum(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function cellText(v: unknown): string {
  if (v === null || v === undefined) return 'NULL'
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  try {
    return JSON.stringify(v) ?? String(v)
  } catch {
    return String(v)
  }
}

function isNumericCol(c: ChartFigureColumn): boolean {
  return !!c.isNumeric || /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|FLOAT|DOUBLE|REAL|DECIMAL|NUMERIC)/i.test((c.type ?? '').trim())
}

function buildCategorySeries(rows: unknown[][], xIdx: number, yIdx: number, limit = 40): Datum[] {
  const map = new Map<string, number>()
  for (const row of rows) {
    const label = xIdx >= 0 ? cellText(row[xIdx]) : ''
    const y = toNum(row[yIdx])
    if (y === null) continue
    map.set(label, (map.get(label) ?? 0) + y)
    if (map.size > limit * 2) break
  }
  return [...map.entries()].slice(0, limit).map(([label, value]) => ({ label, value }))
}

function buildScatterSeries(rows: unknown[][], xIdx: number, yIdx: number, limit = 800): Datum[] {
  const out: Datum[] = []
  for (const row of rows) {
    const x = toNum(row[xIdx])
    const y = toNum(row[yIdx])
    if (x === null || y === null) continue
    out.push({ label: `${x}`, value: y, x })
    if (out.length >= limit) break
  }
  return out
}

function buildPieSeries(rows: unknown[][], labelIdx: number, valueIdx: number, limit = 10): Datum[] {
  const map = new Map<string, number>()
  for (const row of rows) {
    const label = cellText(row[labelIdx])
    const v = toNum(row[valueIdx])
    if (v === null || v <= 0) continue
    map.set(label, (map.get(label) ?? 0) + v)
  }
  const sorted = [...map.entries()].sort((a, b) => b[1] - a[1])
  if (sorted.length <= limit) return sorted.map(([label, value]) => ({ label, value }))
  const head = sorted.slice(0, limit - 1).map(([label, value]) => ({ label, value }))
  const rest = sorted.slice(limit - 1).reduce((s, [, v]) => s + v, 0)
  head.push({ label: '其他', value: rest })
  return head
}

function niceAxis(min: number, max: number, targetTicks = 5): { min: number; max: number; step: number } {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { min: 0, max: 1, step: 0.2 }
  if (min === max) {
    if (min === 0) return { min: 0, max: 1, step: 0.2 }
    const pad = Math.abs(min) * 0.1
    return niceAxis(min - pad, max + pad, targetTicks)
  }
  const span = max - min
  const rawStep = span / Math.max(1, targetTicks)
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep)))
  const norm = rawStep / mag
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag
  return {
    min: Math.floor(min / step) * step,
    max: Math.ceil(max / step) * step,
    step,
  }
}

function tickValues(min: number, max: number, step: number): number[] {
  const out: number[] = []
  if (step <= 0) return out
  const n = Math.round((max - min) / step)
  for (let i = 0; i <= n && i < 100; i++) {
    const v = min + i * step
    out.push(Number(v.toPrecision(12)))
  }
  return out
}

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

export function ChartFigure({ columns, rows, kind, xField, yField, height, emptyText, ariaLabel }: ChartFigureProps): JSX.Element {
  const model = useMemo(() => {
    if (!Array.isArray(columns) || !Array.isArray(rows) || rows.length === 0) return null
    const xIdx = xField ? columns.findIndex((c) => c.name === xField) : 0
    const yIdx = yField ? columns.findIndex((c) => c.name === yField) : columns.findIndex((c) => isNumericCol(c))
    if (xIdx < 0 || yIdx < 0) return null
    let series: Datum[]
    if (kind === 'scatter') series = buildScatterSeries(rows, xIdx, yIdx, 800)
    else if (kind === 'pie') series = buildPieSeries(rows, xIdx, yIdx, 10)
    else series = buildCategorySeries(rows, xIdx, yIdx, 40)
    if (series.length === 0) return null
    return { series, xName: columns[xIdx]?.name ?? '', yName: columns[yIdx]?.name ?? '' }
  }, [columns, rows, kind, xField, yField])

  if (!model) {
    return <div className={styles.chartEmpty}>{emptyText ?? '—'}</div>
  }
  const { series, xName, yName } = model
  const nodes: ReactNode[] = []

  if (kind === 'pie') {
    const total = series.reduce((s, d) => s + Math.max(0, d.value), 0)
    const cx = W * 0.36
    const cy = H * 0.5
    const r = Math.min(H * 0.36, 120)
    let acc = -Math.PI / 2
    series.forEach((d, i) => {
      const frac = total > 0 ? Math.max(0, d.value) / total : 0
      const a0 = acc
      const a1 = acc + frac * Math.PI * 2
      acc = a1
      const color = PALETTE[i % PALETTE.length]!
      if (frac >= 0.9999) {
        nodes.push(<circle key={`slice-${i}`} cx={cx} cy={cy} r={r} fill={color} />)
      } else if (frac > 0) {
        const x0 = cx + r * Math.cos(a0)
        const y0 = cy + r * Math.sin(a0)
        const x1 = cx + r * Math.cos(a1)
        const y1 = cy + r * Math.sin(a1)
        const large = frac > 0.5 ? 1 : 0
        nodes.push(
          <path
            key={`slice-${i}`}
            d={`M ${cx} ${cy} L ${x0.toFixed(2)} ${y0.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${x1.toFixed(2)} ${y1.toFixed(2)} Z`}
            fill={color}
            stroke="var(--dm-dash-chart-pie-stroke, #ffffff)"
            strokeWidth={1}
          />,
        )
      }
      const lx = W * 0.7
      const ly = 44 + i * 20
      nodes.push(<rect key={`lg-rect-${i}`} x={lx} y={ly - 10} width={10} height={10} fill={color} rx={2} />)
      nodes.push(
        <text key={`lg-text-${i}`} x={lx + 16} y={ly} fontSize={11} fill="var(--dm-dash-chart-legend, #334155)">
          {shortLabel(d.label, 16)} ({total > 0 ? ((d.value / total) * 100).toFixed(1) : '0'}%)
        </text>,
      )
    })
  } else {
    const scatter = kind === 'scatter'
    const vals = series.map((d) => (scatter ? (d.x ?? 0) : d.value))
    const yVals = series.map((d) => d.value)
    const xMinRaw = scatter ? Math.min(...vals) : 0
    const xMaxRaw = scatter ? Math.max(...vals) : Math.max(1, series.length - 1)
    const yMinRaw = Math.min(0, ...yVals)
    const yMaxRaw = Math.max(...yVals)
    const ax = niceAxis(scatter ? xMinRaw : 0, scatter ? xMaxRaw : Math.max(1, series.length - 1), scatter ? 5 : Math.min(6, Math.max(2, Math.ceil(series.length / 2))))
    const ay = niceAxis(yMinRaw, yMaxRaw, 5)
    const yTicks = tickValues(ay.min, ay.max, ay.step)
    const xTicks = scatter ? tickValues(ax.min, ax.max, ax.step) : []
    const xOf = (i: number, d: Datum): number => {
      if (scatter) {
        const span = ax.max - ax.min || 1
        return PAD_L + ((d.x ?? 0) - ax.min) / span * PLOT_W
      }
      return series.length === 1 ? PAD_L + PLOT_W / 2 : PAD_L + (i / (series.length - 1)) * PLOT_W
    }
    const yOf = (v: number): number => {
      const span = ay.max - ay.min || 1
      return PAD_T + PLOT_H - ((v - ay.min) / span) * PLOT_H
    }
    // grid + y ticks
    for (const t of yTicks) {
      const y = yOf(t)
      nodes.push(<line key={`gy-${t}`} x1={PAD_L} x2={W - PAD_R} y1={y} y2={y} stroke="var(--dm-dash-chart-grid, #e2e8f0)" strokeDasharray="3 3" />)
      nodes.push(<text key={`ty-${t}`} x={PAD_L - 6} y={y + 3} textAnchor="end" fontSize={10} fill="var(--dm-dash-chart-label, #64748b)">{fmtTick(t)}</text>)
    }
    if (scatter) {
      for (const t of xTicks) {
        const span = ax.max - ax.min || 1
        const x = PAD_L + ((t - ax.min) / span) * PLOT_W
        nodes.push(<line key={`gx-${t}`} x1={x} x2={x} y1={PAD_T} y2={PAD_T + PLOT_H} stroke="var(--dm-dash-chart-grid-sub, #f1f5f9)" />)
        nodes.push(<text key={`tx-${t}`} x={x} y={H - PAD_B + 14} textAnchor="middle" fontSize={10} fill="var(--dm-dash-chart-label, #64748b)">{fmtTick(t)}</text>)
      }
    } else {
      const labelStep = Math.max(1, Math.ceil(series.length / 8))
      series.forEach((d, i) => {
        if (i % labelStep !== 0) return
        const x = xOf(i, d)
        nodes.push(
          <text key={`tx-${i}`} x={x} y={H - PAD_B + 14} textAnchor="end" fontSize={10} fill="var(--dm-dash-chart-label, #64748b)" transform={`rotate(-25 ${x} ${H - PAD_B + 14})`}>
            {shortLabel(d.label)}
          </text>,
        )
      })
    }
    nodes.push(<line key="axis-x" x1={PAD_L} x2={W - PAD_R} y1={PAD_T + PLOT_H} y2={PAD_T + PLOT_H} stroke="var(--dm-dash-chart-axis, #cbd5e1)" />)
    nodes.push(<line key="axis-y" x1={PAD_L} x2={PAD_L} y1={PAD_T} y2={PAD_T + PLOT_H} stroke="var(--dm-dash-chart-axis, #cbd5e1)" />)
    if (kind === 'bar') {
      const slot = PLOT_W / Math.max(1, series.length)
      const barW = Math.max(4, Math.min(42, slot * 0.68))
      series.forEach((d, i) => {
        const cx = PAD_L + slot * (i + 0.5)
        const y0 = yOf(Math.max(0, ay.min))
        const y1 = yOf(d.value)
        const top = Math.min(y0, y1)
        const h = Math.max(1, Math.abs(y0 - y1))
        nodes.push(<rect key={`bar-${i}`} x={cx - barW / 2} y={top} width={barW} height={h} fill={PALETTE[0]} rx={2} />)
      })
    } else if (kind === 'line') {
      const pts = series.map((d, i) => `${xOf(i, d).toFixed(2)},${yOf(d.value).toFixed(2)}`).join(' ')
      nodes.push(<polyline key="line" points={pts} fill="none" stroke={PALETTE[0]} strokeWidth={2} />)
      series.forEach((d, i) => {
        nodes.push(<circle key={`pt-${i}`} cx={xOf(i, d)} cy={yOf(d.value)} r={3} fill={PALETTE[0]} />)
      })
    } else {
      series.forEach((d, i) => {
        nodes.push(<circle key={`sc-${i}`} cx={xOf(i, d)} cy={yOf(d.value)} r={3} fill={PALETTE[1]} fillOpacity={0.75} />)
      })
    }
    nodes.push(
      <text key="xlabel" x={PAD_L + PLOT_W / 2} y={H - 6} textAnchor="middle" fontSize={10} fill="var(--dm-dash-chart-label, #64748b)">{xName}</text>,
      <text key="ylabel" x={12} y={PAD_T + PLOT_H / 2} textAnchor="middle" fontSize={10} fill="var(--dm-dash-chart-label, #64748b)" transform={`rotate(-90 12 ${PAD_T + PLOT_H / 2})`}>{yName}</text>,
    )
  }

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label={ariaLabel ?? `chart-${kind}`}
      className={styles.chartFigure}
      style={height ? { maxHeight: `${height}px` } : undefined}
    >
      {nodes}
    </svg>
  )
}
