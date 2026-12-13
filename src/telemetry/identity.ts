/**
 * 匿名身份与密码学派生模块：
 * - 惰性 3 层 UID 算法（仅在用户明确授权或主动提交反馈时触发，未同意期间绝对零系统探测！）
 * - 纯 64 位小写 Hex HMAC-SHA256，不可逆、零 PII、防碰撞、跨会话稳定
 * - 本地 sessionSalt 匿名化 session_id（^s_[a-f0-9]{32}$）
 * - 本地 deletionSecret 与 deletion_token_hash = sha256(uid + ':' + deletionSecret)
 * - RFC 9562 UUIDv7 生成器（零外部依赖）
 *
 * Anonymous identity and cryptography derivation module:
 * - Lazy three-tier UID algorithm (triggered only by explicit user consent or an active feedback submission; absolutely zero system probing before consent).
 * - Pure 64-bit lowercase hex HMAC-SHA256: irreversible, zero PII, collision-resistant, stable across sessions.
 * - Local sessionSalt anonymizes session_id (^s_[a-f0-9]{32}$).
 * - Local deletionSecret and deletion_token_hash = sha256(uid + ':' + deletionSecret).
 * - RFC 9562 UUIDv7 generator (zero external dependencies).
 */
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import { promisify } from 'node:util'
import type { TelemetryStoredConfig, UidSource } from './types.js'

const execFileAsync = promisify(execFile)

const UID_HMAC_KEY = 'dsh-duckmap:telemetry:uid:v1'
const MACHINE_ID_TIMEOUT_MS = 300

export interface IdentityEnvProvider {
  platform: () => NodeJS.Platform
  arch: () => string
  homedir: () => string
  totalmem: () => number
  cpus: () => Array<{ model?: string }>
  networkInterfaces: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>
  probeMachineId: () => Promise<string | null>
  randomHex: (bytes: number) => string
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

function hmacUid(material: string): string {
  return createHmac('sha256', UID_HMAC_KEY).update(material, 'utf8').digest('hex')
}

/** 过滤全零或常见虚拟/无效占位 MAC。 / Filter out all-zero and common virtual/invalid placeholder MACs. */
function isUsableMac(mac: string | undefined): mac is string {
  if (!mac) return false
  const norm = mac.trim().toLowerCase()
  if (norm === '' || norm === '00:00:00:00:00:00' || norm === 'ff:ff:ff:ff:ff:ff') return false
  return /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(norm)
}

/** Tier 1：只读探测 OS 级机器标识（受 300ms 超时保护，任何异常静默返回 null）。 / Tier 1: read-only probe of the OS-level machine identifier (guarded by a 300ms timeout; any error silently returns null). */
export async function defaultProbeMachineId(platform: NodeJS.Platform = os.platform()): Promise<string | null> {
  try {
    if (platform === 'darwin') {
      const { stdout } = await execFileAsync(
        'ioreg',
        ['-rd1', '-c', 'IOPlatformExpertDevice'],
        { timeout: MACHINE_ID_TIMEOUT_MS, maxBuffer: 64 * 1024 },
      )
      const match = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(stdout)
      const val = match?.[1]?.trim()
      return val && val.length >= 8 ? val.toLowerCase() : null
    }
    if (platform === 'linux') {
      for (const path of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        try {
          const raw = (await readFile(path, 'utf8')).trim().toLowerCase()
          if (raw.length >= 8) return raw
        } catch {
          // 尝试下一个路径 / Try the next path
        }
      }
      return null
    }
    if (platform === 'win32') {
      const { stdout } = await execFileAsync(
        'reg',
        ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
        { timeout: MACHINE_ID_TIMEOUT_MS, maxBuffer: 64 * 1024 },
      )
      const match = /MachineGuid\s+REG_SZ\s+([^\r\n]+)/i.exec(stdout)
      const val = match?.[1]?.trim()
      return val && val.length >= 8 ? val.toLowerCase() : null
    }
  } catch {
    // 沙盒/受限权限下静默降级至 Tier 2 / Tier 3 / In sandboxes/restricted permissions, silently fall back to Tier 2 / Tier 3.
  }
  return null
}

const defaultEnvProvider: IdentityEnvProvider = {
  platform: () => os.platform(),
  arch: () => os.arch(),
  homedir: () => os.homedir(),
  totalmem: () => os.totalmem(),
  cpus: () => os.cpus(),
  networkInterfaces: () => os.networkInterfaces(),
  probeMachineId: () => defaultProbeMachineId(),
  randomHex: (bytes) => randomBytes(bytes).toString('hex'),
}

/**
 * 基于「规则 + 客户端环境」派生 64 位小写 hex 匿名 UID。
 * 原始机器码/路径/MAC 仅在内存中参与一次不可逆哈希，绝不落盘、绝不外传。
 *
 * Derive a 64-bit lowercase hex anonymous UID from rules plus the client environment.
 * Raw machine code/paths/MACs participate in one irreversible in-memory hash only; never persisted or transmitted.
 */
export async function deriveAnonymousUid(
  resetEpoch: number,
  provider: IdentityEnvProvider = defaultEnvProvider,
): Promise<{ uid: string; source: UidSource }> {
  // 用户显式重置后必须脱离机器指纹，确保彻底去关联 / After an explicit user reset, detach from the machine fingerprint to guarantee complete de-association.
  if (resetEpoch > 0) {
    const seed = provider.randomHex(32)
    return { uid: hmacUid(`r1:${seed}:${resetEpoch}`), source: 'random-fallback' }
  }

  let home = ''
  try {
    home = provider.homedir()
  } catch {
    home = ''
  }
  const userScopeHash = sha256Hex(home || 'unknown-home').slice(0, 16)

  // Tier 1: OS 机器标识（同机同用户重装稳定） / Tier 1: OS machine identifier (stable across reinstalls for the same machine and user).
  const machineId = await provider.probeMachineId().catch(() => null)
  if (machineId) {
    return {
      uid: hmacUid(`m1:${machineId}:${userScopeHash}`),
      source: 'machine-id',
    }
  }

  // Tier 2: 跨平台稳定硬件/系统环境规则指纹（无外部命令） / Tier 2: cross-platform stable hardware/system environment rule fingerprint (no external commands).
  const platform = provider.platform()
  const arch = provider.arch()
  const cpuModel = (provider.cpus()[0]?.model ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
  const memGb = Math.max(0, Math.round(provider.totalmem() / 1073741824))

  let firstMacHash = ''
  try {
    const ifaces = provider.networkInterfaces()
    const macs: string[] = []
    for (const list of Object.values(ifaces)) {
      if (!list) continue
      for (const info of list) {
        if (!info.internal && isUsableMac(info.mac)) macs.push(info.mac.toLowerCase())
      }
    }
    macs.sort()
    if (macs[0]) firstMacHash = sha256Hex(macs[0]).slice(0, 16)
  } catch {
    // 忽略网卡读取失败 / Ignore network-interface read failures
  }

  if (cpuModel !== '' || firstMacHash !== '') {
    const envMaterial = `e1|${platform}|${arch}|${cpuModel}|${memGb}|${firstMacHash}|${userScopeHash}`
    return {
      uid: hmacUid(envMaterial),
      source: 'env-fingerprint',
    }
  }

  // Tier 3: 容器/受限沙盒高熵随机兜底 / Tier 3: high-entropy random fallback for containers/restricted sandboxes.
  const seed = provider.randomHex(32)
  return {
    uid: hmacUid(`r1:${seed}:0`),
    source: 'random-fallback',
  }
}

/** 惰性补齐本地身份（仅在用户授权或主动提交反馈时调用）。 / Lazily fill in the local identity (called only with user authorization or on an active feedback submission). */
export async function ensureStoredIdentity(
  cfg: TelemetryStoredConfig,
  provider: IdentityEnvProvider = defaultEnvProvider,
): Promise<{ cfg: TelemetryStoredConfig; changed: boolean }> {
  let changed = false
  let uid = cfg.uid
  let uidSource = cfg.uidSource
  let sessionSalt = cfg.sessionSalt
  let deletionSecret = cfg.deletionSecret
  let deletionTokenSynced = cfg.deletionTokenSynced

  if (!uid) {
    const derived = await deriveAnonymousUid(cfg.resetEpoch, provider)
    uid = derived.uid
    uidSource = derived.source
    deletionTokenSynced = false
    changed = true
  }
  if (!sessionSalt) {
    sessionSalt = provider.randomHex(32)
    changed = true
  }
  if (!deletionSecret) {
    deletionSecret = provider.randomHex(32)
    deletionTokenSynced = false
    changed = true
  }
  if (!changed) return { cfg, changed: false }
  return {
    changed: true,
    cfg: {
      ...cfg,
      uid,
      uidSource,
      sessionSalt,
      deletionSecret,
      deletionTokenSynced,
      updatedAt: Date.now(),
    },
  }
}

/** 重置匿名身份（自增 resetEpoch，彻底生成新 UID / sessionSalt / deletionSecret）。 / Reset the anonymous identity (increments resetEpoch and generates a fresh UID / sessionSalt / deletionSecret). */
export async function rotateStoredIdentity(
  cfg: TelemetryStoredConfig,
  provider: IdentityEnvProvider = defaultEnvProvider,
): Promise<TelemetryStoredConfig> {
  const nextEpoch = cfg.resetEpoch + 1
  const derived = await deriveAnonymousUid(nextEpoch, provider)
  return {
    ...cfg,
    uid: derived.uid,
    uidSource: derived.source,
    resetEpoch: nextEpoch,
    sessionSalt: provider.randomHex(32),
    deletionSecret: provider.randomHex(32),
    deletionTokenSynced: false,
    updatedAt: Date.now(),
  }
}

/** 本地加盐匿名化 session_id（^s_[a-f0-9]{32}$，34B ASCII）。 / Locally salt and anonymize session_id (^s_[a-f0-9]{32}$, 34B ASCII). */
export function anonymizeSessionId(rawSessionId: string | undefined | null, sessionSalt: string | null): string | null {
  if (!rawSessionId || rawSessionId.trim() === '' || !sessionSalt) return null
  const digest = createHmac('sha256', sessionSalt).update(rawSessionId.trim(), 'utf8').digest('hex').slice(0, 32)
  return `s_${digest}`
}

/** 计算云端删除验证令牌哈希：sha256(uid + ':' + deletionSecret)。 / Compute the cloud deletion-token hash: sha256(uid + ':' + deletionSecret). */
export function computeDeletionTokenHash(uid: string, deletionSecret: string): string {
  return sha256Hex(`${uid}:${deletionSecret}`)
}

/** 设置页脱敏预览（仅显示前 8 + 后 4 位）。 / Masked preview for the settings page (shows only the first 8 and last 4 characters). */
export function formatUidPreview(uid: string | null): string | null {
  if (!uid || uid.length < 16) return null
  return `${uid.slice(0, 8)}…${uid.slice(-4)}`
}

/** 生成 RFC 9562 UUIDv7（36 字节 ASCII，单调时间有序，端到端幂等键）。 / Generate an RFC 9562 UUIDv7 (36-byte ASCII, monotonically time-ordered, end-to-end idempotency key). */
export function generateUuidV7(nowMs: number = Date.now()): string {
  const ts = BigInt(Math.max(0, Math.floor(nowMs)))
  const rand = randomBytes(10)
  const bytes = new Uint8Array(16)
  // 48-bit Unix epoch ms (big-endian)
  bytes[0] = Number((ts >> 40n) & 0xffn)
  bytes[1] = Number((ts >> 32n) & 0xffn)
  bytes[2] = Number((ts >> 24n) & 0xffn)
  bytes[3] = Number((ts >> 16n) & 0xffn)
  bytes[4] = Number((ts >> 8n) & 0xffn)
  bytes[5] = Number(ts & 0xffn)
  // version 7 (0111) + 12-bit rand_a
  bytes[6] = 0x70 | ((rand[0] ?? 0) & 0x0f)
  bytes[7] = rand[1] ?? 0
  // variant 10xx + 62-bit rand_b
  bytes[8] = 0x80 | ((rand[2] ?? 0) & 0x3f)
  for (let i = 9; i < 16; i++) {
    bytes[i] = rand[i - 6] ?? 0
  }
  const hex = Buffer.from(bytes).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}
