/**
 * 底部状态栏：DB 连接/实例、耗时、行数与截断、内存与活动查询。
 * Bottom status bar: DB connection/instance, elapsed, rows/truncation, memory and active query.
 */
import type { JSX } from 'react'
import type { StudioCatalog, StudioStatusResponse, StudioT } from './types.js'
import { formatBytes, formatDuration } from './sql-utils.js'
import styles from './sql-studio.module.css'

export interface StatusBarProps {
  status: StudioStatusResponse | null
  catalog: StudioCatalog | null
  running: boolean
  lastElapsedMs: number | null
  lastRows: number | null
  lastTruncated: boolean
  lastTruncatedReason?: 'maxRows' | 'byteLimit' | undefined
  t: StudioT
}

export function StatusBar({
  status,
  catalog,
  running,
  lastElapsedMs,
  lastRows,
  lastTruncated,
  lastTruncatedReason,
  t,
}: StatusBarProps): JSX.Element {
  const engine = status?.engine ?? catalog?.engine ?? null
  const connected = Boolean(engine)
  const busy = running || Boolean(status?.queryRunning)
  const memUsage = engine?.memoryUsage ?? catalog?.memory.stats.memoryUsage
  const memLimit = engine?.memoryLimit ?? catalog?.memory.stats.memoryLimit
  const mounts = status?.externalMountCount ?? catalog?.external.length ?? 0
  const services = status?.serviceCount ?? catalog?.services.length ?? 0

  return (
    <div className={styles.statusBar} data-studio-statusbar="">
      <span className={styles.statusItem} title={engine?.version ? `${t('studio.statusVersion')} ${engine.version}` : ''}>
        <span className={`${styles.statusDot} ${connected ? styles.statusDotOk : styles.statusDotErr}`} />
        {connected ? t('studio.connOk') : t('studio.connOff')}
        {engine?.version ? ` · DuckDB ${engine.version}` : ''}
      </span>
      {engine?.threads && (
        <span className={styles.statusItem}>
          {t('studio.statusThreads')} {engine.threads}
        </span>
      )}
      <span className={styles.statusItem}>
        {t('studio.statusMemory')} {memUsage ?? '—'}
        {memLimit ? ` / ${memLimit}` : ''}
      </span>
      <span className={styles.statusItem}>
        {t('studio.statusMounts')} {mounts}
      </span>
      <span className={styles.statusItem}>
        {t('studio.statusServices')} {services}
        {status?.mountedServiceCacheCount ? ` (${status.mountedServiceCacheCount})` : ''}
      </span>
      <span className={styles.statusSpacer} />
      {lastElapsedMs !== null && (
        <span className={styles.statusItem}>
          {t('studio.statusElapsed')} {formatDuration(lastElapsedMs)}
        </span>
      )}
      {lastRows !== null && (
        <span className={styles.statusItem}>
          {t('studio.statusRows')} {lastRows}
          {lastTruncated
            ? lastTruncatedReason === 'byteLimit'
              ? ` · ${t('studio.statusTruncatedBytes')}`
              : ` · ${t('studio.statusTruncatedRows')}`
            : ''}
        </span>
      )}
      <span className={styles.statusItem}>
        <span
          className={`${styles.statusDot} ${busy ? styles.statusDotBusy : styles.statusDotOk}`}
        />
        {busy ? t('studio.statusBusy') : t('studio.statusIdle')}
      </span>
    </div>
  )
}
