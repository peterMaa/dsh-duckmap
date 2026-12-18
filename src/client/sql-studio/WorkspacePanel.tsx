/**
 * Studio 左栏「工作」区：工作区文档树（.sql/.nb/.dash）、轮询、右键菜单、新建菜单、外部变更通知。
 * Studio sidebar "Work" area: workspace document tree, polling, context menu, new-doc menu.
 */
import type { JSX } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { StudioT } from './types.js'
import type { FilesDocKind, FilesMeta } from './types.js'
import { studioApi, StudioApiError } from './api.js'
import { getStudioRuntime, STUDIO_EVENTS } from './runtime.js'
import { ContextMenu } from './ContextMenu.js'
import { NewDocMenu } from './NewDocMenu.js'
import type { QueryTemplate } from '../../studio-docs/index.js'
import styles from './sql-studio.module.css'

export interface WorkspacePanelProps {
  t: StudioT
  sessionId?: string
  active: boolean
  refreshToken?: number
  onOpenFile: (path: string, kind: FilesDocKind) => void
  onOpenInPane: (path: string, title: string) => void
  onRenameFile: (entry: FilesMeta) => void
  onDeleteFile: (entry: FilesMeta) => void
  onCopyPath: (path: string) => void
  onNewQuery: (template: QueryTemplate['id']) => void
  onNewNotebook: (template: 'blank' | 'analysis') => void
  onNewDashboard: () => void
  onNotice?: (text: string) => void
}

interface EntryMenuState {
  x: number
  y: number
  entry: FilesMeta
}

function baseName(path: string): string {
  const i = path.lastIndexOf('/')
  return i >= 0 ? path.slice(i + 1) : path
}

function dirName(path: string): string {
  const i = path.lastIndexOf('/')
  return i >= 0 ? path.slice(0, i) : ''
}

function kindIcon(kind: FilesDocKind): string {
  return kind === 'sql' ? 'SQL' : kind === 'nb' ? '📓' : '📊'
}

export function WorkspacePanel({
  t,
  sessionId,
  active,
  refreshToken,
  onOpenFile,
  onOpenInPane,
  onRenameFile,
  onDeleteFile,
  onCopyPath,
  onNewQuery,
  onNewNotebook,
  onNewDashboard,
  onNotice,
}: WorkspacePanelProps): JSX.Element {
  const [entries, setEntries] = useState<FilesMeta[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [truncated, setTruncated] = useState(false)
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [menu, setMenu] = useState<EntryMenuState | null>(null)
  const [newOpen, setNewOpen] = useState(false)
  const newWrapRef = useRef<HTMLDivElement | null>(null)
  const seqRef = useRef(0)
  const knownPathsRef = useRef<Set<string> | null>(null)
  const activeRef = useRef(active)
  activeRef.current = active

  const refresh = useCallback(async (opts: { quiet?: boolean; notifyNew?: boolean } = {}) => {
    const seq = ++seqRef.current
    if (!opts.quiet) setLoading(true)
    try {
      const res = await studioApi.filesList(sessionId, { maxDepth: 4, limit: 500 })
      if (seq !== seqRef.current) return
      const next = res.entries ?? []
      const prev = knownPathsRef.current
      if (opts.notifyNew && prev) {
        const fresh = next.find((e) => !prev.has(e.path))
        if (fresh) onNotice?.(`${baseName(fresh.path)}`)
      }
      knownPathsRef.current = new Set(next.map((e) => e.path))
      setEntries(next)
      setTruncated(Boolean(res.truncated))
      setError(null)
    } catch (err) {
      if (seq !== seqRef.current) return
      const msg = err instanceof StudioApiError ? err.message : err instanceof Error ? err.message : String(err)
      setError(msg)
    } finally {
      if (seq === seqRef.current) setLoading(false)
    }
  }, [sessionId, onNotice])

  useEffect(() => {
    knownPathsRef.current = null
    void refresh()
  }, [refresh])

  useEffect(() => {
    if (refreshToken) void refresh({ quiet: true })
  }, [refreshToken, refresh])

  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh({ quiet: true, notifyNew: true })
    }, 2000)
    const onVis = (): void => {
      if (document.visibilityState === 'visible') void refresh({ quiet: true, notifyNew: true })
    }
    const onFocus = (): void => {
      void refresh({ quiet: true, notifyNew: true })
    }
    document.addEventListener('visibilitychange', onVis)
    window.addEventListener('focus', onFocus)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVis)
      window.removeEventListener('focus', onFocus)
    }
  }, [active, refresh])

  useEffect(() => {
    const bus = getStudioRuntime().bus
    const unsubs = [
      bus.on(STUDIO_EVENTS.docSaved, () => void refresh({ quiet: true })),
      bus.on(STUDIO_EVENTS.docRenamed, () => void refresh({ quiet: true })),
      bus.on(STUDIO_EVENTS.docDeleted, () => void refresh({ quiet: true })),
    ]
    return () => { for (const u of unsubs) u() }
  }, [refresh])

  useEffect(() => {
    if (!newOpen) return
    const onDown = (e: MouseEvent): void => {
      if (newWrapRef.current && !newWrapRef.current.contains(e.target as Node)) setNewOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [newOpen])

  const { rootFiles, dirs } = useMemo(() => {
    const root: FilesMeta[] = []
    const map = new Map<string, FilesMeta[]>()
    for (const e of entries) {
      const d = dirName(e.path)
      if (!d) root.push(e)
      else {
        let arr = map.get(d)
        if (!arr) { arr = []; map.set(d, arr) }
        arr.push(e)
      }
    }
    const byName = (a: FilesMeta, b: FilesMeta): number => a.path.localeCompare(b.path)
    root.sort(byName)
    const dirKeys = Array.from(map.keys()).sort((a, b) => a.localeCompare(b))
    const dirList = dirKeys.map((d) => ({ dir: d, files: map.get(d)!.sort(byName) }))
    return { rootFiles: root, dirs: dirList }
  }, [entries])

  const toggleDir = (dir: string): void => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(dir)) next.delete(dir)
      else next.add(dir)
      return next
    })
  }

  const renderRow = (e: FilesMeta): JSX.Element => {
    const dir = dirName(e.path)
    return (
      <div
        key={e.path}
        className={`${styles.wsRow} ${e.kind === 'dash' ? styles.wsRowDash : ''}`}
        role="button"
        tabIndex={0}
        data-ws-path={e.path}
        data-ws-kind={e.kind}
        title={e.path}
        onClick={() => onOpenFile(e.path, e.kind)}
        onKeyDown={(ev) => { if (ev.key === 'Enter') onOpenFile(e.path, e.kind) }}
        onContextMenu={(ev) => {
          ev.preventDefault()
          ev.stopPropagation()
          setMenu({ x: ev.clientX, y: ev.clientY, entry: e })
        }}
      >
        <span className={styles.docTypeBadge} data-tab-kind={e.kind === 'sql' ? 'query' : e.kind === 'nb' ? 'notebook' : 'dashboard'}>
          {kindIcon(e.kind)}
        </span>
        <span className={styles.wsRowText}>
          <span className={styles.wsRowName}>{baseName(e.path)}</span>
          {dir && <span className={styles.wsRowDir}>{dir}</span>}
        </span>
        {e.kind === 'dash' && (
          <button
            type="button"
            className={styles.wsRowPaneBtn}
            title={t('studio.workOpenInPane')}
            onClick={(ev) => { ev.stopPropagation(); onOpenInPane(e.path, baseName(e.path)) }}
            data-ws-open-pane=""
          >
            ⧉
          </button>
        )}
      </div>
    )
  }

  return (
    <div className={styles.wsPanel} data-workspace-panel="">
      <div className={styles.wsHeader}>
        <div className={styles.wsNewWrap} ref={newWrapRef}>
          <button
            type="button"
            className={styles.miniBtn}
            onClick={() => setNewOpen((v) => !v)}
            title={t('studio.workNewHint')}
            data-ws-new=""
          >
            + {t('studio.workNewFile')} ▾
          </button>
          {newOpen && (
            <NewDocMenu
              t={t}
              onClose={() => setNewOpen(false)}
              onNewQuery={onNewQuery}
              onNewNotebook={onNewNotebook}
              onNewDashboard={onNewDashboard}
              style={{ left: 0, top: '100%' }}
            />
          )}
        </div>
        <span className={styles.statusSpacer} />
        <button
          type="button"
          className={styles.studioIconBtn}
          onClick={() => void refresh()}
          title={t('studio.workRefresh')}
          data-ws-refresh=""
        >
          {loading ? '…' : '↻'}
        </button>
      </div>
      {error && <div className={styles.wsError}>{t('studio.workLoadFailed').replace('{msg}', error)}</div>}
      <div className={styles.wsTree}>
        {!loading && !error && entries.length === 0 && (
          <div className={styles.wsEmpty}>{t('studio.workEmpty')}</div>
        )}
        {rootFiles.length > 0 && <div className={styles.wsGroup}>{rootFiles.map(renderRow)}</div>}
        {dirs.map(({ dir, files }) => {
          const isCollapsed = collapsed.has(dir)
          return (
            <div key={dir} className={styles.wsGroup}>
              <button
                type="button"
                className={styles.wsDirHeader}
                onClick={() => toggleDir(dir)}
                data-ws-dir={dir}
                aria-expanded={!isCollapsed}
              >
                <span className={styles.wsDirChevron}>{isCollapsed ? '▸' : '▾'}</span>
                <span className={styles.wsDirName}>{dir}/</span>
                <span className={styles.wsDirCount}>{files.length}</span>
              </button>
              {!isCollapsed && files.map(renderRow)}
            </div>
          )
        })}
        {truncated && <div className={styles.wsTruncated}>{t('studio.workTruncated').replace('{count}', String(entries.length))}</div>}
      </div>
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          title={menu.entry.path}
          onClose={() => setMenu(null)}
          items={[
            { key: 'open', label: t('studio.workOpen'), onClick: () => onOpenFile(menu.entry.path, menu.entry.kind) },
            ...(menu.entry.kind === 'dash'
              ? [{ key: 'pane', label: t('studio.workOpenInPane'), onClick: () => onOpenInPane(menu.entry.path, baseName(menu.entry.path)) }]
              : []),
            { key: 'rename', label: t('studio.fileRename'), dividerBefore: true, onClick: () => onRenameFile(menu.entry) },
            { key: 'copy', label: t('studio.fileCopyPath'), onClick: () => onCopyPath(menu.entry.path) },
            { key: 'delete', label: t('studio.fileDelete'), danger: true, dividerBefore: true, onClick: () => onDeleteFile(menu.entry) },
          ]}
        />
      )}
    </div>
  )
}
