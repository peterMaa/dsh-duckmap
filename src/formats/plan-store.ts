/**
 * Plan Store：inspect → load 的校验计划缓存。
 * - runId 随机 64 hex（32 字节）；绑定 sessionKey；TTL 10 分钟 + LRU 上限 64；
 * - 记录 realpath 固化结果，加载前再次校验（防符号链接切换 TOCTOU）；
 * - 上传/解压临时目录 `os.tmpdir()/dsh-duckmap-plan-<runId>/` 随计划过期/完成清理。
 * Plan store for inspect -> load plans: random runId, session binding, 10-min TTL + LRU,
 * realpath pinning with re-verification (TOCTOU guard), and temp-dir cleanup.
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, rmSync, realpathSync, statSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { TileArchiveError, errMessage } from '../tiles/errors.js'
import type { FormatId, InspectHttpResult } from './types.js'

export const PLAN_TTL_MS = 10 * 60_000
export const PLAN_MAX_ENTRIES = 64
export const PLAN_RUN_ID_RE = /^[a-f0-9]{32,64}$/
const PLAN_TMP_PREFIX = 'dsh-duckmap-plan-'

export interface PlanRecord {
  runId: string
  sessionKey: string
  createdAt: number
  lastAccess: number
  expiresAt: number
  workspaceOnly: boolean
  workspaceRoot?: string | null
  /** 显示用绝对路径 / display absolute path */
  displayPath: string
  /** 固化的真实路径（realpath） / pinned realpath */
  realPath: string
  fileName: string
  format: FormatId
  inspect: InspectHttpResult
  /** 上传临时目录（清理时递归删除） / upload temp dir (removed on cleanup) */
  tempDir?: string
  sizeBytes?: number
  sourceKind: 'local' | 'upload'
}

export interface PlanInput {
  runId?: string
  sessionKey: string
  workspaceOnly: boolean
  workspaceRoot?: string | null
  displayPath: string
  realPath: string
  fileName: string
  format: FormatId
  inspect: Omit<InspectHttpResult, 'runId'>
  tempDir?: string
  sizeBytes?: number
  sourceKind?: 'local' | 'upload'
}

const plans = new Map<string, PlanRecord>()

export function sessionKeyOf(sessionId: string | null | undefined): string {
  const s = typeof sessionId === 'string' ? sessionId.trim() : ''
  return s || 'anon'
}

export function allocateRunId(): string {
  return randomBytes(32).toString('hex')
}

export function isPathInside(root: string, child: string): boolean {
  const rel = relative(root, child)
  if (rel === '') return true
  return !rel.startsWith('..') && !isAbsolute(rel)
}

/** 是否允许清理的临时目录（仅 dsh-duckmap-plan-* 位于系统临时目录下）。 / Guard: only delete plan temp dirs under os.tmpdir(). */
function isPlanTempDir(dir: string, runId: string): boolean {
  try {
    const abs = resolve(dir)
    const parent = resolve(tmpdir())
    return abs.startsWith(parent) && basename(abs).startsWith(PLAN_TMP_PREFIX) && abs.includes(runId)
  } catch {
    return false
  }
}

function cleanupTempDir(rec: Pick<PlanRecord, 'tempDir' | 'runId'>): void {
  if (!rec.tempDir) return
  if (!isPlanTempDir(rec.tempDir, rec.runId)) return
  try { rmSync(rec.tempDir, { recursive: true, force: true }) } catch { /* ignore */ }
}

function dispose(rec: PlanRecord): void {
  cleanupTempDir(rec)
  plans.delete(rec.runId)
}

/** 清理过期记录（每次 create/get 时顺带执行）。 / Sweep expired records (invoked on create/get). */
export function sweepPlans(now = Date.now()): number {
  let removed = 0
  for (const rec of [...plans.values()]) {
    if (rec.expiresAt <= now) {
      dispose(rec)
      removed += 1
    }
  }
  return removed
}

/** 为上传文件创建临时目录与安全文件名（调用方随后写入字节）。 / Prepare a temp workspace for an uploaded file (caller writes bytes next). */
export function prepareUploadTemp(fileName: string): { runId: string; tempDir: string; fileName: string; filePath: string } {
  const runId = allocateRunId()
  const tempDir = join(tmpdir(), `${PLAN_TMP_PREFIX}${runId}`)
  mkdirSync(tempDir, { recursive: true, mode: 0o700 })
  const safe = safeUploadFileName(fileName)
  const filePath = join(tempDir, safe)
  return { runId, tempDir, fileName: safe, filePath }
}

export function safeUploadFileName(fileName: string): string {
  const base = basename(String(fileName ?? '').replace(/\\/g, '/'))
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').replace(/^\.+/, '').trim()
  return cleaned || 'upload.dat'
}

export function createPlan(input: PlanInput): PlanRecord {
  sweepPlans()
  const runId = input.runId && PLAN_RUN_ID_RE.test(input.runId) ? input.runId : allocateRunId()
  const now = Date.now()
  // LRU 上限：优先淘汰最久未访问的 / LRU cap: evict least-recently-used
  if (!plans.has(runId) && plans.size >= PLAN_MAX_ENTRIES) {
    const sorted = [...plans.values()].sort((a, b) => a.lastAccess - b.lastAccess)
    const evictCount = plans.size - PLAN_MAX_ENTRIES + 1
    for (let i = 0; i < evictCount && i < sorted.length; i++) dispose(sorted[i]!)
  }
  const inspect: InspectHttpResult = { ...input.inspect, runId } as InspectHttpResult
  const rec: PlanRecord = {
    runId,
    sessionKey: input.sessionKey,
    createdAt: now,
    lastAccess: now,
    expiresAt: now + PLAN_TTL_MS,
    workspaceOnly: input.workspaceOnly,
    ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
    displayPath: input.displayPath,
    realPath: input.realPath,
    fileName: input.fileName,
    format: input.format,
    inspect,
    ...(input.tempDir ? { tempDir: input.tempDir } : {}),
    ...(input.sizeBytes !== undefined ? { sizeBytes: input.sizeBytes } : {}),
    sourceKind: input.sourceKind ?? 'local',
  }
  plans.set(runId, rec)
  return rec
}

function planExpiredError(): TileArchiveError {
  return new TileArchiveError('PLAN_EXPIRED', '图层选择已过期（超过 10 分钟或服务已重启），请重新选择文件加载')
}

/** 取出计划（校验 session 绑定 + TTL）；过期/不存在/会话不符统一返回 PLAN_EXPIRED。 / Get a plan (session + TTL checked); returns PLAN_EXPIRED uniformly. */
export function getPlan(runId: string, sessionKey: string): PlanRecord {
  sweepPlans()
  if (typeof runId !== 'string' || !PLAN_RUN_ID_RE.test(runId)) throw planExpiredError()
  const rec = plans.get(runId)
  if (!rec) throw planExpiredError()
  if (rec.sessionKey !== sessionKey) throw planExpiredError()
  rec.lastAccess = Date.now()
  return rec
}

export function peekPlan(runId: string): PlanRecord | undefined {
  return plans.get(runId)
}

/** 释放计划（可选清理上传临时目录）。 / Delete a plan (optionally cleaning its upload temp dir). */
export function releasePlan(runId: string, opts: { removeTemp?: boolean } = {}): boolean {
  const rec = plans.get(runId)
  if (!rec) return false
  if (opts.removeTemp !== false) cleanupTempDir(rec)
  plans.delete(runId)
  return true
}

/** 加载前再次校验源文件仍在且 realpath 未变（TOCTOU）；workspaceOnly 时复验工作区边界。 / Re-verify source existence + pinned realpath before loading (TOCTOU). */
export async function verifyPlanSource(plan: PlanRecord): Promise<string> {
  let real: string
  try {
    const st = await stat(plan.realPath)
    if (!st.isFile() && !st.isDirectory()) {
      throw new TileArchiveError('FILE_NOT_FOUND', `源文件不存在：${plan.displayPath}`)
    }
    real = await realpath(plan.realPath)
  } catch (err) {
    if (err instanceof TileArchiveError) throw err
    throw new TileArchiveError('FILE_NOT_FOUND', `源文件不存在或无法访问：${plan.displayPath}（${errMessage(err)}）`)
  }
  if (real !== plan.realPath) {
    throw new TileArchiveError('CORRUPT_FILE', '源文件路径在探测后被修改（疑似符号链接切换），请重新选择文件加载')
  }
  if (plan.workspaceOnly && plan.workspaceRoot) {
    if (!isPathInside(plan.workspaceRoot, real)) {
      throw new TileArchiveError('PATH_OUTSIDE_WORKSPACE', `文件路径超出工作区范围：${plan.displayPath}`)
    }
  }
  return real
}

/** 同步版本（测试/内部用）。 / Synchronous variant (tests/internal). */
export function verifyPlanSourceSync(plan: PlanRecord): string {
  let real: string
  try {
    const st = statSync(plan.realPath)
    if (!st.isFile() && !st.isDirectory()) throw new Error('not file or dir')
    real = realpathSync(plan.realPath)
  } catch {
    throw new TileArchiveError('FILE_NOT_FOUND', `源文件不存在或无法访问：${plan.displayPath}`)
  }
  if (real !== plan.realPath) {
    throw new TileArchiveError('CORRUPT_FILE', '源文件路径在探测后被修改（疑似符号链接切换），请重新选择文件加载')
  }
  if (plan.workspaceOnly && plan.workspaceRoot && !isPathInside(plan.workspaceRoot, real)) {
    throw new TileArchiveError('PATH_OUTSIDE_WORKSPACE', `文件路径超出工作区范围：${plan.displayPath}`)
  }
  return real
}

export function planStoreSize(): number {
  return plans.size
}

export function __resetPlanStoreForTests(): void {
  for (const rec of [...plans.values()]) dispose(rec)
  plans.clear()
}
