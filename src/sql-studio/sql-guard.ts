/**
 * SQL Console 只读安全守卫：词法 token 白名单 + 单语句 + 危险关键字/函数拦截 + FROM 关系白名单 + 文件路径白名单。
 * SQL Console read-only guard: token allowlist, single statement, dangerous keyword/function blocking, FROM relation allowlist, and file-path allowlist.
 *
 * 设计原则：宁可保守误拒，也不放过越权访问；所有规则集中在导出的常量中便于单测覆盖。
 * Design principle: prefer conservative false rejections over any privilege escape; all rules are exported for unit-test coverage.
 */
import { homedir } from 'node:os'
import { isAbsolute, relative, resolve as resolvePath, sep } from 'node:path'
import { realpath as fsRealpath } from 'node:fs/promises'
import {
  normalizeIdent, significantTokens, tokenizeSql, unquoteIdent, unquoteString,
  type SqlToken,
} from './sql-tokenizer.js'
import { STUDIO_MAX_SQL_BYTES } from './limits.js'
import type { StudioGuardContext, StudioGuardResult } from './types.js'

export class StudioSqlError extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, message: string, status = 400) {
    super(message)
    this.name = 'StudioSqlError'
    this.code = code
    this.status = status
  }
}

/** 允许的语句首关键字。 / Allowed leading statement keywords. */
export const ALLOWED_FIRST_KEYWORDS = ['SELECT', 'WITH', 'VALUES', 'EXPLAIN', 'DESCRIBE', 'SUMMARIZE', 'SHOW'] as const

/** 任意位置禁止的未加引号关键字。 / Banned bare keywords anywhere in the statement. */
export const BANNED_KEYWORDS = new Set([
  'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'UPSERT',
  'DROP', 'CREATE', 'ALTER', 'TRUNCATE',
  'COPY', 'ATTACH', 'DETACH', 'EXPORT', 'IMPORT',
  'LOAD', 'INSTALL', 'PRAGMA', 'SET', 'RESET',
  'CALL', 'CHECKPOINT', 'VACUUM', 'USE',
  'GRANT', 'REVOKE', 'BEGIN', 'COMMIT', 'ROLLBACK',
  'ANALYZE', 'PREPARE', 'EXECUTE', 'DEALLOCATE',
])

/** 需要首参为单个字符串字面量的文件读取表函数。 / File-reading table functions requiring a single string-literal first argument. */
export const FILE_TABLE_FUNCTIONS = new Set([
  'read_csv', 'read_csv_auto', 'read_parquet', 'parquet_scan', 'parquet_metadata', 'parquet_schema',
  'parquet_file_metadata', 'read_json', 'read_json_auto', 'read_json_objects', 'read_ndjson',
  'read_ndjson_auto', 'read_ndjson_objects', 'read_xlsx', 'sniff_csv',
  'st_read', 'st_readosm', 'st_read_meta',
])

/** 允许的只读元数据表函数。 / Allowed read-only metadata/table functions. */
export const ALLOWED_META_FUNCTIONS = new Set([
  'duckdb_tables', 'duckdb_views', 'duckdb_columns', 'duckdb_memory',
  'pragma_database_size', 'pragma_version',
])

/** 允许在 FROM 位置出现的普通表函数。 / Ordinary table functions allowed in FROM position. */
export const ALLOWED_TABLE_FUNCTIONS = new Set([
  'range', 'generate_series', 'unnest', 'repeat',
  ...FILE_TABLE_FUNCTIONS,
  ...ALLOWED_META_FUNCTIONS,
])

/** 明确拒绝的动态 SQL / 文件系统 / 外部数据源函数。 / Explicitly rejected dynamic SQL / filesystem / remote-source functions. */
export const BANNED_FUNCTIONS = new Set([
  'query', 'query_table', 'read_text', 'read_blob', 'glob', 'ls', 'read_duckdb',
  'read_csv_auto_remote',
])

/** 禁止的函数名前缀。 / Banned function-name prefixes. */
export const BANNED_FUNCTION_PREFIXES = [
  'sqlite_', 'postgres_', 'mysql_', 'iceberg_', 'delta_', 'azure_', 's3_', 'hf_', 'httpfs_', 'parquet_',
]

/** SHOW 后允许的子语法关键词。 / Allowed keywords after SHOW. */
const SHOW_DATABASES_ALLOWED = new Set(['TABLES'])

/** 关系位置后需要停止的关键字（FROM 列表结束）。 / Keywords terminating a FROM relation list. */
const CLAUSE_BREAK_KEYWORDS = new Set([
  'WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT', 'OFFSET', 'UNION', 'EXCEPT', 'INTERSECT',
  'WINDOW', 'QUALIFY', 'FETCH', 'ON', 'USING', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL',
  'CROSS', 'NATURAL', 'OUTER', 'SEMI', 'ANTI', 'ASOF', 'POSITIONAL', 'LATERAL', 'SET',
  'RETURNING', 'WHEN', 'THEN', 'ELSE', 'END', 'FROM', 'SELECT', 'VALUES', 'WITH',
])

const KEYWORDS_NOT_FUNCTION_BEFORE_PAREN = new Set([
  'IN', 'EXISTS', 'NOT', 'AND', 'OR', 'WHERE', 'WHEN', 'THEN', 'ELSE', 'ON', 'HAVING',
  'SELECT', 'FROM', 'JOIN', 'AS', 'BY', 'OVER', 'PARTITION', 'CASE', 'UNION', 'ALL',
  'DISTINCT', 'USING', 'LIMIT', 'OFFSET', 'VALUES', 'SET', 'INTO', 'BETWEEN', 'LIKE',
  'ILIKE', 'IS', 'ANY', 'SOME', 'EVERY', 'RETURNING', 'WITH', 'TABLE',
])

const IDENT_TOKEN_TYPES = new Set(['word', 'quotedIdent'])

function isIdent(tok: SqlToken | undefined): tok is SqlToken {
  return !!tok && IDENT_TOKEN_TYPES.has(tok.type)
}

function isKw(tok: SqlToken | undefined, kw: string): boolean {
  return !!tok && tok.type === 'word' && tok.upper === kw
}

function isPunct(tok: SqlToken | undefined, ch: string): boolean {
  return !!tok && tok.type === 'punct' && tok.text === ch
}

function isOp(tok: SqlToken | undefined, ch: string): boolean {
  return !!tok && tok.type === 'operator' && tok.text === ch
}

interface ParsedName {
  parts: string[]
  quoted: boolean[]
  next: number
}

function isInsideDir(root: string, child: string): boolean {
  if (child === root) return true
  const rel = relative(root, child)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

async function defaultRealpath(p: string): Promise<string | null> {
  try {
    return await fsRealpath(p)
  } catch {
    return null
  }
}

/**
 * 校验 SQL 仅包含单条只读语句且不越权。通过返回规范化结果；否则抛出 {@link StudioSqlError}。
 * Validate that SQL is a single read-only statement without privilege escalation. Returns normalized info or throws {@link StudioSqlError}.
 */
export async function validateStudioSql(sql: string, ctx: StudioGuardContext): Promise<StudioGuardResult> {
  // 1. 基础检查 / Basic checks
  if (typeof sql !== 'string') throw new StudioSqlError('SQL_EMPTY', 'SQL 必须是字符串')
  const maxBytes = ctx.maxSqlBytes ?? STUDIO_MAX_SQL_BYTES
  if (Buffer.byteLength(sql, 'utf8') > maxBytes) {
    throw new StudioSqlError('SQL_TOO_LONG', `SQL 文本超过 ${maxBytes} 字节上限`)
  }
  if (/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(sql)) {
    throw new StudioSqlError('SQL_REJECTED', 'SQL 包含不允许的控制字符')
  }
  const trimmed = sql.trim()
  if (!trimmed) throw new StudioSqlError('SQL_EMPTY', 'SQL 不能为空')

  // 2. 词法分析 / 3. token 流构造
  let rawTokens: SqlToken[]
  try {
    rawTokens = tokenizeSql(sql)
  } catch (err) {
    throw new StudioSqlError('SQL_PARSE_ERROR', err instanceof Error ? err.message : 'SQL 解析失败')
  }
  const toks = significantTokens(rawTokens)
  const n = toks.length
  if (n === 0) throw new StudioSqlError('SQL_EMPTY', 'SQL 不能为空')
  const at = (i: number): SqlToken | undefined => (i >= 0 && i < n ? toks[i] : undefined)

  // 4. 语句终结：分号只允许出现在最后一个非注释 token / Statement terminator: semicolon only as last significant token
  let end = n
  if (toks[n - 1]!.type === 'semicolon') {
    end = n - 1
  }
  for (let i = 0; i < end; i++) {
    if (toks[i]!.type === 'semicolon') {
      throw new StudioSqlError('MULTI_STATEMENT', '只允许单条 SQL 语句（不允许分号分隔的多条语句）')
    }
  }
  if (end === 0) throw new StudioSqlError('SQL_EMPTY', 'SQL 不能为空')

  // 3. 首 token 白名单 / Leading keyword allowlist
  const first = toks[0]!
  if (first.type !== 'word' || !(ALLOWED_FIRST_KEYWORDS as readonly string[]).includes(first.upper ?? '')) {
    throw new StudioSqlError('SQL_REJECTED', '仅允许只读查询（SELECT / WITH / VALUES / EXPLAIN / DESCRIBE / SUMMARIZE / SHOW TABLES）')
  }
  const firstUpper = first.upper!
  const statementKind = firstUpper.toLowerCase() as StudioGuardResult['statementKind']

  // 5. 危险关键字扫描 / Dangerous keyword scan
  for (let i = 0; i < end; i++) {
    const t = toks[i]!
    if (t.type === 'word' && t.upper && BANNED_KEYWORDS.has(t.upper)) {
      throw new StudioSqlError('SQL_REJECTED', `只读模式禁止使用关键字 ${t.upper}（不允许写操作 / 实例级设置 / 事务控制）`)
    }
  }

  // 已附加只读数据库白名单（catalog/schema/table 全部小写） / Attached read-only database whitelist (lowercase)
  const allowedDbNames = new Set<string>()
  const allowedDbTables = new Map<string, Map<string, Set<string>>>()
  for (const [cat, schemas] of Object.entries(ctx.allowedDatabases ?? {})) {
    const catL = cat.toLowerCase()
    allowedDbNames.add(catL)
    const schemaMap = new Map<string, Set<string>>()
    for (const [schema, tables] of Object.entries(schemas ?? {})) {
      schemaMap.set(schema.toLowerCase(), new Set((tables ?? []).map((t) => t.toLowerCase())))
    }
    allowedDbTables.set(catL, schemaMap)
  }
  const attachedHas = (catalog: string, schema: string, table: string): boolean => (
    allowedDbTables.get(catalog.toLowerCase())?.get(schema.toLowerCase())?.has(table.toLowerCase()) ?? false
  )

  // SHOW 专项语法 / SHOW grammar
  if (firstUpper === 'SHOW') {
    validateShowStatement(toks, end, allowedDbNames)
  }

  // 6. 函数与文件路径校验 / Functions & file path validation
  const filePaths: string[] = []
  const realpathFn = ctx.realpath ?? defaultRealpath
  const realRoots: string[] = []
  for (const root of ctx.allowedPathRoots ?? []) {
    const real = await realpathFn(root)
    if (real) realRoots.push(real)
  }
  const exactRealPaths: string[] = []
  for (const p of ctx.allowedExactPaths ?? []) {
    const real = await realpathFn(p)
    if (real) exactRealPaths.push(real)
  }
  const validateFilePath = async (rawPath: string, fnName: string): Promise<void> => {
    if (!rawPath || rawPath.includes('\0')) throw new StudioSqlError('FILE_PATH_NOT_ALLOWED', `${fnName} 路径不合法`)
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawPath)) {
      throw new StudioSqlError('FILE_PATH_NOT_ALLOWED', `${fnName} 不允许读取 URL/远程路径：${rawPath}`)
    }
    if (/[*?[\]]/.test(rawPath)) {
      throw new StudioSqlError('FILE_PATH_NOT_ALLOWED', `${fnName} 不支持通配符路径（仅允许挂载后的精确文件）：${rawPath}`)
    }
    let candidate = rawPath
    if (candidate.startsWith('~')) candidate = homedir() + candidate.slice(1)
    if (!isAbsolute(candidate)) {
      if (!ctx.workspaceRoot) {
        throw new StudioSqlError('FILE_PATH_NOT_ALLOWED', `${fnName} 相对路径缺少工作区基准：${rawPath}`)
      }
      candidate = resolvePath(ctx.workspaceRoot, candidate)
    }
    const real = await realpathFn(candidate)
    if (!real) {
      throw new StudioSqlError('FILE_PATH_NOT_ALLOWED', `${fnName} 路径不在允许范围或文件不存在：${rawPath}`)
    }
    const inRoot = realRoots.some((root) => isInsideDir(root, real))
    const exact = exactRealPaths.some((p) => p === real)
    if (!inRoot && !exact) {
      throw new StudioSqlError('FILE_PATH_NOT_ALLOWED', `${fnName} 路径不在允许范围（仅限当前工作区或已挂载文件）：${rawPath}`)
    }
    filePaths.push(real)
  }

  // 检查函数调用（word/quotedIdent 后紧跟 '('）
  for (let i = 0; i < end; i++) {
    const t = toks[i]!
    if (!isIdent(t)) continue
    if (!isPunct(at(i + 1), '(')) continue
    const fname = normalizeIdent(t)
    if (!fname) continue
    if (BANNED_FUNCTIONS.has(fname)) {
      throw new StudioSqlError('FUNCTION_NOT_ALLOWED', `禁止使用函数 ${fname}（动态 SQL / 未授权文件读取）`)
    }
    if (fname.startsWith('pragma_') && !ALLOWED_META_FUNCTIONS.has(fname)) {
      throw new StudioSqlError('FUNCTION_NOT_ALLOWED', `禁止使用函数 ${fname}（仅允许 pragma_database_size / pragma_version）`)
    }
    if (fname.startsWith('duckdb_') && !ALLOWED_META_FUNCTIONS.has(fname)) {
      throw new StudioSqlError('FUNCTION_NOT_ALLOWED', `禁止使用函数 ${fname}（仅允许 duckdb_tables / duckdb_views / duckdb_columns / duckdb_memory）`)
    }
    for (const prefix of BANNED_FUNCTION_PREFIXES) {
      if (fname.startsWith(prefix) && !FILE_TABLE_FUNCTIONS.has(fname)) {
        throw new StudioSqlError('FUNCTION_NOT_ALLOWED', `禁止使用函数 ${fname}`)
      }
    }
    if (fname.startsWith('st_read') && !FILE_TABLE_FUNCTIONS.has(fname)) {
      throw new StudioSqlError('FUNCTION_NOT_ALLOWED', `禁止使用函数 ${fname}`)
    }
    if (FILE_TABLE_FUNCTIONS.has(fname)) {
      const arg = at(i + 2)
      const afterArg = at(i + 3)
      if (!arg || arg.type !== 'string' || !(isPunct(afterArg, ')') || isPunct(afterArg, ','))) {
        throw new StudioSqlError('FUNCTION_NOT_ALLOWED', `函数 ${fname} 只允许单个字符串字面量路径参数`)
      }
      const p = unquoteString(arg.text)
      await validateFilePath(p, fname)
    }
  }

  // 7. 关系白名单（FROM / JOIN / DESCRIBE / SUMMARIZE） / Relation allowlist
  const cteNames = collectCteNames(toks, end)
  const relations: string[] = []
  if (firstUpper !== 'SHOW') {
    // 计算括号归属（用于跳过 EXTRACT / SUBSTRING / TRIM 等函数语法内部的 FROM） / Compute enclosing parens / function-call parens
    const enclosing: number[] = new Array<number>(end).fill(-1)
    const parenStack: number[] = []
    for (let i = 0; i < end; i++) {
      const t = toks[i]!
      if (isPunct(t, '(')) {
        parenStack.push(i)
        enclosing[i] = parenStack.length >= 2 ? parenStack[parenStack.length - 2]! : -1
      } else if (isPunct(t, ')')) {
        parenStack.pop()
        enclosing[i] = parenStack.length > 0 ? parenStack[parenStack.length - 1]! : -1
      } else {
        enclosing[i] = parenStack.length > 0 ? parenStack[parenStack.length - 1]! : -1
      }
    }
    const isFunctionParen = (openIdx: number): boolean => {
      const prev = at(openIdx - 1)
      if (!isIdent(prev)) return false
      if (prev!.type === 'word' && KEYWORDS_NOT_FUNCTION_BEFORE_PAREN.has(prev!.upper ?? '')) return false
      return true
    }
    const hasSelectInside = (openIdx: number, beforeIdx: number): boolean => {
      for (let j = openIdx + 1; j < beforeIdx; j++) {
        const tj = toks[j]!
        if (enclosing[j] === openIdx && isKw(tj, 'SELECT')) return true
      }
      return false
    }

    const allowedSet = new Set<string>()
    for (const r of ctx.allowedRelations) allowedSet.add(r.toLowerCase())
    const cteSet = new Set(cteNames)
    const allowedRelationSet = new Set<string>([...allowedSet, ...cteSet])

    const validateRelationName = (parsed: ParsedName): void => {
      const parts = parsed.parts
      const display = parts.join('.')
      if (parts.length === 1) {
        if (allowedRelationSet.has(parts[0]!)) {
          relations.push(parts[0]!)
          return
        }
        throw new StudioSqlError('TABLE_NOT_ALLOWED', `表/视图 "${display}" 不在当前会话允许查询的 Catalog 中`)
      }
      if (parts.length === 2) {
        const [schema, table] = parts
        if (['memory', 'main', 'temp'].includes(schema!) && allowedRelationSet.has(table!)) {
          relations.push(table!)
          return
        }
        if (attachedHas(schema!, 'main', table!)) {
          relations.push(`${schema}.main.${table}`)
          return
        }
        throw new StudioSqlError('TABLE_NOT_ALLOWED', `不允许查询限定名 "${display}"（仅允许 memory/temp 下的会话白名单对象或已附加数据库的只读表）`)
      }
      if (parts.length === 3) {
        const [catalog, schema, table] = parts
        if ((catalog === 'memory' || catalog === 'temp') && ['main', 'temp'].includes(schema!) && allowedRelationSet.has(table!)) {
          relations.push(table!)
          return
        }
        if (attachedHas(catalog!, schema!, table!)) {
          relations.push(`${catalog}.${schema}.${table}`)
          return
        }
        throw new StudioSqlError('TABLE_NOT_ALLOWED', `不允许查询限定名 "${display}"（仅允许 memory/temp 白名单对象或已附加数据库的只读表）`)
      }
      throw new StudioSqlError('TABLE_NOT_ALLOWED', `不允许的限定表名 "${display}"`)
    }

    const parseQualifiedName = (start: number): ParsedName | null => {
      const firstTok = at(start)
      if (!isIdent(firstTok)) return null
      const parts: string[] = []
      const quoted: boolean[] = []
      let idx = start
      while (idx < end) {
        const t = at(idx)
        if (!isIdent(t)) break
        parts.push(normalizeIdent(t))
        quoted.push(t.type === 'quotedIdent')
        idx++
        if (isPunct(at(idx), '.') && isIdent(at(idx + 1))) {
          idx++
          continue
        }
        break
      }
      return { parts, quoted, next: idx }
    }

    const findMatchingParen = (openIdx: number): number => {
      let depth = 0
      for (let j = openIdx; j < end; j++) {
        if (isPunct(at(j), '(')) depth++
        else if (isPunct(at(j), ')')) {
          depth--
          if (depth === 0) return j
        }
      }
      throw new StudioSqlError('SQL_PARSE_ERROR', 'SQL 括号未闭合')
    }

    const validateRelationAt = (start: number): number => {
      let idx = start
      while (isKw(at(idx), 'LATERAL')) idx++
      const t = at(idx)
      if (!t) throw new StudioSqlError('SQL_PARSE_ERROR', 'FROM/JOIN 后缺少表名')
      if (t.type === 'string' || t.type === 'dollarString') {
        throw new StudioSqlError('UNSUPPORTED_REPLACEMENT_SCAN', '不支持直接 FROM 字符串文件路径（请先在 Catalog 中挂载外部文件）')
      }
      if (isPunct(t, '(')) {
        const close = findMatchingParen(idx)
        const innerFirst = at(idx + 1)
        if (isKw(innerFirst, 'SELECT') || isKw(innerFirst, 'WITH') || isKw(innerFirst, 'VALUES')) {
          // 子查询：内部 FROM 由全局扫描校验 / Subquery: inner FROMs validated by global scan
          return close + 1
        }
        // 括号包裹的连接表达式：递归校验内部的第一个项与逗号/JOIN 后的项 / Parenthesized join group
        let j = idx + 1
        let expectItem = true
        while (j < close) {
          const tj = at(j)!
          if (isPunct(tj, '(')) {
            if (expectItem) {
              j = validateRelationAt(j)
              expectItem = false
              continue
            }
            j = findMatchingParen(j) + 1
            continue
          }
          if (isPunct(tj, ',')) {
            expectItem = true
            j++
            continue
          }
          if (isKw(tj, 'JOIN')) {
            expectItem = true
            j++
            continue
          }
          if (isKw(tj, 'LATERAL')) {
            j++
            continue
          }
          if (expectItem) {
            j = validateRelationAt(j)
            expectItem = false
            // 跳过可选别名 / Skip optional alias
            if (isKw(at(j), 'AS')) j++
            if (isIdent(at(j)) && !(at(j)!.type === 'word' && CLAUSE_BREAK_KEYWORDS.has(at(j)!.upper ?? ''))) {
              j++
              if (isPunct(at(j), '(')) j = findMatchingParen(j) + 1
            }
            continue
          }
          j++
        }
        return close + 1
      }
      if (t.type === 'word') {
        const upper = t.upper ?? ''
        if (upper === 'VALUES') return idx + 1
        if (CLAUSE_BREAK_KEYWORDS.has(upper) && upper !== 'LATERAL') {
          throw new StudioSqlError('SQL_PARSE_ERROR', `FROM/JOIN 后缺少表名（遇到 ${upper}）`)
        }
        if (isPunct(at(idx + 1), '(')) {
          // 表函数 / Table function
          const fname = normalizeIdent(t)
          if (!ALLOWED_TABLE_FUNCTIONS.has(fname)) {
            throw new StudioSqlError('TABLE_NOT_ALLOWED', `FROM 位置不允许使用表函数 ${fname}（只能查询 Catalog 白名单表/视图）`)
          }
          const close = findMatchingParen(idx + 1)
          return close + 1
        }
      }
      if (t.type === 'quotedIdent' && isPunct(at(idx + 1), '(')) {
        const fname = normalizeIdent(t)
        if (!ALLOWED_TABLE_FUNCTIONS.has(fname)) {
          throw new StudioSqlError('TABLE_NOT_ALLOWED', `FROM 位置不允许使用表函数 ${unquoteIdent(t.text)}`)
        }
        const close = findMatchingParen(idx + 1)
        return close + 1
      }
      const parsed = parseQualifiedName(idx)
      if (!parsed) {
        throw new StudioSqlError('SQL_PARSE_ERROR', `FROM/JOIN 后关系名不合法：${t.text}`)
      }
      validateRelationName(parsed)
      return parsed.next
    }

    const skipAlias = (start: number): number => {
      let j = start
      if (isKw(at(j), 'AS')) {
        j++
        if (isIdent(at(j))) j++
        if (isPunct(at(j), '(')) j = findMatchingParen(j) + 1
        return j
      }
      const tj = at(j)
      if (isIdent(tj) && !(tj!.type === 'word' && CLAUSE_BREAK_KEYWORDS.has(tj!.upper ?? ''))) {
        j++
        if (isPunct(at(j), '(')) j = findMatchingParen(j) + 1
      }
      return j
    }

    const parseFromClause = (start: number): number => {
      let idx = validateRelationAt(start)
      idx = skipAlias(idx)
      while (isPunct(at(idx), ',')) {
        idx = validateRelationAt(idx + 1)
        idx = skipAlias(idx)
      }
      return idx
    }

    // 处理 DESCRIBE / SUMMARIZE 直接跟关系名 / EXPLAIN 前缀 / DESCRIBE & SUMMARIZE bare relation
    const handleLeadingBareRelation = (kwIdx: number): void => {
      const next = at(kwIdx + 1)
      if (!next) throw new StudioSqlError('SQL_PARSE_ERROR', `${toks[kwIdx]!.upper} 后缺少目标`)
      if (isKw(next, 'SELECT') || isKw(next, 'WITH') || isKw(next, 'VALUES')) return
      if (isPunct(next, '(')) return
      let j = kwIdx + 1
      if (isKw(next, 'LATERAL')) j++
      const parsed = parseQualifiedName(j)
      if (!parsed) {
        throw new StudioSqlError('SQL_PARSE_ERROR', `${toks[kwIdx]!.upper} 后目标不合法：${next.text}`)
      }
      // 允许函数形式（如 DESCRIBE SELECT ... 已在上面返回；DESCRIBE 后直接函数调用不常见，按关系校验）
      validateRelationName(parsed)
    }

    let scanStart = 0
    if (firstUpper === 'DESCRIBE') {
      handleLeadingBareRelation(0)
    } else if (firstUpper === 'SUMMARIZE') {
      handleLeadingBareRelation(0)
    } else if (firstUpper === 'EXPLAIN') {
      // EXPLAIN [ (opts) ] <stmt>：找到内部首关键字处理 DESCRIBE/SUMMARIZE / EXPLAIN inner statement
      let j = 1
      if (isPunct(at(j), '(')) {
        // EXPLAIN (FORMAT JSON) SELECT ...
        const close = findMatchingParenSuffix(toks, j, end)
        j = close + 1
      }
      if (isKw(at(j), 'DESCRIBE') || isKw(at(j), 'SUMMARIZE')) {
        handleLeadingBareRelation(j)
      }
      scanStart = j
    }

    // 全局扫描 FROM / JOIN 与 DESCRIBE/SUMMARIZE 关键字 / Global scan for FROM/JOIN/describe/summarize
    for (let i = scanStart; i < end; i++) {
      const t = toks[i]!
      if (t.type !== 'word') continue
      if (t.upper === 'FROM') {
        if (enclosing[i]! >= 0) {
          const openIdx = enclosing[i]!
          if (isFunctionParen(openIdx) && !hasSelectInside(openIdx, i)) {
            // EXTRACT(x FROM y) / SUBSTRING(x FROM y) / TRIM(... FROM ...) 等函数语法 / function argument syntax
            continue
          }
        }
        i = parseFromClause(i + 1) - 1
        continue
      }
      if (t.upper === 'JOIN') {
        const nextIdx = validateRelationAt(i + 1)
        i = nextIdx - 1
        continue
      }
      if ((t.upper === 'DESCRIBE' || t.upper === 'SUMMARIZE') && i > scanStart) {
        // 子语句（如 EXPLAIN DESCRIBE ... / 嵌套） / Nested statement keywords
        handleLeadingBareRelation(i)
      }
    }
  }

  // 8. 二次校验：extractStatements 计数（可选注入） / Secondary statement count check
  if (ctx.countStatements) {
    let count = 0
    try {
      count = await ctx.countStatements(trimmed)
    } catch (err) {
      throw new StudioSqlError('SQL_PARSE_ERROR', `SQL 解析失败：${err instanceof Error ? err.message : String(err)}`)
    }
    if (count !== 1) {
      throw new StudioSqlError('MULTI_STATEMENT', `检测到 ${count} 条语句，只允许单条只读查询`)
    }
  }

  // 9. 扩展守卫（只能追加拒绝） / Extension guards (can only add rejection)
  for (const g of ctx.extraGuards ?? []) {
    const r = g.check(trimmed, ctx)
    if (!r.ok) throw new StudioSqlError(r.code, r.message)
  }

  // 规范化输出：保留原 SQL（去尾部空白与单个分号） / Normalize: original SQL minus trailing whitespace/semicolon
  const normalized = sql.trim().replace(/;\s*$/, '').trim()
  return {
    sql: normalized,
    statementKind,
    relations: [...new Set(relations)],
    filePaths: [...new Set(filePaths)],
  }
}

function validateShowStatement(toks: SqlToken[], end: number, allowedDatabases?: ReadonlySet<string>): void {
  const second = toks[1]
  if (!second) throw new StudioSqlError('SHOW_NOT_ALLOWED', 'SHOW 仅支持 SHOW TABLES / SHOW ALL TABLES / SHOW TABLES FROM <memory|temp|main>')
  if (second.type !== 'word') throw new StudioSqlError('SHOW_NOT_ALLOWED', 'SHOW 仅支持 TABLES 语法（禁止 SHOW DATABASES 等）')
  const up = second.upper ?? ''
  if (!SHOW_DATABASES_ALLOWED.has(up)) {
    throw new StudioSqlError('SHOW_NOT_ALLOWED', `SHOW ${up} 不被允许（仅支持 SHOW TABLES / SHOW ALL TABLES / SHOW TABLES FROM <标识符>）`)
  }
  let idx = 2
  if (isKw(toks[idx], 'ALL')) idx++
  if (isKw(toks[idx], 'FROM')) {
    idx++
    const ident = toks[idx]
    if (!isIdent(ident)) throw new StudioSqlError('SHOW_NOT_ALLOWED', 'SHOW TABLES FROM 后缺少数据库/模式名')
    const name = normalizeIdent(ident)
    if (!['memory', 'temp', 'main'].includes(name) && !allowedDatabases?.has(name)) {
      throw new StudioSqlError('SHOW_NOT_ALLOWED', 'SHOW TABLES FROM 仅允许 memory / temp / main 或已附加数据库别名')
    }
    idx++
  }
  if (isKw(toks[idx], 'LIKE')) {
    idx++
    if (toks[idx]?.type !== 'string') throw new StudioSqlError('SHOW_NOT_ALLOWED', 'SHOW TABLES LIKE 后需要字符串模式')
    idx++
  }
  if (idx !== end) {
    throw new StudioSqlError('SHOW_NOT_ALLOWED', 'SHOW 语句包含不被允许的附加子句')
  }
}

/** 收集 WITH CTE 名称。 / Collect CTE names declared by a leading WITH clause. */
function collectCteNames(toks: SqlToken[], end: number): string[] {
  const names: string[] = []
  if (!isKw(toks[0], 'WITH')) return names
  let i = 1
  if (isKw(toks[i], 'RECURSIVE')) i++
  const skipBalanced = (open: number): number => {
    let depth = 0
    for (let j = open; j < end; j++) {
      const t = toks[j]!
      if (isPunct(t, '(')) depth++
      else if (isPunct(t, ')')) {
        depth--
        if (depth === 0) return j + 1
      }
    }
    throw new StudioSqlError('SQL_PARSE_ERROR', 'SQL 括号未闭合')
  }
  while (i < end) {
    const nameTok = toks[i]
    if (!isIdent(nameTok)) break
    names.push(normalizeIdent(nameTok!))
    i++
    if (isPunct(toks[i], '(')) {
      i = skipBalanced(i)
    }
    if (!isKw(toks[i], 'AS')) break
    i++
    if (isKw(toks[i], 'NOT')) i++
    if (isKw(toks[i], 'MATERIALIZED')) i++
    if (isPunct(toks[i], '(')) {
      i = skipBalanced(i)
    } else {
      throw new StudioSqlError('SQL_PARSE_ERROR', 'WITH 子句结构无法识别')
    }
    if (isPunct(toks[i], ',')) {
      i++
      continue
    }
    break
  }
  return names
}

/** 在局部范围找配对右括号（EXPLAIN 选项）。 / Find matching closing paren within local bounds (EXPLAIN options). */
function findMatchingParenSuffix(toks: SqlToken[], open: number, end: number): number {
  let depth = 0
  for (let j = open; j < end; j++) {
    const t = toks[j]!
    if (isPunct(t, '(')) depth++
    else if (isPunct(t, ')')) {
      depth--
      if (depth === 0) return j
    }
  }
  throw new StudioSqlError('SQL_PARSE_ERROR', 'SQL 括号未闭合')
}

/** 简单辅助：从原始 SQL 提取首关键字（客户端/错误提示用）。 / Extract leading keyword from raw SQL (for UI hints). */
export function leadingKeywordOf(sql: string): string {
  try {
    const toks = significantTokens(tokenizeSql(sql))
    const first = toks[0]
    return first?.type === 'word' ? (first.upper ?? '') : ''
  } catch {
    return ''
  }
}
