/**
 * 遥测持久化配置读写（~/.dsh/webgis-telemetry.json，原子写 + 0o600 权限 + 环境变量硬覆盖）。
 *
 * 严格默认关闭（Opt-in）：文件不存在、字段缺失或 JSON 损坏一律回退 enabled=false。
 *
 * Read/write of the persisted telemetry config (~/.dsh/webgis-telemetry.json, atomic writes + 0o600 permissions + hard env-var overrides).
 *
 * Strictly opt-in: a missing file, missing fields, or corrupted JSON all fall back to enabled=false.
 */
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { randomBytes } from 'node:crypto'
import {
  DEFAULT_TELEMETRY_ENDPOINT,
  TELEMETRY_CONSENT_VERSION,
  type ConsentStatus,
  type TelemetryStoredConfig,
  type UidSource,
} from './types.js'

export const DEFAULT_TELEMETRY_CONFIG_FILE = join(homedir(), '.dsh', 'webgis-telemetry.json')
export const DEFAULT_TELEMETRY_WAL_FILE = join(homedir(), '.dsh', 'webgis-telemetry-queue.jsonl')
export const DEFAULT_TELEMETRY_FEEDBACK_WAL_FILE = join(homedir(), '.dsh', 'webgis-feedback-queue.jsonl')

const HEX_64_RE = /^[a-f0-9]{64}$/
const VALID_CONSENT: ReadonlySet<string> = new Set<ConsentStatus>(['unset', 'granted', 'declined'])
const VALID_UID_SOURCE: ReadonlySet<string> = new Set<UidSource>(['machine-id', 'env-fingerprint', 'random-fallback'])

export function defaultStoredConfig(): TelemetryStoredConfig {
  return {
    enabled: false,
    consentStatus: 'unset',
    consentVersion: TELEMETRY_CONSENT_VERSION,
    uid: null,
    uidAlgoVersion: 1,
    uidSource: null,
    resetEpoch: 0,
    sessionSalt: null,
    deletionSecret: null,
    deletionTokenSynced: false,
    updatedAt: 0,
  }
}

/** 环境变量或插件静态配置是否强制禁用遥测（最高优先级，不可被 UI 覆盖）。 / Whether telemetry is force-disabled by an environment variable or static plugin config (highest priority, cannot be overridden by the UI). */
export function isTelemetryLockedByEnv(
  configDisabled?: boolean,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (configDisabled === true) return true
  const dnt = (env.DO_NOT_TRACK ?? '').trim().toLowerCase()
  if (dnt === '1' || dnt === 'true') return true
  const explicit = (env.DUCKMAP_TELEMETRY_DISABLED ?? '').trim().toLowerCase()
  if (explicit === '1' || explicit === 'true') return true
  return false
}

/** 解析最终生效的采集端点（环境变量 > 插件配置 > 默认端点）。 / Resolve the effective collection endpoint (env var > plugin config > default endpoint). */
export function resolveTelemetryEndpoint(
  configEndpoint?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw = (env.DUCKMAP_TELEMETRY_ENDPOINT ?? configEndpoint ?? DEFAULT_TELEMETRY_ENDPOINT).trim()
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return DEFAULT_TELEMETRY_ENDPOINT
    }
    return parsed.toString().replace(/\/+$/, '')
  } catch {
    return DEFAULT_TELEMETRY_ENDPOINT
  }
}

/** 严格解析持久化配置；任何异常或非法字段均保守降级为默认关闭。 / Strictly parse the persisted config; any error or invalid field conservatively falls back to disabled-by-default. */
export function parseStoredConfig(raw: string): TelemetryStoredConfig {
  const base = defaultStoredConfig()
  try {
    const data = JSON.parse(raw) as Record<string, unknown>
    if (!data || typeof data !== 'object') return base
    const consentStatus: ConsentStatus =
      typeof data.consentStatus === 'string' && VALID_CONSENT.has(data.consentStatus)
        ? (data.consentStatus as ConsentStatus)
        : 'unset'
    // 仅当显式 granted 且 enabled===true 时才开启 / Enable only when explicitly granted and enabled===true
    const enabled = data.enabled === true && consentStatus === 'granted'
    const uid = typeof data.uid === 'string' && HEX_64_RE.test(data.uid) ? data.uid : null
    const uidSource: UidSource | null =
      typeof data.uidSource === 'string' && VALID_UID_SOURCE.has(data.uidSource)
        ? (data.uidSource as UidSource)
        : null
    const resetEpoch =
      typeof data.resetEpoch === 'number' && Number.isInteger(data.resetEpoch) && data.resetEpoch >= 0
        ? data.resetEpoch
        : 0
    const sessionSalt =
      typeof data.sessionSalt === 'string' && HEX_64_RE.test(data.sessionSalt)
        ? data.sessionSalt
        : null
    const deletionSecret =
      typeof data.deletionSecret === 'string' && HEX_64_RE.test(data.deletionSecret)
        ? data.deletionSecret
        : null
    return {
      enabled,
      consentStatus,
      consentVersion:
        typeof data.consentVersion === 'string' && data.consentVersion.trim() !== ''
          ? data.consentVersion.trim().slice(0, 16)
          : TELEMETRY_CONSENT_VERSION,
      uid,
      uidAlgoVersion:
        typeof data.uidAlgoVersion === 'number' && Number.isInteger(data.uidAlgoVersion) && data.uidAlgoVersion >= 1
          ? data.uidAlgoVersion
          : 1,
      uidSource,
      resetEpoch,
      sessionSalt,
      deletionSecret,
      deletionTokenSynced: data.deletionTokenSynced === true && uid !== null && deletionSecret !== null,
      updatedAt: typeof data.updatedAt === 'number' && Number.isFinite(data.updatedAt) ? data.updatedAt : 0,
    }
  } catch {
    return base
  }
}

export async function readTelemetryConfig(file = DEFAULT_TELEMETRY_CONFIG_FILE): Promise<TelemetryStoredConfig> {
  try {
    const raw = await readFile(file, 'utf8')
    return parseStoredConfig(raw)
  } catch {
    return defaultStoredConfig()
  }
}

/** 原子写配置（tmp + rename，文件权限 0o600，防止并发写损坏或明文泄露本地 deletionSecret）。 / Atomically write the config (tmp + rename, file mode 0o600) to prevent corruption from concurrent writes or plaintext leakage of the local deletionSecret. */
export async function writeTelemetryConfig(
  cfg: TelemetryStoredConfig,
  file = DEFAULT_TELEMETRY_CONFIG_FILE,
): Promise<void> {
  const dir = dirname(file)
  await mkdir(dir, { recursive: true })
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  const payload = JSON.stringify(cfg, null, 2)
  try {
    await writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, file)
    await chmod(file, 0o600).catch(() => {})
  } catch (err) {
    await unlink(tmp).catch(() => {})
    throw err
  }
}
