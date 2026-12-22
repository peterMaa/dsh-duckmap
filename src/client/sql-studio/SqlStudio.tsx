/**
 * SQL Console 工作台：三类工作文件标签（查询 .sql / 笔记本 .nb / 看板 .dash）、工作区文件树、
 * 目录、CodeMirror 编辑器、结果表格/图表/概览、查询队列、文件保存/冲突、停靠面板桥与扩展槽。
 * SQL Console workbench: multi-kind workspace document tabs, file tree, catalog, editors,
 * result views, query queue, file save/conflict flows, dock bridge and extension slots.
 */
import type { CSSProperties, JSX, PointerEvent as ReactPointerEvent } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FeatureCollection } from 'geojson'
import { studioApi, StudioApiError } from './api.js'
import { CatalogPanel, type CatalogRef, type CatalogTab } from './CatalogPanel.js'
import { ChartPanel } from './ChartPanel.js'
import { MountDialog } from './MountDialog.js'
import { AttachDatabaseDialog } from './AttachDatabaseDialog.js'
import { SaveDatabaseDialog } from './SaveDatabaseDialog.js'
import { OverviewPanel } from './OverviewPanel.js'
import { ResultGrid } from './ResultGrid.js'
import { ServiceDialog } from './ServiceDialog.js'
import { SqlEditor } from './SqlEditor.js'
import { StatusBar } from './StatusBar.js'
import { WmsPointResult } from './WmsPointResult.js'
import { DocToolbar, docKindIcon } from './DocToolbar.js'
import { WorkspacePanel } from './WorkspacePanel.js'
import { NewDocMenu } from './NewDocMenu.js'
import { DocTemplatesDialog } from './DocTemplatesDialog.js'
import { SaveAsDialog } from './SaveAsDialog.js'
import { ConflictDialog, ConfirmDialog, RenameDialog } from './ConflictDialog.js'
import { NotebookEditor } from './NotebookEditor.js'
import { DashboardEditor } from './DashboardEditor.js'
import type { StudioCompletionData } from './sql-language.js'
import type { CatalogAttachedDatabase } from './types.js'
import {
  docExtForKind,
  queryTemplateSql,
  sanitizeDocFileName,
  translateUnmodifiedQueryTemplateSql,
  type DashboardTemplateId,
  type QueryTemplate,
  type QueryTemplateLocale,
  type WorkspaceDocKind,
} from '../../studio-docs/index.js'
import {
  applyReloadSuccess,
  applyRenameSuccess,
  applySaveSuccess,
  buildDashboardForSave,
  buildNotebookForSave,
  createTab,
  createTabFromFile,
  docKindForTab,
  kindFromPath,
  markExternalChanged,
  markMissing,
  normalizeRelPath,
  sameRelPath,
  serializeTab,
  tabKindForDocKind,
  updateNotebookDoc,
  updateTabSql,
  validateDashboardSource,
  applyDashboardSourceValidation,
  validateNotebookSource,
  applyNotebookSourceValidation,
  type DashboardTabState,
  type NotebookTabState,
  type QueryTabState,
  type StudioTab,
} from './tabs.js'
import { getStudioRuntime, STUDIO_EVENTS } from './runtime.js'
import { studioSessionStore, sessionStoreKey, type StudioSessionSlice } from './session-store.js'
import { isStudioCancelledError } from './query-queue.js'
import type {
  CatalogExternalItem,
  CatalogLayerItem,
  CatalogServiceItem,
  FilesDocKind,
  FilesMeta,
  FilesWriteResponse,
  ResultSetState,
  SqlStudioBridge,
  StudioCatalog,
  StudioProfileResponse,
  StudioStatusResponse,
  StudioT,
  SqlStudioProps,
  WmsPickPayload,
  WmsQueryResponse,
} from './types.js'
import { buildSelectQuery, buildTableInfoText, formatBytes, formatDuration, formatSql } from './sql-utils.js'
import { listSqlStudioUi } from './ui-registry.js'
import styles from './sql-studio.module.css'

interface HistoryEntry {
  id: number
  sql: string
  at: number
  elapsedMs: number
  rows: number
  ok: boolean
  error?: string
}

interface WmsUiState {
  serviceId: string
  serviceName: string
  loading: boolean
  error: string | null
  result: WmsQueryResponse | null
}

interface ToastState {
  id: number
  text: string
  kind: 'info' | 'error'
}

interface SaveAsState {
  tabId: number
  kind: WorkspaceDocKind
  initialDir: string
  initialName: string
  error: string | null
  busy: boolean
}

interface ConflictState {
  tabId: number
  path: string
}

interface CloseDialogState {
  tabId: number
  busy: boolean
}

interface CloseStudioState {
  busy: boolean
  error: string | null
}

interface RenameState {
  originalPath: string
  tabId: number | null
  initialPath: string
  expectedMtimeMs?: number
  error: string | null
  busy: boolean
}

interface DeleteConfirmState {
  path: string
  tabId: number | null
  expectedMtimeMs?: number
  dirty?: boolean
  conflict?: boolean
  busy?: boolean
  error?: string | null
}

interface SaveOpResult {
  ok: boolean
  tab?: StudioTab
}

const MAX_HISTORY = 30

function errText(err: unknown): string {
  if (err instanceof StudioApiError) return err.message
  return err instanceof Error ? err.message : String(err)
}

function isCancelledErr(err: unknown): boolean {
  if (isStudioCancelledError(err)) return true
  if (err instanceof StudioApiError) {
    return err.code === 'QUERY_CANCELLED' || err.code === 'ABORTED' || err.status === 499
  }
  return false
}

function baseName(path: string): string {
  const i = path.lastIndexOf('/')
  return i >= 0 ? path.slice(i + 1) : path
}

function dirName(path: string): string {
  const i = path.lastIndexOf('/')
  return i >= 0 ? path.slice(0, i) : ''
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 回退到 execCommand
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.left = '-9999px'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  } catch {
    return false
  }
}

export function SqlStudio({
  sessionId,
  t,
  mode,
  hidden = false,
  bridge,
  heightPx,
  onHeightChange,
  onToggleFull,
  onMinimize,
  onClose,
  initialQuery,
  focusSqlName,
  openDocRequest,
  sessionCwd,
}: SqlStudioProps): JSX.Element {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const [catalog, setCatalog] = useState<StudioCatalog | null>(null)
  const [catalogLoading, setCatalogLoading] = useState(false)
  const [catalogError, setCatalogError] = useState<string | null>(null)
  const [catalogTab, setCatalogTab] = useState<CatalogTab>('layers')
  const [status, setStatus] = useState<StudioStatusResponse | null>(null)
  const [leftTab, setLeftTab] = useState<'work' | 'data'>('data')
  const [wsRefreshToken, setWsRefreshToken] = useState(0)

  const sessionKey = sessionStoreKey(sessionId)
  const initialSliceRef = useRef<StudioSessionSlice | null | undefined>(undefined)
  if (initialSliceRef.current === undefined) {
    const stored = studioSessionStore.get(sessionKey)
    initialSliceRef.current = stored && stored.tabs.length > 0 ? stored : null
  }
  const initialSlice = initialSliceRef.current
  const [tabs, setTabs] = useState<StudioTab[]>(() => {
    if (initialSlice) return initialSlice.tabs
    const id = 1
    return [createTab('query', { id, sql: initialQuery ?? '', title: t('studio.tabUntitledQuery') })]
  })
  const nextTabIdRef = useRef<number>(0)
  if (nextTabIdRef.current === 0) {
    const maxId = tabs.reduce((m, x) => Math.max(m, x.id), 0)
    nextTabIdRef.current = Math.max(initialSlice?.nextTabId ?? 1, maxId + 1)
  }
  const tabsRef = useRef<StudioTab[]>(tabs)
  tabsRef.current = tabs
  const [activeTabId, setActiveTabId] = useState<number>(() => {
    if (initialSlice && initialSlice.tabs.some((x) => x.id === initialSlice.activeTabId)) return initialSlice.activeTabId
    return tabs[0]?.id ?? 1
  })
  const activeTabIdRef = useRef(activeTabId)
  activeTabIdRef.current = activeTabId
  const activeTab = tabs.find((x) => x.id === activeTabId) ?? tabs[0]!

  const mutateTabs = useCallback((updater: (prev: StudioTab[]) => StudioTab[]) => {
    const next = updater(tabsRef.current)
    tabsRef.current = next
    setTabs(next)
  }, [])

  const updateQueryTab = useCallback((id: number, fn: (tab: QueryTabState) => QueryTabState) => {
    mutateTabs((prev) => prev.map((x) => (x.id === id && x.kind === 'query' ? fn(x) : x)))
  }, [mutateTabs])
  const updateNotebookTab = useCallback((id: number, fn: (tab: NotebookTabState) => NotebookTabState) => {
    mutateTabs((prev) => prev.map((x) => (x.id === id && x.kind === 'notebook' ? fn(x) : x)))
  }, [mutateTabs])
  const updateDashboardTab = useCallback((id: number, fn: (tab: DashboardTabState) => DashboardTabState) => {
    mutateTabs((prev) => prev.map((x) => (x.id === id && x.kind === 'dashboard' ? fn(x) : x)))
  }, [mutateTabs])

  const [maxRows, setMaxRows] = useState<number>(10000)
  const [history, setHistory] = useState<HistoryEntry[]>([])
  const [historyOpen, setHistoryOpen] = useState(false)
  const nextHistoryIdRef = useRef(1)

  const [selectedSqlName, setSelectedSqlName] = useState<string | null>(null)
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({})
  const [mountingToMap, setMountingToMap] = useState(false)
  const [toast, setToast] = useState<ToastState | null>(null)

  const [mountDialogOpen, setMountDialogOpen] = useState(false)
  const [attachDatabaseOpen, setAttachDatabaseOpen] = useState(false)
  const [saveDatabaseOpen, setSaveDatabaseOpen] = useState(false)
  const [serviceDialogOpen, setServiceDialogOpen] = useState(false)
  const [templatesOpen, setTemplatesOpen] = useState(false)
  const [newTabMenuOpen, setNewTabMenuOpen] = useState(false)
  const newTabWrapRef = useRef<HTMLDivElement | null>(null)
  const studioBodyRef = useRef<HTMLDivElement | null>(null)
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    if (typeof window === 'undefined') return 240
    try {
      const saved = Number(window.sessionStorage.getItem('duckmap:studio:sidebarWidth'))
      if (Number.isFinite(saved) && saved >= 160 && saved <= 600) return Math.round(saved)
    } catch { /* ignore storage errors */ }
    return 240
  })
  const [sidebarDragging, setSidebarDragging] = useState(false)
  const queryPanelRef = useRef<HTMLDivElement | null>(null)
  const [resultSizePct, setResultSizePct] = useState<number>(() => {
    if (typeof window === 'undefined') return 54
    try {
      const saved = Number(window.sessionStorage.getItem('duckmap:studio:resultSize'))
      if (Number.isFinite(saved) && saved >= 25 && saved <= 78) return Math.round(saved)
    } catch { /* ignore storage errors */ }
    return 54
  })
  const [resultDragging, setResultDragging] = useState(false)

  const [pickingService, setPickingService] = useState<CatalogServiceItem | null>(null)
  const [wms, setWms] = useState<WmsUiState | null>(null)

  // 文件保存/冲突/重命名/删除对话框状态
  const [savingTabIds, setSavingTabIds] = useState<number[]>([])
  const savingIdsRef = useRef<Set<number>>(new Set())
  const [saveAsDialog, setSaveAsDialog] = useState<SaveAsState | null>(null)
  const saveAsDirsRef = useRef<string[]>([])
  const saveAsDirsState = useRef<number>(0)
  const [saveAsDirs, setSaveAsDirs] = useState<string[]>([])
  const saveAsResolveRef = useRef<((res: SaveOpResult) => void) | null>(null)
  const [conflictDialog, setConflictDialog] = useState<ConflictState | null>(null)
  const [closeDialog, setCloseDialog] = useState<CloseDialogState | null>(null)
  const [closeStudioDialog, setCloseStudioDialog] = useState<CloseStudioState | null>(null)
  const [renameDialog, setRenameDialog] = useState<RenameState | null>(null)
  const [deleteConfirm, setDeleteConfirm] = useState<DeleteConfirmState | null>(null)
  const [openingPath, setOpeningPath] = useState<string | null>(null)

  const pickServiceRef = useRef<CatalogServiceItem | null>(null)
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)
  const appliedInitialRef = useRef<string | null>(null)
  const appliedFocusRef = useRef<string | null>(null)
  const appliedOpenDocSeqRef = useRef<number>(0)
  const pollBusyRef = useRef(false)
  const prevSessionKeyRef = useRef(sessionKey)
  const sessionKeyRef = useRef(sessionKey)
  const skipPersistRef = useRef(false)

  // 会话切换：保存旧会话切片、装载新会话切片（未保存标签保留在模块级 store）
  useEffect(() => {
    if (prevSessionKeyRef.current === sessionKey) {
      sessionKeyRef.current = sessionKey
      return
    }
    const oldKey = prevSessionKeyRef.current
    studioSessionStore.set(oldKey, {
      tabs: tabsRef.current,
      activeTabId: activeTabIdRef.current,
      nextTabId: nextTabIdRef.current,
    })
    const slice = studioSessionStore.get(sessionKey)
    if (slice && slice.tabs.length > 0) {
      const maxId = slice.tabs.reduce((m, x) => Math.max(m, x.id), 0)
      nextTabIdRef.current = Math.max(slice.nextTabId, maxId + 1)
      tabsRef.current = slice.tabs
      setTabs(slice.tabs)
      const aid = slice.tabs.some((x) => x.id === slice.activeTabId) ? slice.activeTabId : slice.tabs[0]!.id
      activeTabIdRef.current = aid
      setActiveTabId(aid)
    } else {
      const id = 1
      nextTabIdRef.current = 2
      const fresh: StudioTab[] = [createTab('query', { id, sql: '', title: t('studio.tabUntitledQuery') })]
      tabsRef.current = fresh
      setTabs(fresh)
      activeTabIdRef.current = 1
      setActiveTabId(1)
    }
    prevSessionKeyRef.current = sessionKey
    sessionKeyRef.current = sessionKey
    skipPersistRef.current = true
    appliedInitialRef.current = null
    appliedFocusRef.current = null
    appliedOpenDocSeqRef.current = 0
  }, [sessionKey, t])

  // 标签切片持久化（关闭 Studio 再开保留未保存标签）
  useEffect(() => {
    if (skipPersistRef.current) {
      skipPersistRef.current = false
      return
    }
    if (prevSessionKeyRef.current !== sessionKey) return
    studioSessionStore.set(sessionKey, { tabs, activeTabId, nextTabId: nextTabIdRef.current })
  }, [sessionKey, tabs, activeTabId])

  useEffect(() => {
    return () => {
      studioSessionStore.set(sessionKeyRef.current, {
        tabs: tabsRef.current,
        activeTabId: activeTabIdRef.current,
        nextTabId: nextTabIdRef.current,
      })
    }
  }, [])

  const showToast = useCallback((text: string, kind: 'info' | 'error' = 'info') => {
    setToast({ id: Date.now(), text, kind })
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
    toastTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setToast(null)
    }, kind === 'error' ? 5200 : 3200)
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
    }
  }, [])

  // ---------- 基础请求 ----------

  const refreshStatus = useCallback(async () => {
    try {
      const st = await studioApi.status(sessionId)
      if (mountedRef.current) setStatus(st)
    } catch {
      // 忽略轮询失败，保留上次状态
    }
  }, [sessionId])

  const refreshCatalog = useCallback(async () => {
    setCatalogLoading(true)
    try {
      const cat = await studioApi.catalog(sessionId)
      if (!mountedRef.current) return
      setCatalog(cat)
      setCatalogError(null)
      if (cat.engine) {
        setStatus((prev) =>
          prev
            ? { ...prev, engine: cat.engine }
            : {
                apiVersion: 1,
                engine: cat.engine,
                externalMountCount: cat.external.length,
                serviceCount: cat.services.length,
                mountedServiceCacheCount: 0,
                queryRunning: cat.engine.running,
              },
        )
      }
    } catch (err) {
      if (mountedRef.current) setCatalogError(errText(err))
    } finally {
      if (mountedRef.current) setCatalogLoading(false)
    }
  }, [sessionId])

  useEffect(() => {
    void refreshCatalog()
    void refreshStatus()
    const timer = setInterval(() => {
      void refreshStatus()
    }, 5000)
    return () => clearInterval(timer)
  }, [refreshCatalog, refreshStatus])

  const bumpWorkspace = useCallback(() => setWsRefreshToken((n) => n + 1), [])

  // ---------- 标签创建 / 打开 ----------

  const allocateTabId = (): number => {
    const id = nextTabIdRef.current
    nextTabIdRef.current += 1
    return id
  }

  const addNewTab = useCallback((tab: StudioTab) => {
    mutateTabs((prev) => [...prev, tab])
    setActiveTabId(tab.id)
  }, [mutateTabs])

  const studioLocale: QueryTemplateLocale = /[\u4e00-\u9fff]/.test(t('studio.run')) ? 'zh' : 'en'

  // 主语言切换时，自动同步尚未被用户手动修改的内置模板 SQL 注释语言
  useEffect(() => {
    mutateTabs((prev) => {
      let changed = false
      const next = prev.map((tab) => {
        if (tab.kind !== 'query' || tab.filePath) return tab
        const translated = translateUnmodifiedQueryTemplateSql(tab.sql, studioLocale)
        if (!translated) return tab
        changed = true
        return { ...tab, sql: translated }
      })
      return changed ? next : prev
    })
  }, [studioLocale, mutateTabs])

  const newQueryTab = useCallback((template: QueryTemplate['id'] = 'blank', sqlOverride?: string): number => {
    const id = allocateTabId()
    const sql = sqlOverride ?? queryTemplateSql(template, studioLocale)
    const tab = createTab('query', { id, title: t('studio.tabUntitledQuery'), sql })
    addNewTab(tab)
    return id
  }, [addNewTab, studioLocale, t])

  const newNotebookTab = useCallback((template: 'blank' | 'analysis' = 'blank') => {
    const id = allocateTabId()
    const tab = createTab('notebook', { id, title: t('studio.tabUntitledNotebook'), template })
    addNewTab(tab)
  }, [addNewTab, t])

  const newDashboardTab = useCallback((template: DashboardTemplateId = 'blank') => {
    const id = allocateTabId()
    const tab = createTab('dashboard', { id, title: t('studio.tabUntitledDashboard'), template })
    addNewTab(tab)
  }, [addNewTab, t])

  const openDocFile = useCallback(async (
    filePath: string,
    opts: { kind?: FilesDocKind; focusCellId?: string; focusCardId?: string } = {},
  ): Promise<void> => {
    const normalized = normalizeRelPath(filePath)
    if (!normalized) return
    const existing = tabsRef.current.find((tab) => sameRelPath(tab.filePath, normalized))
    if (existing) {
      setActiveTabId(existing.id)
      if (opts.focusCellId && existing.kind === 'notebook') {
        updateNotebookTab(existing.id, (tab) => ({ ...tab, activeCellId: opts.focusCellId ?? tab.activeCellId }))
      }
      return
    }
    setOpeningPath(normalized)
    try {
      const res = await studioApi.filesRead(sessionId, normalized)
      if (!mountedRef.current) return
      const kind: StudioTabKindResolved = (res.kind as FilesDocKind | undefined) ?? opts.kind ?? (kindFromPath(normalized) ? docKindForTab(kindFromPath(normalized)!) : 'sql')
      const tabKind = tabKindForDocKind(kind)
      const id = allocateTabId()
      const tab = createTabFromFile(tabKind, res.path ?? normalized, res.content, {
        id,
        mtimeMs: res.mtimeMs,
        hash: res.hash,
      })
      if (opts.focusCellId && tab.kind === 'notebook') {
        addNewTab({ ...tab, activeCellId: opts.focusCellId })
      } else {
        addNewTab(tab)
      }
    } catch (err) {
      if (mountedRef.current) showToast(t('studio.workOpenFailed').replace('{msg}', errText(err)), 'error')
    } finally {
      if (mountedRef.current) setOpeningPath(null)
    }
  }, [addNewTab, sessionId, showToast, t, updateNotebookTab])

  // 外部 openDocRequest（停靠看板「在 SQL Console 编辑」等）
  useEffect(() => {
    if (!openDocRequest) return
    if (appliedOpenDocSeqRef.current === openDocRequest.seq) return
    appliedOpenDocSeqRef.current = openDocRequest.seq
    void openDocFile(openDocRequest.filePath, {
      kind: openDocRequest.kind,
      focusCellId: openDocRequest.focusCellId,
      focusCardId: openDocRequest.focusCardId,
    })
  }, [openDocRequest, openDocFile])

  // 初始查询（来自「分析 -> SQL 分析」等入口）
  useEffect(() => {
    if (initialQuery === undefined || initialQuery === null) return
    if (appliedInitialRef.current === initialQuery) return
    appliedInitialRef.current = initialQuery
    if (initialQuery === '') return
    const active = tabsRef.current.find((x) => x.id === activeTabIdRef.current)
    if (active && active.kind === 'query') {
      if (active.sql === initialQuery) return
      updateQueryTab(active.id, (tab) => updateTabSql(tab, initialQuery))
    } else {
      newQueryTab('blank', initialQuery)
    }
  }, [initialQuery, newQueryTab, updateQueryTab])

  // 初始定位图层（由图层菜单打开时）
  useEffect(() => {
    if (!focusSqlName || !catalog) return
    if (appliedFocusRef.current === focusSqlName) return
    appliedFocusRef.current = focusSqlName
    const layer = catalog.layers.find((l) => l.sqlName === focusSqlName || l.id === focusSqlName)
    const svc = catalog.services.find((s) => s.sqlName === focusSqlName || s.id === focusSqlName)
    const ext = catalog.external.find((e) => e.sqlName === focusSqlName || e.id === focusSqlName)
    const mem = [...catalog.memory.tables, ...catalog.memory.views].find((m) => m.name === focusSqlName)
    let targetSql: string | null = null
    if (layer || svc) {
      setCatalogTab('layers')
      setLeftTab('data')
      targetSql = (layer ?? svc)!.sqlName
      setSelectedSqlName(targetSql)
    } else if (ext) {
      setCatalogTab('external')
      setLeftTab('data')
      targetSql = ext.sqlName
      setSelectedSqlName(targetSql)
    } else if (mem) {
      setCatalogTab('memory')
      setLeftTab('data')
      targetSql = mem.name
      setSelectedSqlName(targetSql)
    }
    if (targetSql) {
      const cur = tabsRef.current.find((x) => x.id === activeTabIdRef.current)
      if (cur && cur.kind === 'query' && !cur.sql.trim() && !cur.filePath) {
        updateQueryTab(cur.id, (tab) => updateTabSql(tab, buildSelectQuery(targetSql!, 100)))
      }
    }
  }, [focusSqlName, catalog, updateQueryTab])

  const completionData: StudioCompletionData = useMemo(() => {
    const tables: StudioCompletionData['tables'] = []
    if (catalog) {
      for (const l of catalog.layers) tables.push({ name: l.sqlName, columns: l.columns.map((c) => c.name) })
      for (const s of catalog.services) {
        if (!s.wmsOnly) tables.push({ name: s.sqlName, columns: s.fields.map((f) => f.name) })
      }
      for (const e of catalog.external) tables.push({ name: e.sqlName, columns: e.columns.map((c) => c.name) })
      for (const db of catalog.databases ?? []) {
        for (const tb of db.tables) tables.push({ name: tb.sqlName, columns: tb.columns.map((c) => c.name) })
      }
      for (const m of [...catalog.memory.tables, ...catalog.memory.views]) {
        tables.push({ name: m.name, columns: (m.columns ?? []).map((c) => c.name) })
      }
    }
    return { tables }
  }, [catalog])

  const capabilities = useMemo(() => catalog?.capabilities ?? [], [catalog])
  const toolbarExtensions = useMemo(() => listSqlStudioUi('toolbar', capabilities), [capabilities])
  const resultExtensions = useMemo(() => listSqlStudioUi('result-panel', capabilities), [capabilities])

  // ---------- 保存 / 另存为 / 冲突 ----------

  const markSaving = useCallback((tabId: number, saving: boolean) => {
    if (saving) savingIdsRef.current.add(tabId)
    else savingIdsRef.current.delete(tabId)
    setSavingTabIds(Array.from(savingIdsRef.current))
  }, [])

  const writeTabToPath = useCallback(async (
    tabId: number,
    targetPath: string,
    opts: {
      expectedMtimeMs?: number | null
      expectedHash?: string
      force?: boolean
      createDirs?: boolean
      notify?: boolean
    } = {},
  ): Promise<{ ok: boolean; tab?: StudioTab; err?: StudioApiError }> => {
    if (savingIdsRef.current.has(tabId)) {
      return { ok: false, err: new StudioApiError(t('studio.fileSaving'), 'BUSY', 409) }
    }
    const initial = tabsRef.current.find((x) => x.id === tabId)
    if (!initial) return { ok: false, err: new StudioApiError('tab missing', 'TAB_MISSING', 404) }

    let effectiveTab: StudioTab = initial
    if (effectiveTab.kind === 'dashboard') {
      if (effectiveTab.viewMode === 'source' || effectiveTab.validationErrors.length > 0) {
        const validation = validateDashboardSource(effectiveTab.sourceText)
        if (!validation.ok) {
          updateDashboardTab(tabId, (tab) => applyDashboardSourceValidation(tab, tab.sourceText, validation))
          return { ok: false, err: new StudioApiError(t('studio.dashInvalidJsonCannotSave'), 'DASH_INVALID', 400) }
        }
        updateDashboardTab(tabId, (tab) => {
          const next = applyDashboardSourceValidation(tab, tab.sourceText, validation)
          return { ...next, validationErrors: [] }
        })
        const cur = tabsRef.current.find((x) => x.id === tabId)
        if (cur && cur.kind === 'dashboard') effectiveTab = cur
      }
    } else if (effectiveTab.kind === 'notebook') {
      if (
        effectiveTab.viewMode === 'source'
        || effectiveTab.validationErrors.length > 0
        || (effectiveTab.loadErrors && effectiveTab.loadErrors.length > 0)
      ) {
        const validation = validateNotebookSource(effectiveTab.sourceText)
        if (!validation.ok) {
          updateNotebookTab(tabId, (tab) => applyNotebookSourceValidation(tab, tab.sourceText, validation))
          return { ok: false, err: new StudioApiError(t('studio.dashInvalidJsonCannotSave'), 'DOC_INVALID', 400) }
        }
        updateNotebookTab(tabId, (tab) => applyNotebookSourceValidation(tab, tab.sourceText, validation))
        const cur = tabsRef.current.find((x) => x.id === tabId)
        if (cur && cur.kind === 'notebook') effectiveTab = cur
      }
    }

    let content = ''
    let sentText = ''
    let savedDoc: Parameters<typeof applySaveSuccess>[3]
    let baseDoc: NotebookTabState['doc'] | DashboardTabState['doc'] | undefined
    let warnings: string[] | undefined
    if (effectiveTab.kind === 'query') {
      sentText = effectiveTab.sql
      content = sentText
    } else if (effectiveTab.kind === 'notebook') {
      const built = buildNotebookForSave(effectiveTab)
      savedDoc = built.doc
      sentText = built.text
      content = built.text
      baseDoc = effectiveTab.doc
      if (built.warnings.length > 0) warnings = built.warnings
    } else {
      const built = buildDashboardForSave(effectiveTab)
      savedDoc = built.doc
      sentText = built.text
      content = built.text
      baseDoc = effectiveTab.doc
      if (built.warnings.length > 0) warnings = built.warnings
    }

    markSaving(tabId, true)
    try {
      const kind = docKindForTab(effectiveTab.kind)
      const expectedMtimeMs = opts.force
        ? undefined
        : opts.expectedMtimeMs !== undefined
          ? opts.expectedMtimeMs
          : effectiveTab.filePath
            ? (effectiveTab.mtimeMs ?? null)
            : null
      const expectedHash = opts.force ? undefined : opts.expectedHash
      const res = await studioApi.filesWrite(sessionId, {
        path: normalizeRelPath(targetPath),
        content,
        kind,
        ...(expectedMtimeMs !== undefined ? { expectedMtimeMs } : {}),
        ...(expectedHash ? { expectedHash } : {}),
        ...(opts.createDirs ? { createDirs: true } : {}),
      })
      const info = { path: res.path, mtimeMs: res.mtimeMs, hash: res.hash, ...(res.warnings ? { warnings: res.warnings } : {}) }
      let savedTab: StudioTab | undefined
      mutateTabs((prev) => prev.map((x) => {
        if (x.id !== tabId) return x
        const next = applySaveSuccess(x, info, sentText, savedDoc, baseDoc as never)
        savedTab = next
        return next
      }))
      getStudioRuntime().bus.emit(STUDIO_EVENTS.docSaved, {
        filePath: res.path,
        mtimeMs: res.mtimeMs,
        hash: res.hash,
        source: 'studio',
        ...(savedDoc ? { doc: savedDoc } : {}),
      })
      if (effectiveTab.kind === 'dashboard') {
        try {
          getStudioRuntime().paneBridge?.refreshPaneByPath(res.path)
        } catch { /* 停靠面板桥未注册时忽略 */ }
      }
      bumpWorkspace()
      if (opts.notify !== false) {
        showToast(t('studio.fileSaved'))
        const allWarnings = [...(warnings ?? []), ...(res.warnings ?? [])]
        if (allWarnings.length > 0) showToast(allWarnings.join('；'))
      }
      return { ok: true, tab: savedTab }
    } catch (err) {
      if (err instanceof StudioApiError) return { ok: false, err }
      return { ok: false, err: new StudioApiError(errText(err), 'NETWORK_ERROR', 0) }
    } finally {
      markSaving(tabId, false)
    }
  }, [bumpWorkspace, markSaving, mutateTabs, sessionId, showToast, t, updateDashboardTab, updateNotebookTab])

  const openSaveAsDialog = useCallback((tabId: number, opts: { title?: string } = {}): Promise<SaveOpResult> => {
    const tab = tabsRef.current.find((x) => x.id === tabId)
    if (!tab) return Promise.resolve({ ok: false })
    const kind = docKindForTab(tab.kind)
    const ext = docExtForKind(kind)
    const initialDir = tab.filePath ? dirName(tab.filePath) : ''
    let initialName: string
    if (tab.filePath) initialName = baseName(tab.filePath)
    else {
      const cleaned = sanitizeDocFileName(tab.title || (t('studio.tabUntitledQuery') as string), kind)
      initialName = cleaned ?? `untitled${ext}`
    }
    void opts
    return new Promise<SaveOpResult>((resolve) => {
      if (saveAsResolveRef.current) {
        const prev = saveAsResolveRef.current
        saveAsResolveRef.current = null
        prev({ ok: false })
      }
      saveAsResolveRef.current = resolve
      setSaveAsDialog({
        tabId,
        kind,
        initialDir,
        initialName,
        error: null,
        busy: false,
      })
    })
  }, [t])

  useEffect(() => {
    if (!saveAsDialog) return
    let alive = true
    void studioApi.filesList(sessionId, { maxDepth: 4, limit: 500 })
      .then((res) => {
        if (!alive || !mountedRef.current) return
        const dirs = res.entries.map((e) => e.path)
        saveAsDirsRef.current = dirs
        setSaveAsDirs(dirs)
      })
      .catch(() => { /* 目录建议加载失败不影响保存 */ })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saveAsDialog?.tabId, sessionId])
  void saveAsDirsState

  const handleSaveAsSubmit = async (dir: string, fileName: string): Promise<void> => {
    const d = saveAsDialog
    if (!d || d.busy) return
    const target = normalizeRelPath(dir ? `${dir}/${fileName}` : fileName)
    if (!target) {
      setSaveAsDialog({ ...d, error: t('studio.saveAsNameInvalid') })
      return
    }
    setSaveAsDialog({ ...d, busy: true, error: null })
    const res = await writeTabToPath(d.tabId, target, {
      expectedMtimeMs: null,
      createDirs: true,
      notify: true,
    })
    if (!mountedRef.current) return
    if (res.ok) {
      setSaveAsDialog(null)
      const resolve = saveAsResolveRef.current
      saveAsResolveRef.current = null
      resolve?.({ ok: true, tab: res.tab })
      return
    }
    const code = res.err?.code ?? ''
    let msg = res.err?.message ?? t('studio.saveFailed').replace('{msg}', '')
    if (code === 'FILE_EXISTS' || code === 'FILE_CONFLICT') msg = t('studio.saveAsConflict')
    else if (code === 'DASH_INVALID' || code === 'DOC_INVALID') msg = res.err?.message ?? t('studio.docInvalidTitle')
    setSaveAsDialog((cur) => (cur && cur.tabId === d.tabId ? { ...cur, busy: false, error: msg } : cur))
  }

  const handleSaveAsCancel = (): void => {
    setSaveAsDialog(null)
    const resolve = saveAsResolveRef.current
    saveAsResolveRef.current = null
    resolve?.({ ok: false })
  }

  const performSave = useCallback(async (tabId: number, opts: { force?: boolean } = {}): Promise<SaveOpResult> => {
    const tab = tabsRef.current.find((x) => x.id === tabId)
    if (!tab) return { ok: false }
    if (savingIdsRef.current.has(tabId)) return { ok: false }
    if (!tab.filePath) {
      return await openSaveAsDialog(tabId)
    }
    if (!tab.dirty && !opts.force) {
      showToast(t('studio.noChanges'))
      return { ok: true, tab }
    }
    const res = await writeTabToPath(tabId, tab.filePath, {
      ...(opts.force
        ? { force: true }
        : {
            expectedMtimeMs: tab.mtimeMs ?? null,
            ...(tab.hash ? { expectedHash: tab.hash } : {}),
          }),
      notify: true,
    })
    if (res.ok) return { ok: true, tab: res.tab }
    const err = res.err
    const code = err?.code ?? ''
    if (code === 'FILE_CONFLICT') {
      setConflictDialog({ tabId, path: tab.filePath })
      return { ok: false }
    }
    if (code === 'FILE_GONE' || code === 'FILE_NOT_FOUND' || err?.status === 404) {
      mutateTabs((prev) => prev.map((x) => (x.id === tabId ? markMissing(x, true) : x)))
      showToast(t('studio.fileMissingBanner'), 'error')
      return { ok: false }
    }
    if (code === 'DASH_INVALID' || code === 'DOC_INVALID') {
      showToast(err?.message ?? t('studio.docInvalidTitle'), 'error')
      return { ok: false }
    }
    showToast(t('studio.saveFailed').replace('{msg}', err?.message ?? ''), 'error')
    return { ok: false }
  }, [mutateTabs, openSaveAsDialog, showToast, t, writeTabToPath])

  const saveButtonFor = useCallback((tabId: number) => {
    void performSave(tabId)
  }, [performSave])

  const requestCloseStudio = useCallback(() => {
    const dirtyCount = tabsRef.current.filter((x) => x.dirty).length
    if (dirtyCount === 0) {
      onClose()
      return
    }
    setCloseStudioDialog({ busy: false, error: null })
  }, [onClose])

  const confirmCloseStudioSaveAll = useCallback(async () => {
    const d = closeStudioDialog
    if (!d || d.busy) return
    setCloseStudioDialog({ ...d, busy: true, error: null })
    const dirtyIds = tabsRef.current.filter((x) => x.dirty).map((x) => x.id)
    for (const id of dirtyIds) {
      const res = await performSave(id)
      if (!mountedRef.current) return
      if (!res.ok) {
        setCloseStudioDialog({ busy: false, error: t('studio.closeGuardFailed') })
        return
      }
    }
    if (!mountedRef.current) return
    setCloseStudioDialog(null)
    onClose()
  }, [closeStudioDialog, onClose, performSave, t])

  const confirmCloseStudioDiscard = useCallback(() => {
    setCloseStudioDialog(null)
    onClose()
  }, [onClose])

  const reloadTabFromDisk = useCallback(async (tabId: number, force = false): Promise<boolean> => {
    const snapTab = tabsRef.current.find((x) => x.id === tabId)
    if (!snapTab?.filePath) return false
    try {
      const res = await studioApi.filesRead(sessionId, snapTab.filePath)
      const latest = tabsRef.current.find((x) => x.id === tabId)
      if (!latest || !latest.filePath || !sameRelPath(latest.filePath, snapTab.filePath)) return false
      if (latest.dirty && !force) {
        mutateTabs((prev) => prev.map((x) => (x.id === tabId ? markExternalChanged(x, true) : x)))
        return false
      }
      if (latest.kind === 'notebook') getStudioRuntime().queryQueue.cancelOwner(`notebook:${tabId}`)
      if (latest.kind === 'dashboard') {
        getStudioRuntime().queryQueue.cancelOwner(`dashboard:${tabId}`)
        try {
          const mb = getStudioRuntime().mapBridge
          if (mb) mb.highlight(null, { source: `dash-tab:${tabId}` })
        } catch { /* ignore */ }
      }
      mutateTabs((prev) => prev.map((x) => (x.id === tabId
        ? applyReloadSuccess(x, res.path ?? snapTab.filePath!, res.content, { mtimeMs: res.mtimeMs, hash: res.hash })
        : x)))
      bumpWorkspace()
      return true
    } catch (err) {
      if (err instanceof StudioApiError && (err.code === 'FILE_NOT_FOUND' || err.code === 'FILE_GONE' || err.status === 404)) {
        mutateTabs((prev) => prev.map((x) => (x.id === tabId ? markMissing(x, true) : x)))
      }
      return false
    }
  }, [bumpWorkspace, mutateTabs, sessionId])

  // 冲突对话框操作
  const conflictReload = useCallback(async () => {
    const c = conflictDialog
    if (!c) return
    setConflictDialog(null)
    const ok = await reloadTabFromDisk(c.tabId, true)
    if (!ok && mountedRef.current) showToast(t('studio.fileMissingBanner'), 'error')
  }, [conflictDialog, reloadTabFromDisk, showToast, t])

  const conflictSaveAs = useCallback(() => {
    const c = conflictDialog
    if (!c) return
    setConflictDialog(null)
    void openSaveAsDialog(c.tabId)
  }, [conflictDialog, openSaveAsDialog])

  const conflictOverwrite = useCallback(() => {
    const c = conflictDialog
    if (!c) return
    setConflictDialog(null)
    void performSave(c.tabId, { force: true })
  }, [conflictDialog, performSave])

  // ---------- 关闭 / 删除 / 重命名 ----------

  const removeTabAndActivate = useCallback((tabId: number): void => {
    const prev = tabsRef.current
    const idx = prev.findIndex((x) => x.id === tabId)
    if (idx < 0) return
    const target = prev[idx]!
    if (target.kind === 'notebook') getStudioRuntime().queryQueue.cancelOwner(`notebook:${tabId}`)
    if (target.kind === 'dashboard') {
      getStudioRuntime().queryQueue.cancelOwner(`dashboard:${tabId}`)
      try {
        const mb = getStudioRuntime().mapBridge
        if (mb) mb.highlight(null, { source: `dash-tab:${tabId}` })
      } catch { /* ignore */ }
    }
    let remaining = prev.filter((x) => x.id !== tabId)
    if (remaining.length === 0) {
      const id = allocateTabId()
      remaining = [createTab('query', { id, title: t('studio.tabUntitledQuery'), sql: '' })]
    }
    mutateTabs(() => remaining)
    if (activeTabIdRef.current === tabId) {
      const fallback = remaining[Math.min(idx, remaining.length - 1)] ?? remaining[0]!
      setActiveTabId(fallback.id)
    }
  }, [mutateTabs, t])

  const doCloseTab = useCallback((tabId: number) => {
    removeTabAndActivate(tabId)
  }, [removeTabAndActivate])

  const requestCloseTab = useCallback((tabId: number) => {
    const tab = tabsRef.current.find((x) => x.id === tabId)
    if (!tab) return
    if (tab.dirty) {
      setCloseDialog({ tabId, busy: false })
      return
    }
    doCloseTab(tabId)
  }, [doCloseTab])

  const confirmCloseSave = useCallback(async () => {
    const d = closeDialog
    if (!d || d.busy) return
    setCloseDialog({ ...d, busy: true })
    const res = await performSave(d.tabId)
    if (!mountedRef.current) return
    if (res.ok) {
      setCloseDialog(null)
      doCloseTab(d.tabId)
    } else {
      setCloseDialog((cur) => (cur && cur.tabId === d.tabId ? { ...cur, busy: false } : cur))
    }
  }, [closeDialog, doCloseTab, performSave])

  const confirmCloseDiscard = useCallback(() => {
    const d = closeDialog
    if (!d) return
    setCloseDialog(null)
    doCloseTab(d.tabId)
  }, [closeDialog, doCloseTab])

  // 删除文件
  const requestDeleteTab = useCallback((tabId: number) => {
    const tab = tabsRef.current.find((x) => x.id === tabId)
    if (!tab?.filePath) return
    setDeleteConfirm({
      path: tab.filePath,
      tabId,
      expectedMtimeMs: tab.mtimeMs,
      dirty: tab.dirty,
    })
  }, [])

  const requestDeleteEntry = useCallback((entry: FilesMeta) => {
    const open = tabsRef.current.find((x) => sameRelPath(x.filePath, entry.path))
    if (open && open.filePath) {
      setDeleteConfirm({
        path: open.filePath,
        tabId: open.id,
        expectedMtimeMs: open.mtimeMs ?? entry.mtimeMs,
        dirty: open.dirty,
      })
    } else {
      setDeleteConfirm({ path: entry.path, tabId: null, expectedMtimeMs: entry.mtimeMs })
    }
  }, [])

  const confirmDelete = useCallback(async () => {
    const d = deleteConfirm
    if (!d || d.busy) return
    setDeleteConfirm({ ...d, busy: true, error: null })
    try {
      const res = await studioApi.filesDelete(sessionId, {
        path: d.path,
        ...(d.expectedMtimeMs !== undefined ? { expectedMtimeMs: d.expectedMtimeMs } : {}),
      })
      const removedIds = tabsRef.current.filter((x) => sameRelPath(x.filePath, res.path) || sameRelPath(x.filePath, d.path)).map((x) => x.id)
      for (const id of removedIds) {
        const tab = tabsRef.current.find((x) => x.id === id)
        if (tab?.kind === 'notebook') getStudioRuntime().queryQueue.cancelOwner(`notebook:${id}`)
        if (tab?.kind === 'dashboard') {
          getStudioRuntime().queryQueue.cancelOwner(`dashboard:${id}`)
          try {
            const mb = getStudioRuntime().mapBridge
            if (mb) mb.highlight(null, { source: `dash-tab:${id}` })
          } catch { /* ignore */ }
        }
      }
      const prev = tabsRef.current
      const activeIdx = prev.findIndex((x) => x.id === activeTabIdRef.current)
      let remaining = prev.filter((x) => !removedIds.includes(x.id))
      if (remaining.length === 0) {
        const id = allocateTabId()
        remaining = [createTab('query', { id, title: t('studio.tabUntitledQuery'), sql: '' })]
      }
      mutateTabs(() => remaining)
      if (removedIds.includes(activeTabIdRef.current)) {
        const fallback = remaining[Math.min(Math.max(0, activeIdx), remaining.length - 1)] ?? remaining[0]!
        setActiveTabId(fallback.id)
      }
      getStudioRuntime().bus.emit(STUDIO_EVENTS.docDeleted, { path: res.path })
      bumpWorkspace()
      showToast(t('studio.fileDeleted').replace('{path}', res.path))
      setDeleteConfirm(null)
    } catch (err) {
      if (!mountedRef.current) return
      if (err instanceof StudioApiError && err.code === 'FILE_CONFLICT' && d.expectedMtimeMs !== undefined) {
        setDeleteConfirm({ ...d, busy: false, expectedMtimeMs: undefined, conflict: true, error: null })
        return
      }
      if (err instanceof StudioApiError && (err.code === 'FILE_GONE' || err.code === 'FILE_NOT_FOUND')) {
        // 文件已不存在：按已删除处理
        setDeleteConfirm(null)
        const removedIds = tabsRef.current.filter((x) => sameRelPath(x.filePath, d.path)).map((x) => x.id)
        if (removedIds.length > 0) {
          let remaining = tabsRef.current.filter((x) => !removedIds.includes(x.id))
          if (remaining.length === 0) {
            const id = allocateTabId()
            remaining = [createTab('query', { id, title: t('studio.tabUntitledQuery'), sql: '' })]
          }
          mutateTabs(() => remaining)
          if (removedIds.includes(activeTabIdRef.current)) setActiveTabId(remaining[0]!.id)
        }
        getStudioRuntime().bus.emit(STUDIO_EVENTS.docDeleted, { path: d.path })
        bumpWorkspace()
        return
      }
      setDeleteConfirm({ ...d, busy: false, error: t('studio.deleteFailed').replace('{msg}', errText(err)) })
    }
  }, [bumpWorkspace, deleteConfirm, mutateTabs, sessionId, showToast, t])

  // 重命名
  const requestRenameTab = useCallback((tabId: number) => {
    const tab = tabsRef.current.find((x) => x.id === tabId)
    if (!tab?.filePath) return
    setRenameDialog({
      originalPath: tab.filePath,
      tabId,
      initialPath: tab.filePath,
      expectedMtimeMs: tab.mtimeMs,
      error: null,
      busy: false,
    })
  }, [])

  const requestRenameEntry = useCallback((entry: FilesMeta) => {
    const open = tabsRef.current.find((x) => sameRelPath(x.filePath, entry.path))
    if (open && open.filePath) {
      setRenameDialog({
        originalPath: open.filePath,
        tabId: open.id,
        initialPath: open.filePath,
        expectedMtimeMs: open.mtimeMs ?? entry.mtimeMs,
        error: null,
        busy: false,
      })
    } else {
      setRenameDialog({
        originalPath: entry.path,
        tabId: null,
        initialPath: entry.path,
        expectedMtimeMs: entry.mtimeMs,
        error: null,
        busy: false,
      })
    }
  }, [])

  const handleRenameSubmit = useCallback(async (newPath: string): Promise<void> => {
    const d = renameDialog
    if (!d || d.busy) return
    let from = d.originalPath
    let expected = d.expectedMtimeMs
    if (d.tabId !== null) {
      let tab = tabsRef.current.find((x) => x.id === d.tabId)
      if (!tab?.filePath) {
        setRenameDialog({ ...d, error: t('studio.renameFailed').replace('{msg}', 'tab missing') })
        return
      }
      if (tab.dirty) {
        setRenameDialog({ ...d, busy: true, error: null })
        const saved = await performSave(d.tabId)
        if (!saved.ok) {
          setRenameDialog((cur) => (cur ? { ...cur, busy: false, error: t('studio.renameFailed').replace('{msg}', t('studio.fileSave')) } : cur))
          return
        }
        tab = tabsRef.current.find((x) => x.id === d.tabId) ?? saved.tab
        if (!tab?.filePath) return
      }
      from = tab.filePath
      expected = tab.mtimeMs
    }
    const to = normalizeRelPath(newPath)
    if (!to || to === from) {
      setRenameDialog(null)
      return
    }
    setRenameDialog({ ...d, busy: true, error: null })
    try {
      const res = await studioApi.filesRename(sessionId, {
        from,
        to,
        ...(expected !== undefined ? { expectedMtimeMs: expected } : {}),
        createDirs: true,
      })
      mutateTabs((prev) => prev.map((x) => {
        if (d.tabId !== null && x.id === d.tabId) return applyRenameSuccess(x, res)
        if (d.tabId === null && sameRelPath(x.filePath, from)) return applyRenameSuccess(x, res)
        return x
      }))
      getStudioRuntime().bus.emit(STUDIO_EVENTS.docRenamed, {
        oldPath: res.from,
        newPath: res.to,
        mtimeMs: res.meta.mtimeMs,
      })
      bumpWorkspace()
      setRenameDialog(null)
      if (res.panesUpdated && res.panesUpdated > 0) showToast(t('studio.fileSaved'))
    } catch (err) {
      if (!mountedRef.current) return
      const msg = err instanceof StudioApiError ? err.message : errText(err)
      setRenameDialog((cur) => (cur ? { ...cur, busy: false, error: t('studio.renameFailed').replace('{msg}', msg) } : cur))
    }
  }, [bumpWorkspace, mutateTabs, performSave, renameDialog, sessionId, showToast, t])

  // 复制路径
  const copyRelPath = useCallback(async (path: string) => {
    const ok = await copyText(path)
    showToast(ok ? t('studio.copied') : t('studio.copyFailed'), ok ? 'info' : 'error')
  }, [showToast, t])

  // ---------- 外部变更轮询 ----------

  const checkExternalChanges = useCallback(async () => {
    if (pollBusyRef.current) return
    const bound = tabsRef.current.filter((x) => x.filePath)
    if (bound.length === 0) return
    pollBusyRef.current = true
    try {
      const paths = Array.from(new Set(bound.map((x) => x.filePath!)))
      const res = await studioApi.filesStat(sessionId, paths)
      if (!mountedRef.current) return
      const statMap = new Map(res.stats.map((s) => [normalizeRelPath(s.path), s]))
      for (const tab of tabsRef.current) {
        if (!tab.filePath) continue
        const st = statMap.get(normalizeRelPath(tab.filePath))
        if (!st || st.error) continue
        if (!st.exists) {
          if (!tab.missing) mutateTabs((prev) => prev.map((x) => (x.id === tab.id ? markMissing(x, true) : x)))
          continue
        }
        if (tab.missing) mutateTabs((prev) => prev.map((x) => (x.id === tab.id ? markMissing(x, false) : x)))
        if (st.mtimeMs !== undefined && tab.mtimeMs !== undefined && Math.abs(st.mtimeMs - tab.mtimeMs) > 0.5) {
          const latest = tabsRef.current.find((x) => x.id === tab.id)
          if (!latest || latest.externalChanged) continue
          const isActive = latest.id === activeTabIdRef.current
          const busy = latest.kind === 'notebook'
            ? Boolean(latest.runMode)
            : latest.kind === 'dashboard'
              ? latest.refreshing
              : Boolean(latest.running)
          const saving = savingIdsRef.current.has(latest.id)
          if (!latest.dirty && !isActive && !busy && !saving) {
            void reloadTabFromDisk(latest.id, false)
          } else {
            mutateTabs((prev) => prev.map((x) => (x.id === latest.id ? markExternalChanged(x, true) : x)))
            getStudioRuntime().bus.emit(STUDIO_EVENTS.docExternalChanged, { filePath: latest.filePath, mtimeMs: st.mtimeMs })
          }
        } else if (tab.externalChanged && st.mtimeMs !== undefined && tab.mtimeMs !== undefined && Math.abs(st.mtimeMs - tab.mtimeMs) <= 0.5) {
          mutateTabs((prev) => prev.map((x) => (x.id === tab.id ? markExternalChanged(x, false) : x)))
        }
      }
    } catch {
      // 忽略轮询错误
    } finally {
      pollBusyRef.current = false
    }
  }, [mutateTabs, reloadTabFromDisk, sessionId])

  useEffect(() => {
    void checkExternalChanges()
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void checkExternalChanges()
    }, 2000)
    const onFocus = (): void => { void checkExternalChanges() }
    const onVis = (): void => { if (document.visibilityState === 'visible') void checkExternalChanges() }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVis)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [checkExternalChanges])

  // 离开保护：有未保存标签时提示
  const hasDirty = tabs.some((x) => x.dirty)
  useEffect(() => {
    if (!hasDirty) return
    const onBeforeUnload = (e: BeforeUnloadEvent): void => {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [hasDirty])

  // 新建标签菜单外部点击与 Escape 关闭由 NewDocMenu（Portal + anchorRef）统一处理

  // ---------- 查询执行 ----------

  const pushHistory = useCallback((entry: Omit<HistoryEntry, 'id' | 'at'>): void => {
    const e: HistoryEntry = { ...entry, id: nextHistoryIdRef.current++, at: Date.now() }
    setHistory((prev) => [e, ...prev].slice(0, MAX_HISTORY))
  }, [])

  const runQueryForTab = useCallback(async (tabId: number, sqlOverride?: string) => {
    const tab = tabsRef.current.find((x) => x.id === tabId)
    if (!tab || tab.kind !== 'query' || tab.running) return
    const sql = (sqlOverride ?? tab.sql).trim()
    if (!sql) {
      updateQueryTab(tabId, (x) => ({ ...x, resultError: t('studio.emptySql') }))
      return
    }
    updateQueryTab(tabId, (x) => ({ ...x, running: true, resultError: null, selectedRow: null }))
    const queue = getStudioRuntime().queryQueue
    const sessionKey = sessionId ?? 'default'
    try {
      const vp = bridge.getViewport()
      const res = await queue.run({ sessionId: sessionKey, owner: 'studio' }, async (ctx) => {
        return studioApi.query(
          sessionId,
          {
            sql,
            maxRows,
            viewport: { bbox: vp.bboxWgs84, zoom: vp.zoom, sizePx: vp.sizePx },
            clientQueryId: ctx.clientQueryId,
          },
          ctx.signal,
        )
      })
      if (!mountedRef.current) return
      updateQueryTab(tabId, (x) => ({
        ...x,
        lastResult: {
          queryId: res.queryId,
          sql,
          columns: res.columns,
          rows: res.rows,
          rowCount: res.rowCount,
          truncated: res.truncated,
          ...(res.truncatedReason ? { truncatedReason: res.truncatedReason } : {}),
          elapsedMs: res.elapsedMs,
          statementKind: res.statementKind,
          ...(res.warnings ? { warnings: res.warnings } : {}),
        } satisfies ResultSetState,
        resultError: null,
        selectedRow: null,
        profile: null,
        profileLoading: false,
        profileError: null,
        lastProfileTarget: null,
        lastProfileLabel: null,
        resultTab: x.resultTab ?? 'result',
      }))
      pushHistory({ sql, elapsedMs: res.elapsedMs, rows: res.rowCount, ok: true })
      void refreshCatalog()
      void refreshStatus()
      if (res.truncatedReason === 'byteLimit') showToast(t('studio.statusTruncatedBytes'))
    } catch (err) {
      if (!mountedRef.current) return
      if (isCancelledErr(err)) {
        pushHistory({ sql, elapsedMs: 0, rows: 0, ok: false, error: t('studio.cancelled') })
        showToast(t('studio.cancelled'))
      } else {
        const msg = errText(err)
        updateQueryTab(tabId, (x) => ({ ...x, resultError: msg }))
        pushHistory({ sql, elapsedMs: 0, rows: 0, ok: false, error: msg })
      }
    } finally {
      if (mountedRef.current) updateQueryTab(tabId, (x) => ({ ...x, running: false }))
    }
  }, [bridge, maxRows, pushHistory, refreshCatalog, refreshStatus, sessionId, showToast, t, updateQueryTab])

  const stopQuery = useCallback(() => {
    getStudioRuntime().queryQueue.cancelOwner('studio')
    mutateTabs((prev) => prev.map((x) => (x.kind === 'query' && x.running ? { ...x, running: false } : x)))
  }, [mutateTabs])

  const formatActive = useCallback(() => {
    const tab = tabsRef.current.find((x) => x.id === activeTabIdRef.current)
    if (!tab || tab.kind !== 'query') return
    const formatted = formatSql(tab.sql)
    if (formatted && formatted !== tab.sql) updateQueryTab(tab.id, (x) => updateTabSql(x, formatted))
  }, [updateQueryTab])

  const mountResultToMap = useCallback(async (): Promise<void> => {
    const tab = tabsRef.current.find((x) => x.id === activeTabIdRef.current)
    if (!tab || tab.kind !== 'query') return
    const sql = (tab.lastResult?.sql ?? tab.sql).trim()
    if (!sql) {
      showToast(t('studio.emptySql'), 'error')
      return
    }
    if (mountingToMap) return
    setMountingToMap(true)
    try {
      const res = await studioApi.mountResult(sessionId, { sql })
      bridge.refreshState()
      void refreshCatalog()
      void refreshStatus()
      showToast(
        res.truncated
          ? t('studio.mountedTruncated').replace('{n}', String(res.featureCount))
          : t('studio.mountedToMap').replace('{n}', String(res.featureCount)),
      )
    } catch (err) {
      showToast(errText(err), 'error')
    } finally {
      if (mountedRef.current) setMountingToMap(false)
    }
  }, [bridge, mountingToMap, refreshCatalog, refreshStatus, sessionId, showToast, t])

  const runProfile = useCallback(async (
    tabId: number,
    target: { kind: 'relation'; sqlName: string } | { kind: 'sql'; sql: string },
    label: string,
  ): Promise<void> => {
    updateQueryTab(tabId, (x) => ({ ...x, profileLoading: true, profileError: null, lastProfileTarget: target, lastProfileLabel: label }))
    try {
      const res = await studioApi.profile(sessionId, target)
      if (!mountedRef.current) return
      updateQueryTab(tabId, (x) => ({ ...x, profile: res, profileError: null, profileLoading: false }))
    } catch (err) {
      if (!mountedRef.current) return
      updateQueryTab(tabId, (x) => ({ ...x, profile: null, profileError: errText(err), profileLoading: false }))
    }
  }, [sessionId, updateQueryTab])

  // 切换到「概览」时自动对当前结果执行 SUMMARIZE
  const activeQueryTab = activeTab.kind === 'query' ? activeTab : null
  useEffect(() => {
    if (!activeQueryTab) return
    if ((activeQueryTab.resultTab ?? 'result') !== 'overview') return
    const result = activeQueryTab.lastResult
    if (!result || activeQueryTab.profile || activeQueryTab.profileLoading || activeQueryTab.profileError) return
    if (activeQueryTab.lastProfileTarget) return
    void runProfile(activeQueryTab.id, { kind: 'sql', sql: result.sql }, result.sql)
  }, [activeQueryTab, runProfile])

  const refreshOverviewProfile = (): void => {
    const tab = tabsRef.current.find((x) => x.id === activeTabIdRef.current)
    if (!tab || tab.kind !== 'query') return
    if (tab.lastProfileTarget) {
      void runProfile(tab.id, tab.lastProfileTarget, tab.lastProfileLabel ?? '')
      return
    }
    if (tab.lastResult) {
      void runProfile(tab.id, { kind: 'sql', sql: tab.lastResult.sql }, tab.lastResult.sql)
      return
    }
    showToast(t('studio.overviewEmpty'), 'info')
  }

  // ---------- 目录操作 ----------

  const findRefColumns = (ref: CatalogRef): Array<{ name: string; type: string }> => {
    if (!catalog) return []
    if (ref.kind === 'layer') {
      const l = catalog.layers.find((x) => x.id === ref.id || x.sqlName === ref.sqlName)
      return l?.columns ?? []
    }
    if (ref.kind === 'service') {
      const s = catalog.services.find((x) => x.id === ref.id || x.sqlName === ref.sqlName)
      return (s?.fields ?? []).map((f) => ({ name: f.name, type: f.type }))
    }
    if (ref.kind === 'external') {
      for (const db of catalog.databases ?? []) {
        const tb = db.tables.find((x) => x.sqlName === ref.sqlName)
        if (tb) return tb.columns
      }
      const e = catalog.external.find((x) => x.id === ref.id || x.sqlName === ref.sqlName)
      return e?.columns ?? []
    }
    const m = [...catalog.memory.tables, ...catalog.memory.views].find((x) => x.name === ref.sqlName)
    return (m?.columns ?? []).map((c) => ({ name: c.name, type: c.type }))
  }

  const handleGenerateSelect = (ref: CatalogRef): void => {
    setSelectedSqlName(ref.sqlName)
    const sql = buildSelectQuery(ref.sqlName, 100)
    const cur = tabsRef.current.find((x) => x.id === activeTabIdRef.current)
    if (cur && cur.kind === 'query') {
      updateQueryTab(cur.id, (tab) => ({ ...updateTabSql(tab, sql), resultTab: 'result' }))
    } else {
      const id = newQueryTab('blank', sql)
      updateQueryTab(id, (tab) => ({ ...tab, resultTab: 'result' }))
    }
  }

  const handleProfileRef = (ref: CatalogRef): void => {
    setSelectedSqlName(ref.sqlName)
    let targetId: number
    const cur = tabsRef.current.find((x) => x.id === activeTabIdRef.current)
    if (cur && cur.kind === 'query') targetId = cur.id
    else {
      const existingQuery = [...tabsRef.current].reverse().find((x): x is QueryTabState => x.kind === 'query')
      if (existingQuery) {
        targetId = existingQuery.id
        setActiveTabId(targetId)
      } else {
        targetId = newQueryTab('blank', '')
      }
    }
    updateQueryTab(targetId, (tab) => ({ ...tab, resultTab: 'overview' }))
    void runProfile(targetId, { kind: 'relation', sqlName: ref.sqlName }, ref.sqlName)
  }

  const handleHighlight = async (ref: CatalogRef): Promise<void> => {
    try {
      const res = await studioApi.itemsGeometry(sessionId, {
        item: {
          kind: ref.kind,
          ...(ref.id ? { id: ref.id } : {}),
          sqlName: ref.sqlName,
        },
        limit: 2000,
      })
      if (res.featureCollection.features.length > 0) {
        bridge.highlight(res.featureCollection, { fit: true })
        showToast(t('studio.highlighted').replace('{n}', String(res.featureCollection.features.length)))
      } else {
        showToast(t('studio.highlightEmpty'), 'error')
      }
    } catch (err) {
      showToast(errText(err), 'error')
    }
  }

  const handleCopyName = async (ref: CatalogRef): Promise<void> => {
    const ok = await copyText(ref.sqlName)
    showToast(ok ? t('studio.copied') : t('studio.copyFailed'), ok ? 'info' : 'error')
  }

  const handleCopyInfo = async (ref: CatalogRef): Promise<void> => {
    const kindLabel =
      ref.kind === 'layer'
        ? 'Layer'
        : ref.kind === 'service'
          ? `Service (${ref.serviceKind ?? ''})`
          : ref.kind === 'external'
            ? 'External'
            : 'Memory'
    const text = buildTableInfoText({
      sqlName: ref.sqlName,
      kindLabel,
      ...(ref.rowCount !== undefined ? { rowCount: ref.rowCount } : {}),
      columns: findRefColumns(ref),
    })
    const ok = await copyText(text)
    showToast(ok ? t('studio.copied') : t('studio.copyFailed'), ok ? 'info' : 'error')
  }

  const handleSyncLayer = async (layer: CatalogLayerItem): Promise<void> => {
    setBusyIds((p) => ({ ...p, [layer.id]: true }))
    try {
      const res = await studioApi.syncLayer(sessionId, layer.id)
      void refreshCatalog()
      if (res.error) showToast(res.error, 'error')
      else showToast(t('studio.syncDone').replace('{n}', layer.name))
    } catch (err) {
      showToast(errText(err), 'error')
    } finally {
      setBusyIds((p) => {
        const next = { ...p }
        delete next[layer.id]
        return next
      })
    }
  }

  const handleLoadService = async (svc: CatalogServiceItem): Promise<void> => {
    if (svc.wmsOnly) {
      startWmsPick(svc)
      return
    }
    setBusyIds((p) => ({ ...p, [svc.id]: true }))
    try {
      const vp = bridge.getViewport()
      const res = await studioApi.servicesLoad(sessionId, {
        serviceId: svc.id,
        bbox: vp.bboxWgs84,
        zoom: vp.zoom,
      })
      void refreshCatalog()
      void refreshStatus()
      const cache = res.service.cache
      if (cache?.truncated) showToast(t('studio.serviceLoadedTruncated').replace('{n}', String(cache.rowCount)))
      else showToast(t('studio.serviceLoaded').replace('{name}', res.service.name).replace('{n}', String(cache?.rowCount ?? 0)))
    } catch (err) {
      void refreshCatalog()
      showToast(errText(err), 'error')
    } finally {
      setBusyIds((p) => {
        const next = { ...p }
        delete next[svc.id]
        return next
      })
    }
  }

  const handleRemoveService = async (svc: CatalogServiceItem): Promise<void> => {
    try {
      await studioApi.servicesRemove(sessionId, svc.id)
      if (wms?.serviceId === svc.id) setWms(null)
      void refreshCatalog()
      void refreshStatus()
    } catch (err) {
      showToast(errText(err), 'error')
    }
  }

  const handleRemoveMount = async (mnt: CatalogExternalItem): Promise<void> => {
    try {
      await studioApi.mountsRemove(sessionId, mnt.id)
      void refreshCatalog()
    } catch (err) {
      showToast(errText(err), 'error')
    }
  }

  const handleRefreshMount = async (mnt: CatalogExternalItem): Promise<void> => {
    setBusyIds((p) => ({ ...p, [mnt.id]: true }))
    try {
      await studioApi.mountsRefresh(sessionId, mnt.id)
      void refreshCatalog()
    } catch (err) {
      showToast(errText(err), 'error')
    } finally {
      setBusyIds((p) => {
        const next = { ...p }
        delete next[mnt.id]
        return next
      })
    }
  }

  const handleDetachDatabase = async (db: CatalogAttachedDatabase): Promise<void> => {
    try {
      await studioApi.databasesDetach(sessionId, db.alias)
      void refreshCatalog()
      showToast(t('studio.databaseDetached').replace('{alias}', db.alias))
    } catch (err) {
      showToast(errText(err), 'error')
    }
  }

  const handleRefreshDatabase = async (db: CatalogAttachedDatabase): Promise<void> => {
    setBusyIds((p) => ({ ...p, [db.id]: true }))
    try {
      await studioApi.databasesRefresh(sessionId, db.alias)
      void refreshCatalog()
    } catch (err) {
      showToast(errText(err), 'error')
    } finally {
      setBusyIds((p) => {
        const next = { ...p }
        delete next[db.id]
        return next
      })
    }
  }

  // ---------- 打开停靠面板 ----------

  const pushDashboardPane = useCallback(async (filePath: string, title?: string) => {
    try {
      const pb = getStudioRuntime().paneBridge
      if (pb) {
        pb.openDashboardPane(filePath, { ...(title ? { title } : {}), focus: true })
        showToast(t('studio.dashPushDone'))
        return
      }
      await studioApi.openHtmlPane(sessionId, { path: filePath, ...(title ? { title } : {}) })
      showToast(t('studio.dashPushDone'))
    } catch (err) {
      showToast(t('studio.panePushFailed').replace('{msg}', errText(err)), 'error')
    }
  }, [sessionId, showToast, t])

  // ---------- WMS 点查 ----------

  const doWmsQuery = useCallback(async (svc: CatalogServiceItem, payload: WmsPickPayload) => {
    setWms({ serviceId: svc.id, serviceName: svc.name, loading: true, error: null, result: null })
    try {
      const res = await studioApi.wmsQuery(sessionId, {
        serviceId: svc.id,
        mapViewport3857: payload.bbox3857,
        width: payload.width,
        height: payload.height,
        pixel: payload.pixel,
      })
      if (mountedRef.current) {
        setWms({ serviceId: svc.id, serviceName: svc.name, loading: false, error: null, result: res })
      }
    } catch (err) {
      if (mountedRef.current) {
        setWms({ serviceId: svc.id, serviceName: svc.name, loading: false, error: errText(err), result: null })
      }
    }
  }, [sessionId])

  const startWmsPick = useCallback((svc: CatalogServiceItem) => {
    pickServiceRef.current = svc
    setPickingService(svc)
    bridge.startWmsPick((payload) => {
      const target = pickServiceRef.current
      pickServiceRef.current = null
      setPickingService(null)
      if (target) void doWmsQuery(target, payload)
    })
  }, [bridge, doWmsQuery])

  const cancelWmsPick = useCallback(() => {
    pickServiceRef.current = null
    setPickingService(null)
    bridge.cancelWmsPick()
  }, [bridge])

  // ---------- 快捷键 / Escape ----------

  const anyDialogOpen = Boolean(
    mountDialogOpen || serviceDialogOpen || templatesOpen || conflictDialog || closeDialog || renameDialog || deleteConfirm || saveAsDialog,
  )

  useEffect(() => {
    if (hidden) return
    const onKey = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && (e.key === 's' || e.key === 'S')) {
        e.preventDefault()
        const id = activeTabIdRef.current
        const tab = tabsRef.current.find((x) => x.id === id)
        if (tab) void performSave(id)
        return
      }
      if (e.key !== 'Escape') return
      if (anyDialogOpen) return
      if (newTabMenuOpen) {
        setNewTabMenuOpen(false)
        return
      }
      if (pickingService) {
        e.preventDefault()
        cancelWmsPick()
        return
      }
      if (historyOpen) {
        setHistoryOpen(false)
        return
      }
      if (mode === 'full' && onToggleFull) {
        e.preventDefault()
        onToggleFull()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [hidden, anyDialogOpen, newTabMenuOpen, pickingService, historyOpen, mode, onToggleFull, cancelWmsPick, performSave])

  // 卸载时清理点查状态与 Studio 队列
  useEffect(() => {
    return () => {
      pickServiceRef.current = null
      bridge.cancelWmsPick()
      getStudioRuntime().queryQueue.cancelOwner('studio')
    }
  }, [bridge])

  // ---------- 高度拖拽（半屏模式） ----------

  const onResizePointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (mode !== 'half' || !onHeightChange) return
    e.preventDefault()
    const startY = e.clientY
    const startH = rootRef.current?.getBoundingClientRect().height ?? heightPx ?? 320
    const onMove = (ev: PointerEvent): void => {
      const next = Math.max(180, startH + (startY - ev.clientY))
      onHeightChange(Math.round(next))
    }
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  // ---------- 左侧栏宽度横向拖拽 ----------

  const persistSidebarWidth = (w: number): void => {
    try {
      window.sessionStorage.setItem('duckmap:studio:sidebarWidth', String(w))
    } catch { /* ignore */ }
  }

  const onSidebarResizePointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    e.preventDefault()
    const startX = e.clientX
    const startW = sidebarWidth
    const bodyW = studioBodyRef.current?.getBoundingClientRect().width ?? window.innerWidth
    const maxW = Math.max(220, Math.min(600, Math.floor(bodyW - 320)))
    setSidebarDragging(true)
    const prevCursor = document.body.style.cursor
    const prevSelect = document.body.style.userSelect
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    let latestW = startW
    const onMove = (ev: PointerEvent): void => {
      latestW = Math.round(Math.max(160, Math.min(maxW, startW + (ev.clientX - startX))))
      setSidebarWidth(latestW)
    }
    const onUp = (): void => {
      setSidebarDragging(false)
      document.body.style.cursor = prevCursor
      document.body.style.userSelect = prevSelect
      persistSidebarWidth(latestW)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  // ---------- 结果面板高度纵向拖拽 ----------

  const persistResultSizePct = (pct: number): void => {
    try {
      window.sessionStorage.setItem('duckmap:studio:resultSize', String(pct))
    } catch { /* ignore storage errors */ }
  }

  const onResultResizePointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const container = queryPanelRef.current
    if (!container) return
    e.preventDefault()
    const panelH = container.getBoundingClientRect().height
    if (panelH <= 0) return
    const startY = e.clientY
    const startPct = resultSizePct
    setResultDragging(true)
    const prevCursor = document.body.style.cursor
    const prevSelect = document.body.style.userSelect
    document.body.style.cursor = 'row-resize'
    document.body.style.userSelect = 'none'
    let latestPct = startPct
    const onMove = (ev: PointerEvent): void => {
      const deltaPct = ((startY - ev.clientY) / panelH) * 100
      latestPct = Math.round(Math.max(25, Math.min(78, startPct + deltaPct)))
      setResultSizePct(latestPct)
    }
    const onUp = (): void => {
      setResultDragging(false)
      document.body.style.cursor = prevCursor
      document.body.style.userSelect = prevSelect
      persistResultSizePct(latestPct)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  const resetResultSize = (): void => {
    setResultSizePct(54)
    persistResultSizePct(54)
  }

  const rootStyle: CSSProperties = {}
  if (hidden) {
    rootStyle.display = 'none'
  } else if (mode === 'half') {
    if (heightPx) {
      rootStyle.height = `${heightPx}px`
      rootStyle.flex = '0 0 auto'
    } else {
      rootStyle.height = '46%'
      rootStyle.flex = '0 0 46%'
    }
  }

  // ---------- 当前查询标签派生状态 ----------
  const queryTab = activeTab.kind === 'query' ? activeTab : null
  const activeSql = queryTab?.sql ?? ''
  const running = Boolean(queryTab?.running)
  const result = queryTab?.lastResult ?? null
  const resultError = queryTab?.resultError ?? null
  const resultTab = queryTab?.resultTab ?? 'result'
  const selectedRow = queryTab?.selectedRow ?? null
  const profile = queryTab?.profile ?? null
  const profileLoading = Boolean(queryTab?.profileLoading)
  const profileError = queryTab?.profileError ?? null
  const gridColumns = result?.columns ?? []
  const gridRows = result?.rows ?? []
  const setResultTab = (rt: 'result' | 'chart' | 'overview'): void => {
    if (!queryTab) return
    updateQueryTab(queryTab.id, (x) => ({ ...x, resultTab: rt }))
  }
  const setTabSql = (sql: string): void => {
    if (!queryTab) return
    updateQueryTab(queryTab.id, (x) => updateTabSql(x, sql))
  }

  const activeSaving = savingTabIds.includes(activeTab.id)

  const dialogCloseName = closeDialog
    ? (tabs.find((x) => x.id === closeDialog.tabId)?.filePath ?? tabs.find((x) => x.id === closeDialog.tabId)?.title ?? '')
    : ''

  const outerTabUpdateQuery = useCallback((updater: (tab: QueryTabState) => QueryTabState) => {
    updateQueryTab(activeTabIdRef.current, updater)
  }, [updateQueryTab])
  const outerTabUpdateNotebook = useCallback((updater: (tab: NotebookTabState) => NotebookTabState) => {
    updateNotebookTab(activeTabIdRef.current, updater)
  }, [updateNotebookTab])
  const outerTabUpdateDashboard = useCallback((updater: (tab: DashboardTabState) => DashboardTabState) => {
    updateDashboardTab(activeTabIdRef.current, updater)
  }, [updateDashboardTab])
  void outerTabUpdateQuery
  void outerTabUpdateNotebook
  void outerTabUpdateDashboard

  return (
    <div
      ref={rootRef}
      className={`${styles.studioRoot} ${mode === 'full' ? styles.studioRootFull : ''}`}
      style={rootStyle}
      data-sql-studio=""
      data-mode={mode}
    >
      {mode === 'half' && onHeightChange && (
        <div
          className={styles.studioResizeHandle}
          onPointerDown={onResizePointerDown}
          onDoubleClick={() => onHeightChange(320)}
          title={t('studio.resizeHint')}
        />
      )}
      <div className={styles.studioHeader}>
        <span className={styles.studioTitle}>
          <span className={styles.studioBrand} aria-hidden="true">
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 4.1 6.3 6.8 3 9.5" />
              <path d="M8.2 10.4h4.8" />
            </svg>
          </span>
          <span>{t('studio.title')}</span>
          <span className={styles.studioConn} title={t('studio.connHint')}>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <ellipse cx="12" cy="5" rx="8" ry="3" />
              <path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5" />
              <path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3" />
            </svg>
            <span>DuckDB · :memory:</span>
          </span>
        </span>
        <span className={styles.studioHeaderSpacer} />
        <span className={styles.studioGuard} title={t('studio.guardTitle')}>
          <span className={styles.studioGuardDot} />
          <span>{t('studio.guardChip')}</span>
        </span>
        <button
          type="button"
          className={styles.studioHeaderBtn}
          onClick={() => void refreshCatalog()}
          disabled={catalogLoading}
          title={catalogLoading ? t('studio.loading') : t('studio.refresh')}
          aria-label={t('studio.refresh')}
          data-studio-refresh=""
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M21 12a9 9 0 1 1-2.64-6.36" />
            <path d="M21 4v5h-5" />
          </svg>
        </button>
        {onToggleFull && (
          <button
            type="button"
            className={`${styles.studioHeaderBtn} ${mode === 'full' ? styles.studioHeaderBtnActive : ''}`}
            onClick={onToggleFull}
            title={mode === 'full' ? t('studio.exitFullscreen') : t('studio.fullscreenHint')}
            aria-label={mode === 'full' ? t('studio.exitFullscreen') : t('studio.fullscreen')}
            data-studio-fullscreen=""
          >
            {mode === 'full' ? (
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />
              </svg>
            ) : (
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
              </svg>
            )}
          </button>
        )}
        {onMinimize && (
          <button
            type="button"
            className={styles.studioHeaderBtn}
            onClick={onMinimize}
            title={t('studio.minimizeHint')}
            aria-label={t('studio.minimize')}
            data-studio-minimize=""
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
          </button>
        )}
        <button
          type="button"
          className={styles.studioHeaderBtn}
          onClick={requestCloseStudio}
          title={t('studio.close')}
          aria-label={t('studio.close')}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </div>

      <div className={styles.queryTabsBar} role="tablist" data-studio-tabs="">
        {tabs.map((tab) => (
          <div
            key={tab.id}
            className={`${styles.queryTab} ${tab.id === activeTab.id ? styles.queryTabActive : ''}`}
            onClick={() => setActiveTabId(tab.id)}
            role="tab"
            aria-selected={tab.id === activeTab.id}
            title={tab.filePath ? `${tab.filePath}${tab.dirty ? ' •' : ''}` : tab.title}
            data-tab-id={tab.id}
            data-tab-kind={tab.kind}
            data-tab-dirty={tab.dirty ? '1' : '0'}
          >
            <span className={styles.docTypeBadge} data-tab-kind={tab.kind}>{docKindIcon(tab)}</span>
            <span className={styles.queryTabTitle}>{tab.title}</span>
            {tab.dirty && <span className={styles.queryTabDirty} title={t('studio.fileUnsaved')}>•</span>}
            {tab.missing && <span className={styles.queryTabMissing} title={t('studio.fileMissingBanner')}>⚠</span>}
            <button
              type="button"
              className={styles.queryTabClose}
              onClick={(e) => {
                e.stopPropagation()
                requestCloseTab(tab.id)
              }}
              aria-label={t('studio.closeTab')}
            >
              ×
            </button>
          </div>
        ))}
        <div className={styles.tabNewWrap} ref={newTabWrapRef}>
          <button
            type="button"
            className={styles.queryTabAdd}
            onClick={() => setNewTabMenuOpen((v) => !v)}
            title={t('studio.newTab')}
            data-new-tab-menu-btn=""
          >
            ＋ ▾
          </button>
          {newTabMenuOpen && (
            <NewDocMenu
              t={t}
              anchorRef={newTabWrapRef}
              onClose={() => setNewTabMenuOpen(false)}
              onNewQuery={(tpl) => newQueryTab(tpl)}
              onNewNotebook={(tpl) => newNotebookTab(tpl)}
              onNewDashboard={() => setTemplatesOpen(true)}
            />
          )}
        </div>
        <span className={styles.statusSpacer} />
        {openingPath && <span className={styles.tabOpeningHint}>{openingPath}</span>}
        <span className={styles.tabMeta}>{t('studio.docCount').replace('{n}', String(tabs.length))}</span>
      </div>
      <div className={styles.guardStrip} data-studio-guard="">
        <span className={styles.guardLeft}>
          <span className={styles.guardOk}>✓ {t('studio.guardOk')}</span>
          <span>{t('studio.guardReadOnly')}</span>
          <span className={styles.guardSep}>·</span>
          <span>{t('studio.guardRule')}</span>
        </span>
        <span className={styles.guardRight}>
          <span>{t('studio.guardTables').replace('{n}', String(status?.engine.memoryTableCount ?? catalog?.memory.stats.tableCount ?? 0))}</span>
          <span className={styles.guardSep}>·</span>
          <span>{t('studio.guardMaxRows').replace('{n}', maxRows.toLocaleString())}</span>
        </span>
      </div>

      <div className={styles.studioBody} ref={studioBodyRef}>
        <div
          className={styles.sidebarWrap}
          style={{ width: sidebarWidth, flexBasis: sidebarWidth }}
          data-sidebar={leftTab}
        >
          <div className={styles.sidebarSeg} role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={leftTab === 'work'}
              className={`${styles.sidebarSegBtn} ${leftTab === 'work' ? styles.sidebarSegBtnActive : ''}`}
              onClick={() => setLeftTab('work')}
              data-side-tab="work"
            >
              {t('studio.workTab')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={leftTab === 'data'}
              className={`${styles.sidebarSegBtn} ${leftTab === 'data' ? styles.sidebarSegBtnActive : ''}`}
              onClick={() => setLeftTab('data')}
              data-side-tab="data"
            >
              {t('studio.dataTab')}
            </button>
          </div>
          <div className={styles.sidebarPane}>
            {leftTab === 'work' ? (
              <WorkspacePanel
                t={t}
                sessionId={sessionId}
                active={!hidden}
                refreshToken={wsRefreshToken}
                onOpenFile={(path) => { void openDocFile(path) }}
                onOpenInPane={(path, title) => { void pushDashboardPane(path, title) }}
                onRenameFile={requestRenameEntry}
                onDeleteFile={requestDeleteEntry}
                onCopyPath={(path) => { void copyRelPath(path) }}
                onNewQuery={(tpl) => { newQueryTab(tpl) }}
                onNewNotebook={(tpl) => { newNotebookTab(tpl) }}
                onNewDashboard={() => setTemplatesOpen(true)}
                onNotice={(name) => showToast(`${t('studio.workNewFile')}: ${name}`)}
              />
            ) : (
              <CatalogPanel
                catalog={catalog}
                loading={catalogLoading}
                error={catalogError}
                activeTab={catalogTab}
                onTabChange={setCatalogTab}
                selectedSqlName={selectedSqlName}
                busyIds={busyIds}
                t={t}
                onRefresh={() => void refreshCatalog()}
                onOpenMountDialog={() => setMountDialogOpen(true)}
                onOpenAttachDatabaseDialog={() => setAttachDatabaseOpen(true)}
                onOpenServiceDialog={() => setServiceDialogOpen(true)}
                onSaveDatabase={() => setSaveDatabaseOpen(true)}
                onDetachDatabase={(db) => void handleDetachDatabase(db)}
                onRefreshDatabase={(db) => void handleRefreshDatabase(db)}
                onGenerateSelect={handleGenerateSelect}
                onProfile={handleProfileRef}
                onHighlight={(ref) => void handleHighlight(ref)}
                onCopyName={(ref) => void handleCopyName(ref)}
                onCopyInfo={(ref) => void handleCopyInfo(ref)}
                onLoadService={(svc) => void handleLoadService(svc)}
                onRemoveService={(svc) => void handleRemoveService(svc)}
                onWmsPoint={(svc) => startWmsPick(svc)}
                onRemoveMount={(mnt) => void handleRemoveMount(mnt)}
                onRefreshMount={(mnt) => void handleRefreshMount(mnt)}
                onSyncLayer={(layer) => void handleSyncLayer(layer)}
              />
            )}
          </div>
        </div>

        <div
          className={styles.sidebarResizer}
          data-dragging={sidebarDragging ? '1' : '0'}
          role="separator"
          aria-orientation="vertical"
          aria-label={t('studio.sidebarResizeHint')}
          title={t('studio.sidebarResizeHint')}
          onPointerDown={onSidebarResizePointerDown}
          onDoubleClick={() => {
            setSidebarWidth(240)
            persistSidebarWidth(240)
          }}
        >
          <span className={styles.sidebarResizerGrip} aria-hidden="true" />
        </div>

        <div className={styles.mainPane}>
          {activeTab.externalChanged && (
            <div className={styles.docWarnBanner} data-external-changed="">
              <span>{t('studio.fileExternalChangedBanner')}</span>
              <button
                type="button"
                className={styles.miniBtn}
                onClick={() => {
                  void reloadTabFromDisk(activeTab.id, true)
                }}
                data-external-reload=""
              >
                {t('studio.fileExternalReload')}
              </button>
            </div>
          )}
          {activeTab.kind === 'query' && activeTab.missing && (
            <div className={styles.docWarnBanner} data-missing-banner="">
              {t('studio.fileMissingBanner')}
            </div>
          )}

          {activeTab.kind === 'query' ? (
            <div className={styles.queryPanel} ref={queryPanelRef} data-query-panel={activeTab.id}>
              <div className={styles.editorSection}>
                <DocToolbar
                  tab={activeTab}
                  t={t}
                  saving={activeSaving}
                  onSave={() => saveButtonFor(activeTab.id)}
                  onSaveAs={() => { void openSaveAsDialog(activeTab.id) }}
                  onRename={() => requestRenameTab(activeTab.id)}
                  onDelete={() => requestDeleteTab(activeTab.id)}
                  onCopyPath={() => { if (activeTab.filePath) void copyRelPath(activeTab.filePath) }}
                >
                  {running ? (
                    <button type="button" className={styles.stopBtn} onClick={stopQuery} data-query-stop="">
                      <svg width="9" height="9" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
                        <rect x="1.5" y="1.5" width="9" height="9" rx="1" />
                      </svg>
                      {t('studio.stop')}
                    </button>
                  ) : (
                    <button type="button" className={styles.runBtn} onClick={() => void runQueryForTab(activeTab.id)} title={t('studio.runHint')} data-query-run="">
                      <svg width="10" height="10" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
                        <path d="M2 1.2 10.5 6 2 10.8Z" />
                      </svg>
                      {t('studio.run')}
                    </button>
                  )}
                  <button type="button" className={styles.studioIconBtn} onClick={formatActive} title={t('studio.formatHint')}>
                    {t('studio.format')}
                  </button>
                  <button
                    type="button"
                    className={styles.studioIconBtn}
                    onClick={() => setHistoryOpen((v) => !v)}
                    title={t('studio.history')}
                  >
                    {t('studio.history')} ({history.length})
                  </button>
                  <span className={styles.toolbarField}>
                    {t('studio.maxRows')}
                    <select
                      className={styles.maxRowsInput}
                      value={maxRows}
                      onChange={(e) => setMaxRows(Number(e.target.value))}
                      aria-label={t('studio.maxRows')}
                    >
                      <option value={1000}>1,000</option>
                      <option value={5000}>5,000</option>
                      <option value={10000}>10,000</option>
                      <option value={20000}>20,000</option>
                      <option value={50000}>50,000</option>
                    </select>
                  </span>
                  <button
                    type="button"
                    className={styles.studioIconBtn}
                    onClick={() => void mountResultToMap()}
                    disabled={mountingToMap || (!result && !activeSql.trim())}
                    title={t('studio.mountToMapHint')}
                  >
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M9 4 3 6v14l6-2 6 2 6-2V4l-6 2-6-2z" />
                      <path d="M9 4v14M15 6v14" />
                    </svg>
                    {mountingToMap ? t('studio.mountingToMap') : t('studio.mountToMap')}
                  </button>
                  {toolbarExtensions.map((ext) => (
                    <ext.component key={ext.id} sessionId={sessionId} capabilities={capabilities} />
                  ))}
                </DocToolbar>
                <div style={{ position: 'relative', flex: '1 1 auto', minHeight: 0, display: 'flex' }}>
                  <SqlEditor
                    value={activeSql}
                    onChange={setTabSql}
                    onRun={() => void runQueryForTab(activeTab.id)}
                    onFormat={formatActive}
                    completionData={completionData}
                    placeholder={t('studio.editorPh')}
                  />
                  {historyOpen && (
                    <div className={styles.historyPanel} data-studio-history="">
                      {history.length === 0 && <div className={styles.catalogEmpty}>{t('studio.historyEmpty')}</div>}
                      {history.map((h) => (
                        <button
                          key={h.id}
                          type="button"
                          className={styles.historyItem}
                          onClick={() => {
                            setTabSql(h.sql)
                            setHistoryOpen(false)
                          }}
                        >
                          <span className={styles.historySql}>{h.sql}</span>
                          <span className={styles.historyMeta}>
                            {h.ok
                              ? `${t('studio.statusElapsed')} ${h.elapsedMs} ms · ${h.rows} ${t('studio.rowsUnit')}`
                              : `${t('studio.historyFailed')}: ${h.error ?? ''}`}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <div
                className={styles.resultResizer}
                data-dragging={resultDragging ? '1' : '0'}
                role="separator"
                aria-orientation="horizontal"
                aria-label={t('studio.resultResizeHint')}
                title={t('studio.resultResizeHint')}
                onPointerDown={onResultResizePointerDown}
                onDoubleClick={resetResultSize}
                data-result-resizer=""
              >
                <span className={styles.resultResizerGrip} aria-hidden="true" />
              </div>

              <div className={styles.resultSection} style={{ flexBasis: `${resultSizePct}%` }}>
                <div className={styles.resultTabsBar}>
                  <button
                    type="button"
                    className={`${styles.resultTab} ${resultTab === 'result' ? styles.resultTabActive : ''}`}
                    onClick={() => setResultTab('result')}
                  >
                    {t('studio.resultTab')}
                    {result ? ` (${result.rowCount})` : ''}
                  </button>
                  <button
                    type="button"
                    className={`${styles.resultTab} ${resultTab === 'chart' ? styles.resultTabActive : ''}`}
                    onClick={() => setResultTab('chart')}
                  >
                    {t('studio.chartTab')}
                  </button>
                  <button
                    type="button"
                    className={`${styles.resultTab} ${resultTab === 'overview' ? styles.resultTabActive : ''}`}
                    onClick={() => setResultTab('overview')}
                  >
                    {t('studio.overviewTab')}
                  </button>
                  <span className={styles.statusSpacer} />
                  {result && (
                    <span className={styles.resultMeta}>
                      {t('studio.statusElapsed')} {formatDuration(result.elapsedMs)}
                    </span>
                  )}
                  {resultExtensions.map((ext) => (
                    <ext.component key={ext.id} sessionId={sessionId} capabilities={capabilities} />
                  ))}
                </div>
                <div className={styles.kpiStrip} data-result-kpis="">
                  <div className={styles.kpiCell}>
                    <div className={styles.kpiLabel}>{t('studio.kpiRows')}</div>
                    <div className={`${styles.kpiVal} ${result ? styles.kpiValAccent : ''}`}>
                      {result ? result.rowCount.toLocaleString() : '—'}
                    </div>
                    <div className={styles.kpiSub}>
                      {result
                        ? result.truncated
                          ? result.truncatedReason === 'byteLimit'
                            ? t('studio.statusTruncatedBytes')
                            : t('studio.statusTruncatedRows')
                          : t('studio.kpiComplete')
                        : '—'}
                    </div>
                  </div>
                  <div className={styles.kpiCell}>
                    <div className={styles.kpiLabel}>{t('studio.statusElapsed')}</div>
                    <div className={styles.kpiVal}>{result ? formatDuration(result.elapsedMs) : '—'}</div>
                    <div className={styles.kpiSub}>{t('studio.kpiLocal')}</div>
                  </div>
                  <div className={styles.kpiCell}>
                    <div className={styles.kpiLabel}>{t('studio.kpiColumns')}</div>
                    <div className={styles.kpiVal}>{result ? result.columns.length : '—'}</div>
                    <div className={styles.kpiSub}>
                      {result && result.columns.length > 0
                        ? result.columns.slice(0, 3).map((c) => c.name).join(' · ')
                        : '—'}
                    </div>
                  </div>
                  <div className={styles.kpiCell}>
                    <div className={styles.kpiLabel}>{t('studio.kpiStatus')}</div>
                    <div
                      className={`${styles.kpiVal} ${
                        resultError
                          ? styles.kpiValErr
                          : running
                            ? styles.kpiValWarn
                            : result
                              ? styles.kpiValAccent
                              : ''
                      }`}
                    >
                      {running
                        ? t('studio.running')
                        : resultError
                          ? t('studio.kpiFailed')
                          : result
                            ? t('studio.kpiDone')
                            : '—'}
                    </div>
                    <div className={styles.kpiSub}>{t('studio.guardChip')}</div>
                  </div>
                </div>
                {result?.warnings && result.warnings.length > 0 && (
                  <div className={styles.resultWarnings}>
                    {result.warnings.map((w, i) => (
                      <span key={i}>⚠ {w}</span>
                    ))}
                  </div>
                )}
                <div className={styles.resultBody}>
                  {resultError ? (
                    <div className={styles.resultError} role="alert">
                      {resultError}
                    </div>
                  ) : resultTab === 'result' ? (
                    result ? (
                      <ResultGrid
                        columns={gridColumns}
                        rows={gridRows}
                        t={t}
                        selectedRow={selectedRow}
                        onSelectRow={(idx) => updateQueryTab(activeTab.id, (x) => ({ ...x, selectedRow: idx }))}
                        onHighlightRow={(fc) => {
                          if (!fc || fc.features.length === 0) {
                            showToast(t('studio.highlightEmpty'), 'error')
                            return
                          }
                          bridge.highlight(fc)
                        }}
                      />
                    ) : (
                      <div className={styles.resultEmpty}>
                        {running ? t('studio.running') : t('studio.noResult')}
                      </div>
                    )
                  ) : resultTab === 'chart' ? (
                    <ChartPanel columns={gridColumns} rows={gridRows} t={t} />
                  ) : (
                    <OverviewPanel
                      columns={gridColumns}
                      rows={gridRows}
                      profile={profile}
                      profileLoading={profileLoading}
                      profileError={profileError}
                      onRefreshProfile={refreshOverviewProfile}
                      t={t}
                    />
                  )}
                  {running && resultTab === 'result' && result && (
                    <div className={styles.loadingOverlay}>{t('studio.running')}</div>
                  )}
                </div>
              </div>
            </div>
          ) : activeTab.kind === 'notebook' ? (
            <NotebookEditor
              key={activeTab.id}
              tab={activeTab}
              t={t}
              sessionId={sessionId}
              saving={activeSaving}
              bridge={bridge}
              onTabUpdate={outerTabUpdateNotebook}
              onSave={() => { void performSave(activeTab.id) }}
              onSaveAs={() => { void openSaveAsDialog(activeTab.id) }}
              onRename={() => requestRenameTab(activeTab.id)}
              onDelete={() => requestDeleteTab(activeTab.id)}
              onCopyPath={() => { if (activeTab.filePath) void copyRelPath(activeTab.filePath) }}
              onToast={(msg, tone) => showToast(msg, tone)}
              onRefreshCatalog={() => void refreshCatalog()}
              onRefreshStatus={() => void refreshStatus()}
            />
          ) : (
            <DashboardEditor
              key={activeTab.id}
              tab={activeTab}
              t={t}
              sessionId={sessionId}
              saving={activeSaving}
              bridge={bridge}
              onTabUpdate={outerTabUpdateDashboard}
              onSave={async () => {
                const res = await performSave(activeTab.id)
                return res.ok ? (res.tab?.filePath ?? tabsRef.current.find((x) => x.id === activeTab.id)?.filePath ?? null) : null
              }}
              onSaveAs={() => { void openSaveAsDialog(activeTab.id) }}
              onRename={() => requestRenameTab(activeTab.id)}
              onDelete={() => requestDeleteTab(activeTab.id)}
              onCopyPath={() => { if (activeTab.filePath) void copyRelPath(activeTab.filePath) }}
              onToast={(msg, tone) => showToast(msg, tone)}
              onRefreshCatalog={() => void refreshCatalog()}
              onRefreshStatus={() => void refreshStatus()}
            />
          )}
        </div>
      </div>

      <StatusBar
        status={status}
        catalog={catalog}
        running={running}
        lastElapsedMs={result?.elapsedMs ?? null}
        lastRows={result?.rowCount ?? null}
        lastTruncated={Boolean(result?.truncated)}
        lastTruncatedReason={result?.truncatedReason}
        t={t}
      />

      {pickingService && (
        <div className={styles.wmsPickBanner}>
          {t('studio.wmsPickHint').replace('{name}', pickingService.name)}{' '}
          <button type="button" className={styles.miniBtn} onClick={cancelWmsPick}>
            {t('studio.cancel')}
          </button>
        </div>
      )}

      {wms && (
        <WmsPointResult
          result={wms.result}
          loading={wms.loading}
          error={wms.error}
          serviceName={wms.serviceName}
          t={t}
          onClose={() => setWms(null)}
        />
      )}

      {toast && (
        <div
          className={styles.toast}
          style={toast.kind === 'error' ? { background: 'var(--st-toast-err-bg, #b91c1c)' } : undefined}
          role={toast.kind === 'error' ? 'alert' : 'status'}
          data-studio-toast=""
        >
          {toast.text}
        </div>
      )}

      {mountDialogOpen && (
        <MountDialog
          sessionId={sessionId}
          t={t}
          onClose={() => setMountDialogOpen(false)}
          onMounted={() => {
            void refreshCatalog()
            void refreshStatus()
          }}
        />
      )}

      {attachDatabaseOpen && (
        <AttachDatabaseDialog
          sessionId={sessionId}
          t={t}
          onClose={() => setAttachDatabaseOpen(false)}
          onAttached={(db) => {
            void refreshCatalog()
            void refreshStatus()
            showToast(t('studio.databaseAttached').replace('{alias}', db.alias))
          }}
        />
      )}

      {saveDatabaseOpen && (
        <SaveDatabaseDialog
          sessionId={sessionId}
          t={t}
          onClose={() => setSaveDatabaseOpen(false)}
          onSaved={(res) => {
            void refreshCatalog()
            void refreshStatus()
            showToast(
              t('studio.saveDatabaseDone')
                .replace('{path}', res.path)
                .replace('{tables}', String(res.tableCount))
                .replace('{views}', String(res.viewCount))
                .replace('{size}', formatBytes(res.bytes)),
            )
          }}
        />
      )}

      {serviceDialogOpen && (
        <ServiceDialog
          sessionId={sessionId}
          t={t}
          onClose={() => setServiceDialogOpen(false)}
          onAdded={(svc) => {
            setSelectedSqlName(svc.sqlName)
            void refreshCatalog()
            void refreshStatus()
            showToast(t('studio.serviceAdded').replace('{name}', svc.name))
          }}
        />
      )}

      {templatesOpen && (
        <DocTemplatesDialog
          t={t}
          onCancel={() => setTemplatesOpen(false)}
          onChoose={(id) => {
            setTemplatesOpen(false)
            newDashboardTab(id)
          }}
        />
      )}

      {saveAsDialog && (
        <SaveAsDialog
          t={t}
          kind={saveAsDialog.kind}
          dirs={saveAsDirs}
          initialDir={saveAsDialog.initialDir}
          initialName={saveAsDialog.initialName}
          error={saveAsDialog.error}
          busy={saveAsDialog.busy}
          onCancel={handleSaveAsCancel}
          onSubmit={(dir, name) => { void handleSaveAsSubmit(dir, name) }}
        />
      )}

      {conflictDialog && (
        <ConflictDialog
          t={t}
          path={conflictDialog.path}
          onReload={() => { void conflictReload() }}
          onSaveAs={conflictSaveAs}
          onOverwrite={conflictOverwrite}
          onCancel={() => setConflictDialog(null)}
        />
      )}

      {closeDialog && (
        <ConfirmDialog
          t={t}
          title={t('studio.tabCloseUnsavedTitle')}
          desc={t('studio.tabCloseUnsavedDesc').replace('{name}', dialogCloseName)}
          confirmLabel={t('studio.tabSaveAndClose')}
          secondaryLabel={t('studio.tabDiscardClose')}
          cancelLabel={t('studio.tabCancel')}
          busy={closeDialog.busy}
          onConfirm={() => { void confirmCloseSave() }}
          onSecondary={confirmCloseDiscard}
          onCancel={() => setCloseDialog(null)}
          testId="close-unsaved"
        />
      )}

      {renameDialog && (
        <RenameDialog
          t={t}
          initialPath={renameDialog.initialPath}
          error={renameDialog.error}
          busy={renameDialog.busy}
          onCancel={() => setRenameDialog(null)}
          onSubmit={(newPath) => { void handleRenameSubmit(newPath) }}
        />
      )}

      {closeStudioDialog && (
        <ConfirmDialog
          t={t}
          title={t('studio.closeGuardTitle')}
          desc={t('studio.closeGuardDesc').replace('{count}', String(tabs.filter((x) => x.dirty).length))}
          confirmLabel={closeStudioDialog.busy ? t('studio.closeGuardSaving') : t('studio.closeGuardSaveAll')}
          secondaryLabel={t('studio.closeGuardDiscard')}
          cancelLabel={t('studio.tabCancel')}
          busy={closeStudioDialog.busy}
          onConfirm={() => { void confirmCloseStudioSaveAll() }}
          onSecondary={confirmCloseStudioDiscard}
          onCancel={() => setCloseStudioDialog(null)}
          testId="close-studio-unsaved"
        >
          {closeStudioDialog.error && <div className={styles.formError}>{closeStudioDialog.error}</div>}
        </ConfirmDialog>
      )}

      {deleteConfirm && (
        <ConfirmDialog
          t={t}
          title={t('studio.fileDeleteConfirmTitle')}
          desc={t('studio.fileDeleteConfirmDesc').replace('{path}', deleteConfirm.path)}
          note={deleteConfirm.conflict
            ? t('studio.fileConflictDesc').replace('{path}', deleteConfirm.path)
            : deleteConfirm.dirty
              ? t('studio.fileDeleteConfirmDirty')
              : undefined}
          confirmLabel={t('studio.fileDelete')}
          danger
          busy={deleteConfirm.busy}
          onConfirm={() => { void confirmDelete() }}
          onCancel={() => setDeleteConfirm(null)}
          testId="delete-file"
        >
          {deleteConfirm.error && <div className={styles.formError}>{deleteConfirm.error}</div>}
        </ConfirmDialog>
      )}
    </div>
  )
}

type StudioTabKindResolved = FilesDocKind
