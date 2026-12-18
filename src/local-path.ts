/**
 * 本地文件路径规范化与工作区边界校验（供 /webgis/load-local 与工作区文件拖拽复用）。
 * Local path normalization and workspace boundary checks (shared by /webgis/load-local and workspace file drag).
 */
import { isAbsolute, relative, resolve as resolvePath, sep } from 'node:path'
import { realpath } from 'node:fs/promises'

/**
 * 规范化用户传入的本地路径：
 * - 去掉聊天引用常见的前导 `@`；
 * - 仅当输入是 `file://` URI 时执行 `decodeURIComponent`（处理 `%20` 等 URI 转义）；
 * - 普通本地路径原样保留，避免字面 `%`（如 `100%report.csv`）抛 URIError 或 `%20` 被误解码。
 *
 * Normalize a user-supplied local path: strip a leading `@`; decode only `file://` URIs, so literal `%`
 * in ordinary paths (e.g. `100%report.csv`) neither throws URIError nor turns `%20` into a space.
 */
export function normalizeLocalPathInput(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return ''
  const cleaned = trimmed.replace(/^@/, '')
  if (!/^file:\/\//i.test(cleaned)) return cleaned
  const stripped = cleaned.replace(/^file:\/\//i, '')
  try {
    return decodeURIComponent(stripped)
  } catch {
    // 非法百分号转义时保留原文，交给后续 existsSync / 错误处理 / Keep raw text on malformed escapes
    return stripped
  }
}

/**
 * 判断目标路径是否位于工作区根目录内（词法判断，不解析符号链接）。
 * Whether target is lexically inside root (symlinks not resolved).
 */
export function isPathInsideWorkspace(root: string, target: string): boolean {
  const rel = relative(resolvePath(root), resolvePath(target))
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * 词法 + realpath 双重校验目标路径确实位于工作区根目录内（拒绝 `..` 与符号链接逃逸）。
 * Whether target really lives inside root after resolving symlinks (rejects `..` and symlink escapes).
 */
export async function isRealPathInsideWorkspace(root: string, target: string): Promise<boolean> {
  try {
    const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(target)])
    const rel = relative(realRoot, realTarget)
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
  } catch {
    return false
  }
}
