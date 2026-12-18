import type { JSX } from 'react'
import { useEffect, useRef, useState } from 'react'
import type { LayerSummary } from './gis-types.js'
import type { WebgisT } from './webgis-i18n.js'
import { isCompareEligibleLayer } from './compare-logic.js'
import styles from './webgis.module.css'

export interface CompareSelectionValue {
  leftIds: string[]
  rightIds: string[]
  showBasemap: boolean
}

export interface CompareLayersModalProps {
  open: boolean
  layers: LayerSummary[]
  initialLeftIds?: string[]
  initialRightIds?: string[]
  initialShowBasemap?: boolean
  t?: WebgisT
  onClose: () => void
  onApply: (value: CompareSelectionValue) => void
}

/** 左右图层多选弹窗：勾选对比图层、显示底图、互换左右。 / Multi-select modal for left/right compare layers, basemap toggle and side swap. */
export function CompareLayersModal({
  open,
  layers,
  initialLeftIds,
  initialRightIds,
  initialShowBasemap = true,
  t,
  onClose,
  onApply,
}: CompareLayersModalProps): JSX.Element | null {
  const isEn = t?.('meta.lang') === 'en'
  const [left, setLeft] = useState<Set<string>>(new Set())
  const [right, setRight] = useState<Set<string>>(new Set())
  const [showBasemap, setShowBasemap] = useState(true)
  const [error, setError] = useState('')
  const wasOpenRef = useRef(false)

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false
      return
    }
    if (wasOpenRef.current) return
    wasOpenRef.current = true
    setError('')
    setShowBasemap(initialShowBasemap)
    const eligible = layers.filter(isCompareEligibleLayer)
    const valid = new Set(eligible.map((l) => l.id))
    const initLeft = (initialLeftIds ?? []).filter((id) => valid.has(id))
    const initRight = (initialRightIds ?? []).filter((id) => valid.has(id))
    if (initLeft.length > 0 || initRight.length > 0) {
      setLeft(new Set(initLeft))
      setRight(new Set(initRight))
      return
    }
    const visible = eligible.filter((l) => l.visible)
    const picks = visible.length >= 2 ? visible : eligible
    setLeft(new Set(picks[0] ? [picks[0].id] : []))
    setRight(new Set(picks[1] ? [picks[1].id] : []))
  }, [open, layers, initialLeftIds, initialRightIds, initialShowBasemap])

  if (!open) return null

  const toggle = (side: 'left' | 'right', id: string): void => {
    setError('')
    if (side === 'left') {
      setLeft((prev) => {
        const next = new Set(prev)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
    } else {
      setRight((prev) => {
        const next = new Set(prev)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
    }
  }

  const swap = (): void => {
    setError('')
    setLeft(new Set(right))
    setRight(new Set(left))
  }

  const apply = (): void => {
    if (left.size === 0 || right.size === 0) {
      setError(t?.('compare.needBothSides') ?? (isEn ? 'Select at least one layer for each side' : '左侧和右侧至少各选择 1 个图层'))
      return
    }
    onApply({
      leftIds: layers.filter((l) => left.has(l.id)).map((l) => l.id),
      rightIds: layers.filter((l) => right.has(l.id)).map((l) => l.id),
      showBasemap,
    })
  }

  const eligibleCount = layers.filter(isCompareEligibleLayer).length

  return (
    <div
      className={styles.compareModalBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={t?.('compare.selectTitle') ?? (isEn ? 'Choose Layers to Compare' : '选择卷帘对比图层')}
      onClick={onClose}
    >
      <div className={styles.compareModalCard} onClick={(e) => e.stopPropagation()}>
        <div className={styles.compareModalHead}>
          <div className={styles.compareModalTitle}>
            {t?.('compare.selectTitle') ?? (isEn ? 'Choose Layers to Compare' : '选择卷帘对比图层')}
          </div>
          <button type="button" className={styles.compareModalX} aria-label={t?.('compare.cancel') ?? 'Cancel'} onClick={onClose}>
            ×
          </button>
        </div>
        <div className={styles.compareModalDesc}>
          {t?.('compare.selectDesc') ?? (isEn
            ? 'Select layers for the left and right sides (multiple allowed); unselected layers are hidden during compare.'
            : '分别勾选左侧与右侧要显示的图层（可多选）；未选中的图层在对比期间隐藏。')}
        </div>

        {eligibleCount === 0 ? (
          <div className={styles.compareModalEmpty}>
            {t?.('compare.noEligible') ?? (isEn ? 'No vector or raster layers available for compare' : '当前没有可参与对比的普通矢量/栅格图层')}
          </div>
        ) : (
          <div className={styles.compareModalColumns}>
            {(['left', 'right'] as const).map((side) => {
              const selected = side === 'left' ? left : right
              return (
                <div key={side} className={styles.compareCol}>
                  <div className={styles.compareColTitle}>
                    {side === 'left'
                      ? (t?.('compare.leftCol') ?? (isEn ? 'Left layers' : '左侧图层'))
                      : (t?.('compare.rightCol') ?? (isEn ? 'Right layers' : '右侧图层'))}
                    <span className={styles.compareColCount}>{selected.size}</span>
                  </div>
                  <div className={styles.compareList}>
                    {layers.map((layer) => {
                      const eligible = isCompareEligibleLayer(layer)
                      const checked = selected.has(layer.id)
                      return (
                        <label
                          key={layer.id}
                          className={`${styles.compareRow}${eligible ? '' : ` ${styles.compareRowDisabled}`}`}
                          title={eligible ? layer.name : (t?.('compare.ineligible') ?? (isEn ? 'Not supported in compare' : '暂不支持对比'))}
                        >
                          <input
                            type="checkbox"
                            className={styles.compareCheck}
                            checked={checked}
                            disabled={!eligible}
                            onChange={() => { if (eligible) toggle(side, layer.id) }}
                          />
                          <span className={styles.compareSwatch} style={{ background: layer.fillColor ?? layer.color }} aria-hidden="true" />
                          <span className={styles.compareRowName}>{layer.name}</span>
                          {!eligible && (
                            <span className={styles.compareRowReason}>
                              {t?.('compare.ineligible') ?? (isEn ? 'Not supported' : '暂不支持')}
                            </span>
                          )}
                        </label>
                      )
                    })}
                  </div>
                </div>
              )
            })}
          </div>
        )}

        <div className={styles.compareModalOptions}>
          <label className={styles.compareBasemapCheck}>
            <input
              type="checkbox"
              checked={showBasemap}
              onChange={(e) => setShowBasemap(e.target.checked)}
            />
            <span>{t?.('compare.showBasemap') ?? (isEn ? 'Show basemap' : '显示底图')}</span>
          </label>
          <button type="button" className={styles.compareBtn} onClick={swap}>
            ⇄ {t?.('compare.swapSides') ?? (isEn ? 'Swap sides' : '左右互换')}
          </button>
        </div>

        {error && <div className={styles.compareModalError} role="alert">{error}</div>}

        <div className={styles.compareModalActions}>
          <button type="button" className={styles.compareBtn} onClick={onClose}>
            {t?.('compare.cancel') ?? (isEn ? 'Cancel' : '取消')}
          </button>
          <button
            type="button"
            className={`${styles.compareBtn} ${styles.compareBtnPrimary}`}
            disabled={eligibleCount === 0}
            onClick={apply}
          >
            {t?.('compare.start') ?? (isEn ? 'Start Compare' : '开始对比')}
          </button>
        </div>
      </div>
    </div>
  )
}
