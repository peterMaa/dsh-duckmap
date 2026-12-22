/**
 * 会话级 SQL Console 标签切片缓存（模块级、按 sessionId 隔离）：
 * 关闭 Studio 后重新打开或组件卸载重挂时保留未保存标签（I10），跨会话不串数据（S5）。
 * Session-scoped Studio tab slice store keyed by sessionId (module-level, survives unmount/remount).
 */
import type { StudioTab } from './tabs.js'

export interface StudioSessionSlice {
  tabs: StudioTab[]
  activeTabId: number
  nextTabId: number
}

const slices = new Map<string, StudioSessionSlice>()

export const studioSessionStore = {
  get(sessionId: string): StudioSessionSlice | undefined {
    return slices.get(sessionId)
  },
  set(sessionId: string, slice: StudioSessionSlice): void {
    slices.set(sessionId, slice)
  },
  delete(sessionId: string): void {
    slices.delete(sessionId)
  },
  clear(): void {
    slices.clear()
  },
  has(sessionId: string): boolean {
    return slices.has(sessionId)
  },
  size(): number {
    return slices.size
  },
}

export function sessionStoreKey(sessionId: string | undefined): string {
  return sessionId && sessionId.length > 0 ? sessionId : 'default'
}
