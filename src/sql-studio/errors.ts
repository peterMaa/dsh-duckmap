/**
 * SQL Console 统一业务错误（携带 HTTP 状态与错误码）。
 * Unified SQL Console business error carrying an HTTP status and an error code.
 */
export class StudioError extends Error {
  readonly code: string
  readonly status: number
  /** 可选结构化详情（如校验错误列表、当前冲突版本）。 / Optional structured details (validation errors, current conflicting version). */
  readonly details?: unknown
  constructor(code: string, message: string, status = 400, details?: unknown) {
    super(message)
    this.name = 'StudioError'
    this.code = code
    this.status = status
    if (details !== undefined) this.details = details
  }
}

export interface StudioErrorLike {
  code: string
  message: string
  status: number
  details?: unknown
}

/** 将任意异常规范化为 `{ code, message, status, details? }`（用于 HTTP 路由错误响应）。 */
export function toStudioError(err: unknown): StudioErrorLike {
  if (err && typeof err === 'object') {
    const e = err as { code?: unknown; status?: unknown; message?: unknown; details?: unknown }
    if (typeof e.code === 'string' && typeof e.message === 'string') {
      const status = typeof e.status === 'number' ? e.status : 400
      return e.details !== undefined
        ? { code: e.code, message: e.message, status, details: e.details }
        : { code: e.code, message: e.message, status }
    }
  }
  if (err instanceof Error) return { code: 'SQL_ERROR', message: err.message, status: 400 }
  return { code: 'INTERNAL_ERROR', message: String(err), status: 500 }
}

/** 用于把任意错误包装为 StudioError（保留已有 code/status/details）。 */
export function asStudioError(err: unknown, fallbackCode = 'SQL_ERROR', fallbackStatus = 400): StudioError {
  if (err && typeof err === 'object') {
    const e = err as { code?: unknown; status?: unknown; message?: unknown; details?: unknown }
    if (typeof e.code === 'string' && typeof e.message === 'string') {
      const status = typeof e.status === 'number' ? e.status : fallbackStatus
      return new StudioError(e.code, e.message, status, e.details)
    }
  }
  return new StudioError(fallbackCode, err instanceof Error ? err.message : String(err), fallbackStatus)
}
