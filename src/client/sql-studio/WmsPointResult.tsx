/**
 * WMS GetFeatureInfo 点查结果浮层（仅纯文本/JSON 属性展示；HTML 已由服务端净化）。
 * Floating WMS point-query result panel (attributes only; HTML sanitized server-side).
 */
import type { JSX } from 'react'
import type { StudioT, WmsQueryResponse } from './types.js'
import { formatCell } from './sql-utils.js'
import styles from './sql-studio.module.css'

export interface WmsPointResultProps {
  result: WmsQueryResponse | null
  loading: boolean
  error: string | null
  serviceName?: string
  t: StudioT
  onClose: () => void
}

function propText(v: unknown): string {
  if (v === null || v === undefined) return '—'
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return formatCell(v)
  if (Array.isArray(v) || typeof v === 'object') {
    // 兼容嵌套结构的安全文本展示
    return formatCell(v as never)
  }
  return String(v)
}

export function WmsPointResult({ result, loading, error, serviceName, t, onClose }: WmsPointResultProps): JSX.Element {
  return (
    <div className={styles.wmsResult} data-studio-wms-result="">
      <div className={styles.wmsResultHeader}>
        <span>
          {t('studio.wmsResultTitle')}
          {serviceName ? ` · ${serviceName}` : ''}
        </span>
        <span className={styles.statusSpacer} />
        <button type="button" className={styles.modalClose} onClick={onClose} aria-label={t('studio.close')}>
          ×
        </button>
      </div>
      <div className={styles.wmsResultBody}>
        {loading && <div className={styles.modalHint}>{t('studio.loading')}</div>}
        {error && <div className={styles.modalError}>{error}</div>}
        {!loading && !error && result && (
          <>
            {result.wasHtml && <div className={styles.modalHint}>{t('studio.wmsSanitizedHtml')}</div>}
            {result.kind === 'json' ? (
              result.features && result.features.length > 0 ? (
                result.features.map((f, i) => (
                  <div key={i} className={styles.wmsFeatureCard}>
                    <div className={styles.wmsFeatureProps}>
                      {Object.entries(f.properties ?? {}).map(([k, v]) => (
                        <div key={k} style={{ display: 'contents' }}>
                          <span className={styles.wmsFeatureKey} title={k}>
                            {k}
                          </span>
                          <span className={styles.wmsFeatureVal}>{propText(v)}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                ))
              ) : (
                <div className={styles.modalHint}>{t('studio.wmsNoResult')}</div>
              )
            ) : (
              <pre className={styles.wmsPre}>{result.text || t('studio.wmsNoResult')}</pre>
            )}
            {result.truncated && <div className={styles.modalHint}>{t('studio.wmsTruncated')}</div>}
          </>
        )}
        {!loading && !error && !result && <div className={styles.modalHint}>{t('studio.wmsNoResult')}</div>}
      </div>
    </div>
  )
}
