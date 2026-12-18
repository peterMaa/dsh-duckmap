/**
 * 文件冲突 / 通用确认 / 重命名对话框。
 * File conflict dialog, generic confirm dialog and rename dialog.
 */
import type { JSX, ReactNode } from 'react'
import { useState } from 'react'
import type { StudioT } from './types.js'
import type { WorkspaceDocKind } from '../../studio-docs/index.js'
import { sanitizeDocFileName } from '../../studio-docs/index.js'
import styles from './sql-studio.module.css'

export interface ConflictDialogProps {
  t: StudioT
  path: string
  busy?: boolean
  onReload: () => void
  onSaveAs: () => void
  onOverwrite: () => void
  onCancel: () => void
}

export function ConflictDialog({ t, path, busy, onReload, onSaveAs, onOverwrite, onCancel }: ConflictDialogProps): JSX.Element {
  return (
    <div className={styles.modalOverlay} onMouseDown={onCancel} role="presentation">
      <div className={styles.modalDialog} onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label={t('studio.fileConflictTitle')} data-conflict-dialog="">
        <div className={styles.modalHeader}>
          <span className={styles.modalTitle}>⚠ {t('studio.fileConflictTitle')}</span>
        </div>
        <div className={styles.modalBody}>
          <p className={styles.modalText}>{t('studio.fileConflictDesc').replace('{path}', path)}</p>
          <div className={styles.modalActionsCol}>
            <button type="button" className={styles.primaryBtn} onClick={onReload} disabled={busy} data-conflict-reload="">
              {t('studio.fileConflictReload')}
            </button>
            <button type="button" className={styles.secondaryBtn} onClick={onSaveAs} disabled={busy} data-conflict-saveas="">
              {t('studio.fileConflictSaveAs')}
            </button>
            <button type="button" className={`${styles.secondaryBtn} ${styles.dangerBtn}`} onClick={onOverwrite} disabled={busy} data-conflict-overwrite="">
              {t('studio.fileConflictOverwrite')}
            </button>
            <button type="button" className={styles.linkBtn} onClick={onCancel} disabled={busy}>
              {t('studio.cancel')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

export interface ConfirmDialogProps {
  t: StudioT
  title: string
  desc?: string
  note?: string
  confirmLabel: string
  cancelLabel?: string
  secondaryLabel?: string
  danger?: boolean
  busy?: boolean
  onConfirm: () => void
  onSecondary?: () => void
  onCancel: () => void
  children?: ReactNode
  testId?: string
}

export function ConfirmDialog({
  t,
  title,
  desc,
  note,
  confirmLabel,
  cancelLabel,
  secondaryLabel,
  danger,
  busy,
  onConfirm,
  onSecondary,
  onCancel,
  children,
  testId,
}: ConfirmDialogProps): JSX.Element {
  return (
    <div className={styles.modalOverlay} onMouseDown={onCancel} role="presentation">
      <div className={styles.modalDialog} onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label={title} data-confirm-dialog={testId ?? ''}>
        <div className={styles.modalHeader}>
          <span className={styles.modalTitle}>{title}</span>
        </div>
        <div className={styles.modalBody}>
          {desc && <p className={styles.modalText}>{desc}</p>}
          {note && <p className={styles.modalNote}>{note}</p>}
          {children}
          <div className={styles.modalActions}>
            <button
              type="button"
              className={`${styles.primaryBtn} ${danger ? styles.dangerFillBtn : ''}`}
              onClick={onConfirm}
              disabled={busy}
              data-confirm-ok=""
            >
              {confirmLabel}
            </button>
            {secondaryLabel && onSecondary && (
              <button type="button" className={styles.secondaryBtn} onClick={onSecondary} disabled={busy} data-confirm-secondary="">
                {secondaryLabel}
              </button>
            )}
            <button type="button" className={styles.secondaryBtn} onClick={onCancel} disabled={busy} data-confirm-cancel="">
              {cancelLabel ?? t('studio.cancel')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

export interface RenameDialogProps {
  t: StudioT
  initialPath: string
  error?: string | null
  busy?: boolean
  onCancel: () => void
  onSubmit: (newPath: string) => void
}

export function RenameDialog({ t, initialPath, error, busy, onCancel, onSubmit }: RenameDialogProps): JSX.Element {
  const [value, setValue] = useState(initialPath)
  const [localError, setLocalError] = useState<string | null>(null)
  const submit = (): void => {
    const trimmed = value.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (!trimmed || trimmed.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
      setLocalError(t('studio.saveAsNameInvalid'))
      return
    }
    const dot = trimmed.lastIndexOf('/')
    const dir = dot >= 0 ? trimmed.slice(0, dot + 1) : ''
    const name = dot >= 0 ? trimmed.slice(dot + 1) : trimmed
    const clean = sanitizeDocFileName(name)
    if (!clean) {
      setLocalError(t('studio.saveAsNameInvalid'))
      return
    }
    setLocalError(null)
    onSubmit(`${dir}${clean}`)
  }
  return (
    <div className={styles.modalOverlay} onMouseDown={onCancel} role="presentation">
      <div className={styles.modalDialog} onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label={t('studio.renameTitle')} data-rename-dialog="">
        <div className={styles.modalHeader}>
          <span className={styles.modalTitle}>{t('studio.renameTitle')}</span>
        </div>
        <div className={styles.modalBody}>
          <p className={styles.modalText}>{t('studio.renameDesc')}</p>
          <input
            className={styles.textInput}
            value={value}
            autoFocus
            onChange={(e) => { setValue(e.target.value); setLocalError(null) }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); submit() }
              if (e.key === 'Escape') { e.preventDefault(); onCancel() }
            }}
            data-rename-input=""
          />
          {(localError || error) && <div className={styles.formError}>{localError || error}</div>}
          <div className={styles.modalActions}>
            <button type="button" className={styles.primaryBtn} onClick={submit} disabled={busy} data-rename-ok="">
              {busy ? t('studio.fileSaving') : t('studio.confirm')}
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

export type SaveAsKind = WorkspaceDocKind
