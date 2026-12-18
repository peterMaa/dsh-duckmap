/**
 * 每会话 FIFO 查询队列：跨 chunk 共享（Studio 手动查询 / 笔记本全量运行 / 看板与停靠面板刷新）。
 * Per-session FIFO query queue shared across chunks (manual Studio queries, notebook run-all, dashboard/dock refresh).
 *
 * 关键语义：
 * - 同一 sessionId 严格串行，不同 sessionId 并行；槽位在上一请求 HTTP Promise settle（以及取消清理结束）后才释放。
 * - owner 取消：排队中立即以 StudioCancelledError 拒绝且不发 HTTP；在途则标记取消、发出 /cancel（cancelled:false/404 时
 *   短轮询 /status + 重试，上限约 2s），并丢弃晚到的成功结果。
 * - 409 QUERY_RUNNING（非本队列造成）：/status 轮询直至空闲后以同一 clientQueryId 重试（最多 2 次）。
 */
import { studioApi, StudioApiError } from './api.js'
import type { StudioQueryResponse, StudioStatusResponse, StudioViewport } from './types.js'

export class StudioCancelledError extends Error {
  readonly cancelled = true as const
  readonly code = 'QUERY_CANCELLED' as const
  readonly status = 499 as const
  readonly owner?: string
  constructor(message = '查询已取消', owner?: string) {
    super(message)
    this.name = 'StudioCancelledError'
    if (owner !== undefined) this.owner = owner
  }
}

export function isStudioCancelledError(err: unknown): err is StudioCancelledError {
  return Boolean(err && typeof err === 'object' && (err as { cancelled?: unknown }).cancelled === true)
}

export interface StudioRunOptions {
  sessionId: string
  signal?: AbortSignal
  /** 仅用于 UI/调试：'studio' | 'notebook:<tabId>' | 'dashboard:<tabId>' | 'dash:<paneId>' */
  owner?: string
}

export interface StudioQueryTaskCtx {
  /** 由队列生成，每次入队唯一；409 重试复用同一个 id。 */
  clientQueryId: string
  /** 调用方 signal 与 owner 取消信号的组合。 */
  signal: AbortSignal
  onDequeued?: () => void
}

export interface StudioQueryTaskInfo {
  clientQueryId: string
  owner: string
  state: 'queued' | 'running'
  startedAt?: number
}

export interface StudioQueryQueue {
  run<T>(opts: StudioRunOptions, task: (ctx: StudioQueryTaskCtx) => Promise<T>): Promise<T>
  cancelOwner(owner: string): void
  inspect(sessionId: string): { active?: StudioQueryTaskInfo; pending: StudioQueryTaskInfo[] }
}

export interface StudioQueueTransport {
  query: (
    sessionId: string | undefined,
    body: { sql: string; maxRows?: number; viewport?: StudioViewport; clientQueryId?: string },
    signal?: AbortSignal,
  ) => Promise<StudioQueryResponse>
  cancel: (sessionId: string | undefined, queryId: string) => Promise<{ cancelled: boolean }>
  status: (sessionId?: string) => Promise<StudioStatusResponse>
}

export interface StudioQueryQueueConfig {
  transport?: Partial<StudioQueueTransport>
  now?: () => number
  /** 取消竞态短轮询间隔 / 上限。 */
  cancelPollIntervalMs?: number
  cancelPollTimeoutMs?: number
  /** 409 忙等轮询间隔 / 上限。 */
  busyPollIntervalMs?: number
  busyTimeoutMs?: number
  /** 409 后最大重试次数（不含首次）。 */
  busyRetryLimit?: number
  /** 可注入 sleep（测试可立即返回），必须响应 signal。 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

interface Entry {
  sessionId: string
  owner: string
  clientQueryId: string
  laneAbort: AbortController
  combined: AbortController
  optsSignal?: AbortSignal
  onOptsAbort?: () => void
  task: (ctx: StudioQueryTaskCtx) => Promise<unknown>
  info: StudioQueryTaskInfo
  started: boolean
  externalSettled: boolean
  cancelled: boolean
  cancelledSilently: boolean
  taskDone: boolean
  cancelFlow: Promise<void> | null
  cancelFlowDone: boolean
  resolve: (v: unknown) => void
  reject: (e: unknown) => void
}

interface Lane {
  active: Entry | null
  queue: Entry[]
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new StudioCancelledError())
      return
    }
    let timer: ReturnType<typeof setTimeout> | null = null
    const onAbort = (): void => {
      if (timer) clearTimeout(timer)
      reject(new StudioCancelledError())
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
  })
}

function isCancellationError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  if (err instanceof StudioCancelledError) return true
  const e = err as { code?: unknown; status?: unknown; name?: unknown }
  if (e.code === 'QUERY_CANCELLED' || e.code === 'ABORTED') return true
  if (e.status === 499) return true
  if (e.name === 'AbortError') return true
  return false
}

function isQueryRunningError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { code?: unknown; status?: unknown }
  return e.code === 'QUERY_RUNNING'
}

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { code?: unknown; status?: unknown }
  return e.status === 404 || e.code === 'QUERY_NOT_FOUND' || e.code === 'NOT_FOUND'
}

let idCounter = 0

function nextClientQueryId(): string {
  idCounter = (idCounter + 1) % 0xffffff
  const ts = Date.now().toString(36)
  const seq = idCounter.toString(36)
  return `cq_${ts}_${seq}`
}

export function createStudioQueryQueue(config: StudioQueryQueueConfig = {}): StudioQueryQueue {
  const transport: StudioQueueTransport = {
    query: config.transport?.query ?? ((sid, body, signal) => studioApi.query(sid, body, signal)),
    cancel: config.transport?.cancel ?? ((sid, id) => studioApi.cancel(sid, id)),
    status: config.transport?.status ?? ((sid) => studioApi.status(sid)),
  }
  const now = config.now ?? (() => Date.now())
  const sleep = config.sleep ?? defaultSleep
  const cancelPollIntervalMs = config.cancelPollIntervalMs ?? 50
  const cancelPollTimeoutMs = config.cancelPollTimeoutMs ?? 2000
  const busyPollIntervalMs = config.busyPollIntervalMs ?? 120
  const busyTimeoutMs = config.busyTimeoutMs ?? 10000
  const busyRetryLimit = config.busyRetryLimit ?? 2

  const lanes = new Map<string, Lane>()

  const laneFor = (sessionId: string): Lane => {
    let lane = lanes.get(sessionId)
    if (!lane) {
      lane = { active: null, queue: [] }
      lanes.set(sessionId, lane)
    }
    return lane
  }

  const settleExternal = (entry: Entry, fn: () => void): void => {
    if (entry.externalSettled) return
    entry.externalSettled = true
    try {
      fn()
    } catch {
      // 忽略回调异常
    }
  }

  const cleanupSignal = (entry: Entry): void => {
    if (entry.optsSignal && entry.onOptsAbort) {
      try {
        entry.optsSignal.removeEventListener('abort', entry.onOptsAbort)
      } catch {
        /* ignore */
      }
    }
    entry.onOptsAbort = undefined
  }

  /** 发 /cancel 并在 cancelled:false / 404 时短轮询 /status 重试（上限 cancelPollTimeoutMs）。 */
  const runCancelFlow = async (entry: Entry): Promise<void> => {
    const deadline = now() + cancelPollTimeoutMs
    let firstAttempt = true
    while (true) {
      try {
        const res = await transport.cancel(entry.sessionId, entry.clientQueryId)
        if (res && res.cancelled) return
      } catch (err) {
        if (!isNotFoundError(err)) {
          // 非 404 错误（网络等）：不无限重试，直接停止
          if (!firstAttempt) return
        }
      }
      firstAttempt = false
      if (now() >= deadline) return
      // 查询可能已经自然结束：若任务已 settle 且 status 显示空闲，无需继续取消
      try {
        const st = await transport.status(entry.sessionId)
        if (st && st.queryRunning) {
          const matches = st.clientQueryId === entry.clientQueryId || st.queryId === entry.clientQueryId
          if (matches) {
            try {
              const res2 = await transport.cancel(entry.sessionId, entry.clientQueryId)
              if (res2 && res2.cancelled) return
            } catch (err) {
              if (!isNotFoundError(err)) return
            }
          }
        }
      } catch {
        // status 暂不可用：继续短轮询
      }
      if (now() >= deadline) return
      try {
        await sleep(cancelPollIntervalMs)
      } catch {
        return
      }
    }
  }

  const maybeRelease = (lane: Lane, entry: Entry): void => {
    if (!entry.taskDone) return
    if (!entry.cancelFlowDone) return
    if (lane.active === entry) {
      lane.active = null
      pump(lane, entry.sessionId)
    }
  }

  const startCancelFlow = (entry: Entry): void => {
    if (entry.cancelFlowDone || entry.cancelFlow) return
    entry.cancelFlowDone = false
    entry.cancelFlow = runCancelFlow(entry)
      .catch(() => {})
      .then(() => {
        entry.cancelFlowDone = true
        entry.cancelFlow = null
        const lane = lanes.get(entry.sessionId)
        if (lane) maybeRelease(lane, entry)
      })
  }

  const cancelEntry = (entry: Entry, cause: 'owner' | 'caller'): void => {
    if (entry.externalSettled && entry.taskDone) return
    if (!entry.started) {
      // 排队中：立即拒绝且不消耗服务端查询
      entry.cancelled = true
      entry.cancelledSilently = true
      entry.taskDone = true
      entry.cancelFlowDone = true
      const lane = lanes.get(entry.sessionId)
      if (lane) {
        const idx = lane.queue.indexOf(entry)
        if (idx >= 0) lane.queue.splice(idx, 1)
      }
      cleanupSignal(entry)
      settleExternal(entry, () => entry.reject(new StudioCancelledError('查询已取消', entry.owner || cause)))
      return
    }
    if (entry.cancelled) return
    entry.cancelled = true
    try {
      entry.laneAbort.abort()
    } catch {
      /* ignore */
    }
    try {
      if (!entry.combined.signal.aborted) entry.combined.abort()
    } catch {
      /* ignore */
    }
    cleanupSignal(entry)
    settleExternal(entry, () => entry.reject(new StudioCancelledError('查询已取消', entry.owner || cause)))
    startCancelFlow(entry)
    const lane = lanes.get(entry.sessionId)
    if (lane) maybeRelease(lane, entry)
  }

  const waitForBusyIdle = async (sessionId: string, signal: AbortSignal): Promise<void> => {
    const deadline = now() + busyTimeoutMs
    while (true) {
      if (signal.aborted) throw new StudioCancelledError()
      try {
        const st = await transport.status(sessionId)
        if (!st || !st.queryRunning) return
      } catch {
        // 继续轮询直至超时
      }
      if (now() >= deadline) {
        throw new StudioApiError('会话查询繁忙，请稍后重试', 'QUERY_BUSY', 409)
      }
      try {
        await sleep(busyPollIntervalMs, signal)
      } catch (err) {
        if (signal.aborted || isStudioCancelledError(err)) throw new StudioCancelledError()
        throw err
      }
    }
  }

  const runEntry = async (lane: Lane, entry: Entry): Promise<void> => {
    lane.active = entry
    entry.started = true
    entry.info.state = 'running'
    entry.info.startedAt = now()
    lane.queue = lane.queue.filter((e) => e !== entry)
    if (entry.cancelled || entry.combined.signal.aborted) {
      entry.taskDone = true
      entry.cancelled = true
      entry.cancelFlowDone = true
      settleExternal(entry, () => entry.reject(new StudioCancelledError('查询已取消', entry.owner)))
      cleanupSignal(entry)
      lane.active = null
      pump(lane, entry.sessionId)
      return
    }
    const ctx: StudioQueryTaskCtx = {
      clientQueryId: entry.clientQueryId,
      signal: entry.combined.signal,
      onDequeued: () => {
        entry.info.startedAt = now()
      },
    }
    let attempt = 0
    let finalOk = false
    let value: unknown
    let failure: unknown = null
    try {
      while (true) {
        if (entry.combined.signal.aborted || entry.cancelled) throw new StudioCancelledError('查询已取消', entry.owner)
        try {
          value = await entry.task(ctx)
          finalOk = true
          break
        } catch (err) {
          if (entry.cancelled || entry.combined.signal.aborted || isCancellationError(err)) {
            throw isStudioCancelledError(err) ? err : new StudioCancelledError(err instanceof Error ? err.message : '查询已取消', entry.owner)
          }
          if (isQueryRunningError(err) && attempt < busyRetryLimit) {
            attempt += 1
            await waitForBusyIdle(entry.sessionId, entry.combined.signal)
            continue
          }
          if (isQueryRunningError(err)) {
            throw new StudioApiError('会话查询繁忙，请稍后重试', 'QUERY_BUSY', 409)
          }
          throw err
        }
      }
    } catch (err) {
      failure = err
    } finally {
      entry.taskDone = true
      cleanupSignal(entry)
      if (entry.cancelled) {
        entry.cancelFlowDone = entry.cancelFlowDone || !entry.cancelFlow
        // 取消流程完成前不释放槽位；若取消流程尚未启动（如任务自身抛 499 但未被标记），直接清理槽位
        if (entry.cancelFlow) {
          // 等 cancelFlow 的 then 里 maybeRelease
        } else {
          entry.cancelFlowDone = true
        }
        settleExternal(entry, () => entry.reject(new StudioCancelledError('查询已取消', entry.owner)))
      } else if (finalOk) {
        entry.cancelFlowDone = true
        settleExternal(entry, () => entry.resolve(value))
      } else {
        entry.cancelFlowDone = true
        settleExternal(entry, () => entry.reject(failure))
      }
      maybeRelease(lane, entry)
    }
  }

  const pump = (lane: Lane, sessionId: string): void => {
    if (lane.active) return
    while (lane.queue.length > 0) {
      const next = lane.queue.shift()!
      if (next.cancelled || next.externalSettled) continue
      void runEntry(lane, next)
      return
    }
    // 清理空 lane 防止泄漏（仅当无 active 且无 queued）
    if (lane.queue.length === 0 && !lane.active && lanes.get(sessionId) === lane) {
      lanes.delete(sessionId)
    }
  }

  const run = <T>(opts: StudioRunOptions, task: (ctx: StudioQueryTaskCtx) => Promise<T>): Promise<T> => {
    const sessionId = opts.sessionId || 'default'
    if (opts.signal?.aborted) {
      return Promise.reject(new StudioCancelledError('查询已取消', opts.owner))
    }
    const lane = laneFor(sessionId)
    const laneAbort = new AbortController()
    const combined = new AbortController()
    const clientQueryId = nextClientQueryId()
    const owner = opts.owner ?? ''
    return new Promise<T>((resolve, reject) => {
      const entry: Entry = {
        sessionId,
        owner,
        clientQueryId,
        laneAbort,
        combined,
        ...(opts.signal ? { optsSignal: opts.signal } : {}),
        task: task as (ctx: StudioQueryTaskCtx) => Promise<unknown>,
        info: { clientQueryId, owner, state: 'queued' },
        started: false,
        externalSettled: false,
        cancelled: false,
        cancelledSilently: false,
        taskDone: false,
        cancelFlow: null,
        cancelFlowDone: false,
        resolve: resolve as (v: unknown) => void,
        reject,
      }
      if (opts.signal) {
        const onAbort = (): void => cancelEntry(entry, 'caller')
        entry.onOptsAbort = onAbort
        opts.signal.addEventListener('abort', onAbort, { once: true })
      }
      lane.queue.push(entry)
      pump(lane, sessionId)
    })
  }

  const cancelOwner = (owner: string): void => {
    for (const lane of [...lanes.values()]) {
      const victims: Entry[] = []
      if (lane.active && lane.active.owner === owner) victims.push(lane.active)
      for (const e of [...lane.queue]) {
        if (e.owner === owner) victims.push(e)
      }
      for (const v of victims) cancelEntry(v, 'owner')
    }
  }

  const inspect = (sessionId: string): { active?: StudioQueryTaskInfo; pending: StudioQueryTaskInfo[] } => {
    const lane = lanes.get(sessionId || 'default')
    if (!lane) return { pending: [] }
    const out: { active?: StudioQueryTaskInfo; pending: StudioQueryTaskInfo[] } = {
      pending: lane.queue
        .filter((e) => !e.cancelled && !e.externalSettled)
        .map((e) => ({ ...e.info, state: 'queued' as const })),
    }
    if (lane.active && !lane.active.cancelled) out.active = { ...lane.active.info, state: 'running' }
    return out
  }

  return { run, cancelOwner, inspect }
}

/** 页面级默认队列实例（由 runtime.ts 惰性创建/共享）。 */
let defaultQueue: StudioQueryQueue | null = null

export function getDefaultStudioQueryQueue(): StudioQueryQueue {
  if (!defaultQueue) defaultQueue = createStudioQueryQueue()
  return defaultQueue
}

export function setDefaultStudioQueryQueue(q: StudioQueryQueue | null): void {
  defaultQueue = q
}
