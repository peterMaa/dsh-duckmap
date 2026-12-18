/**
 * `+` 新建下拉与工作区「新建」菜单：查询（空白/模板）、笔记本（空白/分析模板）、看板（模板对话框）。
 * `+` new-document menu and workspace "New" menu: query, notebook, dashboard templates.
 */
import type { CSSProperties, JSX } from 'react'
import { useState } from 'react'
import { QUERY_TEMPLATES, type QueryTemplate } from '../../studio-docs/index.js'
import type { StudioT } from './types.js'
import styles from './sql-studio.module.css'

export interface NewDocMenuProps {
  t: StudioT
  onClose?: () => void
  onNewQuery: (template: QueryTemplate['id']) => void
  onNewNotebook: (template: 'blank' | 'analysis') => void
  onNewDashboard: () => void
  /** 顶部/底部对齐由父容器决定。 */
  style?: CSSProperties
}

function queryTemplateLabel(t: StudioT, id: QueryTemplate['id']): string {
  switch (id) {
    case 'basic': return t('studio.tplQueryBasic')
    case 'aggregate': return t('studio.tplQueryAggregate')
    case 'spatial': return t('studio.tplQuerySpatial')
    case 'layerPreview': return t('studio.tplQueryLayerPreview')
    default: return t('studio.tabNewQueryBlank')
  }
}

export function NewDocMenu({ t, onClose, onNewQuery, onNewNotebook, onNewDashboard, style }: NewDocMenuProps): JSX.Element {
  const [sub, setSub] = useState<'query' | 'notebook' | null>(null)
  const [queryTplOpen, setQueryTplOpen] = useState(false)
  const pick = (fn: () => void): void => {
    fn()
    onClose?.()
  }
  return (
    <div className={styles.newDocMenu} style={style} role="menu" data-new-doc-menu="">
      <div className={styles.newDocMenuItemWrap} onMouseEnter={() => setSub('query')}>
        <button type="button" role="menuitem" className={styles.newDocMenuItem} onClick={() => setSub((s) => (s === 'query' ? null : 'query'))}>
          <span className={styles.docTypeBadge} data-tab-kind="query">SQL</span>
          <span>{t('studio.tabNewQuery')}</span>
          <span className={styles.newDocMenuArrow}>▸</span>
        </button>
        {sub === 'query' && (
          <div className={styles.newDocSubMenu} role="menu">
            <button type="button" role="menuitem" className={styles.newDocMenuItem} onClick={() => pick(() => onNewQuery('blank'))}>
              {t('studio.tabNewQueryBlank')}
            </button>
            <div className={styles.newDocMenuItemWrap} onMouseEnter={() => setQueryTplOpen(true)}>
              <button type="button" role="menuitem" className={styles.newDocMenuItem} onClick={() => setQueryTplOpen((v) => !v)}>
                {t('studio.tabNewQueryTemplates')}
                <span className={styles.newDocMenuArrow}>▸</span>
              </button>
              {queryTplOpen && (
                <div className={styles.newDocSubMenu} role="menu">
                  {QUERY_TEMPLATES.filter((x) => x.id !== 'blank').map((tpl) => (
                    <button
                      key={tpl.id}
                      type="button"
                      role="menuitem"
                      className={styles.newDocMenuItem}
                      onClick={() => pick(() => onNewQuery(tpl.id))}
                    >
                      {queryTemplateLabel(t, tpl.id)}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
      <div className={styles.newDocMenuItemWrap} onMouseEnter={() => setSub('notebook')}>
        <button type="button" role="menuitem" className={styles.newDocMenuItem} onClick={() => setSub((s) => (s === 'notebook' ? null : 'notebook'))}>
          <span className={styles.docTypeBadge} data-tab-kind="notebook">📓</span>
          <span>{t('studio.tabNewNotebook')}</span>
          <span className={styles.newDocMenuArrow}>▸</span>
        </button>
        {sub === 'notebook' && (
          <div className={styles.newDocSubMenu} role="menu">
            <button type="button" role="menuitem" className={styles.newDocMenuItem} onClick={() => pick(() => onNewNotebook('blank'))}>
              {t('studio.tabNewNotebookBlank')}
            </button>
            <button type="button" role="menuitem" className={styles.newDocMenuItem} onClick={() => pick(() => onNewNotebook('analysis'))}>
              {t('studio.tabNewNotebookTemplate')}
            </button>
          </div>
        )}
      </div>
      <div className={styles.newDocMenuItemWrap}>
        <button
          type="button"
          role="menuitem"
          className={styles.newDocMenuItem}
          onClick={() => pick(onNewDashboard)}
        >
          <span className={styles.docTypeBadge} data-tab-kind="dashboard">📊</span>
          <span>{t('studio.tabNewDashboard')}</span>
        </button>
      </div>
    </div>
  )
}
