import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DuckDBInstance } from '@duckdb/node-api'
import { DuckDbEngine } from '../lib/duckdb/engine.js'
import { createSqlStudioManager } from '../lib/sql-studio/manager.js'
import { resolveWorkspaceFile } from '../lib/sql-studio/fs-browse.js'
import { attachAliasFor, getAttachRegistrySnapshot, XLS_LEGACY_MESSAGE } from '../lib/sql-studio/mounts.js'
import { buildXlsxBuffer } from '../lib/xlsx-parse.js'
import { validateSql } from '../lib/postgis.js'

const OLE2 = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])

let baseDir
let workspaceRoot
let outsideDir
let tmpRoot
let engine

const CSV_TEXT = 'id,name,lon,lat,score\n1,北京,116.4074,39.9042,98.5\n2,上海,121.4737,31.2304,87\n3,广州,113.2644,23.1291,91\n'
const TSV_TEXT = 'id\tname\tvalue\n1\talpha\t10\n2\tbeta\t20\n'
const NDJSON_TEXT = '{"id":1,"name":"a"}\n{"id":2,"name":"b"}\n{"id":3,"name":"c"}\n'
const JSON_TEXT = '[{"id":1,"kind":"x","n":1.5},{"id":2,"kind":"y","n":2.5}]'

before(async () => {
  baseDir = mkdtempSync(join(tmpdir(), 'studio-mounts-test-'))
  workspaceRoot = join(baseDir, 'workspace')
  outsideDir = join(baseDir, 'outside')
  tmpRoot = join(workspaceRoot, 'studio-tmp')
  mkdirSync(workspaceRoot, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
  mkdirSync(tmpRoot, { recursive: true })
  mkdirSync(join(workspaceRoot, 'nested', 'deep'), { recursive: true })
  mkdirSync(join(workspaceRoot, '.dsh', 'sessions', 'abc'), { recursive: true })

  writeFileSync(join(workspaceRoot, 'points.csv'), CSV_TEXT)
  writeFileSync(join(workspaceRoot, 'table.tsv'), TSV_TEXT)
  writeFileSync(join(workspaceRoot, 'lines.ndjson'), NDJSON_TEXT)
  writeFileSync(join(workspaceRoot, 'rows.jsonl'), NDJSON_TEXT)
  writeFileSync(join(workspaceRoot, 'objects.json'), JSON_TEXT)
  writeFileSync(join(workspaceRoot, 'notes.txt'), 'not supported')
  writeFileSync(join(workspaceRoot, 'legacy.xls'), Buffer.concat([OLE2, Buffer.alloc(64)]))
  writeFileSync(join(workspaceRoot, 'disguised.xlsx'), Buffer.concat([OLE2, Buffer.alloc(64)]))
  writeFileSync(join(workspaceRoot, 'nested', 'deep', 'inner.csv'), 'a,b\n1,2\n')
  writeFileSync(join(join(workspaceRoot, '.dsh', 'sessions', 'abc'), 'secret.csv'), 'a,b\n1,2\n')
  writeFileSync(join(workspaceRoot, 'studio-tmp', 'private.csv'), 'a,b\n1,2\n')
  writeFileSync(join(outsideDir, 'outside.csv'), 'a,b\n1,2\n')
  try {
    symlinkSync(join(outsideDir, 'outside.csv'), join(workspaceRoot, 'escape.csv'))
  } catch {
    /* 某些平台无符号链接权限 / ignore symlink failures */
  }

  const xlsx = buildXlsxBuffer([
    {
      name: 'cities',
      rows: [
        ['id', 'city', 'lon', 'lat'],
        [1, '北京', 116.4074, 39.9042],
        [2, '上海', 121.4737, 31.2304],
      ],
    },
    {
      name: 'summary',
      rows: [
        ['region', 'total'],
        ['north', 12],
        ['south', 30],
      ],
    },
  ])
  writeFileSync(join(workspaceRoot, 'workbook.xlsx'), xlsx)

  // 创建真实 DuckDB 文件（两张表） / Create real DuckDB file with two tables
  const duckPath = join(workspaceRoot, 'cities.duckdb')
  const db = await DuckDBInstance.create(duckPath)
  const conn = await db.connect()
  await conn.run('CREATE TABLE cities (id INTEGER, name VARCHAR, lon DOUBLE, lat DOUBLE)')
  await conn.run("INSERT INTO cities VALUES (1, 'Beijing', 116.4074, 39.9042), (2, 'Shanghai', 121.4737, 31.2304)")
  await conn.run('CREATE TABLE meta_only (k VARCHAR, v VARCHAR)')
  await conn.run("INSERT INTO meta_only VALUES ('ver', '1')")
  conn.closeSync()
  db.closeSync()

  engine = new DuckDbEngine({ maxTotalRows: 1000 })
})

after(async () => {
  await engine.close()
  rmSync(baseDir, { recursive: true, force: true })
})

function makeManager(extra = {}) {
  return createSqlStudioManager({
    engine,
    stateFor: () => ({ layers: [] }),
    sessionWorkDir: async () => ({ dir: workspaceRoot, source: 'default-directory' }),
    tmpRoot,
    ...extra,
  })
}

test('工作区文件浏览：目录优先排序、隐藏 .dsh / 非法目录 / 越界拒绝', async () => {
  const mgr = makeManager()
  try {
    const root = await mgr.fsList('fs-1', {})
    assert.equal(root.dir, '')
    assert.equal(root.truncated, false)
    const names = root.entries.map((e) => e.name)
    assert.ok(!names.includes('.dsh'), '.dsh 目录不应列出')
    const dirs = root.entries.filter((e) => e.kind === 'dir').map((e) => e.name)
    assert.deepEqual(dirs, ['nested', 'studio-tmp'])
    assert.equal(root.entries[0].kind, 'dir', '目录优先')
    const csv = root.entries.find((e) => e.name === 'points.csv')
    assert.equal(csv.supported, true)
    assert.equal(root.entries.find((e) => e.name === 'legacy.xls').supported, false)
    assert.equal(root.entries.find((e) => e.name === 'notes.txt').supported, false)
    const xlsEntry = root.entries.find((e) => e.name === 'legacy.xls')
    assert.equal(xlsEntry.supported, false)

    const sub = await mgr.fsList('fs-1', { dir: 'nested/deep' })
    assert.equal(sub.dir, 'nested/deep')
    assert.deepEqual(sub.entries.map((e) => e.name), ['inner.csv'])

    await assert.rejects(() => mgr.fsList('fs-1', { dir: '..' }), (e) => e.code === 'PATH_OUTSIDE_WORKSPACE')
    await assert.rejects(() => mgr.fsList('fs-1', { dir: '.dsh/sessions/abc' }), (e) => e.code === 'PATH_OUTSIDE_WORKSPACE')
    await assert.rejects(() => mgr.fsList('fs-1', { dir: 'no-such-dir' }), (e) => e.code === 'PATH_NOT_FOUND')
  } finally {
    await mgr.disposeAll()
  }
})

test('resolveWorkspaceFile：工作区边界、realpath 符号链接逃逸、.dsh、临时目录与普通文件校验', async () => {
  const ok = await resolveWorkspaceFile(workspaceRoot, 'points.csv', { forbiddenRoots: [tmpRoot] })
  assert.equal(ok.ext, '.csv')
  assert.equal(ok.relativePath, 'points.csv')
  const nested = await resolveWorkspaceFile(workspaceRoot, join(workspaceRoot, 'nested', 'deep', 'inner.csv'))
  assert.equal(nested.relativePath, 'nested/deep/inner.csv')

  await assert.rejects(
    () => resolveWorkspaceFile(workspaceRoot, '../outside/outside.csv'),
    (e) => e.code === 'PATH_OUTSIDE_WORKSPACE',
  )
  await assert.rejects(
    () => resolveWorkspaceFile(workspaceRoot, join(outsideDir, 'outside.csv')),
    (e) => e.code === 'PATH_OUTSIDE_WORKSPACE',
  )
  await assert.rejects(
    () => resolveWorkspaceFile(workspaceRoot, '.dsh/sessions/abc/secret.csv'),
    (e) => e.code === 'PATH_OUTSIDE_WORKSPACE',
  )
  await assert.rejects(
    () => resolveWorkspaceFile(workspaceRoot, 'studio-tmp/private.csv', { forbiddenRoots: [tmpRoot] }),
    (e) => e.code === 'PATH_OUTSIDE_WORKSPACE',
  )
  await assert.rejects(
    () => resolveWorkspaceFile(workspaceRoot, 'missing.csv'),
    (e) => e.code === 'FILE_NOT_FOUND',
  )
  await assert.rejects(
    () => resolveWorkspaceFile(workspaceRoot, 'nested'),
    (e) => e.code === 'NOT_A_FILE',
  )
  await assert.rejects(
    () => resolveWorkspaceFile(workspaceRoot, 'points.csv\u0000evil'),
    (e) => e.code === 'INVALID_PATH' || e.code === 'FILE_NOT_FOUND',
  )
  try {
    await assert.rejects(
      () => resolveWorkspaceFile(workspaceRoot, 'escape.csv'),
      (e) => e.code === 'PATH_OUTSIDE_WORKSPACE',
    )
  } catch (err) {
    if (err?.code !== 'ERR_ASSERTION' || !String(err.message).includes('escape.csv')) throw err
  }
})

test('外部表格挂载：CSV/TSV/JSON/NDJSON 列与空间识别、查询、刷新、移除，且不改动原文件', async () => {
  const mgr = makeManager()
  try {
    const before = readFileSync(join(workspaceRoot, 'points.csv'), 'utf8')
    const csvRes = await mgr.mountsAdd('mount-csv', { path: 'points.csv' })
    assert.equal(csvRes.mounts.length, 1)
    const csvItem = csvRes.mounts[0]
    assert.equal(csvItem.source, 'external')
    assert.equal(csvItem.fileKind, 'csv')
    assert.equal(csvItem.sqlName, 'points')
    assert.equal(csvItem.filePath, 'points.csv')
    assert.equal(csvItem.spatial, true, 'lon/lat 列应识别为空间表')
    assert.equal(csvItem.columns.find((c) => c.name === 'lon').role, 'lon')
    assert.equal(csvItem.columns.find((c) => c.name === 'lat').role, 'lat')
    assert.ok(csvItem.mountRef.includes('points'))
    assert.equal(csvItem.id, 'm1')

    const r = await mgr.query('mount-csv', { sql: 'SELECT id, name FROM points ORDER BY id' })
    assert.equal(r.rowCount, 3)
    assert.equal(r.rows[0][1], '北京')

    const cat = await mgr.catalog('mount-csv')
    assert.equal(cat.external.length, 1)
    assert.equal(cat.external[0].id, csvItem.id)

    // TSV / JSON / NDJSON / JSONL
    const tsv = await mgr.mountsAdd('mount-csv', { path: 'table.tsv' })
    assert.equal(tsv.mounts[0].sqlName, 'table')
    const qTsv = await mgr.query('mount-csv', { sql: 'SELECT sum(value) AS s FROM "table"' })
    assert.equal(String(qTsv.rows[0][0]), '30')

    const json = await mgr.mountsAdd('mount-csv', { path: 'objects.json' })
    assert.equal(json.mounts[0].fileKind, 'json')
    const qJson = await mgr.query('mount-csv', { sql: `SELECT COUNT(*) AS c FROM ${json.mounts[0].sqlName}` })
    assert.equal(Number(qJson.rows[0][0]), 2)

    const nd = await mgr.mountsAdd('mount-csv', { path: 'lines.ndjson' })
    assert.equal(nd.mounts[0].fileKind, 'ndjson')
    const qNd = await mgr.query('mount-csv', { sql: `SELECT COUNT(*) AS c FROM ${nd.mounts[0].sqlName}` })
    assert.equal(Number(qNd.rows[0][0]), 3)

    const jl = await mgr.mountsAdd('mount-csv', { path: 'rows.jsonl' })
    assert.equal(jl.mounts[0].sqlName, 'rows')
    const qJl = await mgr.query('mount-csv', { sql: 'SELECT COUNT(*) AS c FROM rows' })
    assert.equal(Number(qJl.rows[0][0]), 3)

    // 不同文件同名时自动分配不冲突的 sqlName
    assert.notEqual(jl.mounts[0].sqlName, nd.mounts[0].sqlName)

    // 刷新：文件新增行后重新加载元数据 / Refresh picks up appended rows
    writeFileSync(join(workspaceRoot, 'points.csv'), CSV_TEXT + '4,深圳,114.0579,22.5431,95\n')
    const refreshed = await mgr.mountsRefresh('mount-csv', csvItem.id)
    assert.ok(refreshed.mount.sqlName)
    const r2 = await mgr.query('mount-csv', { sql: `SELECT COUNT(*) AS c FROM ${refreshed.mount.sqlName}` })
    assert.equal(Number(r2.rows[0][0]), 4)
    writeFileSync(join(workspaceRoot, 'points.csv'), before)

    // 移除后不可查询
    await mgr.mountsRemove('mount-csv', refreshed.mount.id)
    await assert.rejects(
      () => mgr.query('mount-csv', { sql: `SELECT COUNT(*) FROM ${refreshed.mount.sqlName}` }),
      (e) => e.code === 'TABLE_NOT_ALLOWED' || e.code === 'SQL_PARSE_ERROR' || e.code === 'SQL_REJECTED',
    )
    await assert.rejects(() => mgr.mountsRemove('mount-csv', 'm999'), (e) => e.code === 'MOUNT_NOT_FOUND')
    await assert.rejects(() => mgr.mountsRefresh('mount-csv', 'm999'), (e) => e.code === 'MOUNT_NOT_FOUND')

    // 原文件未被修改 / Original files untouched
    assert.equal(readFileSync(join(workspaceRoot, 'points.csv'), 'utf8'), before)
    assert.ok(readFileSync(join(workspaceRoot, 'table.tsv'), 'utf8').startsWith('id\tname'))
  } finally {
    await mgr.disposeAll()
  }
})

test('Excel 挂载：多工作表 xlsx 可指定 sheet、缺失工作表报错；.xls / OLE2 魔数明确拒绝并引导另存', async () => {
  const mgr = makeManager()
  try {
    const first = await mgr.mountsAdd('mount-xlsx', { path: 'workbook.xlsx' })
    const item1 = first.mounts[0]
    assert.equal(item1.fileKind, 'xlsx')
    assert.equal(item1.sheet, 'cities')
    assert.ok(item1.name.includes('cities'))
    assert.equal(item1.rowCount, 2)
    assert.equal(item1.columns.find((c) => c.name === 'lon').role, 'lon')
    assert.equal(item1.spatial, true)
    const q1 = await mgr.query('mount-xlsx', { sql: `SELECT city FROM ${item1.sqlName} ORDER BY id` })
    assert.deepEqual(q1.rows.map((r) => r[0]), ['北京', '上海'])

    const second = await mgr.mountsAdd('mount-xlsx', { path: 'workbook.xlsx', sheet: 'summary' })
    const item2 = second.mounts[0]
    assert.equal(item2.sheet, 'summary')
    assert.equal(item2.rowCount, 2)
    const q2 = await mgr.query('mount-xlsx', { sql: `SELECT sum(total) AS s FROM ${item2.sqlName}` })
    assert.equal(Number(q2.rows[0][0]), 42)

    // 刷新 xlsx（重新读写并保持工作表）
    const refreshed = await mgr.mountsRefresh('mount-xlsx', item2.id)
    assert.equal(refreshed.mount.sheet, 'summary')
    assert.equal(refreshed.mount.rowCount, 2)

    await assert.rejects(
      () => mgr.mountsAdd('mount-xlsx', { path: 'workbook.xlsx', sheet: 'no-such-sheet' }),
      (e) => e.code === 'SHEET_NOT_FOUND',
    )

    await assert.rejects(
      () => mgr.mountsAdd('mount-xlsx', { path: 'legacy.xls' }),
      (e) => e.code === 'XLS_LEGACY_UNSUPPORTED' && e.message === XLS_LEGACY_MESSAGE && /\.xlsx/.test(e.message) && /\.csv/.test(e.message),
    )
    await assert.rejects(
      () => mgr.mountsAdd('mount-xlsx', { path: 'disguised.xlsx' }),
      (e) => e.code === 'XLS_LEGACY_UNSUPPORTED' && /\.xlsx/.test(e.message),
    )
  } finally {
    await mgr.disposeAll()
  }
})

test('挂载安全：不支持的扩展名、工作区逃逸、符号链接逃逸、.dsh 与临时目录全部拒绝', async () => {
  const mgr = makeManager()
  try {
    await assert.rejects(
      () => mgr.mountsAdd('mount-sec', { path: 'notes.txt' }),
      (e) => e.code === 'UNSUPPORTED_FILE_TYPE',
    )
    await assert.rejects(
      () => mgr.mountsAdd('mount-sec', { path: '../outside/outside.csv' }),
      (e) => e.code === 'PATH_OUTSIDE_WORKSPACE',
    )
    await assert.rejects(
      () => mgr.mountsAdd('mount-sec', { path: join(outsideDir, 'outside.csv') }),
      (e) => e.code === 'PATH_OUTSIDE_WORKSPACE',
    )
    await assert.rejects(
      () => mgr.mountsAdd('mount-sec', { path: '.dsh/sessions/abc/secret.csv' }),
      (e) => e.code === 'PATH_OUTSIDE_WORKSPACE',
    )
    await assert.rejects(
      () => mgr.mountsAdd('mount-sec', { path: 'studio-tmp/private.csv' }),
      (e) => e.code === 'PATH_OUTSIDE_WORKSPACE',
    )
    await assert.rejects(
      () => mgr.mountsAdd('mount-sec', { path: 'missing.csv' }),
      (e) => e.code === 'FILE_NOT_FOUND',
    )
    await assert.rejects(
      () => mgr.mountsAdd('mount-sec', { path: '' }),
      (e) => e.code === 'FILE_NOT_FOUND',
    )
    try {
      await mgr.mountsAdd('mount-sec', { path: 'escape.csv' })
      // 若平台不支持 symlink 可能失败，此处不应到 / Should not happen when symlink exists
      assert.fail('符号链接逃逸应被拒绝')
    } catch (err) {
      assert.ok(err.code === 'PATH_OUTSIDE_WORKSPACE' || err.code === 'FILE_NOT_FOUND', `unexpected code ${err.code}`)
    }
    // 没有任何挂载被建立
    const cat = await mgr.catalog('mount-sec')
    assert.equal(cat.external.length, 0)
  } finally {
    await mgr.disposeAll()
  }
})

test('DuckDB 只读 ATTACH：共享别名 ext_<hash> 引用计数、移除/销毁按引用归零 DETACH、多表挂载', async () => {
  const mgr = makeManager()
  const duckPath = realpathSync(join(workspaceRoot, 'cities.duckdb'))
  try {
    const resA = await mgr.mountsAdd('attach-a', { path: 'cities.duckdb' })
    assert.equal(resA.mounts.length, 2, '多表 DuckDB 文件应生成两个挂载项')
    const kinds = resA.mounts.map((m) => m.fileKind)
    assert.deepEqual(kinds, ['duckdb-table', 'duckdb-table'])
    const expectedAlias = attachAliasFor(duckPath, 0)
    assert.match(expectedAlias, /^ext_[0-9a-f]{8}$/)
    for (const m of resA.mounts) assert.equal(m.duckdbSourceId, expectedAlias)
    assert.ok(resA.mounts.some((m) => m.duckdbTable === 'cities'))
    assert.ok(resA.mounts.some((m) => m.duckdbTable === 'meta_only'))

    const citiesMount = resA.mounts.find((m) => m.duckdbTable === 'cities')
    const qa = await mgr.query('attach-a', { sql: `SELECT COUNT(*) AS c FROM ${citiesMount.sqlName}` })
    assert.equal(Number(qa.rows[0][0]), 2)

    let snap = getAttachRegistrySnapshot(engine)
    assert.equal(snap.length, 1)
    assert.equal(snap[0].alias, expectedAlias)
    assert.deepEqual(snap[0].refs, ['attach-a'])

    // 第二个会话挂载同一文件：共享同一 ATTACH 别名与引用计数
    const resB = await mgr.mountsAdd('attach-b', { path: 'cities.duckdb' })
    assert.equal(resB.mounts.length, 2)
    for (const m of resB.mounts) assert.equal(m.duckdbSourceId, expectedAlias)
    snap = getAttachRegistrySnapshot(engine)
    assert.equal(snap.length, 1)
    assert.deepEqual([...snap[0].refs].sort(), ['attach-a', 'attach-b'])

    const citiesB = resB.mounts.find((m) => m.duckdbTable === 'cities')
    const qb = await mgr.query('attach-b', { sql: `SELECT name FROM ${citiesB.sqlName} ORDER BY id` })
    assert.deepEqual(qb.rows.map((r) => r[0]), ['Beijing', 'Shanghai'])

    // 移除 A 的第一个挂载：A 仍引用别名 → 不 DETACH
    await mgr.mountsRemove('attach-a', citiesMount.id)
    snap = getAttachRegistrySnapshot(engine)
    assert.deepEqual([...snap[0].refs].sort(), ['attach-a', 'attach-b'])

    // 移除 A 的剩余挂载：引用计数减到 B → 仍不 DETACH，B 可查询
    const metaA = resA.mounts.find((m) => m.duckdbTable === 'meta_only')
    await mgr.mountsRemove('attach-a', metaA.id)
    snap = getAttachRegistrySnapshot(engine)
    assert.equal(snap.length, 1)
    assert.deepEqual(snap[0].refs, ['attach-b'])
    const qb2 = await mgr.query('attach-b', { sql: `SELECT COUNT(*) AS c FROM ${citiesB.sqlName}` })
    assert.equal(Number(qb2.rows[0][0]), 2)

    // 移除 B 的全部挂载 → 引用归零 → DETACH，注册表清空
    for (const m of resB.mounts) await mgr.mountsRemove('attach-b', m.id)
    snap = getAttachRegistrySnapshot(engine)
    assert.equal(snap.length, 0)
    const sessB = mgr.peekSession('attach-b')
    const dbs = await sessB.conn.queryInternal('SELECT database_name FROM duckdb_databases()')
    assert.ok(!dbs.rows.some((r) => String(r[0] ?? '').startsWith('ext_')), 'DETACH 后不应残留 ext_* 别名')

    // 销毁会话释放全部挂载与 ATTACH 引用
    const resC = await mgr.mountsAdd('attach-c', { path: 'cities.duckdb' })
    assert.equal(getAttachRegistrySnapshot(engine)[0].refs.length, 1)
    assert.ok(resC.mounts.length === 2)
    await mgr.disposeSession('attach-c')
    assert.equal(getAttachRegistrySnapshot(engine).length, 0)
  } finally {
    await mgr.disposeAll()
  }
})

test('ext_* 隐藏别名隔离：SQL Console 守卫与 postgis.validateSql 均拒绝访问', async () => {
  const mgr = makeManager()
  try {
    await mgr.mountsAdd('ext-guard', { path: 'cities.duckdb' })
    const alias = attachAliasFor(realpathSync(join(workspaceRoot, 'cities.duckdb')), 0)
    await assert.rejects(
      () => mgr.query('ext-guard', { sql: `SELECT * FROM ${alias}.main.cities` }),
      (e) => e.code === 'TABLE_NOT_ALLOWED' || e.code === 'SQL_REJECTED' || e.code === 'SQL_PARSE_ERROR',
    )
    await assert.rejects(
      () => mgr.query('ext-guard', { sql: `SELECT * FROM "${alias}".main.cities` }),
      (e) => e.code === 'TABLE_NOT_ALLOWED' || e.code === 'SQL_REJECTED' || e.code === 'SQL_PARSE_ERROR',
    )
    await assert.rejects(
      () => mgr.query('ext-guard', { sql: 'SHOW TABLES FROM ext_abcd1234' }),
      (e) => e.code === 'SHOW_NOT_ALLOWED' || e.code === 'SQL_REJECTED' || e.code === 'SQL_PARSE_ERROR' || e.code === 'TABLE_NOT_ALLOWED',
    )

    assert.throws(() => validateSql(`SELECT * FROM ${alias}.main.cities`), /隐藏的外部数据库对象|ext_/)
    assert.throws(() => validateSql('SELECT * FROM "ext_deadbeef".t'), /隐藏的外部数据库对象|ext_/)
    // 普通表名包含 ext_ 但没有 dot 限定不应误伤
    assert.doesNotThrow(() => validateSql('SELECT * FROM ext_ok_table'))
  } finally {
    await mgr.disposeAll()
  }
})
