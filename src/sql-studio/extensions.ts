/**
 * SQL Studio Open Core 扩展槽（v0.4 Pro 插件非侵入扩展点）。
 * SQL Studio Open Core extension slots (non-invasive extension points for v0.4 Pro plugins).
 *
 * Pro 插件通过 `registerSqlStudioExtension(ext)` 注册能力声明、查询守卫（只能追加拒绝）、
 * 执行钩子、自定义 UI 占位声明与会话销毁回调；OSS 内核永远不依赖任何闭源/Pro 实现。
 */
import type { StudioGuardContext } from './types.js'

export type StudioGuardVerdict = { ok: true } | { ok: false; code: string; message: string }

export interface StudioQueryGuard {
  id: string
  check: (sql: string, ctx: StudioGuardContext) => StudioGuardVerdict | Promise<StudioGuardVerdict>
}

export interface StudioExecuteHookContext {
  sessionId: string
  sql: string
  statementKind: string
  /** 允许扩展记录附加状态（不会回传给内核做权限决策）。 / Mutable bag for extension bookkeeping only. */
  meta?: Record<string, unknown>
}

export interface StudioExecuteHook {
  id: string
  beforeExecute?: (ctx: StudioExecuteHookContext) => void | Promise<void>
  afterExecute?: (ctx: StudioExecuteHookContext, result: { rowCount: number; elapsedMs: number; error?: string }) => void | Promise<void>
}

export interface StudioUiExtension {
  id: string
  /** 可插入的 UI 槽位名，例如 `editorToolbar` / `catalogSections` / `resultTabs`。 */
  slot: 'editorToolbar' | 'catalogSections' | 'resultTabs' | 'contextMenu' | (string & {})
  title: string
  /** 仅当内核声明了该能力时显示。 */
  requiredCapability?: string
}

export interface StudioMountHandlerContext {
  sessionId: string
  workspaceRoot: string
  rawPath: string
  realPath: string
  extension: string
}

export interface StudioMountHandler {
  id: string
  /** 负责的外部文件扩展名（小写含点，如 `.geojson`）。 */
  extensions: string[]
  /** 返回 false 表示不支持，交给内置流程。 */
  handle?: (ctx: StudioMountHandlerContext) => Promise<{ handled: boolean; message?: string }>
}

export interface SqlStudioExtension {
  id: string
  name?: string
  version?: string
  capabilities?: string[]
  ui?: StudioUiExtension[]
  queryGuards?: StudioQueryGuard[]
  executeHooks?: StudioExecuteHook[]
  mountHandlers?: StudioMountHandler[]
  /** 可选：自定义 SQL 执行实现（Pro 能力，如多表 Join / AI SQL 代理）。 */
  customExecute?: (ctx: StudioExecuteHookContext, next: () => Promise<unknown>) => Promise<unknown>
  onSessionDisposed?: (sessionId: string) => void
}

/**
 * OSS 内核声明的基准能力（与 HTTP 契约 `capabilities` 对齐）。
 * Baseline capabilities declared by the OSS core (aligned with the HTTP contract `capabilities`).
 */
export const BASE_STUDIO_CAPABILITIES = [
  'sql.select',
  'sql.profile',
  'mount.result.oss',
  'services.wfs',
  'services.ogc-features',
  'services.arcgis',
  'wms.point',
  'sql-editor',
  'catalog',
  'virtual-result',
  'charts',
  'overview',
  'export',
  'result-to-map',
  'queryable-services',
  'wfs',
  'ogc-api-features',
  'arcgis-featureserver',
  'wms-point-query',
  'i18n',
] as const

const registry = new Map<string, SqlStudioExtension>()

export function registerSqlStudioExtension(ext: SqlStudioExtension): () => void {
  if (!ext || typeof ext.id !== 'string' || !ext.id.trim()) {
    throw new Error('SqlStudioExtension 需要非空 id')
  }
  registry.set(ext.id, ext)
  return () => {
    if (registry.get(ext.id) === ext) registry.delete(ext.id)
  }
}

export function unregisterSqlStudioExtension(id: string): boolean {
  return registry.delete(id)
}

export function getSqlStudioExtension(id: string): SqlStudioExtension | undefined {
  return registry.get(id)
}

export function listSqlStudioExtensions(): SqlStudioExtension[] {
  return [...registry.values()]
}

export function clearSqlStudioExtensions(): void {
  registry.clear()
}

export function getStudioCapabilities(): string[] {
  const caps = new Set<string>(BASE_STUDIO_CAPABILITIES)
  for (const ext of registry.values()) {
    for (const c of ext.capabilities ?? []) caps.add(c)
  }
  return [...caps]
}

export function getStudioUiExtensions(capabilities?: Iterable<string>): StudioUiExtension[] {
  const caps = capabilities ? new Set(capabilities) : new Set(getStudioCapabilities())
  const out: StudioUiExtension[] = []
  for (const ext of registry.values()) {
    for (const ui of ext.ui ?? []) {
      if (ui.requiredCapability && !caps.has(ui.requiredCapability)) continue
      out.push(ui)
    }
  }
  return out
}

/** 收集全部扩展守卫（只读校验阶段追加拒绝）。 / Collect all extension guards (append-only rejections). */
export function collectStudioQueryGuards(): StudioQueryGuard[] {
  const out: StudioQueryGuard[] = []
  for (const ext of registry.values()) {
    for (const g of ext.queryGuards ?? []) out.push(g)
  }
  return out
}

export function collectStudioExecuteHooks(): StudioExecuteHook[] {
  const out: StudioExecuteHook[] = []
  for (const ext of registry.values()) {
    for (const h of ext.executeHooks ?? []) out.push(h)
  }
  return out
}

export async function runStudioBeforeExecuteHooks(ctx: StudioExecuteHookContext): Promise<void> {
  for (const h of collectStudioExecuteHooks()) {
    if (h.beforeExecute) await h.beforeExecute(ctx)
  }
}

export async function runStudioAfterExecuteHooks(
  ctx: StudioExecuteHookContext,
  result: { rowCount: number; elapsedMs: number; error?: string },
): Promise<void> {
  for (const h of collectStudioExecuteHooks()) {
    if (h.afterExecute) {
      try {
        await h.afterExecute(ctx, result)
      } catch {
        // 扩展后置钩子失败不影响查询结果返回 / Extension post-hooks must not break query responses
      }
    }
  }
}

export function notifyStudioSessionDisposed(sessionId: string): void {
  for (const ext of registry.values()) {
    try {
      ext.onSessionDisposed?.(sessionId)
    } catch {
      // 销毁回调失败不影响清理 / Disposal hook failures must not block cleanup
    }
  }
}
