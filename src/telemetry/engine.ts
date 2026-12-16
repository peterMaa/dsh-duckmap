/**
 * TelemetryEngine：Host 侧核心编排引擎（默认开启 Opt-out + 即时 Kill Switch + 惰性身份 + Fail-Open）。
 *
 * 铁律：
 * 1. 默认开启（enabled=true，Opt-out）：新用户首次进入 Web 地图窗口提示一次，可在设置中随时关闭；仅环境变量锁定或用户显式关闭/拒绝时采集关闭（零网络请求、零定时器、零磁盘队列、零系统指纹探测）。
 * 2. 关闭开关（Instant Kill Switch）：内存置 false -> 中断在途请求 -> 清定时器 -> 清内存队列 -> 删除 WAL -> 原子落盘。
 * 3. 显式反馈独立通道：未开启自动遥测时也可提交单次显式反馈，且绝不改动 enabled/consentStatus，不触发自动事件上报。
 * 4. 所有公开 API 全部 Fail-Open，任何内部异常绝不抛出影响插件主流程。
 *
 * TelemetryEngine: host-side orchestration engine (on by default / opt-out + instant kill switch + lazy identity + fail-open).
 *
 * Hard rules:
 * 1. On by default (enabled=true, opt-out): new users get a one-time notice on first entry into the Web Map window and can turn it off anytime in settings; collection stops (no network requests, timers, on-disk queues or system fingerprint probes) only when env-locked or explicitly disabled/declined.
 * 2. Instant kill switch: memory flag false -> abort in-flight requests -> clear timers -> clear in-memory queue -> delete WAL -> atomic persist.
 * 3. Explicit feedback has its own channel: one-off feedback works without auto telemetry and never changes enabled/consentStatus or fires automatic events.
 * 4. Every public API is fail-open; internal errors never escape and never break the host plugin flow.
 */
import type { ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_TELEMETRY_CONFIG_FILE,
  DEFAULT_TELEMETRY_FEEDBACK_WAL_FILE,
  DEFAULT_TELEMETRY_WAL_FILE,
  defaultStoredConfig,
  isTelemetryLockedByEnv,
  readTelemetryConfig,
  resolveTelemetryEndpoint,
  writeTelemetryConfig,
} from './config-store.js'
import { TelemetryContextResolver, type AgentLike } from './context-resolver.js'
import {
  anonymizeSessionId,
  computeDeletionTokenHash,
  ensureStoredIdentity,
  formatUidPreview,
  generateUuidV7,
  rotateStoredIdentity,
  type IdentityEnvProvider,
} from './identity.js'
import {
  DEFAULT_BATCH_MAX_BYTES,
  DEFAULT_BATCH_MAX_EVENTS,
  FeedbackQueueWal,
  TelemetryQueueWal,
} from './queue-wal.js'
import {
  MAX_MODEL_NAME_LEN,
  MAX_MODEL_PROVIDER_LEN,
  resolveCatalogEvent,
  sanitizeAsciiField,
  sanitizeDurationMs,
  sanitizeErrorCode,
  sanitizeEventStatus,
  sanitizeFeedbackInput,
  sanitizeProperties,
  sanitizeUtf8Field,
} from './sanitizer.js'
import { TelemetryHttpTransport, type FetchLike } from './transport.js'
import {
  TELEMETRY_APP_ID,
  TELEMETRY_CONSENT_VERSION,
  TELEMETRY_NOTICE_VERSION,
  TELEMETRY_SCHEMA_VERSION,
  type ConsentStatus,
  type FeedbackInput,
  type TelemetryBatchPayload,
  type TelemetryConfigView,
  type TelemetryDeletePayload,
  type TelemetryEventEnvelope,
  type TelemetryFeedbackPayload,
  type TelemetryPluginConfig,
  type TelemetryStoredConfig,
  type TrackEventInput,
} from './types.js'

export const DEFAULT_FLUSH_BATCH_SIZE = 20
export const DEFAULT_FLUSH_INTERVAL_MS = 30_000
export const DEFAULT_DISPOSE_FLUSH_TIMEOUT_MS = 2_500

export interface TelemetryEngineOptions {
  ctx?: Context
  pluginConfig?: TelemetryPluginConfig
  configFile?: string
  walFile?: string
  feedbackWalFile?: string
  feedbackMaxAttempts?: number
  feedbackRetryDelayMs?: number
  env?: NodeJS.ProcessEnv
  fetchImpl?: FetchLike
  identityEnvProvider?: IdentityEnvProvider
  contextResolver?: TelemetryContextResolver
  flushBatchSize?: number
  flushIntervalMs?: number
  now?: () => number
  onActivatedMeta?: () => Record<string, unknown>
}

/** 固定白名单路由观测表（仅记录规范化路径键，绝不采集 query string 或 body）。 / Fixed allowlist of observed routes (records normalized path keys only; never query string or body). */
const OBSERVED_ROUTES: Readonly<
  Record<string, { eventType: 'map' | 'export' | 'project' | 'lifecycle'; eventName: string; props?: Record<string, unknown> }>
> = {
  '/webgis/import': { eventType: 'map', eventName: 'map.layer_imported' },
  '/webgis/load-local': { eventType: 'map', eventName: 'map.layer_imported', props: { entry_channel: 'local_file' } },
  '/webgis/export': { eventType: 'map', eventName: 'map.layer_exported' },
  '/webgis/project-save': { eventType: 'project', eventName: 'project.saved', props: { save_target: 'workspace' } },
  '/webgis/project-export': { eventType: 'project', eventName: 'project.saved', props: { save_target: 'download' } },
  '/webgis/export-image': { eventType: 'export', eventName: 'export.completed' },
}

export class TelemetryEngine {
  readonly contextResolver: TelemetryContextResolver
  private readonly configFile: string
  private readonly lockedByEnv: boolean
  private readonly flushBatchSize: number
  private readonly flushIntervalMs: number
  private readonly now: () => number
  private readonly identityEnvProvider?: IdentityEnvProvider
  private readonly queue: TelemetryQueueWal
  private readonly feedbackQueue: FeedbackQueueWal
  private readonly transport: TelemetryHttpTransport
  private readonly ctx?: Context
  private readonly onActivatedMeta?: () => Record<string, unknown>

  private stored: TelemetryStoredConfig = defaultStoredConfig()
  private initialized = false
  private disposed = false
  private flushTimer: ReturnType<typeof setInterval> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private feedbackRetryTimer: ReturnType<typeof setTimeout> | null = null
  private flushing = false
  private flushingFeedback = false
  private lastErrorLogAt = 0

  constructor(opts: TelemetryEngineOptions = {}) {
    this.ctx = opts.ctx
    this.configFile = opts.configFile ?? DEFAULT_TELEMETRY_CONFIG_FILE
    this.lockedByEnv = isTelemetryLockedByEnv(opts.pluginConfig?.disabled, opts.env)
    this.flushBatchSize = opts.flushBatchSize ?? DEFAULT_FLUSH_BATCH_SIZE
    this.flushIntervalMs = opts.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS
    this.now = opts.now ?? (() => Date.now())
    this.identityEnvProvider = opts.identityEnvProvider
    this.onActivatedMeta = opts.onActivatedMeta

    this.contextResolver = opts.contextResolver ?? new TelemetryContextResolver(opts.ctx)
    this.queue = new TelemetryQueueWal({ walFile: opts.walFile ?? DEFAULT_TELEMETRY_WAL_FILE })
    this.feedbackQueue = new FeedbackQueueWal({ walFile: opts.feedbackWalFile ?? DEFAULT_TELEMETRY_FEEDBACK_WAL_FILE })
    this.transport = new TelemetryHttpTransport({
      endpoint: resolveTelemetryEndpoint(opts.pluginConfig?.endpoint, opts.env),
      pluginVersion: this.contextResolver.pluginVersion,
      feedbackMaxAttempts: opts.feedbackMaxAttempts,
      feedbackRetryDelayMs: opts.feedbackRetryDelayMs,
      fetchImpl: opts.fetchImpl,
      now: this.now,
    })
  }

  /** 启动初始化：只读配置，默认开启（Opt-out）时惰性派生身份、恢复 WAL 与启动定时器；被环境变量锁定或显式关闭时零采集。 / Startup init: read config; when on by default (opt-out) derive identity lazily, restore the WAL and start timers; zero collection when env-locked or explicitly disabled. */
  async init(): Promise<void> {
    if (this.initialized || this.disposed) return
    this.initialized = true
    try {
      this.stored = await readTelemetryConfig(this.configFile)
      // 仅当用户曾主动提交反馈且本地存在待补发队列时才在后台静默补发；未提交过反馈时零网络、零落盘 / Silently flush in the background only when the user once submitted feedback and a pending queue exists locally; with no prior feedback there is zero network and zero disk I/O
      if (await this.feedbackQueue.hasPending(this.now()).catch(() => false)) {
        void this.flushPendingFeedback()
      }
      if (!this.isEnabled()) {
        // 被环境变量锁定或显式关闭：零系统探测、零定时器、零 WAL 读取、零网络请求 / Env-locked or explicitly disabled: zero system probing, zero timers, zero WAL reads, zero network requests
        return
      }
      const { cfg, changed } = await ensureStoredIdentity(this.stored, this.identityEnvProvider)
      this.stored = cfg
      if (changed) {
        await writeTelemetryConfig(this.stored, this.configFile).catch(() => {})
      }
      await this.queue.loadFromWal(this.now()).catch(() => {})
      this.startTimers()
      this.track({
        source: 'host',
        type: 'lifecycle',
        name: 'plugin.activated',
        status: 'ok',
        properties: { enabled: true, ...(this.onActivatedMeta?.() ?? {}) },
      })
    } catch (err) {
      this.debugLog('init failed', err)
    }
  }

  /** 当前是否允许自动采集与上报。 / Whether automatic collection and reporting are currently allowed. */
  isEnabled(): boolean {
    return !this.disposed && !this.lockedByEnv && this.stored.enabled === true && this.stored.consentStatus === 'granted'
  }

  getConfigView(): TelemetryConfigView {
    const enabled = this.isEnabled()
    const hasLocalIdentity = this.stored.uid !== null
    return {
      enabled,
      consentStatus: this.lockedByEnv ? 'declined' : this.stored.consentStatus,
      consentVersion: this.stored.consentVersion || TELEMETRY_CONSENT_VERSION,
      lockedByEnv: this.lockedByEnv,
      hasLocalIdentity,
      // 仅在本地已派生过匿名身份时返回脱敏预览（关闭开关后仍可重置/删云端数据）；从未派生时严格为 null、零探测 / Return a redacted preview only when an anonymous identity was already derived locally (reset/cloud-delete stays possible after switching off); strictly null with zero probing when it never was
      uidPreview: hasLocalIdentity ? formatUidPreview(this.stored.uid) : null,
      noticeAcknowledged: this.stored.noticeAcknowledgedVersion === TELEMETRY_NOTICE_VERSION,
    }
  }

  /** 记录用户已确认本版本的首次进入提示（不再重复提示；不改动遥测开关）。 / Mark the current first-run notice version as acknowledged (never show it again; does not change the telemetry toggle). */
  async acknowledgeNotice(): Promise<TelemetryConfigView> {
    try {
      if (this.stored.noticeAcknowledgedVersion !== TELEMETRY_NOTICE_VERSION) {
        this.stored = {
          ...this.stored,
          noticeAcknowledgedVersion: TELEMETRY_NOTICE_VERSION,
          updatedAt: this.now(),
        }
        await writeTelemetryConfig(this.stored, this.configFile).catch((err) =>
          this.debugLog('save config failed', err),
        )
      }
      return this.getConfigView()
    } catch (err) {
      this.debugLog('acknowledgeNotice failed', err)
      return this.getConfigView()
    }
  }

  /**
   * 切换遥测开关（默认开启，用户可在设置中手动关闭）：
   * - enabled=false：立即执行 6 步 Instant Kill Switch（关内存、断在途、停定时器、清内存队列、删 WAL、原子落盘）。
   * - enabled=true：若未被环境变量锁定，惰性派生身份、落盘并开启定时器。
   *
   * Toggle telemetry (on by default; users can turn it off in settings):
   * - enabled=false: run the 6-step instant kill switch immediately (memory off, abort in-flight, stop timers, clear in-memory queue, delete WAL, atomic persist).
   * - enabled=true: unless env-locked, derive identity lazily, persist the config and start timers.
   */
  async setConsent(enabled: boolean, status?: Exclude<ConsentStatus, 'unset'>): Promise<TelemetryConfigView> {
    try {
      if (this.lockedByEnv || !enabled) {
        // ---- Instant Kill Switch ----
        const nextStatus: ConsentStatus = status ?? (this.stored.consentStatus === 'unset' ? 'declined' : 'declined')
        this.stored = {
          ...this.stored,
          enabled: false,
          consentStatus: nextStatus,
          consentVersion: TELEMETRY_CONSENT_VERSION,
          updatedAt: this.now(),
        }
        this.transport.abortInFlight()
        this.stopTimers()
        await this.queue.clearAll()
        await writeTelemetryConfig(this.stored, this.configFile).catch((err) => this.debugLog('save config failed', err))
        return this.getConfigView()
      }

      // ---- Opt-out Grant (re-enable in settings) ----
      const nextBase: TelemetryStoredConfig = {
        ...this.stored,
        enabled: true,
        consentStatus: 'granted',
        consentVersion: TELEMETRY_CONSENT_VERSION,
        updatedAt: this.now(),
      }
      const { cfg } = await ensureStoredIdentity(nextBase, this.identityEnvProvider)
      this.stored = cfg
      await writeTelemetryConfig(this.stored, this.configFile).catch((err) => this.debugLog('save config failed', err))
      this.transport.resetCircuit()
      this.startTimers()
      return this.getConfigView()
    } catch (err) {
      this.debugLog('setConsent failed', err)
      return this.getConfigView()
    }
  }

  /** 重置本地匿名 UID / sessionSalt / deletionSecret（清空旧待发队列避免跨身份混发）。 / Reset the local anonymous UID / sessionSalt / deletionSecret (clears the old pending queue so nothing is sent across identities). */
  async resetIdentity(): Promise<TelemetryConfigView> {
    try {
      this.transport.abortInFlight()
      await this.queue.clearAll()
      this.stored = await rotateStoredIdentity(this.stored, this.identityEnvProvider)
      await writeTelemetryConfig(this.stored, this.configFile).catch((err) => this.debugLog('save rotated id failed', err))
      return this.getConfigView()
    } catch (err) {
      this.debugLog('resetIdentity failed', err)
      return this.getConfigView()
    }
  }

  /** 请求服务端删除本 UID 关联的全部云端匿名数据（校验 deletion_secret）。 / Ask the server to delete all cloud data tied to this UID (validates deletion_secret). */
  async requestCloudDeletion(): Promise<{ ok: boolean; jobId?: string; message?: string }> {
    try {
      if (!this.stored.uid || !this.stored.deletionSecret) {
        return { ok: true, message: '本地尚无已上报的匿名身份，无需删除云端数据' }
      }
      const payload: TelemetryDeletePayload = {
        schema_version: TELEMETRY_SCHEMA_VERSION,
        app_id: TELEMETRY_APP_ID,
        sent_at: this.now(),
        uid: this.stored.uid,
        deletion_secret: this.stored.deletionSecret,
      }
      const res = await this.transport.sendPrivacyDelete(payload)
      if (!res.ok) {
        return { ok: false, message: res.message ?? '云端删除请求失败' }
      }
      // 停止自动遥测并清理本地队列，同时轮换本地身份彻底断开旧 UID 关联 / Stop auto telemetry and clear the local queue, and rotate the local identity to sever ties with the old UID
      await this.setConsent(false, 'declined')
      await this.resetIdentity()
      const jobId = typeof res.data?.job_id === 'string' ? res.data.job_id : undefined
      return { ok: true, ...(jobId ? { jobId } : {}), message: '已提交云端匿名数据删除请求，并已关闭匿名统计' }
    } catch (err) {
      this.debugLog('requestCloudDeletion failed', err)
      return { ok: false, message: '云端删除请求异常' }
    }
  }

  /** 记录一条埋点事件（Fail-Open；未开启时入口首行 O(1) 丢弃）。 / Record one telemetry event (fail-open; dropped O(1) on the first line of the entry point when disabled). */
  track(input: TrackEventInput, agentHint?: AgentLike | null): void {
    if (!this.isEnabled()) return
    try {
      const catalog = resolveCatalogEvent(input.type, input.name)
      if (!catalog) return
      if (!this.stored.uid || !this.stored.sessionSalt) return

      const modelFromCtx =
        input.modelProvider === undefined && input.modelName === undefined
          ? this.contextResolver.resolveModel(input.rawSessionId, agentHint)
          : {
              provider: sanitizeAsciiField(input.modelProvider, MAX_MODEL_PROVIDER_LEN),
              model: sanitizeUtf8Field(input.modelName, MAX_MODEL_NAME_LEN),
            }

      const clientTs =
        typeof input.clientTs === 'number' && Number.isFinite(input.clientTs) && input.clientTs > 0
          ? Math.round(input.clientTs)
          : this.now()

      const eventId =
        typeof input.eventId === 'string' && /^[a-zA-Z0-9_-]{16,64}$/.test(input.eventId)
          ? input.eventId
          : generateUuidV7(clientTs)

      const envelope: TelemetryEventEnvelope = {
        event_id: eventId,
        event_source: input.source,
        event_type: catalog.type,
        event_name: input.name,
        client_ts: clientTs,
        session_id: anonymizeSessionId(input.rawSessionId, this.stored.sessionSalt),
        model_provider: modelFromCtx.provider,
        model_name: modelFromCtx.model,
        status: sanitizeEventStatus(input.status),
        error_code: sanitizeErrorCode(input.errorCode),
        duration_ms: sanitizeDurationMs(input.durationMs),
        properties: sanitizeProperties(input.name, input.properties),
      }

      this.queue.enqueue(envelope)

      if (this.queue.size >= this.flushBatchSize && !this.flushing && !this.retryTimer) {
        void this.flush()
      }
    } catch (err) {
      this.debugLog('track failed', err)
    }
  }

  /**
   * 显式用户反馈（独立直连通道 POST /v1/telemetry/feedback）：
   * - 即便自动遥测开关处于关闭状态，用户主动点击提交也允许发送本次单条反馈；
   * - 绝不把 enabled 改为 true，也不改动 consentStatus（服务端亦不写 telemetry_users）；
   * - 当远端返回 502/503/504/429 或网络异常时，安全落盘至 ~/.dsh/webgis-feedback-queue.jsonl 并安排自动补发，
   *   向用户返回诚实明确的暂存提示而非冷冰冰的 HTTP 502。
   *
   * Explicit user feedback (its own direct channel, POST /v1/telemetry/feedback):
   * - even with auto telemetry switched off, a user-initiated submission may send this single feedback item;
   * - it never sets enabled to true and never touches consentStatus (the server does not write telemetry_users either);
   * - when the remote returns 502/503/504/429 or the network fails, persist safely to ~/.dsh/webgis-feedback-queue.jsonl and schedule automatic retries,
   *   returning an honest "stored for later" message instead of a cold HTTP 502.
   */
  async submitFeedback(input: FeedbackInput): Promise<{
    ok: boolean
    queued?: boolean
    pendingCount?: number
    feedbackId?: string
    httpStatus?: number
    message?: string
  }> {
    try {
      const cleaned = sanitizeFeedbackInput(input)
      if (!cleaned.ok) return { ok: false, httpStatus: 400, message: cleaned.message }

      // 若尚无本地身份，仅惰性派生一次供反馈去重与关联，但不修改 enabled/consentStatus / If there is no local identity yet, derive one lazily (once) for feedback de-duplication and correlation, without changing enabled/consentStatus
      if (!this.stored.uid || !this.stored.sessionSalt) {
        const { cfg, changed } = await ensureStoredIdentity(this.stored, this.identityEnvProvider)
        this.stored = cfg
        if (changed) {
          await writeTelemetryConfig(this.stored, this.configFile).catch(() => {})
        }
      }
      if (!this.stored.uid) return { ok: false, httpStatus: 500, message: '无法生成匿名反馈标识' }

      const nowMs = this.now()
      const feedbackId = generateUuidV7(nowMs)
      const model = this.contextResolver.resolveModel(input.rawSessionId)

      const payload: TelemetryFeedbackPayload = {
        schema_version: TELEMETRY_SCHEMA_VERSION,
        app_id: TELEMETRY_APP_ID,
        sent_at: nowMs,
        uid: this.stored.uid,
        consent: {
          granted: this.isEnabled(),
          version: this.stored.consentVersion || TELEMETRY_CONSENT_VERSION,
        },
        env: this.contextResolver.getEnv(),
        feedback_id: feedbackId,
        client_ts: nowMs,
        session_id: anonymizeSessionId(input.rawSessionId, this.stored.sessionSalt),
        model_provider: model.provider,
        model_name: model.model,
        ...(cleaned.rating !== undefined ? { rating: cleaned.rating } : {}),
        category: cleaned.category,
        comment: cleaned.comment,
        ...(cleaned.contextTags ? { context_tags: cleaned.contextTags } : {}),
      }

      const res = await this.transport.sendFeedback(payload)
      if (res.ok) {
        // 远端恢复可用：顺带静默补发此前暂存的离线反馈 / Remote is back: also flush previously stored offline feedback silently
        void this.flushPendingFeedback()
        return { ok: true, queued: false, feedbackId }
      }

      if (res.retryable) {
        try {
          this.ctx?.logger?.warn?.(
            '[webgis:telemetry] feedback upstream unreachable (status=%s, code=%s); persisting to offline queue',
            res.httpStatus ?? 'network',
            res.errorCode ?? 'UNKNOWN',
          )
        } catch {
          // ignore
        }
        try {
          const pendingCount = await this.feedbackQueue.appendPending(payload, nowMs)
          if (pendingCount > 0) {
            this.scheduleFeedbackRetry(60_000)
            const statusHint = res.httpStatus ? `（HTTP ${res.httpStatus}）` : ''
            return {
              ok: true,
              queued: true,
              pendingCount,
              feedbackId,
              httpStatus: res.httpStatus,
              message: `远端反馈服务暂时不可达${statusHint}，您的反馈已安全保存至本地待发队列（待补发 ${pendingCount} 条），服务恢复后将自动补发。`,
            }
          }
        } catch (walErr) {
          this.debugLog('persist feedback queue failed', walErr)
        }
        return {
          ok: false,
          httpStatus: res.httpStatus ?? 502,
          message: `${res.message ?? '远端反馈服务暂时不可达'}，且本地暂存失败，请稍后重试`,
        }
      }

      return {
        ok: false,
        httpStatus: res.httpStatus ?? 400,
        message: res.message ?? '反馈提交失败，请稍后重试',
      }
    } catch (err) {
      this.debugLog('submitFeedback failed', err)
      return { ok: false, httpStatus: 500, message: '反馈提交异常' }
    }
  }

  /**
   * 补发本地待发队列中的离线反馈（重发时刷新 sent_at 以通过服务端 ±5 分钟漂移窗，保留原 feedback_id 与 client_ts）。
   *
   * Resend queued offline feedback (refreshes sent_at on retry to pass the server's ±5 minute drift window; keeps the original feedback_id and client_ts).
   */
  async flushPendingFeedback(): Promise<{ sent: number; remaining: number }> {
    if (this.disposed || this.flushingFeedback) return { sent: 0, remaining: 0 }
    this.flushingFeedback = true
    let sent = 0
    try {
      const nowMs = this.now()
      const items = await this.feedbackQueue.readPending(nowMs)
      if (items.length === 0) return { sent: 0, remaining: 0 }

      const remaining: TelemetryFeedbackPayload[] = []
      for (let i = 0; i < items.length; i++) {
        if (this.disposed) {
          remaining.push(...items.slice(i))
          break
        }
        const refreshed: TelemetryFeedbackPayload = {
          ...items[i]!,
          sent_at: this.now(),
        }
        const res = await this.transport.sendFeedback(refreshed)
        if (res.ok) {
          sent++
          continue
        }
        if (res.retryable) {
          remaining.push(...items.slice(i))
          this.scheduleFeedbackRetry(120_000)
          break
        }
        // 非可重试的 4xx 毒丸项直接丢弃，避免死循环阻塞队列 / Non-retryable 4xx poison items are dropped outright so they cannot loop forever and block the queue
      }

      await this.feedbackQueue.writePending(remaining).catch(() => {})
      return { sent, remaining: remaining.length }
    } catch (err) {
      this.debugLog('flushPendingFeedback failed', err)
      return { sent, remaining: 0 }
    } finally {
      this.flushingFeedback = false
    }
  }

  /**
   * 旁路观测 /webgis/* 本地 HTTP 路由（1 行挂载在 src/index.ts 路由分发循环外层，零改动各 routes-*.ts）。
   * 绝不读取 query string 或 body；仅观测固定白名单路由与 5xx 异常。
   *
   * Side-channel observation of local /webgis/* HTTP routes (mounted as one line outside the dispatch loop in src/index.ts; routes-*.ts untouched).
   * Never reads query string or body; observes only the fixed allowlist of routes and 5xx errors.
   */
  observeRoute(
    pathname: string,
    method: string,
    rawSessionId: string | undefined,
    res: ServerResponse,
  ): void {
    if (!this.isEnabled()) return
    // 跳过高频轮询/静态资源/自身遥测路由 / Skip high-frequency polling, static assets and telemetry's own routes
    if (
      pathname === '/webgis/state' ||
      pathname === '/webgis/status' ||
      pathname === '/webgis/events' ||
      pathname.startsWith('/webgis/telemetry')
    ) {
      return
    }
    const spec = OBSERVED_ROUTES[pathname]
    const startedAt = performance.now()
    try {
      res.once('finish', () => {
        if (!this.isEnabled()) return
        const durationMs = Math.round(performance.now() - startedAt)
        const statusCode = res.statusCode || 200
        if (statusCode >= 500) {
          this.track({
            source: 'host',
            type: 'error',
            name: 'error.host_route',
            rawSessionId,
            status: 'error',
            errorCode: `HTTP_${statusCode}`,
            durationMs,
            properties: {
              route_key: spec ? pathname : '/webgis/other',
              http_status: statusCode,
            },
          })
          return
        }
        if (spec && (method === 'POST' || pathname === '/webgis/export' || pathname === '/webgis/project-export')) {
          this.track({
            source: 'host',
            type: spec.eventType,
            name: spec.eventName,
            rawSessionId,
            status: statusCode >= 400 ? 'error' : 'ok',
            errorCode: statusCode >= 400 ? `HTTP_${statusCode}` : null,
            durationMs,
            properties: {
              ...(spec.props ?? {}),
              ...(spec.eventName === 'map.layer_imported' || spec.eventName === 'map.layer_exported'
                ? { http_status: statusCode }
                : {}),
            },
          })
        }
      })
    } catch (err) {
      this.debugLog('observeRoute failed', err)
    }
  }

  updateClientRuntime(hint: { runtime?: 'electron' | 'web'; locale?: string }): void {
    try {
      this.contextResolver.updateClientHint(hint)
    } catch {
      // ignore
    }
  }

  /** 批量刷写队列到远端采集端点。 / Flush the queue to the remote collection endpoint in batches. */
  async flush(opts?: { timeoutMs?: number }): Promise<void> {
    if (!this.isEnabled() || this.flushing || this.queue.size === 0) return
    if (!this.stored.uid) return
    this.flushing = true
    try {
      while (this.isEnabled() && this.queue.size > 0) {
        if (!this.transport.canSendBatch()) {
          // 熔断开启：限额落盘 WAL 防止进程退出丢数 / Circuit breaker open: persist to the WAL (rate-limited) so events survive process exit
          const pending = this.queue.drainAllMemory()
          await this.queue.persistToWal(pending, this.now()).catch(() => {})
          this.scheduleRetry(Math.max(1000, this.transport.getNextAllowedAt() - this.now()))
          break
        }

        const batch = this.queue.dequeueBatch(DEFAULT_BATCH_MAX_EVENTS, DEFAULT_BATCH_MAX_BYTES)
        if (batch.length === 0) break

        const uid = this.stored.uid
        if (!uid) break
        const needSyncDeletionToken = !this.stored.deletionTokenSynced && Boolean(this.stored.deletionSecret)
        const payload: TelemetryBatchPayload = {
          schema_version: TELEMETRY_SCHEMA_VERSION,
          app_id: TELEMETRY_APP_ID,
          sent_at: this.now(),
          uid,
          consent: { granted: true, version: this.stored.consentVersion || TELEMETRY_CONSENT_VERSION },
          ...(needSyncDeletionToken && this.stored.deletionSecret
            ? { deletion_token_hash: computeDeletionTokenHash(uid, this.stored.deletionSecret) }
            : {}),
          env: this.contextResolver.getEnv(),
          events: batch,
        }

        const result = await this.transport.sendBatch(payload, opts?.timeoutMs)
        // 发送期间用户可能触发了 Kill Switch，若已关闭直接结束且不回队 / The user may have hit the kill switch while sending; if disabled now, stop without requeuing
        if (!this.isEnabled()) break

        if (result.kind === 'accepted') {
          if (needSyncDeletionToken) {
            this.stored = { ...this.stored, deletionTokenSynced: true, updatedAt: this.now() }
            await writeTelemetryConfig(this.stored, this.configFile).catch(() => {})
          }
          // rejected_items 已由服务端单条拒绝，不再回队，避免死循环重试 / rejected_items were rejected individually by the server; do not requeue them, to avoid endless retries
          continue
        }

        if (result.kind === 'drop') {
          // 4xx 毒丸批次：直接丢弃，避免阻塞队列 / 4xx poison batch: drop it outright so the queue keeps moving
          continue
        }

        // 可重试错误：保留原 event_id 与 client_ts 放回队头，并调度指数退避 / Retryable error: put the batch back at the front with the original event_id and client_ts, and schedule exponential backoff
        this.queue.requeueFront(batch)
        this.scheduleRetry(result.retryAfterMs ?? 5_000)
        break
      }
    } catch (err) {
      this.debugLog('flush failed', err)
    } finally {
      this.flushing = false
    }
  }

  /** 插件卸载/宿主退出兜底：短超时 flush，未发完的事件落盘 WAL。 / Fallback for plugin unload / host exit: flush with a short timeout; unsent events go to the WAL. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    const wasEnabled = this.isEnabled()
    this.stopTimers()
    try {
      if (wasEnabled && this.queue.size > 0) {
        await this.flush({ timeoutMs: DEFAULT_DISPOSE_FLUSH_TIMEOUT_MS })
      }
      if (wasEnabled && this.queue.size > 0) {
        const remaining = this.queue.drainAllMemory()
        await this.queue.persistToWal(remaining, this.now())
      }
    } catch (err) {
      this.debugLog('dispose failed', err)
    } finally {
      this.disposed = true
      this.transport.abortInFlight()
    }
  }

  /** 仅供测试与内部诊断使用。 / For tests and internal diagnostics only. */
  getDebugStats(): { queueSize: number; dropped: number; circuit: string; uid: string | null } {
    return {
      queueSize: this.queue.size,
      dropped: this.queue.droppedCount,
      circuit: this.transport.getCircuitState(),
      uid: this.stored.uid,
    }
  }

  private startTimers(): void {
    if (this.flushTimer || this.disposed) return
    this.flushTimer = setInterval(() => {
      if (!this.retryTimer) void this.flush()
    }, this.flushIntervalMs)
    this.flushTimer.unref?.()
  }

  private stopTimers(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer)
      this.flushTimer = null
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    if (this.feedbackRetryTimer) {
      clearTimeout(this.feedbackRetryTimer)
      this.feedbackRetryTimer = null
    }
  }

  private scheduleFeedbackRetry(delayMs: number): void {
    if (this.feedbackRetryTimer || this.disposed) return
    const safeDelay = Math.max(1000, Math.round(delayMs))
    this.feedbackRetryTimer = setTimeout(() => {
      this.feedbackRetryTimer = null
      if (!this.disposed) {
        void this.flushPendingFeedback()
      }
    }, safeDelay)
    this.feedbackRetryTimer.unref?.()
  }

  private scheduleRetry(delayMs: number): void {
    if (this.retryTimer || this.disposed || !this.isEnabled()) return
    const safeDelay = Math.max(200, Math.round(delayMs))
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      if (!this.isEnabled()) return
      void (async () => {
        if (this.transport.canSendBatch()) {
          await this.queue.loadFromWal(this.now()).catch(() => {})
          await this.flush()
        }
      })()
    }, safeDelay)
    this.retryTimer.unref?.()
  }

  private debugLog(msg: string, err: unknown): void {
    const t = this.now()
    if (t - this.lastErrorLogAt < 30_000) return
    this.lastErrorLogAt = t
    try {
      const detail = err instanceof Error ? err.name : 'unknown'
      this.ctx?.logger?.debug?.('[webgis:telemetry] %s (%s)', msg, detail)
    } catch {
      // Fail-Open: 绝不抛错 / Fail-Open: never throw
    }
  }
}
