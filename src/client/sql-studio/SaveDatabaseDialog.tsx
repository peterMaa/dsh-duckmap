/**
 * 保存为数据库弹窗：主库（memory）物化导出为工作区 .duckdb 文件。
 * Save as database dialog: materialize the main (memory) database into a workspace .duckdb file.
 */
import type { JSX } from 'react'
import { useCallback, useEffect, useState } from 'react'
import { studioApi, StudioApiError } from './api.js'
import type { FsBrowseEntry, FsListResponse, SaveDatabaseResponse, StudioT } from './types.js'
import { formatBytes } from './sql-utils.js'
import styles from './sql-studio.module.css'

function defaultFileName(): string {
  const d = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `duckmap-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.duckdb`
}

export interface SaveDatabaseDialogProps {
  sessionId?: string | undefined
  t: StudioT
  onClose: () => void
  onSaved: (res: SaveDatabaseResponse) => void
}

export function SaveDatabaseDialog({ sessionId, t, onClose, onSaved }: SaveDatabaseDialogProps): JSX.Element {
  const [path, setPath] = useState(defaultFileName)
  const [overwrite, setOverwrite] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [browseOpen, setBrowseOpen] = useState(false)
  const [dir, setDir] = useState('')
  const [data, setData] = useState<FsListResponse | null>(null)
  const [loading, setLoading] = useState(false)

  const loadDir = useCallback(async (target: string) => {
    setLoading(true)
    setError(null)
    try {
      const res = await studioApi.fsList(sessionId, target)
      setData(res)
      setDir(res.dir ?? target)
    } catch (err) {
      setError(err instanceof StudioApiError ? err.message : err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [sessionId])

  useEffect(() => {
    if (browseOpen) void loadDir(dir)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browseOpen])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  const submit = async (): Promise<void> => {
    const target = path.trim()
    if (!target || busy) return
    setBusy(true)
    setError(null)
    try {
      const res = await studioApi.saveDatabase(sessionId, { path: target, ...(overwrite ? { overwrite: true } : {}) })
      if (res) onSaved(res)
      onClose()
    } catch (err) {
      setError(err instanceof StudioApiError ? err.message : err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const entries = [...(data?.entries ?? [])].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
    return a.name.localeCompare(b.name)
  })
  const visible = entries.filter((ent) => ent.kind === 'dir' || ent.name.toLowerCase().endsWith('.duckdb'))
  const parentDir = (): void => {
    const parts = dir.split('/').filter(Boolean)
    parts.pop()
    void loadDir(parts.join('/'))
  }

  return (
    <div className={styles.modalOverlay} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className={`${styles.modalCard} ${styles.dbDialogCard}`} role="dialog" aria-label={t('studio.saveDatabase')} data-save-database-dialog="">
        <div className={styles.modalHeader}>
          <span>{t('studio.saveDatabase')}</span>
          <button type="button" className={styles.modalClose} onClick={onClose} aria-label={t('studio.close')}>×</button>
        </div>
        <div className={styles.modalBody}>
          <div className={styles.dbDialogDesc}>{t('studio.saveDatabaseDesc')}</div>
          <div className={styles.dbDialogPathRow}>
            <input
              type="text"
              className={styles.dbDialogInput}
              value={path}
              autoFocus
              placeholder={t('studio.attachDatabasePathPh')}
              onChange={(e) => { setPath(e.target.value); setError(null) }}
              onKeyDown={(e) => { if (e.key === 'Enter') void submit() }}
              disabled={busy}
            />
            <button
              type="button"
              className={styles.dbDialogBrowseBtn}
              onClick={() => setBrowseOpen((v) => !v)}
              disabled={busy}
            >
              {t('studio.browse')}
            </button>
          </div>
          <label className={styles.dbDialogCheck}>
            <input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} disabled={busy} />
            <span>{t('studio.saveDatabaseOverwrite')}</span>
          </label>
          {browseOpen && (
            <div className={styles.dbDialogBrowser}>
              <div className={styles.dbDialogBrowserHead}>
                <button type="button" className={styles.dbDialogMiniBtn} onClick={parentDir} disabled={!dir || loading}>←</button>
                <span className={styles.dbDialogDir}>{data?.rootName ? `${data.rootName}/` : ''}{dir || '.'}</span>
                <button type="button" className={styles.dbDialogMiniBtn} onClick={() => void loadDir(dir)} disabled={loading}>{t('studio.refresh')}</button>
              </div>
              <div className={styles.dbDialogFileList}>
                {loading && <div className={styles.dbDialogEmpty}>{t('studio.loading')}</div>}
                {!loading && (
                  <button
                    type="button"
                    className={styles.dbDialogFileRow}
                    onClick={() => {
                      const base = path.trim().split('/').pop() || defaultFileName()
                      setPath(dir ? `${dir}/${base}` : base)
                      setBrowseOpen(false)
                      setError(null)
                    }}
                  >
                    <span className={styles.dbDialogFileIcon}>📁</span>
                    <span className={styles.dbDialogFileName}>{t('studio.attachDatabaseHere')}</span>
                  </button>
                )}
                {!loading && visible.map((entry: FsBrowseEntry) => (
                  <button
                    key={entry.path}
                    type="button"
                    className={styles.dbDialogFileRow}
                    onClick={() => {
                      if (entry.kind === 'dir') void loadDir(entry.path)
                      else { setPath(entry.path); setBrowseOpen(false); setError(null) }
                    }}
                  >
                    <span className={styles.dbDialogFileIcon}>{entry.kind === 'dir' ? '📁' : '🗄'}</span>
                    <span className={styles.dbDialogFileName}>{entry.name}</span>
                    {entry.kind === 'file' && entry.size !== undefined && (
                      <span className={styles.dbDialogFileMeta}>{formatBytes(entry.size)}</span>
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}
          {error && <div className={styles.modalError}>{error}</div>}
        </div>
        <div className={styles.dbDialogFooter}>
          <button type="button" className={styles.dbDialogSecondaryBtn} onClick={onClose} disabled={busy}>
            {t('studio.cancel')}
          </button>
          <button
            type="button"
            className={styles.dbDialogPrimaryBtn}
            disabled={!path.trim() || busy}
            onClick={() => void submit()}
            data-save-database-submit=""
          >
            {busy ? t('studio.saveDatabaseSaving') : t('studio.saveDatabase')}
          </button>
        </div>
      </div>
    </div>
  )
}
