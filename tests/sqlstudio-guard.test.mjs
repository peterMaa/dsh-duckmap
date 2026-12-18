import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateStudioSql, StudioSqlError, BANNED_KEYWORDS } from '../lib/sql-studio/sql-guard.js'

const baseCtx = (extra = {}) => ({
  allowedRelations: ['cities', 'parks'],
  allowedPathRoots: ['/ws'],
  workspaceRoot: '/ws',
  realpath: async (p) => p,
  ...extra,
})

async function rejects(sql, code, ctx = baseCtx()) {
  await assert.rejects(
    () => validateStudioSql(sql, ctx),
    (err) => {
      assert.ok(err instanceof StudioSqlError, `expected StudioSqlError, got ${err}`)
      assert.equal(err.code, code, `sql=${sql} code=${err.code} msg=${err.message}`)
      return true
    },
    `expected rejection ${code} for: ${sql}`,
  )
}

test('sql-guard：允许的只读语句种类与关系白名单 / allowed read-only statements and relations', async () => {
  for (const [sql, kind] of [
    ['SELECT * FROM cities', 'select'],
    ['SELECT * FROM "cities" LIMIT 10;', 'select'],
    ['VALUES (1, 2)', 'values'],
    ['WITH c AS (SELECT * FROM cities) SELECT * FROM c', 'with'],
    ['EXPLAIN SELECT * FROM cities', 'explain'],
    ['DESCRIBE cities', 'describe'],
    ['SUMMARIZE SELECT * FROM cities', 'summarize'],
    ['SHOW TABLES', 'show'],
  ]) {
    const res = await validateStudioSql(sql, baseCtx())
    assert.equal(res.statementKind, kind, sql)
  }
  const r = await validateStudioSql('SELECT * FROM memory.main.cities JOIN parks ON true', baseCtx())
  assert.ok(r.relations.includes('cities'))
  assert.ok(r.relations.includes('parks'))
  const cte = await validateStudioSql('WITH a AS (SELECT * FROM cities) SELECT * FROM a', baseCtx())
  assert.ok(cte.relations.includes('cities'))
  // 大小写不敏感
  const upper = await validateStudioSql('SELECT * FROM CITIES', baseCtx())
  assert.ok(upper.relations.includes('cities'))
})

test('sql-guard：拒绝空 SQL / 多语句 / 非只读首关键字 / 写操作关键字', async () => {
  await rejects('', 'SQL_EMPTY')
  await rejects('   \n\t ', 'SQL_EMPTY')
  await rejects('-- only comment', 'SQL_EMPTY')
  await rejects('SELECT 1; SELECT 2', 'MULTI_STATEMENT')
})

test('sql-guard：单条语句与末尾分号', async () => {
  const ok = await validateStudioSql('SELECT 1 AS one;', baseCtx())
  assert.equal(ok.statementKind, 'select')
  await rejects('SELECT 1;;', 'MULTI_STATEMENT')
  await rejects('CREATE TABLE x AS SELECT 1', 'SQL_REJECTED')
  await rejects('DROP TABLE cities', 'SQL_REJECTED')
  await rejects('INSERT INTO cities VALUES (1)', 'SQL_REJECTED')
  await rejects('UPDATE cities SET a = 1', 'SQL_REJECTED')
  await rejects('DELETE FROM cities', 'SQL_REJECTED')
  await rejects('COPY cities TO \'/tmp/x.csv\'', 'SQL_REJECTED')
  await rejects('ATTACH \'x.db\'', 'SQL_REJECTED')
  await rejects('PRAGMA version', 'SQL_REJECTED')
  await rejects('SET memory_limit=\'1GB\'', 'SQL_REJECTED')
  await rejects('CALL foo()', 'SQL_REJECTED')
  await rejects('BEGIN TRANSACTION', 'SQL_REJECTED')
  for (const kw of ['INSERT', 'UPDATE', 'DELETE', 'DROP', 'CREATE', 'ALTER', 'COPY', 'ATTACH', 'DETACH', 'LOAD', 'INSTALL', 'PRAGMA', 'SET']) {
    assert.ok(BANNED_KEYWORDS.has(kw), kw)
  }
  // 字符串/注释里的关键字不误伤
  const ok2 = await validateStudioSql("SELECT 'DROP TABLE x' AS s, 'DELETE' AS t -- INSERT\nFROM cities", baseCtx())
  assert.equal(ok2.statementKind, 'select')
})

test('sql-guard：拒绝未在 Catalog 中的表与跨库 ext_* 对象', async () => {
  await rejects('SELECT * FROM secret', 'TABLE_NOT_ALLOWED')
  await rejects('SELECT * FROM other_schema.cities', 'TABLE_NOT_ALLOWED')
  await rejects('SELECT * FROM other_db.main.cities', 'TABLE_NOT_ALLOWED')
  await rejects('SELECT * FROM ext_abcd1234.cities', 'TABLE_NOT_ALLOWED')
  await rejects('SELECT * FROM "ext_abcd1234"."cities"', 'TABLE_NOT_ALLOWED')
  await rejects('SELECT * FROM memory.ext_abcd1234.cities', 'TABLE_NOT_ALLOWED')
  await rejects('SELECT * FROM cities, secret_table', 'TABLE_NOT_ALLOWED')
  // temp/main 限定名在允许关系内仍可用
  const ok = await validateStudioSql('SELECT * FROM temp.main.cities', baseCtx())
  assert.ok(ok.relations.includes('cities'))
})

test('sql-guard：函数黑名单与文件函数路径白名单', async () => {
  await rejects("SELECT read_text('/etc/passwd')", 'FUNCTION_NOT_ALLOWED')
  await rejects("SELECT * FROM read_csv_auto('/etc/passwd')", 'FILE_PATH_NOT_ALLOWED')
  await rejects("SELECT * FROM read_csv('/etc/passwd')", 'FILE_PATH_NOT_ALLOWED')
  await rejects("SELECT * FROM read_parquet('/etc/passwd')", 'FILE_PATH_NOT_ALLOWED')
  await rejects("SELECT * FROM read_json_auto('/etc/passwd')", 'FILE_PATH_NOT_ALLOWED')
  await rejects("SELECT * FROM glob('/etc/*')", 'FUNCTION_NOT_ALLOWED')
  await rejects("SELECT * FROM read_csv('https://evil.example/x.csv')", 'FILE_PATH_NOT_ALLOWED')
  await rejects("SELECT * FROM read_csv('/ws/*.csv')", 'FILE_PATH_NOT_ALLOWED')
  await rejects("SELECT * FROM read_csv('/ws/../etc/passwd')", 'FILE_PATH_NOT_ALLOWED', baseCtx({ realpath: async (p) => (p.includes('..') ? '/etc/passwd' : p) }))
  await rejects("SELECT * FROM read_csv('/tmp/outside.csv')", 'FILE_PATH_NOT_ALLOWED')
  await rejects("SELECT query('SELECT 1')", 'FUNCTION_NOT_ALLOWED')
  await rejects("SELECT * FROM duckdb_secrets()", 'FUNCTION_NOT_ALLOWED')
  await rejects("SELECT * FROM pragma_table_info('x')", 'FUNCTION_NOT_ALLOWED')
  await rejects("SELECT read_csv(123)", 'FUNCTION_NOT_ALLOWED')
  // 白名单内文件通过
  const ok = await validateStudioSql("SELECT * FROM read_csv('data/cities.csv')", baseCtx())
  assert.deepEqual(ok.filePaths, ['/ws/data/cities.csv'])
  // 已挂载精确文件在根目录之外也允许
  const ok2 = await validateStudioSql("SELECT * FROM read_csv('/outside/mounted.csv')", baseCtx({
    allowedExactPaths: ['/outside/mounted.csv'],
    allowedPathRoots: [],
  }))
  assert.deepEqual(ok2.filePaths, ['/outside/mounted.csv'])
  // 允许的元数据函数与空间函数
  const ok3 = await validateStudioSql("SELECT * FROM duckdb_tables() UNION ALL SELECT * FROM pragma_version()", baseCtx())
  assert.equal(ok3.statementKind, 'select')
  const ok4 = await validateStudioSql('SELECT ST_AsText(ST_Point(1, 2))', baseCtx())
  assert.equal(ok4.statementKind, 'select')
  const ok5 = await validateStudioSql('SELECT * FROM range(10)', baseCtx())
  assert.equal(ok5.statementKind, 'select')
})

test('sql-guard：SHOW 仅允许 SHOW TABLES；DESCRIBE/SUMMARIZE 关系校验；二次语句数校验；扩展守卫', async () => {
  await rejects('SHOW DATABASES', 'SHOW_NOT_ALLOWED')
  await rejects('SHOW TABLES; DROP TABLE x', 'MULTI_STATEMENT')
  await rejects("SHOW TABLES FROM ext_abcd", 'SHOW_NOT_ALLOWED')
  await rejects('SHOW TABLES LIKE 123', 'SHOW_NOT_ALLOWED')
  const showOk = await validateStudioSql("SHOW TABLES LIKE 'x%'", baseCtx())
  assert.equal(showOk.statementKind, 'show')
  await rejects('DESCRIBE secret_table', 'TABLE_NOT_ALLOWED')
  await rejects('SUMMARIZE SELECT * FROM secret_table', 'TABLE_NOT_ALLOWED')
  const ok = await validateStudioSql('DESCRIBE cities', baseCtx())
  assert.equal(ok.statementKind, 'describe')

  // 引擎二次语句数校验
  await assert.rejects(
    () => validateStudioSql('SELECT 1', baseCtx({ countStatements: async () => { throw new Error('boom') } })),
    (e) => e instanceof StudioSqlError && e.code === 'SQL_PARSE_ERROR',
  )
  await assert.rejects(
    () => validateStudioSql('SELECT 1', baseCtx({ countStatements: async () => 2 })),
    (e) => e instanceof StudioSqlError && e.code === 'MULTI_STATEMENT',
  )

  // 扩展守卫（同步）
  await assert.rejects(
    () => validateStudioSql('SELECT * FROM cities', baseCtx({
      extraGuards: [{ id: 'ext', check: () => ({ ok: false, code: 'EXT_BLOCKED', message: 'blocked by ext' }) }],
    })),
    (e) => e instanceof StudioSqlError && e.code === 'EXT_BLOCKED',
  )
  const passExt = await validateStudioSql('SELECT * FROM cities', baseCtx({
    extraGuards: [{ id: 'ext', check: () => ({ ok: true }) }],
  }))
  assert.equal(passExt.statementKind, 'select')
})

test('sql-guard：长度上限、控制字符、未闭合括号/引号', async () => {
  await assert.rejects(
    () => validateStudioSql('SELECT ' + 'x'.repeat(500), baseCtx({ maxSqlBytes: 100 })),
    (e) => e instanceof StudioSqlError && e.code === 'SQL_TOO_LONG',
  )
  await rejects('SELECT 1\x00', 'SQL_REJECTED')
  await rejects('WITH a AS (SELECT 1', 'SQL_PARSE_ERROR')
  await rejects("SELECT 'unterminated", 'SQL_PARSE_ERROR')
  await rejects('SELECT "unterminated', 'SQL_PARSE_ERROR')
})
