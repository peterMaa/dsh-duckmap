/**
 * 「保存到工作区」对话框：选择目录 + 文件名，自动校验文件名与扩展名。
 * "Save to workspace" dialog: pick a directory and file name, validates the file name.
 */
import type { JSX } from 'react'
import { useMemo, useState } from 'react'
import type { StudioT } from './types.js'
import type { WorkspaceDocKind } from '../../studio-docs/index.js'
import { sanitizeDocFileName, docExtForKind } from '../../studio-docs/index.js'
import styles from './sql-studio.module.css'

export interface SaveAsDialogProps {
  t: StudioT
  kind: WorkspaceDocKind
  dirs: string[]
  initialDir?: string
  initialName?: string
  error?: string | null
  busy?: boolean
  title?: string
  onCancel: () => void
  onSubmit: (dir: string, fileName: string) => void
}

export function SaveAsDialog({
  t,
  kind,
  dirs,
  initialDir = '',
  initialName = '',
  error,
  busy,
  title,
  onCancel,
  onSubmit,
}: SaveAsDialogProps): JSX.Element {
  const ext = docExtForKind(kind)
  const [dir, setDir] = useState(initialDir)
  const [name, setName] = useState(initialName)
  const [localError, setLocalError] = useState<string | null>(null)
  const dirOptions = useMemo(() => {
    const set = new Set<string>([''])
    for (const d of dirs) {
      const clean = d.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
      if (clean) {
        const segs = clean.split('/')
        for (let i = 1; i <= segs.length; i++) set.add(segs.slice(0, i).join('/'))
      }
    }
    return Array.from(set).sort()
  }, [dirs])
  const submit = (): void => {
    const cleanDir = dir.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (cleanDir.split('/').some((seg) => seg === '..' || seg === '.')) {
      setLocalError(t('studio.saveAsNameInvalid'))
      return
    }
    const cleanName = sanitizeDocFileName(name, kind)
    if (!cleanName) {
      setLocalError(t('studio.saveAsNameInvalid'))
      return
    }
    setLocalError(null)
    onSubmit(cleanDir, cleanName)
  }
  const listId = `saveas-dirs-${kind}`
  return (
    <div className={styles.modalOverlay} onMouseDown={onCancel} role="presentation">
      <div className={styles.modalDialog} onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label={title ?? t('studio.saveAsTitle')} data-saveas-dialog="">
        <div className={styles.modalHeader}>
          <span className={styles.modalTitle}>{title ?? t('studio.saveAsTitle')}</span>
          <button type="button" className={styles.studioIconBtn} onClick={onCancel} aria-label={t('studio.close')}>×</button>
        </div>
        <div className={styles.modalBody}>
          <label className={styles.formRow}>
            <span className={styles.formLabel}>{t('studio.saveAsDir')}</span>
            <input
              className={styles.textInput}
              value={dir}
              list={listId}
              placeholder={t('studio.workDirRoot')}
              onChange={(e) => { setDir(e.target.value); setLocalError(null) }}
              data-saveas-dir=""
            />
            <datalist id={listId}>
              {dirOptions.map((d) => <option key={d || '__root__'} value={d} />)}
            </datalist>
          </label>
          <label className={styles.formRow}>
            <span className={styles.formLabel}>{t('studio.saveAsName')}</span>
            <input
              className={styles.textInput}
              value={name}
              autoFocus
              placeholder={`name${ext}`}
              onChange={(e) => { setName(e.target.value); setLocalError(null) }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') { e.preventDefault(); submit() }
                if (e.key === 'Escape') { e.preventDefault(); onCancel() }
              }}
              data-saveas-name=""
            />
            <span className={styles.formHint}>{ext}</span>
          </label>
          {(localError || error) && <div className={styles.formError}>{localError || error}</div>}
          <div className={styles.modalActions}>
            <button type="button" className={styles.primaryBtn} onClick={submit} disabled={busy} data-saveas-ok="">
              {busy ? t('studio.fileSaving') : t('studio.fileSave')}
            </button>
            <button type="button" className={styles.secondaryBtn} onClick={onCancel} disabled={busy}>
              {t('studio.cancel')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
