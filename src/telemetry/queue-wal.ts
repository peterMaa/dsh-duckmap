/**
 * 双层有界缓冲队列（内存环 + 磁盘 JSONL WAL）：
 * - 内存环上限 200 条（超限丢弃最旧事件，恒定低内存）
 * - 磁盘 WAL 上限 500 条 / 512KB，权限 0o600，仅在断网退避/熔断或退出未 flush 完时落盘
 * - 启动恢复时自动丢弃超过 7 天窗口的过期事件（与服务端 7 天时间窗一致）
 * - Kill Switch 时支持同步清空内存 + 彻底删除 WAL 文件
 *
 * Two-tier bounded buffer queue (in-memory ring + on-disk JSONL WAL):
 * - In-memory ring holds at most 200 events (oldest dropped on overflow, keeping memory flat).
 * - Disk WAL holds at most 500 events / 512KB with mode 0o600, written only during offline backoff/breaker
 *   or when an unfinished flush is pending on exit.
 * - Startup recovery drops events older than the 7-day window (matching the server's 7-day window).
 * - The kill switch synchronously clears memory and deletes the WAL file entirely.
 */
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomBytes } from 'node:crypto'
import { DEFAULT_TELEMETRY_FEEDBACK_WAL_FILE, DEFAULT_TELEMETRY_WAL_FILE } from './config-store.js'
import type { TelemetryEventEnvelope, TelemetryFeedbackPayload } from './types.js'

export const DEFAULT_MEMORY_LIMIT = 200
export const DEFAULT_WAL_MAX_EVENTS = 500
export const DEFAULT_WAL_MAX_BYTES = 512 * 1024
export const DEFAULT_BATCH_MAX_EVENTS = 50
export const DEFAULT_BATCH_MAX_BYTES = 60 * 1024
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000

export interface QueueWalOptions {
  walFile?: string
  memoryLimit?: number
  walMaxEvents?: number
  walMaxBytes?: number
}

export class TelemetryQueueWal {
  private readonly walFile: string
  private readonly memoryLimit: number
  private readonly walMaxEvents: number
  private readonly walMaxBytes: number
  private buffer: TelemetryEventEnvelope[] = []
  private dropped = 0

  constructor(opts: QueueWalOptions = {}) {
    this.walFile = opts.walFile ?? DEFAULT_TELEMETRY_WAL_FILE
    this.memoryLimit = opts.memoryLimit ?? DEFAULT_MEMORY_LIMIT
    this.walMaxEvents = opts.walMaxEvents ?? DEFAULT_WAL_MAX_EVENTS
    this.walMaxBytes = opts.walMaxBytes ?? DEFAULT_WAL_MAX_BYTES
  }

  get size(): number {
    return this.buffer.length
  }

  get droppedCount(): number {
    return this.dropped
  }

  /** 入队单条事件；超限时丢弃最旧事件。 / Enqueue one event, dropping the oldest when over the limit. */
  enqueue(event: TelemetryEventEnvelope): void {
    if (this.buffer.length >= this.memoryLimit) {
      this.buffer.shift()
      this.dropped++
    }
    this.buffer.push(event)
  }

  /** 取出满足条数与未压缩字节上限的一批事件（保留 FIFO 顺序）。 / Take a batch within the event-count and uncompressed-byte limits, preserving FIFO order. */
  dequeueBatch(
    maxEvents: number = DEFAULT_BATCH_MAX_EVENTS,
    maxBytes: number = DEFAULT_BATCH_MAX_BYTES,
  ): TelemetryEventEnvelope[] {
    if (this.buffer.length === 0) return []
    const batch: TelemetryEventEnvelope[] = []
    let bytes = 2 // '[]'
    while (this.buffer.length > 0 && batch.length < maxEvents) {
      const next = this.buffer[0]!
      const itemBytes = Buffer.byteLength(JSON.stringify(next), 'utf8') + (batch.length > 0 ? 1 : 0)
      if (batch.length > 0 && bytes + itemBytes > maxBytes) break
      this.buffer.shift()
      batch.push(next)
      bytes += itemBytes
    }
    return batch
  }

  /** 重试回队：放回队头（保留原 event_id 与 client_ts，保证跨日分区幂等），超限裁剪最旧。 / Retry requeue: push back to the front (keeping event_id and client_ts so cross-day partitions stay idempotent), trimming the oldest on overflow. */
  requeueFront(events: readonly TelemetryEventEnvelope[]): void {
    if (events.length === 0) return
    const merged = [...events, ...this.buffer]
    if (merged.length > this.memoryLimit) {
      const overflow = merged.length - this.memoryLimit
      this.dropped += overflow
      this.buffer = merged.slice(overflow)
    } else {
      this.buffer = merged
    }
  }

  /** 取出全部内存事件（用于落盘 WAL）。 / Drain all in-memory events (for persisting to the WAL). */
  drainAllMemory(): TelemetryEventEnvelope[] {
    const all = this.buffer
    this.buffer = []
    return all
  }

  /** Kill Switch：立即清空内存并删除磁盘 WAL 文件。 / Kill switch: clear memory immediately and delete the on-disk WAL file. */
  async clearAll(): Promise<void> {
    this.buffer = []
    await unlink(this.walFile).catch(() => {})
  }

  /** 将内存事件追加合并落盘至受限 WAL（保留最新 <=500 条且 <=512KB）。 / Append and merge in-memory events into the bounded WAL (keeping the newest <=500 events and <=512KB). */
  async persistToWal(extraEvents: readonly TelemetryEventEnvelope[] = [], nowMs: number = Date.now()): Promise<void> {
    const existing = await this.readWalRaw(nowMs)
    const combined = [...existing, ...extraEvents]
    if (combined.length === 0) {
      await unlink(this.walFile).catch(() => {})
      return
    }

    // 保留最新的 walMaxEvents 条且总字节 <= walMaxBytes / Keep the newest walMaxEvents entries with total bytes <= walMaxBytes
    const sliced = combined.length > this.walMaxEvents ? combined.slice(combined.length - this.walMaxEvents) : combined
    const lines: string[] = []
    let totalBytes = 0
    for (let i = sliced.length - 1; i >= 0; i--) {
      const line = `${JSON.stringify(sliced[i])}\n`
      const len = Buffer.byteLength(line, 'utf8')
      if (totalBytes + len > this.walMaxBytes) break
      lines.push(line)
      totalBytes += len
    }
    lines.reverse()
    if (lines.length === 0) return

    const dir = dirname(this.walFile)
    await mkdir(dir, { recursive: true })
    const tmp = `${this.walFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      await writeFile(tmp, lines.join(''), { encoding: 'utf8', mode: 0o600 })
      await rename(tmp, this.walFile)
      await chmod(this.walFile, 0o600).catch(() => {})
    } catch {
      await unlink(tmp).catch(() => {})
    }
  }

  /** 启动恢复 WAL 中未过期的事件到内存队列，并清理已加载的 WAL 文件。 / On startup, restore unexpired WAL events into the memory queue and clean up the loaded WAL file. */
  async loadFromWal(nowMs: number = Date.now()): Promise<number> {
    const items = await this.readWalRaw(nowMs)
    await unlink(this.walFile).catch(() => {})
    if (items.length === 0) return 0
    // 若 WAL 超出内存上限，保留最新的 memoryLimit 条并把其余写回 WAL / If the WAL exceeds the memory limit, keep the newest memoryLimit entries and write the rest back to the WAL
    if (items.length > this.memoryLimit) {
      const toMem = items.slice(0, this.memoryLimit)
      const rest = items.slice(this.memoryLimit)
      for (const item of toMem) this.enqueue(item)
      await this.persistToWal(rest, nowMs).catch(() => {})
      return toMem.length
    }
    for (const item of items) this.enqueue(item)
    return items.length
  }

  private async readWalRaw(nowMs: number): Promise<TelemetryEventEnvelope[]> {
    try {
      const raw = await readFile(this.walFile, 'utf8')
      const out: TelemetryEventEnvelope[] = []
      const minTs = nowMs - SEVEN_DAYS_MS
      for (const line of raw.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const ev = JSON.parse(trimmed) as Partial<TelemetryEventEnvelope>
          if (
            typeof ev.event_id === 'string' &&
            typeof ev.event_name === 'string' &&
            typeof ev.client_ts === 'number' &&
            Number.isFinite(ev.client_ts) &&
            ev.client_ts >= minTs
          ) {
            out.push(ev as TelemetryEventEnvelope)
          }
        } catch {
          // 跳过损坏行 / Skip corrupted lines
        }
      }
      return out
    } catch {
      return []
    }
  }
}

export const DEFAULT_FEEDBACK_WAL_MAX_ITEMS = 50
export const DEFAULT_FEEDBACK_WAL_MAX_BYTES = 128 * 1024

export interface FeedbackQueueWalOptions {
  walFile?: string
  maxItems?: number
  maxBytes?: number
}

/**
 * 显式用户反馈离线兜底队列（~/.dsh/webgis-feedback-queue.jsonl）：
 * - 仅在用户主动提交反馈且远端返回 5xx/429/网络异常时落盘（未提交反馈时绝不建文件）；
 * - 上限 50 条 / 128KB，权限 0o600，原子 tmp+rename 写盘，7 天自动过期；
 * - 保留原始 feedback_id 与 client_ts，重发时由引擎刷新 sent_at 以满足服务端 ±5 分钟时间窗。
 *
 * Offline fallback queue for explicit user feedback (~/.dsh/webgis-feedback-queue.jsonl):
 * - Only written when the user actively submits feedback and the remote returns 5xx/429/network errors
 *   (no file is ever created when no feedback was submitted).
 * - At most 50 items / 128KB, mode 0o600, atomic tmp+rename writes, auto-expiring after 7 days.
 * - Keeps the original feedback_id and client_ts; the engine refreshes sent_at on resend to satisfy the
 *   server's +/-5 minute window.
 */
export class FeedbackQueueWal {
  private readonly walFile: string
  private readonly maxItems: number
  private readonly maxBytes: number

  constructor(opts: FeedbackQueueWalOptions = {}) {
    this.walFile = opts.walFile ?? DEFAULT_TELEMETRY_FEEDBACK_WAL_FILE
    this.maxItems = opts.maxItems ?? DEFAULT_FEEDBACK_WAL_MAX_ITEMS
    this.maxBytes = opts.maxBytes ?? DEFAULT_FEEDBACK_WAL_MAX_BYTES
  }

  async hasPending(nowMs: number = Date.now()): Promise<boolean> {
    const items = await this.readPending(nowMs)
    return items.length > 0
  }

  async readPending(nowMs: number = Date.now()): Promise<TelemetryFeedbackPayload[]> {
    try {
      const raw = await readFile(this.walFile, 'utf8')
      const out: TelemetryFeedbackPayload[] = []
      const minTs = nowMs - SEVEN_DAYS_MS
      for (const line of raw.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const item = JSON.parse(trimmed) as Partial<TelemetryFeedbackPayload>
          if (
            typeof item.feedback_id === 'string' &&
            typeof item.uid === 'string' &&
            typeof item.comment === 'string' &&
            typeof item.client_ts === 'number' &&
            Number.isFinite(item.client_ts) &&
            item.client_ts >= minTs
          ) {
            out.push(item as TelemetryFeedbackPayload)
          }
        } catch {
          // 跳过损坏行 / Skip corrupted lines
        }
      }
      return out
    } catch {
      return []
    }
  }

  async appendPending(item: TelemetryFeedbackPayload, nowMs: number = Date.now()): Promise<number> {
    const existing = await this.readPending(nowMs)
    const deduped = existing.filter((x) => x.feedback_id !== item.feedback_id)
    deduped.push(item)
    return await this.writePending(deduped)
  }

  async writePending(items: readonly TelemetryFeedbackPayload[]): Promise<number> {
    if (items.length === 0) {
      await unlink(this.walFile).catch(() => {})
      return 0
    }
    const sliced = items.length > this.maxItems ? items.slice(items.length - this.maxItems) : items
    const lines: string[] = []
    let totalBytes = 0
    for (let i = sliced.length - 1; i >= 0; i--) {
      const line = `${JSON.stringify(sliced[i])}\n`
      const len = Buffer.byteLength(line, 'utf8')
      if (totalBytes + len > this.maxBytes) break
      lines.push(line)
      totalBytes += len
    }
    lines.reverse()
    if (lines.length === 0) return 0

    const dir = dirname(this.walFile)
    await mkdir(dir, { recursive: true })
    const tmp = `${this.walFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      await writeFile(tmp, lines.join(''), { encoding: 'utf8', mode: 0o600 })
      await rename(tmp, this.walFile)
      await chmod(this.walFile, 0o600).catch(() => {})
      return lines.length
    } catch (err) {
      await unlink(tmp).catch(() => {})
      throw err
    }
  }

  async clear(): Promise<void> {
    await unlink(this.walFile).catch(() => {})
  }
}
