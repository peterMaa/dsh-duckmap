/**
 * KMZ（ZIP + KML）解包器：使用 fflate 仅读取中央目录并解压选中的 KML 条目，
 * 不落用户可控路径（临时文件由调用方用随机名生成），限制条目数/单条目体积/总体积/压缩比。
 * KMZ (ZIP + KML) extractor: uses fflate to list entries then inflate only the chosen KML entry.
 * Never writes user-controlled paths (caller uses a random temp name), and enforces entry-count/size/ratio limits.
 */
import { unzipSync } from 'fflate'
import { TileArchiveError, errMessage } from '../../tiles/errors.js'
import { MAX_LOCAL_TEXT_BYTES } from '../../upload-limits.js'

export const KMZ_MAX_ENTRIES = 512
export const KMZ_MAX_ENTRY_BYTES = 256 * 1024 * 1024
export const KMZ_MAX_TOTAL_BYTES = 512 * 1024 * 1024
export const KMZ_MAX_COMPRESSION_RATIO = 200
export const KMZ_RATIO_GUARD_MIN_BYTES = 1024 * 1024

export interface KmzEntryInfo {
  name: string
  compressedSize: number
  originalSize: number
}

export interface KmzExtractResult {
  kmlBytes: Uint8Array
  entryName: string
  warnings: string[]
  entries: number
}

/** 校验 ZIP 条目名无路径穿越（zip slip）。 / Reject zip-slip entry names. */
export function isUnsafeZipEntryName(name: string): boolean {
  if (!name) return false
  if (name.startsWith('/') || name.startsWith('\\')) return true
  if (/^[A-Za-z]:[\\/]/.test(name)) return true
  if (name.includes('\\')) return true
  const parts = name.split('/')
  return parts.some((p) => p === '..' || p === '.')
}

/** 仅列出 ZIP 条目（不实际解压内容）。 / List ZIP entries without inflating content. */
export function listKmzEntries(data: Uint8Array): KmzEntryInfo[] {
  const entries: KmzEntryInfo[] = []
  try {
    unzipSync(data, {
      filter: (info) => {
        if (entries.length >= KMZ_MAX_ENTRIES) {
          throw new TileArchiveError('CORRUPT_FILE', `KMZ 条目数超过上限 ${KMZ_MAX_ENTRIES}，疑似压缩炸弹`)
        }
        if (isUnsafeZipEntryName(info.name)) {
          throw new TileArchiveError('CORRUPT_FILE', `KMZ 内含非法路径条目「${info.name}」（疑似 zip slip）`)
        }
        const originalSize = typeof info.originalSize === 'number' ? info.originalSize : 0
        const compressedSize = typeof info.size === 'number' ? info.size : 0
        if (originalSize > KMZ_MAX_ENTRY_BYTES) {
          throw new TileArchiveError('CORRUPT_FILE', `KMZ 条目「${info.name}」解压后体积超过 ${Math.round(KMZ_MAX_ENTRY_BYTES / 1024 / 1024)}MB 上限`)
        }
        const total = entries.reduce((s, e) => s + e.originalSize, 0) + originalSize
        if (total > KMZ_MAX_TOTAL_BYTES) {
          throw new TileArchiveError('CORRUPT_FILE', `KMZ 解压总大小超过 ${Math.round(KMZ_MAX_TOTAL_BYTES / 1024 / 1024)}MB 上限`)
        }
        if (originalSize > KMZ_RATIO_GUARD_MIN_BYTES && originalSize / Math.max(compressedSize, 1) > KMZ_MAX_COMPRESSION_RATIO) {
          throw new TileArchiveError('CORRUPT_FILE', `KMZ 条目「${info.name}」压缩比异常（疑似压缩炸弹）`)
        }
        entries.push({ name: info.name, compressedSize, originalSize })
        return false // 不解压 / skip decompression
      },
    })
  } catch (err) {
    if (err instanceof TileArchiveError) throw err
    throw new TileArchiveError('CORRUPT_FILE', `KMZ 解包失败：${errMessage(err)}`)
  }
  return entries
}

/** 选择主 KML 条目：优先根目录 doc.kml，否则体积最大的 .kml。 / Pick the main KML entry: root doc.kml first, else the largest .kml. */
export function pickKmzKmlEntry(entries: KmzEntryInfo[]): KmzEntryInfo | null {
  const kmls = entries.filter((e) => e.name.toLowerCase().endsWith('.kml') && !e.name.split('/').pop()!.startsWith('._'))
  if (kmls.length === 0) return null
  const rootDoc = kmls.find((e) => e.name.toLowerCase() === 'doc.kml' || e.name.toLowerCase().endsWith('/doc.kml'))
  if (rootDoc) return rootDoc
  let best = kmls[0]!
  for (const e of kmls) {
    if (e.originalSize > best.originalSize) best = e
  }
  return best
}

/** 从 KMZ 字节中提取主 KML 内容。 / Extract the main KML bytes from a KMZ buffer. */
export function extractKmlFromKmz(data: Uint8Array): KmzExtractResult {
  if (data.byteLength === 0) throw new TileArchiveError('EMPTY_FILE', 'KMZ 文件为空')
  if (data.byteLength > MAX_LOCAL_TEXT_BYTES) {
    throw new TileArchiveError('FILE_TOO_LARGE', `KMZ 文件超过 ${Math.round(MAX_LOCAL_TEXT_BYTES / 1024 / 1024)}MB 上限，请拆分后再加载`)
  }
  const entries = listKmzEntries(data)
  const chosen = pickKmzKmlEntry(entries)
  if (!chosen) {
    throw new TileArchiveError('CORRUPT_FILE', 'KMZ 中未找到 .kml 文件')
  }
  let extracted: Record<string, Uint8Array>
  try {
    extracted = unzipSync(data, { filter: (info) => info.name === chosen.name })
  } catch (err) {
    if (err instanceof TileArchiveError) throw err
    throw new TileArchiveError('CORRUPT_FILE', `KMZ 解压 KML 失败：${errMessage(err)}`)
  }
  const kmlBytes = extracted[chosen.name]
  if (!kmlBytes || kmlBytes.byteLength === 0) {
    throw new TileArchiveError('CORRUPT_FILE', `KMZ 中的「${chosen.name}」为空或解压失败`)
  }
  if (kmlBytes.byteLength > KMZ_MAX_ENTRY_BYTES) {
    throw new TileArchiveError('CORRUPT_FILE', `KMZ 解压后的 KML 超过 ${Math.round(KMZ_MAX_ENTRY_BYTES / 1024 / 1024)}MB 上限`)
  }
  const warnings: string[] = []
  const otherKml = entries.filter((e) => e.name !== chosen.name && e.name.toLowerCase().endsWith('.kml'))
  if (otherKml.length > 0) {
    warnings.push(`KMZ 含多个 KML，仅使用「${chosen.name}」`)
  }
  return { kmlBytes, entryName: chosen.name, warnings, entries: entries.length }
}

/** 是否为 ZIP 文件头。 / Whether bytes start with ZIP magic. */
export function isZipMagic(data: Uint8Array): boolean {
  return data.byteLength >= 4 && data[0] === 0x50 && data[1] === 0x4b && (data[2] === 0x03 || data[2] === 0x05 || data[2] === 0x07)
}
