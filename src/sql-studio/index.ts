/**
 * SQL Console 服务端 barrel（供宿主集成与单测引用）。
 * SQL Console server barrel (for host integration and unit tests).
 */
export { createSqlStudioManager, type SqlStudioManager } from './manager.js'
export { SessionConn, StudioQueryError, normalizeDuckCell, normalizeDuckRow } from './session-conn.js'
export {
  validateStudioSql,
  StudioSqlError,
  ALLOWED_FIRST_KEYWORDS,
  BANNED_KEYWORDS,
  FILE_TABLE_FUNCTIONS,
  ALLOWED_META_FUNCTIONS,
  ALLOWED_TABLE_FUNCTIONS,
  BANNED_FUNCTIONS,
  BANNED_FUNCTION_PREFIXES,
  leadingKeywordOf,
} from './sql-guard.js'
export { StudioError, toStudioError, asStudioError } from './errors.js'
export {
  registerSqlStudioExtension,
  unregisterSqlStudioExtension,
  getSqlStudioExtension,
  listSqlStudioExtensions,
  clearSqlStudioExtensions,
  getStudioCapabilities,
  getStudioUiExtensions,
  collectStudioQueryGuards,
  collectStudioExecuteHooks,
  notifyStudioSessionDisposed,
  BASE_STUDIO_CAPABILITIES,
  type SqlStudioExtension,
  type StudioUiExtension,
  type StudioQueryGuard,
  type StudioExecuteHook,
} from './extensions.js'
export * as limits from './limits.js'
export * from './types.js'
export { addWorkspaceMount, removeMountEntry, refreshMountEntry, releaseAllMounts, getAttachRegistrySnapshot, clearAttachRegistryForTest, attachAliasFor, XLS_LEGACY_MESSAGE } from './mounts.js'
export { listWorkspaceDir, resolveWorkspaceFile, resolveWorkspaceContext } from './fs-browse.js'
export { probeService, addService, loadService, removeService, listServiceCatalogItems, serviceToCatalogItem, ensureServicesForQuery, wmsQueryService } from './services.js'
export { mountResultLayer, buildFeaturesFromRows, previewRelationGeometry, inspectGeometryColumns } from './result-layer.js'
