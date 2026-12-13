/**
 * SQL WHERE 条件表达式解析、内存求值与 DuckDB SQL 安全编译模块（零外部依赖、零 eval）。
 *
 * 供「按属性选择」功能共用：
 * - 普通 GeoJSON 图层：parseWhereExpr → evaluateWhereExpr（遵循 SQL 三值逻辑）；
 * - DuckDB 未物化大图层：parseWhereExpr → compileWhereToDuckSql（白名单字段校验 + 安全转义）。
 *
 * 语法覆盖 RustGIS「按属性选择」全部能力：
 * - 标识符（ASCII / 中文列名 / 双引号 "字段名"）
 * - 字面量（整数/小数/科学计数/负号、单引号字符串含 '' 转义、TRUE/FALSE/NULL）
 * - 比较：=, <>, !=, >, <, >=, <=
 * - 模糊/集合/空值/范围：LIKE, NOT LIKE, ILIKE, NOT ILIKE, IN (...), NOT IN (...), IS NULL, IS NOT NULL, BETWEEN ... AND ...
 * - 算术：+, -, *, /（及一元 +/-）
 * - 逻辑与分组：AND, OR, NOT, (...)
 * - 安全标量函数白名单：LOWER, UPPER, LENGTH, ABS, ROUND, TRIM, COALESCE
 *
 * SQL WHERE expression parser, in-memory evaluator, and safe DuckDB SQL compiler (zero external dependencies, zero eval).
 * Shared by the "select by attribute" feature:
 * - Plain GeoJSON layers: parseWhereExpr -> evaluateWhereExpr (follows SQL three-valued logic);
 * - Unmaterialized large DuckDB layers: parseWhereExpr -> compileWhereToDuckSql (allowlisted-column validation + safe escaping).
 * Syntax covers the full RustGIS "select by attribute" capabilities:
 * - Identifiers (ASCII / Chinese column names / double-quoted "field name")
 * - Literals (integer/decimal/scientific/negative, single-quoted strings with '' escaping, TRUE/FALSE/NULL)
 * - Comparisons: =, <>, !=, >, <, >=, <=
 * - Pattern/set/null/range: LIKE, NOT LIKE, ILIKE, NOT ILIKE, IN (...), NOT IN (...), IS NULL, IS NOT NULL, BETWEEN ... AND ...
 * - Arithmetic: +, -, *, / (and unary +/-)
 * - Logic and grouping: AND, OR, NOT, (...)
 * - Safe scalar function allowlist: LOWER, UPPER, LENGTH, ABS, ROUND, TRIM, COALESCE
 */

const MAX_EXPR_LENGTH = 4096
const MAX_AST_DEPTH = 64

/** 允许的标量函数白名单及其参数个数范围。 / Allowlisted scalar functions and their argument-count ranges. */
const ALLOWED_FUNCTIONS: Readonly<Record<string, { min: number; max: number }>> = {
  LOWER: { min: 1, max: 1 },
  UPPER: { min: 1, max: 1 },
  LENGTH: { min: 1, max: 1 },
  ABS: { min: 1, max: 1 },
  ROUND: { min: 1, max: 2 },
  TRIM: { min: 1, max: 1 },
  COALESCE: { min: 1, max: 16 },
}

export const ALLOWED_WHERE_FUNCTIONS = Object.keys(ALLOWED_FUNCTIONS)

/** 禁止作为未加引号标识符出现的 SQL 语句/子查询保留字（防注入与误写）。 / SQL statement/subquery reserved words forbidden as unquoted identifiers (prevents injection and accidental misuse). */
const FORBIDDEN_SQL_KEYWORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'UNION', 'INTERSECT', 'EXCEPT',
  'INSERT', 'UPDATE', 'DELETE', 'DROP', 'CREATE', 'ALTER',
  'ATTACH', 'DETACH', 'COPY', 'PRAGMA', 'CALL', 'EXECUTE',
  'TABLE', 'DATABASE', 'SCHEMA', 'VALUES', 'JOIN', 'INTO',
  'SET', 'GRANT', 'REVOKE', 'HAVING', 'GROUP', 'ORDER', 'LIMIT', 'OFFSET',
])

// ---- AST 定义 ---- / ---- AST definitions ----

export type WhereComparisonOp = '=' | '<>' | '>' | '<' | '>=' | '<='
export type WhereArithmeticOp = '+' | '-' | '*' | '/'

export type WhereAstNode =
  | { type: 'literal'; value: string | number | boolean | null }
  | { type: 'ident'; name: string }
  | { type: 'unary'; op: 'NOT' | '-' | '+'; operand: WhereAstNode }
  | { type: 'logical'; op: 'AND' | 'OR'; left: WhereAstNode; right: WhereAstNode }
  | { type: 'compare'; op: WhereComparisonOp; left: WhereAstNode; right: WhereAstNode }
  | { type: 'arithmetic'; op: WhereArithmeticOp; left: WhereAstNode; right: WhereAstNode }
  | { type: 'like'; left: WhereAstNode; pattern: WhereAstNode; negated: boolean; caseInsensitive: boolean }
  | { type: 'in'; left: WhereAstNode; items: WhereAstNode[]; negated: boolean }
  | { type: 'is_null'; operand: WhereAstNode; negated: boolean }
  | { type: 'between'; operand: WhereAstNode; low: WhereAstNode; high: WhereAstNode; negated: boolean }
  | { type: 'call'; name: string; args: WhereAstNode[] }

/** WHERE 解析/编译错误（包含友好中文提示与可选位置）。 / WHERE parse/compile error (carries a friendly Chinese message and an optional position). */
export class WhereExprError extends Error {
  readonly pos?: number
  constructor(message: string, pos?: number) {
    super(message)
    this.name = 'WhereExprError'
    this.pos = pos
  }
}

// ---- 词法分析器 ---- / ---- Lexer ----

type TokenKind =
  | 'ident'
  | 'quoted_ident'
  | 'number'
  | 'string'
  | 'op'
  | 'lparen'
  | 'rparen'
  | 'comma'
  | 'eof'

interface Token {
  kind: TokenKind
  value: string
  pos: number
}

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0)
  // ASCII 字母 / 下划线 / 非 ASCII（支持中文及 Unicode 列名） / ASCII letter / underscore / non-ASCII (supports Chinese and Unicode column names)
  return (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || code === 95
    || code > 127
}

function isIdentPart(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return isIdentStart(ch) || (code >= 48 && code <= 57)
}

function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return code >= 48 && code <= 57
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\u3000'
}

function tokenize(input: string): Token[] {
  const tokens: Token[] = []
  const len = input.length
  let i = 0

  while (i < len) {
    const ch = input[i]!

    if (isWhitespace(ch)) {
      i += 1
      continue
    }

    // 显式拒绝分号与 SQL 注释 / Explicitly reject semicolons and SQL comments
    if (ch === ';') {
      throw new WhereExprError('不支持多条语句（禁止使用分号 ";"）', i)
    }
    if (ch === '-' && input[i + 1] === '-') {
      throw new WhereExprError('不支持 SQL 行注释（禁止使用 "--"）', i)
    }
    if (ch === '/' && input[i + 1] === '*') {
      throw new WhereExprError('不支持 SQL 块注释（禁止使用 "/*"）', i)
    }
    if (ch === '*' && input[i + 1] === '/') {
      throw new WhereExprError('非法符号 "*/"', i)
    }

    // 单引号字符串字面量（支持 '' 转义） / Single-quoted string literal (supports '' escaping)
    if (ch === "'") {
      const start = i
      i += 1
      let val = ''
      let closed = false
      while (i < len) {
        const c = input[i]!
        if (c === "'") {
          if (input[i + 1] === "'") {
            val += "'"
            i += 2
            continue
          }
          i += 1
          closed = true
          break
        }
        val += c
        i += 1
      }
      if (!closed) {
        throw new WhereExprError('字符串字面量缺少闭合单引号 "\'"', start)
      }
      tokens.push({ kind: 'string', value: val, pos: start })
      continue
    }

    // 双引号标识符（支持 "" 转义） / Double-quoted identifier (supports "" escaping)
    if (ch === '"') {
      const start = i
      i += 1
      let val = ''
      let closed = false
      while (i < len) {
        const c = input[i]!
        if (c === '"') {
          if (input[i + 1] === '"') {
            val += '"'
            i += 2
            continue
          }
          i += 1
          closed = true
          break
        }
        val += c
        i += 1
      }
      if (!closed) {
        throw new WhereExprError('字段名缺少闭合双引号 "\\""', start)
      }
      if (val.length === 0) {
        throw new WhereExprError('双引号字段名不能为空', start)
      }
      tokens.push({ kind: 'quoted_ident', value: val, pos: start })
      continue
    }

    // 括号与逗号 / Parentheses and comma
    if (ch === '(') {
      tokens.push({ kind: 'lparen', value: '(', pos: i })
      i += 1
      continue
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen', value: ')', pos: i })
      i += 1
      continue
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma', value: ',', pos: i })
      i += 1
      continue
    }

    // 双字符 / 单字符运算符 / Two-character / single-character operators
    const two = input.slice(i, i + 2)
    if (two === '<>' || two === '!=' || two === '>=' || two === '<=') {
      tokens.push({ kind: 'op', value: two, pos: i })
      i += 2
      continue
    }
    if (ch === '=' || ch === '>' || ch === '<' || ch === '+' || ch === '-' || ch === '*' || ch === '/') {
      tokens.push({ kind: 'op', value: ch, pos: i })
      i += 1
      continue
    }

    // 数字字面量（整数、小数、科学计数法） / Numeric literal (integer, decimal, scientific notation)
    if (isDigit(ch) || (ch === '.' && i + 1 < len && isDigit(input[i + 1]!))) {
      const start = i
      let seenDot = false
      if (ch === '.') {
        seenDot = true
        i += 1
      }
      while (i < len && isDigit(input[i]!)) i += 1
      if (!seenDot && i < len && input[i] === '.') {
        seenDot = true
        i += 1
        while (i < len && isDigit(input[i]!)) i += 1
      }
      if (i < len && (input[i] === 'e' || input[i] === 'E')) {
        const expStart = i
        i += 1
        if (i < len && (input[i] === '+' || input[i] === '-')) i += 1
        const digitsStart = i
        while (i < len && isDigit(input[i]!)) i += 1
        if (i === digitsStart) {
          throw new WhereExprError(`数字科学计数格式错误：${input.slice(start, i)}`, expStart)
        }
      }
      const raw = input.slice(start, i)
      const parsed = Number(raw)
      if (!Number.isFinite(parsed)) {
        throw new WhereExprError(`非法数字字面量：${raw}`, start)
      }
      tokens.push({ kind: 'number', value: raw, pos: start })
      continue
    }

    // 未加引号标识符 / 关键字（含中文列名） / Unquoted identifier / keyword (including Chinese column names)
    if (isIdentStart(ch)) {
      const start = i
      i += 1
      while (i < len && isIdentPart(input[i]!)) i += 1
      const word = input.slice(start, i)
      tokens.push({ kind: 'ident', value: word, pos: start })
      continue
    }

    throw new WhereExprError(`存在无法识别的字符 "${ch}"（位置 ${i + 1}）`, i)
  }

  tokens.push({ kind: 'eof', value: '', pos: len })
  return tokens
}

// ---- 递归下降解析器 ---- / ---- Recursive-descent parser ----

class WhereParser {
  private idx = 0
  private depth = 0
  constructor(private readonly tokens: Token[]) {}

  private peek(offset = 0): Token {
    return this.tokens[this.idx + offset] ?? this.tokens[this.tokens.length - 1]!
  }

  private consume(): Token {
    const tok = this.peek()
    if (tok.kind !== 'eof') this.idx += 1
    return tok
  }

  private isKeyword(kw: string, offset = 0): boolean {
    const tok = this.peek(offset)
    return tok.kind === 'ident' && tok.value.toUpperCase() === kw
  }

  private matchKeyword(kw: string): boolean {
    if (this.isKeyword(kw)) {
      this.consume()
      return true
    }
    return false
  }

  private enter(): void {
    this.depth += 1
    if (this.depth > MAX_AST_DEPTH) {
      throw new WhereExprError(`条件表达式嵌套层数过多（最多 ${MAX_AST_DEPTH} 层）`, this.peek().pos)
    }
  }

  private leave(): void {
    this.depth -= 1
  }

  parse(): WhereAstNode {
    const expr = this.parseOr()
    const trailing = this.peek()
    if (trailing.kind !== 'eof') {
      throw new WhereExprError(`表达式末尾存在多余内容 "${trailing.value}"（位置 ${trailing.pos + 1}）`, trailing.pos)
    }
    return expr
  }

  private parseOr(): WhereAstNode {
    this.enter()
    try {
      let left = this.parseAnd()
      while (this.matchKeyword('OR')) {
        const right = this.parseAnd()
        left = { type: 'logical', op: 'OR', left, right }
      }
      return left
    } finally {
      this.leave()
    }
  }

  private parseAnd(): WhereAstNode {
    this.enter()
    try {
      let left = this.parseNot()
      while (this.matchKeyword('AND')) {
        const right = this.parseNot()
        left = { type: 'logical', op: 'AND', left, right }
      }
      return left
    } finally {
      this.leave()
    }
  }

  private parseNot(): WhereAstNode {
    this.enter()
    try {
      if (this.matchKeyword('NOT')) {
        const operand = this.parseNot()
        return { type: 'unary', op: 'NOT', operand }
      }
      return this.parsePredicate()
    } finally {
      this.leave()
    }
  }

  private parsePredicate(): WhereAstNode {
    this.enter()
    try {
      const left = this.parseAdditive()
      const tok = this.peek()

      // IS [NOT] NULL
      if (this.matchKeyword('IS')) {
        const negated = this.matchKeyword('NOT')
        if (!this.matchKeyword('NULL')) {
          const got = this.peek()
          throw new WhereExprError(`IS${negated ? ' NOT' : ''} 后期望 NULL，实际为 "${got.value || '表达式结束'}"`, got.pos)
        }
        return { type: 'is_null', operand: left, negated }
      }

      // [NOT] LIKE / ILIKE / IN / BETWEEN
      let negated = false
      if (this.isKeyword('NOT') && (
        this.isKeyword('LIKE', 1)
        || this.isKeyword('ILIKE', 1)
        || this.isKeyword('IN', 1)
        || this.isKeyword('BETWEEN', 1)
      )) {
        this.consume()
        negated = true
      }

      if (this.matchKeyword('LIKE')) {
        const pattern = this.parseAdditive()
        return { type: 'like', left, pattern, negated, caseInsensitive: false }
      }
      if (this.matchKeyword('ILIKE')) {
        const pattern = this.parseAdditive()
        return { type: 'like', left, pattern, negated, caseInsensitive: true }
      }
      if (this.matchKeyword('IN')) {
        const lp = this.peek()
        if (lp.kind !== 'lparen') {
          throw new WhereExprError('IN 后必须使用括号列出取值，例如 IN (1, 2, 3)', lp.pos)
        }
        this.consume()
        if (this.isKeyword('SELECT')) {
          throw new WhereExprError('不支持子查询（IN 中仅支持常量或表达式列表）', this.peek().pos)
        }
        if (this.peek().kind === 'rparen') {
          throw new WhereExprError('IN (...) 列表不能为空', this.peek().pos)
        }
        const items: WhereAstNode[] = [this.parseAdditive()]
        while (this.peek().kind === 'comma') {
          this.consume()
          items.push(this.parseAdditive())
        }
        if (this.peek().kind !== 'rparen') {
          const got = this.peek()
          throw new WhereExprError(`IN (...) 缺少闭合右括号 ")"（位置 ${got.pos + 1}）`, got.pos)
        }
        this.consume()
        return { type: 'in', left, items, negated }
      }
      if (this.matchKeyword('BETWEEN')) {
        const low = this.parseAdditive()
        if (!this.matchKeyword('AND')) {
          const got = this.peek()
          throw new WhereExprError('BETWEEN 条件缺少 AND', got.pos)
        }
        const high = this.parseAdditive()
        return { type: 'between', operand: left, low, high, negated }
      }

      // 比较运算符：= <> != > < >= <= / Comparison operators: = <> != > < >= <=
      if (tok.kind === 'op' && (
        tok.value === '=' || tok.value === '<>' || tok.value === '!='
        || tok.value === '>' || tok.value === '<' || tok.value === '>=' || tok.value === '<='
      )) {
        this.consume()
        const normOp: WhereComparisonOp = tok.value === '!=' ? '<>' : (tok.value as WhereComparisonOp)
        const right = this.parseAdditive()
        return { type: 'compare', op: normOp, left, right }
      }

      return left
    } finally {
      this.leave()
    }
  }

  private parseAdditive(): WhereAstNode {
    this.enter()
    try {
      let left = this.parseMultiplicative()
      while (this.peek().kind === 'op' && (this.peek().value === '+' || this.peek().value === '-')) {
        const op = this.consume().value as '+' | '-'
        const right = this.parseMultiplicative()
        left = { type: 'arithmetic', op, left, right }
      }
      return left
    } finally {
      this.leave()
    }
  }

  private parseMultiplicative(): WhereAstNode {
    this.enter()
    try {
      let left = this.parseUnary()
      while (this.peek().kind === 'op' && (this.peek().value === '*' || this.peek().value === '/')) {
        const op = this.consume().value as '*' | '/'
        const right = this.parseUnary()
        left = { type: 'arithmetic', op, left, right }
      }
      return left
    } finally {
      this.leave()
    }
  }

  private parseUnary(): WhereAstNode {
    this.enter()
    try {
      const tok = this.peek()
      if (tok.kind === 'op' && (tok.value === '-' || tok.value === '+')) {
        this.consume()
        const operand = this.parseUnary()
        // 折叠一元负/正号到数字字面量，保持 AST 与 SQL 输出紧凑 / Fold unary minus/plus into numeric literals to keep the AST and SQL output compact
        if (operand.type === 'literal' && typeof operand.value === 'number') {
          return { type: 'literal', value: tok.value === '-' ? -operand.value : operand.value }
        }
        return { type: 'unary', op: tok.value, operand }
      }
      return this.parsePrimary()
    } finally {
      this.leave()
    }
  }

  private parsePrimary(): WhereAstNode {
    this.enter()
    try {
      const tok = this.peek()

      if (tok.kind === 'lparen') {
        this.consume()
        if (this.isKeyword('SELECT')) {
          throw new WhereExprError('不支持子查询（禁止使用 SELECT）', this.peek().pos)
        }
        const inner = this.parseOr()
        if (this.peek().kind !== 'rparen') {
          const got = this.peek()
          throw new WhereExprError(`缺少闭合右括号 ")"（位置 ${got.pos + 1}）`, got.pos)
        }
        this.consume()
        return inner
      }

      if (tok.kind === 'number') {
        this.consume()
        return { type: 'literal', value: Number(tok.value) }
      }

      if (tok.kind === 'string') {
        this.consume()
        return { type: 'literal', value: tok.value }
      }

      if (tok.kind === 'quoted_ident') {
        this.consume()
        return { type: 'ident', name: tok.value }
      }

      if (tok.kind === 'ident') {
        const upper = tok.value.toUpperCase()
        if (FORBIDDEN_SQL_KEYWORDS.has(upper)) {
          throw new WhereExprError(`不允许使用 SQL 关键字 "${tok.value}"（如为字段名请用双引号包裹，例如 "${tok.value}"）`, tok.pos)
        }
        if (upper === 'TRUE') {
          this.consume()
          return { type: 'literal', value: true }
        }
        if (upper === 'FALSE') {
          this.consume()
          return { type: 'literal', value: false }
        }
        if (upper === 'NULL') {
          this.consume()
          return { type: 'literal', value: null }
        }

        // 函数调用：FN(arg1, arg2, ...) / Function call: FN(arg1, arg2, ...)
        if (this.peek(1).kind === 'lparen') {
          this.consume() // 函数名 / Function name
          this.consume() // '('
          const spec = ALLOWED_FUNCTIONS[upper]
          if (!spec) {
            throw new WhereExprError(
              `不支持的函数 "${tok.value}"（支持：${ALLOWED_WHERE_FUNCTIONS.join(', ')}）`,
              tok.pos,
            )
          }
          const args: WhereAstNode[] = []
          if (this.peek().kind !== 'rparen') {
            args.push(this.parseOr())
            while (this.peek().kind === 'comma') {
              this.consume()
              args.push(this.parseOr())
            }
          }
          if (this.peek().kind !== 'rparen') {
            const got = this.peek()
            throw new WhereExprError(`函数 ${upper}(...) 缺少闭合右括号 ")"`, got.pos)
          }
          this.consume()
          if (args.length < spec.min || args.length > spec.max) {
            const range = spec.min === spec.max ? `${spec.min}` : `${spec.min}~${spec.max}`
            throw new WhereExprError(`函数 ${upper} 需要 ${range} 个参数，实际传入 ${args.length} 个`, tok.pos)
          }
          return { type: 'call', name: upper, args }
        }

        // 检查独立出现的保留逻辑/谓词词（避免把残缺语句误判为字段名） / Reject standalone reserved logic/predicate words (so malformed statements are not mistaken for field names)
        if (
          upper === 'AND' || upper === 'OR' || upper === 'NOT'
          || upper === 'IS' || upper === 'IN' || upper === 'LIKE' || upper === 'ILIKE' || upper === 'BETWEEN'
        ) {
          throw new WhereExprError(`意外的关键字 "${tok.value}"（位置 ${tok.pos + 1}）`, tok.pos)
        }

        this.consume()
        return { type: 'ident', name: tok.value }
      }

      if (tok.kind === 'eof') {
        throw new WhereExprError('条件表达式不完整，缺少操作数', tok.pos)
      }
      throw new WhereExprError(`意外的符号 "${tok.value}"（位置 ${tok.pos + 1}）`, tok.pos)
    } finally {
      this.leave()
    }
  }
}

/** 解析 SQL WHERE 条件表达式为 AST；语法非法或包含危险结构时抛出 WhereExprError。 / Parses a SQL WHERE expression into an AST; throws WhereExprError on invalid syntax or dangerous constructs. */
export function parseWhereExpr(input: string): WhereAstNode {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new WhereExprError('条件表达式不能为空', 0)
  }
  if (input.length > MAX_EXPR_LENGTH) {
    throw new WhereExprError(`条件表达式过长（上限 ${MAX_EXPR_LENGTH} 字符）`, MAX_EXPR_LENGTH)
  }
  const tokens = tokenize(input)
  return new WhereParser(tokens).parse()
}

// ---- 内存求值器（普通 GeoJSON 图层，遵循 SQL 三值逻辑） ---- / ---- In-memory evaluator (plain GeoJSON layers, following SQL three-valued logic) ----

type EvalValue = string | number | boolean | null

function normalizePropValue(v: unknown): EvalValue {
  if (v === null || v === undefined) return null
  if (typeof v === 'boolean') return v
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'bigint') return Number(v)
  if (typeof v === 'string') return v
  if (v instanceof Date) return v.toISOString()
  return String(v)
}

function toFiniteNumber(v: EvalValue): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string') {
    const trimmed = v.trim()
    if (trimmed === '') return null
    const n = Number(trimmed)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function toBool3(v: EvalValue): boolean | null {
  if (v === null) return null
  if (typeof v === 'boolean') return v
  if (typeof v === 'number') return v !== 0
  if (typeof v === 'string') {
    const lower = v.trim().toLowerCase()
    if (lower === 'true' || lower === '1') return true
    if (lower === 'false' || lower === '0' || lower === '') return false
    return true
  }
  return null
}

function compareValues(a: EvalValue, b: EvalValue, op: WhereComparisonOp): boolean | null {
  if (a === null || b === null) return null

  // 布尔相等比较 / Boolean equality comparison
  if (typeof a === 'boolean' && typeof b === 'boolean') {
    const diff = (a ? 1 : 0) - (b ? 1 : 0)
    return applyNumericOrder(diff, op)
  }

  // 若任一侧为数字且另一侧可转有限数字，按数值比较（兼容 CSV 字符串数值列） / If either side is a number and the other converts to a finite number, compare numerically (supports numeric CSV string columns)
  if (typeof a === 'number' || typeof b === 'number') {
    const na = toFiniteNumber(a)
    const nb = toFiniteNumber(b)
    if (na !== null && nb !== null) {
      return applyNumericOrder(na - nb, op)
    }
  }

  const sa = String(a)
  const sb = String(b)
  if (op === '=') return sa === sb
  if (op === '<>') return sa !== sb
  if (op === '>') return sa > sb
  if (op === '<') return sa < sb
  if (op === '>=') return sa >= sb
  return sa <= sb
}

function applyNumericOrder(diff: number, op: WhereComparisonOp): boolean {
  switch (op) {
    case '=': return diff === 0
    case '<>': return diff !== 0
    case '>': return diff > 0
    case '<': return diff < 0
    case '>=': return diff >= 0
    case '<=': return diff <= 0
  }
}

function sqlLikeMatch(text: string, pattern: string, caseInsensitive: boolean): boolean {
  let regexStr = '^'
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!
    if (ch === '%') {
      regexStr += '[\\s\\S]*'
    } else if (ch === '_') {
      regexStr += '[\\s\\S]'
    } else if ('\\^$.*+?()[]{}|'.includes(ch)) {
      regexStr += `\\${ch}`
    } else {
      regexStr += ch
    }
  }
  regexStr += '$'
  return new RegExp(regexStr, caseInsensitive ? 'i' : '').test(text)
}

function evalFunction(name: string, args: EvalValue[]): EvalValue {
  switch (name) {
    case 'LOWER': {
      const a = args[0] ?? null
      return a === null ? null : String(a).toLowerCase()
    }
    case 'UPPER': {
      const a = args[0] ?? null
      return a === null ? null : String(a).toUpperCase()
    }
    case 'LENGTH': {
      const a = args[0] ?? null
      return a === null ? null : Array.from(String(a)).length
    }
    case 'TRIM': {
      const a = args[0] ?? null
      return a === null ? null : String(a).trim()
    }
    case 'ABS': {
      const n = toFiniteNumber(args[0] ?? null)
      return n === null ? null : Math.abs(n)
    }
    case 'ROUND': {
      const n = toFiniteNumber(args[0] ?? null)
      if (n === null) return null
      if (args.length < 2) return Math.round(n)
      const d = toFiniteNumber(args[1] ?? null)
      if (d === null) return null
      const digits = Math.max(-10, Math.min(10, Math.trunc(d)))
      const factor = 10 ** digits
      return Math.round(n * factor) / factor
    }
    case 'COALESCE': {
      for (const a of args) {
        if (a !== null) return a
      }
      return null
    }
    default:
      throw new WhereExprError(`不支持的函数 "${name}"`)
  }
}

function evalNode(node: WhereAstNode, props: Record<string, unknown> | null | undefined): EvalValue {
  switch (node.type) {
    case 'literal':
      return node.value

    case 'ident': {
      if (!props) return null
      if (Object.prototype.hasOwnProperty.call(props, node.name)) {
        return normalizePropValue(props[node.name])
      }
      return null
    }

    case 'unary': {
      const v = evalNode(node.operand, props)
      if (node.op === 'NOT') {
        const b = toBool3(v)
        return b === null ? null : !b
      }
      const n = toFiniteNumber(v)
      if (n === null) return null
      return node.op === '-' ? -n : n
    }

    case 'arithmetic': {
      const la = toFiniteNumber(evalNode(node.left, props))
      const ra = toFiniteNumber(evalNode(node.right, props))
      if (la === null || ra === null) return null
      if (node.op === '+') return la + ra
      if (node.op === '-') return la - ra
      if (node.op === '*') return la * ra
      return ra === 0 ? null : la / ra
    }

    case 'logical': {
      const lb = toBool3(evalNode(node.left, props))
      if (node.op === 'AND') {
        if (lb === false) return false
        const rb = toBool3(evalNode(node.right, props))
        if (rb === false) return false
        return lb === true && rb === true ? true : null
      }
      // OR
      if (lb === true) return true
      const rb = toBool3(evalNode(node.right, props))
      if (rb === true) return true
      return lb === false && rb === false ? false : null
    }

    case 'compare': {
      const lv = evalNode(node.left, props)
      const rv = evalNode(node.right, props)
      return compareValues(lv, rv, node.op)
    }

    case 'like': {
      const lv = evalNode(node.left, props)
      const pv = evalNode(node.pattern, props)
      if (lv === null || pv === null) return null
      const matched = sqlLikeMatch(String(lv), String(pv), node.caseInsensitive)
      return node.negated ? !matched : matched
    }

    case 'in': {
      const lv = evalNode(node.left, props)
      if (lv === null) return null
      let sawNull = false
      for (const item of node.items) {
        const iv = evalNode(item, props)
        if (iv === null) {
          sawNull = true
          continue
        }
        const eq = compareValues(lv, iv, '=')
        if (eq === true) return node.negated ? false : true
      }
      if (sawNull) return null
      return node.negated ? true : false
    }

    case 'is_null': {
      const v = evalNode(node.operand, props)
      const isNull = v === null
      return node.negated ? !isNull : isNull
    }

    case 'between': {
      const v = evalNode(node.operand, props)
      const lo = evalNode(node.low, props)
      const hi = evalNode(node.high, props)
      const ge = compareValues(v, lo, '>=')
      const le = compareValues(v, hi, '<=')
      let res: boolean | null
      if (ge === false || le === false) res = false
      else if (ge === true && le === true) res = true
      else res = null
      if (res === null) return null
      return node.negated ? !res : res
    }

    case 'call': {
      const vals = node.args.map((a) => evalNode(a, props))
      return evalFunction(node.name, vals)
    }
  }
}

/** 对单个要素属性对象求值 WHERE AST（顶层 SQL 语义：仅 TRUE 命中，FALSE/NULL 均不命中）。 / Evaluates a WHERE AST against a single feature's properties object (top-level SQL semantics: only TRUE matches; FALSE/NULL do not match). */
export function evaluateWhereExpr(
  ast: WhereAstNode,
  props: Record<string, unknown> | null | undefined,
): boolean {
  return toBool3(evalNode(ast, props)) === true
}

// ---- DuckDB SQL 安全编译器 ---- / ---- Safe DuckDB SQL compiler ----

function quoteSqlIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

function quoteSqlString(val: string): string {
  return `'${val.replace(/'/g, "''")}'`
}

function compileNode(node: WhereAstNode, allowedColumns: ReadonlySet<string>): string {
  switch (node.type) {
    case 'literal': {
      if (node.value === null) return 'NULL'
      if (typeof node.value === 'boolean') return node.value ? 'TRUE' : 'FALSE'
      if (typeof node.value === 'number') {
        if (!Number.isFinite(node.value)) throw new WhereExprError('非法数字常量')
        return String(node.value)
      }
      return quoteSqlString(node.value)
    }

    case 'ident': {
      if (!allowedColumns.has(node.name)) {
        throw new WhereExprError(`未知字段："${node.name}"`)
      }
      return quoteSqlIdent(node.name)
    }

    case 'unary': {
      const inner = compileNode(node.operand, allowedColumns)
      if (node.op === 'NOT') return `(NOT (${inner}))`
      return `(${node.op}(${inner}))`
    }

    case 'logical': {
      const l = compileNode(node.left, allowedColumns)
      const r = compileNode(node.right, allowedColumns)
      return `(${l} ${node.op} ${r})`
    }

    case 'arithmetic': {
      const l = compileNode(node.left, allowedColumns)
      const r = compileNode(node.right, allowedColumns)
      return `(${l} ${node.op} ${r})`
    }

    case 'compare': {
      const l = compileNode(node.left, allowedColumns)
      const r = compileNode(node.right, allowedColumns)
      return `(${l} ${node.op} ${r})`
    }

    case 'like': {
      const l = compileNode(node.left, allowedColumns)
      const p = compileNode(node.pattern, allowedColumns)
      const kw = node.caseInsensitive
        ? (node.negated ? 'NOT ILIKE' : 'ILIKE')
        : (node.negated ? 'NOT LIKE' : 'LIKE')
      return `(CAST(${l} AS VARCHAR) ${kw} CAST(${p} AS VARCHAR))`
    }

    case 'in': {
      const l = compileNode(node.left, allowedColumns)
      const list = node.items.map((it) => compileNode(it, allowedColumns)).join(', ')
      return `(${l} ${node.negated ? 'NOT IN' : 'IN'} (${list}))`
    }

    case 'is_null': {
      const inner = compileNode(node.operand, allowedColumns)
      return `(${inner} ${node.negated ? 'IS NOT NULL' : 'IS NULL'})`
    }

    case 'between': {
      const v = compileNode(node.operand, allowedColumns)
      const lo = compileNode(node.low, allowedColumns)
      const hi = compileNode(node.high, allowedColumns)
      return `(${v} ${node.negated ? 'NOT BETWEEN' : 'BETWEEN'} ${lo} AND ${hi})`
    }

    case 'call': {
      if (!ALLOWED_FUNCTIONS[node.name]) {
        throw new WhereExprError(`不支持的函数 "${node.name}"`)
      }
      const args = node.args.map((a) => compileNode(a, allowedColumns)).join(', ')
      return `${node.name}(${args})`
    }
  }
}

/**
 * 将已解析的 WHERE AST 编译为安全的 DuckDB SQL WHERE 条件子句（不含 WHERE 关键字）。
 * - 所有字段名必须存在于 `allowedColumns` 白名单中，并用双引号严格转义；
 * - 所有字面量重新按 SQL 规则转义，杜绝任何 SQL 注入面。
 *
 * Compiles a parsed WHERE AST into a safe DuckDB SQL WHERE clause (without the WHERE keyword).
 * - Every field name must exist in the `allowedColumns` allowlist and is strictly escaped with double quotes;
 * - Every literal is re-escaped according to SQL rules, eliminating any SQL injection surface.
 */
export function compileWhereToDuckSql(
  ast: WhereAstNode,
  allowedColumns: ReadonlySet<string>,
): string {
  return compileNode(ast, allowedColumns)
}

/**
 * 提取 AST 中引用的全部字段名（去重、保序），便于上层做存在性检查或预览投影。
 *
 * Extracts all field names referenced by the AST (deduplicated, order-preserving) so upper layers can check existence or build a preview projection.
 */
export function collectWhereIdentifiers(ast: WhereAstNode): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const walk = (n: WhereAstNode): void => {
    switch (n.type) {
      case 'ident':
        if (!seen.has(n.name)) { seen.add(n.name); out.push(n.name) }
        break
      case 'unary':
      case 'is_null':
        walk(n.operand)
        break
      case 'logical':
      case 'compare':
      case 'arithmetic':
        walk(n.left); walk(n.right)
        break
      case 'like':
        walk(n.left); walk(n.pattern)
        break
      case 'in':
        walk(n.left); for (const it of n.items) walk(it)
        break
      case 'between':
        walk(n.operand); walk(n.low); walk(n.high)
        break
      case 'call':
        for (const a of n.args) walk(a)
        break
      case 'literal':
        break
    }
  }
  walk(ast)
  return out
}

/** 图层「查询条件」的缺省值：全选（不带 WHERE 关键字，只保存条件本身）。 / Default value for a layer's "query condition": select all (no WHERE keyword, only the condition itself is stored). */
export const DEFAULT_LAYER_WHERE = '1=1'

/** 全选条件：`1=1`（允许空白与大小写变化，可带 WHERE 前缀）。 / Select-all condition: `1=1` (allows whitespace and case variations, optionally prefixed with WHERE). */
const ALL_ROWS_WHERE_RE = /^(?:where\s+)?1\s*=\s*1$/i

/**
 * 规范化图层「查询条件」的写入值。
 * - 入参为空（null / 空串）或等于全选条件 `1=1`：返回 null，表示「全选」，图层上不保存查询条件；
 * - 其余字符串：去掉开头的 WHERE 关键字并返回条件本身（字段校验、语法校验由调用方负责）；
 * - 入参不是字符串：返回 undefined，表示本次不修改。
 *
 * Normalizes the value written to a layer's "query condition".
 * - Empty input (null / empty string) or the select-all condition `1=1`: returns null, meaning "select all", with no condition stored on the layer;
 * - Any other string: strips a leading WHERE keyword and returns the condition itself (field and syntax validation are the caller's responsibility);
 * - Non-string input: returns undefined, meaning no change this time.
 */
export function normalizeLayerWhere(raw: unknown): string | null | undefined {
  if (raw === null) return null
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim().slice(0, 4096)
  if (!trimmed || ALL_ROWS_WHERE_RE.test(trimmed)) return null
  return trimmed.replace(/^where\s+/i, '')
}

/**
 * 解析图层的定义查询表达式：未设置或等于全选条件（1=1）返回 undefined；语法错误返回 null，调用方按「退回全集」处理；
 * 其余返回 AST。保存时已校验过语法，这里的失败只会来自工程文件等外部写入的表达式。
 *
 * Parses a layer's definition-query expression: undefined when unset or equal to the select-all condition (1=1); null on syntax errors, which the caller
 * handles by "falling back to the full set";
 * otherwise returns the AST. Syntax was validated on save, so failures here only come from externally written expressions such as project files.
 */
export function parseLayerWhere(where: string | undefined): WhereAstNode | null | undefined {
  if (!where || !where.trim() || ALL_ROWS_WHERE_RE.test(where.trim())) return undefined
  try {
    return parseWhereExpr(where)
  } catch {
    return null
  }
}

/** 图层定义查询的求值器：需要过滤时返回判断函数，无需过滤（未设置或语法错误）返回 null。 / Evaluates a layer's definition query: returns a predicate when filtering is needed, or null when no filtering is required (unset or syntax error). */
export function layerWherePredicate(where: string | undefined): ((props: Record<string, unknown> | null | undefined) => boolean) | null {
  const ast = parseLayerWhere(where)
  if (!ast) return null
  return (props) => evaluateWhereExpr(ast, props)
}
