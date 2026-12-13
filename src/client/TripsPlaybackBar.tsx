import type { JSX } from 'react'
import type { TripsPlaybackSnapshot } from './deck/controller.js'
import type { WebgisT } from './webgis-i18n.js'
import styles from './webgis.module.css'

const SPEED_STEPS = [0.5, 1, 2, 5, 10] as const
const TRAIL_PRESETS: Array<{ value: number; key: 'trips.trailShort' | 'trips.trailMed' | 'trips.trailLong' }> = [
  { value: 0.08, key: 'trips.trailShort' },
  { value: 0.15, key: 'trips.trailMed' },
  { value: 0.30, key: 'trips.trailLong' },
]

export interface TripsPlaybackBarProps {
  snapshot: TripsPlaybackSnapshot
  bottomOffsetPx?: number
  compact?: boolean
  t: WebgisT
  onTogglePlay: () => void
  onSeek: (progress: number) => void
  onCycleSpeed: (nextSpeed: number) => void
  onCycleTrail: (nextFraction: number) => void
  onToggleBasePath: () => void
  onToggleLoop: () => void
}

/**
 * 轨迹动画（TripsLayer）底部毛玻璃播放控制条（macOS 原生胶囊风格）。
 * 仅在当前存在可见 trips 图层时展示；自动避让 SelectionBottomDrawer，窄屏自动精简。
 * Frosted-glass bottom playback control bar (macOS native pill style) for TripsLayer trajectory animation.
 * Shown only when a visible trips layer exists; automatically dodges SelectionBottomDrawer and compacts on narrow screens.
 */
export function TripsPlaybackBar({
  snapshot,
  bottomOffsetPx = 44,
  compact = false,
  t,
  onTogglePlay,
  onSeek,
  onCycleSpeed,
  onCycleTrail,
  onToggleBasePath,
  onToggleLoop,
}: TripsPlaybackBarProps): JSX.Element | null {
  if (!snapshot.active) return null

  const nextSpeed = (): number => {
    const idx = SPEED_STEPS.findIndex((s) => Math.abs(s - snapshot.speedMultiplier) < 0.01)
    return SPEED_STEPS[(idx + 1) % SPEED_STEPS.length]!
  }

  const currentTrailIdx = TRAIL_PRESETS.reduce((best, item, idx) => (
    Math.abs(item.value - snapshot.trailFraction) < Math.abs(TRAIL_PRESETS[best]!.value - snapshot.trailFraction) ? idx : best
  ), 1)
  const nextTrail = TRAIL_PRESETS[(currentTrailIdx + 1) % TRAIL_PRESETS.length]!
  const currentTrailLabel = t(TRAIL_PRESETS[currentTrailIdx]!.key)

  const sliderVal = Math.round(Math.max(0, Math.min(1, snapshot.progress)) * 1000)

  return (
    <div
      className={`${styles.tripsBar}${compact ? ` ${styles.tripsBarCompact}` : ''}`}
      style={{ bottom: bottomOffsetPx }}
      role="region"
      aria-label={t('trips.barLabel')}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        className={`${styles.tripsIconBtn} ${styles.tripsPlayBtn}`}
        onClick={onTogglePlay}
        title={snapshot.playing ? t('trips.pause') : t('trips.play')}
        aria-label={snapshot.playing ? t('trips.pause') : t('trips.play')}
      >
        {snapshot.playing ? (
          <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
            <rect x="3.5" y="2.5" width="3.2" height="11" rx="1" />
            <rect x="9.3" y="2.5" width="3.2" height="11" rx="1" />
          </svg>
        ) : (
          <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
            <path d="M4.2 2.6a.9.9 0 0 1 1.35-.77l8.2 5.4a.9.9 0 0 1 0 1.54l-8.2 5.4A.9.9 0 0 1 4.2 13.4V2.6Z" />
          </svg>
        )}
      </button>

      <span className={styles.tripsTimeReadout} title={t('trips.currentTime')}>
        {snapshot.timeLabel}
      </span>

      <input
        type="range"
        className={styles.tripsScrubber}
        min={0}
        max={1000}
        value={sliderVal}
        onChange={(e) => onSeek(Number(e.target.value) / 1000)}
        aria-label={t('trips.scrubber')}
      />

      <button
        type="button"
        className={styles.tripsChipBtn}
        onClick={() => onCycleSpeed(nextSpeed())}
        title={t('trips.speedTip')}
      >
        {snapshot.speedMultiplier}×
      </button>

      {!compact && (
        <button
          type="button"
          className={styles.tripsChipBtn}
          onClick={() => onCycleTrail(nextTrail.value)}
          title={t('trips.trailTip')}
        >
          {t('trips.trailPrefix')} {currentTrailLabel}
        </button>
      )}

      <button
        type="button"
        className={`${styles.tripsChipBtn}${snapshot.showBasePath ? ` ${styles.tripsChipActive}` : ''}`}
        onClick={onToggleBasePath}
        aria-pressed={snapshot.showBasePath}
        title={t('trips.basePathTip')}
      >
        {t('trips.basePath')}
      </button>

      {!compact && (
        <button
          type="button"
          className={`${styles.tripsIconBtn}${snapshot.loop ? ` ${styles.tripsChipActive}` : ''}`}
          onClick={onToggleLoop}
          aria-pressed={snapshot.loop}
          title={snapshot.loop ? t('trips.loopOn') : t('trips.loopOff')}
          aria-label={snapshot.loop ? t('trips.loopOn') : t('trips.loopOff')}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M17 2l4 4-4 4" />
            <path d="M3 11V9a4 4 0 0 1 4-4h14" />
            <path d="M7 22l-4-4 4-4" />
            <path d="M21 13v2a4 4 0 0 1-4 4H3" />
          </svg>
        </button>
      )}
    </div>
  )
}
