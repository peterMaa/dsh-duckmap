/**
 * 添加本地文件弹窗：工作区文件浏览器 + 挂载（严格限定工作区，.xls 旧格式给出明确引导）。
 * Workspace file browser and mount dialog with strict workspace boundary and legacy .xls guidance.
 */
import type { JSX } from 'react'
import { useCallback, useEffect, useState } from 'react'
import { studioApi, StudioApiError } from './api.js'
import type { CatalogExternalItem, FsBrowseEntry, FsListResponse, StudioT } from './types.js'
import { formatBytes } from './sql-utils.js'
import styles from './sql-studio.module.css'

export interface MountDialogProps {
  sessionId?: string | undefined
  t: StudioT
  onClose: () => void
  onMounted: (mounts: CatalogExternalItem[]) => void
}

export function MountDialog({ sessionId, t, onClose, onMounted }: MountDialogProps): JSX.Element {
  const [dir, setDir] = useState('')
  const [data, setData] = useState<FsListResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busyPath, setBusyPath] = useState<string | null>(null)
  const [mounted, setMounted] = useState<CatalogExternalItem[] | null>(null)

  const loadDir = useCallback(
    async (target: string) => {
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
    },
    [sessionId],
  )

  useEffect(() => {
    void loadDir('')
  }, [loadDir])

  const parentDir = (): void => {
    const parts = dir.split('/').filter(Boolean)
    parts.pop()
    void loadDir(parts.join('/'))
  }

  const pickFile = async (entry: FsBrowseEntry): Promise<void> => {
    if (!entry.supported || busyPath) return
    setBusyPath(entry.path)
    setError(null)
    setMounted(null)
    try {
      const res = await studioApi.mountsAdd(sessionId, { path: entry.path })
      const list = res.mounts ?? (res.mount ? [res.mount] : [])
      setMounted(list)
      onMounted(list)
    } catch (err) {
      setError(err instanceof StudioApiError ? err.message : err instanceof Error ? err.message : String(err))
    } finally {
      setBusyPath(null)
    }
  }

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

  const entries = [...(data?.entries ?? [])].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
    return a.name.localeCompare(b.name)
  })

  return (
    <div className={styles.modalOverlay} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className={styles.modalCard} role="dialog" aria-label={t('studio.fsTitle')}>
        <div className={styles.modalHeader}>
          <span>{t('studio.fsTitle')}</span>
          <button type="button" className={styles.modalClose} onClick={onClose} aria-label={t('studio.close')}>
            ×
          </button>
        </div>
        <div className={styles.modalBody}>
          <div className={styles.fsPathRow}>
            <button type="button" className={styles.miniBtn} onClick={parentDir} disabled={!dir || loading}>
              ← {t('studio.fsParent')}
            </button>
            <span>{dir ? `${data?.rootName ? `${data.rootName}/` : ''}${dir}` : (data?.rootName ?? '.')}</span>
          </div>
          <div className={styles.modalHint}>{t('studio.fsHint')}</div>
          {error && <div className={styles.modalError}>{error}</div>}
          {mounted && mounted.length > 0 && (
            <div className={styles.modalHint} style={{ color: 'var(--st-ok-text, #047857)' }}>
              {t('studio.mountedOk')}: {mounted.map((m) => `${m.name} → ${m.sqlName}`).join(', ')}
            </div>
          )}
          <div className={styles.fsList}>
            {loading && <div className={styles.catalogEmpty}>{t('studio.loading')}</div>}
            {!loading && entries.length === 0 && <div className={styles.catalogEmpty}>{t('studio.fsEmpty')}</div>}
            {!loading &&
              entries.map((entry) => {
                const isDir = entry.kind === 'dir'
                const disabled = !isDir && !entry.supported
                const busy = busyPath === entry.path
                return (
                  <div
                    key={entry.path}
                    className={`${styles.fsRow} ${disabled ? styles.fsRowDisabled : ''}`}
                    onClick={() => {
                      if (isDir) void loadDir(entry.path)
                      else void pickFile(entry)
                    }}
                    title={isDir ? entry.path : disabled ? t('studio.fsUnsupported') : entry.path}
                  >
                    <span>{isDir ? '📁' : '📄'}</span>
                    <span className={`${styles.fsRowName} ${!isDir && entry.supported ? styles.fsRowSupported : ''}`}>
                      {entry.name}
                    </span>
                    <span className={styles.fsRowMeta}>
                      {busy
                        ? t('studio.mounting')
                        : isDir
                          ? t('studio.fsDir')
                          : entry.supported
                            ? entry.size !== undefined
                              ? formatBytes(entry.size)
                              : t('studio.fsSupported')
                            : t('studio.fsUnsupportedShort')}
                    </span>
                  </div>
                )
              })}
          </div>
          {data?.truncated && <div className={styles.modalHint}>{t('studio.fsTruncated')}</div>}
        </div>
        <div className={styles.modalFooter}>
          <button type="button" className={styles.miniBtn} onClick={() => void loadDir(dir)} disabled={loading}>
            {t('studio.refresh')}
          </button>
          <button type="button" className={styles.miniBtn} onClick={onClose}>
            {t('studio.close')}
          </button>
        </div>
      </div>
    </div>
  )
}
