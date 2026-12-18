/**
 * 惰性加载 dash chunk 的共享助手（客户端跨组件缓存同一 Promise，失败可重试）。
 * Shared lazy loader for the dash chunk (caches one Promise module-wide, retryable on failure).
 */
import { ensure } from '../chunk-loader.js'

let promise: Promise<Record<string, unknown>> | null = null

export function loadDashChunk(): Promise<Record<string, unknown>> {
  if (!promise) {
    promise = ensure('dash').catch((err) => {
      promise = null
      throw err
    })
  }
  return promise
}
