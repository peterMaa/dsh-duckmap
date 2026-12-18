/**
 * AI 工具共用的格式源路径解析与远程小文件临时落盘。
 * Shared source-path resolution and remote small-file staging for AI tools.
 */
import { existsSync } from 'node:fs'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { resolveSourceLocal } from '../../dataset-load.js'
import { resolveSessionWorkDir } from '../../host-workdir.js'
import { fetchData } from '../../http-fetch.js'
import { formatFromExt } from '../../formats/sniff.js'
import { isRegistryExt, isRegistryFormat } from '../../formats/registry.js'
import { MAX_BROWSER_UPLOAD_BYTES } from '../../upload-limits.js'

export function clampToolThreshold(v: number | undefined): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 10
  return Math.max(1, Math.min(100, Math.round(v)))
}

function expandHome(source: string): string {
  if (source === '~') return homedir()
  if (source.startsWith('~/') || source.startsWith('~\\')) return join(homedir(), source.slice(2))
  return source
}

/** 解析 AI 工具传入的本地路径：绝对路径直用；相对路径优先工作区目录，其次插件包根与 cwd。 / Resolve a tool-provided local path. */
export async function resolveToolLocalPath(ctx: Context | undefined, sessionId: string | undefined, source: string): Promise<string> {
  const expanded = expandHome(source.trim())
  if (isAbsolute(expanded) || /^[a-zA-Z]:[\\/]/.test(expanded)) return expanded
  const workDir = await resolveSessionWorkDir(ctx, sessionId).catch(() => null)
  if (workDir) {
    const candidate = resolve(workDir, expanded)
    if (existsSync(candidate)) return candidate
  }
  const local = resolveSourceLocal(expanded)
  if (existsSync(local)) return local
  const cwdCandidate = resolve(process.cwd(), expanded)
  if (existsSync(cwdCandidate)) return cwdCandidate
  return workDir ? resolve(workDir, expanded) : local
}

export function fileNameFromUrl(source: string): string {
  try {
    const u = new URL(source)
    const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() ?? '')
    const cleaned = last.replace(/[\\/\0]/g, '_').trim()
    return cleaned || 'download'
  } catch {
    return 'download'
  }
}

export interface RemoteFormatHint {
  isRemoteUrl: (source: string) => boolean
  extOfSource: (source: string) => string
}

export function isRemoteUrl(source: string): boolean {
  return /^https?:\/\//i.test(source)
}

export function extOfSource(source: string): string {
  const remote = isRemoteUrl(source)
  const clean = remote ? fileNameFromUrl(source) : source
  return clean.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() ?? ''
}

export interface StagedRemoteFile {
  tempDir: string
  tempPath: string
  fileName: string
  bytes: number
}

/**
 * 抓取 ≤32MB 的远程文件到临时目录；远程瓦片归档与超限文件给出本地路径直读提示。
 * Fetch a ≤32MB remote file into a temp dir; remote tile archives and oversized files get local-path guidance.
 */
export async function stageRemoteFile(source: string, opts: { timeoutMs?: number } = {}): Promise<StagedRemoteFile> {
  const ext = extOfSource(source)
  if (formatFromExt(ext) === 'mbtiles' || formatFromExt(ext) === 'pmtiles') {
    throw new Error('远程瓦片归档（MBTiles/PMTiles）体积通常较大，暂不支持远程加载，请下载后使用本地路径加载（支持百 MB 级直读）')
  }
  const fileName = fileNameFromUrl(source)
  let buffer: Buffer
  try {
    const res = await fetchData(source, { maxBytes: MAX_BROWSER_UPLOAD_BYTES, timeoutMs: opts.timeoutMs ?? 60000 })
    buffer = res.buffer
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/上限/.test(msg) || /超过/.test(msg)) {
      throw new Error(`远程文件超过 32MB 上限（${msg}）；请先下载到本地再用本地路径加载（支持大文件与瓦片归档直读）`)
    }
    throw err
  }
  const tempDir = await mkdtemp(join(tmpdir(), 'dsh-duckmap-remote-'))
  const safeName = basename(fileName).replace(/[\\/\0]/g, '_') || 'download'
  const tempPath = join(tempDir, safeName)
  await writeFile(tempPath, buffer)
  return { tempDir, tempPath, fileName: safeName, bytes: buffer.byteLength }
}

/** 该是否属于 formats 管道或扩展名像新格式（用于决定是否远程抓取探测）。 / Whether a source should go through the formats pipeline. */
export function looksLikeNewFormatSource(source: string): boolean {
  const ext = extOfSource(source)
  return isRegistryExt(ext) || isRegistryFormat(formatFromExt(ext))
}

export { MAX_BROWSER_UPLOAD_BYTES }
