/**
 * 概览面板：SUMMARIZE 12 列可视化摘要 + 分布条（含前端兜底统计）。
 * Overview panel: SUMMARIZE 12-column visual summary + distribution bars with client fallback.
 */
import type { JSX } from 'react'
import { useMemo } from 'react'
import type { StudioJsonValue, StudioProfileResponse, StudioQueryColumn, StudioT } from './types.js'
import { formatCell, summarizeRows } from './sql-utils.js'
import styles from './sql-studio.module.css'

export interface OverviewPanelProps {
  columns: StudioQueryColumn[]
  rows: StudioJsonValue[][]
  profile: StudioProfileResponse | null
  profileLoading: boolean
  profileError: string | null
  onRefreshProfile: () => void
  t: StudioT
}

interface DisplayRow {
  columnName: string
  columnType: string
  count: string
  nullPct: number | null
  unique: string
  min: string
  max: string
  avg: string
  std: string
  q25: string
  q50: string
  q75: string
  numeric: boolean
  histogram: Array<{ from: number; to: number; count: number }>
  topValues: Array<{ value: string; count: number }>
}

function sc(v: StudioJsonValue | undefined): string {
  if (v === null || v === undefined) return '—'
  const s = formatCell(v)
  return s === '' ? '—' : s
}

function numOf(v: number | string | null | undefined): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  return null
}

export function OverviewPanel({
  columns,
  rows,
  profile,
  profileLoading,
  profileError,
  onRefreshProfile,
  t,
}: OverviewPanelProps): JSX.Element {
  const local = useMemo(() => summarizeRows(columns, rows, 12), [columns, rows])

  const localDisplay: DisplayRow[] = useMemo(
    () =>
      local.map((s) => ({
        columnName: s.name,
        columnType: s.type,
        count: String(s.nonNull),
        nullPct: s.nullPct,
        unique: String(s.distinct) + (s.distinct >= 5000 ? '+' : ''),
        min: s.min === null ? '—' : formatCell(s.min),
        max: s.max === null ? '—' : formatCell(s.max),
        avg: s.avg === null ? '—' : formatCell(Number(s.avg.toFixed(4))),
        std: '—',
        q25: '—',
        q50: '—',
        q75: '—',
        numeric: s.numeric,
        histogram: s.histogram,
        topValues: s.topValues,
      })),
    [local],
  )

  const display: DisplayRow[] = useMemo(() => {
    if (!profile || profile.columns.length === 0) return localDisplay
    return profile.columns.map((p) => {
      const idx = local.findIndex((s) => s.name === p.columnName)
      const src = idx >= 0 ? local[idx]! : null
      const numeric = /INT|DECIMAL|NUMERIC|DOUBLE|FLOAT|HUGEINT|REAL|BIGINT/i.test(p.columnType)
      return {
        columnName: p.columnName,
        columnType: p.columnType,
        count: p.count === null || p.count === undefined ? '—' : formatCell(p.count),
        nullPct: numOf(p.nullPercentage),
        unique: p.approxUnique === null || p.approxUnique === undefined ? '—' : formatCell(p.approxUnique),
        min: sc(p.min),
        max: sc(p.max),
        avg: sc(p.avg),
        std: sc(p.std),
        q25: sc(p.q25),
        q50: sc(p.q50),
        q75: sc(p.q75),
        numeric,
        histogram: src?.histogram ?? [],
        topValues: src?.topValues ?? [],
      }
    })
  }, [profile, local, localDisplay])

  const usedProfile = Boolean(profile && profile.columns.length > 0)

  if (rows.length === 0 && !usedProfile) {
    return (
      <div className={styles.overviewPanel}>
        <div className={styles.overviewEmpty}>{t('studio.overviewEmpty')}</div>
      </div>
    )
  }

  return (
    <div className={styles.overviewPanel}>
      <div className={styles.resultToolbar}>
        <span className={styles.resultSummary}>
          {usedProfile
            ? t('studio.overviewSourceSummarize').replace('{n}', String(display.length))
            : t('studio.overviewSourceLocal').replace('{n}', String(display.length))}
        </span>
        <span className={styles.statusSpacer} />
        <button type="button" className={styles.miniBtn} onClick={onRefreshProfile} disabled={profileLoading}>
          {profileLoading ? t('studio.profiling') : t('studio.overviewRefresh')}
        </button>
      </div>
      {profileError && !usedProfile && (
        <div className={styles.modalHint}>
          {t('studio.overviewProfileFailed').replace('{msg}', profileError)}
        </div>
      )}
      <table className={styles.overviewTable} data-studio-overview="">
        <thead>
          <tr>
            <th>{t('studio.ovColumn')}</th>
            <th>{t('studio.ovType')}</th>
            <th>{t('studio.ovCount')}</th>
            <th>{t('studio.ovNullPct')}</th>
            <th>{t('studio.ovUnique')}</th>
            <th>{t('studio.ovMin')}</th>
            <th>{t('studio.ovMax')}</th>
            <th>{t('studio.ovAvg')}</th>
            <th>{t('studio.ovStd')}</th>
            <th>{t('studio.ovQ25')}</th>
            <th>{t('studio.ovQ50')}</th>
            <th>{t('studio.ovQ75')}</th>
            <th>{t('studio.ovDist')}</th>
          </tr>
        </thead>
        <tbody>
          {display.map((r) => {
            const nullPct = r.nullPct === null ? 0 : Math.max(0, Math.min(100, r.nullPct))
            const maxHist = Math.max(1, ...r.histogram.map((h) => h.count))
            const maxTop = Math.max(1, ...r.topValues.map((h) => h.count))
            return (
              <tr key={r.columnName}>
                <td className={styles.overviewColName}>{r.columnName}</td>
                <td className={styles.overviewType}>{r.columnType}</td>
                <td>{r.count}</td>
                <td>
                  <div className={styles.overviewBar} title={r.nullPct === null ? '—' : `${nullPct.toFixed(1)}%`}>
                    <div className={styles.overviewBarTrack}>
                      <div
                        className={styles.overviewBarFill}
                        style={{ width: `${nullPct}%`, background: nullPct > 50 ? '#dc2626' : nullPct > 0 ? '#f59e0b' : 'var(--st-border-strong, #e2e8f0)' }}
                      />
                    </div>
                    <span>{r.nullPct === null ? '—' : `${nullPct.toFixed(1)}%`}</span>
                  </div>
                </td>
                <td>{r.unique}</td>
                <td title={r.min}>{r.min}</td>
                <td title={r.max}>{r.max}</td>
                <td title={r.avg}>{r.avg}</td>
                <td title={r.std}>{r.std}</td>
                <td title={r.q25}>{r.q25}</td>
                <td title={r.q50}>{r.q50}</td>
                <td title={r.q75}>{r.q75}</td>
                <td>
                  {r.numeric && r.histogram.length > 0 ? (
                    <div className={styles.overviewHist} title={`${r.histogram[0]?.from} ~ ${r.histogram[r.histogram.length - 1]?.to}`}>
                      {r.histogram.map((h, i) => (
                        <div
                          key={i}
                          className={styles.overviewHistBar}
                          style={{ height: `${Math.max(2, (h.count / maxHist) * 24)}px` }}
                          title={`${Number(h.from.toFixed(4))} ~ ${Number(h.to.toFixed(4))}: ${h.count}`}
                        />
                      ))}
                    </div>
                  ) : r.topValues.length > 0 ? (
                    <div>
                      {r.topValues.slice(0, 3).map((tv, i) => (
                        <div key={i} className={styles.overviewDistRow} title={`${tv.value}: ${tv.count}`}>
                          <span className={styles.overviewDistLabel}>{tv.value === '' ? t('studio.nullValue') : tv.value}</span>
                          <div className={styles.overviewDistTrack}>
                            <div className={styles.overviewDistFill} style={{ width: `${(tv.count / maxTop) * 100}%` }} />
                          </div>
                          <span>{tv.count}</span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    '—'
                  )}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
