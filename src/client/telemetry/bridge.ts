/**
 * Browser / Electron Renderer 侧超轻埋点桥接单例（驻留主 shell bundle `lib/client.js`）。
 *
 * 关键架构约束（防 tsdown 多 chunk 分包绕过 Kill Switch）：
 * - `lib/client.js` 与懒 chunk `assets/{gis,deck,draw,export}.js` 是独立打包的 5 个 bundle；
 * - 懒 chunk 严禁 value-import 本文件，统一经 `globalThis.__dshDuckmapTelemetry` 读取由 shell 注册的唯一实例；
 * - 即使旧副本误发，Host `/webgis/telemetry/ingest` 也会在 `enabled===false` 时静默丢弃双重兜底。
 *
 * Browser / Electron Renderer-side ultra-light telemetry bridge singleton (resident in the main shell bundle `lib/client.js`).
 *
 * Key architectural constraint (prevents tsdown multi-chunk splitting from bypassing the Kill Switch):
 * - `lib/client.js` and the lazy chunks `assets/{gis,deck,draw,export}.js` are five independently bundled artifacts;
 * - Lazy chunks must never value-import this file; they read the single instance registered by the shell through `globalThis.__dshDuckmapTelemetry`;
 * - Even if a stale copy reports, the host `/webgis/telemetry/ingest` route silently drops events when `enabled===false` as a second safeguard.
 */

export type ClientEventType =
  | 'lifecycle'
  | 'session'
  | 'tool'
  | 'map'
  | 'export'
  | 'project'
  | 'error'
  | 'ui'

export type ClientEventStatus = 'ok' | 'error' | 'canceled'
export type ClientFlatValue = string | number | boolean | null

export interface ClientTelemetryConfigView {
  enabled: boolean
  consentStatus: 'unset' | 'granted' | 'declined'
  consentVersion: string
  lockedByEnv: boolean
  hasLocalIdentity: boolean
  uidPreview: string | null
  noticeAcknowledged: boolean
}

export interface ClientTrackInput {
  type: ClientEventType
  name: string
  sessionId?: string
  status?: ClientEventStatus
  errorCode?: string | null
  durationMs?: number | null
  properties?: Record<string, ClientFlatValue>
}

interface QueuedClientEvent extends ClientTrackInput {
  clientTs: number
}

export interface ClientTelemetryBridge {
  isEnabled(): boolean
  getConfig(): ClientTelemetryConfigView | null
  refreshConfig(): Promise<ClientTelemetryConfigView | null>
  syncConfig(view: ClientTelemetryConfigView): void
  syncEnabled(enabled: boolean): void
  subscribeConfig(fn: (view: ClientTelemetryConfigView | null) => void): () => void
  track(input: ClientTrackInput): void
  flushBeacon(): void
  dispose(): void
}

const SINGLETON_KEY = '__dshDuckmapTelemetry' as const
const MAX_CLIENT_BUFFER = 50
const CLIENT_FLUSH_BATCH = 10
const CLIENT_FLUSH_INTERVAL_MS = 10_000

function detectClientRuntime(): 'electron' | 'web' {
  try {
    if (typeof navigator !== 'undefined' && /\bElectron\//i.test(navigator.userAgent || '')) {
      return 'electron'
    }
  } catch {
    // ignore
  }
  return 'web'
}

function detectClientLocale(): string {
  try {
    if (typeof document !== 'undefined' && document.documentElement?.lang) {
      return document.documentElement.lang.slice(0, 16)
    }
    if (typeof navigator !== 'undefined' && navigator.language) {
      return navigator.language.slice(0, 16)
    }
  } catch {
    // ignore
  }
  return 'unknown'
}

class ClientTelemetryBridgeImpl implements ClientTelemetryBridge {
  private enabled = false
  private config: ClientTelemetryConfigView | null = null
  private buffer: QueuedClientEvent[] = []
  private timer: ReturnType<typeof setInterval> | null = null
  private disposed = false
  private readonly listeners = new Set<(view: ClientTelemetryConfigView | null) => void>()
  private readonly runtime: 'electron' | 'web' = detectClientRuntime()
  private cleanupLifecycle: (() => void) | null = null

  constructor() {
    this.bindPageLifecycle()
  }

  isEnabled(): boolean {
    return !this.disposed && this.enabled
  }

  getConfig(): ClientTelemetryConfigView | null {
    return this.config
  }

  subscribeConfig(fn: (view: ClientTelemetryConfigView | null) => void): () => void {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  async refreshConfig(): Promise<ClientTelemetryConfigView | null> {
    if (this.disposed) return null
    try {
      const q = new URLSearchParams({
        runtime: this.runtime,
        locale: detectClientLocale(),
      })
      const res = await fetch(`/webgis/telemetry-config?${q.toString()}`, { cache: 'no-store' })
      if (!res.ok) return this.config
      const view = (await res.json()) as ClientTelemetryConfigView
      this.syncConfig(view)
      return view
    } catch {
      return this.config
    }
  }

  syncConfig(view: ClientTelemetryConfigView): void {
    this.config = view
    this.syncEnabled(view.enabled === true && !view.lockedByEnv)
    for (const fn of this.listeners) {
      try {
        fn(this.config)
      } catch {
        // Fail-Open
      }
    }
  }

  syncEnabled(enabled: boolean): void {
    this.enabled = enabled
    if (!enabled) {
      // Kill Switch 前端侧同步清队列并停定时器 / Kill switch: clear the client queue and stop the timer immediately
      this.buffer = []
      this.stopTimer()
      return
    }
    this.startTimer()
  }

  track(input: ClientTrackInput): void {
    if (!this.isEnabled()) return
    try {
      if (this.buffer.length >= MAX_CLIENT_BUFFER) {
        this.buffer.shift()
      }
      this.buffer.push({
        ...input,
        clientTs: Date.now(),
      })
      if (this.buffer.length >= CLIENT_FLUSH_BATCH) {
        void this.flushFetch()
      }
    } catch {
      // Fail-Open
    }
  }

  flushBeacon(): void {
    if (!this.isEnabled() || this.buffer.length === 0) return
    const events = this.buffer.splice(0, this.buffer.length)
    const body = JSON.stringify({
      runtime: this.runtime,
      locale: detectClientLocale(),
      events,
    })
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        const blob = new Blob([body], { type: 'application/json' })
        if (navigator.sendBeacon('/webgis/telemetry/ingest', blob)) return
      }
    } catch {
      // 回落 keepalive fetch / Fall back to a keepalive fetch
    }
    try {
      void fetch('/webgis/telemetry/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        keepalive: true,
      }).catch(() => {})
    } catch {
      // Fail-Open
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.flushBeacon()
    this.disposed = true
    this.enabled = false
    this.buffer = []
    this.stopTimer()
    this.cleanupLifecycle?.()
    this.cleanupLifecycle = null
    this.listeners.clear()
  }

  private async flushFetch(): Promise<void> {
    if (!this.isEnabled() || this.buffer.length === 0) return
    const events = this.buffer.splice(0, this.buffer.length)
    try {
      await fetch('/webgis/telemetry/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          runtime: this.runtime,
          locale: detectClientLocale(),
          events,
        }),
      })
    } catch {
      // 前端为本机回环传输，失败直接静默忽略不堆积浏览器内存 / Client-to-loopback transport; silently ignore failures instead of buffering in browser memory
    }
  }

  private startTimer(): void {
    if (this.timer || this.disposed) return
    this.timer = setInterval(() => {
      void this.flushFetch()
    }, CLIENT_FLUSH_INTERVAL_MS)
  }

  private stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  private bindPageLifecycle(): void {
    if (typeof window === 'undefined' || typeof document === 'undefined') return
    const onVisChange = (): void => {
      if (document.visibilityState === 'hidden') this.flushBeacon()
    }
    const onHide = (): void => {
      this.flushBeacon()
    }
    document.addEventListener('visibilitychange', onVisChange)
    window.addEventListener('pagehide', onHide)
    window.addEventListener('beforeunload', onHide)
    this.cleanupLifecycle = () => {
      document.removeEventListener('visibilitychange', onVisChange)
      window.removeEventListener('pagehide', onHide)
      window.removeEventListener('beforeunload', onHide)
    }
  }
}

/** 由主 shell 初始化并挂载全局唯一单例（确保所有 chunk 共享同一状态与 Kill Switch）。 / Initialize and install the single global singleton from the main shell (so every chunk shares the same state and Kill Switch). */
export function ensureClientTelemetrySingleton(): ClientTelemetryBridge {
  const g = globalThis as Record<string, unknown>
  const existing = g[SINGLETON_KEY] as ClientTelemetryBridge | undefined
  if (existing) return existing
  const created = new ClientTelemetryBridgeImpl()
  g[SINGLETON_KEY] = created
  return created
}

/** 读取全局唯一桥接实例（未初始化时返回 undefined）。 / Read the single global bridge instance (returns undefined before initialization). */
export function getClientTelemetry(): ClientTelemetryBridge | undefined {
  return (globalThis as Record<string, unknown>)[SINGLETON_KEY] as ClientTelemetryBridge | undefined
}
