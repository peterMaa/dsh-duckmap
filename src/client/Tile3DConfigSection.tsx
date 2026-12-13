import type { JSX } from 'react'
import { useEffect, useState } from 'react'
import { IconChevronDownOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import type { WebgisT } from './webgis-i18n.js'
import styles from './webgis.module.css'

interface Tile3DView {
  cesiumIonTokenMask: string
  cesiumIonTokenSet: boolean
  googleMapsApiKeyMask: string
  googleMapsApiKeySet: boolean
}

interface Tile3DForm {
  cesiumIonToken: string
  googleMapsApiKey: string
}

/**
 * DuckMap 设置卡片内的「3D Tiles 密钥（Cesium Ion / Google）」子区。
 * 保存后 GET 回显「前 4 + **** + 后 4」掩码；留空或保留掩码即不改动已有密钥。
 */
export function Tile3DConfigSection({ t }: { t: WebgisT }): JSX.Element {
  const [open, setOpen] = useState(false)
  const [form, setForm] = useState<Tile3DForm>({ cesiumIonToken: '', googleMapsApiKey: '' })
  const [saved, setSaved] = useState<Tile3DView>({
    cesiumIonTokenMask: '',
    cesiumIonTokenSet: false,
    googleMapsApiKeyMask: '',
    googleMapsApiKeySet: false,
  })
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    fetch('/webgis/tile3d-config', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((cfg: Tile3DView) => {
        if (cancelled) return
        const view: Tile3DView = {
          cesiumIonTokenMask: cfg.cesiumIonTokenMask ?? '',
          cesiumIonTokenSet: !!cfg.cesiumIonTokenSet,
          googleMapsApiKeyMask: cfg.googleMapsApiKeyMask ?? '',
          googleMapsApiKeySet: !!cfg.googleMapsApiKeySet,
        }
        setSaved(view)
        setForm({
          cesiumIonToken: view.cesiumIonTokenMask,
          googleMapsApiKey: view.googleMapsApiKeyMask,
        })
        setError('')
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const dirty =
    form.cesiumIonToken !== saved.cesiumIonTokenMask
    || form.googleMapsApiKey !== saved.googleMapsApiKeyMask

  const applyView = (body: Tile3DView): void => {
    const view: Tile3DView = {
      cesiumIonTokenMask: body.cesiumIonTokenMask ?? '',
      cesiumIonTokenSet: !!body.cesiumIonTokenSet,
      googleMapsApiKeyMask: body.googleMapsApiKeyMask ?? '',
      googleMapsApiKeySet: !!body.googleMapsApiKeySet,
    }
    setSaved(view)
    setForm({
      cesiumIonToken: view.cesiumIonTokenMask,
      googleMapsApiKey: view.googleMapsApiKeyMask,
    })
  }

  const save = async (): Promise<void> => {
    setSaving(true)
    setError('')
    try {
      const payload: Record<string, unknown> = {
        cesiumIonToken: form.cesiumIonToken,
        googleMapsApiKey: form.googleMapsApiKey,
      }
      if (saved.cesiumIonTokenSet && form.cesiumIonToken.trim() === '') {
        payload.clearCesium = true
      }
      if (saved.googleMapsApiKeySet && form.googleMapsApiKey.trim() === '') {
        payload.clearGoogle = true
      }
      const res = await fetch('/webgis/tile3d-config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const body = (await res.json().catch(() => ({}))) as Tile3DView & { message?: string }
      if (!res.ok) throw new Error(body.message ?? `HTTP ${res.status}`)
      applyView(body)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const discard = (): void => {
    setForm({
      cesiumIonToken: saved.cesiumIonTokenMask,
      googleMapsApiKey: saved.googleMapsApiKeyMask,
    })
    setError('')
  }

  const blocked = !dirty || saving || loading

  return (
    <div className={styles.settingsSubsection}>
      <button
        type="button"
        className={styles.settingsHeader}
        aria-expanded={open}
        aria-label={`${open ? t('settings.collapse') : t('settings.expand')}: ${t('tile3d.cardName')}`}
        onClick={() => setOpen(!open)}
      >
        <span className={styles.settingsHeadText}>
          <span className={styles.settingsName}>{t('tile3d.cardName')}</span>
          <span className={styles.settingsDesc}>{t('tile3d.cardDesc')}</span>
        </span>
        {dirty && <span className={styles.settingsPending}>{t('settings.unsaved')}</span>}
        <IconChevronDownOutlineMedium
          className={open ? `${styles.settingsChevron} ${styles.settingsChevronOpen}` : styles.settingsChevron}
        />
      </button>
      {open && (
        <div className={styles.settingsBody}>
          <div className={styles.settingsField}>
            <div className={styles.settingsFieldHead}>
              <label className={styles.settingsFieldLabel} htmlFor="webgis-cesium-token">{t('tile3d.cesiumLabel')}</label>
            </div>
            <input
              id="webgis-cesium-token"
              className={styles.settingsFieldInput}
              type="text"
              value={form.cesiumIonToken}
              placeholder={t('tile3d.cesiumPh')}
              autoComplete="off"
              spellCheck={false}
              disabled={loading}
              onChange={(e) => setForm({ ...form, cesiumIonToken: e.target.value })}
            />
            <p className={styles.settingsHint}>
              {t(saved.cesiumIonTokenSet ? 'tile3d.cesiumHintSet' : 'tile3d.cesiumHintEmpty')}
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
              value={form.googleMapsApiKey}
              placeholder={t('tile3d.googlePh')}
              autoComplete="off"
              spellCheck={false}
              disabled={loading}
              onChange={(e) => setForm({ ...form, googleMapsApiKey: e.target.value })}
            />
            <p className={styles.settingsHint}>
              {t(saved.googleMapsApiKeySet ? 'tile3d.googleHintSet' : 'tile3d.googleHintEmpty')}
            </p>
          </div>
          <div className={styles.settingsFooter}>
            {error && <p className={styles.settingsFailed}>{error}</p>}
            <button type="button" className={styles.settingsDiscard} disabled={blocked} onClick={discard}>
              {t('settings.discard')}
            </button>
            <button type="button" className={styles.settingsSave} disabled={blocked} onClick={save}>
              {saving ? t('settings.saving') : t('settings.save')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
