/**
 * 瓦片归档 / 格式探测的统一错误类型（带稳定 code，供 HTTP 与 AI 工具映射）。
 * Unified error type for tile archives / format sniffing with stable codes for HTTP and AI tool mapping.
 */

export type TileArchiveErrorCode =
  | 'TILE_ARCHIVE_INVALID'
  | 'TILE_ARCHIVE_NOT_FOUND'
  | 'TILE_FORMAT_UNSUPPORTED'
  | 'TILE_TOO_LARGE'
  | 'UNSUPPORTED_FORMAT'
  | 'EMPTY_FILE'
  | 'CORRUPT_FILE'
  | 'FILE_NOT_FOUND'
  | 'PATH_OUTSIDE_WORKSPACE'
  | 'FILE_TOO_LARGE'
  | 'PLAN_EXPIRED'
  | 'BAD_RUN_ID'
  | 'LAYER_NOT_FOUND'
  | 'TOO_MANY_LAYERS'
  | 'LAYER_SELECTION_REQUIRED'
  | 'INVALID_REQUEST'

export class TileArchiveError extends Error {
  readonly code: TileArchiveErrorCode
  constructor(code: TileArchiveErrorCode, message: string) {
    super(message)
    this.name = 'TileArchiveError'
    this.code = code
  }
}

/** 把任意异常转成可读消息。 / Convert any thrown value to a readable message. */
export function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
