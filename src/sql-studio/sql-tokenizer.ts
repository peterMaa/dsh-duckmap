/**
 * SQL 词法分析器（供只读守卫与前端高亮复用；纯函数无依赖）。
 * SQL tokenizer (shared by the read-only guard and, via the client copy, syntax highlighting; pure & dependency-free).
 *
 * 识别：单引号字符串（'' 转义）、双引号标识符（"" 转义）、美元引号字符串（$tag$...$tag$）、
 * 数字、未加引号词/关键字、多字符操作符、标点、分号、`--` 行注释与可嵌套 `/* *\/` 块注释。
 * 任何未闭合的字符串/注释/引号标识符或无法识别的字符均抛错。
 * Recognizes single-quoted strings, double-quoted identifiers, dollar-quoted strings, numbers,
 * bare words/keywords, multi-char operators, punctuation, semicolons, line comments and nested block comments.
 * Unterminated strings/comments/identifiers or unrecognized characters throw.
 */

export type SqlTokenType =
  | 'word'
  | 'quotedIdent'
  | 'string'
  | 'dollarString'
  | 'number'
  | 'operator'
  | 'punct'
  | 'semicolon'
  | 'comment'
  | 'whitespace'

export interface SqlToken {
  type: SqlTokenType
  text: string
  start: number
  end: number
  /** 仅 word token：大写形式。 / Uppercase form (word tokens only). */
  upper?: string
}

export class SqlTokenizeError extends Error {
  readonly code = 'SQL_PARSE_ERROR'
  constructor(message: string) {
    super(message)
    this.name = 'SqlTokenizeError'
  }
}

const WORD_START = /[A-Za-z_\u0080-\uFFFF]/
const WORD_CONT = /[A-Za-z0-9_$\u0080-\uFFFF]/
const DIGIT = /[0-9]/
const IDENT_CONT = /[A-Za-z0-9_]/

const MULTI_OPS = [
  '!~*', '~~*', '!~~', '->>', '::', '<=', '>=', '<>', '!=', '||', '->', ':=', '!~', '~~', '^@', '@>', '<@',
]
const SINGLE_OPS = new Set('+-*/%<>=!~^&|@?#:$\\'.split(''))
const PUNCT = new Set('(),.[]{}'.split(''))

function isWordStart(ch: string): boolean {
  return WORD_START.test(ch)
}
function isWordCont(ch: string): boolean {
  return WORD_CONT.test(ch)
}

/**
 * 词法分析：输入 SQL 文本，返回完整 token 序列（含空白与注释）。
 * Tokenize SQL into a full token stream (including whitespace and comments).
 */
export function tokenizeSql(sql: string): SqlToken[] {
  if (typeof sql !== 'string') throw new SqlTokenizeError('SQL 必须是字符串')
  const tokens: SqlToken[] = []
  const len = sql.length
  let i = 0

  const push = (type: SqlTokenType, start: number, end: number): void => {
    const text = sql.slice(start, end)
    const tok: SqlToken = { type, text, start, end }
    if (type === 'word') tok.upper = text.toUpperCase()
    tokens.push(tok)
  }

  while (i < len) {
    const ch = sql[i]!
    const next = sql[i + 1]

    // 空白 / Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
      const start = i
      while (i < len && /\s/.test(sql[i]!)) i++
      push('whitespace', start, i)
      continue
    }

    // 行注释 / Line comment
    if (ch === '-' && next === '-') {
      const start = i
      i += 2
      while (i < len && sql[i] !== '\n' && sql[i] !== '\r') i++
      push('comment', start, i)
      continue
    }

    // 块注释（支持嵌套）/ Block comment (nested)
    if (ch === '/' && next === '*') {
      const start = i
      let depth = 0
      let closed = false
      while (i < len) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth++
          i += 2
          continue
        }
        if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--
          i += 2
          if (depth === 0) {
            closed = true
            break
          }
          continue
        }
        i++
      }
      if (!closed) throw new SqlTokenizeError('SQL 解析失败：块注释未闭合')
      push('comment', start, i)
      continue
    }

    // 单引号字符串 / Single-quoted string
    if (ch === "'") {
      const start = i
      i++
      let closed = false
      while (i < len) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2
            continue
          }
          i++
          closed = true
          break
        }
        i++
      }
      if (!closed) throw new SqlTokenizeError('SQL 解析失败：字符串未闭合')
      push('string', start, i)
      continue
    }

    // 双引号标识符 / Double-quoted identifier
    if (ch === '"') {
      const start = i
      i++
      let closed = false
      while (i < len) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2
            continue
          }
          i++
          closed = true
          break
        }
        i++
      }
      if (!closed) throw new SqlTokenizeError('SQL 解析失败：双引号标识符未闭合')
      push('quotedIdent', start, i)
      continue
    }

    // 美元引号字符串 / Dollar-quoted string
    if (ch === '$') {
      const tagMatch = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))
      if (tagMatch) {
        const tag = tagMatch[0]
        const start = i
        const closeIdx = sql.indexOf(tag, i + tag.length)
        if (closeIdx < 0) throw new SqlTokenizeError('SQL 解析失败：美元引号字符串未闭合')
        i = closeIdx + tag.length
        push('dollarString', start, i)
        continue
      }
      // `$1` 参数或单独的 `$`：按操作符处理 / `$1` param or lone `$`: operator
      const start = i
      i++
      push('operator', start, i)
      continue
    }

    // 数字 / Number
    if (DIGIT.test(ch) || (ch === '.' && next !== undefined && DIGIT.test(next))) {
      const start = i
      if (ch === '0' && (next === 'x' || next === 'X')) {
        i += 2
        while (i < len && /[0-9a-fA-F]/.test(sql[i]!)) i++
      } else {
        while (i < len && DIGIT.test(sql[i]!)) i++
        if (sql[i] === '.' && sql[i + 1] !== '.') {
          i++
          while (i < len && DIGIT.test(sql[i]!)) i++
        }
        if (sql[i] === 'e' || sql[i] === 'E') {
          const save = i
          i++
          if (sql[i] === '+' || sql[i] === '-') i++
          if (i < len && DIGIT.test(sql[i]!)) {
            while (i < len && DIGIT.test(sql[i]!)) i++
          } else {
            i = save
          }
        }
      }
      push('number', start, i)
      continue
    }

    // 单词 / 关键字 / 标识符 / Word / keyword / identifier
    if (isWordStart(ch)) {
      const start = i
      i++
      while (i < len && isWordCont(sql[i]!)) i++
      push('word', start, i)
      continue
    }

    // 分号 / Semicolon
    if (ch === ';') {
      const start = i
      i++
      push('semicolon', start, i)
      continue
    }

    // 多字符操作符 / Multi-char operators
    let matchedOp: string | null = null
    for (const op of MULTI_OPS) {
      if (sql.startsWith(op, i)) {
        matchedOp = op
        break
      }
    }
    if (matchedOp) {
      const start = i
      i += matchedOp.length
      push('operator', start, i)
      continue
    }

    // 标点 / Punctuation
    if (PUNCT.has(ch)) {
      const start = i
      i++
      push('punct', start, i)
      continue
    }

    if (SINGLE_OPS.has(ch)) {
      const start = i
      i++
      push('operator', start, i)
      continue
    }

    throw new SqlTokenizeError(`SQL 解析失败：无法识别的字符 ${JSON.stringify(ch)}`)
  }

  return tokens
}

/** 过滤空白与注释后的有效 token。 / Significant tokens (whitespace & comments removed). */
export function significantTokens(tokens: SqlToken[]): SqlToken[] {
  return tokens.filter((t) => t.type !== 'whitespace' && t.type !== 'comment')
}

/** 双引号标识符去引号（"" → "）。 / Unquote a double-quoted identifier ("" -> "). */
export function unquoteIdent(text: string): string {
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return text.slice(1, -1).replace(/""/g, '"')
  }
  return text
}

/** 单引号字符串去引号（'' → '）。 / Unquote a single-quoted string literal ('' -> '). */
export function unquoteString(text: string): string {
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replace(/''/g, "'")
  }
  return text
}

/** 未加引号标识符规范化（小写，便于大小写不敏感匹配）。 / Normalize a bare identifier (lowercase for case-insensitive matching). */
export function normalizeIdent(tok: SqlToken): string {
  if (tok.type === 'quotedIdent') return unquoteIdent(tok.text).toLowerCase()
  if (tok.type === 'word') return tok.text.toLowerCase()
  return ''
}

/** 标识符持续字符辅助（供解析器检查）。 / Identifier continuation helper for parser checks. */
export function isIdentContChar(ch: string): boolean {
  return IDENT_CONT.test(ch)
}
