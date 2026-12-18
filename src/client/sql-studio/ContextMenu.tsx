/**
 * 轻量右键/⋯ 菜单（固定定位，自动避让视口边缘）。
 * Lightweight context menu with viewport clamping.
 */
import type { JSX } from 'react'
import { useEffect, useRef, useState } from 'react'
import styles from './sql-studio.module.css'

export interface ContextMenuItem {
  key: string
  label: string
  danger?: boolean
  disabled?: boolean
  dividerBefore?: boolean
  onClick: () => void
}

export interface ContextMenuProps {
  x: number
  y: number
  title?: string
  items: ContextMenuItem[]
  onClose: () => void
}

export function ContextMenu({ x, y, title, items, onClose }: ContextMenuProps): JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: x, top: y })

  useEffect(() => {
    const el = ref.current
    const W = typeof window !== 'undefined' ? window.innerWidth : 1200
    const H = typeof window !== 'undefined' ? window.innerHeight : 800
    const w = el?.offsetWidth ?? 190
    const h = el?.offsetHeight ?? items.length * 30 + 24
    setPos({
      left: Math.max(4, Math.min(x, W - w - 6)),
      top: Math.max(4, Math.min(y, H - h - 6)),
    })
  }, [x, y, items.length])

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

  return (
    <>
      <div
        className={styles.contextMenuOverlay}
        onMouseDown={(e) => {
          e.preventDefault()
          onClose()
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          onClose()
        }}
      />
      <div ref={ref} className={styles.contextMenu} style={{ left: pos.left, top: pos.top }} role="menu" data-studio-menu="">
        {title && (
          <div className={styles.contextMenuTitle} title={title}>
            {title}
          </div>
        )}
        {items.map((item) => (
          <div key={item.key}>
            {item.dividerBefore && <div className={styles.contextMenuDivider} />}
            <button
              type="button"
              role="menuitem"
              className={`${styles.contextMenuItem} ${item.danger ? styles.contextMenuItemDanger : ''}`}
              disabled={item.disabled}
              onClick={() => {
                onClose()
                item.onClick()
              }}
            >
              {item.label}
            </button>
          </div>
        ))}
      </div>
    </>
  )
}
