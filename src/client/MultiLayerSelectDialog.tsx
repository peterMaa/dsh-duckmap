/**
 * 多图层/多瓦片子层选择弹框（> 阈值时弹出）：搜索、全选、清空、仅选前 N、非空间表置灰、默认勾选前 threshold 层、
 * 一次最多提交 50 层（超过需二次确认性能风险）、加载中禁止重复提交。
 *
 * Multi-layer / vector-tile sublayer picker dialog (shown above threshold): search, select all/clear/first N,
 * non-spatial entries disabled, first `threshold` layers preselected, 50-layer soft cap with second confirmation, busy guard.
 */
import { useEffect, useMemo, useState } from 'react'
import type { WebgisT } from './webgis-i18n.js'
import type { PendingLayerSelection } from './file-entry.js'
import styles from './webgis.module.css'

/** 单次最多提交图层数（与后端 resolveLayerSelection 的硬上限一致）。 / Max layers per submit (matches backend hard cap). */
export const MAX_LAYER_SELECTION = 50

export interface MultiLayerSelectDialogProps {
  pending: PendingLayerSelection | null
  t: WebgisT
  onCancel: () => void
}

export function MultiLayerSelectDialog({ pending, t, onCancel }: MultiLayerSelectDialogProps) {
  const inspect = pending?.inspect
  const candidates = useMemo(() => inspect?.layers ?? [], [inspect])
  const spatial = useMemo(() => candidates.filter((l) => l.spatial), [candidates])
  const threshold = Math.max(1, Math.min(100, Math.round(inspect?.threshold ?? 10)))
  const isVectorTiles = inspect?.kind === 'vector-tiles'
  const defaultNames = useMemo(
    () => spatial.slice(0, threshold).map((l) => l.name),
    [spatial, threshold],
  )

  const [selected, setSelected] = useState<Set<string>>(() => new Set(defaultNames))
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmOverLimit, setConfirmOverLimit] = useState(false)

  // 切换待选任务时重置（同一弹窗实例复用）。 / Reset when a new pending selection arrives on the same instance.
  const taskKey = `${inspect?.runId ?? ''}:${inspect?.fileName ?? ''}`
  useEffect(() => {
    setSelected(new Set(defaultNames))
    setQuery('')
    setBusy(false)
    setError(null)
    setConfirmOverLimit(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskKey])

  if (!pending || !inspect) return null

  const totalSpatial = inspect.effectiveSpatialLayers ?? spatial.length
  const totalLayers = inspect.layerCount ?? candidates.length
  const title = isVectorTiles
    ? t('multiLayer.titleVector', { name: inspect.fileName, n: totalSpatial })
    : t('multiLayer.title', { name: inspect.fileName, n: totalLayers })

  const selectedSpatialCount = spatial.reduce((n, l) => n + (selected.has(l.name) ? 1 : 0), 0)
  const hasDefault = defaultNames.length > 0 && defaultNames.every((n) => selected.has(n)) && selectedSpatialCount === defaultNames.length

  const q = query.trim().toLowerCase()
  const visibleCandidates = q
    ? candidates.filter((l) => {
        const hay = `${l.name} ${l.title ?? ''} ${l.geometryType ?? ''} ${l.subKind ?? ''}`.toLowerCase()
        return hay.includes(q)
      })
    : candidates

  const toggle = (name: string, on: boolean): void => {
    if (busy) return
    setConfirmOverLimit(false)
    setSelected((prev) => {
      const next = new Set(prev)
      if (on) next.add(name)
      else next.delete(name)
      return next
    })
  }

  const selectNames = (names: string[]): void => {
    if (busy) return
    setConfirmOverLimit(false)
    setSelected(new Set(names))
  }

  const selectAll = (): void => selectNames(spatial.map((l) => l.name))
  const clearAll = (): void => selectNames([])
  const selectFirstN = (): void => selectNames(defaultNames)

  const doSubmit = async (): Promise<void> => {
    if (busy) return
    const names = spatial.filter((l) => selected.has(l.name)).map((l) => l.name)
    if (names.length === 0) return
    setConfirmOverLimit(false)
    setBusy(true)
    setError(null)
    try {
      await pending.submit(names)
      // 成功后由调用方通过 resolveLayerSelection(null) 关闭弹窗；若仍在挂载则保持成功状态。/ Caller closes the dialog via resolveLayerSelection(null).
    } catch (err) {
      setBusy(false)
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const onPrimaryClick = (): void => {
    if (busy || selectedSpatialCount === 0) return
    if (selectedSpatialCount > MAX_LAYER_SELECTION) {
      setConfirmOverLimit(true)
      return
    }
    void doSubmit()
  }

  return (
    <div
      className={styles.projectModalBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={() => {
        if (!busy) onCancel()
      }}
    >
      <div
        className={`${styles.projectModalCard} ${styles.multiLayerCard}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.multiLayerHead}>
          <div className={styles.projectModalTitle}>{title}</div>
          <button
            type="button"
            className={styles.multiLayerClose}
            aria-label={t('multiLayer.cancel')}
            disabled={busy}
            onClick={() => onCancel()}
          >
            ×
          </button>
        </div>
        <div className={styles.projectModalDesc}>{t('multiLayer.desc', { threshold })}</div>
        {isVectorTiles && <div className={styles.projectModalDesc}>{t('multiLayer.vectorNote')}</div>}

        <div className={styles.multiLayerToolbar}>
          <input
            type="search"
            className={styles.multiLayerSearch}
            placeholder={t('multiLayer.searchPh')}
            value={query}
            disabled={busy}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className={styles.multiLayerToolbarBtns}>
            <button type="button" className={styles.projectModalBtn} disabled={busy} onClick={selectAll}>
              {t('multiLayer.selectAll')}
            </button>
            <button type="button" className={styles.projectModalBtn} disabled={busy} onClick={clearAll}>
              {t('multiLayer.clear')}
            </button>
            <button type="button" className={styles.projectModalBtn} disabled={busy} onClick={selectFirstN}>
              {t('multiLayer.firstN', { n: threshold })}
            </button>
          </div>
        </div>
        {hasDefault && (
          <div className={styles.multiLayerDefaultNote}>{t('multiLayer.defaultNote', { n: defaultNames.length })}</div>
        )}

        <div className={styles.multiLayerList} role="group" aria-label={title}>
          {visibleCandidates.length === 0 && (
            <div className={styles.multiLayerEmpty}>{t('multiLayer.noMatch')}</div>
          )}
          {visibleCandidates.map((l) => {
            const disabled = !l.spatial || busy
            const checked = l.spatial && selected.has(l.name)
            const fieldCount = l.fieldCount ?? l.fields?.length ?? 0
            return (
              <label
                key={l.name}
                className={`${styles.multiLayerRow} ${!l.spatial ? styles.multiLayerRowDisabled : ''} ${checked ? styles.multiLayerRowChecked : ''}`}
                title={!l.spatial ? (l.note ?? t('multiLayer.nonSpatial')) : undefined}
              >
                <input
                  type="checkbox"
                  className={styles.multiLayerCheck}
                  checked={!!checked}
                  disabled={disabled}
                  onChange={(e) => toggle(l.name, e.target.checked)}
                />
                <span className={styles.multiLayerName}>
                  <span className={styles.multiLayerNameText}>{l.name}</span>
                  {l.title && l.title !== l.name && <span className={styles.multiLayerSubtitle}>{l.title}</span>}
                </span>
                {l.geometryType && <span className={styles.multiLayerBadge}>{l.geometryType}</span>}
                {l.featureCount !== undefined && l.featureCount > 0 && (
                  <span className={styles.multiLayerMeta}>{l.featureCount.toLocaleString()}</span>
                )}
                {l.crs && <span className={styles.multiLayerMeta}>{l.crs}</span>}
                {fieldCount > 0 && <span className={styles.multiLayerMeta}>{t('multiLayer.fields', { n: fieldCount })}</span>}
                {!l.spatial && <span className={`${styles.multiLayerBadge} ${styles.multiLayerBadgeMuted}`}>{t('multiLayer.nonSpatial')}</span>}
              </label>
            )
          })}
        </div>

        {confirmOverLimit && (
          <div className={styles.multiLayerWarn} role="alert">
            <div className={styles.multiLayerWarnText}>
              {t('multiLayer.tooManyDesc', { n: selectedSpatialCount })}
            </div>
            <div className={styles.multiLayerWarnActions}>
              <button
                type="button"
                className={`${styles.projectModalBtn} ${styles.projectModalBtnDanger}`}
                disabled={busy}
                onClick={() => void doSubmit()}
              >
                {t('multiLayer.tooManyConfirm')}
              </button>
              <button
                type="button"
                className={`${styles.projectModalBtn} ${styles.projectModalBtnGhost}`}
                disabled={busy}
                onClick={() => setConfirmOverLimit(false)}
              >
                {t('multiLayer.backToEdit')}
              </button>
            </div>
          </div>
        )}
        {error && <div className={styles.multiLayerError} role="alert">{error}</div>}

        <div className={styles.projectModalActions}>
          <button
            type="button"
            className={`${styles.projectModalBtn} ${styles.projectModalBtnGhost}`}
            disabled={busy}
            onClick={() => onCancel()}
          >
            {t('multiLayer.cancel')}
          </button>
          <button
            type="button"
            className={`${styles.projectModalBtn} ${styles.projectModalBtnPrimary}`}
            disabled={busy || selectedSpatialCount === 0}
            onClick={onPrimaryClick}
          >
            {busy
              ? t('multiLayer.loading')
              : t('multiLayer.loadSelected', { n: selectedSpatialCount })}
          </button>
        </div>
      </div>
    </div>
  )
}
