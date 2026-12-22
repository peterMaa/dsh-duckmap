/**
 * SQL Console HTTP 路由：/webgis/sql-studio/*（信任围栏由 index.ts 统一处理）。
 * SQL Console HTTP routes under /webgis/sql-studio/* (trust fence handled centrally in index.ts).
 */
import { json, jsonError, jsonErrorWithDetails, readBody } from './http-utils.js'
import { route, type RouteDef, type RouteHandler } from './route-shared.js'
import { StudioError, toStudioError } from './sql-studio/errors.js'
import {
  STUDIO_MAX_FILE_WRITE_BODY_BYTES,
  STUDIO_MAX_MOUNT_BODY_BYTES,
  STUDIO_MAX_QUERY_BODY_BYTES,
  STUDIO_MAX_SERVICE_BODY_BYTES,
  STUDIO_MAX_SMALL_BODY_BYTES,
  STUDIO_MAX_WMS_BODY_BYTES,
} from './sql-studio/limits.js'
import {
  deleteWorkspaceDoc,
  listWorkspaceDocs,
  readWorkspaceDoc,
  renameWorkspaceDoc,
  statWorkspaceDocs,
  writeWorkspaceDoc,
} from './sql-studio/workspace-files.js'
import { removeHtmlPanesBySourcePath, updateHtmlPanePathsInState } from './html-panes.js'
import type { StudioViewport, StudioWmsQueryBody } from './sql-studio/types.js'

type Body = Record<string, unknown>

async function readJsonObject(
  req: Parameters<RouteHandler>[0],
  res: Parameters<RouteHandler>[1],
  maxBytes: number,
): Promise<Body | null> {
  const ct = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'].toLowerCase() : ''
  if (ct && !ct.includes('application/json')) {
    jsonError(res, 400, 'Content-Type 必须为 application/json', 'BAD_REQUEST')
    return null
  }
  let raw: string
  try {
    raw = await readBody(req, maxBytes)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('过大')) {
      jsonError(res, 413, `请求体超过 ${maxBytes} 字节上限`, 'BODY_TOO_LARGE')
    } else {
      jsonError(res, 400, '读取请求体失败', 'BAD_REQUEST')
    }
    return null
  }
  if (!raw.trim()) {
    jsonError(res, 400, '请求体不能为空', 'BAD_REQUEST')
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    jsonError(res, 400, '请求体不是合法 JSON', 'BAD_REQUEST')
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    jsonError(res, 400, '请求体必须是 JSON 对象', 'BAD_REQUEST')
    return null
  }
  return parsed as Body
}

function sendError(res: Parameters<RouteHandler>[1], err: unknown): void {
  const e = toStudioError(err)
  const status = e.status >= 400 && e.status <= 599 ? e.status : 400
  jsonErrorWithDetails(res, status, e.message, e.code, e.details)
}

const CLIENT_QUERY_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

async function requireWorkDir(api: Parameters<RouteHandler>[6], sessionId: string | undefined, cwdHint?: string): Promise<string> {
  const dir = await api.sqlStudio.sessionWorkDir(sessionKey(sessionId), cwdHint)
  if (!dir) throw new StudioError('WORKSPACE_NOT_FOUND', '当前会话没有可用的工作区目录', 400)
  return dir
}

function sessionKey(sessionId: string | undefined): string {
  return sessionId && sessionId.trim() ? sessionId : 'anon'
}

function optStr(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

export const handleSqlStudioCatalog: RouteHandler = async (_req, res, _u, _p, sessionId, _state, api) => {
  try {
    const catalog = await api.sqlStudio.catalog(sessionKey(sessionId))
    json(res, catalog)
  } catch (err) {
    sendError(res, err)
  }
}

export const handleSqlStudioStatus: RouteHandler = async (_req, res, _u, _p, sessionId, _state, api) => {
  try {
    const status = await api.sqlStudio.status(sessionKey(sessionId))
    json(res, status)
  } catch (err) {
    sendError(res, err)
  }
}

export const handleSqlStudioQuery: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_QUERY_BODY_BYTES)
  if (!body) return
  let clientQueryId: string | undefined
  if (body.clientQueryId !== undefined) {
    if (typeof body.clientQueryId !== 'string' || !CLIENT_QUERY_ID_RE.test(body.clientQueryId)) {
      jsonErrorWithDetails(res, 400, 'clientQueryId 格式非法（需匹配 ^[A-Za-z0-9_-]{1,64}$）', 'BAD_REQUEST')
      return
    }
    clientQueryId = body.clientQueryId
  }
  try {
    const viewport = body.viewport && typeof body.viewport === 'object' && !Array.isArray(body.viewport)
      ? (body.viewport as StudioViewport)
      : undefined
    const out = await api.sqlStudio.query(sessionKey(sessionId), {
      sql: typeof body.sql === 'string' ? body.sql : '',
      ...(body.maxRows !== undefined ? { maxRows: Number(body.maxRows) } : {}),
      ...(viewport ? { viewport } : {}),
      ...(optStr(body.cwdHint) ? { cwdHint: optStr(body.cwdHint) } : {}),
      ...(clientQueryId ? { clientQueryId } : {}),
    })
    json(res, out)
  } catch (err) {
    sendError(res, err)
  }
}

export const handleSqlStudioCancel: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SMALL_BODY_BYTES)
  if (!body) return
  try {
    const queryId = typeof body.queryId === 'string' && body.queryId
      ? body.queryId
      : (typeof body.clientQueryId === 'string' ? body.clientQueryId : '')
    const out = await api.sqlStudio.cancel(sessionKey(sessionId), queryId)
    json(res, out)
  } catch (err) {
    sendError(res, err)
  }
}

export const handleSqlStudioProfile: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_QUERY_BODY_BYTES)
  if (!body) return
  try {
    const out = await api.sqlStudio.profile(sessionKey(sessionId), {
      target: body.target,
      ...(optStr(body.cwdHint) ? { cwdHint: optStr(body.cwdHint) } : {}),
    })
    json(res, out)
  } catch (err) {
    sendError(res, err)
  }
}

export const handleSqlStudioMountResult: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_QUERY_BODY_BYTES)
  if (!body) return
  try {
    const out = await api.sqlStudio.mountResult(sessionKey(sessionId), {
      sql: typeof body.sql === 'string' ? body.sql : '',
      ...(optStr(body.name) ? { name: optStr(body.name) } : {}),
      ...(optStr(body.cwdHint) ? { cwdHint: optStr(body.cwdHint) } : {}),
    })
    api.bumpActivateGis(sessionId)
    json(res, { ok: true, ...out })
  } catch (err) {
    sendError(res, err)
  }
}

export const handleSqlStudioLayersSync: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SMALL_BODY_BYTES)
  if (!body) return
  try {
    const out = await api.sqlStudio.syncLayer(sessionKey(sessionId), typeof body.layerId === 'string' ? body.layerId : '')
    json(res, out)
  } catch (err) {
    sendError(res, err)
  }
}

export const handleSqlStudioFsList: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_MOUNT_BODY_BYTES)
  if (!body) return
  try {
    const out = await api.sqlStudio.fsList(sessionKey(sessionId), {
      ...(typeof body.dir === 'string' ? { dir: body.dir } : {}),
      ...(optStr(body.cwdHint) ? { cwdHint: optStr(body.cwdHint) } : {}),
    })
    json(res, out)
  } catch (err) {
    sendError(res, err)
  }
}

export const handleSqlStudioMountsAdd: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_MOUNT_BODY_BYTES)
  if (!body) return
  try {
    const out = await api.sqlStudio.mountsAdd(sessionKey(sessionId), {
      path: typeof body.path === 'string' ? body.path : '',
      ...(typeof body.sheet === 'string' ? { sheet: body.sheet } : {}),
      ...(optStr(body.cwdHint) ? { cwdHint: optStr(body.cwdHint) } : {}),
    })
    json(res, { ok: true, mount: out.mounts[0], mounts: out.mounts, ...(out.warnings ? { warnings: out.warnings } : {}) })
  } catch (err) {
    sendError(res, err)
  }
}

export const handleSqlStudioMountsRemove: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SMALL_BODY_BYTES)
  if (!body) return
  try {
    const out = await api.sqlStudio.mountsRemove(sessionKey(sessionId), typeof body.mountId === 'string' ? body.mountId : '')
    json(res, { ...out, ok: true })
  } catch (err) {
    sendError(res, err)
  }
}

export const handleSqlStudioMountsRefresh: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SMALL_BODY_BYTES)
  if (!body) return
  try {
    const out = await api.sqlStudio.mountsRefresh(
      sessionKey(sessionId),
      typeof body.mountId === 'string' ? body.mountId : '',
      optStr(body.cwdHint),
    )
    json(res, { ok: true, ...out })
  } catch (err) {
    sendError(res, err)
  }
}


export const handleSqlStudioDatabasesAttach: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_MOUNT_BODY_BYTES)
  if (!body) return
  try {
    const out = await api.sqlStudio.attachDatabase(sessionKey(sessionId), {
      path: typeof body.path === 'string' ? body.path : '',
      ...(optStr(body.cwdHint) ? { cwdHint: optStr(body.cwdHint) } : {}),
    })
    json(res, { ok: true, ...out })
  } catch (err) {
    sendError(res, err)
  }
}

export const handleSqlStudioDatabasesDetach: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SMALL_BODY_BYTES)
  if (!body) return
  try {
    const out = await api.sqlStudio.detachDatabase(
      sessionKey(sessionId),
      typeof body.alias === 'string' ? body.alias : '',
      optStr(body.cwdHint),
    )
    json(res, out)
  } catch (err) {
    sendError(res, err)
  }
}

export const handleSqlStudioDatabasesRefresh: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SMALL_BODY_BYTES)
  if (!body) return
  try {
    const out = await api.sqlStudio.refreshDatabase(
      sessionKey(sessionId),
      typeof body.alias === 'string' ? body.alias : '',
      optStr(body.cwdHint),
    )
    json(res, { ok: true, ...out })
  } catch (err) {
    sendError(res, err)
  }
}

export const handleSqlStudioDatabasesSave: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_MOUNT_BODY_BYTES)
  if (!body) return
  try {
    const out = await api.sqlStudio.saveDatabase(sessionKey(sessionId), {
      path: typeof body.path === 'string' ? body.path : '',
      ...(body.overwrite === true ? { overwrite: true } : {}),
      ...(optStr(body.cwdHint) ? { cwdHint: optStr(body.cwdHint) } : {}),
    })
    json(res, { ok: true, ...out })
  } catch (err) {
    sendError(res, err)
  }
}

export const handleSqlStudioServicesProbe: RouteHandler = async (req, res, _u, _p, _sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SERVICE_BODY_BYTES)
  if (!body) return
  try {
    const out = await api.sqlStudio.servicesProbe({
      url: typeof body.url === 'string' ? body.url : '',
      ...(typeof body.kind === 'string' && body.kind ? { kind: body.kind } : {}),
      ...(typeof body.version === 'string' && body.version ? { version: body.version } : {}),
    })
    json(res, out)
  } catch (err) {
    sendError(res, err)
  }
}

export const handleSqlStudioServicesAdd: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SERVICE_BODY_BYTES)
  if (!body) return
  try {
    const out = await api.sqlStudio.servicesAdd(sessionKey(sessionId), {
      url: typeof body.url === 'string' ? body.url : '',
      kind: typeof body.kind === 'string' ? body.kind : '',
      layerId: typeof body.layerId === 'string' ? body.layerId : '',
      ...(optStr(body.name) ? { name: optStr(body.name) } : {}),
      ...(body.rowCap !== undefined ? { rowCap: Number(body.rowCap) } : {}),
      ...(optStr(body.version) ? { version: optStr(body.version) } : {}),
    })
    json(res, { ok: true, ...out })
  } catch (err) {
    sendError(res, err)
  }
}

export const handleSqlStudioServicesRemove: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SMALL_BODY_BYTES)
  if (!body) return
  try {
    const out = await api.sqlStudio.servicesRemove(sessionKey(sessionId), typeof body.serviceId === 'string' ? body.serviceId : '')
    json(res, { ...out, ok: true })
  } catch (err) {
    sendError(res, err)
  }
}

export const handleSqlStudioServicesLoad: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SERVICE_BODY_BYTES)
  if (!body) return
  try {
    const out = await api.sqlStudio.servicesLoad(sessionKey(sessionId), {
      serviceId: typeof body.serviceId === 'string' ? body.serviceId : '',
      bbox: body.bbox,
      ...(body.zoom !== undefined ? { zoom: Number(body.zoom) } : {}),
    })
    json(res, { ok: true, ...out })
  } catch (err) {
    sendError(res, err)
  }
}

export const handleSqlStudioWmsQuery: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_WMS_BODY_BYTES)
  if (!body) return
  try {
    const out = await api.sqlStudio.wmsQuery(sessionKey(sessionId), body as unknown as StudioWmsQueryBody)
    json(res, out)
  } catch (err) {
    sendError(res, err)
  }
}

export const handleSqlStudioItemsGeometry: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_MOUNT_BODY_BYTES)
  if (!body) return
  try {
    const item = body.item && typeof body.item === 'object' && !Array.isArray(body.item)
      ? (body.item as { kind?: string; id?: string; sqlName?: string })
      : {}
    const out = await api.sqlStudio.itemsGeometry(sessionKey(sessionId), {
      item,
      ...(body.limit !== undefined ? { limit: Number(body.limit) } : {}),
    })
    json(res, out)
  } catch (err) {
    sendError(res, err)
  }
}

/* ------------------------------------------------------------------ */
/* 工作区文档文件路由 F1-F6 / Workspace document file routes           */
/* ------------------------------------------------------------------ */

export const handleSqlStudioFilesList: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SMALL_BODY_BYTES)
  if (!body) return
  try {
    const root = await requireWorkDir(api, sessionId, optStr(body.cwdHint))
    const out = await listWorkspaceDocs(root, {
      ...(typeof body.dir === 'string' ? { dir: body.dir } : {}),
      ...(body.maxDepth !== undefined ? { maxDepth: Number(body.maxDepth) } : {}),
      ...(body.limit !== undefined ? { limit: Number(body.limit) } : {}),
    })
    json(res, out)
  } catch (err) {
    sendError(res, err)
  }
}

export const handleSqlStudioFilesRead: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SMALL_BODY_BYTES)
  if (!body) return
  try {
    const root = await requireWorkDir(api, sessionId, optStr(body.cwdHint))
    const out = await readWorkspaceDoc(root, typeof body.path === 'string' ? body.path : '')
    json(res, out)
  } catch (err) {
    sendError(res, err)
  }
}

export const handleSqlStudioFilesWrite: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_FILE_WRITE_BODY_BYTES)
  if (!body) return
  try {
    const root = await requireWorkDir(api, sessionId, optStr(body.cwdHint))
    const out = await writeWorkspaceDoc(root, {
      path: typeof body.path === 'string' ? body.path : '',
      content: body.content as string,
      ...(body.kind !== undefined ? { kind: body.kind as string } : {}),
      ...(body.expectedMtimeMs !== undefined ? { expectedMtimeMs: body.expectedMtimeMs as number | null } : {}),
      ...(body.expectedHash !== undefined ? { expectedHash: body.expectedHash as string } : {}),
      ...(body.createDirs !== undefined ? { createDirs: body.createDirs === true } : {}),
    })
    json(res, out)
  } catch (err) {
    sendError(res, err)
  }
}

export const handleSqlStudioFilesRename: RouteHandler = async (req, res, _u, _p, sessionId, state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SMALL_BODY_BYTES)
  if (!body) return
  try {
    const root = await requireWorkDir(api, sessionId, optStr(body.cwdHint))
    const out = await renameWorkspaceDoc(root, {
      from: typeof body.from === 'string' ? body.from : '',
      to: typeof body.to === 'string' ? body.to : '',
      ...(body.expectedMtimeMs !== undefined ? { expectedMtimeMs: body.expectedMtimeMs as number | null } : {}),
      ...(body.overwrite !== undefined ? { overwrite: body.overwrite === true } : {}),
      ...(body.createDirs !== undefined ? { createDirs: body.createDirs === true } : {}),
    })
    const panesUpdated = updateHtmlPanePathsInState(state, out.from, out.to, out.meta.mtimeMs)
    json(res, { ...out, panesUpdated })
  } catch (err) {
    sendError(res, err)
  }
}

export const handleSqlStudioFilesDelete: RouteHandler = async (req, res, _u, _p, sessionId, state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SMALL_BODY_BYTES)
  if (!body) return
  try {
    const root = await requireWorkDir(api, sessionId, optStr(body.cwdHint))
    const out = await deleteWorkspaceDoc(root, {
      path: typeof body.path === 'string' ? body.path : '',
      ...(body.expectedMtimeMs !== undefined ? { expectedMtimeMs: body.expectedMtimeMs as number | null } : {}),
    })
    const panesRemoved = removeHtmlPanesBySourcePath(state, out.path)
    json(res, { ok: true, path: out.path, panesRemoved })
  } catch (err) {
    sendError(res, err)
  }
}

export const handleSqlStudioFilesStat: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SMALL_BODY_BYTES)
  if (!body) return
  try {
    const root = await requireWorkDir(api, sessionId, optStr(body.cwdHint))
    const out = await statWorkspaceDocs(root, body.paths)
    json(res, out)
  } catch (err) {
    sendError(res, err)
  }
}

/** SQL Console 路由表（spread 进 index.ts 的 routeDefs）。 */
export function sqlStudioRouteDefs(): RouteDef[] {
  return [
    route('GET', '/webgis/sql-studio/catalog', handleSqlStudioCatalog),
    route('GET', '/webgis/sql-studio/status', handleSqlStudioStatus),
    route('POST', '/webgis/sql-studio/query', handleSqlStudioQuery),
    route('POST', '/webgis/sql-studio/cancel', handleSqlStudioCancel),
    route('POST', '/webgis/sql-studio/files/list', handleSqlStudioFilesList),
    route('POST', '/webgis/sql-studio/files/read', handleSqlStudioFilesRead),
    route('POST', '/webgis/sql-studio/files/write', handleSqlStudioFilesWrite),
    route('POST', '/webgis/sql-studio/files/rename', handleSqlStudioFilesRename),
    route('POST', '/webgis/sql-studio/files/delete', handleSqlStudioFilesDelete),
    route('POST', '/webgis/sql-studio/files/stat', handleSqlStudioFilesStat),
    route('POST', '/webgis/sql-studio/profile', handleSqlStudioProfile),
    route('POST', '/webgis/sql-studio/mount-result', handleSqlStudioMountResult),
    route('POST', '/webgis/sql-studio/layers/sync', handleSqlStudioLayersSync),
    route('POST', '/webgis/sql-studio/fs/list', handleSqlStudioFsList),
    route('POST', '/webgis/sql-studio/mounts/add', handleSqlStudioMountsAdd),
    route('POST', '/webgis/sql-studio/mounts/remove', handleSqlStudioMountsRemove),
    route('POST', '/webgis/sql-studio/mounts/refresh', handleSqlStudioMountsRefresh),
    route('POST', '/webgis/sql-studio/databases/attach', handleSqlStudioDatabasesAttach),
    route('POST', '/webgis/sql-studio/databases/detach', handleSqlStudioDatabasesDetach),
    route('POST', '/webgis/sql-studio/databases/refresh', handleSqlStudioDatabasesRefresh),
    route('POST', '/webgis/sql-studio/databases/save', handleSqlStudioDatabasesSave),
    route('POST', '/webgis/sql-studio/services/probe', handleSqlStudioServicesProbe),
    route('POST', '/webgis/sql-studio/services/add', handleSqlStudioServicesAdd),
    route('POST', '/webgis/sql-studio/services/remove', handleSqlStudioServicesRemove),
    route('POST', '/webgis/sql-studio/services/load', handleSqlStudioServicesLoad),
    route('POST', '/webgis/sql-studio/wms/query', handleSqlStudioWmsQuery),
    route('POST', '/webgis/sql-studio/items/geometry', handleSqlStudioItemsGeometry),
  ]
}
