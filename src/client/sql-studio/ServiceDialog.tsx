/**
 * 添加在线地图服务弹窗：探测协议（WFS / OGC API Features / ArcGIS FeatureServer / WMS）并选择图层加载。
 * Online map service dialog: probe protocol, pick a layer, add to session.
 */
import type { JSX } from 'react'
import { useEffect, useState } from 'react'
import { studioApi, StudioApiError } from './api.js'
import type { CatalogServiceItem, ProbeLayer, ProbeResponse, SqlServiceKind, StudioT } from './types.js'
import styles from './sql-studio.module.css'

export interface ServiceDialogProps {
  sessionId?: string | undefined
  t: StudioT
  onClose: () => void
  onAdded: (svc: CatalogServiceItem) => void
}

function errMsg(err: unknown): string {
  if (err instanceof StudioApiError) return `${err.message}${err.code ? ` (${err.code})` : ''}`
  return err instanceof Error ? err.message : String(err)
}

function layerSelectable(layer: ProbeLayer, kind: SqlServiceKind): boolean {
  if (kind === 'wms') return layer.wms?.queryable !== false
  return layer.queryable !== false
}

export function ServiceDialog({ sessionId, t, onClose, onAdded }: ServiceDialogProps): JSX.Element {
  const [url, setUrl] = useState('')
  const [kind, setKind] = useState<'auto' | SqlServiceKind>('auto')
  const [probing, setProbing] = useState(false)
  const [probe, setProbe] = useState<ProbeResponse | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [rowCap, setRowCap] = useState('10000')
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState<string | null>(null)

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

  const runProbe = async (): Promise<void> => {
    const u = url.trim()
    if (!u) {
      setError(t('studio.serviceUrlRequired'))
      return
    }
    setProbing(true)
    setError(null)
    setProbe(null)
    setSelectedId(null)
    try {
      const res = await studioApi.servicesProbe(sessionId, {
        url: u,
        ...(kind === 'auto' ? {} : { kind }),
      })
      setProbe(res)
      const layers = res.layers ?? []
      const first = layers.find((l) => layerSelectable(l, res.kind)) ?? layers[0] ?? null
      setSelectedId(first?.id ?? null)
      if (first && !name.trim()) setName(first.title || first.id)
    } catch (err) {
      setError(errMsg(err))
    } finally {
      setProbing(false)
    }
  }

  const add = async (): Promise<void> => {
    if (!probe || !selectedId) return
    setAdding(true)
    setError(null)
    try {
      const cap = Math.max(100, Math.min(50000, Math.floor(Number(rowCap) || 10000)))
      const res = await studioApi.servicesAdd(sessionId, {
        url: url.trim(),
        kind: probe.kind,
        layerId: selectedId,
        ...(name.trim() ? { name: name.trim() } : {}),
        rowCap: cap,
        ...(probe.version ? { version: probe.version } : {}),
      })
      onAdded(res.service)
      onClose()
    } catch (err) {
      setError(errMsg(err))
    } finally {
      setAdding(false)
    }
  }

  const layers = probe?.layers ?? []

  return (
    <div className={styles.modalOverlay} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className={`${styles.modalCard} ${styles.modalCardWide}`} role="dialog" aria-label={t('studio.serviceDialogTitle')}>
        <div className={styles.modalHeader}>
          <span>{t('studio.serviceDialogTitle')}</span>
          <button type="button" className={styles.modalClose} onClick={onClose} aria-label={t('studio.close')}>
            ×
          </button>
        </div>
        <div className={styles.modalBody}>
          <div className={styles.modalHint}>{t('studio.serviceHint')}</div>
          <div className={styles.serviceFormRow}>
            <input
              className={styles.modalInput}
              style={{ flex: '1 1 260px' }}
              type="text"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={t('studio.serviceUrlPh')}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void runProbe()
              }}
            />
            <select
              className={styles.chartSelect}
              value={kind}
              onChange={(e) => setKind(e.target.value as 'auto' | SqlServiceKind)}
              aria-label={t('studio.serviceKind')}
            >
              <option value="auto">{t('studio.serviceKindAuto')}</option>
              <option value="wfs">WFS</option>
              <option value="ogc-api-features">OGC API Features</option>
              <option value="arcgis-featureserver">ArcGIS FeatureServer</option>
              <option value="wms">WMS</option>
            </select>
            <button type="button" className={styles.miniBtnPrimary} style={{ padding: '5px 12px', borderRadius: 6 }} onClick={() => void runProbe()} disabled={probing}>
              {probing ? t('studio.probing') : t('studio.probe')}
            </button>
          </div>
          {error && <div className={styles.modalError}>{error}</div>}
          {probe && (
            <>
              <div className={styles.modalHint}>
                {t('studio.probeResult').replace('{kind}', probe.kind)}
                {probe.version ? ` · ${probe.version}` : ''} · {t('studio.probeLayers').replace('{n}', String(layers.length))}
                {probe.kind === 'wms' ? ` · ${t('studio.wmsOnlyHint')}` : ''}
              </div>
              <div className={styles.serviceLayerList}>
                {layers.length === 0 && <div className={styles.catalogEmpty}>{t('studio.serviceNoLayers')}</div>}
                {layers.map((layer) => {
                  const ok = layerSelectable(layer, probe.kind)
                  return (
                    <div
                      key={layer.id}
                      className={`${styles.serviceLayerRow} ${selectedId === layer.id ? styles.serviceLayerSelected : ''}`}
                      style={ok ? undefined : { opacity: 0.5, cursor: 'default' }}
                      onClick={() => {
                        if (ok) {
                          setSelectedId(layer.id)
                          if (!name.trim() || name === (layers.find((l) => l.id === selectedId)?.title ?? '')) {
                            setName(layer.title || layer.id)
                          }
                        }
                      }}
                    >
                      <input type="radio" readOnly checked={selectedId === layer.id} disabled={!ok} aria-label={layer.title} />
                      <span className={styles.fsRowName}>{layer.title || layer.id}</span>
                      <span className={styles.fsRowMeta}>{layer.id}</span>
                      {!ok && <span className={`${styles.catalogTag} ${styles.catalogTagErr}`}>{t('studio.layerNotQueryable')}</span>}
                      {probe.kind === 'wms' && ok && <span className={styles.catalogTag}>{t('studio.wmsPointOnly')}</span>}
                      {layer.geometryType && <span className={styles.catalogTag}>{layer.geometryType}</span>}
                    </div>
                  )
                })}
              </div>
              <div className={styles.serviceFormRow}>
                <label className={styles.toolbarField} style={{ flex: '1 1 200px' }}>
                  {t('studio.serviceName')}
                  <input
                    className={styles.modalInput}
                    type="text"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder={t('studio.serviceNamePh')}
                  />
                </label>
                <label className={styles.toolbarField}>
                  {t('studio.serviceRowCap')}
                  <input
                    className={styles.modalInput}
                    style={{ width: 84 }}
                    type="number"
                    min={100}
                    max={50000}
                    step={100}
                    value={rowCap}
                    onChange={(e) => setRowCap(e.target.value)}
                  />
                </label>
              </div>
            </>
          )}
        </div>
        <div className={styles.modalFooter}>
          <button type="button" className={styles.miniBtn} onClick={onClose}>
            {t('studio.close')}
          </button>
          <button
            type="button"
            className={styles.miniBtnPrimary}
            style={{ padding: '4px 14px', borderRadius: 6, fontSize: 12, cursor: 'pointer', border: '1px solid var(--st-accent, #2563eb)' }}
            disabled={!probe || !selectedId || adding}
            onClick={() => void add()}
          >
            {adding ? t('studio.serviceAdding') : t('studio.serviceAdd')}
          </button>
        </div>
      </div>
    </div>
  )
}
