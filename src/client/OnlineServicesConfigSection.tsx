import type { JSX } from 'react'
import { useCallback, useEffect, useState } from 'react'
import { IconChevronDownOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import type { BaseMapCrs } from '../basemaps.js'
import type {
  CatalogMapService,
  CustomMapService,
  CustomServiceKind,
  MapServiceProvider,
} from '../map-services-catalog.js'
import type { WebgisT } from './webgis-i18n.js'
import styles from './webgis.module.css'

interface AmapView { keyMask: string; keySet: boolean }
interface CartoView { keyMask: string; keySet: boolean }
interface TiandituView { keyMask: string; keySet: boolean; vector: boolean; imagery: boolean }
interface Tile3DView {
  cesiumIonTokenMask: string
  cesiumIonTokenSet: boolean
  googleMapsApiKeyMask: string
  googleMapsApiKeySet: boolean
}

interface MapServicesResponse {
  providers: {
    amap: AmapView
    carto: CartoView
    tianditu: TiandituView
    tile3d: Tile3DView
  }
  builtinServices: CatalogMapService[]
  customServices: CustomMapService[]
  catalog: CatalogMapService[]
}

interface CustomFormState {
  id?: string
  name: string
  category: '矢量' | '影像'
  kind: CustomServiceKind
  url: string
  labelUrl: string
  crs: BaseMapCrs
  tileSize: string
}

/** 发布源英文名：下拉列表按英文首字母排序。 / Provider English names used to sort the dropdown alphabetically. */
const PROVIDER_EN_NAMES: Record<MapServiceProvider, string> = {
  amap: 'Amap',
  carto: 'CartoDB',
  custom: 'Custom',
  esri: 'Esri',
  openstreetmap: 'OpenStreetMap',
  tile3d: '3D Tiles',
  tianditu: 'Tianditu',
}
const PROVIDER_OPTIONS = (Object.keys(PROVIDER_EN_NAMES) as MapServiceProvider[])
  .sort((a, b) => PROVIDER_EN_NAMES[a].localeCompare(PROVIDER_EN_NAMES[b], 'en'))

const EMPTY_CUSTOM: CustomFormState = {
  name: '',
  category: '矢量',
  kind: 'xyz',
  url: '',
  labelUrl: '',
  crs: 'WGS84',
  tileSize: '256',
}

/**
 * 插件设置 → 「在线地图服务」子区（全局资源配置中心）：
 * 二级为「发布源」下拉选择：高德 / 天地图 / Esri / 3D Tiles / 自定义。
 * 合并原高德开放平台、天地图、3D Tiles 密钥与自定义在线地图服务（不再保留全局常驻叠加开关）。
 *
 * Plugin settings -> "Online map services" section (the global resource configuration hub):
 * The second level is a "source" dropdown: Amap / Tianditu / Esri / 3D Tiles / Custom.
 * Merges the former Amap open-platform, Tianditu and 3D Tiles keys plus custom online map services (no global always-on overlay toggle any more).
 */
export function OnlineServicesConfigSection({
  t,
  onCatalogChanged,
}: {
  t: WebgisT
  onCatalogChanged?: () => void
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const [provider, setProvider] = useState<MapServiceProvider>('amap')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  // 服务端全量快照 / Full snapshot from the server
  const [builtins, setBuiltins] = useState<CatalogMapService[]>([])
  const [customs, setCustoms] = useState<CustomMapService[]>([])

  // 高德状态 / Amap state
  const [amapSaved, setAmapSaved] = useState<AmapView>({ keyMask: '', keySet: false })
  const [amapKey, setAmapKey] = useState('')
  const [amapSaving, setAmapSaving] = useState(false)

  // CartoDB 状态 / CartoDB state
  const [cartoSaved, setCartoSaved] = useState<CartoView>({ keyMask: '', keySet: false })
  const [cartoKey, setCartoKey] = useState('')
  const [cartoSaving, setCartoSaving] = useState(false)

  // 天地图状态 / Tianditu state
  const [tdtSaved, setTdtSaved] = useState<TiandituView>({ keyMask: '', keySet: false, vector: true, imagery: true })
  const [tdtKey, setTdtKey] = useState('')
  const [tdtVec, setTdtVec] = useState(true)
  const [tdtImg, setTdtImg] = useState(true)
  const [tdtSaving, setTdtSaving] = useState(false)

  // 3D Tiles 状态 / 3D Tiles state
  const [t3Saved, setT3Saved] = useState<Tile3DView>({
    cesiumIonTokenMask: '',
    cesiumIonTokenSet: false,
    googleMapsApiKeyMask: '',
    googleMapsApiKeySet: false,
  })
  const [cesiumToken, setCesiumToken] = useState('')
  const [googleKey, setGoogleKey] = useState('')
  const [t3Saving, setT3Saving] = useState(false)

  // 自定义服务表单状态 / Custom service form state
  const [customForm, setCustomForm] = useState<CustomFormState>(EMPTY_CUSTOM)
  const [customSaving, setCustomSaving] = useState(false)

  // 服务连通性测试状态（按 serviceId 或 'draft' 记录） / Connectivity test state (keyed by serviceId or 'draft')
  const [testingKey, setTestingKey] = useState<string | null>(null)
  const [testResult, setTestResult] = useState<Record<string, { ok: boolean; message: string }>>({})

  const loadAll = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const res = await fetch('/webgis/map-services', { cache: 'no-store' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const body = (await res.json()) as MapServicesResponse
      setBuiltins(Array.isArray(body.builtinServices) ? body.builtinServices : [])
      setCustoms(Array.isArray(body.customServices) ? body.customServices : [])
      const am = body.providers?.amap ?? { keyMask: '', keySet: false }
      setAmapSaved(am)
      setAmapKey(am.keyMask ?? '')
      const ct = body.providers?.carto ?? { keyMask: '', keySet: false }
      setCartoSaved(ct)
      setCartoKey(ct.keyMask ?? '')
      const td = body.providers?.tianditu ?? { keyMask: '', keySet: false, vector: true, imagery: true }
      setTdtSaved(td)
      setTdtKey(td.keyMask ?? '')
      setTdtVec(td.vector !== false)
      setTdtImg(td.imagery !== false)
      const t3 = body.providers?.tile3d ?? {
        cesiumIonTokenMask: '',
        cesiumIonTokenSet: false,
        googleMapsApiKeyMask: '',
        googleMapsApiKeySet: false,
      }
      setT3Saved(t3)
      setCesiumToken(t3.cesiumIonTokenMask ?? '')
      setGoogleKey(t3.googleMapsApiKeyMask ?? '')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  const runTestUrl = async (key: string, url: string, kind: CustomServiceKind): Promise<void> => {
    setTestingKey(key)
    setError('')
    try {
      const res = await fetch('/webgis/map-services/test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url, kind }),
      })
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string }
      setTestResult((prev) => ({
        ...prev,
        [key]: { ok: Boolean(res.ok && body.ok), message: body.message ?? `HTTP ${res.status}` },
      }))
    } catch (err) {
      setTestResult((prev) => ({
        ...prev,
        [key]: { ok: false, message: err instanceof Error ? err.message : String(err) },
      }))
    } finally {
      setTestingKey(null)
    }
  }

  // ---- 保存高德 ---- / ---- Save Amap ----
  const amapDirty = amapKey !== amapSaved.keyMask
  const saveAmap = async (clear = false): Promise<void> => {
    setAmapSaving(true)
    setError('')
    setNotice('')
    try {
      const res = await fetch('/webgis/amap-config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(clear ? { clear: true } : { key: amapKey }),
      })
      const body = (await res.json().catch(() => ({}))) as AmapView & { message?: string }
      if (!res.ok) throw new Error(body.message ?? `HTTP ${res.status}`)
      const next: AmapView = { keyMask: body.keyMask ?? '', keySet: Boolean(body.keySet) }
      setAmapSaved(next)
      setAmapKey(next.keyMask)
      setNotice(t('settings.saved'))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setAmapSaving(false)
    }
  }

  // ---- 保存 CartoDB ---- / ---- Save CartoDB ----
  const cartoDirty = cartoKey !== cartoSaved.keyMask
  const saveCarto = async (clear = false): Promise<void> => {
    setCartoSaving(true)
    setError('')
    setNotice('')
    try {
      const res = await fetch('/webgis/carto-config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(clear ? { clear: true } : { key: cartoKey }),
      })
      const body = (await res.json().catch(() => ({}))) as CartoView & { message?: string }
      if (!res.ok) throw new Error(body.message ?? `HTTP ${res.status}`)
      const next: CartoView = { keyMask: body.keyMask ?? '', keySet: Boolean(body.keySet) }
      setCartoSaved(next)
      setCartoKey(next.keyMask)
      setNotice(t('settings.saved'))
      onCatalogChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setCartoSaving(false)
    }
  }

  // ---- 保存天地图 ---- / ---- Save Tianditu ----
  const tdtDirty = tdtKey !== tdtSaved.keyMask || tdtVec !== tdtSaved.vector || tdtImg !== tdtSaved.imagery
  const saveTianditu = async (): Promise<void> => {
    setTdtSaving(true)
    setError('')
    setNotice('')
    try {
      const res = await fetch('/webgis/tianditu-config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: tdtKey, vector: tdtVec, imagery: tdtImg }),
      })
      const body = (await res.json().catch(() => ({}))) as TiandituView & { message?: string }
      if (!res.ok) throw new Error(body.message ?? `HTTP ${res.status}`)
      const next: TiandituView = {
        keyMask: body.keyMask ?? '',
        keySet: Boolean(body.keySet),
        vector: body.vector !== false,
        imagery: body.imagery !== false,
      }
      setTdtSaved(next)
      setTdtKey(next.keyMask)
      setTdtVec(next.vector)
      setTdtImg(next.imagery)
      setNotice(t('settings.saved'))
      onCatalogChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setTdtSaving(false)
    }
  }

  // ---- 保存 3D Tiles 密钥 ---- / ---- Save 3D Tiles keys ----
  const t3Dirty = cesiumToken !== t3Saved.cesiumIonTokenMask || googleKey !== t3Saved.googleMapsApiKeyMask
  const saveTile3D = async (): Promise<void> => {
    setT3Saving(true)
    setError('')
    setNotice('')
    try {
      const payload: Record<string, unknown> = {
        cesiumIonToken: cesiumToken,
        googleMapsApiKey: googleKey,
      }
      if (t3Saved.cesiumIonTokenSet && cesiumToken.trim() === '') payload.clearCesium = true
      if (t3Saved.googleMapsApiKeySet && googleKey.trim() === '') payload.clearGoogle = true
      const res = await fetch('/webgis/tile3d-config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const body = (await res.json().catch(() => ({}))) as Tile3DView & { message?: string }
      if (!res.ok) throw new Error(body.message ?? `HTTP ${res.status}`)
      const next: Tile3DView = {
        cesiumIonTokenMask: body.cesiumIonTokenMask ?? '',
        cesiumIonTokenSet: Boolean(body.cesiumIonTokenSet),
        googleMapsApiKeyMask: body.googleMapsApiKeyMask ?? '',
        googleMapsApiKeySet: Boolean(body.googleMapsApiKeySet),
      }
      setT3Saved(next)
      setCesiumToken(next.cesiumIonTokenMask)
      setGoogleKey(next.googleMapsApiKeyMask)
      setNotice(t('settings.saved'))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setT3Saving(false)
    }
  }

  // ---- 保存 / 删除自定义地图服务 ---- / ---- Save / delete custom map service ----
  const saveCustom = async (): Promise<void> => {
    setCustomSaving(true)
    setError('')
    setNotice('')
    try {
      const payload: Record<string, unknown> = {
        ...(customForm.id ? { id: customForm.id } : {}),
        name: customForm.name.trim(),
        category: customForm.category,
        kind: customForm.kind,
        url: customForm.url.trim(),
        ...(customForm.labelUrl.trim() ? { labelUrl: customForm.labelUrl.trim() } : {}),
        crs: customForm.crs,
        ...(customForm.tileSize.trim() ? { tileSize: Number(customForm.tileSize) } : {}),
      }
      const res = await fetch('/webgis/map-services/custom', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const body = (await res.json().catch(() => ({}))) as { customServices?: CustomMapService[]; message?: string }
      if (!res.ok) throw new Error(body.message ?? `HTTP ${res.status}`)
      if (Array.isArray(body.customServices)) setCustoms(body.customServices)
      setCustomForm(EMPTY_CUSTOM)
      setNotice(t('settings.saved'))
      onCatalogChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setCustomSaving(false)
    }
  }

  const removeCustom = async (id: string): Promise<void> => {
    setCustomSaving(true)
    setError('')
    try {
      const res = await fetch('/webgis/map-services/custom/remove', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id }),
      })
      const body = (await res.json().catch(() => ({}))) as { customServices?: CustomMapService[]; message?: string }
      if (!res.ok) throw new Error(body.message ?? `HTTP ${res.status}`)
      if (Array.isArray(body.customServices)) setCustoms(body.customServices)
      if (customForm.id === id) setCustomForm(EMPTY_CUSTOM)
      onCatalogChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setCustomSaving(false)
    }
  }

  const providerLabel = (p: MapServiceProvider): string => {
    switch (p) {
      case 'amap': return t('onlineSvc.provAmap')
      case 'carto': return t('onlineSvc.provCarto')
      case 'tianditu': return t('onlineSvc.provTianditu')
      case 'esri': return t('onlineSvc.provEsri')
      case 'openstreetmap': return t('onlineSvc.provOpenstreetmap')
      case 'tile3d': return t('onlineSvc.provTile3d')
      default: return t('onlineSvc.provCustom')
    }
  }

  const renderBuiltinList = (prov: 'amap' | 'carto' | 'tianditu' | 'esri' | 'openstreetmap'): JSX.Element => {
    const items = builtins
      .filter((s) => s.provider === prov)
      .sort((a, b) => (a.nameEn ?? a.name).localeCompare(b.nameEn ?? b.name, 'en'))
    return (
      <div className={styles.resServiceList}>
        <div className={styles.resSubLabel}>{t('onlineSvc.includedServices')}</div>
        {items.map((svc) => {
          const tr = testResult[svc.id]
          const busy = testingKey === svc.id
          return (
            <div key={svc.id} className={styles.resServiceRow}>
              <div className={styles.resServiceMeta}>
                <span className={styles.resServiceName}>{svc.name}</span>
                <span className={styles.settingsListRowKind}>
                  {svc.category === '影像' ? t('basemap.groupImagery') : t('basemap.groupVector')}
                </span>
                <span className={styles.settingsListRowKind}>{svc.crs}</span>
                <span className={styles.resServiceUrl} title={svc.url}>{svc.url}</span>
              </div>
              <div className={styles.resServiceOps}>
                {tr && (
                  <span className={tr.ok ? styles.resStatusOk : styles.resStatusErr} title={tr.message}>
                    {tr.ok ? '✓' : '✕'} {tr.message}
                  </span>
                )}
                <button
                  type="button"
                  className={styles.resMiniBtn}
                  disabled={busy}
                  onClick={() => void runTestUrl(svc.id, svc.url, svc.protocol ?? (svc.kind === 'style' ? 'style' : 'xyz'))}
                >
                  {busy ? t('onlineSvc.testing') : t('onlineSvc.testBtn')}
                </button>
              </div>
            </div>
          )
        })}
      </div>
    )
  }

  const sortedCustoms = [...customs].sort((a, b) => a.name.localeCompare(b.name, 'en'))

  return (
    <div className={styles.settingsSubsection}>
      <button
        type="button"
        className={styles.settingsHeader}
        aria-expanded={open}
        aria-label={`${open ? t('settings.collapse') : t('settings.expand')}: ${t('onlineSvc.cardName')}`}
        onClick={() => setOpen(!open)}
      >
        <span className={styles.settingsHeadText}>
          <span className={styles.settingsName}>{t('onlineSvc.cardName')}</span>
          <span className={styles.settingsDesc}>{t('onlineSvc.cardDesc')}</span>
        </span>
        <IconChevronDownOutlineMedium
          className={open ? `${styles.settingsChevron} ${styles.settingsChevronOpen}` : styles.settingsChevron}
        />
      </button>

      {open && (
        <div className={styles.settingsBody}>
          <div className={styles.settingsField}>
            <div className={styles.settingsFieldHead}>
              <label className={styles.settingsFieldLabel} htmlFor="webgis-online-provider">
                {t('onlineSvc.providerLabel')}
              </label>
            </div>
            <select
              id="webgis-online-provider"
              className={styles.settingsFieldInput}
              value={provider}
              onChange={(e) => {
                setProvider(e.target.value as MapServiceProvider)
                setError('')
                setNotice('')
              }}
            >
              {PROVIDER_OPTIONS.map((p) => (
                <option key={p} value={p}>{providerLabel(p)}</option>
              ))}
            </select>
          </div>

          {provider === 'amap' && (
            <>
              {renderBuiltinList('amap')}
              <div className={styles.settingsField}>
                <div className={styles.settingsFieldHead}>
                  <label className={styles.settingsFieldLabel} htmlFor="webgis-amap-key">{t('amap.keyLabel')}</label>
                </div>
                <input
                  id="webgis-amap-key"
                  className={styles.settingsFieldInput}
                  type="text"
                  value={amapKey}
                  placeholder={t('amap.keyPh')}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={loading}
                  onChange={(e) => setAmapKey(e.target.value)}
                />
                <p className={styles.settingsHint}>
                  {t(amapSaved.keySet ? 'amap.keyHintSet' : 'amap.keyHintEmpty')}
                </p>
              </div>
              <div className={styles.settingsFooter}>
                {amapSaved.keySet && (
                  <button
                    type="button"
                    className={styles.settingsDiscard}
                    disabled={amapSaving || loading}
                    onClick={() => void saveAmap(true)}
                  >
                    {t('amap.clearBtn')}
                  </button>
                )}
                <button
                  type="button"
                  className={styles.settingsDiscard}
                  disabled={!amapDirty || amapSaving || loading}
                  onClick={() => setAmapKey(amapSaved.keyMask)}
                >
                  {t('settings.discard')}
                </button>
                <button
                  type="button"
                  className={styles.settingsSave}
                  disabled={!amapDirty || amapSaving || loading}
                  onClick={() => void saveAmap(false)}
                >
                  {amapSaving ? t('settings.saving') : t('settings.save')}
                </button>
              </div>
            </>
          )}

          {provider === 'carto' && (
            <>
              <p className={styles.settingsHint}>{t('onlineSvc.cartoHint')}</p>
              {renderBuiltinList('carto')}
              <div className={styles.settingsField}>
                <div className={styles.settingsFieldHead}>
                  <label className={styles.settingsFieldLabel} htmlFor="webgis-carto-key">{t('carto.keyLabel')}</label>
                </div>
                <input
                  id="webgis-carto-key"
                  className={styles.settingsFieldInput}
                  type="text"
                  value={cartoKey}
                  placeholder={t('carto.keyPh')}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={loading}
                  onChange={(e) => setCartoKey(e.target.value)}
                />
                <p className={styles.settingsHint}>
                  {t(cartoSaved.keySet ? 'carto.keyHintSet' : 'carto.keyHintEmpty')}
                </p>
              </div>
              <div className={styles.settingsFooter}>
                {cartoSaved.keySet && (
                  <button
                    type="button"
                    className={styles.settingsDiscard}
                    disabled={cartoSaving || loading}
                    onClick={() => void saveCarto(true)}
                  >
                    {t('carto.clearBtn')}
                  </button>
                )}
                <button
                  type="button"
                  className={styles.settingsDiscard}
                  disabled={!cartoDirty || cartoSaving || loading}
                  onClick={() => setCartoKey(cartoSaved.keyMask)}
                >
                  {t('settings.discard')}
                </button>
                <button
                  type="button"
                  className={styles.settingsSave}
                  disabled={!cartoDirty || cartoSaving || loading}
                  onClick={() => void saveCarto(false)}
                >
                  {cartoSaving ? t('settings.saving') : t('settings.save')}
                </button>
              </div>
            </>
          )}

          {provider === 'tianditu' && (
            <>
              {renderBuiltinList('tianditu')}
              <div className={styles.settingsToggleRow}>
                <span className={styles.settingsToggleText}>
                  <span className={styles.settingsToggleLabel}>{t('tianditu.vectorLabel')}</span>
                  <span className={styles.settingsHint}>{t('tianditu.vectorHint')}</span>
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={tdtVec}
                  data-on={tdtVec}
                  className={styles.settingsSwitch}
                  disabled={loading || tdtSaving}
                  onClick={() => setTdtVec((v) => !v)}
                />
              </div>
              <div className={styles.settingsToggleRow}>
                <span className={styles.settingsToggleText}>
                  <span className={styles.settingsToggleLabel}>{t('tianditu.imageryLabel')}</span>
                  <span className={styles.settingsHint}>{t('tianditu.imageryHint')}</span>
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={tdtImg}
                  data-on={tdtImg}
                  className={styles.settingsSwitch}
                  disabled={loading || tdtSaving}
                  onClick={() => setTdtImg((v) => !v)}
                />
              </div>
              <div className={styles.settingsField}>
                <div className={styles.settingsFieldHead}>
                  <label className={styles.settingsFieldLabel} htmlFor="webgis-tianditu-key">{t('tianditu.keyLabel')}</label>
                </div>
                <input
                  id="webgis-tianditu-key"
                  className={styles.settingsFieldInput}
                  type="text"
                  value={tdtKey}
                  placeholder={t('tianditu.keyPh')}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={loading}
                  onChange={(e) => setTdtKey(e.target.value)}
                />
                <p className={styles.settingsHint}>
                  {t(tdtSaved.keySet ? 'tianditu.keyHintSet' : 'tianditu.keyHintEmpty')}
                </p>
              </div>
              <div className={styles.settingsFooter}>
                <button
                  type="button"
                  className={styles.settingsDiscard}
                  disabled={!tdtDirty || tdtSaving || loading}
                  onClick={() => {
                    setTdtKey(tdtSaved.keyMask)
                    setTdtVec(tdtSaved.vector)
                    setTdtImg(tdtSaved.imagery)
                  }}
                >
                  {t('settings.discard')}
                </button>
                <button
                  type="button"
                  className={styles.settingsSave}
                  disabled={!tdtDirty || tdtSaving || loading}
                  onClick={() => void saveTianditu()}
                >
                  {tdtSaving ? t('settings.saving') : t('settings.save')}
                </button>
              </div>
            </>
          )}

          {provider === 'esri' && (
            <>
              <p className={styles.settingsHint}>{t('onlineSvc.esriHint')}</p>
              {renderBuiltinList('esri')}
            </>
          )}

          {provider === 'openstreetmap' && (
            <>
              <p className={styles.settingsHint}>{t('onlineSvc.osmHint')}</p>
              {renderBuiltinList('openstreetmap')}
            </>
          )}

          {provider === 'tile3d' && (
            <>
              <div className={styles.settingsField}>
                <div className={styles.settingsFieldHead}>
                  <label className={styles.settingsFieldLabel} htmlFor="webgis-cesium-token">{t('tile3d.cesiumLabel')}</label>
                </div>
                <input
                  id="webgis-cesium-token"
                  className={styles.settingsFieldInput}
                  type="text"
                  value={cesiumToken}
                  placeholder={t('tile3d.cesiumPh')}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={loading}
                  onChange={(e) => setCesiumToken(e.target.value)}
                />
                <p className={styles.settingsHint}>
                  {t(t3Saved.cesiumIonTokenSet ? 'tile3d.cesiumHintSet' : 'tile3d.cesiumHintEmpty')}
                </p>
              </div>
              <div className={styles.settingsField}>
                <div className={styles.settingsFieldHead}>
                  <label className={styles.settingsFieldLabel} htmlFor="webgis-google-3dtiles-key">{t('tile3d.googleLabel')}</label>
                </div>
                <input
                  id="webgis-google-3dtiles-key"
                  className={styles.settingsFieldInput}
                  type="text"
                  value={googleKey}
                  placeholder={t('tile3d.googlePh')}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={loading}
                  onChange={(e) => setGoogleKey(e.target.value)}
                />
                <p className={styles.settingsHint}>
                  {t(t3Saved.googleMapsApiKeySet ? 'tile3d.googleHintSet' : 'tile3d.googleHintEmpty')}
                </p>
              </div>
              <div className={styles.settingsFooter}>
                <button
                  type="button"
                  className={styles.settingsDiscard}
                  disabled={!t3Dirty || t3Saving || loading}
                  onClick={() => {
                    setCesiumToken(t3Saved.cesiumIonTokenMask)
                    setGoogleKey(t3Saved.googleMapsApiKeyMask)
                  }}
                >
                  {t('settings.discard')}
                </button>
                <button
                  type="button"
                  className={styles.settingsSave}
                  disabled={!t3Dirty || t3Saving || loading}
                  onClick={() => void saveTile3D()}
                >
                  {t3Saving ? t('settings.saving') : t('settings.save')}
                </button>
              </div>
            </>
          )}

          {provider === 'custom' && (
            <>
              <p className={styles.settingsHint}>{t('onlineSvc.customHint')}</p>
              {sortedCustoms.length === 0 ? (
                <p className={styles.settingsHint}>{t('onlineSvc.customEmpty')}</p>
              ) : (
                <div className={styles.resServiceList}>
                  {sortedCustoms.map((svc) => {
                    const tr = testResult[svc.id]
                    const busy = testingKey === svc.id
                    return (
                      <div key={svc.id} className={styles.resServiceRow}>
                        <div className={styles.resServiceMeta}>
                          <span className={styles.resServiceName} title={svc.url}>{svc.name}</span>
                          <span className={styles.settingsListRowKind}>{svc.kind.toUpperCase()}</span>
                          <span className={styles.settingsListRowKind}>
                            {svc.category === '影像' ? t('basemap.groupImagery') : t('basemap.groupVector')}
                          </span>
                          <span className={styles.settingsListRowKind}>{svc.crs}</span>
                        </div>
                        <div className={styles.resServiceOps}>
                          {tr && (
                            <span className={tr.ok ? styles.resStatusOk : styles.resStatusErr} title={tr.message}>
                              {tr.ok ? '✓' : '✕'}
                            </span>
                          )}
                          <button
                            type="button"
                            className={styles.resMiniBtn}
                            disabled={busy}
                            onClick={() => void runTestUrl(svc.id, svc.url, svc.kind)}
                          >
                            {busy ? t('onlineSvc.testing') : t('onlineSvc.testBtn')}
                          </button>
                          <button
                            type="button"
                            className={styles.resMiniBtn}
                            onClick={() => setCustomForm({
                              id: svc.id,
                              name: svc.name,
                              category: svc.category,
                              kind: svc.kind,
                              url: svc.url,
                              labelUrl: svc.labelUrl ?? '',
                              crs: svc.crs,
                              tileSize: String(svc.tileSize ?? 256),
                            })}
                          >
                            {t('onlineSvc.editBtn')}
                          </button>
                          <button
                            type="button"
                            className={styles.settingsListRemove}
                            disabled={customSaving}
                            onClick={() => void removeCustom(svc.id)}
                          >
                            {t('overlay.remove')}
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}

              <div className={styles.resFormBox}>
                <div className={styles.resSubLabel}>
                  {customForm.id ? t('onlineSvc.editCustomTitle') : t('onlineSvc.addCustomTitle')}
                </div>
                <div className={styles.resGrid2}>
                  <input
                    className={styles.settingsFieldInput}
                    type="text"
                    value={customForm.name}
                    placeholder={t('overlay.namePh')}
                    onChange={(e) => setCustomForm({ ...customForm, name: e.target.value })}
                  />
                  <select
                    className={styles.settingsFieldInput}
                    value={customForm.kind}
                    onChange={(e) => setCustomForm({ ...customForm, kind: e.target.value as CustomServiceKind })}
                  >
                    <option value="xyz">{t('overlay.kindXyz')}</option>
                    <option value="wmts">{t('overlay.kindWmts')}</option>
                    <option value="wms">{t('overlay.kindWms')}</option>
                    <option value="style">{t('onlineSvc.kindStyle')}</option>
                  </select>
                </div>
                <input
                  className={styles.settingsFieldInput}
                  type="text"
                  value={customForm.url}
                  placeholder={t('overlay.urlPh')}
                  spellCheck={false}
                  onChange={(e) => setCustomForm({ ...customForm, url: e.target.value })}
                />
                {customForm.kind !== 'style' && (
                  <input
                    className={styles.settingsFieldInput}
                    type="text"
                    value={customForm.labelUrl}
                    placeholder={t('onlineSvc.labelUrlPh')}
                    spellCheck={false}
                    onChange={(e) => setCustomForm({ ...customForm, labelUrl: e.target.value })}
                  />
                )}
                <div className={styles.resGrid3}>
                  <select
                    className={styles.settingsFieldInput}
                    value={customForm.category}
                    onChange={(e) => setCustomForm({ ...customForm, category: e.target.value as '矢量' | '影像' })}
                  >
                    <option value="矢量">{t('basemap.groupVector')}</option>
                    <option value="影像">{t('basemap.groupImagery')}</option>
                  </select>
                  <select
                    className={styles.settingsFieldInput}
                    value={customForm.crs}
                    onChange={(e) => setCustomForm({ ...customForm, crs: e.target.value as BaseMapCrs })}
                  >
                    <option value="WGS84">WGS-84</option>
                    <option value="GCJ02">GCJ-02</option>
                  </select>
                  <input
                    className={styles.settingsFieldInput}
                    type="number"
                    min={128}
                    max={512}
                    value={customForm.tileSize}
                    placeholder="256"
                    disabled={customForm.kind === 'style'}
                    onChange={(e) => setCustomForm({ ...customForm, tileSize: e.target.value })}
                  />
                </div>
                {testResult.draft && (
                  <p className={testResult.draft.ok ? styles.resStatusOk : styles.settingsFailed}>
                    {testResult.draft.message}
                  </p>
                )}
                <div className={styles.settingsFooter}>
                  <button
                    type="button"
                    className={styles.settingsDiscard}
                    disabled={testingKey === 'draft' || !customForm.url.trim()}
                    onClick={() => void runTestUrl('draft', customForm.url.trim(), customForm.kind)}
                  >
                    {testingKey === 'draft' ? t('onlineSvc.testing') : t('onlineSvc.testBtn')}
                  </button>
                  {customForm.id && (
                    <button
                      type="button"
                      className={styles.settingsDiscard}
                      onClick={() => setCustomForm(EMPTY_CUSTOM)}
                    >
                      {t('project.cancelBtn')}
                    </button>
                  )}
                  <button
                    type="button"
                    className={styles.settingsSave}
                    disabled={customSaving || !customForm.name.trim() || !customForm.url.trim()}
                    onClick={() => void saveCustom()}
                  >
                    {customSaving ? t('settings.saving') : (customForm.id ? t('settings.save') : t('overlay.add'))}
                  </button>
                </div>
              </div>
            </>
          )}

          {error && <p className={styles.settingsFailed}>{error}</p>}
          {notice && !error && <p className={styles.resStatusOk}>{notice}</p>}
        </div>
      )}
    </div>
  )
}
