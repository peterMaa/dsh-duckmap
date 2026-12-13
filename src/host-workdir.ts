/**
 * Cordis 4 宿主可选服务安全读取 & 会话工作区目录解析（零 @deepseek-ai/dsh-tools 运行时依赖）。
 * Safe optional host service lookup in Cordis 4 & session workspace directory resolution (zero runtime dependency on @deepseek-ai/dsh-tools).
 *
 * 背景：Cordis 4.0.2+ 对未在插件 `inject` 中声明的服务属性施加访问护栏——直接读 `ctx.agents` /
 * `ctx.workingDirectory` / `ctx.sessions` / `ctx.sessionQuery` 会同步抛出
 * `Error: cannot get property "..." without inject`。
 * 本模块统一经 Cordis 官方反射 API `ctx.get(serviceName)` 访问可选宿主服务，
 * 并严格按「DSH 用户工作区根目录（添加工作区 ⌘O / 工作区文件 ⌘P）」优先顺序解析，
 * 拒绝 DSH 内部会话存储目录（如 `~/.dsh/sessions/...`），绝不静默回退 `process.cwd()`。
 * Context: Cordis 4.0.2+ guards access to undeclared `inject` properties—reading `ctx.agents` /
 * `ctx.workingDirectory` / `ctx.sessions` / `ctx.sessionQuery` directly throws synchronously.
 * This module accesses optional host services via `ctx.get(serviceName)`, resolves the user's DSH workspace root
 * in strict priority order, rejects internal DSH storage paths (`~/.dsh/sessions/...`), and never silently falls back to `process.cwd()`.
 */
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve as resolvePath } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'

/** 工作区目录解析命中来源（供路由日志与诊断）。 / Source that resolved the workspace directory (for route logging and diagnostics). */
export type WorkDirSource =
  | 'workspace-registry'
  | 'session-header'
  | 'agent-session-header'
  | 'session-query-header'
  | 'agent-workdir'
  | 'session-query-projection'
  | 'client-cwd-hint'
  | 'default-directory'

export interface ResolvedWorkDir {
  dir: string
  source: WorkDirSource
}

const INTERNAL_DSH_SEGMENTS_RE = /(?:^|[\\/])\.dsh[\\/](?:sessions|storage|state|cache|logs|plugins|credentials|db|tmp)(?:[\\/]|$)/i

/** 判断候选路径是否指向 DSH 内部存储/会话目录（如 `~/.dsh` 或 `~/.dsh/sessions/...`）。 / Check if a candidate path points inside internal DSH storage/session directories (e.g., `~/.dsh` or `~/.dsh/sessions/...`). */
export function isInternalDshDir(candidate: string): boolean {
  const trimmed = candidate.trim()
  if (!trimmed) return true
  if (INTERNAL_DSH_SEGMENTS_RE.test(trimmed)) return true
  try {
    const resolved = resolvePath(trimmed)
    const dshHome = resolvePath(homedir(), '.dsh')
    if (resolved === dshHome) return true
    const rel = relative(dshHome, resolved)
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      const firstSeg = rel.split(/[\\/]/)[0]?.toLowerCase() ?? ''
      if (['sessions', 'storage', 'state', 'cache', 'logs', 'plugins', 'credentials', 'db', 'tmp'].includes(firstSeg)) {
        return true
      }
    }
  } catch {
    // 忽略路径解析异常 / Ignore path resolution errors
  }
  return false
}

/** 规范化并校验候选工作区目录：必须为绝对路径且非 DSH 内部目录。 / Normalize and validate candidate workspace directory: must be an absolute path outside internal DSH directories. */
function acceptWorkspaceDir(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (!isAbsolute(trimmed) && !/^[a-zA-Z]:[\\/]/.test(trimmed)) return undefined
  if (isInternalDshDir(trimmed)) return undefined
  return trimmed
}

/** 安全读取未在 inject 中声明的 Cordis 宿主服务（避免触发 Cordis 4.0.2+ 护栏报错）。 / Safely access an optional Cordis host service not declared in `inject` (avoids Cordis 4.0.2+ property guard errors). */
export function getOptionalHostService<T = unknown>(ctx: Context | undefined, name: string): T | undefined {
  if (!ctx) return undefined
  try {
    const getter = (ctx as unknown as { get?: (serviceName: string) => unknown }).get
    if (typeof getter === 'function') {
      return getter.call(ctx, name) as T | undefined
    }
    // 兼容单元测试传入的纯 mock ctx 对象（无 ctx.get 方法） / Compatible with plain mock ctx objects in unit tests (where ctx.get is absent)
    return (ctx as unknown as Record<string, unknown>)[name] as T | undefined
  } catch {
    return undefined
  }
}

/**
 * 解析当前会话对应的「DSH 用户工作区根目录」（返回命中路径与来源），严格按工作区权威顺序回退：
 * 1. 工作空间注册表（`workspaceRegistry.list()` 匹配 `sessionIds` —— 与「添加工作区 ⌘O」1:1 绑定）
 * 2. 已加载 Session 头（`sessions.get(sessionId)?.header?.cwd` —— 与「工作区文件 ⌘P」同源，创建时经 realpath 校验）
 * 3. 活跃 Agent 绑定的 Session 头（`agents.get(sessionId)?.session?.header?.cwd`）
 * 4. 会话查询头（`sessionQuery.observeSession(sessionId)` 的 `header.cwd`）
 * 5. 活跃 Agent 动态工作目录（`agents.get(sessionId)` + `workingDirectory.ensure(live)`）
 * 6. 会话查询投影目录（`sessionQuery.observeSession(sessionId)` 的 `projections.values.workingDirectory`）
 * 7. 客户端校验提示（`clientCwdHint`，来自客户端 `SessionSummary.cwd`，须为真实存在的本地目录且非内部目录）
 * 8. 宿主默认工作目录（`workingDirectory.defaultDirectory`）
 *
 * 所有来源均过滤相对路径及 `~/.dsh/sessions/...` 等内部目录；全部未命中时返回 `undefined`（绝不静默回退 `process.cwd()`）。
 *
 * Resolve the DSH user workspace root directory for the current session (returning path and source) in strict authoritative order:
 * 1. Workspace registry (`workspaceRegistry.list()` matching `sessionIds`, 1:1 with "Add Workspace Cmd+O")
 * 2. Loaded session header (`sessions.get(sessionId)?.header?.cwd`, same source as "Workspace Files Cmd+P")
 * 3. Active agent's session header (`agents.get(sessionId)?.session?.header?.cwd`)
 * 4. Session query header (`sessionQuery.observeSession(sessionId)` -> `header.cwd`)
 * 5. Active agent dynamic working directory (`agents.get(sessionId)` + `workingDirectory.ensure(live)`)
 * 6. Session query projected working directory (`projections.values.workingDirectory`)
 * 7. Client-provided hint (`clientCwdHint` from `SessionSummary.cwd`, verified to exist locally and not internal)
 * 8. Host default working directory (`workingDirectory.defaultDirectory`)
 *
 * Relative paths and internal `~/.dsh/sessions/...` directories are rejected at every step; returns `undefined` if none match (never falls back to `process.cwd()`).
 */
export async function resolveSessionWorkDirDetailed(
  ctx: Context | undefined,
  sessionId: string | undefined,
  clientCwdHint?: string,
): Promise<ResolvedWorkDir | undefined> {
  const sid = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : undefined

  const workingDirectory = getOptionalHostService<{
    ensure?: (agent: unknown, signal?: AbortSignal) => Promise<string>
    defaultDirectory?: string
  }>(ctx, 'workingDirectory')

  let queryProjectionDir: string | undefined

  if (sid) {
    // 1. 工作空间注册表（最权威的用户工作区根目录，与左侧「添加工作区 ⌘O」完全一致） / 1. Workspace registry (most authoritative user workspace root, matches "Add Workspace Cmd+O")
    const workspaceRegistry = getOptionalHostService<{
      list?: () => Array<{ path?: unknown; sessionIds?: unknown }>
    }>(ctx, 'workspaceRegistry')
    if (workspaceRegistry?.list) {
      try {
        const list = workspaceRegistry.list()
        if (Array.isArray(list)) {
          const hit = list.find(
            (w) => Array.isArray(w?.sessionIds) && w.sessionIds.includes(sid),
          )
          const dir = acceptWorkspaceDir(hit?.path)
          if (dir) return { dir, source: 'workspace-registry' }
        }
      } catch {
        // 继续尝试其余来源 / Continue trying remaining sources
      }
    }

    // 2. 已加载 Session 的不可变 header.cwd（与右侧「工作区文件 ⌘P」同源，不受运行期 cd 偏移） / 2. Immutable header.cwd of loaded Session (same source as "Workspace Files Cmd+P", unaffected by runtime cd)
    const sessions = getOptionalHostService<{
      get?: (id: string) => { header?: { cwd?: unknown } } | undefined
    }>(ctx, 'sessions')
    if (sessions?.get) {
      try {
        const dir = acceptWorkspaceDir(sessions.get(sid)?.header?.cwd)
        if (dir) return { dir, source: 'session-header' }
      } catch {
        // 继续尝试其余来源 / Continue trying remaining sources
      }
    }

    // 3. 活跃 Agent 对象自带的 session.header.cwd / 3. Active Agent's session.header.cwd
    const agents = getOptionalHostService<{
      get?: (id: string) => { session?: { header?: { cwd?: unknown } } } | undefined
    }>(ctx, 'agents')
    let liveAgent: { session?: { header?: { cwd?: unknown } } } | undefined
    if (agents?.get) {
      try {
        liveAgent = agents.get(sid)
        const dir = acceptWorkspaceDir(liveAgent?.session?.header?.cwd)
        if (dir) return { dir, source: 'agent-session-header' }
      } catch {
        // 继续尝试其余来源 / Continue trying remaining sources
      }
    }

    // 4. SessionQuery 观察视图：优先读 header.cwd（工作区根目录），顺手缓存 projection workingDirectory 备选 / 4. SessionQuery observed view: prefer header.cwd (workspace root) and cache projected workingDirectory as fallback
    const sessionQuery = getOptionalHostService<{
      observeSession?: (id: string) => Promise<{
        header?: { cwd?: unknown }
        projections?: { values?: { workingDirectory?: unknown } }
        dispose?: () => void
        [Symbol.dispose]?: () => void
      } | undefined>
    }>(ctx, 'sessionQuery')
    if (sessionQuery?.observeSession) {
      let obs:
        | {
            header?: { cwd?: unknown }
            projections?: { values?: { workingDirectory?: unknown } }
            dispose?: () => void
            [Symbol.dispose]?: () => void
          }
        | undefined
      try {
        obs = await sessionQuery.observeSession(sid)
        const headerDir = acceptWorkspaceDir(obs?.header?.cwd)
        if (headerDir) return { dir: headerDir, source: 'session-query-header' }
        queryProjectionDir = acceptWorkspaceDir(obs?.projections?.values?.workingDirectory)
      } catch {
        // 继续尝试其余来源 / Continue trying remaining sources
      } finally {
        try {
          if (obs) {
            const disposer = obs[Symbol.dispose] ?? obs.dispose
            if (typeof disposer === 'function') disposer.call(obs)
          }
        } catch { /* ignore */ }
      }
    }

    // 5. 活跃 Agent 动态工作目录（agents.get + workingDirectory.ensure） / 5. Active Agent dynamic working directory (agents.get + workingDirectory.ensure)
    if (liveAgent && workingDirectory?.ensure) {
      try {
        const dir = acceptWorkspaceDir(await workingDirectory.ensure(liveAgent))
        if (dir) return { dir, source: 'agent-workdir' }
      } catch {
        // 继续尝试其余来源 / Continue trying remaining sources
      }
    }

    // 6. SessionQuery 投影 workingDirectory 兜底 / 6. Fallback to SessionQuery projected workingDirectory
    if (queryProjectionDir) {
      return { dir: queryProjectionDir, source: 'session-query-projection' }
    }
  }

  // 7. 客户端校验提示（来自 useSessions 的 SessionSummary.cwd；必须为真实存在的本地目录且非内部目录） / 7. Client hint (from useSessions SessionSummary.cwd; must be an existing local non-internal directory)
  const hintDir = acceptWorkspaceDir(clientCwdHint)
  if (hintDir) {
    try {
      if (existsSync(hintDir) && statSync(hintDir).isDirectory()) {
        return { dir: hintDir, source: 'client-cwd-hint' }
      }
    } catch {
      // 不可达目录忽略 / Ignore unreachable directory
    }
  }

  // 8. DSH 配置的默认工作目录（仍排除内部目录；未命中则返回 undefined，禁止静默落到 process.cwd()） / 8. DSH configured default working directory (still excludes internal dirs; returns undefined if unmatched, never process.cwd())
  const defaultDir = acceptWorkspaceDir(workingDirectory?.defaultDirectory)
  if (defaultDir) {
    return { dir: defaultDir, source: 'default-directory' }
  }

  return undefined
}

/** 解析当前会话对应的真实工作区目录（字符串简版，供无需来源信息的调用方复用）。 / Resolve the real workspace directory path for the current session (string shorthand when source metadata is unneeded). */
export async function resolveSessionWorkDir(
  ctx: Context | undefined,
  sessionId: string | undefined,
  clientCwdHint?: string,
): Promise<string | undefined> {
  return (await resolveSessionWorkDirDetailed(ctx, sessionId, clientCwdHint))?.dir
}

/** 安全读取会话标题（经 ctx.get 访问 sessionQuery，不触发 Cordis inject 护栏）。 / Safely read session title (accesses sessionQuery via ctx.get without triggering Cordis inject guard). */
export async function readSessionTitleSafe(
  ctx: Context | undefined,
  sessionId: string | undefined,
): Promise<string> {
  const sid = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : undefined
  if (!sid) return ''
  try {
    const q = getOptionalHostService<{
      readTitle?: (id: string) => Promise<{ title?: unknown } | undefined>
    }>(ctx, 'sessionQuery')
    const snap = await q?.readTitle?.(sid)
    return typeof snap?.title === 'string' ? snap.title : ''
  } catch {
    return ''
  }
}
