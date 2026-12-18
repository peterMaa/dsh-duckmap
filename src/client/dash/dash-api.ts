/**
 * 停靠面板看板侧轻量 API（独立打包进 dash chunk；不依赖编辑器运行时）。
 * Lightweight dashboard API for the dock pane (bundled into dash chunk; no editor runtime dependency).
 */
import { studioApi, StudioApiError } from '../sql-studio/api.js'
import type { FilesReadResponse, FilesStatEntry, StudioQueryResponse, StudioViewport } from '../sql-studio/types.js'

export { studioApi, StudioApiError }

export function isFileMissingError(err: unknown): boolean {
  if (!(err instanceof StudioApiError)) return false
  return err.code === 'FILE_NOT_FOUND' || err.code === 'FILE_GONE' || err.status === 404
}

export async function readDashFile(sessionId: string | undefined, path: string): Promise<FilesReadResponse> {
  return studioApi.filesRead(sessionId, path)
}

export async function statDashFile(sessionId: string | undefined, path: string): Promise<FilesStatEntry | null> {
  const res = await studioApi.filesStat(sessionId, [path])
  return res.stats[0] ?? null
}

export function queryDashCard(
  sessionId: string | undefined,
  body: { sql: string; maxRows?: number; viewport?: StudioViewport; clientQueryId?: string },
  signal?: AbortSignal,
): Promise<StudioQueryResponse> {
  return studioApi.query(sessionId, body, signal)
}
