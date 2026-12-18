import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerChunk, isChunkLoaded, asyncRegistry } from '../lib/client/chunk-loader.js'

test('registerChunk / isChunkLoaded / asyncRegistry 共享 window 级单例 / registerChunk / isChunkLoaded / asyncRegistry share window-level singleton', () => {
  // 隔离：记录/清理 globalThis.__dshWebgisAsync（chunk-loader 的窗口级单例键）。 / Isolation: save/clean globalThis.__dshWebgisAsync (chunk-loader window-level singleton key).
  const g = globalThis
  const before = g.__dshWebgisAsync
  delete g.__dshWebgisAsync
  try {
    assert.equal(isChunkLoaded('none'), false, '未注册应为 false')
    registerChunk('a', { x: 1 })
    assert.equal(isChunkLoaded('a'), true, '注册后应可见')
    assert.equal(asyncRegistry()._m['a']?.x, 1, 'registerChunk 写入同一注册表')
    // 幂等：同名覆盖（ensure 判重依赖的是 _m 已存在即秒回）。 / Idempotent: same name overwrites (ensure dedupe relies on returning immediately when _m entry exists).
    registerChunk('a', { x: 2 })
    assert.equal(asyncRegistry()._m['a']?.x, 2, '同名覆盖')
  } finally {
    if (before === undefined) delete g.__dshWebgisAsync
    else g.__dshWebgisAsync = before
  }
})

test('ensure：dash / sqlstudio 懒 chunk 映射文件名、loader require 通道缓存与失败可重试 / ensure maps dash & sqlstudio chunk files, caches loader require hits, and retries after failure', async () => {
  const g = globalThis
  const before = g.__dshWebgisAsync
  const beforeDoc = g.document
  delete g.__dshWebgisAsync
  const { ensure } = await import('../lib/client/chunk-loader.js')
  try {
    // 1) loader require 通道：resolve dsh-duckmap/dash → 缓存后二次 ensure 秒回且不再调用 _r
    const reqIds = []
    const fakeDash = { DashPane: () => null }
    g.__dshWebgisAsync = {
      _m: {},
      _p: {},
      _r: (id) => {
        reqIds.push(id)
        if (id === 'dsh-duckmap/dash') return fakeDash
        throw new Error('not registered')
      },
    }
    const first = await ensure('dash')
    assert.equal(first, fakeDash)
    const second = await ensure('dash')
    assert.equal(second, fakeDash)
    assert.deepEqual(reqIds, ['dsh-duckmap/dash'], 'loader require 命中后应缓存，二次 ensure 不再触发')

    // 2) 未注册 chunk：注入 /webgis/<mapped file>.js，脚本 onerror 时释放占位允许重试
    g.__dshWebgisAsync = { _m: {}, _p: {}, _r: null }
    const created = []
    g.document = {
      createElement: (tag) => {
        const el = { tag, src: '', async: false, onerror: null }
        created.push(el)
        return el
      },
      head: {
        appendChild: (el) => {
          assert.equal(el.tag, 'script')
          assert.equal(el.src, '/webgis/dash.js', 'dash 映射到 /webgis/dash.js')
          assert.equal(el.async, true)
          el.onerror?.()
          return el
        },
      },
    }
    await assert.rejects(() => ensure('dash'), /chunk dash 脚本加载失败（dash\.js）/)
    assert.equal(g.__dshWebgisAsync._p.dash, undefined, '失败后应释放 _p 允许重试')

    // 重试：动态出现 loader require 模块（模拟脚本加载完成后注册）→ 成功并缓存
    g.__dshWebgisAsync._r = (id) => (id === 'dsh-duckmap/dash' ? fakeDash : undefined)
    const retried = await ensure('dash')
    assert.equal(retried, fakeDash)
    assert.equal(created[0].src, '/webgis/dash.js')

    // 3) sqlstudio 映射：注入 /webgis/sqlstudio.js
    delete g.__dshWebgisAsync._p.sqlstudio
    const seenSrc = []
    g.document = {
      createElement: () => ({ tag: 'script', src: '', async: false, onerror: null }),
      head: {
        appendChild: (el) => {
          seenSrc.push(el.src)
          el.onerror?.()
          return el
        },
      },
    }
    await assert.rejects(() => ensure('sqlstudio'), /sqlstudio\.js/)
    assert.deepEqual(seenSrc, ['/webgis/sqlstudio.js'])
  } finally {
    if (before === undefined) delete g.__dshWebgisAsync
    else g.__dshWebgisAsync = before
    if (beforeDoc === undefined) delete g.document
    else g.document = beforeDoc
  }
})
