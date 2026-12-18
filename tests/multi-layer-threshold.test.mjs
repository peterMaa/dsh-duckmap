import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspectSource, loadSelectedLayers, validateFormatCompanions } from '../lib/formats/registry.js'
import {
  DEFAULT_MULTI_LAYER_THRESHOLD, MAX_LAYER_SELECTION, resolveLayerSelection,
} from '../lib/formats/load-vector.js'
import {
  PLAN_MAX_ENTRIES, PLAN_TTL_MS, __resetPlanStoreForTests, allocateRunId, createPlan, getPlan, isPathInside,
  peekPlan, planStoreSize, prepareUploadTemp, releasePlan, safeUploadFileName, sweepPlans, verifyPlanSource,
  verifyPlanSourceSync,
} from '../lib/formats/plan-store.js'
import { TileArchiveError } from '../lib/tiles/errors.js'
import {
  MAX_BROWSER_UPLOAD_BYTES, MAX_IMPORT_BODY_BYTES, MAX_INSPECT_BODY_BYTES, MAX_LAYER_ACTION_BODY_BYTES,
  MAX_LOCAL_TEXT_BYTES, MAX_VECTOR_FEATURES, GIS_LOCAL_ONLY_EXTS, formatMb, gdbUploadGuide, uploadLimitGuide,
} from '../lib/upload-limits.js'
import { handleImport, handleInspectFile, handleLoadLocal } from '../lib/routes-layers.js'
import { emptyWebgisState } from '../lib/session-state.js'
import { makeGpkg, sampleTopology } from './_fixtures.mjs'

function tmpDir(tag = 'mlt') {
  // realpath 归一化：macOS 的 /var -> /private/var 会让 realpath 比较失败
  return realpathSync(mkdtempSync(join(tmpdir(), `duckmap-${tag}-`)))
}

function assertCode(fn, code, msg) {
  let err
  try {
    const r = fn()
    if (r && typeof r.then === 'function') {
      return assert.rejects(r, (e) => {
        assert.ok(e instanceof TileArchiveError, `期望 TileArchiveError，实际：${e}`)
        assert.equal(e.code, code, msg ?? `code 应为 ${code}`)
        return true
      })
    }
  } catch (e) {
    err = e
  }
  assert.ok(err, `应抛出 ${code}`)
  assert.ok(err instanceof TileArchiveError, `期望 TileArchiveError，实际：${err}`)
  assert.equal(err.code, code, msg ?? `code 应为 ${code}`)
}

/** 纯 JS stub 引擎（不联网、不启动 DuckDB）。 */
function stubEngine() {
  let seq = 0
  const tables = new Map()
  return {
    threshold: 50000,
    hasSpatial: false,
    ensureSpatial: async () => false,
    inspectVectorLayers: async () => null,
    nextTableName: () => `tbl_${++seq}`,
    createTableFromWkbRows: async (name) => { tables.set(name, { cols: [], rows: [] }) },
    insertWkbBatch: async (name, cols, batch) => {
      const t = tables.get(name)
      if (t) { t.cols = cols; t.rows.push(...batch) }
    },
    dropTable: async (name) => { tables.delete(name) },
    tableNames: () => [...tables.keys()],
    tables,
  }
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

function makeApi(workDir, config = {}) {
  return {
    ctx: {
      get: (name) => name === 'workspaceRegistry'
        ? { list: () => [{ path: workDir, sessionIds: ['sess-mlt'] }] }
        : undefined,
      logger: { info: () => {}, warn: () => {} },
    },
    config,
    baseTileUrl: '',
    seqs: { pickSeq: 0, importSeq: 0, exportSeq: 0, navigateSeq: 0, basemapSeq: 0, referenceSeq: 0 },
    bumpActivateGis: () => {},
    effectiveAmap: () => ({ key: '' }),
    effectiveTile3D: () => ({}),
    dropLayerResources: () => {},
  }
}

async function callRoute(handler, pathname, body, { workDir, config, sessionId = 'sess-mlt', state = emptyWebgisState() } = {}) {
  const res = mockRes()
  await handler(
    mockReq(body),
    res,
    new URL(`http://localhost${pathname}`),
    pathname,
    sessionId,
    state,
    makeApi(workDir, config),
  )
  const responseBody = await res.json()
  return { status: res.status, body: responseBody, state }
}

// ---------- 阈值与选层 ----------

test('阈值默认值为 10，上限常量 50 / default threshold is 10 and max selection is 50', () => {
  assert.equal(DEFAULT_MULTI_LAYER_THRESHOLD, 10)
  assert.equal(MAX_LAYER_SELECTION, 50)
})

test('GPKG 2 个空间图层 + 非空间表：低于阈值自动全选 / gpkg with 2 spatial layers auto-selects below threshold', async () => {
  const dir = tmpDir('gpkg2')
  try {
    const file = makeGpkg(join(dir, 'two.gpkg'), {
      layers: [
        {
          name: 'roads', geometryType: 'LINESTRING',
          fields: [{ name: 'name', type: 'TEXT' }],
          rows: [{ geometry: { type: 'LineString', coordinates: [[116.3, 39.9], [116.4, 39.95]] }, props: { name: 'A' } }],
        },
        {
          name: 'poi', geometryType: 'POINT',
          fields: [{ name: 'name', type: 'TEXT' }],
          rows: [{ geometry: { type: 'Point', coordinates: [116.31, 39.91] }, props: { name: 'B' } }],
        },
        { name: 'attrs', geometryType: 'Table', fields: [] },
      ],
    })
    const engine = stubEngine()
    const { inspect, plan } = await inspectSource(engine, file, { persistPlan: false })
    assert.equal(inspect.status, 'ready')
    assert.equal(inspect.format, 'gpkg')
    assert.equal(inspect.format === 'gpkg' && inspect.kind, 'vector-layers')
    assert.equal(inspect.layerCount, 3)
    assert.equal(inspect.effectiveSpatialLayers, 2)
    assert.equal(inspect.exceedsThreshold, false)
    assert.equal(inspect.needsSelection, false)
    assert.equal(inspect.threshold, 10)
    assert.equal(plan, null)
    assert.deepEqual(inspect.skipped?.map((s) => s.name), ['attrs'])

    const result = await loadSelectedLayers(engine, {
      inspect, realPath: file, fileName: 'two.gpkg', displayPath: file,
    })
    assert.equal(result.status, 'loaded')
    assert.equal(result.format, 'gpkg')
    assert.equal(result.layers.length, 2)
    assert.deepEqual(result.layers.map((l) => l.candidate.name), ['roads', 'poi'])
    assert.equal(result.skipped.length, 1)
    assert.equal(result.skipped[0].name, 'attrs')
    assert.equal(result.failed.length, 0)
    // 多图层共享 sourceGroup / multiple layers share a sourceGroup
    assert.ok(result.layers[0].sourceGroup)
    assert.equal(result.layers[0].sourceGroup.id, result.layers[1].sourceGroup.id)
    assert.equal(result.layers[0].sourceGroup.fileName, 'two.gpkg')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('GPKG 12 个空间图层超过默认阈值：needs_selection，未指定选层报 LAYER_SELECTION_REQUIRED / gpkg with 12 layers needs selection', async () => {
  const dir = tmpDir('gpkg12')
  try {
    const layers = Array.from({ length: 12 }, (_, i) => ({
      name: `layer_${i}`,
      geometryType: 'POINT',
      fields: [{ name: 'name', type: 'TEXT' }],
      rows: [{ geometry: { type: 'Point', coordinates: [116 + i * 0.01, 39 + i * 0.01] }, props: { name: `L${i}` } }],
    }))
    const file = makeGpkg(join(dir, 'many.gpkg'), { layers })
    const engine = stubEngine()
    const { inspect } = await inspectSource(engine, file, { persistPlan: false })
    assert.equal(inspect.status, 'needs_selection')
    assert.equal(inspect.effectiveSpatialLayers, 12)
    assert.equal(inspect.exceedsThreshold, true)
    assert.equal(inspect.needsSelection, true)
    assert.equal(inspect.threshold, 10)
    assert.equal(inspect.layers.length, 12)
    assert.equal(inspect.layers[0].name, 'layer_0')

    await assertCode(
      () => loadSelectedLayers(engine, { inspect, realPath: file, fileName: 'many.gpkg', displayPath: file }),
      'LAYER_SELECTION_REQUIRED',
    )

    // 显式子集加载 / explicit subset load
    const res = await loadSelectedLayers(
      engine,
      { inspect, realPath: file, fileName: 'many.gpkg', displayPath: file },
      { layers: ['layer_2', 'layer_5'] },
    )
    assert.equal(res.layers.length, 2)
    assert.deepEqual(res.layers.map((l) => l.candidate.name), ['layer_2', 'layer_5'])
    assert.equal(res.failed.length, 0)

    // 单个 layer 参数 / single layer param
    const one = await loadSelectedLayers(
      engine,
      { inspect, realPath: file, fileName: 'many.gpkg', displayPath: file },
      { layer: 'layer_9' },
    )
    assert.deepEqual(one.layers.map((l) => l.candidate.name), ['layer_9'])

    // 未知层 / unknown layer
    await assertCode(
      () => loadSelectedLayers(
        engine,
        { inspect, realPath: file, fileName: 'many.gpkg', displayPath: file },
        { layers: ['nope'] },
      ),
      'LAYER_NOT_FOUND',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('TopoJSON 多 object：≤10 自动全选，>10 需要选层，阈值可配置 / topojson threshold behavior and configurability', async () => {
  const dir = tmpDir('topo')
  try {
    const small = join(dir, 'small.topojson')
    writeFileSync(small, JSON.stringify(sampleTopology(2)))
    const engine = stubEngine()
    const smallInspect = await inspectSource(engine, small, { persistPlan: false })
    assert.equal(smallInspect.inspect.format, 'topojson')
    assert.equal(smallInspect.inspect.status, 'ready')
    assert.equal(smallInspect.inspect.effectiveSpatialLayers, 2)
    assert.deepEqual(smallInspect.inspect.layers.map((l) => l.name), ['pts', 'roads'])
    const smallLoad = await loadSelectedLayers(engine, {
      inspect: smallInspect.inspect, realPath: small, fileName: 'small.topojson', displayPath: small,
    })
    assert.equal(smallLoad.layers.length, 2)
    assert.equal(smallLoad.layers[0].data.geojson.features.length, 2)
    assert.equal(smallLoad.layers[1].data.geojson.features.length, 1)

    const big = join(dir, 'many.topojson')
    writeFileSync(big, JSON.stringify(sampleTopology(12)))
    const bigInspect = await inspectSource(engine, big, { persistPlan: false })
    assert.equal(bigInspect.inspect.status, 'needs_selection')
    assert.equal(bigInspect.inspect.effectiveSpatialLayers, 12)
    assert.equal(bigInspect.inspect.exceedsThreshold, true)
    assert.equal(bigInspect.inspect.threshold, 10)
    assert.equal(bigInspect.inspect.layers.length, 12)
    assert.equal(bigInspect.inspect.layers[11].name, 'layer_11')

    // 显式选层 / explicit selection
    const sel = await loadSelectedLayers(
      engine,
      { inspect: bigInspect.inspect, realPath: big, fileName: 'many.topojson', displayPath: big },
      { layer: 'layer_11' },
    )
    assert.equal(sel.layers.length, 1)
    assert.equal(sel.layers[0].candidate.name, 'layer_11')
    assert.equal(sel.layers[0].data.geojson.features.length, 1)
    assert.equal(sel.layers[0].data.geojson.features[0].properties.idx, 11)

    // 阈值可配置：调低到 2 → 3 层就 needs_selection；调高到 100 → 12 层直接 ready
    const mid = join(dir, 'mid.topojson')
    writeFileSync(mid, JSON.stringify(sampleTopology(3)))
    const low = await inspectSource(engine, mid, { persistPlan: false, threshold: 2 })
    assert.equal(low.inspect.threshold, 2)
    assert.equal(low.inspect.status, 'needs_selection')
    assert.equal(low.inspect.exceedsThreshold, true)
    const high = await inspectSource(engine, big, { persistPlan: false, threshold: 100 })
    assert.equal(high.inspect.threshold, 100)
    assert.equal(high.inspect.status, 'ready')
    assert.equal(high.inspect.exceedsThreshold, false)
    // 非法阈值被 clamp 到合法范围 / invalid thresholds are clamped
    const zero = await inspectSource(engine, mid, { persistPlan: false, threshold: 0 })
    assert.equal(zero.inspect.threshold, 1)
    const huge = await inspectSource(engine, mid, { persistPlan: false, threshold: 10000 })
    assert.equal(huge.inspect.threshold, 100)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveLayerSelection：显式/去重/未知/非空间/超过 50 层/自动选层与 skipped / selection rules', () => {
  const layers = [
    { name: 'a', spatial: true },
    { name: 'b', spatial: true },
    { name: 'meta', spatial: false, note: '非空间内容，跳过' },
  ]
  const inspect = { layers, effectiveSpatialLayers: 2 }

  const auto = resolveLayerSelection(inspect, 10)
  assert.deepEqual(auto, { names: ['a', 'b'], explicit: false, skipped: [{ name: 'meta', reason: '非空间内容，跳过' }] })

  const single = resolveLayerSelection(inspect, 1, { layer: 'a' })
  assert.deepEqual(single, { names: ['a'], explicit: true, skipped: [] })

  const dedupe = resolveLayerSelection(inspect, 10, { layer: 'a', layers: ['a', 'b', ' b ', ''] })
  assert.deepEqual(dedupe, { names: ['a', 'b'], explicit: true, skipped: [] })

  assertCode(() => resolveLayerSelection(inspect, 10, { layers: ['zzz'] }), 'LAYER_NOT_FOUND')
  assertCode(() => resolveLayerSelection(inspect, 10, { layer: 'meta' }), 'INVALID_REQUEST')

  // 即使不超阈值，超过 50 层的显式选择被拒绝 / >50 explicit layers rejected
  const many = {
    layers: Array.from({ length: 55 }, (_, i) => ({ name: `l${i}`, spatial: true })),
    effectiveSpatialLayers: 55,
  }
  const fifty = resolveLayerSelection(many, 10, { layers: many.layers.slice(0, 50).map((l) => l.name) })
  assert.equal(fifty.names.length, 50)
  assertCode(() => resolveLayerSelection(many, 10, { layers: many.layers.map((l) => l.name) }), 'TOO_MANY_LAYERS')
  assertCode(() => resolveLayerSelection(many, 10), 'LAYER_SELECTION_REQUIRED')
  assert.equal(resolveLayerSelection(many, 55).names.length, 55)
})

// ---------- plan-store ----------

function minimalInspect(patch = {}) {
  return {
    ok: true,
    status: 'ready',
    format: 'topojson',
    kind: 'vector-layers',
    fileName: 'a.topojson',
    sourcePath: '/tmp/a.topojson',
    layerCount: 1,
    effectiveSpatialLayers: 1,
    exceedsThreshold: false,
    threshold: 10,
    layers: [{ name: 'pts', spatial: true }],
    ...patch,
  }
}

test('plan-store：常量、runId 格式与临时目录/文件名安全 / constants, run-id format, temp dir and safe file name', () => {
  assert.equal(PLAN_TTL_MS, 10 * 60_000)
  assert.equal(PLAN_MAX_ENTRIES, 64)
  const id = allocateRunId()
  assert.match(id, /^[a-f0-9]{64}$/)

  assert.equal(safeUploadFileName('a/b\\c.geojson'), 'c.geojson')
  assert.equal(safeUploadFileName('../../etc/passwd'), 'passwd')
  assert.equal(safeUploadFileName('..'), 'upload.dat')
  assert.equal(safeUploadFileName(''), 'upload.dat')
  assert.equal(safeUploadFileName('a<b>c:d"e|f?g*.kml'), 'a_b_c_d_e_f_g_.kml')
  assert.equal(safeUploadFileName('中文 地名.mbtiles'), '中文 地名.mbtiles')

  assert.equal(isPathInside('/a/b', '/a/b/c'), true)
  assert.equal(isPathInside('/a/b', '/a/b'), true)
  assert.equal(isPathInside('/a/b', '/a/b2/c'), false)
  assert.equal(isPathInside('/a/b', '/a/c'), false)

  const prep = prepareUploadTemp('data/../evil.shp')
  try {
    assert.match(prep.runId, /^[a-f0-9]{64}$/)
    assert.equal(prep.fileName, 'evil.shp')
    assert.ok(prep.tempDir.startsWith(tmpdir()))
    assert.ok(prep.tempDir.endsWith(`dsh-duckmap-plan-${prep.runId}`))
    assert.equal(existsSync(prep.tempDir), true)
    assert.equal(statSync(prep.tempDir).isDirectory(), true)
    assert.equal(prep.filePath, join(prep.tempDir, 'evil.shp'))

    // 写入后通过计划释放并清理临时目录
    writeFileSync(prep.filePath, 'x')
    const rec = createPlan({
      runId: prep.runId,
      sessionKey: 'sess',
      workspaceOnly: false,
      displayPath: 'evil.shp',
      realPath: prep.filePath,
      fileName: prep.fileName,
      format: 'topojson',
      inspect: minimalInspect(),
      tempDir: prep.tempDir,
      sourceKind: 'upload',
    })
    assert.equal(rec.runId, prep.runId)
    assert.equal(rec.inspect.runId, prep.runId)
    assert.equal(rec.expiresAt - rec.createdAt, PLAN_TTL_MS)
    assert.equal(releasePlan(prep.runId), true)
    assert.equal(existsSync(prep.tempDir), false)
    assert.equal(releasePlan(prep.runId), false)
  } finally {
    rmSync(prep.tempDir, { recursive: true, force: true })
  }
})

test('plan-store：会话绑定、TTL 过期、sweep、非计划目录保护与 LRU 淘汰 / session binding, TTL, sweep, guard and LRU', () => {
  __resetPlanStoreForTests()
  const dir = tmpDir('plan')
  try {
    const file = join(dir, 'f.topojson')
    writeFileSync(file, '{"type":"Topology"}')
    const p = createPlan({
      sessionKey: 'sess-a',
      workspaceOnly: false,
      displayPath: file,
      realPath: file,
      fileName: 'f.topojson',
      format: 'topojson',
      inspect: minimalInspect(),
    })
    assert.equal(planStoreSize(), 1)
    assert.equal(peekPlan(p.runId)?.runId, p.runId)
    assert.equal(getPlan(p.runId, 'sess-a').fileName, 'f.topojson')
    assertCode(() => getPlan(p.runId, 'sess-b'), 'PLAN_EXPIRED')
    assertCode(() => getPlan('not-a-run-id', 'sess-a'), 'PLAN_EXPIRED')
    assertCode(() => getPlan('a'.repeat(64), 'sess-a'), 'PLAN_EXPIRED')

    // 过期后 getPlan 抛 PLAN_EXPIRED 并清理
    peekPlan(p.runId).expiresAt = Date.now() - 1
    assertCode(() => getPlan(p.runId, 'sess-a'), 'PLAN_EXPIRED')
    assert.equal(planStoreSize(), 0)

    // sweepPlans 清理过期条目
    const p2 = createPlan({
      sessionKey: 'sess-a', workspaceOnly: false, displayPath: file, realPath: file,
      fileName: 'f.topojson', format: 'topojson', inspect: minimalInspect(),
    })
    const p3 = createPlan({
      sessionKey: 'sess-a', workspaceOnly: false, displayPath: file, realPath: file,
      fileName: 'f.topojson', format: 'topojson', inspect: minimalInspect(),
    })
    peekPlan(p2.runId).expiresAt = Date.now() - 10
    assert.equal(sweepPlans(), 1)
    assert.equal(peekPlan(p2.runId), undefined)
    assert.ok(peekPlan(p3.runId))
    releasePlan(p3.runId)

    // 非 dsh-duckmap-plan-* 目录即使标了 tempDir 也不会被删除
    const keep = join(dir, 'important')
    mkdirSync(keep)
    writeFileSync(join(keep, 'a.txt'), 'keep')
    const p4 = createPlan({
      sessionKey: 'sess-a', workspaceOnly: false, displayPath: file, realPath: file,
      fileName: 'f.topojson', format: 'topojson', inspect: minimalInspect(), tempDir: keep,
    })
    releasePlan(p4.runId, { removeTemp: true })
    assert.equal(existsSync(join(keep, 'a.txt')), true)

    // LRU 上限 64：插入第 65 个时淘汰最久未访问的
    __resetPlanStoreForTests()
    const runIds = []
    for (let i = 0; i < PLAN_MAX_ENTRIES; i++) {
      const rec = createPlan({
        sessionKey: 'sess-a', workspaceOnly: false, displayPath: file, realPath: file,
        fileName: 'f.topojson', format: 'topojson', inspect: minimalInspect(),
      })
      rec.lastAccess = i
      runIds.push(rec.runId)
    }
    assert.equal(planStoreSize(), PLAN_MAX_ENTRIES)
    const extra = createPlan({
      sessionKey: 'sess-a', workspaceOnly: false, displayPath: file, realPath: file,
      fileName: 'f.topojson', format: 'topojson', inspect: minimalInspect(),
    })
    assert.equal(planStoreSize(), PLAN_MAX_ENTRIES)
    assert.equal(peekPlan(runIds[0]), undefined, '最久未访问的计划应被淘汰')
    assert.ok(peekPlan(runIds[1]))
    assert.ok(peekPlan(extra.runId))
    __resetPlanStoreForTests()
    assert.equal(planStoreSize(), 0)
  } finally {
    __resetPlanStoreForTests()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('plan-store：verifyPlanSource TOCTOU、缺失文件与 workspaceOnly 边界 / TOCTOU, missing and workspace boundary', async () => {
  const dir = tmpDir('toctou')
  try {
    const ws = join(dir, 'ws')
    const outside = join(dir, 'outside')
    mkdirSync(ws)
    mkdirSync(outside)
    const file = join(ws, 'a.topojson')
    writeFileSync(file, '{"type":"Topology"}')

    const basePlan = {
      runId: allocateRunId(), sessionKey: 'sess', createdAt: 0, lastAccess: 0, expiresAt: 0,
      workspaceOnly: false, displayPath: file, realPath: file, fileName: 'a.topojson',
      format: 'topojson', inspect: minimalInspect(), sourceKind: 'local',
    }
    assert.equal(await verifyPlanSource(basePlan), file)
    assert.equal(verifyPlanSourceSync(basePlan), file)

    // 文件被删除 → FILE_NOT_FOUND
    const del = join(ws, 'gone.topojson')
    writeFileSync(del, 'x')
    const delPlan = { ...basePlan, realPath: del, displayPath: del }
    unlinkSync(del)
    await assertCode(() => verifyPlanSource(delPlan), 'FILE_NOT_FOUND')
    assertCode(() => verifyPlanSourceSync(delPlan), 'FILE_NOT_FOUND')

    // 替换为指向其他文件的符号链接 → CORRUPT_FILE
    const victim = join(ws, 'victim.topojson')
    const other = join(outside, 'other.topojson')
    writeFileSync(victim, '{"type":"Topology"}')
    writeFileSync(other, '{"type":"Topology"}')
    const victimPlan = { ...basePlan, realPath: victim, displayPath: victim }
    unlinkSync(victim)
    symlinkSync(other, victim)
    await assertCode(() => verifyPlanSource(victimPlan), 'CORRUPT_FILE')
    assertCode(() => verifyPlanSourceSync(victimPlan), 'CORRUPT_FILE')

    // workspaceOnly：真实路径在工作区外 → PATH_OUTSIDE_WORKSPACE
    const outFile = join(outside, 'out.topojson')
    writeFileSync(outFile, '{"type":"Topology"}')
    const escapePlan = { ...basePlan, workspaceOnly: true, workspaceRoot: ws, realPath: outFile, displayPath: outFile }
    await assertCode(() => verifyPlanSource(escapePlan), 'PATH_OUTSIDE_WORKSPACE')
    assertCode(() => verifyPlanSourceSync(escapePlan), 'PATH_OUTSIDE_WORKSPACE')

    // 工作区内文件通过
    const okPlan = { ...basePlan, workspaceOnly: true, workspaceRoot: ws }
    assert.equal(await verifyPlanSource(okPlan), file)
    assert.equal(verifyPlanSourceSync(okPlan), file)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- 伴随文件与工作区边界 ----------

test('validateFormatCompanions：TAB/MIF 必需兄弟文件与 workspaceOnly 符号链接校验 / tab/mif sidecars', async () => {
  const dir = tmpDir('sidecar')
  try {
    const ws = join(dir, 'ws')
    const outside = join(dir, 'outside')
    mkdirSync(ws)
    mkdirSync(outside)

    // TAB 缺 .dat/.id/.map → CORRUPT_FILE
    const tab = join(ws, 'roads.tab')
    writeFileSync(tab, '!table')
    await assertCode(() => validateFormatCompanions('tab', tab), 'CORRUPT_FILE')
    writeFileSync(join(ws, 'roads.dat'), 'd')
    writeFileSync(join(ws, 'roads.id'), 'i')
    await assertCode(() => validateFormatCompanions('tab', join(ws, 'roads.tab')), 'CORRUPT_FILE')
    writeFileSync(join(ws, 'roads.map'), 'm')
    await validateFormatCompanions('tab', tab)

    // 兄弟文件是目录 → CORRUPT_FILE
    const dirTab = join(ws, 'dir.tab')
    writeFileSync(dirTab, '!table')
    writeFileSync(join(ws, 'dir.id'), 'i')
    writeFileSync(join(ws, 'dir.map'), 'm')
    mkdirSync(join(ws, 'dir.dat'))
    await assertCode(() => validateFormatCompanions('tab', dirTab), 'CORRUPT_FILE')

    // MIF 缺 .mid → CORRUPT_FILE；补齐后通过
    const mif = join(ws, 'roads.mif')
    writeFileSync(mif, 'Version 300')
    await assertCode(() => validateFormatCompanions('mif', mif), 'CORRUPT_FILE')
    writeFileSync(join(ws, 'roads.mid'), 'mid')
    await validateFormatCompanions('mif', mif)

    // workspaceOnly：兄弟文件符号链接逃逸 → PATH_OUTSIDE_WORKSPACE
    const outDat = join(outside, 'evil.dat')
    writeFileSync(outDat, 'x')
    const sneaky = join(ws, 'sneaky.tab')
    writeFileSync(sneaky, '!table')
    writeFileSync(join(ws, 'sneaky.id'), 'i')
    writeFileSync(join(ws, 'sneaky.map'), 'm')
    symlinkSync(outDat, join(ws, 'sneaky.dat'))
    await assertCode(
      () => validateFormatCompanions('tab', sneaky, { workspaceOnly: true, workspaceRoot: ws }),
      'PATH_OUTSIDE_WORKSPACE',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('validateFormatCompanions：.gdb 目录结构、符号链接逃逸与 inspectSource 主文件逃逸 / gdb directory checks', async () => {
  const dir = tmpDir('gdb')
  try {
    const ws = join(dir, 'ws')
    const outside = join(dir, 'outside')
    mkdirSync(ws)
    mkdirSync(outside)

    // 普通文件冒充 .gdb → CORRUPT_FILE
    const fakeFile = join(ws, 'fake.gdb')
    writeFileSync(fakeFile, 'not a dir')
    await assertCode(() => validateFormatCompanions('gdb', fakeFile), 'CORRUPT_FILE')

    // 空目录 → CORRUPT_FILE
    const emptyDir = join(ws, 'empty.gdb')
    mkdirSync(emptyDir)
    await assertCode(() => validateFormatCompanions('gdb', emptyDir), 'CORRUPT_FILE')

    // 有 gdbtable 的有效目录通过
    const goodDir = join(ws, 'good.gdb')
    mkdirSync(goodDir)
    writeFileSync(join(goodDir, 'a00000001.gdbtable'), 'x')
    await validateFormatCompanions('gdb', goodDir, { workspaceOnly: true, workspaceRoot: ws })

    // 缺失路径 → FILE_NOT_FOUND
    await assertCode(() => validateFormatCompanions('gdb', join(ws, 'missing.gdb')), 'FILE_NOT_FOUND')

    // workspaceOnly：目录内符号链接指向工作区外 → PATH_OUTSIDE_WORKSPACE
    const escapeDir = join(ws, 'escape.gdb')
    mkdirSync(escapeDir)
    writeFileSync(join(escapeDir, 'a00000001.gdbtable'), 'x')
    const outFile = join(outside, 'secret.txt')
    writeFileSync(outFile, 'secret')
    symlinkSync(outFile, join(escapeDir, 'link.txt'))
    await assertCode(
      () => validateFormatCompanions('gdb', escapeDir, { workspaceOnly: true, workspaceRoot: ws }),
      'PATH_OUTSIDE_WORKSPACE',
    )

    // workspaceOnly：.gdb 目录自身是符号链接指向工作区外 → PATH_OUTSIDE_WORKSPACE
    const outGdb = join(outside, 'real.gdb')
    mkdirSync(outGdb)
    writeFileSync(join(outGdb, 'a00000001.gdbtable'), 'x')
    const linkGdb = join(ws, 'link.gdb')
    symlinkSync(outGdb, linkGdb)
    await assertCode(
      () => validateFormatCompanions('gdb', linkGdb, { workspaceOnly: true, workspaceRoot: ws }),
      'PATH_OUTSIDE_WORKSPACE',
    )

    // inspectSource：workspaceOnly 下主文件符号链接逃逸 → PATH_OUTSIDE_WORKSPACE
    const outTopo = join(outside, 'data.topojson')
    writeFileSync(outTopo, JSON.stringify(sampleTopology(2)))
    const linkTopo = join(ws, 'link.topojson')
    symlinkSync(outTopo, linkTopo)
    const engine = stubEngine()
    await assertCode(
      () => inspectSource(engine, linkTopo, { persistPlan: false, workspaceOnly: true, workspaceRoot: ws }),
      'PATH_OUTSIDE_WORKSPACE',
    )
    // workspaceOnly 但未提供 workspaceRoot → PATH_OUTSIDE_WORKSPACE
    await assertCode(
      () => inspectSource(engine, linkTopo, { persistPlan: false, workspaceOnly: true }),
      'PATH_OUTSIDE_WORKSPACE',
    )
    // 工作区内的真实文件通过
    const inTopo = join(ws, 'in.topojson')
    writeFileSync(inTopo, JSON.stringify(sampleTopology(2)))
    const ok = await inspectSource(engine, inTopo, { persistPlan: false, workspaceOnly: true, workspaceRoot: ws })
    assert.equal(ok.inspect.status, 'ready')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- 上传限制常量与文案 ----------

test('upload-limits：常量与引导文案 / constants and guidance texts', () => {
  assert.equal(MAX_BROWSER_UPLOAD_BYTES, 32 * 1024 * 1024)
  assert.equal(MAX_IMPORT_BODY_BYTES, 48 * 1024 * 1024)
  assert.equal(MAX_INSPECT_BODY_BYTES, 64 * 1024)
  assert.equal(MAX_LAYER_ACTION_BODY_BYTES, 64 * 1024)
  assert.equal(MAX_LOCAL_TEXT_BYTES, 64 * 1024 * 1024)
  assert.equal(MAX_VECTOR_FEATURES, 2_000_000)
  assert.deepEqual([...GIS_LOCAL_ONLY_EXTS], ['.gdb'])
  assert.equal(formatMb(0), '0MB')
  assert.equal(formatMb(1536 * 1024), '1.5MB')
  assert.equal(formatMb(250 * 1024 * 1024), '250MB')

  const upload = uploadLimitGuide('big.mbtiles', 40 * 1024 * 1024)
  assert.match(upload, /40\.0MB/)
  assert.match(upload, /32MB/)
  assert.match(upload, /big\.mbtiles/)
  assert.match(upload, /工作区/)
  assert.match(upload, /本地路径/)
  const noSize = uploadLimitGuide('a.parquet')
  assert.match(noSize, /a\.parquet/)
  assert.doesNotMatch(noSize, /MB 超过/)

  const gdb = gdbUploadGuide('city.gdb')
  assert.match(gdb, /city\.gdb/)
  assert.match(gdb, /File Geodatabase/)
  assert.match(gdb, /工作区/)
})

// ---------- HTTP 路由：inspect-file / load-local / import ----------

test('HTTP /webgis/inspect-file：返回计划与 runId，阈值配置生效，超 64KB 拒绝 / inspect-file endpoint', async () => {
  const dir = tmpDir('http-inspect')
  try {
    const many = join(dir, 'many.topojson')
    writeFileSync(many, JSON.stringify(sampleTopology(12)))
    const three = join(dir, 'three.topojson')
    writeFileSync(three, JSON.stringify(sampleTopology(3)))

    // 默认阈值 10：12 层 → needs_selection
    const r1 = await callRoute(handleInspectFile, '/webgis/inspect-file', { path: many }, { workDir: dir })
    assert.equal(r1.status, 200)
    assert.equal(r1.body.ok, true)
    assert.equal(r1.body.status, 'needs_selection')
    assert.equal(r1.body.threshold, 10)
    assert.equal(r1.body.effectiveSpatialLayers, 12)
    assert.equal(r1.body.exceedsThreshold, true)
    assert.match(r1.body.runId, /^[a-f0-9]{64}$/)
    assert.ok(peekPlan(r1.body.runId), '应写入 plan-store')
    releasePlan(r1.body.runId)

    // api.config.multiLayerThreshold = 2：3 层 → needs_selection threshold 2
    const r2 = await callRoute(handleInspectFile, '/webgis/inspect-file', { path: three }, { workDir: dir, config: { multiLayerThreshold: 2 } })
    assert.equal(r2.status, 200)
    assert.equal(r2.body.status, 'needs_selection')
    assert.equal(r2.body.threshold, 2)
    releasePlan(r2.body.runId)

    // api.config.multiLayerThreshold = 100：12 层 → ready
    const r3 = await callRoute(handleInspectFile, '/webgis/inspect-file', { path: many }, { workDir: dir, config: { multiLayerThreshold: 100 } })
    assert.equal(r3.status, 200)
    assert.equal(r3.body.status, 'ready')
    assert.equal(r3.body.threshold, 100)
    assert.equal(r3.body.exceedsThreshold, false)
    releasePlan(r3.body.runId)

    // 非法阈值 0 → clamp 到 1
    const r4 = await callRoute(handleInspectFile, '/webgis/inspect-file', { path: three }, { workDir: dir, config: { multiLayerThreshold: 0 } })
    assert.equal(r4.body.threshold, 1)
    assert.equal(r4.body.status, 'needs_selection')
    releasePlan(r4.body.runId)

    // 缺少 path / 文件不存在 / 超 64KB
    const bad = await callRoute(handleInspectFile, '/webgis/inspect-file', {}, { workDir: dir })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.code, 'INVALID_REQUEST')
    const missing = await callRoute(handleInspectFile, '/webgis/inspect-file', { path: join(dir, 'nope.topojson') }, { workDir: dir })
    assert.equal(missing.status, 404)
    assert.equal(missing.body.code, 'FILE_NOT_FOUND')
    const huge = await callRoute(handleInspectFile, '/webgis/inspect-file', { path: many, pad: 'x'.repeat(70 * 1024) }, { workDir: dir })
    assert.equal(huge.status, 400)

    // workspaceOnly 无会话工作区 → 403
    const noWs = await callRoute(handleInspectFile, '/webgis/inspect-file', { path: many, workspaceOnly: true }, { workDir: null })
    assert.equal(noWs.status, 403)
    assert.equal(noWs.body.code, 'PATH_OUTSIDE_WORKSPACE')
  } finally {
    __resetPlanStoreForTests()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('HTTP /webgis/load-local：首次 needs_selection，二次按 runId+layers 加载并清理计划，跨会话拒绝 / load-local selection flow', async () => {
  const dir = tmpDir('http-load')
  try {
    const many = join(dir, 'many.topojson')
    writeFileSync(many, JSON.stringify(sampleTopology(12)))

    // 首次未选层 → needs_selection + runId，不加载任何图层
    const first = await callRoute(handleLoadLocal, '/webgis/load-local', { path: many }, { workDir: dir })
    assert.equal(first.status, 200)
    assert.equal(first.body.status, 'needs_selection')
    assert.equal(first.body.ok, true)
    const runId = first.body.runId
    assert.match(runId, /^[a-f0-9]{64}$/)
    assert.equal(first.body.layers.length, 12)
    assert.equal(first.state.layers.length, 0)
    assert.ok(peekPlan(runId))

    // 其他会话拿同一 runId → 400 PLAN_EXPIRED
    const cross = await callRoute(handleLoadLocal, '/webgis/load-local', { runId, layers: ['pts'] }, { workDir: dir, sessionId: 'other-sess' })
    assert.equal(cross.status, 400)
    assert.equal(cross.body.code, 'PLAN_EXPIRED')

    // 同会话二次提交（不传 path）→ 加载选中子集
    const loadState = emptyWebgisState()
    const second = await callRoute(
      handleLoadLocal, '/webgis/load-local',
      { runId, layers: ['pts', 'layer_2'] },
      { workDir: dir, state: loadState },
    )
    assert.equal(second.status, 200)
    assert.equal(second.body.status, 'loaded')
    assert.equal(second.body.format, 'topojson')
    assert.equal(second.body.layers.length, 2)
    assert.deepEqual(second.body.layers.map((l) => l.name), ['pts', 'layer_2'])
    assert.ok(second.body.layerId)
    assert.equal(loadState.layers.length, 2)
    assert.equal(second.body.layers[0].sourcePath, many)
    assert.equal(peekPlan(runId), undefined, '加载成功后计划应被释放')

    // 计划已释放：再提交 → 400 PLAN_EXPIRED
    const replay = await callRoute(handleLoadLocal, '/webgis/load-local', { runId, layers: ['pts'] }, { workDir: dir })
    assert.equal(replay.status, 400)
    assert.equal(replay.body.code, 'PLAN_EXPIRED')
    assert.equal(planStoreSize(), 0)

    // 阈值调高到 100：首次提交直接自动全选加载 / config threshold 100 loads directly
    const auto = await callRoute(
      handleLoadLocal, '/webgis/load-local', { path: many },
      { workDir: dir, config: { multiLayerThreshold: 100 } },
    )
    assert.equal(auto.status, 200)
    assert.equal(auto.body.status, 'loaded')
    assert.equal(auto.body.layers.length, 12)
    assert.equal(auto.state.layers.length, 12)
    assert.equal(planStoreSize(), 0)

    // 未知层 → 400 LAYER_NOT_FOUND
    const sel = await callRoute(handleLoadLocal, '/webgis/load-local', { path: many, layer: 'ghost' }, { workDir: dir })
    assert.equal(sel.status, 400)
    assert.equal(sel.body.code, 'LAYER_NOT_FOUND')
  } finally {
    __resetPlanStoreForTests()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('HTTP /webgis/import：base64 多图层二次提交不重传 data，临时目录随计划清理；超 32MB 拒绝 / import upload flow and 32MB guard', async () => {
  const dir = tmpDir('http-import')
  try {
    const topo = Buffer.from(JSON.stringify(sampleTopology(12)), 'utf8')
    const firstState = emptyWebgisState()
    const first = await callRoute(
      handleImport, '/webgis/import',
      { name: 'many.topojson', data: topo.toString('base64') },
      { workDir: dir, state: firstState },
    )
    assert.equal(first.status, 200)
    assert.equal(first.body.status, 'needs_selection')
    assert.equal(first.body.format, 'topojson')
    const runId = first.body.runId
    assert.ok(peekPlan(runId))
    const tempDir = join(tmpdir(), `dsh-duckmap-plan-${runId}`)
    assert.equal(existsSync(tempDir), true, '上传临时目录应存在')
    assert.equal(firstState.layers.length, 0)

    // 二次提交只传 runId + layers
    const secondState = emptyWebgisState()
    const second = await callRoute(
      handleImport, '/webgis/import',
      { runId, layers: ['roads', 'layer_3'] },
      { workDir: dir, state: secondState },
    )
    assert.equal(second.status, 200)
    assert.equal(second.body.status, 'loaded')
    assert.equal(second.body.layers.length, 2)
    assert.deepEqual(second.body.layers.map((l) => l.name), ['roads', 'layer_3'])
    assert.equal(secondState.layers.length, 2)
    assert.equal(existsSync(tempDir), false, '加载后临时目录应被删除')
    assert.equal(peekPlan(runId), undefined)

    // 全部选中 12 层也可加载 / selecting all 12 works
    const all = await callRoute(
      handleImport, '/webgis/import',
      { name: 'all.topojson', data: topo.toString('base64') },
      { workDir: dir },
    )
    assert.equal(all.body.status, 'needs_selection')
    const allRunId = all.body.runId
    const allLayers = all.body.layers.map((l) => l.name)
    const loadedAll = await callRoute(
      handleImport, '/webgis/import', { runId: allRunId, layers: allLayers }, { workDir: dir },
    )
    assert.equal(loadedAll.status, 200)
    assert.equal(loadedAll.body.status, 'loaded')
    assert.equal(loadedAll.body.layers.length, 12)
    assert.equal(existsSync(join(tmpdir(), `dsh-duckmap-plan-${allRunId}`)), false)

    // 超过 32MB 的文件：400 FILE_TOO_LARGE + 引导文案，且不创建 plan
    const big = Buffer.alloc(MAX_BROWSER_UPLOAD_BYTES + 1024 * 1024, 0x41)
    const rejected = await callRoute(
      handleImport, '/webgis/import', { name: 'huge.mbtiles', data: big.toString('base64') },
      { workDir: dir },
    )
    assert.equal(rejected.status, 400)
    assert.equal(rejected.body.code, 'FILE_TOO_LARGE')
    assert.match(rejected.body.message, /32MB/)
    assert.match(rejected.body.message, /huge\.mbtiles/)
    assert.match(rejected.body.message, /工作区/)
    assert.equal(planStoreSize(), 0)

    // 缺少 data → 400
    const noData = await callRoute(handleImport, '/webgis/import', { name: 'a.topojson' }, { workDir: dir })
    assert.equal(noData.status, 400)
  } finally {
    __resetPlanStoreForTests()
    rmSync(dir, { recursive: true, force: true })
  }
})
