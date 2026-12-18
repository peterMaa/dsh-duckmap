/**
 * 零依赖受限 Markdown 解析器 + 受控 HTML 字符串渲染器（预览与导出共用；无任何 DOM / 第三方依赖）。
 * 不解析原始 HTML、不执行脚本、不输出未净化 URL。
 *
 * Zero-dependency restricted Markdown parser + controlled HTML string renderer (shared by preview and export).
 * Raw HTML is never interpreted, no scripts run, and URLs are strictly sanitized.
 */
import { utf8ByteLength } from './schema.js'

export type MdInline =
  | { t: 'text'; v: string }
  | { t: 'code'; v: string }
  | { t: 'strong'; c: MdInline[] }
  | { t: 'em'; c: MdInline[] }
  | { t: 'del'; c: MdInline[] }
  | { t: 'link'; href: string; title?: string; c: MdInline[] }
  | { t: 'image'; src: string; alt: string; title?: string }
  | { t: 'br' }

export type MdBlock =
  | { t: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; c: MdInline[] }
  | { t: 'paragraph'; c: MdInline[] }
  | { t: 'code'; lang?: string; v: string }
  | { t: 'blockquote'; c: MdBlock[] }
  | { t: 'list'; ordered: boolean; start?: number; items: MdBlock[][] }
  | { t: 'table'; align: Array<'left' | 'center' | 'right' | null>; head: MdInline[][]; rows: MdInline[][][] }
  | { t: 'hr' }

export interface ParseMarkdownOptions {
  maxBytes?: number
  maxDepth?: number
  maxNodes?: number
}

const DEFAULT_MAX_BYTES = 200_000
const DEFAULT_MAX_DEPTH = 16
const DEFAULT_MAX_NODES = 20_000
const TRUNCATED_NOTE = '内容过长，已截断预览'

export function escHtml(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', colon: ':', tab: '\t', newline: '\n', sol: '/', bsol: '\\',
}

/** 只做一次 HTML 实体解码（用于 URL 协议检测防 `&#106;avascript:` 绕过）。 */
export function decodeHtmlEntitiesOnce(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);?/gi, (whole, body: string) => {
    const lower = body.toLowerCase()
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? safeFromCodePoint(code) : whole
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? safeFromCodePoint(code) : whole
    }
    return NAMED_ENTITIES[lower] ?? whole
  })
}

function safeFromCodePoint(code: number): string {
  try {
    return String.fromCodePoint(code)
  } catch {
    return ''
  }
}

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\ufeff]/g

function cleanUrlRaw(raw: string): string {
  let s = raw.replace(CONTROL_CHARS_RE, '')
  s = s.trim()
  s = decodeHtmlEntitiesOnce(s)
  s = s.replace(CONTROL_CHARS_RE, '').trim()
  return s
}

/**
 * URL 净化器：
 * - link 允许 http:/https:/mailto:/#锚点/相对路径（可通过 allowRelative:false 禁用）；
 * - image 仅允许 https:（拒绝 data:/blob:/file:/javascript:/vbscript: 等）。
 * 返回 null 表示拒绝。
 */
export function sanitizeUrl(
  raw: string,
  kind: 'link' | 'image',
  opts: { allowRelative?: boolean } = {},
): string | null {
  if (typeof raw !== 'string') return null
  let s = cleanUrlRaw(raw)
  if (!s) return null
  if (s.length > 2048) return null
  if (s.startsWith('#') && s.length > 1) {
    // 锚点仅允许安全字符
    return kind === 'link' ? s : null
  }
  // 检测协议（先去掉空白/控制字符后小写判断）
  const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(s.replace(/\s+/g, ''))
  // 特殊处理：形如 `java\tscript:` 经控制字符清理后已是 `javascript:`，但若夹入空格删除后再判断
  const compact = s.replace(/[\s\u0000-\u001f\u007f]+/g, '')
  const compactScheme = /^([a-z][a-z0-9+.-]*):/i.exec(compact)
  const scheme = (compactScheme?.[1] ?? schemeMatch?.[1] ?? '').toLowerCase()
  if (scheme) {
    if (kind === 'image') return scheme === 'https' ? s : null
    if (scheme === 'http' || scheme === 'https' || scheme === 'mailto') return s
    return null
  }
  // 无协议：// 开头为协议相对 URL，拒绝
  if (s.startsWith('//') || s.startsWith('\\') || /^[\\/]{2}/.test(s)) return null
  // 形如 `javascript&#58;` 已在上方解码；再检查是否残留 `:` 在首段前
  const colon = compact.indexOf(':')
  const slash = compact.indexOf('/')
  if (colon >= 0 && (slash < 0 || colon < slash)) {
    // 首段出现冒号但未匹配协议（如非法协议名）：一律拒绝
    return null
  }
  if (kind === 'image') return null
  if (opts.allowRelative === false) return null
  return s
}

function sanitizeLang(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const cleaned = raw.trim().toLowerCase()
  return /^[a-z0-9+#._-]{1,24}$/.test(cleaned) ? cleaned : undefined
}

/* ------------------------------------------------------------------ */
/* Block parser                                                        */
/* ------------------------------------------------------------------ */

interface ParseCtx {
  maxDepth: number
  maxNodes: number
  nodes: number
  truncated: boolean
}

function bumpNode(ctx: ParseCtx, n = 1): void {
  ctx.nodes += n
  if (ctx.nodes > ctx.maxNodes) ctx.truncated = true
}

function isBlank(line: string): boolean {
  return /^\s*$/.test(line)
}

const FENCE_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/
const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*#*[ \t]*$/
const HR_RE = /^ {0,3}(?:([-*_])(?:[ \t]*\1){2,})[ \t]*$/
const QUOTE_RE = /^ {0,3}> ?(.*)$/
const UL_RE = /^( {0,3})([-*+])[ \t]+(.*)$/
const OL_RE = /^( {0,3})(\d{1,9})[.)][ \t]+(.*)$/
const TABLE_DELIM_RE = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)+\|?\s*$/
const TABLE_DELIM_SINGLE_RE = /^\s*\|?\s*:?-{1,}:?\s*\|?\s*$/

function splitTableRow(line: string): string[] {
  let s = line.trim()
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1)
  const cells: string[] = []
  let cur = ''
  let inCode = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!
    if (ch === '\\' && s[i + 1] === '|') {
      cur += '|'
      i += 1
      continue
    }
    if (ch === '`') inCode = !inCode
    if (ch === '|' && !inCode) {
      cells.push(cur.trim())
      cur = ''
      continue
    }
    cur += ch
  }
  cells.push(cur.trim())
  return cells
}

function parseTableAlign(line: string): Array<'left' | 'center' | 'right' | null> {
  return splitTableRow(line).map((cell) => {
    const c = cell.trim()
    const left = c.startsWith(':')
    const right = c.endsWith(':')
    if (left && right) return 'center'
    if (left) return 'left'
    if (right) return 'right'
    return null
  })
}

function looksLikeTableStart(lines: string[], i: number): boolean {
  const head = lines[i]
  const delim = lines[i + 1]
  if (!head || !delim) return false
  if (!head.includes('|')) return false
  if (!TABLE_DELIM_RE.test(delim) && !(TABLE_DELIM_SINGLE_RE.test(delim) && splitTableRow(head).length === 1)) return false
  return splitTableRow(head).length === splitTableRow(delim).length
}

function isBlockStart(lines: string[], i: number): boolean {
  const line = lines[i]!
  if (isBlank(line)) return true
  if (FENCE_RE.test(line)) return true
  if (HEADING_RE.test(line)) return true
  if (HR_RE.test(line)) return true
  if (QUOTE_RE.test(line)) return true
  if (UL_RE.test(line) || OL_RE.test(line)) return true
  if (looksLikeTableStart(lines, i)) return true
  return false
}

function parseBlocks(lines: string[], ctx: ParseCtx, depth: number): MdBlock[] {
  const blocks: MdBlock[] = []
  let i = 0
  while (i < lines.length) {
    if (ctx.truncated) break
    const line = lines[i]!
    if (isBlank(line)) {
      i += 1
      continue
    }
    // fenced code
    const fence = FENCE_RE.exec(line)
    if (fence && fence[2]) {
      const marker = fence[2]!
      const fenceChar = marker[0]!
      const fenceLen = marker.length
      const info = (fence[3] ?? '').trim()
      const lang = sanitizeLang(info.split(/\s+/)[0])
      const codeLines: string[] = []
      i += 1
      while (i < lines.length) {
        const l = lines[i]!
        const close = new RegExp(`^ {0,3}${fenceChar === '`' ? '`' : '~'}{${fenceLen},}\\s*$`)
        if (close.test(l)) {
          i += 1
          break
        }
        codeLines.push(l)
        i += 1
      }
      bumpNode(ctx)
      blocks.push({ t: 'code', ...(lang ? { lang } : {}), v: codeLines.join('\n') })
      continue
    }
    // heading
    const heading = HEADING_RE.exec(line)
    if (heading && heading[1]) {
      const level = Math.min(6, heading[1].length) as 1 | 2 | 3 | 4 | 5 | 6
      const content = (heading[2] ?? '').trim()
      bumpNode(ctx)
      blocks.push({ t: 'heading', level, c: parseInline(content, ctx) })
      i += 1
      continue
    }
    // hr
    if (HR_RE.test(line)) {
      bumpNode(ctx)
      blocks.push({ t: 'hr' })
      i += 1
      continue
    }
    // blockquote
    if (QUOTE_RE.test(line)) {
      const inner: string[] = []
      while (i < lines.length) {
        const m = QUOTE_RE.exec(lines[i]!)
        if (!m) break
        inner.push(m[1] ?? '')
        i += 1
      }
      bumpNode(ctx)
      if (depth >= ctx.maxDepth) {
        blocks.push({ t: 'paragraph', c: parseInline(inner.join(' '), ctx) })
      } else {
        blocks.push({ t: 'blockquote', c: parseBlocks(inner, ctx, depth + 1) })
      }
      continue
    }
    // lists
    if (UL_RE.test(line) || OL_RE.test(line)) {
      const res = parseList(lines, i, ctx, depth)
      blocks.push(res.block)
      i = res.next
      continue
    }
    // table
    if (looksLikeTableStart(lines, i)) {
      const headCells = splitTableRow(line)
      const align = parseTableAlign(lines[i + 1]!)
      const head = headCells.map((c) => parseInline(c, ctx))
      i += 2
      const rows: MdInline[][][] = []
      while (i < lines.length && !isBlank(lines[i]!)) {
        const l = lines[i]!
        if (!l.includes('|')) break
        if (FENCE_RE.test(l) || HEADING_RE.test(l)) break
        const cells = splitTableRow(l)
        const width = headCells.length
        const row: MdInline[][] = []
        for (let c = 0; c < width; c++) row.push(parseInline(cells[c] ?? '', ctx))
        rows.push(row)
        i += 1
      }
      bumpNode(ctx, 1 + rows.length)
      blocks.push({ t: 'table', align, head, rows })
      continue
    }
    // paragraph
    const paraLines: string[] = []
    while (i < lines.length) {
      const l = lines[i]!
      if (isBlank(l)) break
      if (paraLines.length > 0 && isBlockStart(lines, i)) break
      paraLines.push(l.trim())
      i += 1
    }
    bumpNode(ctx)
    blocks.push({ t: 'paragraph', c: parseInline(paraLines.join('\n'), ctx) })
  }
  return blocks
}

function parseList(lines: string[], start: number, ctx: ParseCtx, depth: number): { block: MdBlock; next: number } {
  const firstLine = lines[start]!
  const ordered = OL_RE.test(firstLine) && !UL_RE.test(firstLine)
  const firstMatch = ordered ? OL_RE.exec(firstLine) : UL_RE.exec(firstLine)
  const baseIndent = firstMatch?.[1]?.length ?? 0
  const startNum = ordered ? Number.parseInt(OL_RE.exec(firstLine)?.[2] ?? '1', 10) || 1 : undefined
  const items: MdBlock[][] = []
  let i = start
  const markerRe = ordered ? OL_RE : UL_RE

  while (i < lines.length) {
    const line = lines[i]!
    if (isBlank(line)) {
      // 空行后若仍是同层列表项则继续，否则结束
      let j = i + 1
      while (j < lines.length && isBlank(lines[j]!)) j += 1
      const nextLine = lines[j]
      if (!nextLine) break
      const nm = markerRe.exec(nextLine)
      if (nm && (nm[1]?.length ?? 0) <= baseIndent + 0 && (nm[1]?.length ?? 0) >= baseIndent) {
        i = j
        continue
      }
      if (j < lines.length && /^\s{2,}/.test(nextLine) && nm === null) {
        i = j
        continue
      }
      break
    }
    const m = markerRe.exec(line)
    if (!m) break
    const indent = m[1]?.length ?? 0
    if (indent < baseIndent || indent > baseIndent + 3) break
    const text = ordered ? (m[3] ?? '') : (m[3] ?? '')
    const itemLines: string[] = [text]
    i += 1
    // 收集续行 / 子列表
    while (i < lines.length) {
      const l = lines[i]!
      if (isBlank(l)) {
        // 看下一行是否仍缩进属于本项
        let j = i + 1
        while (j < lines.length && isBlank(lines[j]!)) j += 1
        if (j < lines.length && /^(\s{2,}|\t)/.test(lines[j]!) && !markerRe.test(lines[j]!.replace(/^(\s{2,}|\t)/, '').slice(0, 1))) {
          break
        }
        break
      }
      const nm = markerRe.exec(l)
      if (nm && (nm[1]?.length ?? 0) <= baseIndent) break
      if (indent === 0 && !/^(\s{2,}|\t)/.test(l) && isBlockStart(lines, i)) break
      if (/^(\s{2,}|\t)/.test(l)) {
        // 去掉一层缩进（2 空格或 1 tab）
        const stripped = l.replace(/^( {2}|\t)/, '')
        // 保留更深缩进用于嵌套
        itemLines.push(stripped)
      } else {
        itemLines.push(l.trim())
      }
      i += 1
    }
    bumpNode(ctx, 1 + itemLines.length)
    if (depth >= ctx.maxDepth) {
      items.push([{ t: 'paragraph', c: parseInline(itemLines.join(' '), ctx) }])
    } else {
      items.push(parseBlocks(itemLines, ctx, depth + 1))
    }
  }
  const block: MdBlock = {
    t: 'list',
    ordered,
    ...(ordered && startNum !== undefined && startNum !== 1 ? { start: startNum } : {}),
    items,
  }
  return { block, next: i }
}

/* ------------------------------------------------------------------ */
/* Inline parser                                                       */
/* ------------------------------------------------------------------ */

const ESCAPABLE_RE = /[\\`*_{}[\]()#+\-.!~|>]/

function findClosing(text: string, from: number, delim: string): number {
  let i = from
  while (i < text.length) {
    if (text.startsWith(delim, i)) {
      if (i > from) return i
    }
    if (text[i] === '\\') i += 2
    else i += 1
  }
  return -1
}

function parseLinkLike(
  text: string,
  start: number,
  isImage: boolean,
): { node: MdInline; end: number } | null {
  // text[start] === '[' (or '![' for image already consumed)
  let i = start + 1
  let bracketDepth = 1
  let label = ''
  while (i < text.length) {
    const ch = text[i]!
    if (ch === '\\' && i + 1 < text.length) {
      label += ch + text[i + 1]
      i += 2
      continue
    }
    if (ch === '`') {
      // 跳过行内代码中的括号
      const run = /^`+/.exec(text.slice(i))?.[0] ?? '`'
      const close = text.indexOf(run, i + run.length)
      if (close > 0) {
        label += text.slice(i, close + run.length)
        i = close + run.length
        continue
      }
    }
    if (ch === '[') bracketDepth += 1
    if (ch === ']') {
      bracketDepth -= 1
      if (bracketDepth === 0) break
    }
    label += ch
    i += 1
  }
  if (i >= text.length || text[i] !== ']') return null
  if (text[i + 1] !== '(') return null
  let j = i + 2
  while (j < text.length && /\s/.test(text[j]!)) j += 1
  let url = ''
  if (text[j] === '<') {
    j += 1
    while (j < text.length && text[j] !== '>') {
      url += text[j]
      j += 1
    }
    if (text[j] !== '>') return null
    j += 1
  } else {
    let parenDepth = 0
    while (j < text.length) {
      const ch = text[j]!
      if (ch === '\\' && j + 1 < text.length) {
        url += text[j + 1]
        j += 2
        continue
      }
      if (/\s/.test(ch)) break
      if (ch === '(') parenDepth += 1
      if (ch === ')') {
        if (parenDepth === 0) break
        parenDepth -= 1
      }
      url += ch
      j += 1
    }
  }
  while (j < text.length && /\s/.test(text[j]!)) j += 1
  let title: string | undefined
  const quote = text[j]
  if (quote === '"' || quote === "'") {
    j += 1
    let t = ''
    while (j < text.length && text[j] !== quote) {
      if (text[j] === '\\' && j + 1 < text.length) {
        t += text[j + 1]
        j += 2
        continue
      }
      t += text[j]
      j += 1
    }
    if (text[j] !== quote) return null
    j += 1
    title = t
    while (j < text.length && /\s/.test(text[j]!)) j += 1
  }
  if (text[j] !== ')') return null
  const end = j + 1
  if (isImage) {
    return {
      node: { t: 'image', src: url, alt: label, ...(title ? { title } : {}) },
      end,
    }
  }
  const ctx: ParseCtx = { maxDepth: 16, maxNodes: 20_000, nodes: 0, truncated: false }
  return {
    node: {
      t: 'link',
      href: url,
      ...(title ? { title } : {}),
      c: parseInline(label, ctx),
    },
    end,
  }
}

function parseInline(text: string, ctx: ParseCtx, depth = 0): MdInline[] {
  const out: MdInline[] = []
  let buf = ''
  const flush = (): void => {
    if (buf) {
      bumpNode(ctx)
      out.push({ t: 'text', v: buf })
      buf = ''
    }
  }
  let i = 0
  while (i < text.length) {
    if (ctx.truncated) break
    const ch = text[i]!
    // 转义
    if (ch === '\\' && i + 1 < text.length && ESCAPABLE_RE.test(text[i + 1]!)) {
      buf += text[i + 1]!
      i += 2
      continue
    }
    // 硬换行 / 单换行 → br
    if (ch === '\n') {
      // 去掉行尾多余空格
      buf = buf.replace(/[ \t]+$/, '')
      flush()
      bumpNode(ctx)
      out.push({ t: 'br' })
      i += 1
      continue
    }
    // 行内代码
    if (ch === '`') {
      const runMatch = /^`+/.exec(text.slice(i))!
      const run = runMatch[0]
      const close = text.indexOf(run, i + run.length)
      if (close >= 0) {
        flush()
        let code = text.slice(i + run.length, close).replace(/\n/g, ' ')
        if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim() !== '') {
          code = code.slice(1, -1)
        }
        bumpNode(ctx)
        out.push({ t: 'code', v: code })
        i = close + run.length
        continue
      }
      buf += run
      i += run.length
      continue
    }
    // 图片
    if (ch === '!' && text[i + 1] === '[') {
      const parsed = parseLinkLike(text, i + 1, true)
      if (parsed) {
        flush()
        bumpNode(ctx)
        out.push(parsed.node)
        i = parsed.end
        continue
      }
      buf += '!'
      i += 1
      continue
    }
    // 链接
    if (ch === '[') {
      const parsed = parseLinkLike(text, i, false)
      if (parsed) {
        flush()
        bumpNode(ctx)
        out.push(parsed.node)
        i = parsed.end
        continue
      }
      buf += '['
      i += 1
      continue
    }
    // 粗体
    if (text.startsWith('**', i) || text.startsWith('__', i)) {
      const delim = text.slice(i, i + 2)
      const close = findClosing(text, i + 2, delim)
      if (close > i + 2 && depth < ctx.maxDepth) {
        flush()
        bumpNode(ctx)
        out.push({ t: 'strong', c: parseInline(text.slice(i + 2, close), ctx, depth + 1) })
        i = close + 2
        continue
      }
    }
    // 删除线
    if (text.startsWith('~~', i)) {
      const close = findClosing(text, i + 2, '~~')
      if (close > i + 2 && depth < ctx.maxDepth) {
        flush()
        bumpNode(ctx)
        out.push({ t: 'del', c: parseInline(text.slice(i + 2, close), ctx, depth + 1) })
        i = close + 2
        continue
      }
    }
    // 斜体
    if (ch === '*' || ch === '_') {
      // 下划线不在词内触发（避免 snake_case 误判）
      const prev = i > 0 ? text[i - 1]! : ''
      const next = text[i + 1] ?? ''
      const intraword = ch === '_' && /[A-Za-z0-9]/.test(prev) && /[A-Za-z0-9]/.test(next)
      if (next && next !== ch && !/\s/.test(next) && !intraword) {
        const close = findClosing(text, i + 1, ch)
        if (close > i + 1 && depth < ctx.maxDepth) {
          flush()
          bumpNode(ctx)
          out.push({ t: 'em', c: parseInline(text.slice(i + 1, close), ctx, depth + 1) })
          i = close + 1
          continue
        }
      }
    }
    buf += ch
    i += 1
  }
  flush()
  return out
}

function sliceToByteBudget(src: string, maxBytes: number): { text: string; truncated: boolean } {
  if (utf8ByteLength(src) <= maxBytes) return { text: src, truncated: false }
  let bytes = 0
  let i = 0
  while (i < src.length) {
    const code = src.charCodeAt(i)
    let charLen = 1
    let charBytes = 1
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < src.length) {
      const next = src.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        charLen = 2
        charBytes = 4
      } else {
        charBytes = 3
      }
    } else if (code >= 0x800) {
      charBytes = 3
    } else if (code >= 0x80) {
      charBytes = 2
    }
    if (bytes + charBytes > maxBytes) break
    bytes += charBytes
    i += charLen
  }
  return { text: src.slice(0, i), truncated: true }
}

/** 解析受限 Markdown 为 AST。 */
export function parseMarkdown(src: string, opts: ParseMarkdownOptions = {}): MdBlock[] {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES
  const maxDepth = opts.maxDepth ?? DEFAULT_MAX_DEPTH
  const maxNodes = opts.maxNodes ?? DEFAULT_MAX_NODES
  const { text, truncated } = sliceToByteBudget(String(src ?? '').replace(/\r\n?/g, '\n').replace(/\u0000/g, ''), maxBytes)
  const ctx: ParseCtx = { maxDepth, maxNodes, nodes: 0, truncated: false }
  const lines = text.split('\n')
  const blocks = parseBlocks(lines, ctx, 0)
  if (truncated || ctx.truncated) {
    blocks.push({ t: 'paragraph', c: [{ t: 'text', v: TRUNCATED_NOTE }] })
  }
  return blocks
}

/* ------------------------------------------------------------------ */
/* HTML renderer                                                       */
/* ------------------------------------------------------------------ */

export interface RenderMarkdownHtmlOptions {
  /** 剥离图片（仅保留 alt 文本）——离线导出默认开启。 */
  stripImages?: boolean
  /** 图片 src 仅允许 https（默认 true）。 */
  httpsImagesOnly?: boolean
  /** 禁用相对链接（导出 HTML 默认开启）。 */
  forbidRelativeLinks?: boolean
}

function inlineToHtml(nodes: MdInline[], opts: RenderMarkdownHtmlOptions): string {
  let out = ''
  for (const n of nodes) {
    switch (n.t) {
      case 'text':
        out += escHtml(n.v)
        break
      case 'code':
        out += `<code>${escHtml(n.v)}</code>`
        break
      case 'strong':
        out += `<strong>${inlineToHtml(n.c, opts)}</strong>`
        break
      case 'em':
        out += `<em>${inlineToHtml(n.c, opts)}</em>`
        break
      case 'del':
        out += `<del>${inlineToHtml(n.c, opts)}</del>`
        break
      case 'br':
        out += '<br>'
        break
      case 'link': {
        const safe = sanitizeUrl(n.href, 'link', { allowRelative: opts.forbidRelativeLinks !== true })
        const safeAbsolute = safe && /^(https?:|mailto:|#)/i.test(safe) ? safe : null
        if (safeAbsolute && !safeAbsolute.startsWith('#')) {
          const titleAttr = n.title ? ` title="${escHtml(n.title)}"` : ''
          out += `<a href="${escHtml(safeAbsolute)}"${titleAttr} target="_blank" rel="noopener noreferrer nofollow">${inlineToHtml(n.c, opts)}</a>`
        } else if (safeAbsolute) {
          out += `<a href="${escHtml(safeAbsolute)}" rel="noopener noreferrer nofollow">${inlineToHtml(n.c, opts)}</a>`
        } else {
          // 拒绝的 URL：退化为纯文本（保留子节点）
          out += inlineToHtml(n.c, opts)
        }
        break
      }
      case 'image': {
        if (opts.stripImages) {
          out += `<span class="md-image-alt">${escHtml(n.alt || n.title || '图片')}</span>`
          break
        }
        const safe = sanitizeUrl(n.src, 'image')
        if (safe && /^https:/i.test(safe)) {
          const titleAttr = n.title ? ` title="${escHtml(n.title)}"` : ''
          out += `<img src="${escHtml(safe)}" alt="${escHtml(n.alt)}"${titleAttr} loading="lazy" referrerpolicy="no-referrer">`
        } else {
          out += `<span class="md-image-alt">${escHtml(n.alt || '图片')}</span>`
        }
        break
      }
    }
  }
  return out
}

function blocksToHtml(blocks: MdBlock[], opts: RenderMarkdownHtmlOptions): string {
  let out = ''
  for (const b of blocks) {
    switch (b.t) {
      case 'heading':
        out += `<h${b.level}>${inlineToHtml(b.c, opts)}</h${b.level}>`
        break
      case 'paragraph':
        out += `<p>${inlineToHtml(b.c, opts)}</p>`
        break
      case 'code': {
        const lang = sanitizeLang(b.lang)
        out += `<pre><code${lang ? ` class="language-${lang}"` : ''}>${escHtml(b.v)}</code></pre>`
        break
      }
      case 'blockquote':
        out += `<blockquote>${blocksToHtml(b.c, opts)}</blockquote>`
        break
      case 'list': {
        const tag = b.ordered ? 'ol' : 'ul'
        const startAttr = b.ordered && b.start !== undefined ? ` start="${b.start}"` : ''
        out += `<${tag}${startAttr}>`
        for (const item of b.items) {
          if (item.length === 1 && item[0]!.t === 'paragraph') {
            out += `<li>${inlineToHtml(item[0]!.c, opts)}</li>`
          } else {
            out += `<li>${blocksToHtml(item, opts)}</li>`
          }
        }
        out += `</${tag}>`
        break
      }
      case 'table': {
        out += '<table><thead><tr>'
        for (let i = 0; i < b.head.length; i++) {
          const align = b.align[i]
          out += `<th${align ? ` align="${align}"` : ''}>${inlineToHtml(b.head[i] ?? [], opts)}</th>`
        }
        out += '</tr></thead>'
        if (b.rows.length > 0) {
          out += '<tbody>'
          for (const row of b.rows) {
            out += '<tr>'
            for (let i = 0; i < b.head.length; i++) {
              const align = b.align[i]
              out += `<td${align ? ` align="${align}"` : ''}>${inlineToHtml(row[i] ?? [], opts)}</td>`
            }
            out += '</tr>'
          }
          out += '</tbody>'
        }
        out += '</table>'
        break
      }
      case 'hr':
        out += '<hr>'
        break
    }
  }
  return out
}

/** 把 Markdown AST 渲染为受控 HTML 字符串（所有文本/属性均转义）。 */
export function renderMarkdownToHtml(blocks: MdBlock[], opts: RenderMarkdownHtmlOptions = {}): string {
  return blocksToHtml(blocks, opts)
}

/** 解析并渲染 Markdown 源码为 HTML（导出用；默认剥离外链图片）。 */
export function renderMarkdownSourceToHtml(source: string, opts: RenderMarkdownHtmlOptions = {}): string {
  return renderMarkdownToHtml(parseMarkdown(source), { stripImages: true, forbidRelativeLinks: true, ...opts })
}

/** 提取 Markdown AST 的纯文本（用于预览降级/统计）。 */
export function markdownToPlainText(blocks: MdBlock[]): string {
  const inlineText = (nodes: MdInline[]): string =>
    nodes
      .map((n) => {
        switch (n.t) {
          case 'text':
          case 'code':
            return n.v
          case 'link':
            return inlineText(n.c)
          case 'image':
            return n.alt
          case 'br':
            return '\n'
          default:
            return inlineText(n.c)
        }
      })
      .join('')
  const blockText = (bs: MdBlock[]): string =>
    bs
      .map((b) => {
        switch (b.t) {
          case 'heading':
          case 'paragraph':
            return inlineText(b.c)
          case 'code':
            return b.v
          case 'blockquote':
            return blockText(b.c)
          case 'list':
            return b.items.map((it) => blockText(it)).join('\n')
          case 'table':
            return [b.head.map(inlineText).join('\t'), ...b.rows.map((r) => r.map(inlineText).join('\t'))].join('\n')
          case 'hr':
            return '---'
        }
      })
      .join('\n\n')
  return blockText(blocks)
}
