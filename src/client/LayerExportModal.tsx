import type { JSX } from 'react'
import { useEffect, useState } from 'react'
import type { LayerSummary } from './gis-types.js'
import { sessionUrl } from './sessionUrl.js'
import { showFileEntryToast } from './file-entry.js'
import type { WebgisT } from './webgis-i18n.js'
import styles from './webgis.module.css'

type ExportFormat = 'geojson' | 'csv' | 'shp'

export interface LayerExportModalProps {
  layer: LayerSummary | null
  selectedRowIndices?: number[]
  sessionId?: string
  sessionCwd?: string
  t: WebgisT
  onClose: () => void
}

/**
 * 右键「导出要素...」单图层导出弹窗：
 * - 格式：GeoJSON / CSV / Shapefile (ZIP)
 * - 当图层存在选中要素时可勾选「仅导出当前选中要素」
 * - 支持自定义文件名，并支持「导出到工作区」或「下载到本地」
 *
 * Context menu "Export Features..." single-layer export modal:
 * - Formats: GeoJSON / CSV (WKT) / Shapefile (ZIP)
 * - Optional "Export selected features only" checkbox when the layer has active selections
 * - Custom filename with choice of exporting to workspace or downloading locally
 */
export function LayerExportModal({
  layer,
  selectedRowIndices,
  sessionId,
  sessionCwd,
  t,
  onClose,
}: LayerExportModalProps): JSX.Element | null {
  const [format, setFormat] = useState<ExportFormat>('geojson')
  const [fileName, setFileName] = useState('')
  const [onlySelected, setOnlySelected] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const selCount = selectedRowIndices?.length ?? 0

  useEffect(() => {
    if (!layer) return
    setFileName(layer.name || 'layer')
    setFormat('geojson')
    setOnlySelected(selCount > 0)
    setErr('')
  }, [layer, selCount])

  if (!layer) return null

  const ext = format === 'shp' ? 'zip' : format

  const runExport = async (destination: 'workspace' | 'download'): Promise<void> => {
    setBusy(true)
    setErr('')
    try {
      const res = await fetch(sessionUrl(sessionId, '/webgis/export-layer'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: layer.id,
          format,
          fileName: fileName.trim() || layer.name || 'layer',
          onlySelected: onlySelected && selCount > 0,
          ...(onlySelected && selCount > 0 ? { rowIndices: selectedRowIndices } : {}),
          destination,
          ...(sessionCwd ? { clientCwd: sessionCwd } : {}),
        }),
      })
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        fileName?: string
        filePath?: string
        mime?: string
        base64?: string
        featureCount?: number
        message?: string
      }
      if (!res.ok || body.ok === false) {
        setErr(body.message ?? `HTTP ${res.status}`)
        return
      }
      if (destination === 'workspace') {
        showFileEntryToast('ok', body.message ?? t('layerExport.workspaceOk', { name: body.fileName ?? `${fileName}.${ext}` }), 4500)
        onClose()
        return
      }
      if (body.base64) {
        const binStr = atob(body.base64)
        const bytes = new Uint8Array(binStr.length)
        for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i)
        const blob = new Blob([bytes], { type: body.mime || 'application/octet-stream' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = body.fileName || `${fileName.trim() || layer.name || 'layer'}.${ext}`
        document.body.appendChild(a)
        a.click()
        a.remove()
        window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
        showFileEntryToast('ok', t('layerExport.downloadOk', { name: a.download }), 3500)
        onClose()
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className={styles.projectModalBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={t('layerExport.title')}
      onPointerDown={onClose}
    >
      <div
        className={`${styles.projectModalCard} ${styles.tile3dModal}`}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div className={styles.saveModalHead}>
          <div className={styles.projectModalTitle}>{t('layerExport.title')} · {layer.name}</div>
          <button type="button" className={styles.attrDrawerClose} onClick={onClose} aria-label={t('attr.close')}>
            ×
          </button>
        </div>

        <div className={styles.tile3dSeg} style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }} role="tablist">
          {([
            ['geojson', 'GeoJSON'],
            ['csv', 'CSV (WKT)'],
            ['shp', 'Shapefile (.zip)'],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={format === key}
              className={`${styles.tile3dSegBtn}${format === key ? ` ${styles.tile3dSegBtnActive}` : ''}`}
              onClick={() => setFormat(key)}
            >
              {label}
            </button>
          ))}
        </div>

        <label className={styles.saveNameField}>
          <span className={styles.saveNameLabel}>{t('layerExport.fileNameLabel')} (.{ext})</span>
          <input
            type="text"
            className={styles.saveNameInput}
            value={fileName}
            autoFocus
            onChange={(e) => setFileName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onClose()
            }}
          />
        </label>

        {selCount > 0 && (
          <label className={styles.layerExportCheck}>
            <input
              type="checkbox"
              checked={onlySelected}
              onChange={(e) => setOnlySelected(e.target.checked)}
            />
            <span>{t('layerExport.onlySelected', { n: String(selCount) })}</span>
          </label>
        )}

        {err && <div className={styles.tile3dErr}>{err}</div>}

        <div className={styles.projectModalActions}>
          <button type="button" className={styles.projectModalBtn} onClick={onClose}>
            {t('project.cancelBtn')}
          </button>
          <button
            type="button"
            className={styles.projectModalBtn}
            disabled={busy}
            onClick={() => void runExport('download')}
          >
            {t('layerExport.downloadBtn')}
          </button>
          <button
            type="button"
            className={`${styles.projectModalBtn} ${styles.projectModalBtnPrimary}`}
            disabled={busy}
            onClick={() => void runExport('workspace')}
          >
            {busy ? t('export.exporting') : t('layerExport.workspaceBtn')}
          </button>
        </div>
      </div>
    </div>
  )
}
