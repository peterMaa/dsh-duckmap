/**
 * 文档导出器（纯字符串，无 DOM/Node 依赖）：笔记本 4 种导出 + 看板离线 HTML + 图表 SVG 字符串。
 * 所有输出默认零脚本、含严格 CSP meta、文本逐节点转义、外链图片剥离。
 *
 * Document exporters (pure strings; no DOM/Node dependencies): 4 notebook exports + offline dashboard HTML + SVG chart strings.
 * All output is script-free with a strict CSP meta tag, per-node HTML escaping, and stripped external images.
 */
import {
  NB_FORMAT,
  DASH_FORMAT,
  utf8ByteLength,
  type DocCachedResult,
  type DocChartSpec,
  type DocResultColumn,
  type DashboardCard,
  type DashboardFile,
  type NotebookFile,
} from './schema.js'
import { escHtml, parseMarkdown, renderMarkdownToHtml } from './markdown.js'

export const EXPORT_MAX_BYTES = 8 * 1024 * 1024
export const EXPORT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; script-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'"

export class ExportError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'ExportError'
    this.code = code
  }
}

export type ExportResultSource = 'live' | 'snapshot'

export interface ResolvedResult {
  result: DocCachedResult
  source: ExportResultSource
}

export type ResultLookup = Record<string, DocCachedResult | undefined>

/* ------------------------------------------------------------------ */
/* 通用 HTML 骨架 / Shared HTML shell                                  */
/* ------------------------------------------------------------------ */

const BASE_CSS = `
*{box-sizing:border-box}
body{margin:0;padding:24px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;color:#0f172a;background:#f8fafc;line-height:1.6;font-size:14px}
.doc{max-width:1080px;margin:0 auto}
.doc > header{margin-bottom:20px;padding-bottom:12px;border-bottom:1px solid #e2e8f0}
.doc > header h1{margin:0 0 4px;font-size:24px}
.doc > header .sub{color:#64748b;font-size:12px}
.cell{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:14px 16px;margin:0 0 14px}
.cell h2,.cell h3{margin:0 0 8px;font-size:14px;color:#334155}
.cell pre{margin:8px 0;padding:10px 12px;background:#0f172a;color:#e2e8f0;border-radius:8px;overflow:auto;font-size:12px;line-height:1.55}
.cell pre code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.cell code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.status{font-size:12px;color:#64748b;margin:6px 0}
.status.err{color:#b91c1c}
.status.snap{color:#b45309}
table{border-collapse:collapse;width:100%;margin:8px 0;font-size:12px;background:#fff}
th,td{border:1px solid #e2e8f0;padding:4px 8px;text-align:left;vertical-align:top;max-width:420px;overflow-wrap:anywhere;word-break:break-word}
th{background:#f1f5f9;font-weight:600;position:sticky;top:0}
.table-wrap{max-height:420px;overflow:auto;border-radius:6px}
.note{font-size:12px;color:#64748b;margin:6px 0}
.chart{margin:8px 0}
.chart svg{max-width:100%;height:auto;display:block}
.md h1,.md h2,.md h3,.md h4{margin:12px 0 6px}
.md h1{font-size:20px}.md h2{font-size:17px}.md h3{font-size:15px}
.md p{margin:6px 0}
.md blockquote{margin:8px 0;padding:4px 12px;border-left:3px solid #2563eb;background:#eff6ff;color:#334155}
.md table{width:auto}
.md img{max-width:100%}
.md .md-image-alt{color:#64748b;font-style:italic}
.doc > footer{margin-top:24px;padding-top:10px;border-top:1px solid #e2e8f0;font-size:11px;color:#94a3b8}
.dash-head{margin-bottom:16px;padding-bottom:10px;border-bottom:1px solid #e2e8f0}
.dash-head h1{margin:0 0 4px;font-size:22px}
.dash-head .sub{color:#64748b;font-size:12px}
.dash-grid{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:12px;align-items:start}
.dash-card{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:12px 14px;min-width:0}
.dash-card .card-title{font-size:13px;font-weight:600;color:#334155;margin:0 0 8px}
.dash-card.kpi .kpi-value{font-size:32px;font-weight:700;color:#0f172a;line-height:1.2;overflow-wrap:anywhere}
.dash-card.kpi .kpi-sub{font-size:12px;color:#64748b;margin-top:4px}
.dash-card.markdown.variant-callout{background:#eff6ff;border-color:#bfdbfe}
.dash-card.markdown.variant-heading .md p{font-size:20px;font-weight:700}
.dash-card.markdown.variant-heading{border:none;background:transparent;padding:4px 2px}
.dash-card details{margin-top:8px}
.dash-card details pre{background:#0f172a;color:#e2e8f0;padding:8px;border-radius:6px;overflow:auto;font-size:11px}
.dash-card .unrefreshed{color:#94a3b8;font-size:12px;font-style:italic}
.dash-card .card-error{color:#b91c1c;font-size:12px}
.dash-sql{margin-top:8px;font-size:11px;color:#64748b}
.dash-sql pre{background:#f1f5f9;padding:6px 8px;border-radius:4px;overflow:auto;color:#334155}
@media (max-width:720px){.dash-grid{grid-template-columns:1fr}.dash-card{grid-column:span 1 !important}}
@media print{body{background:#fff;padding:0}.table-wrap{max-height:none}}
`.trim()

function buildHtmlDocument(title: string, bodyHtml: string): string {
  return [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="${EXPORT_CSP}">`,
    '<meta name="referrer" content="no-referrer">',
    `<title>${escHtml(title)}</title>`,
    `<style>${BASE_CSS}</style>`,
    '</head>',
    `<body><div class="doc">${bodyHtml}</div></body>`,
    '</html>',
  ].join('\n')
}

/* ------------------------------------------------------------------ */
/* 纯数值/序列工具（与客户端图表一致的最小副本）                        */
/* ------------------------------------------------------------------ */

function toNum(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  return null
}

export function cellText(v: unknown): string {
  if (v === null || v === undefined) return 'NULL'
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  try {
    return JSON.stringify(v)
  } catch {
    return String(v)
  }
}

function clipText(s: string, max = 400): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

const PALETTE = ['#2563eb', '#0d9488', '#f59e0b', '#dc2626', '#7c3aed', '#0891b2', '#65a30d', '#db2777', '#475569', '#ea580c']
const CHART_W = 620
const CHART_H = 300
const PAD_L = 54
const PAD_R = 16
const PAD_T = 16
const PAD_B = 46
const PLOT_W = CHART_W - PAD_L - PAD_R
const PLOT_H = CHART_H - PAD_T - PAD_B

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

function niceAxis(min: number, max: number, targetTicks = 5): { min: number; max: number; step: number } {
  let lo = Number.isFinite(min) ? min : 0
  let hi = Number.isFinite(max) ? max : 1
  if (lo === hi) {
    if (lo === 0) hi = 1
    else {
      const pad = Math.abs(lo) * 0.1
      lo -= pad
      hi += pad
    }
  }
  const span = hi - lo
  const rawStep = span / Math.max(1, targetTicks)
  const mag = 10 ** Math.floor(Math.log10(rawStep))
  const norm = rawStep / mag
  const step = (norm >= 7.5 ? 10 : norm >= 3.5 ? 5 : norm >= 1.5 ? 2 : 1) * mag
  return { min: Math.floor(lo / step) * step, max: Math.ceil(hi / step) * step, step }
}

function tickValues(min: number, max: number, step: number): number[] {
  const out: number[] = []
  if (!(step > 0) || !Number.isFinite(min) || !Number.isFinite(max)) return out
  const count = Math.min(50, Math.floor((max - min) / step) + 1)
  for (let i = 0; i < count; i++) out.push(min + i * step)
  return out
}

interface ChartDatum {
  label: string
  value: number
  x?: number
}

function buildCategorySeries(rows: unknown[][], xIdx: number, yIdx: number, limit = 40): ChartDatum[] {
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

function buildScatterSeries(rows: unknown[][], xIdx: number, yIdx: number, limit = 800): ChartDatum[] {
  const out: ChartDatum[] = []
  for (const row of rows) {
    const x = toNum(row[xIdx])
    const y = toNum(row[yIdx])
    if (x === null || y === null) continue
    out.push({ label: `${x}`, value: y, x })
    if (out.length >= limit) break
  }
  return out
}

function buildPieSeries(rows: unknown[][], labelIdx: number, valueIdx: number, limit = 10): ChartDatum[] {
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

function isNumericCol(col: Pick<DocResultColumn, 'type' | 'isNumeric'>): boolean {
  return !!col.isNumeric || /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|FLOAT|DOUBLE|REAL|DECIMAL|NUMERIC)/i.test((col.type ?? '').trim())
}

/**
 * 生成内联 SVG 图表字符串（bar/line/scatter/pie）；字段缺失/无数据返回 null。
 * 所有文本节点经 escHtml 转义；仅输出受控几何元素与文本。
 */
export function chartSvgString(
  columns: DocResultColumn[],
  rows: unknown[][],
  spec: DocChartSpec,
  opts: { width?: number; height?: number; ariaLabel?: string } = {},
): string | null {
  if (!Array.isArray(columns) || !Array.isArray(rows) || rows.length === 0) return null
  const xIdx = spec.xField ? columns.findIndex((c) => c.name === spec.xField) : 0
  const yIdx = spec.yField ? columns.findIndex((c) => c.name === spec.yField) : columns.findIndex((c) => isNumericCol(c))
  if (xIdx < 0 || yIdx < 0) return null
  const chartType = spec.kind
  let series: ChartDatum[]
  if (chartType === 'scatter') series = buildScatterSeries(rows, xIdx, yIdx, 800)
  else if (chartType === 'pie') series = buildPieSeries(rows, xIdx, yIdx, 10)
  else series = buildCategorySeries(rows, xIdx, yIdx, 40)
  if (series.length === 0) return null
  const W = opts.width ?? CHART_W
  const H = opts.height ?? CHART_H
  const label = escHtml(opts.ariaLabel ?? `chart-${chartType}`)
  const svgOpen = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${label}" style="width:100%;height:auto;max-width:${W}px;display:block">`
  const xName = escHtml(columns[xIdx]?.name ?? '')
  const yName = escHtml(columns[yIdx]?.name ?? '')
  const parts: string[] = [svgOpen]

  if (chartType === 'pie') {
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
      if (frac <= 0) return
      if (frac >= 0.9999) {
        parts.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}"/>`)
        return
      }
      const x0 = cx + r * Math.cos(a0)
      const y0 = cy + r * Math.sin(a0)
      const x1 = cx + r * Math.cos(a1)
      const y1 = cy + r * Math.sin(a1)
      const large = a1 - a0 > Math.PI ? 1 : 0
      parts.push(`<path d="M ${cx} ${cy} L ${x0.toFixed(2)} ${y0.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${x1.toFixed(2)} ${y1.toFixed(2)} Z" fill="${color}" stroke="#ffffff" stroke-width="1"/>`)
    })
    series.forEach((d, i) => {
      const ly = 40 + i * 21
      const color = PALETTE[i % PALETTE.length]!
      const pct = total > 0 ? ((Math.max(0, d.value) / total) * 100).toFixed(1) : '0'
      parts.push(`<g transform="translate(${(W * 0.66).toFixed(1)}, ${ly})"><rect x="0" y="-9" width="11" height="11" rx="2" fill="${color}"/><text x="16" y="0" font-size="11" fill="#334155">${escHtml(shortLabel(d.label, 16))} — ${escHtml(fmtTick(d.value))} (${pct}%)</text></g>`)
    })
    parts.push('</svg>')
    return parts.join('')
  }

  if (chartType === 'scatter') {
    const xs = series.map((d) => d.x ?? 0)
    const ys = series.map((d) => d.value)
    const xAxis = niceAxis(Math.min(...xs), Math.max(...xs), 5)
    const yAxis = niceAxis(Math.min(...ys), Math.max(...ys), 5)
    const sx = (v: number): number => PAD_L + ((v - xAxis.min) / (xAxis.max - xAxis.min || 1)) * PLOT_W
    const sy = (v: number): number => PAD_T + PLOT_H - ((v - yAxis.min) / (yAxis.max - yAxis.min || 1)) * PLOT_H
    for (const v of tickValues(yAxis.min, yAxis.max, yAxis.step)) {
      parts.push(`<line x1="${PAD_L}" x2="${W - PAD_R}" y1="${sy(v).toFixed(2)}" y2="${sy(v).toFixed(2)}" stroke="#e2e8f0" stroke-width="1"/>`)
      parts.push(`<text x="${PAD_L - 6}" y="${(sy(v) + 3).toFixed(2)}" font-size="10" fill="#64748b" text-anchor="end">${escHtml(fmtTick(v))}</text>`)
    }
    for (const v of tickValues(xAxis.min, xAxis.max, xAxis.step)) {
      parts.push(`<line x1="${sx(v).toFixed(2)}" x2="${sx(v).toFixed(2)}" y1="${PAD_T}" y2="${PAD_T + PLOT_H}" stroke="#f1f5f9" stroke-width="1"/>`)
      parts.push(`<text x="${sx(v).toFixed(2)}" y="${H - PAD_B + 16}" font-size="10" fill="#64748b" text-anchor="middle">${escHtml(fmtTick(v))}</text>`)
    }
    parts.push(`<line x1="${PAD_L}" x2="${W - PAD_R}" y1="${PAD_T + PLOT_H}" y2="${PAD_T + PLOT_H}" stroke="#94a3b8" stroke-width="1"/>`)
    parts.push(`<line x1="${PAD_L}" x2="${PAD_L}" y1="${PAD_T}" y2="${PAD_T + PLOT_H}" stroke="#94a3b8" stroke-width="1"/>`)
    for (const d of series) {
      parts.push(`<circle cx="${sx(d.x ?? 0).toFixed(2)}" cy="${sy(d.value).toFixed(2)}" r="3" fill="#2563eb" fill-opacity="0.7"><title>${escHtml(`(${d.x ?? 0}, ${d.value})`)}</title></circle>`)
    }
    parts.push(`<text x="${(W / 2).toFixed(1)}" y="${H - 6}" font-size="10" fill="#64748b" text-anchor="middle">${xName}</text>`)
    parts.push(`<text x="12" y="${(H / 2).toFixed(1)}" font-size="10" fill="#64748b" text-anchor="middle" transform="rotate(-90 12 ${(H / 2).toFixed(1)})">${yName}</text>`)
    parts.push('</svg>')
    return parts.join('')
  }

  const vals = series.map((d) => d.value)
  const yAxis = niceAxis(Math.min(0, ...vals), Math.max(0, ...vals), 5)
  const sy = (v: number): number => PAD_T + PLOT_H - ((v - yAxis.min) / (yAxis.max - yAxis.min || 1)) * PLOT_H
  for (const v of tickValues(yAxis.min, yAxis.max, yAxis.step)) {
    parts.push(`<line x1="${PAD_L}" x2="${W - PAD_R}" y1="${sy(v).toFixed(2)}" y2="${sy(v).toFixed(2)}" stroke="#e2e8f0" stroke-width="1"/>`)
    parts.push(`<text x="${PAD_L - 6}" y="${(sy(v) + 3).toFixed(2)}" font-size="10" fill="#64748b" text-anchor="end">${escHtml(fmtTick(v))}</text>`)
  }
  const stepX = PLOT_W / Math.max(1, series.length)
  const barW = Math.max(2, Math.min(46, stepX * 0.68))
  const labelEvery = Math.max(1, Math.ceil(series.length / 14))
  const zeroY = sy(0)
  if (chartType === 'bar') {
    series.forEach((d, i) => {
      const x = PAD_L + stepX * i + (stepX - barW) / 2
      const y = Math.min(sy(d.value), zeroY)
      const h = Math.max(1, Math.abs(zeroY - sy(d.value)))
      parts.push(`<rect x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${barW.toFixed(2)}" height="${h.toFixed(2)}" fill="#2563eb" fill-opacity="0.85" rx="2"><title>${escHtml(`${d.label}: ${fmtTick(d.value)}`)}</title></rect>`)
    })
  } else {
    const points = series.map((d, i) => ({ x: PAD_L + stepX * i + stepX / 2, y: sy(d.value) }))
    const pathD = points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(2)} ${p.y.toFixed(2)}`).join(' ')
    parts.push(`<path d="${pathD}" fill="none" stroke="#2563eb" stroke-width="2"/>`)
    points.forEach((p, i) => {
      const d = series[i]!
      parts.push(`<circle cx="${p.x.toFixed(2)}" cy="${p.y.toFixed(2)}" r="3" fill="#ffffff" stroke="#2563eb" stroke-width="1.6"><title>${escHtml(`${d.label}: ${fmtTick(d.value)}`)}</title></circle>`)
    })
  }
  parts.push(`<line x1="${PAD_L}" x2="${W - PAD_R}" y1="${zeroY.toFixed(2)}" y2="${zeroY.toFixed(2)}" stroke="#94a3b8" stroke-width="1"/>`)
  series.forEach((d, i) => {
    if (i % labelEvery !== 0) return
    parts.push(`<text x="${(PAD_L + stepX * i + stepX / 2).toFixed(2)}" y="${PAD_T + PLOT_H + 15}" font-size="10" fill="#64748b" text-anchor="middle">${escHtml(shortLabel(d.label, 8))}</text>`)
  })
  parts.push(`<text x="${(W / 2).toFixed(1)}" y="${H - 5}" font-size="10" fill="#64748b" text-anchor="middle">${xName}</text>`)
  parts.push(`<text x="12" y="${(H / 2).toFixed(1)}" font-size="10" fill="#64748b" text-anchor="middle" transform="rotate(-90 12 ${(H / 2).toFixed(1)})">${yName}</text>`)
  parts.push('</svg>')
  return parts.join('')
}

/* ------------------------------------------------------------------ */
/* 表格 HTML                                                           */
/* ------------------------------------------------------------------ */

function resultTableHtml(res: DocCachedResult, maxRows: number): string {
  if (res.columns.length === 0) return '<div class="note">结果没有列。</div>'
  const total = Math.max(res.rowCount, res.rows.length)
  const shownRows = res.rows.slice(0, maxRows)
  const cells = (row: unknown[]): string =>
    `<tr>${res.columns.map((_, i) => `<td>${escHtml(clipText(cellText(row[i]), 300))}</td>`).join('')}</tr>`
  let html = `<div class="table-wrap"><table><thead><tr>${res.columns
    .map((c) => `<th title="${escHtml(`${c.name} · ${c.type}`)}">${escHtml(c.name)}</th>`)
    .join('')}</tr></thead><tbody>${shownRows.map(cells).join('')}</tbody></table></div>`
  if (res.rows.length > shownRows.length || total > shownRows.length) {
    html += `<div class="note">已截断，仅展示前 ${shownRows.length} 行（共 ${total} 行）</div>`
  }
  return html
}

function chartSpecHtml(
  res: DocCachedResult,
  spec: DocChartSpec,
  snapshot: boolean,
): string {
  const svg = chartSvgString(res.columns, res.rows, spec)
  if (!svg) {
    return `<div class="note">图表无可绘制数据（需配置有效的 X/Y 字段且结果包含数值）。</div>`
  }
  const note = snapshot ? '<div class="note">（使用上次保存的快照结果）</div>' : ''
  return `<div class="chart">${svg}</div>${note}`
}

function resultStatusLine(res: DocCachedResult, source: ExportResultSource, prefix: string): string {
  if (res.error) {
    return `<div class="status err">${escHtml(prefix)}查询失败：${escHtml(res.error)}</div>`
  }
  const trunc = res.truncated ? ` · 已截断${res.truncatedReason === 'byteLimit' ? '（响应字节预算）' : ''}` : ''
  const snap = source === 'snapshot' ? ' · 使用上次保存的快照结果' : ''
  return `<div class="status${source === 'snapshot' ? ' snap' : ''}">${escHtml(prefix)}${res.rowCount} 行 · ${Math.round(res.elapsedMs)} ms${escHtml(trunc)}${escHtml(snap)}</div>`
}

function resolveFrom(
  doc: NotebookFile,
  results: ResultLookup,
  cellId: string,
): ResolvedResult | null {
  const live = results[cellId]
  if (live) return { result: live, source: 'live' }
  const snap = doc.snapshot?.cells[cellId]
  if (snap) return { result: snap, source: 'snapshot' }
  return null
}

/* ------------------------------------------------------------------ */
/* Notebook exports                                                    */
/* ------------------------------------------------------------------ */

export interface NotebookHtmlOptions {
  mode: 'full' | 'report'
  now?: string
}

function buildNotebookHtml(doc: NotebookFile, results: ResultLookup, mode: 'full' | 'report', tableRows: number, degraded: boolean): string {
  const parts: string[] = []
  parts.push(`<header><h1>${escHtml(doc.meta.title)}</h1><div class="sub">${doc.meta.description ? `${escHtml(doc.meta.description)} · ` : ''}${escHtml(mode === 'report' ? 'HTML 报告（仅结果）' : '笔记本导出（代码和结果）')}</div></header>`)
  if (degraded) parts.push('<div class="note">内容较大，已缩减表格展示行数以控制导出体积。</div>')
  if (doc.meta.description && mode === 'report') {
    // 描述已在 header 展示
  }
  let sqlIndex = 0
  doc.cells.forEach((cell) => {
    if (cell.type === 'markdown') {
      const html = renderMarkdownToHtml(parseMarkdown(cell.source), { stripImages: true, forbidRelativeLinks: true })
      parts.push(`<section class="cell md">${html}</section>`)
      return
    }
    sqlIndex += 1
    const title = cell.title?.trim() || `SQL ${sqlIndex}`
    const resolved = resolveFrom(doc, results, cell.id)
    const pieces: string[] = [`<h2>${escHtml(title)}</h2>`]
    if (mode === 'full') {
      pieces.push(`<pre><code class="language-sql">${escHtml(cell.source)}</code></pre>`)
    }
    if (resolved) {
      pieces.push(resultStatusLine(resolved.result, resolved.source, ''))
      if (resolved.result.error) {
        // 错误已在状态行展示
      } else {
        if (cell.chart && resolved.result.rows.length > 0) {
          pieces.push(chartSpecHtml(resolved.result, cell.chart, resolved.source === 'snapshot'))
        }
        const rows = Math.min(tableRows, resolved.result.rows.length)
        if (rows > 0 || resolved.result.columns.length > 0) {
          pieces.push(resultTableHtml(resolved.result, rows))
        }
      }
    } else {
      pieces.push(`<div class="status">未运行</div>`)
    }
    parts.push(`<section class="cell">${pieces.join('')}</section>`)
  })
  const exportedAt = doc.meta.updatedAt || new Date(0).toISOString()
  parts.push(`<footer>${escHtml(doc.meta.title)} · 导出时间 ${escHtml(exportedAt)}</footer>`)
  return buildHtmlDocument(doc.meta.title, parts.join('\n'))
}

function guardExportSize(build: (tableRows: number, degraded: boolean) => string): string {
  const attempts: Array<[number, boolean]> = [[500, false], [200, true], [100, true]]
  for (const [rows, degraded] of attempts) {
    const html = build(rows, degraded)
    if (utf8ByteLength(html) <= EXPORT_MAX_BYTES) return html
  }
  throw new ExportError('EXPORT_TOO_LARGE', '导出内容超过 8MB 上限，请减少结果行数或拆分为多个文件')
}

/** E1（mode='full'，代码和结果）/ E2（mode='report'，只要结果）。 */
export function exportNotebookHtml(doc: NotebookFile, results: ResultLookup = {}, opts: NotebookHtmlOptions = { mode: 'full' }): string {
  return guardExportSize((tableRows, degraded) => buildNotebookHtml(doc, results, opts.mode, tableRows, degraded))
}

function toIpynbSource(text: string): string[] {
  if (text === '') return []
  const parts = text.split('\n')
  if (parts[parts.length - 1] === '') parts.pop()
  return parts.map((p, i) => (i < parts.length - 1 ? `${p}\n` : p))
}

function tsvAligned(res: DocCachedResult, maxRows: number): string {
  const cols = res.columns
  if (cols.length === 0) return ''
  const rows = res.rows.slice(0, maxRows)
  const widths = cols.map((c) => c.name.length)
  for (const row of rows) {
    cols.forEach((_, i) => {
      const s = cellText(row[i])
      if (s.length > widths[i]!) widths[i] = Math.min(s.length, 40)
    })
  }
  const pad = (s: string, w: number): string => {
    const clipped = s.length > w ? `${s.slice(0, Math.max(0, w - 1))}…` : s
    const fill = Math.max(0, w - clipped.length)
    return clipped + ' '.repeat(fill)
  }
  const lines: string[] = [cols.map((c, i) => pad(c.name, widths[i]!)).join('  ')]
  for (const row of rows) {
    lines.push(cols.map((_, i) => pad(cellText(row[i]), widths[i]!)).join('  '))
  }
  return lines.join('\n')
}

/** E3：导出 Jupyter 笔记本（nbformat 4.5，零依赖手工构造）。 */
export function exportNotebookIpynb(doc: NotebookFile, results: ResultLookup = {}, now: string = new Date().toISOString()): string {
  const usedIds = new Set<string>()
  const safeCellId = (raw: string, index: number): string => {
    let candidate = /^[a-zA-Z0-9_-]{1,64}$/.test(raw) ? raw : `cell-${index + 1}`
    if (usedIds.has(candidate)) {
      let n = index + 1
      do {
        candidate = `cell-${n}`
        n += 1
      } while (usedIds.has(candidate))
    }
    usedIds.add(candidate)
    return candidate
  }
  let execCount = 0
  const cells: Array<Record<string, unknown>> = []
  doc.cells.forEach((cell, index) => {
    const id = safeCellId(cell.id, index)
    if (cell.type === 'markdown') {
      cells.push({
        cell_type: 'markdown',
        id,
        metadata: {},
        source: toIpynbSource(cell.source),
      })
      return
    }
    const resolved = resolveFrom(doc, results, cell.id)
    const metadata: Record<string, unknown> = { duckmap: { type: 'sql', ...(cell.title ? { title: cell.title } : {}), ...(cell.chart ? { chart: cell.chart } : {}) } }
    if (!resolved) {
      cells.push({
        cell_type: 'code',
        execution_count: null,
        id,
        metadata,
        outputs: [],
        source: toIpynbSource(cell.source),
      })
      return
    }
    execCount += 1
    const res = resolved.result
    if (res.error) {
      cells.push({
        cell_type: 'code',
        execution_count: execCount,
        id,
        metadata,
        outputs: [{
          output_type: 'error',
          ename: 'SQL_ERROR',
          evalue: res.error,
          traceback: [res.error],
        }],
        source: toIpynbSource(cell.source),
      })
      return
    }
    const rowsLimited = res.rows.slice(0, 100)
    const jsonTable = {
      columns: res.columns,
      rows: rowsLimited,
      rowCount: res.rowCount,
    }
    const tableBytes = utf8ByteLength(JSON.stringify(jsonTable))
    const fitsJson = res.rows.length <= 100 && tableBytes <= 200_000
    const textLines = tsvAligned(res, 100).split('\n')
    if (!fitsJson || res.rows.length > 100) {
      textLines.push(`… 已截断，仅展示前 ${Math.min(100, res.rows.length)} 行（共 ${res.rowCount} 行）`)
    }
    const textPlain = toIpynbSource(textLines.join('\n'))
    const data: Record<string, unknown> = { 'text/plain': textPlain }
    if (fitsJson) data['application/vnd.duckmap.table+json'] = jsonTable
    cells.push({
      cell_type: 'code',
      execution_count: execCount,
      id,
      metadata,
      outputs: [{
        output_type: 'execute_result',
        execution_count: execCount,
        metadata: {},
        data,
      }],
      source: toIpynbSource(cell.source),
    })
  })
  const nb = {
    cells,
    metadata: {
      kernelspec: { display_name: 'SQL', language: 'sql', name: 'sql' },
      language_info: { name: 'sql' },
      duckmap: { format: NB_FORMAT, exportedAt: now, sourceTitle: doc.meta.title },
    },
    nbformat: 4,
    nbformat_minor: 5,
  }
  return `${JSON.stringify(nb, null, 2)}\n`
}

function mdCellEscape(v: unknown): string {
  return cellText(v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

function markdownTable(res: DocCachedResult, maxRows: number): string {
  if (res.columns.length === 0) return '_（结果没有列）_'
  const cols = res.columns
  const lines: string[] = []
  lines.push(`| ${cols.map((c) => mdCellEscape(c.name)).join(' | ')} |`)
  lines.push(`| ${cols.map(() => '---').join(' | ')} |`)
  const rows = res.rows.slice(0, maxRows)
  for (const row of rows) {
    lines.push(`| ${cols.map((_, i) => mdCellEscape(row[i])).join(' | ')} |`)
  }
  const total = Math.max(res.rowCount, res.rows.length)
  if (res.rows.length > rows.length || total > rows.length) {
    lines.push('')
    lines.push(`> 已截断，仅展示前 ${rows.length} 行（共 ${total} 行）`)
  }
  return lines.join('\n')
}

/** E4：导出 Markdown 文本。 */
export function exportNotebookMarkdown(doc: NotebookFile, results: ResultLookup = {}): string {
  const parts: string[] = []
  if (doc.meta.description) parts.push(`_${doc.meta.description}_`)
  let sqlIndex = 0
  for (const cell of doc.cells) {
    if (cell.type === 'markdown') {
      parts.push(cell.source.trim())
      continue
    }
    sqlIndex += 1
    const title = cell.title?.trim() || `SQL ${sqlIndex}`
    const resolved = resolveFrom(doc, results, cell.id)
    const pieces: string[] = [`### ${title}`, '', '```sql', cell.source.replace(/\n+$/, ''), '```']
    if (resolved) {
      const res = resolved.result
      if (sourceIsSnapshot(resolved)) pieces.push('', `> 使用上次保存的快照结果（${res.ranAt}）`)
      if (res.error) {
        pieces.push('', `**查询失败**：${res.error}`)
      } else {
        if (cell.chart) {
          pieces.push('', `> 图表：${cell.chart.kind}${cell.chart.xField ? ` · X=${cell.chart.xField}` : ''}${cell.chart.yField ? ` · Y=${cell.chart.yField}` : ''}（共 ${res.rowCount} 行）`)
        }
        pieces.push('', markdownTable(res, 100))
      }
    } else {
      pieces.push('', '_未运行_')
    }
    parts.push(pieces.join('\n'))
  }
  return `${parts.join('\n\n').trim()}\n`
}

function sourceIsSnapshot(r: ResolvedResult): boolean {
  return r.source === 'snapshot'
}

/* ------------------------------------------------------------------ */
/* Dashboard export                                                    */
/* ------------------------------------------------------------------ */

export interface DashboardFormatOptions {
  decimals?: number
  prefix?: string
  suffix?: string
  compact?: boolean
}

function compactNumber(n: number, zh: boolean): string {
  const abs = Math.abs(n)
  if (abs >= 1e8) return `${(n / 1e8).toFixed(2).replace(/\.?0+$/, '')}亿`
  if (abs >= 1e4) return `${(n / 1e4).toFixed(2).replace(/\.?0+$/, '')}万`
  void zh
  return ''
}

/** KPI 数值格式化（导出与看板 UI 共用）。 */
export function formatKpiValue(raw: unknown, fmt: DashboardFormatOptions | undefined, compactMode: 'zh' | 'en' = 'zh', locale = 'zh-CN'): string {
  const decimals = fmt?.decimals
  const prefix = fmt?.prefix ?? ''
  const suffix = fmt?.suffix ?? ''
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (fmt?.compact) {
      const abs = Math.abs(raw)
      if (compactMode === 'zh') {
        if (abs >= 1e8) return `${prefix}${(raw / 1e8).toFixed(decimals ?? 2).replace(/\.?0+$/, '')}亿${suffix}`
        if (abs >= 1e4) return `${prefix}${(raw / 1e4).toFixed(decimals ?? 2).replace(/\.?0+$/, '')}万${suffix}`
      } else {
        if (abs >= 1e9) return `${prefix}${(raw / 1e9).toFixed(decimals ?? 2).replace(/\.?0+$/, '')}B${suffix}`
        if (abs >= 1e6) return `${prefix}${(raw / 1e6).toFixed(decimals ?? 2).replace(/\.?0+$/, '')}M${suffix}`
        if (abs >= 1e3) return `${prefix}${(raw / 1e3).toFixed(decimals ?? 2).replace(/\.?0+$/, '')}K${suffix}`
      }
    }
    const str = decimals !== undefined
      ? raw.toLocaleString(locale, { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
      : raw.toLocaleString(locale, { maximumFractionDigits: 6 })
    return `${prefix}${str}${suffix}`
  }
  if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) {
    const n = Number(raw)
    const asNum = formatKpiValue(n, fmt, compactMode, locale)
    return asNum
  }
  if (raw === null || raw === undefined) return '—'
  return `${prefix}${cellText(raw)}${suffix}`
}

function findColIndex(cols: DocResultColumn[], field: string | undefined): number {
  if (!field) return -1
  const idx = cols.findIndex((c) => c.name === field)
  return idx
}

function dashboardCardHtml(
  card: DashboardCard,
  doc: DashboardFile,
  results: ResultLookup,
  tableRows: number,
  includeSql: boolean,
): string {
  const w = Math.max(1, Math.min(12, card.layout.w))
  const style = `grid-column:span ${w}`
  const parts: string[] = []
  if (card.type === 'markdown') {
    const variant = card.variant ?? 'note'
    const html = renderMarkdownToHtml(parseMarkdown(card.markdown), { stripImages: true, forbidRelativeLinks: true })
    parts.push(`<section class="dash-card markdown variant-${escHtml(variant)}" style="${style}">`)
    if (card.title) parts.push(`<h3 class="card-title">${escHtml(card.title)}</h3>`)
    parts.push(`<div class="md">${html}</div></section>`)
    return parts.join('')
  }
  const live = results[card.id]
  const snapRes = doc.snapshot?.cards[card.id]
  const resolved: ResolvedResult | null = live ? { result: live, source: 'live' } : snapRes ? { result: snapRes, source: 'snapshot' } : null
  const title = card.title || (card.type === 'kpi' ? 'KPI' : card.type === 'chart' ? '图表' : '表格')
  parts.push(`<section class="dash-card ${card.type}" style="${style}">`)
  parts.push(`<h3 class="card-title">${escHtml(title)}</h3>`)
  if (!resolved) {
    parts.push('<div class="unrefreshed">未刷新</div>')
  } else if (resolved.result.error) {
    parts.push(`<div class="card-error">查询失败：${escHtml(resolved.result.error)}</div>`)
  } else if (card.type === 'kpi') {
    const res = resolved.result
    const firstRow = res.rows[0]
    const valIdx = findColIndex(res.columns, card.valueField)
    const idx = valIdx >= 0 ? valIdx : 0
    const value = firstRow ? firstRow[idx] : null
    parts.push(`<div class="kpi-value">${escHtml(formatKpiValue(value, card.format))}</div>`)
    if (card.subtitleField) {
      const sIdx = findColIndex(res.columns, card.subtitleField)
      if (sIdx >= 0 && firstRow) {
        parts.push(`<div class="kpi-sub">${escHtml(cellText(firstRow[sIdx]))}</div>`)
      }
    }
    if (resolved.source === 'snapshot') parts.push('<div class="note">上次快照</div>')
  } else if (card.type === 'chart') {
    const res = resolved.result
    const svg = chartSvgString(res.columns, res.rows, { kind: card.chart.kind, xField: card.chart.xField, yField: card.chart.yField })
    if (svg) {
      parts.push(`<div class="chart">${svg}</div>`)
      if (resolved.source === 'snapshot') parts.push('<div class="note">上次快照</div>')
    } else {
      parts.push('<div class="unrefreshed">图表无可绘制数据（请检查 X/Y 字段与结果）。</div>')
    }
  } else {
    const res = resolved.result
    let cols = res.columns.map((c, i) => ({ c, i }))
    if (card.columns && card.columns.length > 0) {
      const wanted = new Set(card.columns)
      cols = cols.filter(({ c }) => wanted.has(c.name))
    } else {
      const nonGeom = cols.filter(({ c }) => !(c.isGeometry || /^GEOMETRY/i.test(c.type)))
      if (nonGeom.length > 0) cols = nonGeom
    }
    const total = Math.max(res.rowCount, res.rows.length)
    const buildTable = (rowsSlice: unknown[][]): string =>
      `<div class="table-wrap"><table><thead><tr>${cols.map(({ c }) => `<th>${escHtml(c.name)}</th>`).join('')}</tr></thead><tbody>${rowsSlice
        .map((row) => `<tr>${cols.map(({ i }) => `<td>${escHtml(clipText(cellText(row[i]), 300))}</td>`).join('')}</tr>`)
        .join('')}</tbody></table></div>`
    if (cols.length === 0) {
      parts.push('<div class="unrefreshed">没有可显示的列</div>')
    } else if (res.rows.length <= Math.min(200, tableRows)) {
      parts.push(buildTable(res.rows.slice(0, tableRows)))
    } else {
      const firstCount = Math.min(200, tableRows)
      parts.push(buildTable(res.rows.slice(0, firstCount)))
      const rest = res.rows.slice(firstCount, Math.min(500, tableRows))
      if (rest.length > 0) {
        parts.push(`<details><summary>展开其余 ${rest.length} 行</summary>${buildTable(rest)}</details>`)
      }
      if (res.rows.length > firstCount + rest.length || total > firstCount + rest.length) {
        parts.push(`<div class="note">已截断，共 ${total} 行</div>`)
      }
    }
    if (resolved.source === 'snapshot') parts.push('<div class="note">上次快照</div>')
  }
  if (includeSql) {
    parts.push(`<details class="dash-sql"><summary>SQL</summary><pre><code>${escHtml(card.sql)}</code></pre></details>`)
  }
  parts.push('</section>')
  return parts.join('')
}

function buildDashboardHtml(doc: DashboardFile, results: ResultLookup, tableRows: number, degraded: boolean, includeSql: boolean): string {
  const cards = doc.cards.map((c) => dashboardCardHtml(c, doc, results, tableRows, includeSql)).join('\n')
  const updated = doc.meta.updatedAt || new Date(0).toISOString()
  const ranTimes = new Set<string>()
  for (const res of Object.values(results)) if (res?.ranAt) ranTimes.add(res.ranAt)
  for (const res of Object.values(doc.snapshot?.cards ?? {})) if (res?.ranAt) ranTimes.add(res.ranAt)
  const parts: string[] = [
    `<header class="dash-head"><h1>${escHtml(doc.meta.title)}</h1><div class="sub">${doc.meta.description ? `${escHtml(doc.meta.description)} · ` : ''}离线看板导出</div></header>`,
  ]
  if (degraded) parts.push('<div class="note">内容较大，已缩减表格展示行数以控制导出体积。</div>')
  if (doc.cards.length === 0) {
    parts.push('<div class="note">空白看板：暂无卡片。</div>')
  } else {
    parts.push(`<div class="dash-grid">${cards}</div>`)
  }
  parts.push(`<footer>文档更新：${escHtml(updated)} · 导出时间：${escHtml(new Date().toISOString())}${ranTimes.size > 0 ? ` · 卡片刷新时间：${escHtml([...ranTimes].sort().join(' / '))}` : ''}</footer>`)
  return buildHtmlDocument(doc.meta.title, parts.join('\n'))
}

export interface DashboardHtmlOptions {
  includeSql?: boolean
}

/** 看板离线 HTML 导出（12 栏 CSS Grid、零脚本、CSP、大表截断）。 */
export function exportDashboardHtml(doc: DashboardFile, results: ResultLookup = {}, opts: DashboardHtmlOptions = {}): string {
  const includeSql = opts.includeSql === true
  return guardExportSize((tableRows, degraded) => buildDashboardHtml(doc, results, tableRows, degraded, includeSql))
}

/** 导出文件名：标题去非法字符 + 指定扩展名。 */
export function exportFileNameFor(title: string, ext: 'html' | 'ipynb' | 'md'): string {
  const base = String(title || 'export')
    .replace(/[\x00-\x1f\x7f<>:"|?*\\/]/g, '')
    .replace(/^[\s.]+|[\s.]+$/g, '')
    .slice(0, 80) || 'export'
  return `${base}.${ext}`
}
