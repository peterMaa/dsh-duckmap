import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  collectWhereIdentifiers,
  compileWhereToDuckSql,
  evaluateWhereExpr,
  parseWhereExpr,
  WhereExprError,
} from '../lib/where-expr.js'
import {
  applySelectionSetOp,
  handleBasemapSync,
  handleExportSelectedFeatures,
  handleLayerFields,
  handleSelectAttr,
  handleSelectClear,
  handleSelectSpatial,
  normalizeIndexList,
  sanitizeExportGeoJsonName,
} from '../lib/routes-selection.js'
import { makeResultLayer } from '../lib/geo-processing.js'
import { json, jsonError, safeJsonStringify } from '../lib/http-utils.js'
import { sanitizeValue } from '../lib/postgis.js'
import { emptyWebgisState } from '../lib/session-state.js'

// ---- 辅助：模拟 HTTP req/res ----

function mockReq(bodyObj, headers = {}) {
  const ee = new EventEmitter()
  ee.headers = headers
  ee.destroy = () => {}
  const payload = bodyObj === undefined ? '' : (typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj))
  queueMicrotask(() => {
    if (payload) ee.emit('data', Buffer.from(payload, 'utf8'))
    ee.emit('end')
  })
  return ee
}

function mockRes() {
  let resolveDone
  const done = new Promise((r) => { resolveDone = r })
  const res = {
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
    async text() {
      await done
      return this.rawBody
    },
  }
  return res
}

// =========================================================================
// 1. where-expr.ts：词法 / 解析 / 内存求值 / DuckDB 编译 / 安全拦截
// =========================================================================

test('parseWhereExpr + evaluateWhereExpr：比较运算符、负数、科学计数与单引号转义', () => {
  const row = { pop_est: 1400000000, score: -99, ratio: 1.5e2, name: "O'Brien", flag: true }

  assert.equal(evaluateWhereExpr(parseWhereExpr('pop_est > 1000000000'), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr('pop_est >= 1400000000'), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr('pop_est < 1400000000'), row), false)
  assert.equal(evaluateWhereExpr(parseWhereExpr('score = -99'), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr('score <> 0'), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr('score != -99'), row), false)
  assert.equal(evaluateWhereExpr(parseWhereExpr('ratio <= 150'), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr("name = 'O''Brien'"), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr('flag = TRUE'), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr('flag = FALSE'), row), false)
})

test('evaluateWhereExpr：逻辑优先级 AND > OR、括号分组与 NOT 三值逻辑', () => {
  const row = { a: 1, b: 2, c: null }

  // a = 1 OR b = 999 AND a = 0 → a = 1 OR (false) → true
  assert.equal(evaluateWhereExpr(parseWhereExpr('a = 1 OR b = 999 AND a = 0'), row), true)
  // (a = 1 OR b = 999) AND a = 0 → false
  assert.equal(evaluateWhereExpr(parseWhereExpr('(a = 1 OR b = 999) AND a = 0'), row), false)
  assert.equal(evaluateWhereExpr(parseWhereExpr('NOT (a = 2)'), row), true)

  // SQL 三值逻辑：NULL 比较返回 UNKNOWN（顶层 WHERE 为 false），NOT UNKNOWN 仍为 UNKNOWN（false）
  assert.equal(evaluateWhereExpr(parseWhereExpr('c = NULL'), row), false)
  assert.equal(evaluateWhereExpr(parseWhereExpr('NOT (c = 1)'), row), false)
  assert.equal(evaluateWhereExpr(parseWhereExpr('c = 1 OR a = 1'), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr('c = 1 AND a = 2'), row), false)
  assert.equal(evaluateWhereExpr(parseWhereExpr('c IS NULL'), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr('c IS NOT NULL'), row), false)
  assert.equal(evaluateWhereExpr(parseWhereExpr('a IS NOT NULL'), row), true)
})

test('evaluateWhereExpr：LIKE / NOT LIKE / ILIKE / NOT ILIKE（含正则特殊字符转义）', () => {
  const row = { city: '北京市(朝阳区)', code: 'AbC.123' }

  assert.equal(evaluateWhereExpr(parseWhereExpr("city LIKE '北京%'"), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr("city LIKE '北京_(朝阳区)'"), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr("city NOT LIKE '%上海%'"), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr("code LIKE 'abc.%'"), row), false)
  assert.equal(evaluateWhereExpr(parseWhereExpr("code ILIKE 'abc.%'"), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr("code NOT ILIKE 'xyz%'"), row), true)
  // '.' 必须按字面点号匹配而非正则任意字符
  assert.equal(evaluateWhereExpr(parseWhereExpr("code LIKE 'AbC.123'"), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr("code LIKE 'AbC.123'"), { code: 'AbCX123' }), false)
})

test('evaluateWhereExpr：IN / NOT IN 与 BETWEEN', () => {
  const row = { region: 'Europe', gdp: 500, empty: null }

  assert.equal(evaluateWhereExpr(parseWhereExpr("region IN ('Asia', 'Europe', 'Africa')"), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr("region NOT IN ('Asia', 'Africa')"), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr("region NOT IN ('Asia', NULL)"), row), false) // SQL 3VL
  assert.equal(evaluateWhereExpr(parseWhereExpr("empty IN ('Europe')"), row), false)
  assert.equal(evaluateWhereExpr(parseWhereExpr('gdp BETWEEN 100 AND 500'), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr('gdp NOT BETWEEN 600 AND 800'), row), true)
})

test('evaluateWhereExpr：白名单标量函数与算术表达式', () => {
  const row = { name: '  Sweden  ', delta: -12.345, a: 10, b: 4, opt: null }

  assert.equal(evaluateWhereExpr(parseWhereExpr("LOWER(TRIM(name)) = 'sweden'"), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr("UPPER(TRIM(name)) = 'SWEDEN'"), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr('LENGTH(TRIM(name)) = 6'), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr('ABS(delta) > 12'), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr('ROUND(ABS(delta), 1) = 12.3'), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr('ROUND(delta) = -12'), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr("COALESCE(opt, 'fallback') = 'fallback'"), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr('(a + b) * 2 = 28'), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr('a / 0 = 1'), row), false)
})

test('中文列名、双引号标识符与标识符收集', () => {
  const row = { 省份: '宁夏回族自治区', '总 投资(亿元)': 45.6, '含"引号': 'ok' }
  const ast = parseWhereExpr(`省份 LIKE '宁夏%' AND "总 投资(亿元)" >= 40 AND "含""引号" = 'ok'`)

  assert.deepEqual(collectWhereIdentifiers(ast), ['省份', '总 投资(亿元)', '含"引号'])
  assert.equal(evaluateWhereExpr(ast, row), true)
})

test('compileWhereToDuckSql：安全转义与白名单字段校验', () => {
  const allowed = new Set(['name', 'pop_est', '省份', '含"引号'])
  const ast = parseWhereExpr(
    `LOWER(name) = 'o''brien' AND pop_est >= -99 AND 省份 LIKE '%宁夏%' AND "含""引号" IS NOT NULL`,
  )
  const sql = compileWhereToDuckSql(ast, allowed)
  assert.match(sql, /LOWER\("name"\) = 'o''brien'/)
  assert.match(sql, /"pop_est" >= -99/)
  assert.match(sql, /CAST\("省份" AS VARCHAR\) LIKE CAST\('%宁夏%' AS VARCHAR\)/)
  assert.match(sql, /"含""引号" IS NOT NULL/)

  // 未知字段直接拒绝
  assert.throws(
    () => compileWhereToDuckSql(parseWhereExpr('unknown_col = 1'), allowed),
    (err) => err instanceof WhereExprError && err.message.includes('未知字段'),
  )
})

test('parseWhereExpr：拦截 SQL 注入、非法函数与恶意语法', () => {
  const badExprs = [
    '',
    '   ',
    'a = 1; DROP TABLE users',
    'a = 1 -- comment',
    'a = 1 /* block */',
    'id IN (SELECT id FROM secret)',
    '(SELECT 1) = 1',
    "read_csv('/etc/passwd') = 1",
    'system(1) = 1',
    'SELECT = 1',
    'a IN ()',
    "a = 'unclosed",
    '"unclosed = 1',
    '(a = 1',
    'a = 1)',
    'LOWER(a, b) = 1',
  ]
  for (const expr of badExprs) {
    assert.throws(
      () => parseWhereExpr(expr),
      (err) => err instanceof WhereExprError,
      `应拒绝非法表达式：${expr}`,
    )
  }
})

// =========================================================================
// 2. routes-selection.ts：集合运算、文件名净化与路由端到端单测
// =========================================================================

test('applySelectionSetOp + normalizeIndexList + sanitizeExportGeoJsonName', () => {
  assert.deepEqual(normalizeIndexList([3, 1, 1, -2, '2', 99, NaN], 10), [1, 2, 3])
  assert.deepEqual(applySelectionSetOp([1, 2, 5], [2, 3, 4], 'new'), [2, 3, 4])
  assert.deepEqual(applySelectionSetOp([1, 2, 5], [2, 3, 4], 'add'), [1, 2, 3, 4, 5])
  assert.deepEqual(applySelectionSetOp([1, 2, 5], [2, 3, 4], 'remove'), [1, 5])
  assert.deepEqual(applySelectionSetOp([1, 2, 5], [2, 3, 4], 'subset'), [2])

  assert.equal(sanitizeExportGeoJsonName(undefined, 'Countries'), 'Countries_export.geojson')
  assert.equal(sanitizeExportGeoJsonName('my_result.geojson', 'Countries'), 'my_result.geojson')
  assert.equal(sanitizeExportGeoJsonName('../../evil/name', 'Countries'), '_.._evil_name.geojson')
  assert.equal(sanitizeExportGeoJsonName('   ', '宁夏县区'), '宁夏县区_export.geojson')
})

test('routes-selection：basemap / layer-fields / select-attr / select-spatial / select-clear / export-selected-features', async () => {
  const state = emptyWebgisState()
  const fc = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [106.2, 38.4] },
        properties: { name: '银川', pop: 280, region: '宁夏' },
      },
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [105.2, 37.5] },
        properties: { name: '中卫', pop: 110, region: '宁夏' },
      },
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [116.4, 39.9] },
        properties: { name: '北京', pop: 2180, region: '华北' },
      },
    ],
  }
  const layer = makeResultLayer({ id: 'cities', name: '城市点', geojson: fc, source: 'import' })
  state.layers = [layer]

  const workDir = mkdtempSync(join(tmpdir(), 'duckmap-sel-export-'))
  let activatedCount = 0
  const seqs = { pickSeq: 0, importSeq: 0, exportSeq: 0, navigateSeq: 0, basemapSeq: 0, referenceSeq: 0 }
  const makeApi = (withWorkspace) => ({
    ctx: {
      get: (name) => {
        if (!withWorkspace) return undefined
        if (name === 'workspaceRegistry') {
          return { list: () => [{ path: workDir, sessionIds: ['sess-1'] }] }
        }
        return undefined
      },
      logger: { info: () => {}, warn: () => {} },
    },
    seqs,
    bumpActivateGis: () => { activatedCount += 1 },
  })

  try {
    // 1) handleBasemapSync
    const bmRes = mockRes()
    handleBasemapSync(
      mockReq({ id: 'amap-img', name: '高德影像', kind: 'raster', crs: 'GCJ02', tileSize: 256 }),
      bmRes,
      new URL('http://localhost/webgis/basemap'),
      '/webgis/basemap',
      'sess-1',
      state,
      makeApi(true),
    )
    const bmBody = await bmRes.json()
    assert.equal(bmRes.status, 200)
    assert.equal(bmBody.ok, true)
    assert.equal(bmBody.basemap.id, 'amap-img')
    assert.equal(bmBody.basemap.source, 'client')

    // 2) handleLayerFields（含唯一值）
    const fieldsRes = mockRes()
    handleLayerFields(
      mockReq(),
      fieldsRes,
      new URL('http://localhost/webgis/layer-fields?id=cities&sampleField=region'),
      '/webgis/layer-fields',
      'sess-1',
      state,
      makeApi(true),
    )
    const fieldsBody = await fieldsRes.json()
    assert.equal(fieldsRes.status, 200)
    assert.equal(fieldsBody.ok, true)
    assert.deepEqual(fieldsBody.fields.find((f) => f.name === 'pop'), { name: 'pop', type: 'number' })
    assert.deepEqual(fieldsBody.samples, ['华北', '宁夏'])

    // 3) handleSelectAttr：new → add → subset → remove
    const attrRes1 = mockRes()
    handleSelectAttr(
      mockReq({ layerId: 'cities', where: "region = '宁夏'", selectionType: 'new' }),
      attrRes1,
      new URL('http://localhost/webgis/select-attr'),
      '/webgis/select-attr',
      'sess-1',
      state,
      makeApi(true),
    )
    const attrBody1 = await attrRes1.json()
    assert.equal(attrRes1.status, 200)
    assert.deepEqual(attrBody1.rowIndices, [0, 1])
    assert.equal(attrBody1.totalCount, 2)
    assert.equal(attrBody1.previewFeatures.length, 2)

    const attrRes2 = mockRes()
    handleSelectAttr(
      mockReq({
        layerId: 'cities',
        where: 'pop > 200',
        selectionType: 'subset',
        currentRowIndices: attrBody1.rowIndices,
      }),
      attrRes2,
      new URL('http://localhost/webgis/select-attr'),
      '/webgis/select-attr',
      'sess-1',
      state,
      makeApi(true),
    )
    const attrBody2 = await attrRes2.json()
    assert.deepEqual(attrBody2.rowIndices, [0])

    // 4) handleSelectSpatial：仅覆盖宁夏矩形（new + remove 无既有选区防反向新增 + remove 精确移除）
    const nxPoly = {
      type: 'Polygon',
      coordinates: [[[104, 37], [107, 37], [107, 39], [104, 39], [104, 37]]],
    }
    const spRes = mockRes()
    handleSelectSpatial(
      mockReq({ geometry: nxPoly, mode: 'new' }),
      spRes,
      new URL('http://localhost/webgis/select-spatial'),
      '/webgis/select-spatial',
      'sess-1',
      state,
      makeApi(true),
    )
    const spBody = await spRes.json()
    assert.equal(spRes.status, 200)
    assert.equal(spBody.results.length, 1)
    assert.deepEqual(spBody.results[0].rowIndices, [0, 1])

    // mode='remove' 且该层不在 currentSelections 中：结果必须为空，不能反向新增选中
    const spRmEmptyRes = mockRes()
    handleSelectSpatial(
      mockReq({ geometry: nxPoly, mode: 'remove', currentSelections: {} }),
      spRmEmptyRes,
      new URL('http://localhost/webgis/select-spatial'),
      '/webgis/select-spatial',
      'sess-1',
      state,
      makeApi(true),
    )
    const spRmEmptyBody = await spRmEmptyRes.json()
    assert.equal(spRmEmptyRes.status, 200)
    assert.deepEqual(spRmEmptyBody.results[0].rowIndices, [])
    assert.equal(spRmEmptyBody.results[0].totalCount, 0)

    // mode='remove' 且该层原有 [0, 1, 2]：移除宁夏 [0, 1] 后仅剩北京 [2]
    const spRmRes = mockRes()
    handleSelectSpatial(
      mockReq({ geometry: nxPoly, mode: 'remove', currentSelections: { cities: { rowIndices: [0, 1, 2] } } }),
      spRmRes,
      new URL('http://localhost/webgis/select-spatial'),
      '/webgis/select-spatial',
      'sess-1',
      state,
      makeApi(true),
    )
    const spRmBody = await spRmRes.json()
    assert.equal(spRmRes.status, 200)
    assert.deepEqual(spRmBody.results[0].rowIndices, [2])
    assert.equal(spRmBody.results[0].totalCount, 1)

    // 5) handleExportSelectedFeatures：无工作区必须 400 明确报错（绝不回退 process.cwd）
    const noWsRes = mockRes()
    handleExportSelectedFeatures(
      mockReq({ items: [{ layerId: 'cities', rowIndices: [0, 1] }] }),
      noWsRes,
      new URL('http://localhost/webgis/export-selected-features'),
      '/webgis/export-selected-features',
      'sess-1',
      state,
      makeApi(false),
    )
    const noWsBody = await noWsRes.json()
    assert.equal(noWsRes.status, 400)
    assert.equal(noWsBody.ok, false)
    assert.match(noWsBody.message, /未检测到当前会话绑定的本地工作区目录/)

    // 6) handleExportSelectedFeatures：绑定工作区后写出 GeoJSON 并自动作为新图层上图
    const expRes = mockRes()
    handleExportSelectedFeatures(
      mockReq({ items: [{ layerId: 'cities', rowIndices: [0, 1] }] }),
      expRes,
      new URL('http://localhost/webgis/export-selected-features'),
      '/webgis/export-selected-features',
      'sess-1',
      state,
      makeApi(true),
    )
    const expBody = await expRes.json()
    assert.equal(expRes.status, 200)
    assert.equal(expBody.ok, true)
    assert.equal(expBody.files.length, 1)
    assert.equal(expBody.files[0].fileName, '城市点_export.geojson')
    assert.equal(expBody.files[0].featureCount, 2)
    assert.equal(existsSync(expBody.files[0].absPath), true)
    const written = JSON.parse(readFileSync(expBody.files[0].absPath, 'utf8'))
    assert.equal(written.type, 'FeatureCollection')
    assert.equal(written.features.length, 2)
    assert.equal(written.features[0].properties.name, '银川')
    assert.equal(state.layers.length, 2)
    assert.equal(state.layers[1].id, expBody.files[0].newLayerId)
    assert.equal(state.layers[1].name, '城市点_export')
    assert.equal(activatedCount, 1)

    // 7) handleSelectClear
    const clrRes = mockRes()
    handleSelectClear(
      mockReq({}),
      clrRes,
      new URL('http://localhost/webgis/select-clear'),
      '/webgis/select-clear',
      'sess-1',
      state,
      makeApi(true),
    )
    const clrBody = await clrRes.json()
    assert.equal(clrRes.status, 200)
    assert.equal(clrBody.ok, true)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

// ---- 回归测试：BigInt / 嵌套对象序列化 + ERR_HTTP_HEADERS_SENT 防护 ----

test('http-utils & handleSelectAttr: BigInt 属性与 headersSent 防护绝不触发 ERR_HTTP_HEADERS_SENT', async () => {
  // 1) safeJsonStringify 兼容安全 BigInt、超大 BigInt 与循环引用
  const cyclic = { name: 'loop', id: 42n, huge: 90071992547409931234n }
  cyclic.self = cyclic
  const parsed = JSON.parse(safeJsonStringify(cyclic))
  assert.equal(parsed.id, 42)
  assert.equal(parsed.huge, '90071992547409931234')
  assert.equal(parsed.self, '[Circular]')

  // 2) sanitizeValue 递归归一化嵌套 BigInt / Date / Buffer / 循环引用
  const nested = { ts: { micros: 1735732800000000n }, arr: [1n, new Date('2025-01-01T00:00:00Z')] }
  const clean = sanitizeValue(nested)
  assert.equal(clean.ts.micros, 1735732800000000)
  assert.equal(clean.arr[0], 1)
  assert.equal(clean.arr[1], '2025-01-01T00:00:00.000Z')
  assert.doesNotThrow(() => JSON.stringify(clean))

  // 3) headersSent=true 时 json / jsonError 静默跳过，不再次 writeHead
  let writeHeadCalls = 0
  let ended = false
  const fakeRes = {
    headersSent: true,
    writableEnded: false,
    writeHead() { writeHeadCalls += 1 },
    end() { ended = true; this.writableEnded = true },
  }
  json(fakeRes, { ok: true })
  jsonError(fakeRes, 500, 'should not writeHead')
  assert.equal(writeHeadCalls, 0)
  assert.equal(ended, true)

  // 4) handleSelectAttr / handleLayerFields 在要素含 BigInt / 嵌套 DuckDB 对象时正常 200 返回
  const state = emptyWebgisState()
  const fc = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [106.2, 38.4] },
        properties: {
          name: '银川',
          trip_id: 1234567890123n,
          ts_obj: { micros: 1735732800000000n },
          dec_obj: { width: 10, scale: 2, value: 1234n },
        },
      },
    ],
  }
  state.layers = [makeResultLayer({ id: 'duck_tbl', name: 'DuckDB表', geojson: fc, source: 'duckdb' })]
  const api = { ctx: { logger: { info: () => {}, warn: () => {} } } }

  const fieldsRes = mockRes()
  await handleLayerFields(
    mockReq(),
    fieldsRes,
    new URL('http://localhost/webgis/layer-fields?id=duck_tbl&sampleField=ts_obj'),
    '/webgis/layer-fields',
    'sess-big',
    state,
    api,
  )
  const fieldsBody = await fieldsRes.json()
  assert.equal(fieldsRes.status, 200)
  assert.equal(fieldsBody.ok, true)
  assert.equal(fieldsBody.samples.length, 1)

  const attrRes = mockRes()
  await handleSelectAttr(
    mockReq({ layerId: 'duck_tbl', where: "name = '银川'", selectionType: 'new' }),
    attrRes,
    new URL('http://localhost/webgis/select-attr'),
    '/webgis/select-attr',
    'sess-big',
    state,
    api,
  )
  const attrBody = await attrRes.json()
  assert.equal(attrRes.status, 200)
  assert.equal(attrBody.ok, true)
  assert.equal(attrBody.totalCount, 1)
  assert.equal(attrBody.previewFeatures[0].properties.trip_id, 1234567890123)
  assert.equal(attrBody.previewFeatures[0].properties.ts_obj.micros, 1735732800000000)
})

test('可选属性：框选跳过 selectable === false 的图层，按属性选择对不可选图层返回 400', async () => {
  const state = emptyWebgisState()
  const mk = (id, name, lng) => makeResultLayer({
    id,
    name,
    geojson: {
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [lng, 39] }, properties: { name: id } }],
    },
    source: 'import',
  })
  const locked = mk('locked', '不可选层', 110)
  locked.selectable = false
  state.layers = [mk('open', '可选层', 116), locked]
  const api = {
    ctx: { get: () => undefined, logger: { info: () => {}, warn: () => {} } },
    seqs: { pickSeq: 0, importSeq: 0, exportSeq: 0, navigateSeq: 0, basemapSeq: 0, referenceSeq: 0 },
    bumpActivateGis: () => {},
  }
  const cover = { type: 'Polygon', coordinates: [[[100, 20], [130, 20], [130, 50], [100, 50], [100, 20]]] }
  const call = async (handler, body, path) => {
    const res = mockRes()
    await handler(
      mockReq(body),
      res,
      new URL(`http://localhost${path}`),
      path,
      'sess-sel',
      state,
      api,
    )
    return { status: res.status, body: await res.json() }
  }

  // 显式指定图层：不可选层被跳过，结果里只有可选层
  const explicit = await call(handleSelectSpatial, { layerIds: ['open', 'locked'], geometry: cover, mode: 'new' }, '/webgis/select-spatial')
  assert.equal(explicit.status, 200)
  assert.deepEqual(explicit.body.results.map((r) => r.layerId), ['open'])

  // 缺省（全部可见图层）：同样跳过不可选层
  const implicit = await call(handleSelectSpatial, { geometry: cover, mode: 'new' }, '/webgis/select-spatial')
  assert.equal(implicit.status, 200)
  assert.deepEqual(implicit.body.results.map((r) => r.layerId), ['open'])

  // 按属性选择：可选层正常，不可选层返回 400
  const ok = await call(handleSelectAttr, { layerId: 'open', where: "name = 'open'", selectionType: 'new' }, '/webgis/select-attr')
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.body.rowIndices, [0])
  const rejected = await call(handleSelectAttr, { layerId: 'locked', where: "name = 'locked'", selectionType: 'new' }, '/webgis/select-attr')
  assert.equal(rejected.status, 400)
  assert.equal(rejected.body.ok, false)
})
