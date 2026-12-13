import type { JSX } from 'react'
import { useEffect, useState } from 'react'
import type { WebgisT } from '../webgis-i18n.js'
import tStyles from './telemetry.module.css'
import { ensureClientTelemetrySingleton, type ClientTelemetryConfigView } from './bridge.js'

/**
 * 首次进入 GIS 模式时的一次性非模态授权轻提示条：
 * - 仅当 `consentStatus === 'unset'` 且 `!lockedByEnv` 时出现；
 * - 用户点击「同意开启」或「暂不开启」后立即持久化落盘，永不重复打扰。
 *
 * One-time, non-modal consent banner shown on first entry into GIS mode:
 * - Appears only when `consentStatus === 'unset'` and `!lockedByEnv`;
 * - Clicking "Enable" or "Not now" persists the choice immediately so the banner never appears again.
 */
export function TelemetryConsentBanner({ t }: { t: WebgisT }): JSX.Element | null {
  const [visible, setVisible] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let cancelled = false
    const bridge = ensureClientTelemetrySingleton()
    const applyView = (view: ClientTelemetryConfigView | null): void => {
      if (cancelled || !view) return
      setVisible(view.consentStatus === 'unset' && !view.lockedByEnv)
    }
    applyView(bridge.getConfig())
    const unsub = bridge.subscribeConfig(applyView)
    void bridge.refreshConfig().then(applyView)
    return () => {
      cancelled = true
      unsub()
    }
  }, [])

  if (!visible) return null

  const decide = async (granted: boolean): Promise<void> => {
    setBusy(true)
    try {
      const res = await fetch('/webgis/telemetry-config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          enabled: granted,
          consentStatus: granted ? 'granted' : 'declined',
        }),
      })
      if (res.ok) {
        const view = (await res.json()) as ClientTelemetryConfigView
        ensureClientTelemetrySingleton().syncConfig(view)
      }
      setVisible(false)
    } catch {
      setVisible(false)
    } finally {
      setBusy(false)
    }
  }

  return (
    <aside className={tStyles.consentBanner} role="region" aria-label={t('telemetry.bannerTitle')}>
      <div className={tStyles.consentTitle}>{t('telemetry.bannerTitle')}</div>
      <p className={tStyles.consentDesc}>{t('telemetry.bannerDesc')}</p>
      <div className={tStyles.consentActions}>
        <button
          type="button"
          className={tStyles.consentBtnGhost}
          disabled={busy}
          onClick={() => void decide(false)}
        >
          {t('telemetry.bannerDecline')}
        </button>
        <button
          type="button"
          className={tStyles.consentBtnPrimary}
          disabled={busy}
          onClick={() => void decide(true)}
        >
          {t('telemetry.bannerAccept')}
        </button>
      </div>
    </aside>
  )
}
