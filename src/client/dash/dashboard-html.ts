/**
 * 看板离线 HTML 生成器（复用 studio-docs/exporters 纯字符串实现，零脚本 + CSP）。
 * Offline dashboard HTML generator (reuses the pure string exporter; script-free + CSP).
 */
import {
  exportDashboardHtml,
  exportFileNameFor,
  type DashboardFile,
  type DashboardHtmlOptions,
  type ResultLookup,
} from '../../studio-docs/index.js'

export function renderDashboardHtml(
  doc: DashboardFile,
  results: ResultLookup = {},
  opts: DashboardHtmlOptions = {},
): string {
  return exportDashboardHtml(doc, results, opts)
}

export function dashboardExportFileName(doc: DashboardFile, ext: 'html' | 'ipynb' | 'md' = 'html'): string {
  return exportFileNameFor(doc.meta.title || 'dashboard', ext)
}

export type { DashboardHtmlOptions, ResultLookup }
