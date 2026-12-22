/**
 * SQL Console 统一多类型标签模型（查询 .sql / 笔记本 .nb / 看板 .dash）：纯函数 reducer，无 React/CM 依赖。
 * Unified multi-kind Studio tab model with pure reducers (query / notebook / dashboard).
 */
import {
  DOC_KIND_LIMITS,
  createBlankDashboard,
  createNotebookTemplate,
  createDashboardTemplate,
  docTitleFromPath,
  parseNotebookText,
  parseDashboardText,
  serializeDashboard,
  serializeNotebook,
  stripOversizedSnapshot,
  toCachedResult,
  validateDashboardDoc,
  validateNotebookDoc,
  type DashboardCard,
  type DashboardFile,
  type DashboardTemplateId,
  type DocCachedResult,
  type DocValidationError,
  type NotebookCell,
  type NotebookFile,
  type NotebookSqlCell,
  type WorkspaceDocKind,
} from '../../studio-docs/index.js'
import type { ResultSetState, StudioProfileResponse, StudioQueryResponse } from './types.js'

export type StudioTabKind = 'query' | 'notebook' | 'dashboard'
export type RunMode = 'single' | 'all' | null
export type CellRunStatus = 'idle' | 'queued' | 'running' | 'success' | 'error' | 'cancelled'

export interface TabBase {
  id: number
  kind: StudioTabKind
  /** 未保存时为「未命名查询」等；保存后为文件名（无扩展名）。 */
  title: string
  /** 工作区相对 POSIX 路径；未保存为 undefined。 */
  filePath?: string
  mtimeMs?: number
  hash?: string
  /** 上次保存的规范化文本（用于 dirty 计算与冲突检测）。 */
  savedText: string
  dirty: boolean
  /** 文件被外部删除。 */
  missing?: boolean
  /** 外部修改而本地有未保存改动。 */
  externalChanged?: boolean
  /** 读盘校验错误（容错打开场景）。 */
  loadErrors?: DocValidationError[]
}

export type QueryProfileTarget =
  | { kind: 'relation'; sqlName: string }
  | { kind: 'sql'; sql: string }

export interface QueryTabState extends TabBase {
  kind: 'query'
  sql: string
  lastResult?: ResultSetState
  running?: boolean
  resultError?: string | null
  resultTab?: 'result' | 'chart' | 'overview'
  selectedRow?: number | null
  profile?: StudioProfileResponse | null
  profileLoading?: boolean
  profileError?: string | null
  lastProfileTarget?: QueryProfileTarget | null
  lastProfileLabel?: string | null
}

export interface CellRuntime {
  status: CellRunStatus
  result?: StudioQueryResponse
  /** 来自 .nb 快照的缓存结果（无实时结果时展示）。 */
  snapshot?: DocCachedResult
  error?: { code: string; message: string }
  ranAt?: number
  stale?: boolean
  fromSnapshot?: boolean
}

export interface CardRuntime {
  status: CellRunStatus
  result?: StudioQueryResponse
  snapshot?: DocCachedResult
  error?: { code: string; message: string }
  ranAt?: number
  stale?: boolean
  fromSnapshot?: boolean
}

export interface NotebookTabState extends TabBase {
  kind: 'notebook'
  doc: NotebookFile
  /** 预览 / JSON 源码修复模式（外部无效 JSON 打开时进入 source）。 */
  viewMode: 'preview' | 'source'
  sourceText: string
  validationErrors: DocValidationError[]
  results: Record<string, CellRuntime>
  activeCellId: string | null
  runMode: RunMode
  onError: 'stop' | 'continue'
  runOwner: string | null
}

export interface DashboardTabState extends TabBase {
  kind: 'dashboard'
  doc: DashboardFile
  viewMode: 'preview' | 'source'
  sourceText: string
  results: Record<string, CardRuntime>
  refreshing: boolean
  refreshOwner: string | null
  lastUpdatedAt?: number
  validationErrors: DocValidationError[]
}

export type StudioTab = QueryTabState | NotebookTabState | DashboardTabState

export interface CreateTabOptions {
  id?: number
  title?: string
  sql?: string
  doc?: NotebookFile | DashboardFile
  template?: string
  now?: string
  filePath?: string
  content?: string
  mtimeMs?: number
  hash?: string
  loadErrors?: DocValidationError[]
  sourceText?: string
  viewMode?: 'preview' | 'source'
}

/** 归一化工作区相对 POSIX 路径（去掉 `./`、折叠重复分隔符与 `..`）。 */
export function normalizeRelPath(raw: string): string {
  const s = (raw ?? '').trim().replace(/\\/g, '/')
  const parts = s.split('/')
  const out: string[] = []
  for (const part of parts) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (out.length > 0) out.pop()
      continue
    }
    out.push(part)
  }
  return out.join('/')
}

export function sameRelPath(a: string | undefined | null, b: string | undefined | null): boolean {
  if (!a || !b) return false
  return normalizeRelPath(a) === normalizeRelPath(b)
}

export function kindFromPath(path: string): StudioTabKind | null {
  const m = /\.(sql|nb|dash)$/i.exec(path.trim())
  if (!m?.[1]) return null
  const ext = m[1].toLowerCase()
  return ext === 'sql' ? 'query' : ext === 'nb' ? 'notebook' : 'dashboard'
}

export function docKindForTab(kind: StudioTabKind): WorkspaceDocKind {
  return kind === 'query' ? 'sql' : kind === 'notebook' ? 'nb' : 'dash'
}

export function tabKindForDocKind(kind: WorkspaceDocKind): StudioTabKind {
  return kind === 'sql' ? 'query' : kind === 'nb' ? 'notebook' : 'dashboard'
}

export function defaultExtForTab(kind: StudioTabKind): '.sql' | '.nb' | '.dash' {
  return kind === 'query' ? '.sql' : kind === 'notebook' ? '.nb' : '.dash'
}

export function maxBytesForTab(kind: StudioTabKind): number {
  return DOC_KIND_LIMITS[docKindForTab(kind)]
}

/** 由运行时/快照构建初始 results（仅快照单元格）。 */
export function snapshotRuntimeFromNotebook(doc: NotebookFile): Record<string, CellRuntime> {
  const out: Record<string, CellRuntime> = {}
  const snap = doc.snapshot?.cells
  if (!snap) return out
  for (const cell of doc.cells) {
    if (cell.type !== 'sql') continue
    const cached = snap[cell.id]
    if (cached) {
      out[cell.id] = { status: 'success', snapshot: cached, fromSnapshot: true, stale: false }
    }
  }
  return out
}

export function snapshotRuntimeFromDashboard(doc: DashboardFile): Record<string, CardRuntime> {
  const out: Record<string, CardRuntime> = {}
  const snap = doc.snapshot?.cards
  if (!snap) return out
  for (const card of doc.cards) {
    if (card.type === 'markdown') continue
    const cached = snap[card.id]
    if (cached) out[card.id] = { status: 'success', snapshot: cached, fromSnapshot: true }
  }
  return out
}

/** 序列化标签为当前可编辑文本（用于 dirty 计算/保存基础）。 */
export function serializeTab(tab: StudioTab): string {
  if (tab.kind === 'query') return tab.sql
  if (tab.kind === 'notebook') {
    return tab.viewMode === 'source' ? tab.sourceText : serializeNotebook(tab.doc)
  }
  return tab.viewMode === 'source' ? tab.sourceText : serializeDashboard(tab.doc)
}

export function recomputeDirty<T extends StudioTab>(tab: T): T {
  const dirty = serializeTab(tab) !== tab.savedText
  return dirty === tab.dirty ? tab : { ...tab, dirty }
}

export function createTab(kind: 'query', opts?: CreateTabOptions): QueryTabState
export function createTab(kind: 'notebook', opts?: CreateTabOptions): NotebookTabState
export function createTab(kind: 'dashboard', opts?: CreateTabOptions): DashboardTabState
export function createTab(kind: StudioTabKind, opts?: CreateTabOptions): StudioTab
export function createTab(kind: StudioTabKind, opts: CreateTabOptions = {}): StudioTab {
  const now = opts.now ?? new Date().toISOString()
  const id = opts.id ?? 0
  if (kind === 'query') {
    const sql = opts.sql ?? ''
    const title = opts.title ?? '未命名查询'
    return {
      id,
      kind: 'query',
      title,
      ...(opts.filePath ? { filePath: normalizeRelPath(opts.filePath) } : {}),
      ...(opts.mtimeMs !== undefined ? { mtimeMs: opts.mtimeMs } : {}),
      ...(opts.hash ? { hash: opts.hash } : {}),
      savedText: sql,
      dirty: false,
      sql,
    }
  }
  if (kind === 'notebook') {
    let doc: NotebookFile
    if (opts.doc) doc = opts.doc as NotebookFile
    else {
      const tpl = opts.template === 'analysis' ? 'analysis' : 'blank'
      doc = createNotebookTemplate(tpl, now, opts.title)
    }
    const savedText = serializeNotebook(doc)
    return {
      id,
      kind: 'notebook',
      title: opts.title ?? doc.meta.title,
      ...(opts.filePath ? { filePath: normalizeRelPath(opts.filePath) } : {}),
      ...(opts.mtimeMs !== undefined ? { mtimeMs: opts.mtimeMs } : {}),
      ...(opts.hash ? { hash: opts.hash } : {}),
      savedText,
      dirty: false,
      doc,
      viewMode: opts.viewMode ?? 'preview',
      sourceText: opts.sourceText ?? savedText,
      validationErrors: [],
      results: snapshotRuntimeFromNotebook(doc),
      activeCellId: doc.cells[0]?.id ?? null,
      runMode: null,
      onError: 'stop',
      runOwner: null,
      ...(opts.loadErrors ? { loadErrors: opts.loadErrors } : {}),
    }
  }
  let doc: DashboardFile
  if (opts.doc) doc = opts.doc as DashboardFile
  else {
    const tpl = (opts.template ?? 'blank') as DashboardTemplateId
    doc = createDashboardTemplate(tpl, now, opts.title)
  }
  const savedText = serializeDashboard(doc)
  return {
    id,
    kind: 'dashboard',
    title: opts.title ?? doc.meta.title,
    ...(opts.filePath ? { filePath: normalizeRelPath(opts.filePath) } : {}),
    ...(opts.mtimeMs !== undefined ? { mtimeMs: opts.mtimeMs } : {}),
    ...(opts.hash ? { hash: opts.hash } : {}),
    savedText,
    dirty: false,
    doc,
    viewMode: opts.viewMode ?? 'preview',
    sourceText: opts.sourceText ?? serializeDashboard(doc),
    results: snapshotRuntimeFromDashboard(doc),
    refreshing: false,
    refreshOwner: null,
    validationErrors: [],
    ...(opts.loadErrors ? { loadErrors: opts.loadErrors } : {}),
  }
}

/** 从工作区读盘内容创建标签（规范化 savedText；解析失败时容错）。 */
export function createTabFromFile(
  kind: StudioTabKind,
  filePath: string,
  content: string,
  opts: { id?: number; mtimeMs?: number; hash?: string; now?: string; title?: string } = {},
): StudioTab {
  const normPath = normalizeRelPath(filePath)
  const title = opts.title ?? docTitleFromPath(normPath)
  if (kind === 'query') {
    const tab = createTab('query', { ...opts, filePath: normPath, title, sql: content })
    return { ...tab, savedText: content, dirty: false }
  }
  if (kind === 'notebook') {
    const parsed = parseNotebookText(content)
    if (parsed.ok) {
      const tab = createTab('notebook', { ...opts, filePath: normPath, title, doc: parsed.doc })
      return { ...tab, title, savedText: serializeNotebook(parsed.doc), dirty: false }
    }
    const placeholder = createNotebookTemplate('blank', opts.now ?? new Date().toISOString(), title)
    const tab = createTab('notebook', {
      ...opts,
      filePath: normPath,
      title,
      doc: placeholder,
      sourceText: content,
      viewMode: 'source',
      loadErrors: parsed.errors,
    })
    // 无效 JSON：直接以源码模式打开修复；savedText 为原始文本保证初始 dirty=false
    return {
      ...tab,
      title,
      savedText: content,
      dirty: false,
      viewMode: 'source',
      sourceText: content,
      validationErrors: parsed.errors,
      loadErrors: parsed.errors,
      results: {},
    }
  }
  const parsed = parseDashboardText(content)
  if (parsed.ok) {
    const tab = createTab('dashboard', { ...opts, filePath: normPath, title, doc: parsed.doc })
    return { ...tab, title, savedText: serializeDashboard(parsed.doc), dirty: false }
  }
  const placeholder = createBlankDashboard(opts.now ?? new Date().toISOString(), title)
  const tab = createTab('dashboard', {
    ...opts,
    filePath: normPath,
    title,
    doc: placeholder,
    sourceText: content,
    viewMode: 'source',
    loadErrors: parsed.errors,
  })
  // 无效 JSON：源码模式修复；savedText 为原始文本保证初始 dirty=false
  return {
    ...tab,
    title,
    savedText: content,
    dirty: false,
    viewMode: 'source',
    sourceText: content,
    validationErrors: parsed.errors,
    loadErrors: parsed.errors,
    results: {},
  }
}

/* --------------------------- Query reducers --------------------------- */

export function updateTabSql(tab: QueryTabState, sql: string): QueryTabState {
  if (tab.sql === sql) return tab
  const next: QueryTabState = { ...tab, sql }
  return recomputeDirty(next)
}

/* -------------------------- Notebook reducers -------------------------- */

export function updateNotebookDoc(
  tab: NotebookTabState,
  doc: NotebookFile,
  opts: { sourceText?: string; validationErrors?: DocValidationError[] } = {},
): NotebookTabState {
  if (doc === tab.doc && opts.sourceText === undefined && opts.validationErrors === undefined) return tab
  // 标记 SQL 源已变更的单元格结果为 stale（仅影响展示）
  const prevById = new Map(tab.doc.cells.map((c) => [c.id, c]))
  let results = tab.results
  let changedResults = false
  const nextResults: Record<string, CellRuntime> = {}
  for (const cell of doc.cells) {
    if (cell.type !== 'sql') continue
    const rt = results[cell.id]
    if (!rt) continue
    const prev = prevById.get(cell.id)
    if (rt.status === 'success' && prev && prev.type === 'sql' && prev.source !== cell.source) {
      nextResults[cell.id] = { ...rt, stale: true }
      changedResults = true
    } else {
      nextResults[cell.id] = rt
    }
  }
  if (changedResults) results = nextResults
  const next: NotebookTabState = {
    ...tab,
    doc,
    results,
    sourceText: opts.sourceText ?? serializeNotebook(doc),
    validationErrors: opts.validationErrors ?? tab.validationErrors,
  }
  return recomputeDirty(next)
}

export function setNotebookSourceText(tab: NotebookTabState, sourceText: string): NotebookTabState {
  if (tab.sourceText === sourceText) return tab
  return recomputeDirty({ ...tab, sourceText })
}

/** 应用笔记本 JSON 源码校验结果：有效时同步 doc；无效时保留上次有效 doc 与错误列表。 */
export function applyNotebookSourceValidation(
  tab: NotebookTabState,
  sourceText: string,
  result: { ok: true; doc: NotebookFile } | { ok: false; errors: DocValidationError[] },
): NotebookTabState {
  if (result.ok) {
    const activeCellId = result.doc.cells.some((c) => c.id === tab.activeCellId)
      ? tab.activeCellId
      : (result.doc.cells[0]?.id ?? null)
    return updateNotebookDoc({ ...tab, activeCellId }, result.doc, { sourceText, validationErrors: [] })
  }
  if (tab.sourceText === sourceText && tab.validationErrors.length === result.errors.length) return tab
  return recomputeDirty({ ...tab, sourceText, validationErrors: result.errors })
}

export function validateNotebookSource(sourceText: string): { ok: true; doc: NotebookFile } | { ok: false; errors: DocValidationError[] } {
  let parsed: unknown
  try {
    parsed = JSON.parse(sourceText)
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
  return validateNotebookDoc(parsed)
}

export function updateNotebookCell(
  tab: NotebookTabState,
  cellId: string,
  patch: Partial<Pick<NotebookSqlCell, 'title' | 'source' | 'chart' | 'cacheResult' | 'maxRows'>>,
): NotebookTabState {
  let changed = false
  const cells = tab.doc.cells.map((cell) => {
    if (cell.id !== cellId) return cell
    if (cell.type === 'sql') {
      changed = true
      return { ...cell, ...patch } as NotebookSqlCell
    }
    if (patch.source !== undefined && 'source' in cell) {
      changed = true
      return { ...cell, source: patch.source }
    }
    return cell
  })
  if (!changed) return tab
  return updateNotebookDoc(tab, { ...tab.doc, cells })
}

function uniqueCellId(doc: NotebookFile, prefix = 'c'): string {
  let i = doc.cells.length + 1
  const existing = new Set(doc.cells.map((c) => c.id))
  while (existing.has(`${prefix}_${i}`)) i += 1
  return `${prefix}_${i}`
}

export function addNotebookCell(
  tab: NotebookTabState,
  type: 'sql' | 'markdown',
  afterCellId?: string | null,
): { tab: NotebookTabState; cellId: string } {
  const id = uniqueCellId(tab.doc, type === 'sql' ? 'c_sql' : 'c_md')
  const cell: NotebookCell = type === 'sql'
    ? { id, type: 'sql', source: '', chart: null }
    : { id, type: 'markdown', source: '' }
  const cells = [...tab.doc.cells]
  const idx = afterCellId ? cells.findIndex((c) => c.id === afterCellId) : -1
  if (idx >= 0) cells.splice(idx + 1, 0, cell)
  else cells.push(cell)
  const next = updateNotebookDoc(tab, { ...tab.doc, cells })
  return { tab: { ...next, activeCellId: id }, cellId: id }
}

export function removeNotebookCell(tab: NotebookTabState, cellId: string): NotebookTabState {
  if (tab.doc.cells.length <= 1) {
    // 至少保留一个单元格：替换为空白 SQL 格
    const cell: NotebookCell = { id: tab.doc.cells[0]!.id, type: 'sql', source: '', chart: null }
    return updateNotebookDoc(tab, { ...tab.doc, cells: [cell] })
  }
  const idx = tab.doc.cells.findIndex((c) => c.id === cellId)
  if (idx < 0) return tab
  const cells = tab.doc.cells.filter((c) => c.id !== cellId)
  const results = { ...tab.results }
  delete results[cellId]
  let activeCellId = tab.activeCellId
  if (activeCellId === cellId) {
    const fallback = cells[Math.min(idx, cells.length - 1)] ?? cells[0]!
    activeCellId = fallback.id
  }
  const next = updateNotebookDoc({ ...tab, results, activeCellId }, { ...tab.doc, cells })
  return next
}

export function moveNotebookCell(tab: NotebookTabState, cellId: string, direction: 'up' | 'down'): NotebookTabState {
  const cells = [...tab.doc.cells]
  const idx = cells.findIndex((c) => c.id === cellId)
  if (idx < 0) return tab
  const target = direction === 'up' ? idx - 1 : idx + 1
  if (target < 0 || target >= cells.length) return tab
  const tmp = cells[target]!
  cells[target] = cells[idx]!
  cells[idx] = tmp
  return updateNotebookDoc(tab, { ...tab.doc, cells })
}

/* ------------------------- Dashboard reducers ------------------------- */

export function updateDashboardDoc(
  tab: DashboardTabState,
  doc: DashboardFile,
  opts: { sourceText?: string; validationErrors?: DocValidationError[] } = {},
): DashboardTabState {
  const sourceText = opts.sourceText ?? serializeDashboard(doc)
  const next: DashboardTabState = {
    ...tab,
    doc,
    sourceText,
    validationErrors: opts.validationErrors ?? tab.validationErrors,
  }
  return recomputeDirty(next)
}

export function setDashboardSourceText(tab: DashboardTabState, sourceText: string): DashboardTabState {
  if (tab.sourceText === sourceText) return tab
  return recomputeDirty({ ...tab, sourceText })
}

/**
 * 应用源码编辑的校验结果：有效时同步 doc 并保留 sourceText；无效时保留上次有效 doc 与错误列表。
 */
export function applyDashboardSourceValidation(
  tab: DashboardTabState,
  sourceText: string,
  result: { ok: true; doc: DashboardFile } | { ok: false; errors: DocValidationError[] },
): DashboardTabState {
  if (result.ok) {
    return updateDashboardDoc(tab, result.doc, { sourceText, validationErrors: [] })
  }
  if (tab.sourceText === sourceText && tab.validationErrors.length === result.errors.length) return tab
  return recomputeDirty({ ...tab, sourceText, validationErrors: result.errors })
}

export function validateDashboardSource(sourceText: string): { ok: true; doc: DashboardFile } | { ok: false; errors: DocValidationError[] } {
  let parsed: unknown
  try {
    parsed = JSON.parse(sourceText)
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
  return validateDashboardDoc(parsed)
}

export function upsertDashboardCard(tab: DashboardTabState, card: DashboardCard): DashboardTabState {
  const idx = tab.doc.cards.findIndex((c) => c.id === card.id)
  const cards = idx >= 0
    ? tab.doc.cards.map((c) => (c.id === card.id ? card : c))
    : [...tab.doc.cards, card]
  return updateDashboardDoc(tab, { ...tab.doc, cards })
}

export function removeDashboardCard(tab: DashboardTabState, cardId: string): DashboardTabState {
  const cards = tab.doc.cards.filter((c) => c.id !== cardId)
  if (cards.length === tab.doc.cards.length) return tab
  const results = { ...tab.results }
  delete results[cardId]
  return updateDashboardDoc({ ...tab, results }, { ...tab.doc, cards })
}

/* ------------------------- Save / rename / external ------------------------- */

export interface SaveResultInfo {
  path: string
  mtimeMs?: number
  hash?: string
  warnings?: string[]
}

/**
 * 保存成功：绑定/更新文件路径、mtime/hash/savedText，并按当前内容重新计算 dirty。
 * `savedDoc` 为写入磁盘的文档（含 updatedAt/snapshot）；若保存期间用户继续编辑（tab.doc !== baseDoc），保留当前编辑。
 */
export function applySaveSuccess<T extends StudioTab>(
  tab: T,
  res: SaveResultInfo,
  savedText: string,
  savedDoc?: NotebookFile | DashboardFile,
  baseDoc?: NotebookFile | DashboardFile,
): T {
  const path = normalizeRelPath(res.path)
  const title = docTitleFromPath(path)
  let next: StudioTab
  if (tab.kind === 'query') {
    next = {
      ...tab,
      filePath: path,
      title,
      ...(res.mtimeMs !== undefined ? { mtimeMs: res.mtimeMs } : {}),
      ...(res.hash ? { hash: res.hash } : {}),
      savedText,
      missing: false,
      externalChanged: false,
    }
  } else if (tab.kind === 'notebook') {
    const keepCurrentDoc = baseDoc !== undefined && tab.doc !== baseDoc
    const doc = savedDoc && savedDoc.format === 'duckmap-notebook' && !keepCurrentDoc
      ? (savedDoc as NotebookFile)
      : tab.doc
    next = {
      ...tab,
      filePath: path,
      title,
      ...(res.mtimeMs !== undefined ? { mtimeMs: res.mtimeMs } : {}),
      ...(res.hash ? { hash: res.hash } : {}),
      savedText,
      dirty: false,
      doc,
      results: tab.results,
      sourceText: tab.viewMode === 'source' && keepCurrentDoc ? tab.sourceText : serializeNotebook(doc),
      validationErrors: savedDoc && !keepCurrentDoc ? [] : tab.validationErrors,
      missing: false,
      externalChanged: false,
      ...(tab.loadErrors ? { loadErrors: undefined } : {}),
    }
  } else {
    const keepCurrentDoc = baseDoc !== undefined && tab.doc !== baseDoc
    const doc = savedDoc && savedDoc.format === 'duckmap-dashboard' && !keepCurrentDoc
      ? (savedDoc as DashboardFile)
      : tab.doc
    next = {
      ...tab,
      filePath: path,
      title,
      ...(res.mtimeMs !== undefined ? { mtimeMs: res.mtimeMs } : {}),
      ...(res.hash ? { hash: res.hash } : {}),
      savedText,
      dirty: false,
      doc,
      results: tab.results,
      sourceText: tab.viewMode === 'source' && keepCurrentDoc ? tab.sourceText : serializeDashboard(doc),
      validationErrors: savedDoc && !keepCurrentDoc ? [] : tab.validationErrors,
      missing: false,
      externalChanged: false,
      ...(tab.loadErrors ? { loadErrors: undefined } : {}),
    }
  }
  return recomputeDirty(next) as T
}

/** 另存为成功（新路径，旧文件保留）：同保存成功但路径切到新路径。 */
export function applySaveAsSuccess<T extends StudioTab>(
  tab: T,
  res: SaveResultInfo,
  savedText: string,
  savedDoc?: NotebookFile | DashboardFile,
  baseDoc?: NotebookFile | DashboardFile,
): T {
  return applySaveSuccess(tab, res, savedText, savedDoc, baseDoc)
}

/** 重命名/移动成功：仅更新路径与 mtime/hash，文档内容不变（savedText 仍有效）。 */
export function applyRenameSuccess<T extends StudioTab>(
  tab: T,
  res: { from: string; to: string; meta: { path: string; mtimeMs: number; hash?: string } },
): T {
  const path = normalizeRelPath(res.to)
  const title = docTitleFromPath(path)
  const next: StudioTab = {
    ...tab,
    filePath: path,
    title,
    mtimeMs: res.meta.mtimeMs,
    ...(res.meta.hash ? { hash: res.meta.hash } : {}),
    missing: false,
  }
  return recomputeDirty(next) as T
}

export function markExternalChanged<T extends StudioTab>(tab: T, changed: boolean): T {
  if (Boolean(tab.externalChanged) === changed) return tab
  const next = { ...tab, externalChanged: changed }
  if (!changed) return next
  return next
}

export function markMissing<T extends StudioTab>(tab: T, missing: boolean): T {
  if (Boolean(tab.missing) === missing) return tab
  return { ...tab, missing, ...(missing ? {} : { externalChanged: false }) }
}

/** 外部修改后重新载入成功（不改变 dirty 语义：整标签重置为磁盘内容）。 */
export function applyReloadSuccess<T extends StudioTab>(
  tab: T,
  filePath: string,
  content: string,
  meta: { mtimeMs?: number; hash?: string },
): T {
  const fresh = createTabFromFile(tab.kind, filePath, content, {
    id: tab.id,
    ...(meta.mtimeMs !== undefined ? { mtimeMs: meta.mtimeMs } : {}),
    ...(meta.hash ? { hash: meta.hash } : {}),
    ...(tab.kind !== 'query' ? { title: tab.title } : {}),
  })
  // 保留各类型特有运行态默认值
  return fresh as T
}

/* ------------------------- Snapshot save builders ------------------------- */

function isoFromMs(ms: number | undefined): string {
  if (ms && Number.isFinite(ms)) return new Date(ms).toISOString()
  return new Date().toISOString()
}

function runtimeToCached(rt: CellRuntime | CardRuntime | undefined): DocCachedResult | undefined {
  if (!rt) return undefined
  if (rt.result) {
    return toCachedResult({
      columns: rt.result.columns,
      rows: rt.result.rows,
      rowCount: rt.result.rowCount,
      truncated: rt.result.truncated,
      ...(rt.result.truncatedReason ? { truncatedReason: rt.result.truncatedReason } : {}),
      elapsedMs: rt.result.elapsedMs,
      ranAt: isoFromMs(rt.ranAt),
    })
  }
  if (rt.snapshot) return rt.snapshot
  return undefined
}

/** 导出/展示用的结果查找表（实时结果优先，其次快照）。 */
export function notebookResultLookup(tab: NotebookTabState): Record<string, DocCachedResult | undefined> {
  const out: Record<string, DocCachedResult | undefined> = {}
  for (const cell of tab.doc.cells) {
    if (cell.type !== 'sql') continue
    const rt = tab.results[cell.id]
    const cached = rt?.result && rt.status === 'success'
      ? toCachedResult({
          columns: rt.result.columns,
          rows: rt.result.rows,
          rowCount: rt.result.rowCount,
          truncated: rt.result.truncated,
          ...(rt.result.truncatedReason ? { truncatedReason: rt.result.truncatedReason } : {}),
          elapsedMs: rt.result.elapsedMs,
          ranAt: isoFromMs(rt.ranAt),
        })
      : rt?.snapshot
    if (cached) out[cell.id] = cached
  }
  return out
}

export function dashboardResultLookup(tab: DashboardTabState): Record<string, DocCachedResult | undefined> {
  const out: Record<string, DocCachedResult | undefined> = {}
  for (const card of tab.doc.cards) {
    if (card.type === 'markdown') continue
    const rt = tab.results[card.id]
    const cached = rt?.result && rt.status === 'success'
      ? toCachedResult({
          columns: rt.result.columns,
          rows: rt.result.rows,
          rowCount: rt.result.rowCount,
          truncated: rt.result.truncated,
          ...(rt.result.truncatedReason ? { truncatedReason: rt.result.truncatedReason } : {}),
          elapsedMs: rt.result.elapsedMs,
          ranAt: isoFromMs(rt.ranAt),
        })
      : rt?.snapshot
    if (cached) out[card.id] = cached
  }
  return out
}

export interface BuiltNotebookSave {
  doc: NotebookFile
  text: string
  warnings: string[]
}

/** 保存用笔记本文档：更新 updatedAt，并为 cacheResult 单元格写入快照（裁剪超限）。 */
export function buildNotebookForSave(tab: NotebookTabState, now: string = new Date().toISOString()): BuiltNotebookSave {
  const doc: NotebookFile = JSON.parse(JSON.stringify(tab.doc)) as NotebookFile
  doc.meta.updatedAt = now
  const cells: Record<string, DocCachedResult> = {}
  for (const cell of doc.cells) {
    if (cell.type !== 'sql' || !cell.cacheResult) continue
    const cached = runtimeToCached(tab.results[cell.id])
    if (cached) cells[cell.id] = cached
  }
  if (Object.keys(cells).length > 0) {
    doc.snapshot = { capturedAt: now, cells }
  } else {
    delete doc.snapshot
  }
  const stripped = stripOversizedSnapshot(doc)
  const text = serializeNotebook(stripped.doc)
  return { doc: stripped.doc, text, warnings: stripped.warnings }
}

export interface BuiltDashboardSave {
  doc: DashboardFile
  text: string
  warnings: string[]
}

/** 保存用看板文档：更新 updatedAt，并把已刷新/快照结果写入 snapshot（裁剪超限）。 */
export function buildDashboardForSave(tab: DashboardTabState, now: string = new Date().toISOString()): BuiltDashboardSave {
  const doc: DashboardFile = JSON.parse(JSON.stringify(tab.doc)) as DashboardFile
  doc.meta.updatedAt = now
  const cards: Record<string, DocCachedResult> = {}
  for (const card of doc.cards) {
    if (card.type === 'markdown') continue
    const cached = runtimeToCached(tab.results[card.id])
    if (cached) cards[card.id] = cached
  }
  if (Object.keys(cards).length > 0) {
    doc.snapshot = { capturedAt: now, cards }
  } else {
    delete doc.snapshot
  }
  const stripped = stripOversizedSnapshot(doc)
  const text = serializeDashboard(stripped.doc)
  return { doc: stripped.doc, text, warnings: stripped.warnings }
}

export function validateNotebookTabDoc(doc: unknown): { ok: true; doc: NotebookFile } | { ok: false; errors: DocValidationError[] } {
  return validateNotebookDoc(doc)
}
