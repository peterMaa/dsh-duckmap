import type { JSX } from 'react'
/**
 * 「导出要素」弹窗（对齐 RustGIS 简洁弹窗风格 + 多图层选中集规范）：
 * - 显示当前全部存在选中要素的图层列表，默认全选；
 * - 每层可编辑导出文件名（默认 `{图层名}_export.geojson`）；
 * - 单一主按钮：「导出 GeoJSON 并上图」——写入当前 DSH 会话工作区目录并自动作为新图层上图；
 * - 导出成功后经 `onExported(files, workDir)` 回调上层（预填 `所选空间要素已导出：{图层名}_export.geojson` 到对话输入框）。
 *
 * "Export Features" dialog (aligned with RustGIS clean modal style + multi-layer selection spec):
 * - Lists all layers that currently have selected features, all checked by default;
 * - Editable export filename per layer (defaults to `{layerName}_export.geojson`);
 * - Single primary action: "Export GeoJSON & Add to Map" — writes to current DSH workspace and loads as new layer;
 * - Invokes `onExported(files, workDir)` on success to prefill the chat composer.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { LayerSummary } from './gis-types.js'
import type { WebgisT } from './webgis-i18n.js'
import { sessionUrl } from './sessionUrl.js'
import type { LayerSelection, MapSelectionState } from './use-map-selection.js'
import styles from './selection.module.css'

export interface ExportedFeatureFile {
  layerId: string
  sourceLayerName: string
  newLayerId: string
  newLayerName: string
  fileName: string
  absPath: string
  featureCount: number
}

export interface ExportFeaturesDialogProps {
  open: boolean
  selection: MapSelectionState
  layers: LayerSummary[]
  sessionId?: string
  clientCwd?: string
  t?: WebgisT
  onClose: () => void
  onExported?: (files: ExportedFeatureFile[], workDir: string) => void
}

/** 构造默认导出文件名 `{图层名}_export.geojson`。 / Build default export filename `{layerName}_export.geojson`. */
function defaultFileName(layerName: string): string {
  const clean = layerName.trim().replace(/[\\/:*?"<>|]/g, '_') || 'layer'
  return `${clean}_export.geojson`
}

/** 提交前确保文件名带 .geojson 后缀且不含非法路径字符。 / Ensure filename has .geojson suffix and no illegal path characters before submission. */
function normalizeGeoJsonName(raw: string, fallbackLayerName: string): string {
  const trimmed = raw.trim().replace(/[\\/:*?"<>|]/g, '_')
  if (!trimmed) return defaultFileName(fallbackLayerName)
  return /\.geojson$/i.test(trimmed) ? trimmed : `${trimmed}.geojson`
}

export function ExportFeaturesDialog(props: ExportFeaturesDialogProps): JSX.Element | null {
  const { open, selection, layers, sessionId, clientCwd, t, onClose, onExported } = props
  const isEn = t?.('meta.lang') === 'en'

  const selectedItems = useMemo<LayerSelection[]>(() => {
    const out: LayerSelection[] = []
    const seen = new Set<string>()
    for (const l of [...layers].reverse()) {
      const sel = selection.byLayer[l.id]
      if (sel && sel.totalCount > 0) {
        out.push(sel)
        seen.add(l.id)
      }
    }
    for (const sel of Object.values(selection.byLayer)) {
      if (!seen.has(sel.layerId) && sel.totalCount > 0) out.push(sel)
    }
    return out
  }, [layers, selection])

  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set())
  const [fileNames, setFileNames] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const wasOpenRef = useRef(false)

  // 仅在弹窗从关 → 开时初始化全选与默认文件名，避免后台轮询刷新 layers 冲掉用户正在编辑的文件名与勾选 / Initialize check-all and default filenames only on closed -> open transition so background polling doesn't overwrite user edits
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false
      return
    }
    if (wasOpenRef.current) return
    wasOpenRef.current = true
    setError('')
    setBusy(false)
    setCheckedIds(new Set(selectedItems.map((s) => s.layerId)))
    const nextNames: Record<string, string> = {}
    for (const item of selectedItems) {
      nextNames[item.layerId] = defaultFileName(item.layerName)
    }
    setFileNames(nextNames)
  }, [open, selectedItems])

  // 打开期间若有图层被外部删除，仅剔除失效勾选 ID，保留用户已编辑文件名 / While open, prune removed layer IDs without overwriting user-edited filenames
  useEffect(() => {
    if (!open) return
    const valid = new Set(selectedItems.map((s) => s.layerId))
    setCheckedIds((prev) => {
      let changed = false
      const next = new Set<string>()
      for (const id of prev) {
        if (valid.has(id)) next.add(id)
        else changed = true
      }
      return changed ? next : prev
    })
  }, [open, selectedItems])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, busy, onClose])

  if (!open) return null

  const colorById = new Map(layers.map((l) => [l.id, l.visualStyle?.fillColor ?? l.fillColor ?? l.color]))

  const checkedList = selectedItems.filter((item) => checkedIds.has(item.layerId))
  const allChecked = selectedItems.length > 0 && checkedList.length === selectedItems.length
  const totalCheckedFeatures = checkedList.reduce((acc, item) => acc + item.totalCount, 0)

  const toggleAll = (): void => {
    if (allChecked) setCheckedIds(new Set())
    else setCheckedIds(new Set(selectedItems.map((s) => s.layerId)))
  }

  const toggleOne = (id: string): void => {
    setCheckedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const handleExport = async (): Promise<void> => {
    if (checkedList.length === 0) return
    setBusy(true)
    setError('')
    try {
      const items = checkedList.map((sel) => ({
        layerId: sel.layerId,
        fileName: normalizeGeoJsonName(fileNames[sel.layerId] ?? '', sel.layerName),
        ...(sel.rowIndices ? { rowIndices: sel.rowIndices } : {}),
        ...(sel.rids ? { rids: sel.rids } : {}),
        ...(sel.serverSelectionId ? { serverSelectionId: sel.serverSelectionId } : {}),
      }))
      const res = await fetch(sessionUrl(sessionId, '/webgis/export-selected-features'), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(clientCwd ? { 'x-webgis-cwd': clientCwd } : {}),
        },
        body: JSON.stringify({ items, ...(clientCwd ? { clientCwd } : {}) }),
      })
      const data = await res.json().catch(() => null) as {
        ok?: boolean
        workDir?: string
        files?: ExportedFeatureFile[]
        message?: string
      } | null
      if (!res.ok || !data?.ok) {
        setError(data?.message || `HTTP ${res.status}`)
        return
      }
      const files = Array.isArray(data.files) ? data.files : []
      onExported?.(files, data.workDir ?? '')
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : (isEn ? 'Export failed' : '导出失败'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className={styles.modalBackdrop}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose()
      }}
    >
      <div
        className={styles.modalCard}
        role="dialog"
        aria-modal="true"
        aria-label={isEn ? 'Export Features' : '导出要素'}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div className={styles.modalHead}>
          <span className={styles.modalTitle}>{isEn ? 'Export Features' : '导出要素'}</span>
          <button
            type="button"
            className={styles.modalClose}
            disabled={busy}
            onClick={onClose}
            aria-label={isEn ? 'Close' : '关闭'}
          >
            ×
          </button>
        </div>

        <div className={styles.modalBody}>
          {selectedItems.length === 0 ? (
            <div className={styles.bottomEmpty}>
              {isEn ? 'No features selected. Use the Selection tool on the left first.' : '当前没有选中的要素，请先使用左侧「选择」工具框选或按属性选择要素。'}
            </div>
          ) : (
            <>
              <div className={styles.exportSummaryBar}>
                <label className={styles.exportCheckAll}>
                  <input
                    type="checkbox"
                    checked={allChecked}
                    onChange={toggleAll}
                  />
                  <span>{isEn ? 'Select All Layers' : '全选图层'}</span>
                </label>
                <span className={styles.exportSummaryCount}>
                  {isEn
                    ? `${checkedList.length} / ${selectedItems.length} layers · ${totalCheckedFeatures} features`
                    : `已选 ${checkedList.length} / ${selectedItems.length} 个图层 · 共 ${totalCheckedFeatures} 个要素`}
                </span>
              </div>

              <div className={styles.exportItemList}>
                {selectedItems.map((item) => {
                  const checked = checkedIds.has(item.layerId)
                  const swatch = colorById.get(item.layerId) ?? '#3b82f6'
                  return (
                    <div
                      key={item.layerId}
                      className={`${styles.exportItemRow}${checked ? ` ${styles.exportItemRowChecked}` : ''}`}
                    >
                      <div className={styles.exportItemTop}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleOne(item.layerId)}
                          aria-label={item.layerName}
                        />
                        <span className={styles.exportSwatch} style={{ background: swatch }} />
                        <span className={styles.exportItemName} title={item.layerName}>{item.layerName}</span>
                        <span className={styles.exportItemCount}>
                          {isEn ? `${item.totalCount} selected` : `已选 ${item.totalCount} 个`}
                        </span>
                      </div>
                      <div className={styles.exportFileRow}>
                        <span className={styles.exportFileLabel}>{isEn ? 'File:' : '文件名：'}</span>
                        <input
                          type="text"
                          className={styles.textInput}
                          disabled={!checked || busy}
                          value={fileNames[item.layerId] ?? defaultFileName(item.layerName)}
                          onChange={(e) => {
                            const val = e.target.value
                            setFileNames((prev) => ({ ...prev, [item.layerId]: val }))
                          }}
                        />
                      </div>
                    </div>
                  )
                })}
              </div>

              <div className={styles.exportFormatNote}>
                {isEn
                  ? 'Format: GeoJSON (.geojson) — Saved to the current DSH session workspace and automatically added to the map as a new layer.'
                  : '格式：GeoJSON（.geojson）— 将直接保存到当前会话工作区目录，并自动作为新图层加载到地图。'}
              </div>
            </>
          )}

          {error && <div className={styles.statusError}>{error}</div>}
        </div>

        <div className={styles.modalFooter}>
          <button
            type="button"
            className={styles.btnSecondary}
            disabled={busy}
            onClick={onClose}
          >
            {isEn ? 'Cancel' : '取消'}
          </button>
          <button
            type="button"
            className={styles.btnPrimary}
            disabled={busy || checkedList.length === 0}
            onClick={() => void handleExport()}
          >
            {busy
              ? (isEn ? 'Exporting…' : '导出中…')
              : (isEn ? 'Export GeoJSON & Add to Map' : '导出 GeoJSON 并上图')}
          </button>
        </div>
      </div>
    </div>
  )
}
