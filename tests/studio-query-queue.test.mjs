// 每会话 FIFO 查询队列（跨 chunk 共享）：串行/并行、owner 取消、409 重试、AbortSignal 与 inspect。 / Per-session FIFO query queue tests.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createStudioQueryQueue,
  StudioCancelledError,
  isStudioCancelledError,
} from '../lib/client/sql-studio/query-queue.js'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

function makeError(status, code, message = code) {
  const e = new Error(message)
  e.status = status
  e.code = code
  return e
}

const okResult = (overrides = {}) => ({
  apiVersion: 1,
  queryId: 'q1',
  statementKind: 'select',
  columns: [],
  rows: [],
  rowCount: 0,
  truncated: false,
  elapsedMs: 1,
  referencedRelations: [],
  ...overrides,
})

test('同一 session 严格串行 FIFO；不同 session 并行不互相阻塞', async () => {
  const started = []
  const gates = {}
  const transport = {
    query: async (sid, body) => {
      const key = `${sid}:${body.sql}`
      started.push(key)
      gates[key] = deferred()
      return gates[key].promise
    },
    cancel: async () => ({ cancelled: true }),
    status: async () => ({ queryRunning: false }),
  }
  const q = createStudioQueryQueue({ transport })
  const p1 = q.run({ sessionId: 's1', owner: 'studio' }, () => transport.query('s1', { sql: 'a' }))
  const p2 = q.run({ sessionId: 's1', owner: 'notebook:1' }, () => transport.query('s1', { sql: 'b' }))
  const p3 = q.run({ sessionId: 's1', owner: 'dash:pane' }, () => transport.query('s1', { sql: 'c' }))
  const pX = q.run({ sessionId: 's2', owner: 'studio' }, () => transport.query('s2', { sql: 'x' }))
  await flush()
  assert.deepEqual(started, ['s1:a', 's2:x'], '仅首个同会话任务与另一会话任务启动')
  assert.equal(q.inspect('s1').active?.owner, 'studio')
  assert.deepEqual(q.inspect('s1').pending.map((x) => x.owner), ['notebook:1', 'dash:pane'])
  assert.equal(q.inspect('s1').active?.state, 'running')
  assert.equal(q.inspect('s1').pending[0].state, 'queued')
  assert.equal(q.inspect('s2').active?.owner, 'studio')

  gates['s1:a'].resolve(okResult({ queryId: 'a' }))
  assert.equal((await p1).queryId, 'a')
  await flush()
  assert.deepEqual(started, ['s1:a', 's2:x', 's1:b'])
  assert.equal(q.inspect('s1').active?.owner, 'notebook:1')
  gates['s1:b'].resolve(okResult({ queryId: 'b' }))
  assert.equal((await p2).queryId, 'b')
  await flush()
  assert.deepEqual(started, ['s1:a', 's2:x', 's1:b', 's1:c'])
  gates['s1:c'].resolve(okResult({ queryId: 'c' }))
  assert.equal((await p3).queryId, 'c')
  gates['s2:x'].resolve(okResult({ queryId: 'x' }))
  assert.equal((await pX).queryId, 'x')
  await flush()
  assert.deepEqual(q.inspect('s1'), { pending: [] })
  assert.deepEqual(q.inspect('s2'), { pending: [] })
})

test('clientQueryId：每次入队唯一、透传 ctx、失败后正常释放并继续下一任务', async () => {
  const ids = []
  let n = 0
  const transport = {
    query: async (_sid, body) => {
      ids.push(body.clientQueryId)
      n += 1
      if (n === 1) throw makeError(500, 'BOOM', 'boom')
      return okResult({ clientQueryId: body.clientQueryId })
    },
    cancel: async () => ({ cancelled: true }),
    status: async () => ({ queryRunning: false }),
  }
  const q = createStudioQueryQueue({ transport })
  const seen = []
  await assert.rejects(
    q.run({ sessionId: 's', owner: 'studio' }, async (ctx) => {
      seen.push(ctx.clientQueryId)
      return transport.query('s', { sql: 'bad', clientQueryId: ctx.clientQueryId })
    }),
    /boom/,
  )
  const res = await q.run({ sessionId: 's', owner: 'studio' }, async (ctx) => {
    seen.push(ctx.clientQueryId)
    return transport.query('s', { sql: 'ok', clientQueryId: ctx.clientQueryId })
  })
  assert.equal(seen.length, 2)
  assert.notEqual(seen[0], seen[1])
  assert.match(seen[0], /^cq_/)
  assert.equal(ids[0], seen[0])
  assert.equal(ids[1], seen[1])
  assert.equal(res.clientQueryId, seen[1])
})

test('409 QUERY_RUNNING 重试语义（显式 transport）', async () => {
  let busyChecks = 0
  const statuses = [{ queryRunning: true }, { queryRunning: false }]
  const attempts = []
  const transport = {
    query: async (_sid, body) => {
      attempts.push(body.clientQueryId)
      if (attempts.length === 1) throw makeError(409, 'QUERY_RUNNING')
      return okResult({ clientQueryId: body.clientQueryId })
    },
    cancel: async () => ({ cancelled: true }),
    status: async () => {
      busyChecks += 1
      return statuses.shift() ?? { queryRunning: false }
    },
  }
  const q = createStudioQueryQueue({
    transport,
    busyRetryLimit: 2,
    busyPollIntervalMs: 1,
    busyTimeoutMs: 1000,
    sleep: async () => {},
  })
  const res = await q.run({ sessionId: 's', owner: 'studio' }, (ctx) =>
    transport.query('s', { sql: 'select 1', clientQueryId: ctx.clientQueryId }))
  assert.equal(attempts.length, 2)
  assert.equal(attempts[0], attempts[1], '409 重试应复用同一 clientQueryId')
  assert.equal(busyChecks, 2)
  assert.equal(res.clientQueryId, attempts[0])
  assert.equal(q.inspect('s').active, undefined)

  // 2) 持续 409 超过重试上限 → QUERY_BUSY，且释放槽位
  let tries = 0
  const q2 = createStudioQueryQueue({
    busyRetryLimit: 2,
    busyPollIntervalMs: 1,
    busyTimeoutMs: 1000,
    sleep: async () => {},
    transport: {
      query: async () => {
        tries += 1
        throw makeError(409, 'QUERY_RUNNING')
      },
      cancel: async () => ({ cancelled: true }),
      status: async () => ({ queryRunning: false }),
    },
  })
  await assert.rejects(
    q2.run({ sessionId: 's2', owner: 'studio' }, (ctx) => Promise.reject(makeError(409, 'QUERY_RUNNING'))),
    (err) => err.code === 'QUERY_BUSY' && err.status === 409,
  )
  assert.equal(tries, 0)
  assert.equal(q2.inspect('s2').active, undefined)

  // 3) 409 后 status 一直忙且超时 → QUERY_BUSY
  let t = 0
  const q3 = createStudioQueryQueue({
    busyTimeoutMs: 50,
    busyPollIntervalMs: 10,
    sleep: async () => { t += 15 },
    now: () => t,
    transport: {
      query: async () => { throw makeError(409, 'QUERY_RUNNING') },
      cancel: async () => ({ cancelled: true }),
      status: async () => ({ queryRunning: true }),
    },
  })
  await assert.rejects(
    q3.run({ sessionId: 's3', owner: 'studio' }, async (ctx) => {
      if (ctx.clientQueryId) throw makeError(409, 'QUERY_RUNNING')
    }),
    (err) => err.code === 'QUERY_BUSY',
  )
})

test('cancelOwner：排队中立即取消且不发请求；在途发 /cancel 并等取消流程完成才释放槽位', async () => {
  const calls = []
  const cancelGate = deferred()
  const gates = {}
  const transport = {
    query: async () => okResult(),
    cancel: async (sid, id) => {
      calls.push({ kind: 'cancel', sid, id })
      return cancelGate.promise
    },
    status: async () => ({ queryRunning: false }),
  }
  const q = createStudioQueryQueue({ transport, cancelPollTimeoutMs: 50, cancelPollIntervalMs: 5, sleep: async () => {} })
  const makeTask = (sql) => async (ctx) => {
    calls.push({ kind: 'query', sid: 's', id: ctx.clientQueryId, sql })
    const gate = deferred()
    gates[sql] = gate
    ctx.signal.addEventListener('abort', () => gate.reject(new StudioCancelledError('aborted')), { once: true })
    return gate.promise
  }
  const p1 = q.run({ sessionId: 's', owner: 'studio' }, makeTask('a'))
  const p2 = q.run({ sessionId: 's', owner: 'notebook:1' }, makeTask('b'))
  const p3 = q.run({ sessionId: 's', owner: 'dashboard:2' }, makeTask('c'))
  await flush()
  assert.equal(calls.filter((c) => c.kind === 'query').length, 1)

  // 取消排队中的 notebook：不发任何请求
  const beforeCancelCount = calls.length
  q.cancelOwner('notebook:1')
  await assert.rejects(p2, (err) => isStudioCancelledError(err) && err.owner === 'notebook:1')
  assert.equal(calls.length, beforeCancelCount, '排队中取消不应发起 cancel 请求')

  // 取消在途 studio
  const activeId = calls.find((c) => c.kind === 'query').id
  q.cancelOwner('studio')
  await assert.rejects(p1, (err) => isStudioCancelledError(err) && err.owner === 'studio')
  await flush()
  assert.ok(calls.some((c) => c.kind === 'cancel' && c.id === activeId), '在途应发送 /cancel 使用 clientQueryId')
  // cancel 未 resolve 前槽位仍占用，p3 不应启动
  assert.equal(calls.filter((c) => c.kind === 'query' && c.sql === 'c').length, 0)
  cancelGate.resolve({ cancelled: true })
  for (let i = 0; i < 5; i++) await flush()
  assert.equal(calls.filter((c) => c.kind === 'query' && c.sql === 'c').length, 1, '取消流程结束后下一个任务启动')
  gates.c.resolve(okResult({ queryId: 'c' }))
  assert.equal((await p3).queryId, 'c')
})

test('cancel 返回 cancelled:false/404 时短轮询 /status 并用 status.clientQueryId 匹配重试', async () => {
  const cancels = []
  let statusCalls = 0
  const q = createStudioQueryQueue({
    cancelPollIntervalMs: 1,
    cancelPollTimeoutMs: 200,
    sleep: async () => {},
    transport: {
      query: async () => new Promise(() => {}),
      cancel: async (_sid, id) => {
        cancels.push(id)
        if (cancels.length === 1) return { cancelled: false }
        return { cancelled: true }
      },
      status: async () => {
        statusCalls += 1
        return { queryRunning: true, clientQueryId: cancels[0] }
      },
    },
  })
  const p = q.run({ sessionId: 's', owner: 'studio' }, (ctx) => {
    // 存下 ctx.clientQueryId 供匹配
    assert.ok(ctx.clientQueryId)
    return new Promise(() => {})
  })
  await flush()
  q.cancelOwner('studio')
  await assert.rejects(p, (err) => isStudioCancelledError(err))
  // 等待取消流程重试完成
  for (let i = 0; i < 10; i++) await flush()
  assert.equal(cancels.length, 2)
  assert.ok(statusCalls >= 1)
  assert.equal(q.inspect('s').active, undefined)
})

test('外部 AbortSignal 与已取消信号；取消只影响指定 owner；错误传播不阻塞后续', async () => {
  // 已中止信号直接拒绝
  const ac0 = new AbortController()
  ac0.abort()
  const q0 = createStudioQueryQueue({ transport: { query: async () => okResult(), cancel: async () => ({ cancelled: true }), status: async () => ({ queryRunning: false }) } })
  await assert.rejects(q0.run({ sessionId: 's', signal: ac0.signal }, async () => 'never'), (e) => isStudioCancelledError(e))

  const order = []
  const ac = new AbortController()
  const q = createStudioQueryQueue({
    cancelPollTimeoutMs: 10,
    cancelPollIntervalMs: 1,
    sleep: async () => {},
    transport: {
      query: async (_sid, body) => {
        order.push(body.sql)
        if (body.sql === 'fail') throw makeError(400, 'SQL_REJECTED', 'bad sql')
        if (body.sql === 'abort') {
          await new Promise((_, rej) => {
            if (ac.signal.aborted) rej(makeError(499, 'QUERY_CANCELLED'))
            else ac.signal.addEventListener('abort', () => rej(makeError(499, 'QUERY_CANCELLED')), { once: true })
          })
        }
        return okResult({ queryId: body.sql })
      },
      cancel: async () => ({ cancelled: true }),
      status: async () => ({ queryRunning: false }),
    },
  })
  const pAbort = q.run({ sessionId: 's', owner: 'caller-q', signal: ac.signal }, (ctx) => qTransportCall(ctx, 'abort', order))
  const pFail = q.run({ sessionId: 's', owner: 'studio' }, () => { order.push('fail'); return Promise.reject(makeError(400, 'SQL_REJECTED', 'bad sql')) })
  const pOk = q.run({ sessionId: 's', owner: 'studio' }, (ctx) => qTransportCall(ctx, 'ok', order))
  const pAbortCheck = assert.rejects(pAbort, (e) => isStudioCancelledError(e))
  const pFailCheck = assert.rejects(pFail, (e) => !isStudioCancelledError(e) && e.code === 'SQL_REJECTED' && e.message === 'bad sql')
  await flush()
  assert.deepEqual(order, ['abort'])
  ac.abort()
  await pAbortCheck
  await flush()
  await pFailCheck
  assert.equal((await pOk).queryId, 'ok')
  assert.deepEqual(order, ['abort', 'fail', 'ok'])
  assert.ok(new StudioCancelledError('x').cancelled === true)
})

function qTransportCall(ctx, sql, order) {
  order.push(sql)
  if (sql === 'abort') {
    return new Promise((_, rej) => {
      ctx.signal.addEventListener('abort', () => rej(new StudioCancelledError('aborted', ctx.clientQueryId)), { once: true })
    })
  }
  return Promise.resolve(okResult({ queryId: sql }))
}
