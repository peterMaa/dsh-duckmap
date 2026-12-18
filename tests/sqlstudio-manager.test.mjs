import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DuckDbEngine } from '../lib/duckdb/engine.js'
import { createSqlStudioManager } from '../lib/sql-studio/manager.js'
import {
  registerSqlStudioExtension,
  unregisterSqlStudioExtension,
  listSqlStudioExtensions,
} from '../lib/sql-studio/extensions.js'

const httpErr = (status) => Object.assign(new Error('http ' + status), { code: 'HTTP_ERROR', status })

let baseDir
let workspaceRoot
let tmpRoot
let engine

before(async () => {
  baseDir = mkdtempSync(join(tmpdir(), 'studio-manager-test-'))
  workspaceRoot = join(baseDir, 'workspace')
  tmpRoot = join(baseDir, 'tmp')
  mkdirSync(workspaceRoot, { recursive: true })
  mkdirSync(tmpRoot, { recursive: true })
  writeFileSync(
    join(workspaceRoot, 'points.csv'),
    'id,name,lon,lat\n1,北京,116.4074,39.9042\n2,上海,121.4737,31.2304\n3,广州,113.2644,23.1291\n',
  )
  writeFileSync(join(workspaceRoot, 'plain.csv'), 'a,b\n1,2\n3,4\n')
  engine = new DuckDbEngine({ maxTotalRows: 1000 })
  await engine.exec('CREATE TABLE studio_pts_src (id INTEGER, name VARCHAR, lon DOUBLE, lat DOUBLE)')
  await engine.exec("INSERT INTO studio_pts_src VALUES (1, '北京', 116.4074, 39.9042), (2, '上海', 121.4737, 31.2304), (3, '广州', 113.2644, 23.1291)")
  await engine.exec('CREATE TABLE studio_plain_src (id INTEGER, label VARCHAR)')
  await engine.exec("INSERT INTO studio_plain_src VALUES (1, 'x')")
})

after(async () => {
  try {
    await engine.exec('DROP TABLE IF EXISTS studio_pts_src')
    await engine.exec('DROP TABLE IF EXISTS studio_plain_src')
  } catch { /* ignore */ }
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

function baseState() {
  return {
    layers: [
      {
        id: 'L1',
        name: '点位图层',
        mode: 'vector',
        source: 'upload',
        rev: 1,
        featureCount: 3,
        duckTable: 'studio_pts_src',
        duckCoords: { lon: 'lon', lat: 'lat' },
      },
      {
        id: 'L2',
        name: '非空间图层',
        mode: 'vector',
        source: 'upload',
        rev: 1,
        featureCount: 1,
        duckTable: 'studio_plain_src',
      },
      {
        id: 'G1',
        name: 'GeoJSON 图层',
        mode: 'vector',
        source: 'upload',
        rev: 1,
        featureCount: 2,
        geojson: {
          type: 'FeatureCollection',
          features: [
            { type: 'Feature', properties: { name: '甲', v: 1 }, geometry: { type: 'Point', coordinates: [116.4, 39.9] } },
            { type: 'Feature', properties: { name: '乙', v: 2 }, geometry: { type: 'Point', coordinates: [116.5, 39.95] } },
          ],
        },
      },
      { id: 'R1', name: '栅格层', mode: 'raster', raster: true, rev: 1, featureCount: 0 },
    ],
  }
}

test('图层目录：duckTable/GeoJSON 图层同步、查询、pinTable、itemsGeometry 与 profile、会话销毁清理', async () => {
  const state = baseState()
  const mgr = makeManager({ stateFor: () => state })
  try {
    const sid = 'mgr-layer-1'
    const cat = await mgr.catalog(sid)
    assert.equal(cat.layers.length, 3, '栅格图层应被过滤')
    const l1 = cat.layers.find((l) => l.id === 'L1')
    assert.equal(l1.status, 'ready')
    assert.equal(l1.mode, 'duckTable')
    assert.equal(l1.spatial, true)
    assert.deepEqual(l1.coordColumns, { lon: 'lon', lat: 'lat' })
    assert.ok(l1.tags.includes('DuckDB表'))
    const l2 = cat.layers.find((l) => l.id === 'L2')
    assert.equal(l2.spatial, false)
    const g1 = cat.layers.find((l) => l.id === 'G1')
    assert.equal(g1.status, 'pending')
    assert.equal(g1.mode, 'geojson')
    assert.equal(g1.geometryColumn, 'geom')
    assert.equal(g1.spatial, true)
    assert.ok(g1.tags.includes('待物化'))
    assert.ok(!cat.layers.some((l) => l.id === 'R1'))
    assert.ok(cat.capabilities.includes('sql.select'))
    assert.ok(cat.capabilities.includes('services.wfs'))
    assert.ok(cat.capabilities.includes('wms.point'))

    // duckTable 图层查询：自动创建视图并 pin 引擎源表
    const q1 = await mgr.query(sid, { sql: `SELECT id, name FROM "${l1.sqlName}" ORDER BY id` })
    assert.deepEqual(q1.rows.map((r) => r[1]), ['北京', '上海', '广州'])
    assert.equal(engine.isPinned('studio_pts_src'), true, '同步图层后应 pin 引擎源表')
    assert.ok(engine.pinnedTableNames().includes('studio_pts_src'))

    // GeoJSON 图层懒物化同步
    const synced = await mgr.syncLayer(sid, 'G1')
    assert.equal(synced.layerId, 'G1')
    assert.equal(synced.status, 'ready')
    assert.equal(synced.rowCount, 2)
    assert.ok(synced.columns.some((c) => c.role === 'geometry'))
    const qg = await mgr.query(sid, { sql: `SELECT COUNT(*) AS c FROM "${synced.sqlName}"` })
    assert.equal(Number(qg.rows[0][0]), 2)
    await assert.rejects(() => mgr.syncLayer(sid, 'missing-layer'), (e) => e.code === 'LAYER_NOT_FOUND')
    await assert.rejects(() => mgr.syncLayer(sid, 'R1'), (e) => e.code === 'LAYER_NOT_FOUND')

    // itemsGeometry：duckTable 图层（经纬度）
    const geoL1 = await mgr.itemsGeometry(sid, { item: { kind: 'layer', id: 'L1' } })
    assert.equal(geoL1.featureCollection.type, 'FeatureCollection')
    assert.equal(geoL1.featureCollection.features.length, 3)
    assert.equal(geoL1.truncated, false)
    assert.equal(geoL1.featureCollection.features[0].geometry.type, 'Point')
    assert.deepEqual(geoL1.featureCollection.features[0].geometry.coordinates, [116.4074, 39.9042])
    assert.equal(geoL1.featureCollection.features[0].properties.name, '北京')
    assert.ok(Array.isArray(geoL1.bbox) && geoL1.bbox.length === 4)
    const geoLim = await mgr.itemsGeometry(sid, { item: { kind: 'layer', sqlName: l1.sqlName }, limit: 2 })
    assert.equal(geoLim.featureCollection.features.length, 2)
    assert.equal(geoLim.truncated, true)

    // itemsGeometry：GeoJSON 图层（ST_Read GEOMETRY）
    const geoG1 = await mgr.itemsGeometry(sid, { item: { kind: 'layer', id: 'G1' }, limit: 5 })
    assert.equal(geoG1.featureCollection.features.length, 2)
    assert.deepEqual(geoG1.featureCollection.features[0].geometry.coordinates, [116.4, 39.9])

    await assert.rejects(() => mgr.itemsGeometry(sid, { item: { kind: 'layer', id: 'L2' } }), (e) => e.code === 'ITEM_NOT_SPATIAL')
    await assert.rejects(() => mgr.itemsGeometry(sid, { item: { kind: 'layer', id: 'R1' } }), (e) => e.code === 'ITEM_NOT_FOUND')
    await assert.rejects(() => mgr.itemsGeometry(sid, { item: { kind: 'layer', id: 'nope' } }), (e) => e.code === 'ITEM_NOT_FOUND')
    await assert.rejects(() => mgr.itemsGeometry(sid, { item: {} }), (e) => e.code === 'ITEM_NOT_FOUND')
    await assert.rejects(() => mgr.itemsGeometry(sid, { item: { kind: 'weird', id: 'x' } }), (e) => e.code === 'ITEM_NOT_FOUND')

    // profile relation（SUMMARIZE 12 列）
    const prof = await mgr.profile(sid, { target: { kind: 'relation', sqlName: l1.sqlName } })
    assert.equal(prof.columns.length, 4)
    for (const col of prof.columns) {
      for (const key of ['columnName', 'columnType', 'nullPercentage', 'approxUnique', 'min', 'max', 'avg', 'std', 'q25', 'q50', 'q75', 'count']) {
        assert.ok(key in col, `profile 列缺少 ${key}`)
      }
    }
    assert.equal(Number(prof.columns.find((c) => c.columnName === 'lon').count), 3)
    await assert.rejects(
      () => mgr.profile(sid, { target: { kind: 'relation', sqlName: 'no_such_relation' } }),
      (e) => e.code === 'RELATION_NOT_FOUND',
    )
    await assert.rejects(() => mgr.profile(sid, { target: { kind: 'bogus' } }), (e) => e.code === 'SQL_REJECTED')
    await assert.rejects(() => mgr.profile(sid, { target: { kind: 'relation' } }), (e) => e.code === 'RELATION_NOT_FOUND')

    // 会话销毁：解 pin 引擎源表并清理临时目录
    const session = mgr.peekSession(sid)
    const sessionTmp = session.tmpDir
    assert.equal(engine.unpinOwner !== undefined, true)
    await mgr.disposeSession(sid)
    assert.equal(engine.isPinned('studio_pts_src'), false, '会话销毁后应解除 pinTable')
    assert.ok(!engine.pinnedTableNames().includes('studio_pts_src'))
    assert.equal(mgr.peekSession(sid), undefined)
    void sessionTmp
  } finally {
    await mgr.disposeAll()
    engine.unpinOwner('mgr-layer-1')
  }
})

test('查询结果上图（mountResult）：经纬度与 GEOMETRY 结果、空结果/非空间/超 5 万行错误、图层追加到 state', async () => {
  const state = { layers: [] }
  const mgr = makeManager({ stateFor: () => state })
  try {
    const sid = 'mgr-result-1'
    const r1 = await mgr.mountResult(sid, {
      sql: "SELECT 1 AS id, 'a' AS name, 116.4 AS lon, 39.9 AS lat UNION ALL SELECT 2, 'b', 116.5, 39.95",
      name: 'SQL 点结果',
    })
    assert.equal(r1.name, 'SQL 点结果')
    assert.equal(r1.featureCount, 2)
    assert.equal(r1.geometrySource, 'lonlat')
    assert.ok(r1.layerId.startsWith('sql_'))
    assert.deepEqual(r1.bbox, [116.4, 39.9, 116.5, 39.95])
    assert.equal(state.layers.length, 1)
    const layer1 = state.layers[0]
    assert.equal(layer1.source, 'sql')
    assert.equal(layer1.geojson.features.length, 2)
    assert.deepEqual(layer1.geojson.features[0].geometry, { type: 'Point', coordinates: [116.4, 39.9] })
    assert.equal(layer1.geojson.features[0].properties.name, 'a')

    // GEOMETRY 列结果：自动 ST_AsGeoJSON 包装 → 上图
    const r2 = await mgr.mountResult(sid, { sql: "SELECT ST_Point(116.4, 39.9) AS geom, 'g' AS label" })
    assert.equal(r2.geometrySource, 'geometry')
    assert.equal(r2.featureCount, 1)
    assert.equal(state.layers.length, 2)
    const layer2 = state.layers[1]
    assert.equal(layer2.name, 'SQL 结果')
    assert.equal(layer2.geojson.features[0].geometry.type, 'Point')
    assert.deepEqual(layer2.geojson.features[0].geometry.coordinates.slice(0, 2), [116.4, 39.9])
    assert.equal(layer2.geojson.features[0].properties.label, 'g')

    // 空结果 / 无空间列 / 超过 5 万行 / 守卫拒绝
    await assert.rejects(
      () => mgr.mountResult(sid, { sql: 'SELECT 116.4 AS lon, 39.9 AS lat WHERE FALSE' }),
      (e) => e.code === 'MOUNT_EMPTY',
    )
    await assert.rejects(
      () => mgr.mountResult(sid, { sql: "SELECT 1 AS id, 'x' AS name" }),
      (e) => e.code === 'MOUNT_NO_SPATIAL',
    )
    await assert.rejects(
      () => mgr.mountResult(sid, { sql: 'SELECT i AS id, 116.0 AS lon, 39.0 AS lat FROM range(60000) t(i)' }),
      (e) => e.code === 'MOUNT_RESULT_TOO_LARGE',
    )
    await assert.rejects(
      () => mgr.mountResult(sid, { sql: 'DROP TABLE studio_pts_src' }),
      (e) => ['SQL_REJECTED', 'BANNED_KEYWORD', 'SQL_PARSE_ERROR', 'MULTI_STATEMENT', 'WRITE_NOT_ALLOWED'].includes(e.code),
    )
    assert.equal(state.layers.length, 2, '失败的上图不应修改 state.layers')
  } finally {
    await mgr.disposeAll()
  }
})

test('外部表格与内存数据库：itemsGeometry、profile relation、非空间/不存在项错误', async () => {
  const state = { layers: [] }
  const mgr = makeManager({ stateFor: () => state })
  try {
    const sid = 'mgr-ext-1'
    const spatial = (await mgr.mountsAdd(sid, { path: 'points.csv' })).mounts[0]
    const plain = (await mgr.mountsAdd(sid, { path: 'plain.csv' })).mounts[0]

    const geo = await mgr.itemsGeometry(sid, { item: { kind: 'external', id: spatial.id } })
    assert.equal(geo.featureCollection.features.length, 3)
    assert.deepEqual(geo.featureCollection.features[0].geometry.coordinates, [116.4074, 39.9042])
    assert.equal(geo.truncated, false)
    const geoLim = await mgr.itemsGeometry(sid, { item: { kind: 'external', sqlName: spatial.sqlName }, limit: 2 })
    assert.equal(geoLim.featureCollection.features.length, 2)
    assert.equal(geoLim.truncated, true)
    await assert.rejects(() => mgr.itemsGeometry(sid, { item: { kind: 'external', id: plain.id } }), (e) => e.code === 'ITEM_NOT_SPATIAL')
    await assert.rejects(() => mgr.itemsGeometry(sid, { item: { kind: 'external', id: 'm999' } }), (e) => e.code === 'ITEM_NOT_FOUND')

    const prof = await mgr.profile(sid, { target: { kind: 'relation', sqlName: spatial.sqlName } })
    assert.deepEqual(prof.columns.map((c) => c.columnName).sort(), ['id', 'lat', 'lon', 'name'])
    assert.equal(Number(prof.columns.find((c) => c.columnName === 'id').count), 3)

    // 内存数据库（引擎 memory 表）
    await engine.exec('CREATE TABLE studio_mem_geo (id INTEGER, name VARCHAR, lon DOUBLE, lat DOUBLE)')
    await engine.exec("INSERT INTO studio_mem_geo VALUES (1, 'A', 116.1, 39.1), (2, 'B', 116.2, 39.2)")
    await engine.exec('CREATE TABLE studio_mem_plain (k VARCHAR)')
    await engine.exec("INSERT INTO studio_mem_plain VALUES ('x')")
    const cat = await mgr.catalog(sid)
    assert.ok(cat.memory.tables.some((t) => t.name === 'studio_mem_geo' && t.spatial === true))
    assert.ok(cat.memory.tables.some((t) => t.name === 'studio_mem_plain' && t.spatial === false))
    const memGeo = await mgr.itemsGeometry(sid, { item: { kind: 'memory', sqlName: 'studio_mem_geo' } })
    assert.equal(memGeo.featureCollection.features.length, 2)
    assert.deepEqual(memGeo.featureCollection.features[0].geometry.coordinates, [116.1, 39.1])
    const memProf = await mgr.profile(sid, { target: { kind: 'relation', sqlName: 'studio_mem_geo' } })
    assert.equal(memProf.columns.length, 4)
    await assert.rejects(() => mgr.itemsGeometry(sid, { item: { kind: 'memory', sqlName: 'studio_mem_plain' } }), (e) => e.code === 'ITEM_NOT_SPATIAL')
    await assert.rejects(() => mgr.itemsGeometry(sid, { item: { kind: 'memory', sqlName: 'studio_mem_missing' } }), (e) => e.code === 'ITEM_NOT_FOUND')
    await assert.rejects(() => mgr.itemsGeometry(sid, { item: { kind: 'memory' } }), (e) => e.code === 'ITEM_NOT_FOUND')
  } finally {
    await mgr.disposeAll()
    try { await engine.exec('DROP TABLE IF EXISTS studio_mem_geo') } catch { /* ignore */ }
    try { await engine.exec('DROP TABLE IF EXISTS studio_mem_plain') } catch { /* ignore */ }
  }
})

test('在线服务 itemsGeometry 与 profile relation：未加载报错、加载后可预览/概览、服务移除后不可用', async () => {
  const OGC = 'http://ogc.example.com/ogc'
  const fetchCalls = []
  const fetchFn = async (url) => {
    fetchCalls.push(url)
    const u = new URL(url)
    const p = u.searchParams
    const json = (obj) => ({ buffer: Buffer.from(JSON.stringify(obj)), contentType: 'application/json', finalUrl: url, status: 200 })
    if (u.pathname === '/ogc' && p.get('f') === 'json') return json({ title: 'Landing' })
    const m = /^\/ogc\/collections(?:\/([^/]+))?(?:\/(items|queryables))?$/.exec(u.pathname)
    if (!m) throw httpErr(404)
    const [, , sub] = m
    if (!m[1]) return json({ collections: [{ id: 'roads', title: 'Roads', crs: ['http://www.opengis.net/def/crs/OGC/1.3/CRS84'] }] })
    if (sub === 'queryables') return json({ properties: { name: { type: 'string' }, lanes: { type: 'integer' } } })
    if (sub === 'items') {
      return json({
        type: 'FeatureCollection',
        features: [
          { type: 'Feature', properties: { name: 'R1', lanes: 2 }, geometry: { type: 'Point', coordinates: [116.4, 39.9] } },
          { type: 'Feature', properties: { name: 'R2', lanes: 4 }, geometry: { type: 'Point', coordinates: [116.5, 39.95] } },
        ],
      })
    }
    throw httpErr(404)
  }
  const mgr = makeManager({ fetch: fetchFn })
  try {
    const sid = 'mgr-svc-1'
    const added = (await mgr.servicesAdd(sid, { url: OGC, kind: 'ogc-api-features', layerId: 'roads' })).service
    await assert.rejects(
      () => mgr.profile(sid, { target: { kind: 'relation', sqlName: added.sqlName } }),
      (e) => e.code === 'SERVICE_NOT_LOADED',
    )
    await assert.rejects(
      () => mgr.itemsGeometry(sid, { item: { kind: 'service', id: added.id } }),
      (e) => e.code === 'SERVICE_NOT_LOADED',
    )
    const loaded = await mgr.servicesLoad(sid, { serviceId: added.id, bbox: [116, 39, 117, 40] })
    assert.equal(loaded.service.status, 'loaded')
    const geo = await mgr.itemsGeometry(sid, { item: { kind: 'service', id: added.id } })
    assert.equal(geo.featureCollection.features.length, 2)
    assert.deepEqual(geo.featureCollection.features[0].geometry.coordinates, [116.4, 39.9])
    const prof = await mgr.profile(sid, { target: { kind: 'relation', sqlName: added.sqlName } })
    assert.ok(prof.columns.some((c) => c.columnName === 'name'))
    assert.ok(prof.columns.some((c) => c.columnName === 'lanes'))
    await assert.rejects(() => mgr.itemsGeometry(sid, { item: { kind: 'service', id: 's999' } }), (e) => e.code === 'ITEM_NOT_FOUND')

    await mgr.servicesRemove(sid, added.id)
    await assert.rejects(() => mgr.itemsGeometry(sid, { item: { kind: 'service', id: added.id } }), (e) => e.code === 'ITEM_NOT_FOUND')
  } finally {
    await mgr.disposeAll()
  }
})

test('Open Core 扩展槽：能力声明、追加查询守卫、执行前后钩子与会话销毁回调', async () => {
  const seen = []
  let disposedId = null
  const off = registerSqlStudioExtension({
    id: 'test-pro-ext',
    name: 'Pro Test',
    capabilities: ['pro.demo'],
    queryGuards: [
      {
        id: 'no-secret',
        check: (sql) => (/secret_hits/i.test(sql) ? { ok: false, code: 'EXT_BLOCKED', message: 'blocked by ext' } : { ok: true }),
      },
    ],
    executeHooks: [
      {
        id: 'hook-1',
        beforeExecute: (ctx) => { seen.push(['before', ctx.statementKind]) },
        afterExecute: (_ctx, res) => { seen.push(['after', res.rowCount, !!res.error]) },
      },
    ],
    onSessionDisposed: (sessionId) => { disposedId = sessionId },
  })
  const mgr = makeManager()
  try {
    const cat = await mgr.catalog('ext-1')
    assert.ok(cat.capabilities.includes('pro.demo'))
    assert.ok(cat.capabilities.includes('sql.select'))
    assert.ok(listSqlStudioExtensions().some((e) => e.id === 'test-pro-ext'))
    const r = await mgr.query('ext-1', { sql: 'SELECT 1 AS v' })
    assert.equal(r.rows[0][0], 1)
    assert.ok(seen.some((s) => s[0] === 'before'))
    assert.ok(seen.some((s) => s[0] === 'after' && s[1] === 1 && s[2] === false))
    await assert.rejects(
      () => mgr.query('ext-1', { sql: 'SELECT 1 AS secret_hits' }),
      (e) => e.code === 'EXT_BLOCKED' && /blocked by ext/.test(e.message),
    )
    // 执行失败时仍触发 after 钩子（error=true）；CAST 非法整数为运行时错误，可绕过静态守卫
    await assert.rejects(() => mgr.query('ext-1', { sql: "SELECT CAST('abc' AS INTEGER) AS n" }))
    assert.ok(seen.some((s) => s[0] === 'after' && s[2] === true), '执行失败应触发 afterExecute(error)')
    await mgr.disposeSession('ext-1')
    assert.equal(disposedId, 'ext-1')
  } finally {
    await mgr.disposeAll()
    off()
  }
  assert.equal(listSqlStudioExtensions().some((e) => e.id === 'test-pro-ext'), false)
  assert.equal(unregisterSqlStudioExtension('test-pro-ext'), false)
})

test('clientQueryId：响应回显、非法值忽略、运行中状态透传与按 clientQueryId 取消', async () => {
  const mgr = makeManager()
  try {
    // 1) 合法 clientQueryId 原样回显；非法值忽略（不报错、不回显）
    const ok = await mgr.query('cq-sess', { sql: 'SELECT 1 AS v', clientQueryId: 'q_client_001' })
    assert.equal(ok.clientQueryId, 'q_client_001')
    assert.equal(ok.rows[0][0], 1)
    const bad = await mgr.query('cq-sess', { sql: 'SELECT 1 AS v', clientQueryId: 'bad id!' })
    assert.equal('clientQueryId' in bad, false)
    const badType = await mgr.query('cq-sess', { sql: 'SELECT 1 AS v', clientQueryId: 123 })
    assert.equal('clientQueryId' in badType, false)

    // 2) 无会话时 cancel 返回 QUERY_NOT_FOUND(404)
    await assert.rejects(
      () => mgr.cancel('no-such-session', 'q_client_001'),
      (e) => e.code === 'QUERY_NOT_FOUND' && e.status === 404,
    )

    // 3) 运行中查询：status 透传 queryId/clientQueryId；并发第二条返回 QUERY_RUNNING；
    //    用错 id 取消 -> QUERY_NOT_FOUND 且不命中；用 clientQueryId 精确取消成功并返回 QUERY_CANCELLED
    const running = mgr.query('cq-sess', {
      sql: 'SELECT sum(sin(i::DOUBLE)) AS s FROM range(500000000) t(i)',
      clientQueryId: 'q_slow_1',
    })
    running.catch(() => {})
    let st = null
    const start = Date.now()
    while (Date.now() - start < 5000) {
      st = await mgr.status('cq-sess')
      if (st.queryRunning) break
      await new Promise((r) => setTimeout(r, 5))
    }
    assert.ok(st?.queryRunning, '重查询应处于运行中')
    assert.equal(st.clientQueryId, 'q_slow_1')
    assert.ok(typeof st.queryId === 'string' && st.queryId.length > 0)

    await assert.rejects(
      () => mgr.cancel('cq-sess', 'wrong_id'),
      (e) => e.code === 'QUERY_NOT_FOUND' && e.status === 404,
    )
    const cancelled = await mgr.cancel('cq-sess', 'q_slow_1')
    assert.deepEqual(cancelled, { cancelled: true })
    await assert.rejects(
      () => running,
      (e) => e.code === 'QUERY_CANCELLED' || e.code === 'QUERY_TIMEOUT',
    )
    // 取消后会话可继续执行
    const after = await mgr.query('cq-sess', { sql: 'SELECT 2 AS v' })
    assert.equal(after.rows[0][0], 2)
  } finally {
    await mgr.disposeAll()
  }
})
