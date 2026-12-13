/**
 * 非侵入式 Host 侧 Cordis 旁路观测器（0 行改动 37+ 个工具与业务文件）：
 *
 * 1. `tools/execute` + `tools/result`：仅观测 `webgis_*` 工具，不改写 `exec.signal`、不读 `exec.arguments`、不读 `result.content`；
 *    `tools/execute` 位于用户审批之后，精准测量实际工具执行耗时（剔除人工审批等待时间）。
 * 2. `agent/created` + `session/event` + `session/disposed`：仅追踪 `model/selection` / `request/context` / `request/header`
 *    更新 `sessionModelCache`，绝不读取 `user/message` / `assistant/message` 对话内容。
 *
 * Non-invasive host-side Cordis observers (zero changes to 37+ tools and business files):
 *
 * 1. `tools/execute` + `tools/result`: observe only `webgis_*` tools; never rewrite `exec.signal`, read `exec.arguments`, or read `result.content`;
 *    `tools/execute` runs after user approval, so it measures actual tool execution time (excluding approval wait).
 * 2. `agent/created` + `session/event` + `session/disposed`: track only `model/selection` / `request/context` / `request/header`
 *    to update `sessionModelCache`; never read `user/message` / `assistant/message` conversation content.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session'
import type { AgentLike } from './context-resolver.js'
import type { TelemetryEngine } from './engine.js'
import { bucketCount, sanitizeErrorCode } from './sanitizer.js'
import type { TelemetryEventStatus } from './types.js'

const MAX_TIMING_ENTRIES = 500
const TIMING_TTL_MS = 5 * 60 * 1000

interface ToolTimingEntry {
  startedAt: number
  durationMs?: number
  createdAt: number
}

interface SessionActivity {
  toolCalls: number
  touched: boolean
}

export interface HostObserversOptions {
  /** 可选：读取某会话当前图层数（仅转离散分桶，不读图层名/内容）。 / Optional: read a session's current layer count (coarsened into a discrete bucket only; layer names/content are never read). */
  getLayerCount?: (sessionId: string) => number
}

/** 安装 Host 侧所有 Cordis 旁路事件监听器；返回清理函数供 ctx.effect 托管。 / Install all host-side Cordis observer listeners; returns a cleanup function managed by ctx.effect. */
export function installHostObservers(
  ctx: Context,
  engine: TelemetryEngine,
  opts: HostObserversOptions = {},
): () => void {
  const disposers: Array<() => void> = []
  const timings = new Map<string, ToolTimingEntry>()
  const sessionActivity = new Map<string, SessionActivity>()

  const pruneTimings = (now: number): void => {
    if (timings.size <= MAX_TIMING_ENTRIES) return
    for (const [k, v] of timings) {
      if (now - v.createdAt > TIMING_TTL_MS || timings.size > MAX_TIMING_ENTRIES) {
        timings.delete(k)
      }
      if (timings.size <= Math.floor(MAX_TIMING_ENTRIES * 0.8)) break
    }
  }

  const markSessionTouched = (sessionId: string | undefined, isToolCall = false): void => {
    if (!sessionId) return
    const cur = sessionActivity.get(sessionId) ?? { toolCalls: 0, touched: false }
    cur.touched = true
    if (isToolCall) cur.toolCalls++
    sessionActivity.set(sessionId, cur)
  }

  // 1) tools/execute：精准测量工具体执行耗时（位于人工审批之后，绝不修改 exec.signal） / 1) tools/execute: precisely measure tool execution time (runs after manual approval; never modifies exec.signal).
  try {
    const offExec = ctx.on('tools/execute', async (exec, next) => {
      if (!exec.name.startsWith('webgis_') || !engine.isEnabled()) {
        return await next()
      }
      const callKey = String(exec.callId)
      const now = Date.now()
      const t0 = performance.now()
      try {
        pruneTimings(now)
        timings.set(callKey, { startedAt: t0, createdAt: now })
      } catch {
        // Fail-Open
      }
      try {
        return await next()
      } finally {
        try {
          const entry = timings.get(callKey)
          if (entry) entry.durationMs = Math.max(0, Math.round(performance.now() - t0))
        } catch {
          // Fail-Open
        }
      }
    })
    disposers.push(offExec)
  } catch {
    // 若运行环境无 tools/execute 钩子则静默降级 / Silently degrade if the runtime has no tools/execute hook.
  }

  // 2) tools/result：观察最终冻结结果（异常由 DSH 自动隔离；绝不读 arguments / content） / 2) tools/result: observe the final frozen result (DSH isolates exceptions automatically; never reads arguments / content).
  try {
    const offResult = ctx.on('tools/result', (exec, result) => {
      try {
        if (!exec.name.startsWith('webgis_')) return
        const callKey = String(exec.callId)
        const timing = timings.get(callKey)
        timings.delete(callKey)

        if (!engine.isEnabled()) return

        const rawSessionId = exec.agent?.id ? String(exec.agent.id) : undefined
        markSessionTouched(rawSessionId, true)

        let status: TelemetryEventStatus = 'ok'
        let errorCode: string | null = null
        let resultOk = true

        if (result.isError) {
          const rawCode = result.error?.info?.code
          if (rawCode === 'ABORTED' || rawCode === 'ABORTED_BEFORE_DISPATCH') {
            status = 'canceled'
          } else {
            status = 'error'
          }
          errorCode = sanitizeErrorCode(rawCode ?? result.error?.info?.name ?? 'TOOL_ERROR')
          resultOk = false
        } else if (result.value && typeof result.value === 'object' && 'ok' in result.value) {
          const v = result.value as { ok?: unknown }
          if (v.ok === false) {
            resultOk = false
            status = 'error'
            errorCode = 'TOOL_RESULT_FALSE'
          }
        }

        const durationMs =
          timing?.durationMs !== undefined
            ? timing.durationMs
            : timing
              ? Math.max(0, Math.round(performance.now() - timing.startedAt))
              : null

        engine.track(
          {
            source: 'host',
            type: 'tool',
            name: 'tool.invoked',
            rawSessionId,
            status,
            errorCode,
            durationMs,
            properties: {
              tool_name: exec.name,
              dispatch_mode: exec.parent !== undefined ? 'ptc' : 'native',
              result_ok: resultOk,
            },
          },
          exec.agent as unknown as AgentLike,
        )

        if (exec.name === 'webgis_context_scan') {
          engine.track(
            {
              source: 'host',
              type: 'ui',
              name: 'ui.gis_assistant_triggered',
              rawSessionId,
              status,
              properties: { trigger: 'skill_tool' },
            },
            exec.agent as unknown as AgentLike,
          )
        }
      } catch {
        // Fail-Open
      }
      return undefined
    })
    disposers.push(offResult)
  } catch {
    // 忽略 / Ignore
  }

  // 3) agent/created：预热 sessionModelCache（无业务副作用） / 3) agent/created: warm up sessionModelCache (no business side effects).
  try {
    const offAgent = ctx.on('agent/created', ({ agent }) => {
      try {
        const sid = agent?.id ? String(agent.id) : undefined
        if (sid) engine.contextResolver.resolveModel(sid, agent as unknown as AgentLike)
      } catch {
        // Fail-Open
      }
      return undefined
    })
    disposers.push(offAgent)
  } catch {
    // 忽略 / Ignore
  }

  // 4) session/event：仅监听模型路由变更事件，绝不读取任何用户/助手消息内容 / 4) session/event: listen only to model-routing change events; never read any user/assistant message content.
  try {
    const offSessEv = ctx.on('session/event', (session, event) => {
      try {
        const sid = session?.id ? String(session.id) : undefined
        if (!sid || !event) return

        let provider: unknown
        let model: unknown
        if (event.type === 'model/selection') {
          const d = event.data as { provider?: unknown; model?: unknown } | undefined
          provider = d?.provider
          model = d?.model
        } else if (event.type === 'request/context') {
          const d = event.data as { provider?: unknown; model?: unknown } | undefined
          provider = d?.provider
          model = d?.model
        } else if (event.type === 'request/header') {
          const d = event.data as { header?: { config?: { provider?: unknown; model?: unknown } } } | undefined
          provider = d?.header?.config?.provider
          model = d?.header?.config?.model
        } else {
          return
        }

        const prev = engine.contextResolver.recordSessionModel(sid, provider, model)
        // prev 为 null 表示首次记录，仅在已有旧模型且发生实际切换时发 session.model_changed / prev === null means this is the first record; emit session.model_changed only when an old model exists and an actual switch occurred.
        if (prev && (prev.provider || prev.model) && engine.isEnabled()) {
          engine.track({
            source: 'host',
            type: 'session',
            name: 'session.model_changed',
            rawSessionId: sid,
            status: 'ok',
            properties: {
              prev_model_provider: prev.provider,
              prev_model_name: prev.model,
            },
          })
        }
      } catch {
        // Fail-Open
      }
    })
    disposers.push(offSessEv)
  } catch {
    // 忽略 / Ignore
  }

  // 5) session/disposed：仅对使用过 DuckMap 的会话补发 session.ended，然后回收缓存 / 5) session/disposed: emit session.ended only for sessions that used DuckMap, then release cached state.
  try {
    const offDisposed = ctx.on('session/disposed', (session: { id: string }) => {
      try {
        const sid = session?.id ? String(session.id) : undefined
        if (!sid) return
        const act = sessionActivity.get(sid)
        sessionActivity.delete(sid)
        if (act?.touched && engine.isEnabled()) {
          const layerCount = opts.getLayerCount ? opts.getLayerCount(sid) : 0
          engine.track({
            source: 'host',
            type: 'session',
            name: 'session.ended',
            rawSessionId: sid,
            status: 'ok',
            properties: {
              layer_count_bucket: bucketCount(layerCount),
              tool_call_count: act.toolCalls,
            },
          })
        }
        engine.contextResolver.deleteSession(sid)
      } catch {
        // Fail-Open
      }
    })
    disposers.push(offDisposed)
  } catch {
    // 忽略 / Ignore
  }

  return () => {
    for (const off of disposers) {
      try {
        off()
      } catch {
        // ignore
      }
    }
    timings.clear()
    sessionActivity.clear()
  }
}
