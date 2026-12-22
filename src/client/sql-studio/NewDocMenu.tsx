/**
 * `+` 新建下拉与工作区「新建」菜单：查询（空白/模板）、笔记本（空白/分析模板）、看板（模板对话框）。
 * `+` new-document menu and workspace "New" menu: query, notebook, dashboard templates.
 *
 * 使用 Portal + fixed 定位脱离父级 `overflow: hidden / auto` 裁剪（如左侧工作区栏与顶部标签栏），
 * 并自动避让视口边缘、在右侧空间不足时将子菜单向左展开。
 */
import type { CSSProperties, JSX, RefObject } from 'react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { QUERY_TEMPLATES, type QueryTemplate } from '../../studio-docs/index.js'
import type { StudioT } from './types.js'
import styles from './sql-studio.module.css'

export interface NewDocMenuProps {
  t: StudioT
  onClose?: () => void
  onNewQuery: (template: QueryTemplate['id']) => void
  onNewNotebook: (template: 'blank' | 'analysis') => void
  onNewDashboard: () => void
  /** 触发按钮或包裹元素 ref：传入时自动通过 Portal + fixed 定位，避免被父容器 overflow 裁切。 */
  anchorRef?: RefObject<HTMLElement | null>
  /** 顶部/底部对齐由父容器决定（未传 anchorRef 时生效）。 */
  style?: CSSProperties
}

function queryTemplateLabel(t: StudioT, id: QueryTemplate['id']): string {
  switch (id) {
    case 'countByColumn': return t('studio.tplQueryCountByColumn')
    case 'summaryStats': return t('studio.tplQuerySummaryStats')
    case 'calculateArea': return t('studio.tplQueryCalculateArea')
    case 'distanceBetweenPoints': return t('studio.tplQueryDistanceBetweenPoints')
    case 'joinTables': return t('studio.tplQueryJoinTables')
    case 'windowRank': return t('studio.tplQueryWindowRank')
    case 'spatial': return t('studio.tplQuerySpatial')
    default: return t('studio.tabNewQueryBlank')
  }
}

export function NewDocMenu({ t, onClose, onNewQuery, onNewNotebook, onNewDashboard, anchorRef, style }: NewDocMenuProps): JSX.Element {
  const [sub, setSub] = useState<'query' | 'notebook' | null>(null)
  const [queryTplOpen, setQueryTplOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [portalPos, setPortalPos] = useState<{ left: number; top: number; flipSubLeft: boolean } | null>(null)

  const usePortal = Boolean(anchorRef) && typeof document !== 'undefined'

  useLayoutEffect(() => {
    if (!usePortal || !anchorRef) return
    const update = (): void => {
      const anchor = anchorRef.current
      if (!anchor) return
      const rect = anchor.getBoundingClientRect()
      const menuEl = menuRef.current
      const menuW = menuEl?.offsetWidth || 204
      const menuH = menuEl?.offsetHeight || 116
      const vw = window.innerWidth
      const vh = window.innerHeight
      const pad = 6
      const left = Math.max(pad, Math.min(rect.left, vw - menuW - pad))
      let top = rect.bottom + 3
      if (top + menuH > vh - pad && rect.top - menuH - 3 >= pad) {
        top = rect.top - menuH - 3
      } else {
        top = Math.max(pad, Math.min(top, vh - menuH - pad))
      }
      // 二级菜单默认向右展开；若右侧剩余空间不足 190px 则改为向左展开
      const flipSubLeft = left + menuW + 190 > vw - pad
      setPortalPos({ left: Math.round(left), top: Math.round(top), flipSubLeft })
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [usePortal, anchorRef])

  useEffect(() => {
    if (!onClose) return
    const onDown = (ev: MouseEvent): void => {
      const target = ev.target
      if (!(target instanceof Node)) return
      if (menuRef.current?.contains(target)) return
      if (anchorRef?.current?.contains(target)) return
      onClose()
    }
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') {
        ev.stopPropagation()
        onClose()
      }
    }
    document.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [onClose, anchorRef])

  const pick = (fn: () => void): void => {
    fn()
    onClose?.()
  }

  const flipSubLeft = portalPos?.flipSubLeft ?? false
  const subMenuCls = `${styles.newDocSubMenu} ${flipSubLeft ? styles.newDocSubMenuFlipLeft : ''}`
  const resolvedStyle: CSSProperties = usePortal
    ? {
        position: 'fixed',
        left: portalPos?.left ?? -9999,
        top: portalPos?.top ?? -9999,
        visibility: portalPos ? 'visible' : 'hidden',
        zIndex: 1200,
        ...style,
      }
    : (style ?? {})

  const menuNode = (
    <div ref={menuRef} className={styles.newDocMenu} style={resolvedStyle} role="menu" data-new-doc-menu="">
      <div className={styles.newDocMenuItemWrap} onMouseEnter={() => { setSub('query'); setQueryTplOpen(false) }}>
        <button type="button" role="menuitem" className={styles.newDocMenuItem} onClick={() => setSub((s) => (s === 'query' ? null : 'query'))}>
          <span className={styles.docTypeBadge} data-tab-kind="query">SQL</span>
          <span>{t('studio.tabNewQuery')}</span>
          <span className={styles.newDocMenuArrow}>▸</span>
        </button>
        {sub === 'query' && (
          <div className={subMenuCls} role="menu">
            <button
              type="button"
              role="menuitem"
              className={styles.newDocMenuItem}
              onMouseEnter={() => setQueryTplOpen(false)}
              onClick={() => pick(() => onNewQuery('blank'))}
            >
              {t('studio.tabNewQueryBlank')}
            </button>
            <div className={styles.newDocMenuItemWrap} onMouseEnter={() => setQueryTplOpen(true)}>
              <button type="button" role="menuitem" className={styles.newDocMenuItem} onClick={() => setQueryTplOpen((v) => !v)}>
                {t('studio.tabNewQueryTemplates')}
                <span className={styles.newDocMenuArrow}>▸</span>
              </button>
              {queryTplOpen && (
                <div className={subMenuCls} role="menu">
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
      <div className={styles.newDocMenuItemWrap} onMouseEnter={() => { setSub('notebook'); setQueryTplOpen(false) }}>
        <button type="button" role="menuitem" className={styles.newDocMenuItem} onClick={() => setSub((s) => (s === 'notebook' ? null : 'notebook'))}>
          <span className={styles.docTypeBadge} data-tab-kind="notebook">📓</span>
          <span>{t('studio.tabNewNotebook')}</span>
          <span className={styles.newDocMenuArrow}>▸</span>
        </button>
        {sub === 'notebook' && (
          <div className={subMenuCls} role="menu">
            <button type="button" role="menuitem" className={styles.newDocMenuItem} onClick={() => pick(() => onNewNotebook('blank'))}>
              {t('studio.tabNewNotebookBlank')}
            </button>
            <button type="button" role="menuitem" className={styles.newDocMenuItem} onClick={() => pick(() => onNewNotebook('analysis'))}>
              {t('studio.tabNewNotebookTemplate')}
            </button>
          </div>
        )}
      </div>
      <div className={styles.newDocMenuItemWrap} onMouseEnter={() => { setSub(null); setQueryTplOpen(false) }}>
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

  return usePortal ? createPortal(menuNode, document.body) : menuNode
}
