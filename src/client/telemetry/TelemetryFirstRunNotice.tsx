import type { JSX } from 'react'
import { useEffect, useState } from 'react'
import type { WebgisT } from '../webgis-i18n.js'
import tStyles from './telemetry.module.css'
import { ensureClientTelemetrySingleton, type ClientTelemetryConfigView } from './bridge.js'

/**
 * 首次进入 Web 地图窗口时的一次性非模态提示：
 * - 仅在遥测处于默认开启状态（未被环境变量锁定、未被用户显式关闭）且尚未确认本版本提示时出现；
 * - 说明仅最小化采集工具调用成功率等匿名指标用于完善和迭代产品，可在设置中手动关闭；
 * - 点击「知道了」后落盘 noticeAcknowledgedVersion，之后不再重复提示。
 *
 * One-time, non-modal notice shown on first entry into the Web Map window:
 * - Appears only while telemetry is on by default (not env-locked, not explicitly disabled) and the current notice version has not been acknowledged;
 * - Explains that only minimal anonymous metrics such as tool-call success rates are collected to improve and iterate the product, and that it can be turned off in settings;
 * - Clicking "Got it" persists noticeAcknowledgedVersion so the notice never appears again.
 */
export function TelemetryFirstRunNotice({ t }: { t: WebgisT }): JSX.Element | null {
  const [visible, setVisible] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let cancelled = false
    const bridge = ensureClientTelemetrySingleton()
    const applyView = (view: ClientTelemetryConfigView | null): void => {
      if (cancelled || !view) return
      setVisible(!view.lockedByEnv && view.consentStatus !== 'declined' && !view.noticeAcknowledged)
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

  const acknowledge = async (): Promise<void> => {
    setBusy(true)
    try {
      const res = await fetch('/webgis/telemetry-config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'ack-notice' }),
      })
      if (res.ok) {
        const view = (await res.json()) as ClientTelemetryConfigView
        ensureClientTelemetrySingleton().syncConfig(view)
      }
    } catch {
      // 失败不阻塞：下次进入 Web 地图窗口会再次提示 / Failure is non-blocking: the notice will reappear next time the Web Map window opens
    } finally {
      setBusy(false)
      setVisible(false)
    }
  }

  return (
    <aside
      className={tStyles.firstRunNotice}
      role="status"
      aria-live="polite"
      aria-label={t('telemetry.firstRunTitle')}
    >
      <div className={tStyles.firstRunTitle}>{t('telemetry.firstRunTitle')}</div>
      <p className={tStyles.firstRunDesc}>{t('telemetry.firstRunDesc')}</p>
      <div className={tStyles.firstRunActions}>
        <button
          type="button"
          className={tStyles.firstRunBtn}
          disabled={busy}
          onClick={() => void acknowledge()}
        >
          {t('telemetry.firstRunOk')}
        </button>
      </div>
    </aside>
  )
}
