/**
 * 输入框预填：导入来自其它会话的工程后，把「引用原会话」文本放进 composer 草稿，
 * 由用户确认后自己点发送（不自动提交、不消耗模型回合）。
 * Composer draft prefill: after importing a project from another session, insert "reference source session"
 * text into the composer draft for user confirmation (never auto-submits or consumes a model turn).
 *
 * 依赖 DSH 客户端服务（均为可选访问，缺失时返回 false 并只打日志）：
 * Relies on optional DSH client services (returns false and logs if unavailable):
 * - `conversation.input`（SessionInputResolver）：for(actx).setDraft(text) 直接替换草稿；
 *   或 requestDraftInitialization(binding, { prompt }) 作为导航前/未挂载时的兜底。
 *   `conversation.input`: `for(actx).setDraft(text)` replaces draft directly, or `requestDraftInitialization` as pre-mount fallback.
 * - `sessions.scope(id)` / `sessions.binding(id)`：取会话作用域 ctx 与绑定。
 *   `sessions.scope(id)` / `sessions.binding(id)`: obtain session-scoped context and binding.
 */

import type { Context } from '@deepseek-ai/cordis'

type DraftInitializationOptions = { prompt?: string; whenDraftExists?: 'replace' | 'append' | 'keep' }

interface InputTargetLike {
  setDraft?: (text: string) => void
  state?: { get?: () => { draft?: unknown } | undefined }
}

interface ConversationInputLike {
  for?: (actx: unknown) => InputTargetLike
  requestDraftInitialization?: (binding: unknown, options: DraftInitializationOptions) => unknown
}

interface SessionsLike {
  scope?: (id: string) => unknown
  binding?: (id: string) => unknown
}

let bound: Context | null = null

/** 由客户端 apply 绑定一次（后续所有预填共用）。 / Bound once by client `apply` and shared across all subsequent prefill calls. */
export function bindComposerPrefill(ctx: Context): void {
  bound = ctx
}

function serviceOf(key: string): unknown {
  if (!bound) return undefined
  const holder = bound as unknown as { get?: (name: string) => unknown } & Record<string, unknown>
  try {
    const viaGet = typeof holder.get === 'function' ? holder.get(key) : undefined
    if (viaGet !== undefined && viaGet !== null) return viaGet
  } catch {
    /* 服务未挂载：走属性兜底 / Service not mounted: fall back to property lookup */
  }
  return holder[key]
}

/**
 * 把文本填进指定会话的输入框草稿。
 * Insert text into the specified session's composer draft.
 * @returns 是否已成功填入（false 表示宿主没有可用的输入框接口）。 / True if inserted (false if host input API is unavailable).
 */
export function prefillComposerDraft(sessionId: string | undefined, text: string): boolean {
  if (!bound || text.trim() === '') return false
  const input = (serviceOf('conversation') as { input?: ConversationInputLike } | undefined)?.input
  const sessions = serviceOf('sessions') as SessionsLike | undefined
  if (!input) {
    console.warn('[dsh-duckmap] 输入框预填不可用：缺少 conversation.input 服务')
    return false
  }
  try {
    const actx = sessionId ? sessions?.scope?.(sessionId) : undefined
    if (actx && typeof input.for === 'function') {
      const target = input.for(actx)
      if (typeof target?.setDraft === 'function') {
        // 输入框已有内容时不覆盖：追加在末尾（setDraft 会重建草稿，文本保留）。 / Append to end when draft already has text instead of overwriting.
        const current = typeof target.state?.get === 'function' ? target.state.get()?.draft : ''
        const draft = typeof current === 'string' ? current : ''
        if (draft.includes(text.trim())) return true // 重复导入不重复插入 / Avoid duplicate insertion on repeated import
        const next = draft.trim() === '' ? text : `${draft.replace(/\s+$/, '')}\n\n${text}`
        target.setDraft(next)
        return true
      }
    }
    const binding = sessionId ? sessions?.binding?.(sessionId) : undefined
    if (binding && typeof input.requestDraftInitialization === 'function') {
      input.requestDraftInitialization(binding, { prompt: text, whenDraftExists: 'append' })
      return true
    }
  } catch (err) {
    console.warn('[dsh-duckmap] 输入框预填失败', err)
  }
  return false
}
