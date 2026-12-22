/**
 * SQL Console 工作区文件浏览与路径边界校验（workspaceOnly + realpath + 拒绝 .dsh 内部目录）。
 * Workspace file browsing and path boundary validation for SQL Console (workspaceOnly + realpath + reject internal .dsh dirs).
 */
import { readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, isAbsolute, join, relative, resolve as resolvePath, sep } from 'node:path'
import { isInternalDshDir } from '../host-workdir.js'
import { normalizeLocalPathInput } from '../local-path.js'
import { StudioError } from './errors.js'
import { STUDIO_FS_LIST_LIMIT } from './limits.js'

export const MOUNT_EXT_KIND: Record<string, string> = {
  '.csv': 'csv',
  '.tsv': 'csv',
  '.parquet': 'parquet',
  '.geoparquet': 'geoparquet',
  '.json': 'json',
  '.ndjson': 'ndjson',
  '.jsonl': 'ndjson',
  '.xlsx': 'xlsx',
  '.xls': 'xls',
  '.duckdb': 'duckdb',
}

/** 可附加数据库扩展名 → 数据库类型。 / Attachable database extensions -> database kind. */
export const DATABASE_EXT_KIND: Record<string, 'duckdb' | 'sqlite'> = {
  '.duckdb': 'duckdb',
  '.ddb': 'duckdb',
  '.sqlite': 'sqlite',
  '.sqlite3': 'sqlite',
  '.db': 'sqlite',
}

/** 按扩展名判断是否可附加数据库。 / Whether an extension is an attachable database file. */
export function databaseKindForExt(ext: string): 'duckdb' | 'sqlite' | null {
  return DATABASE_EXT_KIND[ext.toLowerCase()] ?? null
}

/** 可正常挂载的扩展名（不含旧版 .xls） / Mountable extensions (excluding legacy .xls). */
export function isSupportedMountExt(ext: string): boolean {
  const k = MOUNT_EXT_KIND[ext.toLowerCase()]
  return !!k && k !== 'xls'
}

export function isKnownMountExt(ext: string): boolean {
  return !!MOUNT_EXT_KIND[ext.toLowerCase()]
}

export interface FsBrowseEntry {
  name: string
  path: string
  kind: 'file' | 'dir'
  size?: number
  supported?: boolean
}

export interface FsListResult {
  rootName?: string
  entries: FsBrowseEntry[]
  truncated: boolean
  dir: string
}

export interface WorkspaceContext {
  /** 用户工作区根（未 realpath）。 */
  root: string
  /** 工作区根 realpath。 */
  realRoot: string
}

/** 判断 child 是否在 root 内（允许相等）。 */
export function isPathWithin(root: string, child: string): boolean {
  if (child === root) return true
  const rel = relative(root, child)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

export async function resolveWorkspaceContext(root: string | undefined): Promise<WorkspaceContext> {
  if (!root || typeof root !== 'string') {
    throw new StudioError('WORKSPACE_NOT_FOUND', '当前会话没有可用的工作区目录', 400)
  }
  const trimmed = root.trim()
  if (!trimmed || isInternalDshDir(trimmed)) {
    throw new StudioError('PATH_OUTSIDE_WORKSPACE', '工作区目录不合法（禁止 DSH 内部目录）', 400)
  }
  let realRoot: string
  try {
    realRoot = await realpath(trimmed)
    const st = await stat(realRoot)
    if (!st.isDirectory()) throw new Error('not a directory')
  } catch {
    throw new StudioError('WORKSPACE_NOT_FOUND', '当前会话工作区目录不存在或不可访问', 400)
  }
  if (isInternalDshDir(realRoot)) {
    throw new StudioError('PATH_OUTSIDE_WORKSPACE', '工作区目录不合法（禁止 DSH 内部目录）', 400)
  }
  return { root: trimmed, realRoot }
}

/** 列出工作区目录内容（默认根目录）。 */
export async function listWorkspaceDir(workspaceRoot: string, rawDir?: string): Promise<FsListResult> {
  const ctx = await resolveWorkspaceContext(workspaceRoot)
  const dirInput = typeof rawDir === 'string' ? normalizeLocalPathInput(rawDir) : ''
  if (/[\x00-\x1f\x7f]/.test(dirInput)) {
    throw new StudioError('INVALID_PATH', '目录路径包含非法控制字符', 400)
  }
  let candidate: string
  if (!dirInput || dirInput === '.' || dirInput === './') {
    candidate = ctx.realRoot
  } else {
    let expanded = dirInput
    if (expanded.startsWith('~')) expanded = homedir() + expanded.slice(1)
    candidate = isAbsolute(expanded) ? resolvePath(expanded) : resolvePath(ctx.realRoot, expanded)
  }
  if (isInternalDshDir(candidate)) {
    throw new StudioError('PATH_OUTSIDE_WORKSPACE', '禁止访问 .dsh 内部目录', 400)
  }
  // 词法边界优先（避免不存在路径探测）
  if (!isPathWithin(ctx.realRoot, candidate)) {
    throw new StudioError('PATH_OUTSIDE_WORKSPACE', '目录不在当前工作区内', 400)
  }
  let realTarget: string
  try {
    realTarget = await realpath(candidate)
  } catch {
    throw new StudioError('PATH_NOT_FOUND', '目录不存在', 404)
  }
  if (!isPathWithin(ctx.realRoot, realTarget) || isInternalDshDir(realTarget)) {
    throw new StudioError('PATH_OUTSIDE_WORKSPACE', '目录不在当前工作区内', 400)
  }
  let st
  try {
    st = await stat(realTarget)
  } catch {
    throw new StudioError('PATH_NOT_FOUND', '目录不存在', 404)
  }
  if (!st.isDirectory()) throw new StudioError('PATH_NOT_FOUND', '目标不是目录', 404)

  let rawEntries: Array<{ name: string; isDir: boolean; isFile: boolean; isSymlink: boolean }>
  try {
    const dirents = await readdir(realTarget, { withFileTypes: true })
    rawEntries = dirents.map((d) => ({
      name: d.name,
      isDir: d.isDirectory(),
      isFile: d.isFile(),
      isSymlink: d.isSymbolicLink(),
    }))
  } catch {
    throw new StudioError('PATH_NOT_FOUND', '目录无法读取', 404)
  }

  const entries: FsBrowseEntry[] = []
  for (const ent of rawEntries) {
    if (ent.name === '.dsh' || ent.name === '..' || ent.name === '.') continue
    const lexicalFull = join(realTarget, ent.name)
    if (isInternalDshDir(lexicalFull)) continue
    let kind: 'file' | 'dir' | null = ent.isDir ? 'dir' : ent.isFile ? 'file' : null
    let size: number | undefined
    let realFull = lexicalFull
    if (ent.isSymlink || kind === null) {
      try {
        realFull = await realpath(lexicalFull)
        if (!isPathWithin(ctx.realRoot, realFull) || isInternalDshDir(realFull)) continue
        const s = await stat(realFull)
        if (s.isDirectory()) kind = 'dir'
        else if (s.isFile()) { kind = 'file'; size = s.size }
        else continue
      } catch {
        continue
      }
    }
    if (!kind) continue
    if (kind === 'file') {
      try { size = (await stat(lexicalFull)).size } catch { /* 忽略 / ignore */ }
    }
    const relPath = relative(ctx.realRoot, lexicalFull).split(sep).join('/')
    const entry: FsBrowseEntry = { name: ent.name, path: relPath, kind }
    if (kind === 'file') {
      if (size !== undefined) entry.size = size
      entry.supported = isSupportedMountExt(extname(ent.name))
    }
    entries.push(entry)
  }
  // 目录优先，再按名称自然排序
  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
    return a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true })
  })
  const truncated = entries.length > STUDIO_FS_LIST_LIMIT
  const sliced = truncated ? entries.slice(0, STUDIO_FS_LIST_LIMIT) : entries
  const relDir = relative(ctx.realRoot, realTarget).split(sep).join('/')
  return {
    rootName: ctx.root.split(/[\\/]/).filter(Boolean).pop(),
    entries: sliced,
    truncated,
    dir: relDir,
  }
}

export interface ResolvedWorkspaceFile {
  /** 用户输入/规范后的词法路径。 */
  lexicalPath: string
  realPath: string
  relativePath: string
  size: number
  ext: string
}

/**
 * 校验并解析工作区内的一个本地文件（用于 mounts/add）。
 * 拒绝 NUL/控制字符、工作区外路径、符号链接逃逸、.dsh 内部目录、插件临时目录。
 */
export async function resolveWorkspaceFile(
  workspaceRoot: string,
  rawPath: string,
  opts: { forbiddenRoots?: string[] } = {},
): Promise<ResolvedWorkspaceFile> {
  const ctx = await resolveWorkspaceContext(workspaceRoot)
  if (typeof rawPath !== 'string') throw new StudioError('FILE_NOT_FOUND', '缺少文件路径', 400)
  const normalizedRaw = normalizeLocalPathInput(rawPath)
  if (!normalizedRaw) throw new StudioError('FILE_NOT_FOUND', '缺少文件路径', 400)
  if (/[\x00-\x1f\x7f]/.test(normalizedRaw)) {
    throw new StudioError('INVALID_PATH', '文件路径包含非法控制字符', 400)
  }
  let expanded = normalizedRaw
  if (expanded.startsWith('~')) expanded = homedir() + expanded.slice(1)
  const lexical = isAbsolute(expanded) ? resolvePath(expanded) : resolvePath(ctx.realRoot, expanded)
  if (isInternalDshDir(lexical)) {
    throw new StudioError('PATH_OUTSIDE_WORKSPACE', '禁止访问 .dsh 内部目录', 400)
  }
  if (!isPathWithin(ctx.realRoot, lexical) && !isPathWithin(ctx.root, lexical)) {
    throw new StudioError('PATH_OUTSIDE_WORKSPACE', '文件不在当前工作区内（仅允许挂载工作区文件）', 400)
  }
  let realPath: string
  try {
    realPath = await realpath(lexical)
  } catch {
    throw new StudioError('FILE_NOT_FOUND', '文件不存在', 404)
  }
  if (!isPathWithin(ctx.realRoot, realPath)) {
    throw new StudioError('PATH_OUTSIDE_WORKSPACE', '文件路径经符号链接逃逸出工作区', 400)
  }
  if (isInternalDshDir(realPath)) {
    throw new StudioError('PATH_OUTSIDE_WORKSPACE', '禁止访问 .dsh 内部目录', 400)
  }
  for (const forbidden of opts.forbiddenRoots ?? []) {
    if (!forbidden) continue
    try {
      const realForbidden = await realpath(forbidden)
      if (isPathWithin(realForbidden, realPath)) {
        throw new StudioError('PATH_OUTSIDE_WORKSPACE', '禁止读取插件内部临时目录', 400)
      }
    } catch (err) {
      if (err instanceof StudioError) throw err
      // forbidden root 不存在则忽略 / Missing forbidden root is ignored
    }
  }
  let st
  try {
    st = await stat(realPath)
  } catch {
    throw new StudioError('FILE_NOT_FOUND', '文件不存在', 404)
  }
  if (!st.isFile()) throw new StudioError('NOT_A_FILE', '目标不是普通文件', 400)
  const rel = relative(ctx.realRoot, realPath).split(sep).join('/')
  return {
    lexicalPath: lexical,
    realPath,
    relativePath: rel,
    size: st.size,
    ext: extname(realPath).toLowerCase(),
  }
}

export interface ResolvedWorkspaceOutputFile {
  lexicalPath: string
  realPath: string
  relativePath: string
  parentDir: string
  exists: boolean
  ext: string
}

/**
 * 校验并解析工作区内的输出文件路径（允许文件尚不存在，用于「保存为数据库」）。
 * 父目录必须存在且位于工作区内；禁止 .dsh / 插件临时目录 / 符号链接逃逸。
 * Validate and resolve an output file path inside the workspace (file may not exist yet; used by "Save as database").
 */
export async function resolveWorkspaceOutputFile(
  workspaceRoot: string,
  rawPath: string,
  opts: { forbiddenRoots?: string[] } = {},
): Promise<ResolvedWorkspaceOutputFile> {
  const ctx = await resolveWorkspaceContext(workspaceRoot)
  if (typeof rawPath !== 'string') throw new StudioError('FILE_NOT_FOUND', '缺少文件路径', 400)
  const normalizedRaw = normalizeLocalPathInput(rawPath)
  if (!normalizedRaw) throw new StudioError('FILE_NOT_FOUND', '缺少文件路径', 400)
  if (/[\x00-\x1f\x7f]/.test(normalizedRaw)) {
    throw new StudioError('INVALID_PATH', '文件路径包含非法控制字符', 400)
  }
  let expanded = normalizedRaw
  if (expanded.startsWith('~')) expanded = homedir() + expanded.slice(1)
  const lexical = isAbsolute(expanded) ? resolvePath(expanded) : resolvePath(ctx.realRoot, expanded)
  if (isInternalDshDir(lexical)) {
    throw new StudioError('PATH_OUTSIDE_WORKSPACE', '禁止写入 .dsh 内部目录', 400)
  }
  if (!isPathWithin(ctx.realRoot, lexical) && !isPathWithin(ctx.root, lexical)) {
    throw new StudioError('PATH_OUTSIDE_WORKSPACE', '文件不在当前工作区内（仅允许保存到工作区）', 400)
  }
  const base = basename(lexical)
  if (!base || base === '.' || base === '..') throw new StudioError('INVALID_PATH', '文件名不合法', 400)
  const parentLexical = resolvePath(lexical, '..')
  if (isInternalDshDir(parentLexical)) throw new StudioError('PATH_OUTSIDE_WORKSPACE', '禁止写入 .dsh 内部目录', 400)
  let parentDir: string
  try {
    parentDir = await realpath(parentLexical)
  } catch {
    throw new StudioError('PATH_NOT_FOUND', '目标目录不存在', 404)
  }
  if (!isPathWithin(ctx.realRoot, parentDir) || isInternalDshDir(parentDir)) {
    throw new StudioError('PATH_OUTSIDE_WORKSPACE', '目标目录不在当前工作区内', 400)
  }
  let pst
  try { pst = await stat(parentDir) } catch { throw new StudioError('PATH_NOT_FOUND', '目标目录不存在', 404) }
  if (!pst.isDirectory()) throw new StudioError('PATH_NOT_FOUND', '目标父路径不是目录', 400)
  const realPath = join(parentDir, base)
  if (isInternalDshDir(realPath)) throw new StudioError('PATH_OUTSIDE_WORKSPACE', '禁止写入 .dsh 内部目录', 400)
  for (const forbidden of opts.forbiddenRoots ?? []) {
    if (!forbidden) continue
    try {
      const realForbidden = await realpath(forbidden)
      if (isPathWithin(realForbidden, realPath)) {
        throw new StudioError('PATH_OUTSIDE_WORKSPACE', '禁止写入插件内部临时目录', 400)
      }
    } catch (err) {
      if (err instanceof StudioError) throw err
    }
  }
  let exists = false
  try {
    const st = await stat(realPath)
    if (st.isDirectory()) throw new StudioError('NOT_A_FILE', '目标路径是目录', 400)
    exists = true
  } catch (err) {
    if (err instanceof StudioError) throw err
    exists = false
  }
  return {
    lexicalPath: lexical,
    realPath,
    relativePath: relative(ctx.realRoot, realPath).split(sep).join('/'),
    parentDir,
    exists,
    ext: extname(realPath).toLowerCase(),
  }
}
