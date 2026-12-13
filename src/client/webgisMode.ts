/**
 * GIS 对话模式状态：per-session 模式 + 为新对话暂存的 pending。 / GIS conversation mode state: per-session mode + pending mode for new conversations.
 * 单 bundle 内的模块级 store（本插件所有组件共享同一模块实例）， / Module-level store within a single bundle (all components of this plugin share one module instance),
 * 用 useSyncExternalStore 订阅。状态为临时内存态，不持久化。 / subscribed via useSyncExternalStore. State is transient in-memory and not persisted.
 */
import { useSyncExternalStore } from 'react'

export type WebgisMode = 'traditional' | 'gis'
export type SessionId = string

interface ModeState {
  /** 已定模式的会话 → 模式 / Session with a chosen mode -> mode */
  modes: Record<SessionId, WebgisMode>
  /** 尚未绑定会话的模式（新对话暂存，作用于下一个会话） / Mode not yet bound to a session (staged for a new conversation, applies to the next session) */
  pending: WebgisMode | null
}

let state: ModeState = { modes: {}, pending: null }
const listeners = new Set<() => void>()

function emit(): void {
  for (const fn of listeners) fn()
}

export const webgisModeStore = {
  getSnapshot(): ModeState {
    return state
  },
  subscribe(fn: () => void): () => void {
    listeners.add(fn)
    return () => {
      listeners.delete(fn)
    }
  },
  getMode(sessionId: string | undefined): WebgisMode | null {
    if (sessionId && state.modes[sessionId]) return state.modes[sessionId]
    return state.pending
  },
  setMode(sessionId: string | undefined, mode: WebgisMode): void {
    state = sessionId
      ? { ...state, modes: { ...state.modes, [sessionId]: mode } }
      : { ...state, pending: mode }
    emit()
  },
  /** 清除某会话的模式（离开空白会话时调用，使其下次重新选择）。 / Clear a session's mode (called when leaving a blank session so it asks again next time). */
  clearMode(sessionId: string): void {
    if (!state.modes[sessionId]) return
    const modes = { ...state.modes }
    delete modes[sessionId]
    state = { ...state, modes }
    emit()
  },
}

/** React hook：读某会话（或暂存）的模式。 / React hook: read the mode of a session (or the staged pending mode). */
export function useWebgisMode(sessionId: string | undefined): WebgisMode | null {
  return useSyncExternalStore(
    webgisModeStore.subscribe,
    () => webgisModeStore.getMode(sessionId),
  )
}
