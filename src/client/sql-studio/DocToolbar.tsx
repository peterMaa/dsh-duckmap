/**
 * 三类标签共用的文件工具栏：类型图标 + 相对路径 / 未保存 + dirty • + 保存 / ⋯ 菜单。
 * Shared file toolbar for all tab kinds: type icon, relative path / unsaved, dirty dot, save, ⋯ menu.
 */
import type { JSX, ReactNode } from 'react'
import { useRef, useState } from 'react'
import type { StudioT } from './types.js'
import type { StudioTab } from './tabs.js'
import { ContextMenu } from './ContextMenu.js'
import styles from './sql-studio.module.css'

export interface DocToolbarProps {
  tab: StudioTab
  t: StudioT
  saving: boolean
  onSave: () => void
  onSaveAs: () => void
  onRename: () => void
  onDelete: () => void
  onCopyPath: () => void
  /** 额外的工具按钮（运行/刷新/导出等），显示在路径与保存之间。 */
  children?: ReactNode
}

export function docKindIcon(tab: Pick<StudioTab, 'kind'>): string {
  return tab.kind === 'query' ? 'SQL' : tab.kind === 'notebook' ? '📓' : '📊'
}

export function DocToolbar({
  tab,
  t,
  saving,
  onSave,
  onSaveAs,
  onRename,
  onDelete,
  onCopyPath,
  children,
}: DocToolbarProps): JSX.Element {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const btnRef = useRef<HTMLButtonElement | null>(null)
  const path = tab.filePath ?? ''
  const displayPath = path || t('studio.fileUnsaved')
  const mtimeText = tab.mtimeMs ? new Date(tab.mtimeMs).toLocaleString() : ''
  return (
    <div className={styles.docToolbar} data-doc-toolbar="" data-kind={tab.kind}>
      <span className={styles.docTypeBadge} data-tab-kind={tab.kind} title={tab.kind}>
        {docKindIcon(tab)}
      </span>
      <span
        className={`${styles.docPath} ${path ? '' : styles.docPathUnsaved}`}
        title={path ? `${path}${mtimeText ? ` · ${mtimeText}` : ''}` : t('studio.fileUnsaved')}
        data-doc-path={path}
      >
        {displayPath}
      </span>
      {tab.dirty && <span className={styles.docDirtyDot} title={t('studio.fileUnsaved')} data-doc-dirty="">•</span>}
      {tab.missing && <span className={styles.docMissingMark} title={t('studio.fileMissingBanner')}>⚠</span>}
      <span className={styles.docToolbarExtra}>{children}</span>
      <span className={styles.statusSpacer} />
      <button
        type="button"
        className={`${styles.miniBtn} ${styles.docSaveBtn}`}
        onClick={onSave}
        disabled={saving}
        title={`${t('studio.fileSave')} (Cmd/Ctrl+S)`}
        data-doc-save=""
      >
        {saving ? t('studio.fileSaving') : `💾 ${t('studio.fileSave')}`}
      </button>
      <button
        ref={btnRef}
        type="button"
        className={styles.studioIconBtn}
        onClick={() => {
          const r = btnRef.current?.getBoundingClientRect()
          setMenu({ x: r ? r.right - 4 : 200, y: r ? r.bottom + 2 : 100 })
        }}
        title={t('studio.more')}
        aria-label="more"
        data-doc-more=""
      >
        ⋯
      </button>
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          title={path || tab.title}
          onClose={() => setMenu(null)}
          items={[
            { key: 'save-as', label: t('studio.fileSaveAs'), onClick: onSaveAs },
            { key: 'rename', label: t('studio.fileRename'), disabled: !tab.filePath, onClick: onRename },
            { key: 'copy-path', label: t('studio.fileCopyPath'), disabled: !tab.filePath, onClick: onCopyPath },
            { key: 'delete', label: t('studio.fileDelete'), danger: true, dividerBefore: true, onClick: onDelete },
          ]}
        />
      )}
    </div>
  )
}
