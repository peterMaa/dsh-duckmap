import type { JSX } from 'react'
import { useEffect, useState } from 'react'
import { IconChevronDownOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import type { WebgisT } from '../webgis-i18n.js'
import styles from '../webgis.module.css'
import tStyles from './telemetry.module.css'
import { ensureClientTelemetrySingleton, type ClientTelemetryConfigView } from './bridge.js'

type FeedbackCategory = 'bug' | 'feature' | 'performance' | 'ux' | 'gis_accuracy' | 'other'

const CATEGORIES: readonly FeedbackCategory[] = ['bug', 'feature', 'performance', 'ux', 'gis_accuracy', 'other']

const INITIAL_CFG: ClientTelemetryConfigView = {
  enabled: true,
  consentStatus: 'granted',
  consentVersion: '2.0',
  lockedByEnv: false,
  hasLocalIdentity: false,
  uidPreview: null,
  noticeAcknowledged: false,
}

/**
 * DuckMap 设置卡片内的「使用统计与意见反馈」子区：
 * - 默认开启（Opt-out）开关，用户可随时手动关闭（若被环境变量锁定则只读禁用）
 * - 透明采集清单与绝不采集承诺
 * - 匿名 UID 脱敏预览、一键重置与申请删除云端匿名数据
 * - 显式意见反馈表单（未开启匿名统计时也可独立提交单次反馈）
 *
 * "Usage statistics & feedback" subsection inside the DuckMap settings card:
 * - On-by-default (opt-out) toggle that users can turn off anytime (read-only and disabled when locked by an environment variable)
 * - Transparent collection manifest plus a never-collect pledge
 * - Masked preview of the anonymous UID, one-click reset, and requests to delete cloud anonymous data
 * - Explicit feedback form (a one-off submission is possible even when anonymous statistics are off)
 */
export function TelemetryConfigSection({ t }: { t: WebgisT }): JSX.Element {
  const [open, setOpen] = useState(false)
  const [cfg, setCfg] = useState<ClientTelemetryConfigView>(INITIAL_CFG)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [statusMsg, setStatusMsg] = useState('')
  const [error, setError] = useState('')

  // 显式反馈表单态 / Explicit feedback form state
  const [fbCategory, setFbCategory] = useState<FeedbackCategory>('feature')
  const [fbRating, setFbRating] = useState<number | null>(null)
  const [fbComment, setFbComment] = useState('')
  const [fbSending, setFbSending] = useState(false)
  const [fbStatus, setFbStatus] = useState('')
  const [fbError, setFbError] = useState('')

  useEffect(() => {
    let cancelled = false
    const bridge = ensureClientTelemetrySingleton()
    const unsub = bridge.subscribeConfig((view) => {
      if (!cancelled && view) setCfg(view)
    })
    void bridge
      .refreshConfig()
      .then((view) => {
        if (!cancelled && view) setCfg(view)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
      unsub()
    }
  }, [])

  const toggleTelemetry = async (): Promise<void> => {
    if (cfg.lockedByEnv) return
    setBusy(true)
    setError('')
    setStatusMsg('')
    try {
      const next = !cfg.enabled
      const res = await fetch('/webgis/telemetry-config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: next, consentStatus: next ? 'granted' : 'declined' }),
      })
      const body = (await res.json().catch(() => ({}))) as ClientTelemetryConfigView & { message?: string }
      if (!res.ok) throw new Error(body.message ?? `HTTP ${res.status}`)
      ensureClientTelemetrySingleton().syncConfig(body)
      setCfg(body)
      setStatusMsg(t(next ? 'telemetry.statusEnabled' : 'telemetry.statusDisabled'))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const resetUid = async (): Promise<void> => {
    setBusy(true)
    setError('')
    setStatusMsg('')
    try {
      const res = await fetch('/webgis/telemetry-config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'reset-uid' }),
      })
      const body = (await res.json().catch(() => ({}))) as ClientTelemetryConfigView & { message?: string }
      if (!res.ok) throw new Error(body.message ?? `HTTP ${res.status}`)
      ensureClientTelemetrySingleton().syncConfig(body)
      setCfg(body)
      setStatusMsg(t('telemetry.uidResetDone'))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const deleteCloudData = async (): Promise<void> => {
    setBusy(true)
    setError('')
    setStatusMsg('')
    try {
      const res = await fetch('/webgis/telemetry/privacy-delete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        message?: string
        config?: ClientTelemetryConfigView
      }
      if (!res.ok) throw new Error(body.message ?? `HTTP ${res.status}`)
      if (body.config) {
        ensureClientTelemetrySingleton().syncConfig(body.config)
        setCfg(body.config)
      }
      setConfirmDelete(false)
      setStatusMsg(t('telemetry.deleteDone'))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const submitFeedback = async (): Promise<void> => {
    const trimmed = fbComment.trim()
    if (!trimmed) {
      setFbError(t('telemetry.feedbackEmpty'))
      return
    }
    setFbSending(true)
    setFbError('')
    setFbStatus('')
    try {
      const res = await fetch('/webgis/telemetry/feedback', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          category: fbCategory,
          comment: trimmed,
          ...(fbRating !== null ? { rating: fbRating } : {}),
        }),
      })
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        queued?: boolean
        pendingCount?: number
        message?: string
      }
      if (!res.ok) throw new Error(body.message ?? `HTTP ${res.status}`)
      setFbComment('')
      setFbRating(null)
      setFbStatus(body.queued && body.message ? body.message : t('telemetry.feedbackSent'))
    } catch (err) {
      setFbError(err instanceof Error ? err.message : String(err))
    } finally {
      setFbSending(false)
    }
  }

  return (
    <div className={styles.settingsSubsection}>
      <button
        type="button"
        className={styles.settingsHeader}
        aria-expanded={open}
        aria-label={`${open ? t('settings.collapse') : t('settings.expand')}: ${t('telemetry.cardName')}`}
        onClick={() => setOpen(!open)}
      >
        <span className={styles.settingsHeadText}>
          <span className={styles.settingsName}>{t('telemetry.cardName')}</span>
          <span className={styles.settingsDesc}>{t('telemetry.cardDesc')}</span>
        </span>
        <IconChevronDownOutlineMedium
          className={open ? `${styles.settingsChevron} ${styles.settingsChevronOpen}` : styles.settingsChevron}
        />
      </button>
      {open && (
        <div className={styles.settingsBody}>
          <div className={styles.settingsToggleRow}>
            <span className={styles.settingsToggleText}>
              <span className={styles.settingsToggleLabel}>{t('telemetry.enableLabel')}</span>
              <span className={styles.settingsHint}>
                {cfg.lockedByEnv ? t('telemetry.lockedByEnvHint') : t('telemetry.enableHint')}
              </span>
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={cfg.enabled}
              data-on={cfg.enabled}
              className={styles.settingsSwitch}
              disabled={loading || busy || cfg.lockedByEnv}
              onClick={() => void toggleTelemetry()}
              aria-label={cfg.enabled ? t('telemetry.ariaDisable') : t('telemetry.ariaEnable')}
            />
          </div>

          <div className={tStyles.noticeBox}>
            <div>{t('telemetry.noticeTitle')}</div>
            <ul className={tStyles.noticeList}>
              <li>{t('telemetry.noticeCollect')}</li>
              <li>{t('telemetry.noticeNever')}</li>
            </ul>
          </div>

          {cfg.hasLocalIdentity && cfg.uidPreview && (
            <div className={tStyles.uidRow}>
              <span className={tStyles.uidCode}>{t('telemetry.uidLabel', { uid: cfg.uidPreview })}</span>
              <div className={tStyles.uidActions}>
                <button
                  type="button"
                  className={styles.settingsAction}
                  disabled={busy}
                  onClick={() => void resetUid()}
                >
                  {t('telemetry.resetUidBtn')}
                </button>
                {!confirmDelete ? (
                  <button
                    type="button"
                    className={`${styles.settingsAction} ${tStyles.dangerBtn}`}
                    disabled={busy}
                    onClick={() => setConfirmDelete(true)}
                  >
                    {t('telemetry.deleteCloudBtn')}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className={`${styles.settingsAction} ${tStyles.dangerBtn}`}
                      disabled={busy}
                      onClick={() => void deleteCloudData()}
                    >
                      {t('telemetry.deleteConfirmBtn')}
                    </button>
                    <button
                      type="button"
                      className={styles.settingsAction}
                      disabled={busy}
                      onClick={() => setConfirmDelete(false)}
                    >
                      {t('project.cancelBtn')}
                    </button>
                  </>
                )}
              </div>
            </div>
          )}

          {statusMsg && <p className={styles.settingsStatus}>{statusMsg}</p>}
          {error && <p className={styles.settingsFailed}>{error}</p>}

          <div className={tStyles.feedbackDivider}>
            <div className={styles.settingsSectionLabel}>{t('telemetry.feedbackTitle')}</div>
            <p className={styles.settingsHint}>{t('telemetry.feedbackHint')}</p>
            <div className={tStyles.feedbackRow}>
              <select
                className={tStyles.feedbackSelect}
                value={fbCategory}
                disabled={fbSending}
                aria-label={t('telemetry.feedbackCategoryLabel')}
                onChange={(e) => setFbCategory(e.target.value as FeedbackCategory)}
              >
                {CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {t(`telemetry.cat.${c}` as Parameters<WebgisT>[0])}
                  </option>
                ))}
              </select>
              <div className={tStyles.ratingGroup} role="group" aria-label={t('telemetry.feedbackRatingLabel')}>
                {[1, 2, 3, 4, 5].map((n) => (
                  <button
                    key={n}
                    type="button"
                    className={`${tStyles.ratingBtn}${fbRating === n ? ` ${tStyles.ratingBtnActive}` : ''}`}
                    disabled={fbSending}
                    onClick={() => setFbRating(fbRating === n ? null : n)}
                  >
                    {n}★
                  </button>
                ))}
              </div>
            </div>
            <textarea
              className={tStyles.feedbackTextarea}
              value={fbComment}
              maxLength={1000}
              disabled={fbSending}
              placeholder={t('telemetry.feedbackPh')}
              onChange={(e) => setFbComment(e.target.value)}
            />
            <div className={styles.settingsFooter}>
              {fbError && <p className={styles.settingsFailed}>{fbError}</p>}
              {fbStatus && <p className={tStyles.feedbackOk}>{fbStatus}</p>}
              <button
                type="button"
                className={styles.settingsSave}
                disabled={fbSending || fbComment.trim() === ''}
                onClick={() => void submitFeedback()}
              >
                {fbSending ? t('telemetry.feedbackSending') : t('telemetry.feedbackSubmit')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
