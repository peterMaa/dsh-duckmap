import type { JSX } from 'react'
import { useEffect, useState } from 'react'
import { IconChevronDownOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import type { WebgisT } from './webgis-i18n.js'
import styles from './webgis.module.css'

/** GET 返回的安全视图：密钥只有掩码，绝不回传明文。 */
interface AmapView {
  keyMask: string
  keySet: boolean
}

/**
 * DuckMap 设置卡片内的「高德开放平台」子区：配置 Web 服务 API Key（用于精细门牌/POI 地址地理编码与行政区精确边界拉取）。
 * 高德瓦片底图开箱免 Key 即用；本 Key 专供地址上图（Geocoding）与政区多边形检索使用，存于 DSH 凭据存储。
 */
export function AmapConfigSection({ t }: { t: WebgisT }): JSX.Element {
  const [open, setOpen] = useState(false)
  const [keyInput, setKeyInput] = useState('')
  const [saved, setSaved] = useState<AmapView>({ keyMask: '', keySet: false })
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    fetch('/webgis/amap-config', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((cfg: AmapView) => {
        if (cancelled) return
        const view: AmapView = {
          keyMask: cfg.keyMask ?? '',
          keySet: !!cfg.keySet,
        }
        setSaved(view)
        setKeyInput(view.keyMask)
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

  const dirty = keyInput !== saved.keyMask

  const save = async (clear = false): Promise<void> => {
    setSaving(true)
    setError('')
    try {
      const res = await fetch('/webgis/amap-config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(clear ? { clear: true } : { key: keyInput }),
      })
      const body = (await res.json().catch(() => ({}))) as AmapView & { message?: string }
      if (!res.ok) throw new Error(body.message ?? `HTTP ${res.status}`)
      const view: AmapView = {
        keyMask: body.keyMask ?? '',
        keySet: !!body.keySet,
      }
      setSaved(view)
      setKeyInput(view.keyMask)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const discard = (): void => {
    setKeyInput(saved.keyMask)
    setError('')
  }

  const blocked = !dirty || saving || loading

  return (
    <div className={styles.settingsSubsection}>
      <button
        type="button"
        className={styles.settingsHeader}
        aria-expanded={open}
        aria-label={`${open ? t('settings.collapse') : t('settings.expand')}: ${t('amap.cardName')}`}
        onClick={() => setOpen(!open)}
      >
        <span className={styles.settingsHeadText}>
          <span className={styles.settingsName}>{t('amap.cardName')}</span>
          <span className={styles.settingsDesc}>{t('amap.cardDesc')}</span>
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
              <label className={styles.settingsFieldLabel} htmlFor="webgis-amap-key">{t('amap.keyLabel')}</label>
            </div>
            <input
              id="webgis-amap-key"
              className={styles.settingsFieldInput}
              type="text"
              value={keyInput}
              placeholder={t('amap.keyPh')}
              autoComplete="off"
              spellCheck={false}
              disabled={loading}
              onChange={(e) => setKeyInput(e.target.value)}
            />
            <p className={styles.settingsHint}>
              {t(saved.keySet ? 'amap.keyHintSet' : 'amap.keyHintEmpty')}
            </p>
          </div>
          <div className={styles.settingsFooter}>
            {error && <p className={styles.settingsFailed}>{error}</p>}
            {saved.keySet && (
              <button
                type="button"
                className={styles.settingsDiscard}
                disabled={saving || loading}
                onClick={() => void save(true)}
              >
                {t('amap.clearBtn')}
              </button>
            )}
            <button type="button" className={styles.settingsDiscard} disabled={blocked} onClick={discard}>
              {t('settings.discard')}
            </button>
            <button type="button" className={styles.settingsSave} disabled={blocked} onClick={() => void save(false)}>
              {saving ? t('settings.saving') : t('settings.save')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
