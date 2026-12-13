/**
 * 远端上报传输层（Node.js Host 侧）： / Remote telemetry transport layer (Node.js host side):
 * - X-Telemetry-Digest = sha256(uncompressedUtf8JsonBody + "." + sent_at + "." + PUBLIC_CLIENT_TAG)
 *   严格在 gzip 压缩前基于未压缩 UTF-8 JSON 字符串计算，彻底消除双端歧义！ / computed strictly over the uncompressed UTF-8 JSON string before gzip compression, eliminating cross-end ambiguity.
 * - 载荷 > 1KB 自动 gzip 压缩（Content-Encoding: gzip） / - Payloads > 1KB are gzip-compressed automatically (Content-Encoding: gzip)
 * - 追踪所有在途 AbortController，支持 Kill Switch 瞬间中断在途网络请求 / - Tracks all in-flight AbortControllers, allowing the Kill Switch to abort in-flight requests instantly
 * - 202 部分剔除（rejected_items）、4xx 毒丸丢弃、429/503/5xx Full Jitter 指数退避、三态熔断器 / - 202 partial rejection (rejected_items), 4xx poison-pill discard, 429/503/5xx Full Jitter exponential backoff, three-state circuit breaker
 */
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import {
  TELEMETRY_PUBLIC_CLIENT_TAG,
  type TelemetryBatchPayload,
  type TelemetryDeletePayload,
  type TelemetryFeedbackPayload,
} from './types.js'

export const GZIP_THRESHOLD_BYTES = 1024
export const DEFAULT_REQUEST_TIMEOUT_MS = 8_000
export const BASE_BACKOFF_MS = 5_000
export const MAX_BACKOFF_MS = 300_000
export const CIRCUIT_FAILURE_THRESHOLD = 5
export const CIRCUIT_OPEN_BASE_MS = 10 * 60 * 1000
export const CIRCUIT_OPEN_MAX_MS = 30 * 60 * 1000

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN'

export interface BatchSendResult {
  kind: 'accepted' | 'drop' | 'retry'
  acceptedCount?: number
  rejectedEventIds?: string[]
  retryAfterMs?: number
  httpStatus?: number
  errorCode?: string
}

export interface SimpleSendResult {
  ok: boolean
  httpStatus?: number
  retryable?: boolean
  errorCode?: string
  data?: Record<string, unknown>
  message?: string
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>

export interface TransportOptions {
  endpoint: string
  pluginVersion: string
  publicClientTag?: string
  timeoutMs?: number
  feedbackMaxAttempts?: number
  feedbackRetryDelayMs?: number
  fetchImpl?: FetchLike
  now?: () => number
  random?: () => number
}

/** 计算压缩前 UTF-8 JSON 正文的轻量防误打摘要（三端冻结公式）。 / Compute the lightweight anti-spoof digest of the pre-compression UTF-8 JSON body (frozen formula across the three ends). */
export function computeTelemetryDigest(
  uncompressedJson: string,
  sentAt: number,
  publicClientTag: string = TELEMETRY_PUBLIC_CLIENT_TAG,
): string {
  return createHash('sha256')
    .update(`${uncompressedJson}.${sentAt}.${publicClientTag}`, 'utf8')
    .digest('hex')
}

function parseRetryAfterMs(headerVal: string | null): number | undefined {
  if (!headerVal) return undefined
  const seconds = Number(headerVal.trim())
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(MAX_BACKOFF_MS, Math.round(seconds * 1000))
  }
  const dateMs = Date.parse(headerVal)
  if (Number.isFinite(dateMs)) {
    const diff = dateMs - Date.now()
    if (diff > 0) return Math.min(MAX_BACKOFF_MS, diff)
  }
  return undefined
}

export class TelemetryHttpTransport {
  private readonly endpoint: string
  private readonly pluginVersion: string
  private readonly publicClientTag: string
  private readonly timeoutMs: number
  private readonly feedbackMaxAttempts: number
  private readonly feedbackRetryDelayMs: number
  private readonly fetchImpl: FetchLike
  private readonly now: () => number
  private readonly random: () => number

  private readonly inFlight = new Set<AbortController>()
  private circuitState: CircuitState = 'CLOSED'
  private consecutiveFailures = 0
  private circuitOpenUntil = 0
  private circuitOpenStreak = 0
  private halfOpenProbeActive = false

  constructor(opts: TransportOptions) {
    this.endpoint = opts.endpoint.replace(/\/+$/, '')
    this.pluginVersion = opts.pluginVersion
    this.publicClientTag = opts.publicClientTag ?? TELEMETRY_PUBLIC_CLIENT_TAG
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.feedbackMaxAttempts = Math.max(1, Math.min(4, Math.floor(opts.feedbackMaxAttempts ?? 2)))
    this.feedbackRetryDelayMs = Math.max(0, Math.floor(opts.feedbackRetryDelayMs ?? 600))
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch
    this.now = opts.now ?? (() => Date.now())
    this.random = opts.random ?? (() => Math.random())
  }

  getCircuitState(): CircuitState {
    if (this.circuitState === 'OPEN' && this.now() >= this.circuitOpenUntil) {
      return 'HALF_OPEN'
    }
    return this.circuitState
  }

  getNextAllowedAt(): number {
    return this.circuitState === 'OPEN' ? this.circuitOpenUntil : 0
  }

  /** 是否允许当前发起一批事件上报（遵守熔断器状态）。 / Whether a batch report may be started now (respects circuit-breaker state). */
  canSendBatch(): boolean {
    const now = this.now()
    if (this.circuitState === 'CLOSED') return true
    if (this.circuitState === 'OPEN') {
      if (now < this.circuitOpenUntil) return false
      this.circuitState = 'HALF_OPEN'
      this.halfOpenProbeActive = false
    }
    return !this.halfOpenProbeActive
  }

  /** Kill Switch：立即中止所有在途请求，并重置熔断器计数。 / Kill Switch: abort all in-flight requests immediately and reset circuit-breaker counters. */
  abortInFlight(): void {
    for (const ctrl of this.inFlight) {
      try {
        ctrl.abort()
      } catch {
        // ignore
      }
    }
    this.inFlight.clear()
    this.halfOpenProbeActive = false
  }

  resetCircuit(): void {
    this.circuitState = 'CLOSED'
    this.consecutiveFailures = 0
    this.circuitOpenUntil = 0
    this.circuitOpenStreak = 0
    this.halfOpenProbeActive = false
  }

  computeBackoffMs(attempt: number, serverHintMs?: number): number {
    if (typeof serverHintMs === 'number' && Number.isFinite(serverHintMs) && serverHintMs > 0) {
      return Math.min(MAX_BACKOFF_MS, Math.round(serverHintMs))
    }
    const exp = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, Math.max(0, attempt - 1)))
    return Math.max(500, Math.round(this.random() * exp))
  }

  /** 批量上报事件（POST /v1/telemetry/events）。 / Report events in batches (POST /v1/telemetry/events). */
  async sendBatch(payload: TelemetryBatchPayload, timeoutOverrideMs?: number): Promise<BatchSendResult> {
    if (!this.canSendBatch()) {
      return {
        kind: 'retry',
        retryAfterMs: Math.max(1000, this.circuitOpenUntil - this.now()),
        errorCode: 'CIRCUIT_OPEN',
      }
    }
    const isHalfOpen = this.circuitState === 'HALF_OPEN'
    if (isHalfOpen) this.halfOpenProbeActive = true

    try {
      const res = await this.postJson('/v1/telemetry/events', payload, payload.sent_at, true, timeoutOverrideMs)
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        accepted?: number
        rejected_items?: Array<{ event_id?: string; code?: string }>
        error?: { code?: string; retryable?: boolean; retry_after_ms?: number }
      }

      if (res.status === 202 || res.status === 200) {
        this.onSuccess()
        const rejectedEventIds = Array.isArray(body.rejected_items)
          ? body.rejected_items
              .map((item) => item?.event_id)
              .filter((id): id is string => typeof id === 'string' && id.length > 0)
          : []
        return {
          kind: 'accepted',
          acceptedCount: typeof body.accepted === 'number' ? body.accepted : payload.events.length - rejectedEventIds.length,
          rejectedEventIds,
          httpStatus: res.status,
        }
      }

      // 不可重试的客户端语义错误（400/403/413/415 等）：毒丸批次直接丢弃，不计熔断 / Non-retryable client semantic errors (400/403/413/415 etc.): drop the poison-pill batch without counting it toward the breaker
      if (
        res.status === 400 ||
        res.status === 401 ||
        res.status === 403 ||
        res.status === 413 ||
        res.status === 415 ||
        res.status === 422 ||
        body.error?.retryable === false
      ) {
        if (isHalfOpen) this.halfOpenProbeActive = false
        return {
          kind: 'drop',
          httpStatus: res.status,
          errorCode: body.error?.code ?? `HTTP_${res.status}`,
        }
      }

      // 可重试错误（429 / 503 / 5xx） / Retryable errors (429 / 503 / 5xx)
      const headerHint = parseRetryAfterMs(res.headers.get('retry-after'))
      const bodyHint =
        typeof body.error?.retry_after_ms === 'number' && Number.isFinite(body.error.retry_after_ms)
          ? body.error.retry_after_ms
          : undefined
      const retryAfterMs = this.onRetryableFailure(headerHint ?? bodyHint)
      return {
        kind: 'retry',
        httpStatus: res.status,
        retryAfterMs,
        errorCode: body.error?.code ?? `HTTP_${res.status}`,
      }
    } catch (err) {
      const retryAfterMs = this.onRetryableFailure()
      const name = err instanceof Error && err.name ? err.name : 'NETWORK_ERROR'
      return {
        kind: 'retry',
        retryAfterMs,
        errorCode: name,
      }
    }
  }

  /** 独立显式反馈通道（POST /v1/telemetry/feedback）：对 502/503/504/429 及网络抖动做短延迟重试一次。 / Separate explicit feedback channel (POST /v1/telemetry/feedback): retries once with a short delay on 502/503/504/429 and network jitter. */
  async sendFeedback(payload: TelemetryFeedbackPayload): Promise<SimpleSendResult> {
    let lastResult: SimpleSendResult = { ok: false, retryable: true, message: '网络请求失败' }
    for (let attempt = 1; attempt <= this.feedbackMaxAttempts; attempt++) {
      try {
        const res = await this.postJson('/v1/telemetry/feedback', payload, payload.sent_at, false)
        const data = (await res.json().catch(() => ({}))) as Record<string, unknown> & {
          error?: { message?: string; code?: string; retryable?: boolean }
        }
        if (res.status === 201 || res.status === 200) {
          return { ok: true, httpStatus: res.status, data }
        }
        const retryable =
          typeof data.error?.retryable === 'boolean'
            ? data.error.retryable
            : res.status >= 500 || res.status === 429
        const friendly =
          data.error?.message ??
          (res.status === 502
            ? '远端反馈服务网关暂不可达（HTTP 502）'
            : res.status === 503
              ? '远端反馈服务暂不可用（HTTP 503）'
              : res.status === 504
                ? '远端反馈服务响应超时（HTTP 504）'
                : `HTTP ${res.status}`)
        lastResult = {
          ok: false,
          httpStatus: res.status,
          retryable,
          errorCode: data.error?.code ?? `HTTP_${res.status}`,
          data,
          message: friendly,
        }
        if (!retryable || attempt >= this.feedbackMaxAttempts) {
          return lastResult
        }
      } catch (err) {
        const name = err instanceof Error && err.name ? err.name : 'NETWORK_ERROR'
        const detail = err instanceof Error && err.message ? err.message : '网络请求失败'
        lastResult = {
          ok: false,
          retryable: true,
          errorCode: name,
          message: name === 'AbortError' ? '远端反馈服务请求超时' : `无法连接远端反馈服务（${detail}）`,
        }
        if (attempt >= this.feedbackMaxAttempts) {
          return lastResult
        }
      }
      if (this.feedbackRetryDelayMs > 0) {
        await new Promise((r) => setTimeout(r, this.feedbackRetryDelayMs))
      }
    }
    return lastResult
  }

  /** 匿名云端数据删除接口（POST /v1/telemetry/privacy/delete）。 / Anonymous cloud data deletion endpoint (POST /v1/telemetry/privacy/delete). */
  async sendPrivacyDelete(payload: TelemetryDeletePayload): Promise<SimpleSendResult> {
    try {
      const res = await this.postJson('/v1/telemetry/privacy/delete', payload, payload.sent_at, false)
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown> & {
        error?: { message?: string; code?: string }
      }
      if (res.status === 202 || res.status === 200) {
        return { ok: true, httpStatus: res.status, data }
      }
      return {
        ok: false,
        httpStatus: res.status,
        data,
        message: data.error?.message ?? `HTTP ${res.status}`,
      }
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : '网络请求失败',
      }
    }
  }

  private async postJson(
    path: string,
    payload: unknown,
    sentAt: number,
    allowGzip: boolean,
    timeoutOverrideMs?: number,
  ): Promise<Response> {
    // 1. 先序列化为未压缩 UTF-8 JSON 字符串并计算摘要（三端冻结契约） / 1. First serialize to an uncompressed UTF-8 JSON string and compute the digest (frozen contract across the three ends)
    const uncompressedJson = JSON.stringify(payload)
    const digest = computeTelemetryDigest(uncompressedJson, sentAt, this.publicClientTag)
    const rawBytes = Buffer.byteLength(uncompressedJson, 'utf8')

    const headers: Record<string, string> = {
      'content-type': 'application/json; charset=utf-8',
      'x-telemetry-client': `dsh-duckmap/${this.pluginVersion}`,
      'x-telemetry-digest': digest,
    }

    let body: string | Uint8Array = uncompressedJson
    if (allowGzip && rawBytes > GZIP_THRESHOLD_BYTES) {
      body = gzipSync(Buffer.from(uncompressedJson, 'utf8'))
      headers['content-encoding'] = 'gzip'
    }

    const ctrl = new AbortController()
    this.inFlight.add(ctrl)
    const timeout = timeoutOverrideMs ?? this.timeoutMs
    const timer = setTimeout(() => ctrl.abort(), timeout)
    try {
      return await this.fetchImpl(`${this.endpoint}${path}`, {
        method: 'POST',
        headers,
        body: body as NonNullable<RequestInit['body']>,
        signal: ctrl.signal,
      })
    } finally {
      clearTimeout(timer)
      this.inFlight.delete(ctrl)
    }
  }

  private onSuccess(): void {
    this.resetCircuit()
  }

  private onRetryableFailure(serverHintMs?: number): number {
    this.consecutiveFailures++
    if (this.circuitState === 'HALF_OPEN') {
      this.halfOpenProbeActive = false
      this.circuitOpenStreak++
      const openDuration = Math.min(CIRCUIT_OPEN_MAX_MS, CIRCUIT_OPEN_BASE_MS * Math.pow(2, this.circuitOpenStreak - 1))
      this.circuitState = 'OPEN'
      this.circuitOpenUntil = this.now() + openDuration
      return openDuration
    }
    if (this.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
      this.circuitOpenStreak = Math.max(1, this.circuitOpenStreak + 1)
      const openDuration = Math.min(CIRCUIT_OPEN_MAX_MS, CIRCUIT_OPEN_BASE_MS * Math.pow(2, this.circuitOpenStreak - 1))
      this.circuitState = 'OPEN'
      this.circuitOpenUntil = this.now() + openDuration
      return openDuration
    }
    return this.computeBackoffMs(this.consecutiveFailures, serverHintMs)
  }
}
