import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { releaseLayerResources, dropLayerResources } from '../lib/layer-resources.js'
import { releaseLayerResources as indexRelease, dropLayerResources as indexDrop } from '../lib/index.js'
import { arrowCacheDropLayer, arrowCacheGet, arrowCacheSet } from '../lib/arrow-cache.js'
import { getDuckDb } from '../lib/duckdb.js'
import { makeResultLayer } from '../lib/geo-processing.js'
import { buildLayerFromLoadResult } from '../lib/format-layer-builder.js'
import { inspectSource, loadSelectedLayers } from '../lib/formats/registry.js'
import {
  __resetTileArchivesForTests, attachTileLayerRef, closeAllTiles, getTileArchiveDebugState,
  getTileBytesByToken, hasTileArchiveToken, registerTileArchive, releaseTileLayer, releaseTileToken,
} from '../lib/tiles/archive-manager.js'
import { TileArchiveError } from '../lib/tiles/errors.js'
import { handleLayerAction, handleLayerMeta } from '../lib/routes-layers.js'
import { emptyWebgisState } from '../lib/session-state.js'
import { registerGeoTools } from '../lib/geo-tools.js'
import { gzipBytes, makeMbtiles, makeMvtTile, makePmtiles, PNG_TILE, sampleTopology } from './_fixtures.mjs'

function tmpDir(tag = 'lr') {
  return realpathSync(mkdtempSync(join(tmpdir(), `duckmap-${tag}-`)))
}

function stubEngine() {
  const tables = new Map()
  return {
    threshold: 50000,
    hasSpatial: false,
    ensureSpatial: async () => false,
    nextTableName: () => `tbl_${tables.size + 1}`,
    dropTable: async (name) => { tables.delete(name) },
    tableNames: () => [...tables.keys()],
    tables,
  }
}

async function waitFor(predicate, timeoutMs = 1500) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true
    await new Promise((r) => setTimeout(r, 10))
  }
  return predicate()
}

const VECTOR_TILE = makeMvtTile([
  { name: 'roads', features: [{ id: 1, type: 'line', geometry: [[0, 0], [100, 100]], properties: { name: 'Main', class: 'primary' } }] },
  { name: 'poi', features: [{ id: 10, type: 'point', geometry: [500, 500], properties: { name: 'Cafe', open: true } }] },
])

function makeRasterArchive(dir, name = 'r.mbtiles') {
  return makeMbtiles(join(dir, name), {
    metadata: { name: '栅格瓦片', format: 'png', bounds: '116.3,39.8,116.5,40.0', minzoom: '0', maxzoom: '2' },
    tiles: [{ z: 0, x: 0, y: 0, data: PNG_TILE }],
  })
}

function makeVectorArchive(dir, name = 'v.mbtiles') {
  return makeMbtiles(join(dir, name), {
    metadata: {
      format: 'pbf',
      name: '矢量归档',
      json: JSON.stringify({
        vector_layers: [
          { id: 'roads', fields: ['name', 'class'], description: '道路' },
          { id: 'poi', fields: ['name', 'open'], description: '兴趣点' },
        ],
      }),
    },
    tiles: [{ z: 0, x: 0, y: 0, data: gzipBytes(VECTOR_TILE) }],
  })
}

async function loadTileLayerResult(engine, file, fileName) {
  const { inspect } = await inspectSource(engine, file, { persistPlan: false })
  const result = await loadSelectedLayers(engine, {
    inspect, realPath: file, fileName, displayPath: file,
  })
  return { inspect, result }
}

function mockReq(bodyObj) {
  const ee = new EventEmitter()
  ee.headers = {}
  ee.destroy = () => {}
  queueMicrotask(() => {
    ee.emit('data', Buffer.from(JSON.stringify(bodyObj), 'utf8'))
    ee.emit('end')
  })
  return ee
}

function mockRes() {
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })
  return {
    status: 0,
    headers: {},
    rawBody: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = headers ?? {}
    },
    end(chunk) {
      if (chunk) this.rawBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      resolveDone()
    },
    async json() {
      await done
      return JSON.parse(this.rawBody)
    },
  }
}

function makeApi(extra = {}) {
  return {
    ctx: { get: () => undefined, logger: { info: () => {}, warn: () => {} } },
    seqs: { pickSeq: 0, importSeq: 0, exportSeq: 0, navigateSeq: 0, basemapSeq: 0, referenceSeq: 0 },
    bumpActivateGis: () => {},
    effectiveAmap: () => ({ key: '' }),
    effectiveTile3D: () => ({}),
    dropLayerResources: releaseLayerResources,
    ...extra,
  }
}

async function callAction(data, state, api = makeApi()) {
  const res = mockRes()
  await handleLayerAction(
    mockReq(data), res,
    new URL('http://localhost/webgis/layer-action'), '/webgis/layer-action',
    'sess-lr', state, api,
  )
  const body = await res.json()
  return { status: res.status, body }
}

test('releaseLayerResources 与 dropLayerResources 为同一函数（含 lib/index.js 再导出）/ unified release alias', () => {
  assert.equal(releaseLayerResources, dropLayerResources)
  assert.equal(indexRelease, releaseLayerResources)
  assert.equal(indexDrop, dropLayerResources)
  // 空值/无资源图层安全且幂等 / null and resource-less layers are safe and idempotent
  assert.doesNotThrow(() => releaseLayerResources(null))
  assert.doesNotThrow(() => releaseLayerResources(undefined))
  const bare = { id: 'bare_layer' }
  assert.doesNotThrow(() => releaseLayerResources(bare))
  assert.doesNotThrow(() => releaseLayerResources(bare))
  assert.equal(releaseTileLayer(null), false)
  assert.equal(releaseTileLayer({}), false)
  assert.equal(releaseTileLayer({ id: 'x', tile: { token: 'nope' } }), false)
  assert.equal(releaseTileToken('nope'), false)
  assert.equal(attachTileLayerRef('nope', 'x'), false)
})

test('releaseLayerResources：DROP DuckDB 内存表并清理 Arrow 缓存 / drops duck table and clears arrow cache', () => {
  const engine = getDuckDb()
  const table = `tbl_release_${Date.now()}`
  // 直接登记伪表引用，避免本用例触发 DuckDB WASM 初始化
  engine.tables.set(table, { rows: 3, lastUsed: Date.now() })
  assert.ok(engine.tableNames().includes(table))

  arrowCacheSet('sess-lr', 'layer-arrow-a', 0, new Uint8Array([1, 2, 3]))
  arrowCacheSet('sess-lr', 'layer-arrow-a', 1, new Uint8Array([4, 5]))
  arrowCacheSet('sess-other', 'layer-arrow-a', 0, new Uint8Array([6]))
  arrowCacheSet('sess-lr', 'layer-arrow-keep', 0, new Uint8Array([7]))
  assert.ok(arrowCacheGet('sess-lr', 'layer-arrow-a', 0))
  assert.ok(arrowCacheGet('sess-other', 'layer-arrow-a', 0))

  const layer = { id: 'layer-arrow-a', duckTable: table }
  releaseLayerResources(layer)
  assert.equal(engine.tableNames().includes(table), false, 'DuckDB 表应从注册表移除')
  assert.equal(arrowCacheGet('sess-lr', 'layer-arrow-a', 0), undefined)
  assert.equal(arrowCacheGet('sess-lr', 'layer-arrow-a', 1), undefined)
  assert.equal(arrowCacheGet('sess-other', 'layer-arrow-a', 0), undefined, '跨会话同名图层缓存一并清理')
  assert.ok(arrowCacheGet('sess-lr', 'layer-arrow-keep', 0), '其他图层缓存不受影响')
  arrowCacheDropLayer('layer-arrow-keep')
  assert.equal(arrowCacheGet('sess-lr', 'layer-arrow-keep', 0), undefined)
  // 重复释放幂等
  assert.doesNotThrow(() => releaseLayerResources(layer))
})

test('瓦片图层资源释放：栅格令牌吊销、句柄关闭、不可再取瓦片 / tile layer release revokes token and closes handle', async () => {
  await __resetTileArchivesForTests()
  const dir = tmpDir('tile-rel')
  try {
    const file = makeRasterArchive(dir)
    const engine = stubEngine()
    const { result } = await loadTileLayerResult(engine, file, 'r.mbtiles')
    const layer = buildLayerFromLoadResult({ id: 'tile_1', result: result.layers[0], source: 'import', ...{} })
    assert.equal(layer.mode, 'tile')
    const token = layer.tile.token
    assert.ok(hasTileArchiveToken(token))
    const st = getTileArchiveDebugState()
    assert.deepEqual(st.tokens, [token])
    assert.deepEqual(st.records[0].layerIds, ['tile_1'])
    assert.equal(st.records[0].handleOpen, true)

    // 释放前可正常取到瓦片
    const bytes = await getTileBytesByToken(token, 0, 0, 0)
    assert.ok(bytes && bytes.byteLength > 0)

    releaseLayerResources(layer)
    assert.equal(hasTileArchiveToken(token), false)
    const after = getTileArchiveDebugState()
    assert.deepEqual(after.tokens, [])
    assert.deepEqual(after.records, [])
    assert.equal(await waitFor(() => getTileArchiveDebugState().openHandles === 0), true, '句柄应已关闭')

    await assert.rejects(
      () => getTileBytesByToken(token, 0, 0, 0),
      (e) => e instanceof TileArchiveError && e.code === 'TILE_ARCHIVE_NOT_FOUND',
    )
    // 重复释放幂等
    assert.doesNotThrow(() => releaseLayerResources(layer))
    assert.doesNotThrow(() => releaseLayerResources(layer))
  } finally {
    await __resetTileArchivesForTests()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('同归档多图层引用计数：释放一个图层令牌仍有效，最后一个释放才吊销 / refcount across layers on the same archive', async () => {
  await __resetTileArchivesForTests()
  const dir = tmpDir('tile-ref')
  try {
    const file = makeRasterArchive(dir, 'shared.mbtiles')
    const engine = stubEngine()
    const { result } = await loadTileLayerResult(engine, file, 'shared.mbtiles')
    const l1 = buildLayerFromLoadResult({ id: 'tile_a', result: result.layers[0], source: 'import' })
    const l2 = buildLayerFromLoadResult({ id: 'tile_b', result: result.layers[0], source: 'import' })
    assert.equal(l1.tile.token, l2.tile.token)
    const token = l1.tile.token
    const debug = getTileArchiveDebugState()
    assert.equal(debug.records.length, 1)
    assert.deepEqual([...debug.records[0].layerIds].sort(), ['tile_a', 'tile_b'])

    releaseLayerResources(l1)
    assert.equal(hasTileArchiveToken(token), true, '仍有图层引用，令牌不应吊销')
    assert.deepEqual(getTileArchiveDebugState().records[0].layerIds, ['tile_b'])
    assert.ok(await getTileBytesByToken(token, 0, 0, 0))

    // 再次释放 l1 不影响 l2（幂等）
    releaseLayerResources(l1)
    assert.equal(hasTileArchiveToken(token), true)

    releaseLayerResources(l2)
    assert.equal(hasTileArchiveToken(token), false)

    // 直接 releaseTileToken 强制回收所有引用
    const reg = await registerTileArchive({ provider: 'mbtiles', sourcePath: file, layerId: 'tile_c' })
    attachTileLayerRef(reg.token, 'tile_d')
    assert.equal(getTileArchiveDebugState().records[0].layerIds.length, 2)
    assert.equal(releaseTileToken(reg.token), true)
    assert.equal(hasTileArchiveToken(reg.token), false)
    assert.equal(releaseTileToken(reg.token), false)
  } finally {
    await __resetTileArchivesForTests()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('loadSelectedLayers 瓦片分支回滚：sublayer 不存在时 releaseTileToken 不泄漏令牌 / vector tile load failure rolls back token', async () => {
  await __resetTileArchivesForTests()
  const dir = tmpDir('tile-rollback')
  try {
    const file = makeVectorArchive(dir, 'vec.mbtiles')
    const engine = stubEngine()
    const { inspect } = await inspectSource(engine, file, { persistPlan: false })
    assert.equal(inspect.kind, 'vector-tiles')
    assert.deepEqual(inspect.layers.map((l) => l.name), ['roads', 'poi'])
    // 伪造一个 metadata.vector_layers 中不存在的候选层
    const tampered = {
      ...inspect,
      layers: [...inspect.layers, { name: 'ghost_layer', geometryType: 'Point', crs: 'EPSG:4326', spatial: true, subKind: 'vector-tile' }],
    }
    await assert.rejects(
      () => loadSelectedLayers(engine, { inspect: tampered, realPath: file, fileName: 'vec.mbtiles', displayPath: file }, { layers: ['ghost_layer'] }),
      (e) => e instanceof TileArchiveError && e.code === 'CORRUPT_FILE',
    )
    assert.deepEqual(getTileArchiveDebugState().tokens, [], '加载异常后已签发的令牌应被吊销')
    assert.equal(await waitFor(() => getTileArchiveDebugState().openHandles === 0), true)
  } finally {
    await __resetTileArchivesForTests()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('closeAllTiles 与 __resetTileArchivesForTests：吊销全部令牌并关闭全部句柄（含 PMTiles）/ close all handles', async () => {
  await __resetTileArchivesForTests()
  const dir = tmpDir('tile-close')
  try {
    const mb = makeRasterArchive(dir, 'a.mbtiles')
    const pm = makePmtiles(join(dir, 'b.pmtiles'), {
      metadata: { name: 'pm', format: 'png' },
      tiles: [{ z: 0, x: 0, y: 0, data: PNG_TILE }],
    })
    const r1 = await registerTileArchive({ provider: 'mbtiles', sourcePath: mb, layerId: 'l_mb' })
    const r2 = await registerTileArchive({ provider: 'pmtiles', sourcePath: pm, layerId: 'l_pm' })
    assert.equal(getTileArchiveDebugState().tokens.length, 2)
    assert.equal(getTileArchiveDebugState().records.length, 2)
    await closeAllTiles()
    const st = getTileArchiveDebugState()
    assert.deepEqual(st.tokens, [])
    assert.deepEqual(st.records, [])
    assert.equal(st.openHandles, 0)
    assert.equal(st.pendingCloses, 0)
    assert.equal(hasTileArchiveToken(r1.token), false)
    assert.equal(hasTileArchiveToken(r2.token), false)
    // 复位后再次登记正常
    const r3 = await registerTileArchive({ provider: 'mbtiles', sourcePath: mb, layerId: 'l_mb2' })
    assert.ok(hasTileArchiveToken(r3.token))
    await __resetTileArchivesForTests()
    assert.deepEqual(getTileArchiveDebugState().tokens, [])
  } finally {
    await __resetTileArchivesForTests()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('loadSelectedLayers 部分失败与全部失败：failed 记录错误码、全部失败抛首个错误 / partial and total failure behavior', async () => {
  const dir = tmpDir('partial')
  try {
    const file = join(dir, 'only-pts.topojson')
    writeFileSync(file, JSON.stringify(sampleTopology(2)))
    const engine = stubEngine()
    const good = { name: 'pts', geometryType: 'Point', crs: 'EPSG:4326', spatial: true, subKind: 'vector' }
    const ghost = { name: 'ghost', geometryType: 'Point', crs: 'EPSG:4326', spatial: true, subKind: 'vector' }
    const baseInspect = {
      ok: true, status: 'ready', format: 'topojson', kind: 'vector-layers', fileName: 'only-pts.topojson',
      sourcePath: file, layerCount: 2, effectiveSpatialLayers: 2, exceedsThreshold: false, threshold: 10,
      layers: [good, ghost], needsSelection: false,
    }
    const res = await loadSelectedLayers(
      engine,
      { inspect: baseInspect, realPath: file, fileName: 'only-pts.topojson', displayPath: file },
      { layers: ['pts', 'ghost'] },
    )
    assert.equal(res.status, 'loaded')
    assert.equal(res.layers.length, 1)
    assert.equal(res.layers[0].candidate.name, 'pts')
    assert.equal(res.failed.length, 1)
    assert.equal(res.failed[0].name, 'ghost')
    assert.equal(res.failed[0].code, 'CORRUPT_FILE')
    assert.match(res.failed[0].message, /ghost/)
    assert.ok(res.warnings.some((w) => /ghost/.test(w) && /加载失败/.test(w)))
    assert.match(res.message, /失败 1 层/)

    // 全部失败 → 抛出首个 TileArchiveError
    await assert.rejects(
      () => loadSelectedLayers(
        engine,
        { inspect: baseInspect, realPath: file, fileName: 'only-pts.topojson', displayPath: file },
        { layer: 'ghost' },
      ),
      (e) => e instanceof TileArchiveError && e.code === 'CORRUPT_FILE',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('geo-layer-tools：webgis_remove_layer / webgis_clear_layers 触发 hooks.onRemoveLayer 并释放瓦片令牌 / hooks on remove and clear', async () => {
  await __resetTileArchivesForTests()
  const dir = tmpDir('hooks')
  try {
    const file = makeRasterArchive(dir, 'hook.mbtiles')
    const engine = stubEngine()
    const { result } = await loadTileLayerResult(engine, file, 'hook.mbtiles')
    const tileLayer = buildLayerFromLoadResult({ id: 'tile_h', result: result.layers[0], source: 'import' })
    const token = tileLayer.tile.token
    const p1 = makeResultLayer({ id: 'ds_1', name: '普通图层', geojson: { type: 'FeatureCollection', features: [] }, source: 'import' })
    const p2 = makeResultLayer({ id: 'ds_2', name: '普通图层2', geojson: { type: 'FeatureCollection', features: [] }, source: 'import' })

    const defs = []
    const ctx = { tools: { register: (d) => defs.push(d) } }
    const removed = []
    const state = { layers: [p1, tileLayer, p2], dataset: null }
    const stateFor = () => state
    registerGeoTools(ctx, stateFor, {
      onRemoveLayer: (layer) => {
        removed.push(layer.id)
        releaseLayerResources(layer)
      },
    })
    const tool = (name) => {
      const d = defs.find((x) => x.name === name)
      assert.ok(d, `未找到工具 ${name}`)
      return d
    }
    const run = (name, args) => tool(name).execute(args, {})
    // 注册了去除工具 / tools registered
    assert.ok(defs.some((d) => d.name === 'webgis_remove_layer'))
    assert.ok(defs.some((d) => d.name === 'webgis_clear_layers'))

    const rm1 = await run('webgis_remove_layer', { layer: 'tile_h' })
    assert.equal(rm1.ok, true)
    assert.deepEqual(removed, ['tile_h'])
    assert.equal(hasTileArchiveToken(token), false, 'AI 移除瓦片图层后应吊销令牌')
    assert.deepEqual(state.layers.map((l) => l.id), ['ds_1', 'ds_2'])

    const clr = await run('webgis_clear_layers', {})
    assert.equal(clr.ok, true)
    assert.equal(clr.removed, 2)
    assert.deepEqual(removed, ['tile_h', 'ds_1', 'ds_2'])
    assert.deepEqual(state.layers, [])

    // keepDataset=false 时 dataset 也触发 onRemoveLayer
    const dsLayer = makeResultLayer({ id: 'dataset', name: '基础', geojson: { type: 'FeatureCollection', features: [] }, source: 'dataset' })
    state.dataset = { name: '基础' }
    state.layers = [dsLayer]
    const clrAll = await run('webgis_clear_layers', { keepDataset: false })
    assert.equal(clrAll.removed, 1)
    assert.equal(state.dataset, null)
    assert.ok(removed.includes('dataset'))
  } finally {
    await __resetTileArchivesForTests()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('handleLayerAction：remove / group-remove 调用 dropLayerResources 并真实释放瓦片归档；瓦片 update-props 白名单与非法操作 / layer-action remove and tile update-props', async () => {
  await __resetTileArchivesForTests()
  const dir = tmpDir('action')
  try {
    const file = makeVectorArchive(dir, 'action.mbtiles')
    const engine = stubEngine()
    const { result } = await loadTileLayerResult(engine, file, 'action.mbtiles')
    const tileLayer = buildLayerFromLoadResult({ id: 'tile_1', result: result.layers[0], source: 'import' })
    const token = tileLayer.tile.token
    assert.deepEqual(tileLayer.tile.sublayers.map((s) => s.id), ['roads', 'poi'])

    const state = emptyWebgisState()
    state.layers = [tileLayer]
    const dropped = []
    const api = makeApi({
      dropLayerResources: (layer) => {
        dropped.push(layer.id)
        releaseLayerResources(layer)
      },
    })

    // 瓦片图层：复制/样式/分级/图表 均 400
    for (const action of ['copy', 'set-style', 'set-thematic', 'set-chart']) {
      const r = await callAction({ id: 'tile_1', action }, state, api)
      assert.equal(r.status, 400, `${action} 应被拒绝`)
      assert.equal(r.body.ok, false)
    }
    // where 更新被拒绝
    const whereRes = await callAction({ id: 'tile_1', action: 'update-props', where: 'name = "x"' }, state, api)
    assert.equal(whereRes.status, 400)
    // 未知 tile 字段 / 非法 opacity / 未知子层 / 非法字段 / 非法颜色
    assert.equal((await callAction({ id: 'tile_1', action: 'update-props', tile: { foo: 1 } }, state, api)).status, 400)
    assert.equal((await callAction({ id: 'tile_1', action: 'update-props', tile: { opacity: 'x' } }, state, api)).status, 400)
    assert.equal((await callAction({ id: 'tile_1', action: 'update-props', tile: { sublayers: [{ id: 'nope', visible: false }] } }, state, api)).status, 400)
    assert.equal((await callAction({ id: 'tile_1', action: 'update-props', tile: { sublayers: [{ id: 'roads', extra: true }] } }, state, api)).status, 400)
    assert.equal((await callAction({ id: 'tile_1', action: 'update-props', tile: { sublayers: [{ id: 'roads', color: 'not-a-color' }] } }, state, api)).status, 400)
    assert.equal((await callAction({ id: 'tile_1', action: 'update-props', tile: { sublayers: [{ id: 'roads', visible: 'yes' }] } }, state, api)).status, 400)

    // 合法更新：opacity clamp 0.05..1，子图层可见性/透明度/颜色
    const upd = await callAction({
      id: 'tile_1',
      action: 'update-props',
      tile: { opacity: 0.5, sublayers: [{ id: 'roads', visible: false, opacity: 0.3, color: '#ff8800' }] },
    }, state, api)
    assert.equal(upd.status, 200)
    assert.equal(upd.body.ok, true)
    assert.equal(tileLayer.tile.opacity, 0.5)
    const roads = tileLayer.tile.sublayers.find((s) => s.id === 'roads')
    assert.equal(roads.visible, false)
    assert.equal(roads.opacity, 0.3)
    assert.equal(roads.color, '#ff8800')
    // 顶层 opacity 与 clamp
    const upd2 = await callAction({ id: 'tile_1', action: 'update-props', opacity: 9 }, state, api)
    assert.equal(upd2.status, 200)
    assert.equal(tileLayer.tile.opacity, 1)
    const upd3 = await callAction({ id: 'tile_1', action: 'update-props', tile: { opacity: 0.001 } }, state, api)
    assert.equal(upd3.status, 200)
    assert.equal(tileLayer.tile.opacity, 0.05)

    // handleLayerMeta 返回 tile 元数据
    const metaRes = mockRes()
    handleLayerMeta(null, metaRes, new URL('http://localhost/webgis/layer-meta?id=tile_1'), '/webgis/layer-meta', 'sess-lr', state, api)
    const metaBody = await metaRes.json()
    assert.equal(metaBody.ok, true)
    assert.equal(metaBody.meta.mode, 'tile')
    assert.equal(metaBody.meta.tile.token, token)
    assert.equal(metaBody.meta.tile.sublayers.length, 2)
    assert.ok(metaBody.meta.fields.some((f) => f.name === 'name'))

    // 分组删除：组内图层逐个 dropLayerResources 并吊销令牌
    state.layerGroups = [{ id: 'g1', name: '组', collapsed: false }]
    tileLayer.groupId = 'g1'
    const plain = makeResultLayer({ id: 'plain_1', name: '普通', geojson: { type: 'FeatureCollection', features: [] }, source: 'import' })
    state.layers = [tileLayer, plain]
    const gr = await callAction({ action: 'group-remove', groupId: 'g1' }, state, api)
    assert.equal(gr.status, 200)
    assert.equal(gr.body.removedCount, 1) // plain 不在组里
    assert.deepEqual(dropped, ['tile_1'])
    assert.equal(hasTileArchiveToken(token), false)
    assert.deepEqual(state.layers.map((l) => l.id), ['plain_1'])
    assert.deepEqual(state.layerGroups, [])

    // remove：普通图层也调用 dropLayerResources
    const rm = await callAction({ id: 'plain_1', action: 'remove' }, state, api)
    assert.equal(rm.status, 200)
    assert.deepEqual(dropped, ['tile_1', 'plain_1'])
    assert.deepEqual(state.layers, [])
    assert.equal(await waitFor(() => getTileArchiveDebugState().openHandles === 0), true)
  } finally {
    await __resetTileArchivesForTests()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('全仓接线：session/disposed、插件卸载与工具 hooks 统一走 releaseLayerResources/closeAllTiles / wiring in src/index.ts', () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  assert.match(src, /import \{ releaseLayerResources \} from '\.\/layer-resources\.js'/)
  assert.match(src, /export \{ releaseLayerResources \} from '\.\/layer-resources\.js'/)
  assert.match(src, /export \{ dropLayerResources \} from '\.\/layer-resources\.js'/)
  assert.match(src, /import \{ closeAllTiles \} from '\.\/tiles\/archive-manager\.js'/)
  assert.match(src, /ctx\.effect\(\(\) => \(\) => \{ void closeAllTiles\(\) \}, 'webgis: tiles cleanup'\)/)
  assert.match(src, /onRemoveLayer:\s*releaseLayerResources/)
  assert.match(src, /const dropLayerWithTokens = [\s\S]{0,120}releaseLayerResources\(layer\)/)
  assert.match(src, /if \(st\) for \(const layer of st\.layers\) dropLayerWithTokens\(layer\)/)
  assert.match(src, /arrowCacheClearSession\(session\.id\)/)
  assert.match(src, /dropLayerResources:\s*dropLayerWithTokens/)
  assert.match(src, /dropLayerResources:\s*releaseLayerResources/)
})
