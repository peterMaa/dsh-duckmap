/**
 * 运行上下文解析模块：
 * - plugin_version：从自身 package.json 读取（兜底构建期版本）
 * - dsh_version：4 级探测（DSH_VERSION -> 宿主 @deepseek-ai/dsh-session 等包版本 -> argv 入口包 -> 'unknown'）
 * - model_provider / model_name：4 级权威解析 + 有界 sessionModelCache 缓存（支持前端事件自动补齐）
 * - env：标准化 os / arch / locale / runtime
 *
 * Runtime context resolution module:
 * - plugin_version: read from this plugin's own package.json (falls back to the build-time version)
 * - dsh_version: 4-tier detection (DSH_VERSION -> host package versions such as @deepseek-ai/dsh-session -> argv entry package -> 'unknown')
 * - model_provider / model_name: 4-tier authoritative resolution + bounded sessionModelCache (supports automatic backfill from frontend events)
 * - env: normalized os / arch / locale / runtime
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { getOptionalHostService } from '../host-workdir.js'
import {
  MAX_MODEL_NAME_LEN,
  MAX_MODEL_PROVIDER_LEN,
  sanitizeAsciiField,
  sanitizeUtf8Field,
  sanitizeVersion,
} from './sanitizer.js'
import type { TelemetryArch, TelemetryEnv, TelemetryOs, TelemetryRuntime } from './types.js'

const FALLBACK_PLUGIN_VERSION = '0.2.2'
const MAX_MODEL_CACHE_SIZE = 500

export interface ModelPair {
  provider: string | null
  model: string | null
}

export interface AgentLike {
  id?: string
  model?: {
    current?: () => { provider?: string; model?: string } | undefined
  }
  options?: {
    provider?: string
    model?: string
  }
  session?: {
    requestContext?: () => { provider?: string; model?: string } | undefined
    requestHeader?: () => { config?: { provider?: string; model?: string } } | undefined
  }
}

function normalizeOs(raw: string): TelemetryOs {
  if (raw === 'darwin' || raw === 'win32' || raw === 'linux') return raw
  return 'unknown'
}

function normalizeArch(raw: string): TelemetryArch {
  if (raw === 'arm64' || raw === 'x64' || raw === 'ia32') return raw
  return 'unknown'
}

function normalizeLocale(raw: unknown): string {
  if (typeof raw !== 'string') return 'unknown'
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16)
  return cleaned || 'unknown'
}

/** 从本插件根目录 package.json 读取 plugin_version。 / Read plugin_version from this plugin's root package.json. */
export function detectPluginVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    // src/telemetry/ or lib/telemetry/ -> 向上两级即插件根目录 / src/telemetry/ or lib/telemetry/ -> two levels up is the plugin root directory
    for (const rel of ['../../package.json', '../package.json']) {
      try {
        const pkg = JSON.parse(readFileSync(resolve(here, rel), 'utf8')) as { name?: string; version?: string }
        if (pkg?.name === 'dsh-duckmap' && typeof pkg.version === 'string' && pkg.version.trim() !== '') {
          return sanitizeVersion(pkg.version, FALLBACK_PLUGIN_VERSION)
        }
      } catch {
        // 尝试下一级 / Try the next level
      }
    }
  } catch {
    // fallback
  }
  return FALLBACK_PLUGIN_VERSION
}

/**
 * 4 级探测 DSH 宿主版本（DSH 无公开 ctx.version API，全链路容错且绝不抛错）：
 * 1) process.env.DSH_VERSION / 符合 dsh 名的 npm_package_version
 * 2) 运行时解析宿主加载的 @deepseek-ai/dsh-session / dsh-tools / dsh-agent package.json
 * 3) 向上扫描 process.argv[1] 所在宿主入口包的 package.json
 * 4) 降级 'unknown'
 *
 * 4-tier detection of the DSH host version (DSH exposes no public ctx.version API; every path is fault-tolerant and never throws):
 * 1) process.env.DSH_VERSION / npm_package_version when the package name matches dsh
 * 2) Resolve the versions of the host-loaded @deepseek-ai/dsh-session / dsh-tools / dsh-agent package.json files at runtime
 * 3) Scan upward from the host entry package containing process.argv[1] for package.json
 * 4) Fall back to 'unknown'
 */
export function detectDshVersion(env: NodeJS.ProcessEnv = process.env): string {
  // Tier 1: 环境变量 / Tier 1: environment variables
  const envVer = env.DSH_VERSION?.trim()
  if (envVer) return sanitizeVersion(envVer, 'unknown')
  const npmName = (env.npm_package_name ?? '').toLowerCase()
  const npmVer = env.npm_package_version?.trim()
  if (npmVer && (npmName.includes('deepseek-harness') || npmName.startsWith('@deepseek-ai/dsh'))) {
    return sanitizeVersion(npmVer, 'unknown')
  }

  // Tier 2: 解析宿主已加载的 @deepseek-ai 核心包版本（同仓同版本发布） / Tier 2: resolve the @deepseek-ai core package versions already loaded by the host (released together from the same repo)
  try {
    const req = createRequire(import.meta.url)
    for (const pkgId of [
      '@deepseek-ai/dsh-session/package.json',
      '@deepseek-ai/dsh-tools/package.json',
      '@deepseek-ai/dsh-agent/package.json',
    ]) {
      try {
        const pkg = req(pkgId) as { version?: unknown }
        if (typeof pkg?.version === 'string' && pkg.version.trim() !== '') {
          return sanitizeVersion(pkg.version, 'unknown')
        }
      } catch {
        // 尝试下一个包 / Try the next package
      }
    }
  } catch {
    // 忽略 createRequire 不可用 / Ignore createRequire being unavailable
  }

  // Tier 3: 扫描宿主启动脚本 process.argv[1] 向上最近的 package.json / Tier 3: scan upward from the host startup script process.argv[1] for the nearest package.json
  try {
    const entry = process.argv[1]
    if (entry) {
      let dir = dirname(resolve(entry))
      for (let depth = 0; depth < 6; depth++) {
        try {
          const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
            name?: unknown
            version?: unknown
          }
          const name = typeof pkg.name === 'string' ? pkg.name.toLowerCase() : ''
          if (
            typeof pkg.version === 'string' &&
            pkg.version.trim() !== '' &&
            (name.includes('deepseek-harness') || name.startsWith('@deepseek-ai/dsh'))
          ) {
            return sanitizeVersion(pkg.version, 'unknown')
          }
        } catch {
          // 继续向上 / Keep walking up
        }
        const parent = dirname(dir)
        if (parent === dir) break
        dir = parent
      }
    }
  } catch {
    // 忽略 / Ignore
  }

  return 'unknown'
}

function normalizeModelPair(provider: unknown, model: unknown): ModelPair {
  return {
    provider: sanitizeAsciiField(provider, MAX_MODEL_PROVIDER_LEN),
    model: sanitizeUtf8Field(model, MAX_MODEL_NAME_LEN),
  }
}

/** 从实时 Agent 对象按 3 级权威顺序解析当前模型选型。 / Resolve the current model selection from the live Agent object using a 3-tier authoritative order. */
export function extractModelFromAgent(agent: AgentLike | undefined | null): ModelPair | null {
  if (!agent) return null
  // 1) 最权威：agent.model.current()（含动态切模） / 1) Most authoritative: agent.model.current() (includes dynamic model switching)
  try {
    const cur = agent.model?.current?.()
    if (cur && (cur.provider || cur.model)) {
      return normalizeModelPair(cur.provider, cur.model)
    }
  } catch {
    // 降级 / Fall back
  }
  // 2) 最近一次已记录请求的路由元信息 / 请求头 / 2) Routing metadata / request header of the most recently recorded request
  try {
    const rc = agent.session?.requestContext?.()
    if (rc && (rc.provider || rc.model)) {
      return normalizeModelPair(rc.provider, rc.model)
    }
    const hdr = agent.session?.requestHeader?.()?.config
    if (hdr && (hdr.provider || hdr.model)) {
      return normalizeModelPair(hdr.provider, hdr.model)
    }
  } catch {
    // 降级 / Fall back
  }
  // 3) 初始 AgentOptions 兜底（与 screenshot-utils.ts 同源） / 3) Initial AgentOptions fallback (same source as screenshot-utils.ts)
  if (agent.options && (agent.options.provider || agent.options.model)) {
    return normalizeModelPair(agent.options.provider, agent.options.model)
  }
  return null
}

export class TelemetryContextResolver {
  readonly pluginVersion: string
  readonly dshVersion: string
  private readonly osName: TelemetryOs
  private readonly archName: TelemetryArch
  private runtime: TelemetryRuntime = 'node-host'
  private locale: string = 'unknown'
  private readonly sessionModels = new Map<string, ModelPair>()

  constructor(
    private readonly ctx?: Context,
    overrides?: { pluginVersion?: string; dshVersion?: string; os?: TelemetryOs; arch?: TelemetryArch },
  ) {
    this.pluginVersion = overrides?.pluginVersion
      ? sanitizeVersion(overrides.pluginVersion, FALLBACK_PLUGIN_VERSION)
      : detectPluginVersion()
    this.dshVersion = overrides?.dshVersion ? sanitizeVersion(overrides.dshVersion, 'unknown') : detectDshVersion()
    this.osName = overrides?.os ?? normalizeOs(os.platform())
    this.archName = overrides?.arch ?? normalizeArch(os.arch())
    try {
      const sysLocale = Intl.DateTimeFormat().resolvedOptions().locale
      if (sysLocale) this.locale = normalizeLocale(sysLocale)
    } catch {
      // 保持 unknown / Keep 'unknown'
    }
  }

  /** 由 Browser 端首次通信补充客户端渲染形态（electron/web）与 UI 语言。 / Fill in the client render runtime (electron/web) and UI locale from the Browser's first communication. */
  updateClientHint(hint: { runtime?: 'electron' | 'web'; locale?: string }): void {
    if (hint.runtime === 'electron' || hint.runtime === 'web') {
      this.runtime = hint.runtime
    }
    if (typeof hint.locale === 'string' && hint.locale.trim() !== '') {
      this.locale = normalizeLocale(hint.locale)
    }
  }

  getEnv(): TelemetryEnv {
    return {
      dsh_version: this.dshVersion,
      plugin_version: this.pluginVersion,
      os: this.osName,
      arch: this.archName,
      locale: this.locale,
      runtime: this.runtime,
    }
  }

  /** 更新会话模型缓存；返回变更前的旧值（未变化返回 undefined）。 / Update the session model cache; returns the previous value (undefined when unchanged). */
  recordSessionModel(rawSessionId: string | undefined, provider: unknown, model: unknown): ModelPair | null | undefined {
    if (!rawSessionId || rawSessionId.trim() === '') return undefined
    const next = normalizeModelPair(provider, model)
    if (!next.provider && !next.model) return undefined
    const key = rawSessionId.trim()
    const prev = this.sessionModels.get(key)
    if (prev && prev.provider === next.provider && prev.model === next.model) {
      return undefined
    }
    // LRU 刷新与容量上限 / LRU refresh and capacity limit
    this.sessionModels.delete(key)
    this.sessionModels.set(key, next)
    if (this.sessionModels.size > MAX_MODEL_CACHE_SIZE) {
      const oldest = this.sessionModels.keys().next().value
      if (oldest !== undefined) this.sessionModels.delete(oldest)
    }
    return prev ?? null
  }

  getCachedModel(rawSessionId: string | undefined): ModelPair | null {
    if (!rawSessionId) return null
    return this.sessionModels.get(rawSessionId.trim()) ?? null
  }

  deleteSession(rawSessionId: string | undefined): void {
    if (!rawSessionId) return
    this.sessionModels.delete(rawSessionId.trim())
  }

  /**
   * 4 级权威解析会话模型：
   * 显式传入 agent -> 实时 ctx.get('agents').get(sessionId) -> sessionModelCache -> {null, null}
   *
   * 4-tier authoritative session-model resolution:
   * explicit agent -> live ctx.get('agents').get(sessionId) -> sessionModelCache -> {null, null}
   */
  resolveModel(rawSessionId?: string, agent?: AgentLike | null): ModelPair {
    const fromAgent = extractModelFromAgent(agent)
    if (fromAgent && (fromAgent.provider || fromAgent.model)) {
      if (rawSessionId) this.recordSessionModel(rawSessionId, fromAgent.provider, fromAgent.model)
      return fromAgent
    }
    if (rawSessionId && this.ctx) {
      const agents = getOptionalHostService<{ get?: (id: string) => AgentLike | undefined }>(this.ctx, 'agents')
      try {
        const live = agents?.get?.(rawSessionId)
        const fromLive = extractModelFromAgent(live)
        if (fromLive && (fromLive.provider || fromLive.model)) {
          this.recordSessionModel(rawSessionId, fromLive.provider, fromLive.model)
          return fromLive
        }
      } catch {
        // 忽略宿主可选服务异常 / Ignore optional host service errors
      }
    }
    const cached = this.getCachedModel(rawSessionId)
    if (cached) return cached
    return { provider: null, model: null }
  }
}
