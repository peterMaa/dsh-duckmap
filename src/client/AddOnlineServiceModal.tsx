import type { JSX } from 'react'
import { useEffect, useState } from 'react'
import type { CatalogMapService } from '../map-services-catalog.js'
import { sessionUrl } from './sessionUrl.js'
import { showFileEntryToast } from './file-entry.js'
import type { WebgisT } from './webgis-i18n.js'
import styles from './webgis.module.css'

type OnlineTab = 'url' | 'wms' | 's3' | 'tile3d'
type Tile3DProvider = 'url' | 'cesium-ion' | 'google' | 'local'

export interface AddOnlineServiceModalProps {
  open: boolean
  sessionId?: string
  sessionCwd?: string
  t: WebgisT
  onClose: () => void
  onAdded: () => void
}

/**
 * 图层模块「添加 ▸ 在线服务」统一弹窗：
 * 1) URL：GeoJSON / Trips JSON / CSV / tileset.json 公开地址；
 * 2) WMS / WMTS / XYZ：手填或从插件设置「在线地图服务」目录快速选择，作为当前地图的栅格图层叠加；
 * 3) S3：公开 S3 桶或预签名 URL（GeoJSON / CSV / GeoParquet）；
 * 4) 3D Tiles：公开 URL / Cesium Ion / Google 3D / 本地目录（原入口迁入）。
 *
 * Unified "Add ▸ Online Service" modal for the layer module:
 * 1) URL: a public GeoJSON / Trips JSON / CSV / tileset.json address;
 * 2) WMS / WMTS / XYZ: enter manually or pick from the "Online Map Services" catalog in plugin settings, overlaid as raster layers on the current map;
 * 3) S3: a public S3 bucket or presigned URL (GeoJSON / CSV / GeoParquet);
 * 4) 3D Tiles: public URL / Cesium Ion / Google 3D / local directory (migrated from the former entry point).
 */
export function AddOnlineServiceModal({
  open,
  sessionId,
  sessionCwd,
  t,
  onClose,
  onAdded,
}: AddOnlineServiceModalProps): JSX.Element | null {
  const [tab, setTab] = useState<OnlineTab>('url')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  // URL / S3 / WMS 状态 / URL / S3 / WMS state
  const [urlInput, setUrlInput] = useState('')
  const [layerName, setLayerName] = useState('')
  const [rasterKind, setRasterKind] = useState<'wms' | 'wmts' | 'xyz'>('wms')
  const [tileSize, setTileSize] = useState('256')
  const [opacity, setOpacity] = useState('0.9')
  const [catalogServices, setCatalogServices] = useState<CatalogMapService[]>([])

  // 3D Tiles 状态 / 3D Tiles state
  const [t3Provider, setT3Provider] = useState<Tile3DProvider>('url')
  const [t3Url, setT3Url] = useState('')
  const [t3IonId, setT3IonId] = useState('')
  const [t3Path, setT3Path] = useState('')
  const [t3ZOffset, setT3ZOffset] = useState('0')
  const [t3PointSize, setT3PointSize] = useState('2')

  useEffect(() => {
    if (!open || tab !== 'wms') return
    let cancelled = false
    fetch('/webgis/map-services', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { catalog?: CatalogMapService[] } | null) => {
        if (cancelled || !Array.isArray(body?.catalog)) return
        setCatalogServices(body.catalog.filter((s) => s.kind === 'raster'))
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [open, tab])

  if (!open) return null

  const resetAndClose = (): void => {
    setErr('')
    onClose()
  }

  const submit = async (): Promise<void> => {
    setErr('')
    setBusy(true)
    try {
      if (tab === 'tile3d') {
        const payload: Record<string, unknown> = {
          provider: t3Provider,
          ...(layerName.trim() ? { name: layerName.trim() } : {}),
          pointSize: Number(t3PointSize) || 2,
          zOffset: Number(t3ZOffset) || 0,
          ...(sessionCwd ? { clientCwd: sessionCwd } : {}),
        }
        if (t3Provider === 'url') payload.url = t3Url.trim()
        else if (t3Provider === 'cesium-ion') payload.ionAssetId = Number(t3IonId.trim())
        else if (t3Provider === 'local') payload.path = t3Path.trim()

        const res = await fetch(sessionUrl(sessionId, '/webgis/tile3d/add'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        })
        const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string }
        if (!res.ok || body.ok === false) {
          setErr(body.message ?? `HTTP ${res.status}`)
          return
        }
        showFileEntryToast('ok', body.message ?? t('tile3d.addedOk'), 4000)
        onAdded()
        resetAndClose()
        return
      }

      const payload: Record<string, unknown> = {
        mode: tab === 'wms' ? 'raster' : tab,
        url: urlInput.trim(),
        ...(layerName.trim() ? { name: layerName.trim() } : {}),
        ...(tab === 'wms' ? { rasterKind, tileSize: Number(tileSize) || 256, opacity: Number(opacity) || 0.9 } : {}),
      }
      const res = await fetch(sessionUrl(sessionId, '/webgis/online/add'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string }
      if (!res.ok || body.ok === false) {
        setErr(body.message ?? `HTTP ${res.status}`)
        return
      }
      showFileEntryToast('ok', body.message ?? t('addOnline.addedOk'), 4000)
      setUrlInput('')
      setLayerName('')
      onAdded()
      resetAndClose()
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
      aria-label={t('addOnline.dialogTitle')}
      onPointerDown={resetAndClose}
    >
      <div
        className={`${styles.projectModalCard} ${styles.tile3dModal}`}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div className={styles.saveModalHead}>
          <div className={styles.projectModalTitle}>{t('addOnline.dialogTitle')}</div>
          <button
            type="button"
            className={styles.attrDrawerClose}
            onClick={resetAndClose}
            aria-label={t('attr.close')}
          >
            ×
          </button>
        </div>

        <div className={styles.tile3dSeg} role="tablist">
          {([
            ['url', 'URL'],
            ['wms', 'WMS / XYZ'],
            ['s3', 'S3'],
            ['tile3d', '3D Tiles'],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              className={`${styles.tile3dSegBtn}${tab === key ? ` ${styles.tile3dSegBtnActive}` : ''}`}
              onClick={() => {
                setTab(key)
                setErr('')
              }}
            >
              {label}
            </button>
          ))}
        </div>

        {tab === 'url' && (
          <label className={styles.saveNameField}>
            <span className={styles.saveNameLabel}>{t('addOnline.urlLabel')}</span>
            <input
              type="text"
              className={styles.saveNameInput}
              value={urlInput}
              placeholder="https://example.com/data.geojson"
              autoFocus
              onChange={(e) => setUrlInput(e.target.value)}
            />
            <span className={styles.tile3dHint}>{t('addOnline.urlHint')}</span>
          </label>
        )}

        {tab === 'wms' && (
          <>
            {catalogServices.length > 0 && (
              <label className={styles.saveNameField}>
                <span className={styles.saveNameLabel}>{t('addOnline.pickCatalogLabel')}</span>
                <select
                  className={styles.saveNameInput}
                  defaultValue=""
                  onChange={(e) => {
                    const hit = catalogServices.find((s) => s.id === e.target.value)
                    if (!hit) return
                    setUrlInput(hit.url)
                    setLayerName(hit.name)
                    setRasterKind(hit.protocol === 'wms' || hit.protocol === 'wmts' ? hit.protocol : 'xyz')
                    setTileSize(String(hit.tileSize ?? 256))
                  }}
                >
                  <option value="">{t('addOnline.pickCatalogPh')}</option>
                  {catalogServices.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({(s.protocol ?? 'xyz').toUpperCase()})
                    </option>
                  ))}
                </select>
              </label>
            )}
            <div className={styles.tile3dRow2}>
              <label className={styles.saveNameField}>
                <span className={styles.saveNameLabel}>{t('addOnline.rasterKindLabel')}</span>
                <select
                  className={styles.saveNameInput}
                  value={rasterKind}
                  onChange={(e) => setRasterKind(e.target.value as 'wms' | 'wmts' | 'xyz')}
                >
                  <option value="wms">WMS ({'{bbox-epsg-3857}'})</option>
                  <option value="wmts">WMTS ({'{z}/{x}/{y}'})</option>
                  <option value="xyz">XYZ ({'{z}/{x}/{y}'})</option>
                </select>
              </label>
              <label className={styles.saveNameField} style={{ width: 88 }}>
                <span className={styles.saveNameLabel}>tileSize</span>
                <input
                  type="number"
                  min={128}
                  max={512}
                  className={styles.saveNameInput}
                  value={tileSize}
                  onChange={(e) => setTileSize(e.target.value)}
                />
              </label>
              <label className={styles.saveNameField} style={{ width: 88 }}>
                <span className={styles.saveNameLabel}>{t('addOnline.opacityLabel')}</span>
                <input
                  type="number"
                  min={0.1}
                  max={1}
                  step={0.1}
                  className={styles.saveNameInput}
                  value={opacity}
                  onChange={(e) => setOpacity(e.target.value)}
                />
              </label>
            </div>
            <label className={styles.saveNameField}>
              <span className={styles.saveNameLabel}>{t('overlay.urlPh')}</span>
              <input
                type="text"
                className={styles.saveNameInput}
                value={urlInput}
                placeholder="https://example.com/wms?SERVICE=WMS&REQUEST=GetMap&BBOX={bbox-epsg-3857}..."
                onChange={(e) => setUrlInput(e.target.value)}
              />
            </label>
          </>
        )}

        {tab === 's3' && (
          <label className={styles.saveNameField}>
            <span className={styles.saveNameLabel}>{t('addOnline.s3Label')}</span>
            <input
              type="text"
              className={styles.saveNameInput}
              value={urlInput}
              placeholder="s3://bucket/path/data.parquet 或 https://.../data.geojson"
              autoFocus
              onChange={(e) => setUrlInput(e.target.value)}
            />
            <span className={styles.tile3dHint}>{t('addOnline.s3Hint')}</span>
          </label>
        )}

        {tab === 'tile3d' && (
          <>
            <div className={styles.tile3dSeg} role="tablist">
              {([
                ['url', t('tile3d.tabUrl')],
                ['cesium-ion', 'Cesium Ion'],
                ['google', 'Google 3D'],
                ['local', t('tile3d.tabLocal')],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={t3Provider === key}
                  className={`${styles.tile3dSegBtn}${t3Provider === key ? ` ${styles.tile3dSegBtnActive}` : ''}`}
                  onClick={() => { setT3Provider(key); setErr('') }}
                >
                  {label}
                </button>
              ))}
            </div>
            {t3Provider === 'url' && (
              <label className={styles.saveNameField}>
                <span className={styles.saveNameLabel}>{t('tile3d.urlLabel')}</span>
                <input
                  type="text"
                  className={styles.saveNameInput}
                  value={t3Url}
                  placeholder="https://example.com/tileset.json"
                  onChange={(e) => setT3Url(e.target.value)}
                />
              </label>
            )}
            {t3Provider === 'cesium-ion' && (
              <label className={styles.saveNameField}>
                <span className={styles.saveNameLabel}>{t('tile3d.ionIdLabel')}</span>
                <input
                  type="text"
                  className={styles.saveNameInput}
                  value={t3IonId}
                  placeholder="75343 / 96188 / 2275207"
                  onChange={(e) => setT3IonId(e.target.value)}
                />
                <span className={styles.tile3dHint}>{t('tile3d.ionKeyNote')}</span>
              </label>
            )}
            {t3Provider === 'google' && (
              <div className={styles.tile3dInfoBox}>{t('tile3d.googleNote')}</div>
            )}
            {t3Provider === 'local' && (
              <label className={styles.saveNameField}>
                <span className={styles.saveNameLabel}>{t('tile3d.localPathLabel')}</span>
                <input
                  type="text"
                  className={styles.saveNameInput}
                  value={t3Path}
                  placeholder="./buildings/tileset.json"
                  onChange={(e) => setT3Path(e.target.value)}
                />
              </label>
            )}
            <div className={styles.tile3dRow2}>
              <label className={styles.saveNameField}>
                <span className={styles.saveNameLabel}>{t('tile3d.zOffsetLabel')}</span>
                <input
                  type="number"
                  className={styles.saveNameInput}
                  value={t3ZOffset}
                  onChange={(e) => setT3ZOffset(e.target.value)}
                />
              </label>
              <label className={styles.saveNameField}>
                <span className={styles.saveNameLabel}>{t('tile3d.pointSizeLabel')}</span>
                <input
                  type="number"
                  min={0.5}
                  max={24}
                  step={0.5}
                  className={styles.saveNameInput}
                  value={t3PointSize}
                  onChange={(e) => setT3PointSize(e.target.value)}
                />
              </label>
            </div>
          </>
        )}

        <label className={styles.saveNameField}>
          <span className={styles.saveNameLabel}>{t('tile3d.nameLabel')}</span>
          <input
            type="text"
            className={styles.saveNameInput}
            value={layerName}
            placeholder={t('tile3d.namePh')}
            onChange={(e) => setLayerName(e.target.value)}
          />
        </label>

        {err && <div className={styles.tile3dErr}>{err}</div>}

        <div className={styles.projectModalActions}>
          <button type="button" className={styles.projectModalBtn} onClick={resetAndClose}>
            {t('project.cancelBtn')}
          </button>
          <button
            type="button"
            className={`${styles.projectModalBtn} ${styles.projectModalBtnPrimary}`}
            disabled={busy}
            onClick={() => void submit()}
          >
            {busy ? t('layer.importBusy') : t('tile3d.addBtn')}
          </button>
        </div>
      </div>
    </div>
  )
}
