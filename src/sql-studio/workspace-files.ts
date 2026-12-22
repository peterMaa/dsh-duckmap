/**
 * SQL Console 文档工作文件服务（.sql / .nb / .dash）：
 * - 严格工作区边界（workspaceOnly + realpath + 逐段 lstat 拒绝符号链接逃逸 + 拒绝隐藏段/.dsh/node_modules）
 * - 扩展名白名单、按类型大小上限、schema 校验
 * - O_EXCL 临时文件 + rename 原子写、进程内按路径互斥锁、expectedMtimeMs/expectedHash 乐观锁
 * - 发现式目录遍历（深度 ≤4，跳过隐藏/node_modules/temp/dist/build/target/__pycache__ 等）
 */
import { createHash, randomBytes } from 'node:crypto'
import { promises as fs, type Stats } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve as resolvePath } from 'node:path'
import {
  DOC_KIND_LIMITS,
  MAX_SQL_FILE_BYTES,
  parseDocText,
  validateSqlText,
  docKindFromExt,
  type DocValidationError,
  type DocValidationResult,
  type WorkspaceDocKind,
  type NotebookFile,
  type DashboardFile,
  MAX_NB_FILE_BYTES,
  MAX_DASH_FILE_BYTES,
} from '../studio-docs/index.js'
import { StudioError } from './errors.js'
import { isPathWithin, resolveWorkspaceContext, type WorkspaceContext } from './fs-browse.js'
import {
  STUDIO_FILES_DISCOVERY_DEPTH,
  STUDIO_FILES_LIST_LIMIT,
  STUDIO_MAX_FILES_STAT,
} from './limits.js'
import type {
  FilesListResponse,
  FilesReadResponse,
  FilesStatEntry,
  FilesStatResponse,
  FilesWriteResponse,
  WorkspaceDocKind as TypesWorkspaceDocKind,
  WorkspaceDocMeta,
  WorkspaceDocValidation,
} from './types.js'

export type { WorkspaceDocKind }

const MAX_PATH_LEN = 1024
const MAX_SEGMENTS = 12
const MAX_SEGMENT_CHARS = 120
const CONTROL_RE = /[\x00-\x1f\x7f]/
const SEGMENT_BAD_CHARS_RE = /[<>:"|?*\\/\x00-\x1f\x7f]/
const SKIP_DIR_NAMES = new Set(['node_modules', 'temp', 'dist', 'build', 'target', '__pycache__'])
const CLIENT_QUERY_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

function err(code: string, message: string, status: number, details?: unknown): StudioError {
  return new StudioError(code, message, status, details)
}

function isErrno(err: unknown, code: string): boolean {
  return !!err && typeof err === 'object' && (err as { code?: unknown }).code === code
}

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

function normInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function hashIfPossible(target: { absPath: string }): Promise<string | undefined> {
  return fs.readFile(target.absPath).then(
    (buf) => sha256Hex(buf),
    () => undefined,
  )
}

async function currentConflictInfo(target: { absPath: string; existing: DocLeafStat | null }): Promise<{ mtimeMs: number; size: number; hash?: string } | null> {
  if (!target.existing) return null
  const hash = await hashIfPossible(target)
  return {
    mtimeMs: target.existing.mtimeMs,
    size: target.existing.size,
    ...(hash ? { hash } : {}),
  }
}

/* ------------------------------------------------------------------ */
/* 路径互斥锁 / Per-path in-process mutex                              */
/* ------------------------------------------------------------------ */

const pathLocks = new Map<string, Promise<void>>()

async function withPathLock<T>(realRoot: string, relPaths: string[], fn: () => Promise<T>): Promise<T> {
  const keys = [...new Set(relPaths.map((p) => `${realRoot}\u0000${p}`))].sort()
  const releases: Array<() => void> = []
  try {
    for (const key of keys) {
      let release!: () => void
      const gate = new Promise<void>((r) => { release = r })
      const prev = pathLocks.get(key) ?? Promise.resolve()
      const next = prev.then(() => gate)
      pathLocks.set(key, next)
      await prev
      releases.push(() => {
        release()
        if (pathLocks.get(key) === next) pathLocks.delete(key)
      })
    }
    return await fn()
  } finally {
    for (const release of releases.reverse()) release()
  }
}

/* ------------------------------------------------------------------ */
/* 词法校验与逐段解析                                                  */
/* ------------------------------------------------------------------ */

export interface LexicalDocTarget {
  ctx: WorkspaceContext
  relPath: string
  relSegments: string[]
  leaf: string
  kind: WorkspaceDocKind
  ext: string
  absPath: string
  parentAbs: string
  parentRel: string[]
}

function validateRelativeSegments(segments: string[]): void {
  if (segments.length === 0) throw err('PATH_INVALID', '文件路径为空', 400)
  if (segments.length > MAX_SEGMENTS) throw err('PATH_INVALID', `文件路径层级过深（最多 ${MAX_SEGMENTS} 层）`, 400)
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw err('PATH_INVALID', '文件路径包含非法段（空、. 或 ..）', 400)
    }
    if (seg.startsWith('.')) {
      throw err('PATH_FORBIDDEN', `禁止访问隐藏路径：${seg.slice(0, 40)}`, 403)
    }
    if (seg.toLowerCase() === 'node_modules') {
      throw err('PATH_FORBIDDEN', '禁止访问 node_modules 目录', 403)
    }
    if (SEGMENT_BAD_CHARS_RE.test(seg)) {
      throw err('PATH_INVALID', '文件路径包含非法字符', 400)
    }
    if (Array.from(seg).length > MAX_SEGMENT_CHARS) {
      throw err('PATH_INVALID', `路径段过长（最多 ${MAX_SEGMENT_CHARS} 字符）`, 400)
    }
    if (/^\s+$/.test(seg) || /^\.+$/.test(seg) || /[. ]$/.test(seg)) {
      throw err('PATH_INVALID', '路径段不能全为空白/点，或以点/空格结尾', 400)
    }
  }
}

async function lexicalDocTargetWithCtx(ctx: WorkspaceContext, rawPath: string): Promise<LexicalDocTarget> {
  if (typeof rawPath !== 'string') throw err('PATH_INVALID', '缺少文件路径', 400)
  let s = rawPath.trim()
  if (!s) throw err('PATH_INVALID', '文件路径为空', 400)
  if (s.length > MAX_PATH_LEN) throw err('PATH_INVALID', `文件路径过长（最多 ${MAX_PATH_LEN} 字符）`, 400)
  if (CONTROL_RE.test(s)) throw err('PATH_INVALID', '文件路径包含非法控制字符', 400)
  if (/^file:/i.test(s)) throw err('PATH_INVALID', '不支持 file:// 路径', 400)
  s = s.replace(/\\/g, '/')

  let segments: string[]
  const absolute = isAbsolute(s) || /^[A-Za-z]:\//.test(s)
  if (absolute) {
    let candidate: string
    if (/^[A-Za-z]:\//.test(s) && process.platform !== 'win32') {
      throw err('PATH_OUTSIDE_WORKSPACE', '文件路径不在当前工作区内', 403)
    }
    try {
      candidate = resolvePath(s)
    } catch {
      throw err('PATH_INVALID', '文件路径无效', 400)
    }
    let rel: string
    if (isPathWithin(ctx.realRoot, candidate)) rel = relative(ctx.realRoot, candidate)
    else if (isPathWithin(ctx.root, candidate)) rel = relative(ctx.root, candidate)
    else throw err('PATH_OUTSIDE_WORKSPACE', '文件路径不在当前工作区内', 403)
    segments = rel.split('/').filter((x) => x !== '')
    if (segments.length === 0) throw err('PATH_INVALID', '文件路径必须指向工作区内的文件', 400)
  } else {
    const rawSegs = s.split('/')
    if (rawSegs.some((seg) => seg === '' || seg === '.' || seg === '..')) {
      throw err('PATH_INVALID', '相对路径不能包含空段、. 或 ..', 400)
    }
    if (rawSegs[0] === '~' || rawSegs[0]?.startsWith('~')) {
      throw err('PATH_INVALID', '不支持 ~ 路径', 400)
    }
    segments = rawSegs
  }
  validateRelativeSegments(segments)

  const leaf = segments[segments.length - 1]!
  const ext = extname(leaf).toLowerCase()
  const kind = docKindFromExt(ext)
  if (!kind) throw err('EXT_NOT_ALLOWED', '仅支持 .sql / .nb / .dash 工作文件', 400)
  const relPath = segments.join('/')
  const absPath = resolvePath(ctx.realRoot, ...segments)
  if (!isPathWithin(ctx.realRoot, absPath)) {
    throw err('PATH_OUTSIDE_WORKSPACE', '文件路径不在当前工作区内', 403)
  }
  return {
    ctx,
    relPath,
    relSegments: segments,
    leaf,
    kind,
    ext,
    absPath,
    parentAbs: dirname(absPath),
    parentRel: segments.slice(0, -1),
  }
}

async function lexicalDocTarget(workspaceRoot: string, rawPath: string): Promise<LexicalDocTarget> {
  const ctx = await resolveWorkspaceContext(workspaceRoot)
  return lexicalDocTargetWithCtx(ctx, rawPath)
}

export interface ResolveDocTargetOptions {
  allowMissingLeaf?: boolean
  createDirs?: boolean
}

export interface DocLeafStat {
  size: number
  mtimeMs: number
  isFile: boolean
  ino?: number
  dev?: number
}

export interface ResolvedDocTarget extends LexicalDocTarget {
  parentReal: string
  existing: DocLeafStat | null
}

/** 解析工作区内的文档目标，逐段 lstat 拒绝符号链接/隐藏目录/内部目录，按需创建父目录。 */
export async function resolveDocTarget(
  workspaceRoot: string,
  rawPath: string,
  opts: ResolveDocTargetOptions = {},
): Promise<ResolvedDocTarget> {
  const lex = await lexicalDocTarget(workspaceRoot, rawPath)
  const { ctx } = lex
  let cur = ctx.realRoot
  for (const seg of lex.parentRel) {
    const next = join(cur, seg)
    let st: Stats | null = null
    try {
      st = await fs.lstat(next)
    } catch (e) {
      if (!isErrno(e, 'ENOENT')) {
        throw err('PATH_INVALID', '无法访问父目录', 400)
      }
      st = null
    }
    if (!st) {
      if (!opts.createDirs) {
        throw err('FILE_NOT_FOUND', `父目录不存在：${lex.parentRel.slice(0, lex.parentRel.indexOf(seg) + 1).join('/')}`, 404)
      }
      try {
        await fs.mkdir(next, { mode: 0o755 })
      } catch (e) {
        if (!isErrno(e, 'EEXIST')) {
          if (isErrno(e, 'EACCES') || isErrno(e, 'EPERM') || isErrno(e, 'EBUSY')) {
            throw err('FILE_BUSY', '无法创建父目录（权限不足或目录被占用）', 409)
          }
          throw err('PATH_INVALID', '无法创建父目录', 400)
        }
      }
      try {
        st = await fs.lstat(next)
      } catch {
        throw err('PATH_INVALID', '无法访问父目录', 400)
      }
    }
    if (st.isSymbolicLink()) throw err('SYMLINK_REJECTED', '路径包含符号链接，已拒绝', 403)
    if (!st.isDirectory()) throw err('PATH_INVALID', `父级路径不是目录：${seg}`, 400)
    let realNext: string
    try {
      realNext = await fs.realpath(next)
    } catch {
      throw err('FILE_NOT_FOUND', '父目录不存在', 404)
    }
    if (!isPathWithin(ctx.realRoot, realNext)) {
      throw err('PATH_OUTSIDE_WORKSPACE', '文件路径不在当前工作区内', 403)
    }
    cur = next
  }
  const leafAbs = join(cur, lex.leaf)
  if (!isPathWithin(ctx.realRoot, leafAbs)) {
    throw err('PATH_OUTSIDE_WORKSPACE', '文件路径不在当前工作区内', 403)
  }
  let existing: DocLeafStat | null = null
  try {
    const st = await fs.lstat(leafAbs)
    if (st.isSymbolicLink()) throw err('SYMLINK_REJECTED', '文件是符号链接，已拒绝', 403)
    if (!st.isFile()) throw err('PATH_INVALID', '目标不是普通文件', 400)
    existing = {
      size: st.size,
      mtimeMs: st.mtimeMs,
      isFile: true,
      ...(typeof st.ino === 'number' ? { ino: st.ino } : {}),
      ...(typeof st.dev === 'number' ? { dev: st.dev } : {}),
    }
  } catch (e) {
    if (e instanceof StudioError) throw e
    if (isErrno(e, 'ENOENT')) {
      existing = null
      if (!opts.allowMissingLeaf) {
        throw err('FILE_NOT_FOUND', `文件不存在：${lex.relPath}`, 404)
      }
    } else {
      throw err('PATH_INVALID', '无法访问目标文件', 400)
    }
  }
  return { ...lex, parentReal: cur, absPath: leafAbs, existing }
}

/* ------------------------------------------------------------------ */
/* 内容校验                                                             */
/* ------------------------------------------------------------------ */

function mapValidationErrors(errors: DocValidationError[]): WorkspaceDocValidation {
  return { ok: false, errors: errors.map((e) => ({ path: e.path, code: e.code, message: e.message })) }
}

/** 读取时校验：仅在无效时返回错误列表（不抛出）。 */
export function validateDocContent(kind: WorkspaceDocKind, content: string): WorkspaceDocValidation {
  if (kind === 'sql') {
    const res = validateSqlText(content, { maxBytes: MAX_SQL_FILE_BYTES, rejectNul: true })
    if (res.ok) return { ok: true, errors: [] }
    return mapValidationErrors(res.errors)
  }
  const parsed = parseDocText(kind, content)
  if (parsed.ok) return { ok: true, errors: [] }
  return mapValidationErrors(parsed.errors)
}

/** 写入前校验：非法时抛出带 details.errors 的 StudioError。 */
function assertWritableContent(kind: WorkspaceDocKind, content: string, byteLength: number): void {
  const limit = DOC_KIND_LIMITS[kind]
  if (byteLength > limit) {
    throw err('FILE_TOO_LARGE', `文件超过大小上限（${limit} 字节）`, 413, { limit })
  }
  if (kind === 'sql') {
    const res = validateSqlText(content, { maxBytes: MAX_SQL_FILE_BYTES, rejectNul: true })
    if (!res.ok) {
      if (res.errors.some((e) => e.code === 'FIELD_TOO_LARGE')) {
        throw err('FILE_TOO_LARGE', `SQL 文件超过 ${MAX_SQL_FILE_BYTES} 字节上限`, 413, { limit: MAX_SQL_FILE_BYTES })
      }
      throw err('DOC_INVALID', `SQL 内容校验失败：${res.errors[0]?.message ?? '格式非法'}`, 400, { errors: res.errors })
    }
    return
  }
  const parsed = parseDocText(kind, content)
  if (parsed.ok) return
  const errors = parsed.errors
  if (errors.some((e) => e.code === 'UNSUPPORTED_SCHEMA_VERSION')) {
    throw err('UNSUPPORTED_SCHEMA_VERSION', `不支持的文档 schemaVersion：${errors[0]?.message ?? ''}`.trim(), 422, { errors })
  }
  if (errors.some((e) => e.code === 'SNAPSHOT_TOO_LARGE')) {
    throw err('SNAPSHOT_TOO_LARGE', '快照超过大小限制，请精简快照后再保存', 400, { errors })
  }
  throw err('DOC_INVALID', `文档校验失败：${errors[0]?.message ?? '格式非法'}`, 400, { errors })
}

function asKind(value: unknown): WorkspaceDocKind | undefined {
  return value === 'sql' || value === 'nb' || value === 'dash' ? value : undefined
}

function checkExpectedFields(input: { expectedMtimeMs?: unknown; expectedHash?: unknown }): {
  expectedMtimeMs: number | null | undefined
  expectedHash: string | undefined
} {
  let expectedMtimeMs: number | null | undefined
  if (input.expectedMtimeMs !== undefined) {
    if (input.expectedMtimeMs === null) {
      expectedMtimeMs = null
    } else if (typeof input.expectedMtimeMs === 'number' && Number.isFinite(input.expectedMtimeMs)) {
      expectedMtimeMs = input.expectedMtimeMs
    } else {
      throw err('BAD_REQUEST', 'expectedMtimeMs 必须是数字或 null', 400)
    }
  }
  let expectedHash: string | undefined
  if (input.expectedHash !== undefined) {
    if (typeof input.expectedHash !== 'string' || !/^[a-f0-9]{16,128}$/i.test(input.expectedHash)) {
      throw err('BAD_REQUEST', 'expectedHash 格式非法', 400)
    }
    expectedHash = input.expectedHash.toLowerCase()
  }
  return { expectedMtimeMs, expectedHash }
}

/* ------------------------------------------------------------------ */
/* 读取 / Read                                                         */
/* ------------------------------------------------------------------ */

export interface ReadWorkspaceDocResult extends FilesReadResponse {}

export async function readWorkspaceDoc(workspaceRoot: string, rawPath: string): Promise<ReadWorkspaceDocResult> {
  const target = await resolveDocTarget(workspaceRoot, rawPath, { allowMissingLeaf: false, createDirs: false })
  const limit = DOC_KIND_LIMITS[target.kind]
  const leafAbs = target.absPath
  const ctx = target.ctx
  let buf: Buffer | null = null
  let st: Stats | null = null
  for (let attempt = 0; attempt < 2; attempt++) {
    let before: Stats
    try {
      before = await fs.lstat(leafAbs)
    } catch (e) {
      if (isErrno(e, 'ENOENT')) {
        if (attempt === 0) continue
        throw err('FILE_GONE', '文件已不存在', 409)
      }
      throw err('PATH_INVALID', '无法访问目标文件', 400)
    }
    if (before.isSymbolicLink()) throw err('SYMLINK_REJECTED', '文件是符号链接，已拒绝', 403)
    if (!before.isFile()) throw err('PATH_INVALID', '目标不是普通文件', 400)
    if (before.size > limit) throw err('FILE_TOO_LARGE', `文件超过大小上限（${limit} 字节）`, 413, { limit })
    // TOCTOU：读取前 realpath 二次包含检查
    let realLeaf: string
    try {
      realLeaf = await fs.realpath(leafAbs)
    } catch (e) {
      if (isErrno(e, 'ENOENT')) {
        if (attempt === 0) continue
        throw err('FILE_GONE', '文件已不存在', 409)
      }
      throw err('PATH_INVALID', '无法访问目标文件', 400)
    }
    if (!isPathWithin(ctx.realRoot, realLeaf)) {
      throw err('PATH_OUTSIDE_WORKSPACE', '文件路径不在当前工作区内', 403)
    }
    let b: Buffer
    try {
      b = await fs.readFile(leafAbs)
    } catch (e) {
      if (isErrno(e, 'ENOENT')) {
        if (attempt === 0) continue
        throw err('FILE_GONE', '文件已不存在', 409)
      }
      throw err('PATH_INVALID', '读取文件失败', 400)
    }
    let after: Stats
    try {
      after = await fs.lstat(leafAbs)
    } catch {
      if (attempt === 0) continue
      throw err('FILE_GONE', '文件已不存在', 409)
    }
    if (after.isSymbolicLink()) throw err('SYMLINK_REJECTED', '文件是符号链接，已拒绝', 403)
    const stable = before.ino === after.ino
      && before.dev === after.dev
      && before.size === after.size
      && Math.abs(before.mtimeMs - after.mtimeMs) < 0.5
      && b.byteLength === after.size
    if (stable) {
      buf = b
      st = after
      break
    }
    if (attempt === 1) {
      throw err('FILE_CONFLICT', '文件在读取期间发生变化，请重试', 409, {
        current: { mtimeMs: after.mtimeMs, size: after.size },
      })
    }
  }
  if (!buf || !st) throw err('FILE_GONE', '文件已不存在', 409)
  if (buf.byteLength > limit) throw err('FILE_TOO_LARGE', `文件超过大小上限（${limit} 字节）`, 413, { limit })
  const content = buf.toString('utf8')
  const hash = sha256Hex(buf)
  const validation = validateDocContent(target.kind, content)
  return {
    path: target.relPath,
    kind: target.kind,
    content,
    size: st.size,
    mtimeMs: st.mtimeMs,
    hash,
    validation,
  }
}

/* ------------------------------------------------------------------ */
/* 列表发现 / Discovery                                                */
/* ------------------------------------------------------------------ */

export interface ListWorkspaceDocsOptions {
  dir?: string
  maxDepth?: number
  limit?: number
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.floor(n)))
}

function splitRelDir(raw: string): string[] {
  const s = raw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!s || s === '.') return []
  const segs = s.split('/')
  if (segs.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw err('PATH_INVALID', '目录路径包含非法段', 400)
  }
  for (const seg of segs) {
    if (seg.startsWith('.')) throw err('PATH_FORBIDDEN', '禁止访问隐藏目录', 403)
    if (seg.toLowerCase() === 'node_modules') throw err('PATH_FORBIDDEN', '禁止访问 node_modules 目录', 403)
    if (SEGMENT_BAD_CHARS_RE.test(seg)) throw err('PATH_INVALID', '目录路径包含非法字符', 400)
  }
  return segs
}

function shouldSkipDirName(name: string, parentDirName: string): boolean {
  if (!name || name.startsWith('.')) return true
  if (SKIP_DIR_NAMES.has(name)) return true
  if (name === 'data' && parentDirName.endsWith('_duckmap')) return true
  return false
}

/** 发现工作区内 .sql/.nb/.dash 文件（默认深度 4，limit 2000）。 */
export async function listWorkspaceDocs(workspaceRoot: string, opts: ListWorkspaceDocsOptions = {}): Promise<FilesListResponse> {
  const ctx = await resolveWorkspaceContext(workspaceRoot)
  const maxDepth = clampInt(opts.maxDepth, 1, STUDIO_FILES_DISCOVERY_DEPTH, STUDIO_FILES_DISCOVERY_DEPTH)
  const limit = clampInt(opts.limit, 1, STUDIO_FILES_LIST_LIMIT, STUDIO_FILES_LIST_LIMIT)
  let baseAbs = ctx.realRoot
  let baseRelSegs: string[] = []
  if (typeof opts.dir === 'string' && opts.dir.trim()) {
    const dirSegs = splitRelDir(opts.dir)
    let cur = ctx.realRoot
    for (const seg of dirSegs) {
      const next = join(cur, seg)
      let st: Stats
      try {
        st = await fs.lstat(next)
      } catch {
        throw err('FILE_NOT_FOUND', '目录不存在', 404)
      }
      if (st.isSymbolicLink()) throw err('SYMLINK_REJECTED', '目录路径包含符号链接，已拒绝', 403)
      if (!st.isDirectory()) throw err('PATH_INVALID', '目标不是目录', 400)
      const real = await fs.realpath(next)
      if (!isPathWithin(ctx.realRoot, real)) throw err('PATH_OUTSIDE_WORKSPACE', '目录不在当前工作区内', 403)
      cur = next
    }
    baseAbs = cur
    baseRelSegs = dirSegs
  }
  const entries: WorkspaceDocMeta[] = []
  let truncated = false
  let stopped = false

  const walk = async (absDir: string, relSegs: string[], depth: number): Promise<void> => {
    if (stopped) return
    let dir: Awaited<ReturnType<typeof fs.opendir>>
    try {
      dir = await fs.opendir(absDir)
    } catch {
      return
    }
    const subdirs: Array<{ name: string }> = []
    try {
      for await (const ent of dir) {
        if (stopped) break
        const name = ent.name
        if (!name || name.startsWith('.')) continue
        if (ent.isSymbolicLink()) continue
        if (ent.isDirectory()) {
          if (depth + 1 < maxDepth && !shouldSkipDirName(name, basename(absDir))) {
            subdirs.push({ name })
          }
          continue
        }
        if (!ent.isFile()) continue
        if (!/\.(sql|nb|dash)$/i.test(name)) continue
        if (entries.length >= limit) {
          truncated = true
          stopped = true
          break
        }
        const kind = docKindFromExt(extname(name))
        if (!kind) continue
        const relPath = [...relSegs, name].join('/')
        let st: Stats
        try {
          st = await fs.lstat(join(absDir, name))
        } catch {
          continue
        }
        if (!st.isFile() || st.isSymbolicLink()) continue
        entries.push({ path: relPath, kind, size: st.size, mtimeMs: st.mtimeMs })
      }
    } catch {
      /* 单目录读取错误忽略 / ignore per-dir read errors */
    } finally {
      try { await dir.close() } catch { /* ignore */ }
    }
    for (const sub of subdirs) {
      if (stopped) break
      await walk(join(absDir, sub.name), [...relSegs, sub.name], depth + 1)
    }
  }

  await walk(baseAbs, baseRelSegs, 0)
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return { entries, truncated, scannedAt: Date.now() }
}

/* ------------------------------------------------------------------ */
/* 写入 / Write                                                        */
/* ------------------------------------------------------------------ */

export interface WriteWorkspaceDocInput {
  path: string
  content: string
  kind?: string
  expectedMtimeMs?: number | null
  expectedHash?: string
  createDirs?: boolean
}

export async function writeWorkspaceDoc(workspaceRoot: string, input: WriteWorkspaceDocInput): Promise<FilesWriteResponse> {
  if (typeof input.content !== 'string') throw err('BAD_REQUEST', 'content 必须是字符串', 400)
  const kindInput = asKind(input.kind)
  if (input.kind !== undefined && !kindInput) throw err('BAD_REQUEST', 'kind 必须是 sql/nb/dash', 400)
  const { expectedMtimeMs, expectedHash } = checkExpectedFields(input)
  const lex = await lexicalDocTarget(workspaceRoot, input.path)
  if (kindInput && kindInput !== lex.kind) {
    throw err('EXT_KIND_MISMATCH', `文件扩展名与 kind 不一致（期望 ${kindInput}，实际 ${lex.kind}）`, 400)
  }
  const buf = Buffer.from(input.content, 'utf8')
  if (buf.byteLength > DOC_KIND_LIMITS[lex.kind]) {
    throw err('FILE_TOO_LARGE', `文件超过大小上限（${DOC_KIND_LIMITS[lex.kind]} 字节）`, 413, { limit: DOC_KIND_LIMITS[lex.kind] })
  }
  assertWritableContent(lex.kind, input.content, buf.byteLength)

  return withPathLock(lex.ctx.realRoot, [lex.relPath], async () => {
    const target = await resolveDocTarget(workspaceRoot, input.path, {
      allowMissingLeaf: true,
      createDirs: input.createDirs === true,
    })
    if (target.kind !== lex.kind) throw err('EXT_KIND_MISMATCH', '文件类型不匹配', 400)
    const before = target.existing
    if (expectedMtimeMs === null) {
      if (before) {
        throw err('FILE_EXISTS', `文件已存在：${target.relPath}`, 409, { current: await currentConflictInfo(target) })
      }
    } else if (typeof expectedMtimeMs === 'number') {
      if (!before) throw err('FILE_GONE', '文件已不存在', 409)
      if (Math.abs(before.mtimeMs - expectedMtimeMs) > 0.5) {
        throw err('FILE_CONFLICT', '文件已被外部修改，请先处理冲突', 409, { current: await currentConflictInfo(target) })
      }
      if (expectedHash) {
        const curHash = await hashIfPossible(target)
        if (curHash && curHash !== expectedHash) {
          throw err('FILE_CONFLICT', '文件内容已变化，请先处理冲突', 409, { current: await currentConflictInfo(target) })
        }
      }
    } else if (expectedHash) {
      if (!before) throw err('FILE_GONE', '文件已不存在', 409)
      const curHash = await hashIfPossible(target)
      if (curHash && curHash !== expectedHash) {
        throw err('FILE_CONFLICT', '文件内容已变化，请先处理冲突', 409, { current: await currentConflictInfo(target) })
      }
    }

    const absPath = target.absPath
    const dir = dirname(absPath)
    const tmpName = `.${basename(absPath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    const tmpPath = join(dir, tmpName)
    let fh: Awaited<ReturnType<typeof fs.open>> | undefined
    try {
      fh = await fs.open(tmpPath, 'wx', 0o644)
      await fh.writeFile(buf)
      try { await fh.sync() } catch { /* 部分文件系统不支持 fsync，忽略 / ignore unsupported fsync */ }
      await fh.close()
      fh = undefined
      if (process.platform === 'win32' && before) {
        try { await fs.unlink(absPath) } catch { /* ignore */ }
      }
      await fs.rename(tmpPath, absPath)
    } catch (e) {
      if (fh) { try { await fh.close() } catch { /* ignore */ } }
      try { await fs.unlink(tmpPath) } catch { /* ignore */ }
      if (isErrno(e, 'EACCES') || isErrno(e, 'EPERM') || isErrno(e, 'EBUSY')) {
        throw err('FILE_BUSY', '文件被占用或权限不足，请稍后重试', 409)
      }
      if (isErrno(e, 'ENOSPC')) throw err('FILE_BUSY', '磁盘空间不足，无法写入', 409)
      throw err('PATH_INVALID', '写入文件失败', 400)
    }
    let after: Stats
    try {
      after = await fs.lstat(absPath)
    } catch {
      throw err('FILE_GONE', '文件写入后无法访问', 409)
    }
    const hash = sha256Hex(buf)
    return {
      path: target.relPath,
      kind: target.kind,
      size: after.size,
      mtimeMs: after.mtimeMs,
      hash,
      created: before === null,
    }
  })
}

/* ------------------------------------------------------------------ */
/* 重命名 / Rename                                                     */
/* ------------------------------------------------------------------ */

export interface RenameWorkspaceDocInput {
  from: string
  to: string
  expectedMtimeMs?: number | null
  overwrite?: boolean
  createDirs?: boolean
}

export interface RenameWorkspaceDocResult {
  from: string
  to: string
  meta: WorkspaceDocMeta
}

export async function renameWorkspaceDoc(workspaceRoot: string, input: RenameWorkspaceDocInput): Promise<RenameWorkspaceDocResult> {
  const { expectedMtimeMs } = checkExpectedFields({ expectedMtimeMs: input.expectedMtimeMs })
  const fromLex = await lexicalDocTarget(workspaceRoot, input.from)
  const toLex = await resolveDocTarget(workspaceRoot, input.to, {
    allowMissingLeaf: true,
    createDirs: input.createDirs === true,
  })
  if (fromLex.kind !== toLex.kind) {
    throw err('EXT_KIND_MISMATCH', '重命名不能改变文档类型（.sql/.nb/.dash 需保持一致）', 400)
  }
  return withPathLock(fromLex.ctx.realRoot, [fromLex.relPath, toLex.relPath], async () => {
    const from = await resolveDocTarget(workspaceRoot, input.from, { allowMissingLeaf: false, createDirs: false })
    let to: ResolvedDocTarget
    try {
      to = await resolveDocTarget(workspaceRoot, input.to, { allowMissingLeaf: true, createDirs: input.createDirs === true })
    } catch (e) {
      if (e instanceof StudioError && e.code === 'FILE_NOT_FOUND') {
        throw err('FILE_NOT_FOUND', '目标父目录不存在', 404)
      }
      throw e
    }
    if (from.kind !== to.kind) throw err('EXT_KIND_MISMATCH', '重命名不能改变文档类型', 400)
    if (!from.existing) throw err('FILE_GONE', '源文件已不存在', 409)
    if (typeof expectedMtimeMs === 'number' && Math.abs(from.existing.mtimeMs - expectedMtimeMs) > 0.5) {
      throw err('FILE_CONFLICT', '源文件已被外部修改，请先处理冲突', 409, { current: await currentConflictInfo(from) })
    }
    if (from.absPath === to.absPath) {
      const hash = await hashIfPossible(from)
      return {
        from: from.relPath,
        to: to.relPath,
        meta: {
          path: to.relPath,
          kind: to.kind,
          size: from.existing.size,
          mtimeMs: from.existing.mtimeMs,
          ...(hash ? { hash } : {}),
        },
      }
    }
    const sameInode = !!to.existing && !!from.existing
      && to.existing.ino !== undefined && from.existing.ino !== undefined
      && to.existing.ino === from.existing.ino && to.existing.dev === from.existing.dev
    if (to.existing && !sameInode && input.overwrite !== true) {
      throw err('FILE_EXISTS', `目标文件已存在：${to.relPath}`, 409, { current: await currentConflictInfo(to) })
    }
    try {
      if (process.platform === 'win32' && to.existing) {
        try { await fs.unlink(to.absPath) } catch { /* ignore */ }
      }
      await fs.rename(from.absPath, to.absPath)
    } catch (e) {
      if (isErrno(e, 'ENOENT')) throw err('FILE_GONE', '源文件已不存在', 409)
      if (isErrno(e, 'EEXIST') || isErrno(e, 'ENOTEMPTY')) throw err('FILE_EXISTS', '目标文件已存在', 409)
      if (isErrno(e, 'EACCES') || isErrno(e, 'EPERM') || isErrno(e, 'EBUSY')) throw err('FILE_BUSY', '无法重命名（文件被占用或权限不足）', 409)
      if (isErrno(e, 'EXDEV')) throw err('PATH_INVALID', '不支持跨文件系统重命名', 400)
      throw err('PATH_INVALID', '重命名失败', 400)
    }
    let st: Stats
    try {
      st = await fs.lstat(to.absPath)
    } catch {
      throw err('FILE_GONE', '重命名后无法访问目标文件', 409)
    }
    let hash: string | undefined
    try {
      hash = sha256Hex(await fs.readFile(to.absPath))
    } catch { /* hash 可选 / optional */ }
    return {
      from: from.relPath,
      to: to.relPath,
      meta: {
        path: to.relPath,
        kind: to.kind,
        size: st.size,
        mtimeMs: st.mtimeMs,
        ...(hash ? { hash } : {}),
      },
    }
  })
}

/* ------------------------------------------------------------------ */
/* 删除 / Delete                                                       */
/* ------------------------------------------------------------------ */

export interface DeleteWorkspaceDocInput {
  path: string
  expectedMtimeMs?: number | null
}

export interface DeleteWorkspaceDocResult {
  ok: true
  path: string
}

export async function deleteWorkspaceDoc(workspaceRoot: string, input: DeleteWorkspaceDocInput): Promise<DeleteWorkspaceDocResult> {
  const { expectedMtimeMs } = checkExpectedFields({ expectedMtimeMs: input.expectedMtimeMs })
  let lex: LexicalDocTarget
  try {
    lex = await lexicalDocTarget(workspaceRoot, input.path)
  } catch (e) {
    throw e
  }
  try {
    await resolveDocTarget(workspaceRoot, input.path, { allowMissingLeaf: false, createDirs: false })
  } catch (e) {
    if (e instanceof StudioError && e.code === 'FILE_NOT_FOUND' && expectedMtimeMs !== undefined) {
      throw err('FILE_GONE', '文件已不存在', 409)
    }
    throw e
  }
  return withPathLock(lex.ctx.realRoot, [lex.relPath], async () => {
    let target: ResolvedDocTarget
    try {
      target = await resolveDocTarget(workspaceRoot, input.path, { allowMissingLeaf: false, createDirs: false })
    } catch (e) {
      if (e instanceof StudioError && e.code === 'FILE_NOT_FOUND') {
        throw err('FILE_GONE', '文件已不存在', 409)
      }
      throw e
    }
    if (!target.existing) throw err('FILE_GONE', '文件已不存在', 409)
    if (typeof expectedMtimeMs === 'number' && Math.abs(target.existing.mtimeMs - expectedMtimeMs) > 0.5) {
      throw err('FILE_CONFLICT', '文件已被外部修改，请先处理冲突', 409, { current: await currentConflictInfo(target) })
    }
    try {
      await fs.unlink(target.absPath)
    } catch (e) {
      if (isErrno(e, 'ENOENT')) throw err('FILE_GONE', '文件已不存在', 409)
      if (isErrno(e, 'EACCES') || isErrno(e, 'EPERM') || isErrno(e, 'EBUSY')) throw err('FILE_BUSY', '无法删除文件（权限不足或文件被占用）', 409)
      throw err('PATH_INVALID', '删除文件失败', 400)
    }
    return { ok: true as const, path: target.relPath }
  })
}

/* ------------------------------------------------------------------ */
/* 状态检查 / Stat                                                     */
/* ------------------------------------------------------------------ */

export async function statWorkspaceDocs(workspaceRoot: string, paths: unknown): Promise<FilesStatResponse> {
  if (!Array.isArray(paths)) throw err('BAD_REQUEST', 'paths 必须是字符串数组', 400)
  if (paths.length > STUDIO_MAX_FILES_STAT) {
    throw err('BAD_REQUEST', `paths 最多 ${STUDIO_MAX_FILES_STAT} 项`, 400)
  }
  const ctx = await resolveWorkspaceContext(workspaceRoot)
  const stats: FilesStatEntry[] = []
  for (const raw of paths) {
    if (typeof raw !== 'string') {
      stats.push({ path: String(raw), exists: false, error: 'PATH_INVALID: 路径必须是字符串' })
      continue
    }
    let lex: LexicalDocTarget
    try {
      lex = await lexicalDocTargetWithCtx(ctx, raw)
    } catch (e) {
      if (e instanceof StudioError) {
        stats.push({ path: raw, exists: false, error: `${e.code}: ${e.message}` })
      } else {
        stats.push({ path: raw, exists: false, error: 'PATH_INVALID: 无法解析路径' })
      }
      continue
    }
    try {
      const target = await resolveDocTarget(workspaceRoot, raw, { allowMissingLeaf: true, createDirs: false })
      if (!target.existing) {
        stats.push({ path: target.relPath, exists: false, kind: target.kind })
      } else {
        stats.push({
          path: target.relPath,
          exists: true,
          kind: target.kind,
          size: target.existing.size,
          mtimeMs: target.existing.mtimeMs,
        })
      }
    } catch (e) {
      if (e instanceof StudioError) {
        if (e.code === 'FILE_NOT_FOUND') {
          stats.push({ path: lex.relPath, exists: false, kind: lex.kind })
        } else {
          stats.push({ path: lex.relPath, exists: false, kind: lex.kind, error: `${e.code}: ${e.message}` })
        }
      } else {
        stats.push({ path: lex.relPath, exists: false, kind: lex.kind, error: 'PATH_INVALID: 无法访问文件' })
      }
    }
  }
  return { stats, checkedAt: Date.now() }
}

/* ------------------------------------------------------------------ */
/* 供测试/其他模块引用的常量再导出                                      */
/* ------------------------------------------------------------------ */

export { MAX_NB_FILE_BYTES, MAX_DASH_FILE_BYTES, MAX_SQL_FILE_BYTES, CLIENT_QUERY_ID_RE }
export type { NotebookFile, DashboardFile, TypesWorkspaceDocKind }
