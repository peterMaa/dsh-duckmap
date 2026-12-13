/**
 * 零外部新依赖的 `.xlsx`（Office Open XML 工作簿）解析与测试构造器，基于项目已内置的 `fflate`。
 *
 * 针对真实对话/政企业务 Excel 的专项增强：
 * 1. 多 Sheet 识别与优选：跳过「封面 / 填表说明 / 目录」等纯描述页，自动优选含经纬度或省市区/地址列的数据表；
 * 2. 合并大标题自动跳行：若第 1 行是跨列大标题（如「2026年宁夏重点合作项目清单」），自动识别第 2/3 行为真实表头；
 * 3. 共享字符串（sharedStrings）、内联字符串（inlineStr）、公式缓存值与横向合并表头展开；
 * 4. 自动过滤全空行与末尾「合计 / 总计 / 汇总」统计汇总行，避免污染空间要素。
 *
 * Zero-new-dependency `.xlsx` (Office Open XML workbook) parser and test-fixture builder built on the bundled `fflate`.
 *
 * Enhancements for real-world chat and enterprise spreadsheets:
 * 1. Multi-sheet detection and selection: skip purely descriptive sheets (cover, instructions, table of contents) and prefer sheets containing coordinate or address columns;
 * 2. Merged-title row skipping: when row 1 is a merged cross-column title (e.g., a 2026 project list), detect rows 2/3 as the real header;
 * 3. sharedStrings, inlineStr, cached formula values, and expansion of horizontally merged headers;
 * 4. Filter out fully empty rows and trailing total/summary rows so they do not pollute spatial features.
 */
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { detectCoordColumns } from './duckdb/geometry.js'
import { detectAddressAndRegionColumns } from './amap-geocode.js'

export interface ParsedSheet {
  name: string
  headers: string[]
  rows: Array<Record<string, unknown>>
}

export interface ParsedWorkbook {
  sheets: ParsedSheet[]
  /** 按显式指定或空间信息丰度自动选中的最佳工作表。 / Best worksheet selected explicitly or by spatial-information richness. */
  selected: ParsedSheet
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function encodeXmlEntities(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** Excel 列字母（A, B, ..., Z, AA, AB）→ 0 基列下标。 / Excel column letters (A, B, ..., Z, AA, AB) -> 0-based column index. */
export function colLettersToIndex(letters: string): number {
  let n = 0
  for (let i = 0; i < letters.length; i++) {
    const code = letters.charCodeAt(i)
    const upper = code >= 97 ? code - 32 : code
    if (upper < 65 || upper > 90) continue
    n = n * 26 + (upper - 64)
  }
  return Math.max(0, n - 1)
}

/** 0 基列下标 → Excel 列字母。 / 0-based column index -> Excel column letters. */
export function indexToColLetters(idx: number): string {
  let n = idx + 1
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out || 'A'
}

function parseCellRef(ref: string): { col: number; row: number } | null {
  const m = /^([A-Za-z]+)(\d+)$/.exec(ref.trim())
  if (!m) return null
  return {
    col: colLettersToIndex(m[1]!),
    row: Math.max(0, parseInt(m[2]!, 10) - 1),
  }
}

function parseSharedStrings(xml: string): string[] {
  const out: string[] = []
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g
  let m: RegExpExecArray | null
  while ((m = siRe.exec(xml)) !== null) {
    // 剔除拼音注音块 <rPh>...</rPh>，防止中文注音字符混入正文 / Strip phonetic ruby blocks <rPh>...</rPh> so Chinese phonetic characters do not leak into the text
    const body = m[1]!.replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, '')
    const parts: string[] = []
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g
    let tm: RegExpExecArray | null
    while ((tm = tRe.exec(body)) !== null) {
      parts.push(decodeXmlEntities(tm[1]!))
    }
    out.push(parts.join(''))
  }
  return out
}

function parseWorkbookMeta(
  workbookXml: string,
  relsXml: string,
): Array<{ name: string; path: string }> {
  const relMap = new Map<string, string>()
  const relRe = /<Relationship\b([^>]*?)\/?>/g
  let rm: RegExpExecArray | null
  while ((rm = relRe.exec(relsXml)) !== null) {
    const attrs = rm[1]!
    const id = /\bId="([^"]+)"/.exec(attrs)?.[1]
    const target = /\bTarget="([^"]+)"/.exec(attrs)?.[1]
    if (id && target) {
      const clean = target.replace(/^\/+/, '')
      relMap.set(id, clean.startsWith('xl/') ? clean : `xl/${clean.replace(/^\.\//, '')}`)
    }
  }

  const sheets: Array<{ name: string; path: string }> = []
  const sheetRe = /<sheet\b([^>]*?)\/?>/g
  let sm: RegExpExecArray | null
  let fallbackIdx = 1
  while ((sm = sheetRe.exec(workbookXml)) !== null) {
    const attrs = sm[1]!
    const state = /\bstate="([^"]+)"/.exec(attrs)?.[1]
    if (state === 'hidden' || state === 'veryHidden') continue
    const name = decodeXmlEntities(/\bname="([^"]+)"/.exec(attrs)?.[1] ?? `Sheet${fallbackIdx}`)
    const rid = /\br:id="([^"]+)"/.exec(attrs)?.[1]
    const path = (rid ? relMap.get(rid) : undefined) ?? `xl/worksheets/sheet${fallbackIdx}.xml`
    sheets.push({ name, path })
    fallbackIdx++
  }
  return sheets
}

function parseWorksheetGrid(sheetXml: string, sharedStrings: string[]): unknown[][] {
  const grid: unknown[][] = []
  const rowRe = /<row\b([^>]*)>([\s\S]*?)<\/row>/g
  let rm: RegExpExecArray | null
  let autoRow = 0
  while ((rm = rowRe.exec(sheetXml)) !== null) {
    const rowAttrs = rm[1]!
    const rNum = /\br="(\d+)"/.exec(rowAttrs)?.[1]
    const rowIdx = rNum ? Math.max(0, parseInt(rNum, 10) - 1) : autoRow
    autoRow = rowIdx + 1
    const rowArr = grid[rowIdx] ?? (grid[rowIdx] = [])

    const cellBody = rm[2]!
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g
    let cm: RegExpExecArray | null
    let autoCol = 0
    while ((cm = cellRe.exec(cellBody)) !== null) {
      const cAttrs = cm[1]!
      const inner = cm[2] ?? ''
      const refStr = /\br="([A-Za-z]+\d+)"/.exec(cAttrs)?.[1]
      const colIdx = refStr ? (parseCellRef(refStr)?.col ?? autoCol) : autoCol
      autoCol = colIdx + 1
      const cType = /\bt="([^"]+)"/.exec(cAttrs)?.[1] ?? ''

      let val: unknown = null
      if (cType === 'inlineStr') {
        const parts: string[] = []
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g
        let tm: RegExpExecArray | null
        while ((tm = tRe.exec(inner)) !== null) parts.push(decodeXmlEntities(tm[1]!))
        val = parts.join('')
      } else {
        const vRaw = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1]
        if (vRaw !== undefined) {
          const decoded = decodeXmlEntities(vRaw.trim())
          if (cType === 's') {
            const sIdx = parseInt(decoded, 10)
            val = sharedStrings[sIdx] ?? ''
          } else if (cType === 'b') {
            val = decoded === '1' || decoded.toLowerCase() === 'true'
          } else if (cType === 'str' || cType === 'e') {
            val = decoded
          } else {
            const num = Number(decoded)
            val = decoded !== '' && Number.isFinite(num) ? num : decoded
          }
        }
      }
      rowArr[colIdx] = val
    }
  }

  // 处理合并单元格（<mergeCell ref="A1:D1"/>）：仅在左上角有值且目标格为空时填充，便于复合表头对齐 / Handle merged cells (<mergeCell ref="A1:D1"/>): fill only when the top-left cell has a value and the target cell is empty, keeping composite headers aligned
  const mergeRe = /<mergeCell\b[^>]*\bref="([A-Za-z]+\d+):([A-Za-z]+\d+)"/g
  let mm: RegExpExecArray | null
  while ((mm = mergeRe.exec(sheetXml)) !== null) {
    const start = parseCellRef(mm[1]!)
    const end = parseCellRef(mm[2]!)
    if (!start || !end) continue
    // 横幅大标题（单行跨 ≥3 列且该行无其他值）不横向复制，以便识别它是标题而非表头 / Do not copy banner-style titles horizontally (a single row spanning >=3 columns with no other values) so they are recognized as titles rather than headers
    if (start.row === end.row && end.col - start.col >= 2) {
      const r = grid[start.row] ?? []
      const nonEmpty = r.filter((x) => x !== null && x !== undefined && String(x).trim() !== '')
      if (nonEmpty.length <= 1) continue
    }
    const originVal = grid[start.row]?.[start.col]
    if (originVal == null || String(originVal).trim() === '') continue
    for (let r = start.row; r <= Math.min(end.row, start.row + 20); r++) {
      const rowArr = grid[r] ?? (grid[r] = [])
      for (let c = start.col; c <= Math.min(end.col, start.col + 30); c++) {
        if (rowArr[c] == null || rowArr[c] === '') rowArr[c] = originVal
      }
    }
  }

  return grid
}

/** 在前 6 个非空行中自动定位真实表头行（跳过跨列大标题、单位说明行）。 / Automatically locates the real header row among the first 6 non-empty rows (skipping cross-column banners and unit-description rows). */
function detectHeaderRowIndex(nonEmptyRows: Array<{ idx: number; cells: unknown[] }>): number {
  if (nonEmptyRows.length <= 1) return 0
  const candidates = nonEmptyRows.slice(0, Math.min(6, nonEmptyRows.length))
  let bestPos = 0
  let bestScore = -Infinity

  for (let i = 0; i < candidates.length; i++) {
    const cells = candidates[i]!.cells
    const texts = cells
      .map((c) => (c == null ? '' : String(c).trim()))
      .filter(Boolean)
    const uniqueTexts = new Set(texts)
    if (uniqueTexts.size === 0) continue

    let score = uniqueTexts.size * 5
    // 纯字符串占比高更像表头；含大量纯浮点数更像数据行 / A high share of pure strings suggests a header; many pure floats suggest a data row
    const stringLike = texts.filter((t) => Number.isNaN(Number(t))).length
    score += stringLike * 4

    // 命中经纬度或省市区地址关键词给高权重 / Give high weight when coordinate or province/city/address keywords are hit
    const coords = detectCoordColumns(texts)
    if (coords.lon && coords.lat) score += 60
    const geoCols = detectAddressAndRegionColumns(texts)
    if (geoCols.addressCol || geoCols.regionCols.length > 0) score += 45

    // 单格大标题行（如第 1 行只有 1 个非空单元格，而下一行有 ≥3 列）扣分 / Penalize single-cell title rows (e.g., row 1 has only 1 non-empty cell while the next row has >=3 columns)
    if (uniqueTexts.size === 1 && candidates[i + 1]) {
      const nextTexts = candidates[i + 1]!.cells.filter((c) => c != null && String(c).trim() !== '')
      if (nextTexts.length >= 2) score -= 50
    }

    if (score > bestScore) {
      bestScore = score
      bestPos = i
    }
  }
  return bestPos
}

function gridToSheet(name: string, grid: unknown[][]): ParsedSheet {
  const nonEmpty: Array<{ idx: number; cells: unknown[] }> = []
  for (let i = 0; i < grid.length; i++) {
    const r = grid[i]
    if (!r) continue
    if (r.some((v) => v !== null && v !== undefined && String(v).trim() !== '')) {
      nonEmpty.push({ idx: i, cells: r })
    }
  }
  if (nonEmpty.length === 0) return { name, headers: [], rows: [] }

  const headerPos = detectHeaderRowIndex(nonEmpty)
  const rawHeaderCells = nonEmpty[headerPos]!.cells
  const maxCols = Math.max(
    rawHeaderCells.length,
    ...nonEmpty.slice(headerPos + 1).map((r) => r.cells.length),
  )

  const headers: string[] = []
  const used = new Set<string>()
  for (let c = 0; c < maxCols; c++) {
    const raw = rawHeaderCells[c]
    let base = raw == null || String(raw).trim() === '' ? `col_${c + 1}` : String(raw).trim().replace(/\s+/g, '_')
    let h = base
    let dup = 2
    while (used.has(h)) h = `${base}_${dup++}`
    used.add(h)
    headers.push(h)
  }

  const rows: Array<Record<string, unknown>> = []
  for (let i = headerPos + 1; i < nonEmpty.length; i++) {
    const cells = nonEmpty[i]!.cells
    // 识别尾部「合计 / 总计 / 汇总」统计行：首列是合计词且其余大部分文本列为空时跳过 / Detect trailing total/summary rows (合计 / 总计 / 汇总): skip when the first column is a total word and most other text columns are empty
    const firstNonEmpty = cells.find((v) => v != null && String(v).trim() !== '')
    if (
      i >= nonEmpty.length - 3
      && typeof firstNonEmpty === 'string'
      && /^(合计|总计|小计|汇总|total|sum)$/i.test(firstNonEmpty.trim())
    ) {
      continue
    }
    const obj: Record<string, unknown> = {}
    let hasVal = false
    for (let c = 0; c < headers.length; c++) {
      const v = cells[c]
      if (v !== undefined && v !== null && String(v).trim() !== '') hasVal = true
      obj[headers[c]!] = v === undefined ? null : v
    }
    if (hasVal) rows.push(obj)
  }

  return { name, headers, rows }
}

/** 评估工作表的空间信息丰度，用于在多 Sheet 工作簿中自动选中最佳业务数据表。 / Scores a worksheet's spatial-information richness, used to auto-select the best business data sheet in a multi-sheet workbook. */
function scoreSheetForGis(sheet: ParsedSheet): number {
  if (sheet.rows.length === 0 || sheet.headers.length === 0) return -1000
  let score = Math.min(sheet.rows.length, 50)
  if (/^(封面|目录|说明|填表说明|编制说明|readme|cover|notes?)$/i.test(sheet.name.trim())) {
    score -= 200
  }
  const coords = detectCoordColumns(sheet.headers)
  if (coords.lon && coords.lat) score += 200
  const geoCols = detectAddressAndRegionColumns(sheet.headers)
  if (geoCols.addressCol) score += 120
  if (geoCols.regionCols.length > 0) score += 100
  return score
}

/**
 * 解析 `.xlsx` 二进制 Buffer，返回全部可见工作表及自动优选（或显式指定）的目标工作表。
 *
 * Parses an `.xlsx` binary Buffer and returns all visible worksheets plus the auto-selected (or explicitly specified) target worksheet.
 */
export function parseXlsxBuffer(buf: Buffer | Uint8Array, opts: { sheet?: string | number } = {}): ParsedWorkbook {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  // 旧版二进制 BIFF8 (.xls，魔数 D0 CF 11 E0) 给出明确提示 / Old binary BIFF8 (.xls, magic D0 CF 11 E0): give a clear hint
  if (u8.length >= 4 && u8[0] === 0xd0 && u8[1] === 0xcf && u8[2] === 0x11 && u8[3] === 0xe0) {
    throw new Error('检测到旧版二进制 .xls（Excel 97-2003 OLE2 格式），请另存为标准 .xlsx 或 .csv 后导入')
  }

  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(u8)
  } catch {
    throw new Error('无法解压 .xlsx 文件（文件可能已损坏或非标准 Office Open XML 格式）')
  }

  const getEntryText = (targetPath: string): string | null => {
    const direct = files[targetPath]
    if (direct) return strFromU8(direct)
    const lower = targetPath.toLowerCase()
    for (const [k, v] of Object.entries(files)) {
      if (k.toLowerCase() === lower) return strFromU8(v)
    }
    return null
  }

  const workbookXml = getEntryText('xl/workbook.xml')
  if (!workbookXml) throw new Error('.xlsx 缺少 xl/workbook.xml 核心结构')
  const relsXml = getEntryText('xl/_rels/workbook.xml.rels') ?? ''
  const sharedStringsXml = getEntryText('xl/sharedStrings.xml')
  const sharedStrings = sharedStringsXml ? parseSharedStrings(sharedStringsXml) : []

  const metas = parseWorkbookMeta(workbookXml, relsXml)
  const sheets: ParsedSheet[] = []
  for (const meta of metas) {
    const xml = getEntryText(meta.path)
    if (!xml) continue
    sheets.push(gridToSheet(meta.name, parseWorksheetGrid(xml, sharedStrings)))
  }

  if (sheets.length === 0) throw new Error('Excel 工作簿中没有可读取的工作表')

  let selected: ParsedSheet | undefined
  if (typeof opts.sheet === 'number') {
    selected = sheets[opts.sheet]
    if (!selected) throw new Error(`Excel 工作表序号 ${opts.sheet} 超出范围（共 ${sheets.length} 个工作表）`)
  } else if (typeof opts.sheet === 'string' && opts.sheet.trim()) {
    const want = opts.sheet.trim()
    selected = sheets.find((s) => s.name === want) ?? sheets.find((s) => s.name.toLowerCase() === want.toLowerCase())
    if (!selected) {
      throw new Error(`Excel 中未找到工作表「${want}」（可用工作表：${sheets.map((s) => s.name).join('、')}）`)
    }
  } else {
    selected = [...sheets].sort((a, b) => scoreSheetForGis(b) - scoreSheetForGis(a))[0]!
  }

  if (selected.rows.length === 0) {
    throw new Error(`Excel 工作表「${selected.name}」没有有效数据行`)
  }

  return { sheets, selected }
}

/**
 * 轻量 `.xlsx` 内存生成器（供单测与示例构造真实多 Sheet / 合并标题行 Office Open XML 字节流）。
 *
 * Lightweight in-memory `.xlsx` generator (for unit tests and examples to build real multi-sheet / merged-title-row Office Open XML byte streams).
 */
export function buildXlsxBuffer(
  sheetsInput: Array<{ name: string; rows: Array<Array<string | number | boolean | null>>; merges?: string[] }>,
): Buffer {
  const sharedMap = new Map<string, number>()
  const sharedList: string[] = []
  const intern = (s: string): number => {
    const hit = sharedMap.get(s)
    if (hit !== undefined) return hit
    const idx = sharedList.length
    sharedList.push(s)
    sharedMap.set(s, idx)
    return idx
  }

  const entries: Record<string, Uint8Array> = {}
  const sheetEntriesXml: string[] = []
  const relEntriesXml: string[] = []
  const contentTypeOverrides: string[] = []

  sheetsInput.forEach((sh, i) => {
    const num = i + 1
    const rid = `rId${num}`
    sheetEntriesXml.push(`<sheet name="${encodeXmlEntities(sh.name)}" sheetId="${num}" r:id="${rid}"/>`)
    relEntriesXml.push(
      `<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${num}.xml"/>`,
    )
    contentTypeOverrides.push(
      `<Override PartName="/xl/worksheets/sheet${num}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    )

    const rowsXml = sh.rows.map((r, rIdx) => {
      const cellsXml = r.map((cell, cIdx) => {
        if (cell === null || cell === undefined) return ''
        const ref = `${indexToColLetters(cIdx)}${rIdx + 1}`
        if (typeof cell === 'number' && Number.isFinite(cell)) {
          return `<c r="${ref}"><v>${cell}</v></c>`
        }
        if (typeof cell === 'boolean') {
          return `<c r="${ref}" t="b"><v>${cell ? 1 : 0}</v></c>`
        }
        const sIdx = intern(String(cell))
        return `<c r="${ref}" t="s"><v>${sIdx}</v></c>`
      }).filter(Boolean).join('')
      return `<row r="${rIdx + 1}">${cellsXml}</row>`
    }).join('')

    const mergesXml = sh.merges && sh.merges.length > 0
      ? `<mergeCells count="${sh.merges.length}">${sh.merges.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>`
      : ''

    const wsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
      + `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowsXml}</sheetData>${mergesXml}</worksheet>`
    entries[`xl/worksheets/sheet${num}.xml`] = strToU8(wsXml)
  })

  const sstId = `rId${sheetsInput.length + 1}`
  relEntriesXml.push(
    `<Relationship Id="${sstId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>`,
  )

  entries['[Content_Types].xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
    + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
    + `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`
    + `<Default Extension="xml" ContentType="application/xml"/>`
    + `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>`
    + `<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>`
    + `${contentTypeOverrides.join('')}`
    + `</Types>`,
  )
  entries['_rels/.rels'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
    + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>`
    + `</Relationships>`,
  )
  entries['xl/workbook.xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
    + `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`
    + `<sheets>${sheetEntriesXml.join('')}</sheets>`
    + `</workbook>`,
  )
  entries['xl/_rels/workbook.xml.rels'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
    + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relEntriesXml.join('')}</Relationships>`,
  )
  entries['xl/sharedStrings.xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
    + `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sharedList.length}" uniqueCount="${sharedList.length}">`
    + `${sharedList.map((s) => `<si><t>${encodeXmlEntities(s)}</t></si>`).join('')}`
    + `</sst>`,
  )

  return Buffer.from(zipSync(entries))
}
