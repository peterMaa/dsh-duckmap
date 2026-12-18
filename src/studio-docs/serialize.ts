/**
 * `.nb` / `.dash` 文档的稳定序列化与解析（字段顺序固定、2 空格缩进、结尾换行）。
 * Stable serialization and parsing for `.nb` / `.dash` documents (fixed field order, 2-space indent, trailing newline).
 */
import {
  NB_FORMAT,
  DASH_FORMAT,
  DOC_SCHEMA_VERSION,
  validateNotebookDoc,
  validateDashboardDoc,
  type DocCachedResult,
  type DocValidationError,
  type NotebookCell,
  type NotebookFile,
  type NotebookMeta,
  type NotebookSnapshot,
  type DashboardCard,
  type DashboardFile,
  type DashboardMeta,
  type WorkspaceDocKind,
} from './schema.js'

function stableCachedResult(r: DocCachedResult): DocCachedResult {
  return {
    columns: r.columns.map((c) => ({
      name: c.name,
      type: c.type,
      ...(c.isGeometry !== undefined ? { isGeometry: c.isGeometry } : {}),
      ...(c.isNumeric !== undefined ? { isNumeric: c.isNumeric } : {}),
    })),
    rows: r.rows.map((row) => row.slice()),
    rowCount: r.rowCount,
    ...(r.truncated !== undefined ? { truncated: r.truncated } : {}),
    ...(r.truncatedReason !== undefined ? { truncatedReason: r.truncatedReason } : {}),
    elapsedMs: r.elapsedMs,
    ranAt: r.ranAt,
    ...(r.error !== undefined ? { error: r.error } : {}),
  }
}

function stableNotebookMeta(m: NotebookMeta): NotebookMeta {
  return {
    title: m.title,
    ...(m.description !== undefined ? { description: m.description } : {}),
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
    ...(m.linkedProject !== undefined ? { linkedProject: m.linkedProject } : {}),
    ...(m.defaultMaxRows !== undefined ? { defaultMaxRows: m.defaultMaxRows } : {}),
    ...(m.extensions !== undefined ? { extensions: { ...m.extensions } } : {}),
  }
}

function stableNotebookCell(c: NotebookCell): NotebookCell {
  if (c.type === 'markdown') {
    return {
      id: c.id,
      type: 'markdown',
      source: c.source,
      ...(c.collapsed !== undefined ? { collapsed: c.collapsed } : {}),
    }
  }
  return {
    id: c.id,
    type: 'sql',
    source: c.source,
    ...(c.title !== undefined ? { title: c.title } : {}),
    ...(c.maxRows !== undefined ? { maxRows: c.maxRows } : {}),
    ...(c.cacheResult !== undefined ? { cacheResult: c.cacheResult } : {}),
    ...(c.chart !== undefined && c.chart !== null
      ? {
          chart: {
            kind: c.chart.kind,
            ...(c.chart.xField !== undefined ? { xField: c.chart.xField } : {}),
            ...(c.chart.yField !== undefined ? { yField: c.chart.yField } : {}),
          },
        }
      : c.chart === null
        ? { chart: null }
        : {}),
  }
}

function stableNotebookSnapshot(s: NotebookSnapshot): NotebookSnapshot {
  const cells: Record<string, DocCachedResult> = {}
  for (const [id, res] of Object.entries(s.cells)) cells[id] = stableCachedResult(res)
  return { capturedAt: s.capturedAt, cells }
}

/** 构造稳定字段顺序的笔记本 JSON 对象（不修改入参）。 */
export function buildNotebookObject(doc: NotebookFile): NotebookFile {
  return {
    format: NB_FORMAT,
    schemaVersion: DOC_SCHEMA_VERSION,
    meta: stableNotebookMeta(doc.meta),
    cells: doc.cells.map(stableNotebookCell),
    ...(doc.snapshot ? { snapshot: stableNotebookSnapshot(doc.snapshot) } : {}),
  }
}

/** 序列化笔记本：稳定字段顺序、2 空格缩进、结尾换行。 */
export function serializeNotebook(doc: NotebookFile): string {
  return `${JSON.stringify(buildNotebookObject(doc), null, 2)}\n`
}

function stableDashboardMeta(m: DashboardMeta): DashboardMeta {
  return {
    title: m.title,
    ...(m.description !== undefined ? { description: m.description } : {}),
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
    ...(m.linkedProject !== undefined ? { linkedProject: m.linkedProject } : {}),
    ...(m.refreshOnOpen !== undefined ? { refreshOnOpen: m.refreshOnOpen } : {}),
    ...(m.extensions !== undefined ? { extensions: { ...m.extensions } } : {}),
  }
}

function stableDashboardCard(c: DashboardCard): DashboardCard {
  const layout = { w: c.layout.w, ...(c.layout.h !== undefined ? { h: c.layout.h } : {}) }
  if (c.type === 'markdown') {
    return {
      id: c.id,
      type: 'markdown',
      ...(c.title !== undefined ? { title: c.title } : {}),
      layout,
      markdown: c.markdown,
      ...(c.variant !== undefined ? { variant: c.variant } : {}),
    }
  }
  if (c.type === 'kpi') {
    return {
      id: c.id,
      type: 'kpi',
      ...(c.title !== undefined ? { title: c.title } : {}),
      layout,
      sql: c.sql,
      ...(c.valueField !== undefined ? { valueField: c.valueField } : {}),
      ...(c.subtitleField !== undefined ? { subtitleField: c.subtitleField } : {}),
      ...(c.format !== undefined
        ? {
            format: {
              ...(c.format.decimals !== undefined ? { decimals: c.format.decimals } : {}),
              ...(c.format.prefix !== undefined ? { prefix: c.format.prefix } : {}),
              ...(c.format.suffix !== undefined ? { suffix: c.format.suffix } : {}),
              ...(c.format.compact !== undefined ? { compact: c.format.compact } : {}),
            },
          }
        : {}),
      ...(c.maxRows !== undefined ? { maxRows: c.maxRows } : {}),
    }
  }
  if (c.type === 'chart') {
    return {
      id: c.id,
      type: 'chart',
      ...(c.title !== undefined ? { title: c.title } : {}),
      layout,
      sql: c.sql,
      chart: { kind: c.chart.kind, xField: c.chart.xField, yField: c.chart.yField },
      ...(c.maxRows !== undefined ? { maxRows: c.maxRows } : {}),
    }
  }
  return {
    id: c.id,
    type: 'table',
    ...(c.title !== undefined ? { title: c.title } : {}),
    layout,
    sql: c.sql,
    ...(c.columns !== undefined ? { columns: c.columns.slice() } : {}),
    ...(c.pageSize !== undefined ? { pageSize: c.pageSize } : {}),
    ...(c.maxRows !== undefined ? { maxRows: c.maxRows } : {}),
    ...(c.geometry !== undefined
      ? {
          geometry: {
            ...(c.geometry.highlight !== undefined ? { highlight: c.geometry.highlight } : {}),
            ...(c.geometry.fit !== undefined ? { fit: c.geometry.fit } : {}),
          },
        }
      : {}),
  }
}

/** 构造稳定字段顺序的看板 JSON 对象（不修改入参）。 */
export function buildDashboardObject(doc: DashboardFile): DashboardFile {
  return {
    format: DASH_FORMAT,
    schemaVersion: DOC_SCHEMA_VERSION,
    meta: stableDashboardMeta(doc.meta),
    cards: doc.cards.map(stableDashboardCard),
    ...(doc.snapshot
      ? {
          snapshot: {
            capturedAt: doc.snapshot.capturedAt,
            cards: Object.fromEntries(
              Object.entries(doc.snapshot.cards).map(([id, res]) => [id, stableCachedResult(res)]),
            ),
          },
        }
      : {}),
  }
}

/** 序列化看板：稳定字段顺序、2 空格缩进、结尾换行。 */
export function serializeDashboard(doc: DashboardFile): string {
  return `${JSON.stringify(buildDashboardObject(doc), null, 2)}\n`
}

export type ParseDocResult<T> =
  | { ok: true; doc: T }
  | { ok: false; errors: DocValidationError[] }

function parseJsonText(text: string): { ok: true; value: unknown } | { ok: false; errors: DocValidationError[] } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch (err) {
    return {
      ok: false,
      errors: [{
        path: '$',
        code: 'JSON_PARSE',
        message: `JSON 解析失败：${err instanceof Error ? err.message : String(err)}`,
      }],
    }
  }
}

/** 解析并校验 `.nb` 文本。 */
export function parseNotebookText(text: string): ParseDocResult<NotebookFile> {
  const parsed = parseJsonText(text)
  if (!parsed.ok) return parsed
  return validateNotebookDoc(parsed.value)
}

/** 解析并校验 `.dash` 文本。 */
export function parseDashboardText(text: string): ParseDocResult<DashboardFile> {
  const parsed = parseJsonText(text)
  if (!parsed.ok) return parsed
  return validateDashboardDoc(parsed.value)
}

/** 按类型解析文本（`.sql` 直接返回原文本）。 */
export function parseDocText(kind: WorkspaceDocKind, text: string): ParseDocResult<string | NotebookFile | DashboardFile> {
  if (kind === 'sql') return { ok: true, doc: text }
  if (kind === 'nb') return parseNotebookText(text)
  return parseDashboardText(text)
}

/** 解析 JSON 文本用于编辑（不校验 schema；失败返回错误消息）。 */
export function formatJsonText(text: string): { ok: true; text: string } | { ok: false; message: string } {
  try {
    const value = JSON.parse(text) as unknown
    return { ok: true, text: `${JSON.stringify(value, null, 2)}\n` }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}
