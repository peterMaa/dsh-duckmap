import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DuckDbEngine } from '../lib/duckdb/engine.js'
import { createSqlStudioManager } from '../lib/sql-studio/manager.js'
import { normalizeDuckCell, SessionConn } from '../lib/sql-studio/session-conn.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let tmpRoot
let engine

before(async () => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'studio-session-test-'))
  engine = new DuckDbEngine({ maxTotalRows: 1000 })
})

after(async () => {
  await engine.close()
  rmSync(tmpRoot, { recursive: true, force: true })
})

function makeManager(extra = {}) {
  return createSqlStudioManager({
    engine,
    stateFor: () => ({ layers: [] }),
    sessionWorkDir: async () => undefined,
    tmpRoot,
    ...extra,
  })
}

test('normalizeDuckCell：BigInt / Date / Blob / 数组与嵌套对象归一化', () => {
  assert.equal(normalizeDuckCell(9007199254740993n), '9007199254740993')
  assert.equal(normalizeDuckCell(-42n), '-42')
  const d = new Date('2024-01-02T03:04:05.000Z')
  assert.equal(normalizeDuckCell(d), '2024-01-02T03:04:05.000Z')
  const blob = normalizeDuckCell(new Uint8Array([0xde, 0xad, 0xbe, 0xef]))
  assert.equal(typeof blob, 'string')
  assert.ok(blob.startsWith('\\xdeadbeef'))
  const bigBlob = normalizeDuckCell(new Uint8Array(200).fill(0xab))
  assert.match(bigBlob, /…\(200 bytes\)$/)
  assert.deepEqual(normalizeDuckCell([1n, { a: 2n, b: [new Date('2020-01-01T00:00:00.000Z')] }]), [
    '1',
    { a: '2', b: ['2020-01-01T00:00:00.000Z'] },
  ])
  assert.equal(normalizeDuckCell(null), null)
  assert.equal(normalizeDuckCell(Number.NaN) !== undefined, true)
})

test('查询：基础类型、BigInt/日期、GEOMETRY→GeoJSON 包装、行截断与列元数据', async () => {
  const mgr = makeManager()
  try {
    const r = await mgr.query('q-basic', {
      sql: "SELECT 1 AS a, 'x' AS b, 9007199254740993::BIGINT AS big, TIMESTAMP '2024-01-01 00:00:00' AS ts, [1,2] AS arr, NULL AS n",
    })
    assert.equal(r.rowCount, 1)
    assert.deepEqual(r.rows[0], [1, 'x', '9007199254740993', '2024-01-01T00:00:00.000Z', [1, 2], null])
    assert.equal(r.columns.find((c) => c.name === 'a').isNumeric, true)
    assert.equal(r.columns.find((c) => c.name === 'b').isNumeric, false)
    assert.equal(r.truncated, false)
    assert.equal(r.apiVersion, 1)
    assert.ok(typeof r.queryId === 'string' && r.queryId.length > 0)
    assert.ok(r.elapsedMs >= 0)

    const trunc = await mgr.query('q-basic', { sql: 'SELECT * FROM range(100) t(i)', maxRows: 10 })
    assert.equal(trunc.rowCount, 10)
    assert.equal(trunc.truncated, true)
    assert.equal(trunc.truncatedReason, 'maxRows')
    assert.ok(trunc.rows.length === 10 && String(trunc.rows[9][0]) === '9')

    const geom = await mgr.query('q-basic', { sql: 'SELECT ST_Point(116.4, 39.9) AS geom, 7 AS id' })
    assert.equal(geom.columns[0].isGeometry, true)
    assert.equal(geom.columns[1].isGeometry, false)
    const gj = JSON.parse(geom.rows[0][0])
    assert.equal(gj.type, 'Point')
    assert.deepEqual(gj.coordinates.slice(0, 2), [116.4, 39.9])
    assert.ok(geom.warnings.some((w) => /GEOMETRY/.test(w)))

    const prof = await mgr.profile('q-basic', { target: { kind: 'sql', sql: 'SELECT 1 AS a UNION ALL SELECT 2 UNION ALL SELECT NULL' } })
    assert.equal(prof.columns.length, 1)
    const col = prof.columns[0]
    assert.equal(col.columnName, 'a')
    for (const key of ['columnType', 'nullPercentage', 'approxUnique', 'min', 'max', 'avg', 'std', 'q25', 'q50', 'q75', 'count']) {
      assert.ok(key in col, `profile column missing ${key}`)
    }
    assert.ok(Number(col.count) === 3)
  } finally {
    await mgr.disposeAll()
  }
})

test('字节预算截断：resultMaxBytes 触发 byteLimit 并保留已读取行', async () => {
  const mgr = makeManager({ resultMaxBytes: 4096 })
  try {
    const r = await mgr.query('q-bytes', { sql: "SELECT i, repeat('x', 400) AS s FROM range(100) t(i)", maxRows: 100 })
    assert.equal(r.truncated, true)
    assert.equal(r.truncatedReason, 'byteLimit')
    assert.ok(r.rowCount > 0 && r.rowCount < 100, `rowCount=${r.rowCount}`)
    const bytes = Buffer.byteLength(JSON.stringify(r.rows), 'utf8')
    assert.ok(bytes <= 4096, `bytes=${bytes}`)
    assert.ok(r.warnings.some((w) => /字节|48MB/.test(w)))
  } finally {
    await mgr.disposeAll()
  }
})

test('会话隔离：不同会话的 TEMP 对象互不可见；销毁会话释放连接与临时目录', async () => {
  const mgr = makeManager()
  try {
    const a = await mgr.getOrCreateSession('iso-a')
    const b = await mgr.getOrCreateSession('iso-b')
    assert.notEqual(a, b)
    await a.conn.execInternal('CREATE TEMP TABLE iso_secret AS SELECT 123 AS v')
    const seen = await a.conn.queryInternal('SELECT v FROM iso_secret')
    assert.equal(seen.rows[0][0], 123)
    let leaked = false
    try {
      await b.conn.queryInternal('SELECT v FROM iso_secret')
    } catch {
      leaked = true
    }
    assert.equal(leaked, true, 'TEMP 表不应跨会话可见')
    // 引擎 base 连接（若有）同样不可见；至少 B 连接仍可正常工作
    const okB = await b.conn.queryInternal('SELECT 7 AS v')
    assert.equal(okB.rows[0][0], 7)
    await mgr.disposeSession('iso-a')
    assert.equal(mgr.peekSession('iso-a'), undefined)
    assert.equal(mgr.peekSession('iso-b') !== undefined, true)
    assert.equal(a.disposed, true)
    await mgr.disposeSession('iso-a')
  } finally {
    await mgr.disposeAll()
  }
})

test('FIFO 队列：runExclusive 严格串行；并发用户查询返回 QUERY_RUNNING（连接层）', async () => {
  const connRaw = await engine.connect()
  const conn = new SessionConn(connRaw)
  try {
    const order = []
    const p1 = conn.runExclusive(async () => {
      order.push('a1')
      await sleep(30)
      order.push('a2')
    })
    const p2 = conn.runExclusive(async () => {
      order.push('b1')
    })
    await Promise.all([p1, p2])
    assert.deepEqual(order, ['a1', 'a2', 'b1'])

    const heavy = conn.executeUserQuery('SELECT sum(sqrt(i::DOUBLE)) FROM range(2000000000) t(i)', {
      queryId: 'heavy-1',
      statementKind: 'select',
      maxRows: 10,
      maxBytes: 1024 * 1024,
      timeoutMs: 5000,
    })
    heavy.catch(() => {})
    await sleep(20)
    await assert.rejects(
      () => conn.executeUserQuery('SELECT 1', { queryId: 'second', statementKind: 'select', maxRows: 10, maxBytes: 1024, timeoutMs: 1000 }),
      (e) => e.code === 'QUERY_RUNNING' && e.status === 409,
    )
    assert.equal(conn.isQueryRunning(), true)
    assert.equal(conn.runningQueryId(), 'heavy-1')
    assert.equal(conn.cancel('heavy-1'), true)
    await assert.rejects(() => heavy, (e) => e.code === 'QUERY_CANCELLED' && e.status === 499)
    assert.equal(conn.isQueryRunning(), false)
    // 连接可复用
    const after = await conn.executeUserQuery('SELECT 99 AS v', {
      queryId: 'after', statementKind: 'select', maxRows: 10, maxBytes: 1024, timeoutMs: 2000,
    })
    assert.equal(after.rows[0][0], 99)
  } finally {
    conn.close()
  }
})

test('取消与超时：manager.cancel 中断运行中查询（499）且连接复用；conn 超时 504；未知 queryId 404', async () => {
  const mgr = makeManager({ queryTimeoutMs: 20000 })
  const connRaw = await engine.connect()
  const conn = new SessionConn(connRaw)
  try {
    await assert.rejects(
      () => mgr.cancel('no-such-session', 'x'),
      (e) => e.code === 'QUERY_NOT_FOUND' && e.status === 404,
    )
    const p = mgr.query('q-cancel', { sql: 'SELECT sum(sqrt(i::DOUBLE)) FROM range(2000000000) t(i)', maxRows: 10 })
    p.catch(() => {})
    let qid = null
    for (let i = 0; i < 200; i++) {
      const st = await mgr.status('q-cancel')
      if (st.queryRunning && st.queryId) {
        qid = st.queryId
        break
      }
      await sleep(10)
    }
    assert.ok(qid, '应能通过 status 获取运行中的 queryId')
    const c = await mgr.cancel('q-cancel', qid)
    assert.equal(c.cancelled, true)
    await assert.rejects(() => p, (e) => e.code === 'QUERY_CANCELLED' && e.status === 499)
    await assert.rejects(() => mgr.cancel('q-cancel', 'wrong-id'), (e) => e.code === 'QUERY_NOT_FOUND' && e.status === 404)
    const ok = await mgr.query('q-cancel', { sql: 'SELECT 42 AS v' })
    assert.equal(ok.rows[0][0], 42)

    // SessionConn 级短超时 → QUERY_TIMEOUT 504，之后连接可复用
    await assert.rejects(
      () => conn.executeUserQuery('SELECT sum(sqrt(i::DOUBLE)) FROM range(2000000000) t(i)', {
        queryId: 'timeout-1', statementKind: 'select', maxRows: 10, maxBytes: 1024 * 1024, timeoutMs: 250,
      }),
      (e) => e.code === 'QUERY_TIMEOUT' && e.status === 504,
    )
    const after = await conn.executeUserQuery('SELECT 5 AS v', {
      queryId: 'after-timeout', statementKind: 'select', maxRows: 10, maxBytes: 1024, timeoutMs: 2000,
    })
    assert.equal(after.rows[0][0], 5)
  } finally {
    conn.close()
    await mgr.disposeAll()
  }
})

test('pinTable / unpinTable / unpinOwner：被 pin 的表豁免 LRU 驱逐', async () => {
  const eng = new DuckDbEngine({ maxTotalRows: 3 })
  const dir = mkdtempSync(join(tmpdir(), 'studio-pin-test-'))
  const csv = (name, n) => {
    const p = join(dir, name)
    writeFileSync(p, 'id\n' + Array.from({ length: n }, (_, i) => i).join('\n') + '\n')
    return p
  }
  try {
    eng.pinTable('ghost', 'sql-studio')
    assert.equal(eng.isPinned('ghost'), true)
    assert.deepEqual(eng.pinnedTableNames(), ['ghost'])
    assert.equal(eng.unpinTable('ghost', 'other'), true)
    assert.equal(eng.unpinTable('ghost', 'sql-studio'), false)
    assert.equal(eng.isPinned('ghost'), false)

    await eng.createTableFromCsv('pinned_tbl', csv('a.csv', 3))
    eng.pinTable('pinned_tbl', 'sess-1')
    assert.equal(eng.isPinned('pinned_tbl'), true)
    // 第二次创建触发 LRU：pinned_tbl 被跳过，新表自身被驱逐
    await eng.createTableFromCsv('other_tbl', csv('b.csv', 3))
    assert.ok(eng.tableNames().includes('pinned_tbl'), `tables=${eng.tableNames()}`)
    assert.ok(!eng.tableNames().includes('other_tbl'), `tables=${eng.tableNames()}`)
    // 解除 pin 后，最久未用的 pinned_tbl 在下次 LRU 时被驱逐
    eng.unpinTable('pinned_tbl', 'sess-1')
    await eng.createTableFromCsv('fresh_tbl', csv('c.csv', 3))
    assert.ok(eng.tableNames().includes('fresh_tbl'))
    assert.ok(!eng.tableNames().includes('pinned_tbl'))

    // unpinOwner 批量解除
    eng.pinTable('x1', 'owner-a')
    eng.pinTable('x2', 'owner-a')
    eng.pinTable('x2', 'owner-b')
    eng.unpinOwner('owner-a')
    assert.equal(eng.isPinned('x1'), false)
    assert.equal(eng.isPinned('x2'), true)
    eng.unpinOwner('owner-b')
    assert.equal(eng.pinnedTableNames().length, 0)
  } finally {
    await eng.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DISPOSE 后会话不可用；status 不隐式建会话说', async () => {
  const mgr = makeManager()
  try {
    const st = await mgr.status('never-created')
    assert.equal(st.queryRunning, false)
    assert.equal(mgr.peekSession('never-created'), undefined)
    const s = await mgr.getOrCreateSession('temp-sess')
    await mgr.disposeSession('temp-sess')
    assert.equal(s.disposed, true)
    // 销毁后再次查询会创建全新会话（不复用旧连接 / TEMP 对象）
    const fresh = await mgr.getOrCreateSession('temp-sess')
    assert.notEqual(fresh, s)
    const res = await mgr.query('temp-sess', { sql: 'SELECT 1 AS v' })
    assert.equal(res.rows[0][0], 1)
  } finally {
    await mgr.disposeAll()
  }
})
