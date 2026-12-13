import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  collectWhereIdentifiers,
  compileWhereToDuckSql,
  evaluateWhereExpr,
  DEFAULT_LAYER_WHERE,
  layerWherePredicate,
  normalizeLayerWhere,
  parseLayerWhere,
  parseWhereExpr,
  WhereExprError,
} from '../lib/where-expr.js'
import { handleLayerAction, handleLayerMeta } from '../lib/routes-layers.js'
import { copyLayerToClipboard, inspectLayerMetadata, pasteLayerFromClipboard } from '../lib/layer-clipboard.js'
import { handleImport, handleLoadLocal } from '../lib/routes-layers.js'
import { DuckDBInstance } from '@duckdb/node-api'
import { validateDataSourceInput } from '../lib/datasources.js'
import { createDataSourcesManager } from '../lib/datasources-manager.js'
import { handleGisResult } from '../lib/routes-state.js'
import { getDuckDb } from '../lib/duckdb.js'
import { ingestBigGeojson } from '../lib/duckdb-tools.js'
import { rowLookupOf } from '../lib/client/map-render-spec.js'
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
import { makeResultLayer, summarize } from '../lib/geo-processing.js'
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

test('parseWhereExpr + evaluateWhereExpr：比较运算符、负数、科学计数与单引号转义 / parseWhereExpr + evaluateWhereExpr: comparison operators, negative numbers, scientific notation and single-quote escaping', () => {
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

test('evaluateWhereExpr：逻辑优先级 AND > OR、括号分组与 NOT 三值逻辑 / evaluateWhereExpr: logical precedence AND > OR, parenthesized grouping and three-valued NOT', () => {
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

test('evaluateWhereExpr：LIKE / NOT LIKE / ILIKE / NOT ILIKE（含正则特殊字符转义） / evaluateWhereExpr: LIKE / NOT LIKE / ILIKE / NOT ILIKE (including regex special-character escaping)', () => {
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

test('evaluateWhereExpr：IN / NOT IN 与 BETWEEN / evaluateWhereExpr: IN / NOT IN and BETWEEN', () => {
  const row = { region: 'Europe', gdp: 500, empty: null }

  assert.equal(evaluateWhereExpr(parseWhereExpr("region IN ('Asia', 'Europe', 'Africa')"), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr("region NOT IN ('Asia', 'Africa')"), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr("region NOT IN ('Asia', NULL)"), row), false) // SQL 3VL
  assert.equal(evaluateWhereExpr(parseWhereExpr("empty IN ('Europe')"), row), false)
  assert.equal(evaluateWhereExpr(parseWhereExpr('gdp BETWEEN 100 AND 500'), row), true)
  assert.equal(evaluateWhereExpr(parseWhereExpr('gdp NOT BETWEEN 600 AND 800'), row), true)
})

test('evaluateWhereExpr：白名单标量函数与算术表达式 / evaluateWhereExpr: whitelisted scalar functions and arithmetic expressions', () => {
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

test('中文列名、双引号标识符与标识符收集 / Chinese column names, double-quoted identifiers and identifier collection', () => {
  const row = { 省份: '宁夏回族自治区', '总 投资(亿元)': 45.6, '含"引号': 'ok' }
  const ast = parseWhereExpr(`省份 LIKE '宁夏%' AND "总 投资(亿元)" >= 40 AND "含""引号" = 'ok'`)

  assert.deepEqual(collectWhereIdentifiers(ast), ['省份', '总 投资(亿元)', '含"引号'])
  assert.equal(evaluateWhereExpr(ast, row), true)
})

test('compileWhereToDuckSql：安全转义与白名单字段校验 / compileWhereToDuckSql: safe escaping and whitelisted field validation', () => {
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

test('parseWhereExpr：拦截 SQL 注入、非法函数与恶意语法 / parseWhereExpr: blocks SQL injection, illegal functions and malicious syntax', () => {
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

test('http-utils & handleSelectAttr: BigInt 属性与 headersSent 防护绝不触发 ERR_HTTP_HEADERS_SENT / http-utils & handleSelectAttr: BigInt attributes and headersSent guard never trigger ERR_HTTP_HEADERS_SENT', async () => {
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

test('可选属性：框选跳过 selectable === false 的图层，按属性选择对不可选图层返回 400 / Optional selectability: box selection skips selectable === false layers, attribute selection returns 400 for non-selectable layers', async () => {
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

// =========================================================================
// 图层定义查询：解析辅助、gis-result 过滤、保存校验、选择过滤、大图层计数
// =========================================================================

function defQueryState() {
  const fc = {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', geometry: { type: 'Point', coordinates: [106.2, 38.4] }, properties: { name: '银川', pop: 280, region: '宁夏' } },
      { type: 'Feature', geometry: { type: 'Point', coordinates: [105.2, 37.5] }, properties: { name: '中卫', pop: 110, region: '宁夏' } },
      { type: 'Feature', geometry: { type: 'Point', coordinates: [116.4, 39.9] }, properties: { name: '北京', pop: 2180, region: '华北' } },
      { type: 'Feature', geometry: { type: 'Point', coordinates: [117.2, 39.1] }, properties: { name: '天津', pop: 1390, region: '华北' } },
    ],
  }
  const state = emptyWebgisState()
  state.layers = [makeResultLayer({ id: 'cities', name: '城市点', geojson: fc, source: 'import' })]
  return state
}

const defQueryApi = () => ({
  ctx: { get: () => undefined, logger: { info: () => {}, warn: () => {} } },
  seqs: { pickSeq: 0, importSeq: 0, exportSeq: 0, navigateSeq: 0, basemapSeq: 0, referenceSeq: 0 },
  bumpActivateGis: () => {},
})

async function callRoute(handler, body, path, state) {
  const res = mockRes()
  await handler(mockReq(body), res, new URL(`http://localhost${path}`), path.split('?')[0], 'sess-defq', state, defQueryApi())
  // handleLayerAction 不返回内部的异步任务：先等响应体，再读状态码
  const responseBody = await res.json()
  return { status: res.status, body: responseBody }
}

test('parseLayerWhere + layerWherePredicate：未设置 / 语法错误 / 有效表达式三种状态 / parseLayerWhere + layerWherePredicate: not set / syntax error / valid expression', () => {
  assert.equal(parseLayerWhere(undefined), undefined)
  assert.equal(parseLayerWhere(''), undefined)
  assert.equal(parseLayerWhere('   '), undefined)
  assert.equal(parseLayerWhere('region = '), null)
  assert.equal(layerWherePredicate(undefined), null)
  assert.equal(layerWherePredicate('region = '), null)

  const pred = layerWherePredicate("pop > 200 AND region = '宁夏'")
  assert.equal(typeof pred, 'function')
  assert.equal(pred({ pop: 280, region: '宁夏' }), true)
  assert.equal(pred({ pop: 110, region: '宁夏' }), false)
  assert.equal(pred({ pop: 2180, region: '华北' }), false)
  assert.equal(pred(null), false)
})

test('handleGisResult：有定义查询时只返回匹配要素并带原始行号 __i；无定义查询或表达式非法时返回全集 / handleGisResult: with a definition query returns only matching features with original row index __i; without one or with an invalid expression returns all', async () => {
  const state = defQueryState()
  const layer = state.layers[0]

  // 无定义查询：原样返回，不附加 __i
  const all = await callRoute(handleGisResult, undefined, '/webgis/gis-result?id=cities', state)
  assert.equal(all.status, 200)
  assert.equal(all.body.features.length, 4)
  assert.equal(all.body.features[0].properties.__i, undefined)
  // 原始要素未被污染
  assert.equal(layer.geojson.features[0].properties.__i, undefined)

  // 有定义查询：只留华北，__i 为原始行号（0 与 3 之间的两行），原有属性保留
  layer.where = "region = '华北'"
  const filtered = await callRoute(handleGisResult, undefined, '/webgis/gis-result?id=cities', state)
  assert.equal(filtered.status, 200)
  assert.deepEqual(filtered.body.features.map((f) => f.properties.__i), [2, 3])
  assert.deepEqual(filtered.body.features.map((f) => f.properties.name), ['北京', '天津'])
  assert.deepEqual(filtered.body.features[0].geometry.coordinates, [116.4, 39.9])
  assert.equal(filtered.body.type, 'FeatureCollection')

  // 表达式非法（工程文件等外部写入）：退回全集
  layer.where = 'region ='
  const fallback = await callRoute(handleGisResult, undefined, '/webgis/gis-result?id=cities', state)
  assert.equal(fallback.body.features.length, 4)
})

test('update-props：定义查询先校验后写入，非法时不影响同一请求里的其他修改 / update-props: the definition query is validated before writing; invalid input leaves other changes in the same request untouched', async () => {
  const state = defQueryState()
  const layer = state.layers[0]
  const update = (body) => callRoute(handleLayerAction, { id: 'cities', action: 'update-props', ...body }, '/webgis/layer', state)
  const rev0 = layer.rev

  // 字段不存在 → 400，同一请求里的 showLegend / zoomRange 都不生效
  const missing = await update({ where: 'nofield = 1', showLegend: false, zoomRange: { min: 2, max: 10 } })
  assert.equal(missing.status, 400)
  assert.match(missing.body.message, /不存在字段.*"nofield"/)
  assert.equal(layer.where, undefined)
  assert.equal(layer.showLegend, undefined)
  assert.equal(layer.zoomRange, undefined)

  // 语法错误 → 400
  const syntax = await update({ where: 'pop >' })
  assert.equal(syntax.status, 400)
  assert.equal(layer.where, undefined)

  // 可见范围非法 → 400，同一请求里的定义查询不生效
  const badRange = await update({ where: "pop > 200", zoomRange: { min: 10, max: 2 } })
  assert.equal(badRange.status, 400)
  assert.equal(layer.where, undefined)
  assert.equal(layer.zoomRange, undefined)

  // 合法保存：写入并递增 rev（客户端据此丢弃旧缓存）
  const ok = await update({ where: "pop > 200", zoomRange: { min: 2.4, max: 10.6 } })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.where, 'pop > 200')
  assert.equal(layer.where, 'pop > 200')
  assert.deepEqual(layer.zoomRange, { min: 2, max: 11 })
  assert.equal(layer.rev, rev0 + 1)

  // 相同表达式重复保存：成功，但不重复递增 rev
  const same = await update({ where: 'pop > 200' })
  assert.equal(same.status, 200)
  assert.equal(layer.rev, rev0 + 1)

  // 表达式变化：rev 再 +1
  await update({ where: "pop > 1000" })
  assert.equal(layer.where, 'pop > 1000')
  assert.equal(layer.rev, rev0 + 2)

  // 清除定义查询：rev 再 +1，响应里不再带 where
  const cleared = await update({ where: null })
  assert.equal(cleared.status, 200)
  assert.equal(layer.where, undefined)
  assert.equal(cleared.body.where, undefined)
  assert.equal(layer.rev, rev0 + 3)

  // 已无定义查询时再清除（查询页留空直接保存）：返回成功，rev 不变
  const clearedAgain = await update({ where: '' })
  assert.equal(clearedAgain.status, 200)
  assert.equal(layer.rev, rev0 + 3)

  // 什么都没传：仍按不支持的更新处理
  const noop = await callRoute(handleLayerAction, { id: 'cities', action: 'update-props' }, '/webgis/layer', state)
  assert.equal(noop.status, 400)

  // 空图层不校验字段名
  const emptyLayer = makeResultLayer({ id: 'empty', name: '空层', geojson: { type: 'FeatureCollection', features: [] }, source: 'import' })
  state.layers.push(emptyLayer)
  const onEmpty = await callRoute(handleLayerAction, { id: 'empty', action: 'update-props', where: 'anything = 1' }, '/webgis/layer', state)
  assert.equal(onEmpty.status, 200)
  assert.equal(emptyLayer.where, 'anything = 1')
})

test('update-props：DuckDB 大图层按表结构校验字段（抽样里没有的列也能保存） / update-props: DuckDB large layers validate fields against table schema (columns absent from the sample can still be saved)', async () => {
  const names = ['a', 'b', 'c', 'd', 'e']
  const fc = {
    type: 'FeatureCollection',
    features: names.map((name, i) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [113 + i * 0.1, 23] },
      properties: { name, pop: (i + 1) * 10 },
    })),
  }
  const big = await ingestBigGeojson(fc, getDuckDb(), 1)
  assert.ok(big?.duckTable, '应灌入 DuckDB 表')
  try {
    const state = emptyWebgisState()
    // 未物化大图层的真实形态：全量数据在 duckTable（totalCount），本地 geojson 只是抽样
    const layer = makeResultLayer({
      id: 'big',
      name: '大图层',
      geojson: { type: 'FeatureCollection', features: big.geojson.features.slice(0, 2) },
      source: 'import',
      duckTable: big.duckTable,
      duckGeom: big.duckGeom,
      totalCount: big.totalCount,
    })
    state.layers = [layer]
    // 加载大图层时由调用方回填真实总行数（makeResultLayer 默认按 geojson 行数计）
    layer.totalCount = big.totalCount
    assert.equal(layer.geojson.features.length, 2)
    assert.equal(layer.totalCount, 5)

    // 表里存在、抽样要素里可能没有的值：按表结构校验，可保存
    const ok = await callRoute(handleLayerAction, { id: 'big', action: 'update-props', where: "pop > 25" }, '/webgis/layer', state)
    assert.equal(ok.status, 200)
    assert.equal(layer.where, 'pop > 25')

    // 表里不存在的列 → 400
    const missing = await callRoute(handleLayerAction, { id: 'big', action: 'update-props', where: 'nofield = 1' }, '/webgis/layer', state)
    assert.equal(missing.status, 400)
    assert.equal(layer.where, 'pop > 25')

    // 过滤后数量在 DuckDB 全表上统计（4 条），而不是按抽样计数
    const meta = await callRoute(handleLayerMeta, undefined, '/webgis/layer-meta?id=big', state)
    assert.equal(meta.status, 200)
    // 全表 5 行里 pop > 25 的有 3 行（30 / 40 / 50）；本地抽样只有 2 行，按抽样计数最多是 2
    assert.equal(meta.body.meta.filteredCount, 3)
  } finally {
    await getDuckDb().dropTable(big.duckTable)
  }
})

test('定义查询之外的要素不可选：select-attr 与 select-spatial 只在匹配定义查询的要素里命中 / Features outside the definition query are not selectable: select-attr and select-spatial only hit features matching the definition query', async () => {
  const state = defQueryState()
  const layer = state.layers[0]
  layer.where = "region = '华北'"

  // 按属性选择：选择条件本身匹配全部 4 个，定义查询把宁夏的 2 个排除
  const attr = await callRoute(handleSelectAttr, { layerId: 'cities', where: 'pop > 0', selectionType: 'new' }, '/webgis/select-attr', state)
  assert.equal(attr.status, 200)
  assert.deepEqual(attr.body.rowIndices, [2, 3])
  assert.equal(attr.body.totalCount, 2)

  // 框选覆盖全图：同样只选中定义查询内的要素
  const cover = { type: 'Polygon', coordinates: [[[100, 20], [130, 20], [130, 50], [100, 50], [100, 20]]] }
  const spatial = await callRoute(handleSelectSpatial, { layerIds: ['cities'], geometry: cover, mode: 'new' }, '/webgis/select-spatial', state)
  assert.equal(spatial.status, 200)
  assert.deepEqual(spatial.body.results[0].rowIndices, [2, 3])

  // 清除定义查询后恢复全量可选
  layer.where = undefined
  const all = await callRoute(handleSelectAttr, { layerId: 'cities', where: 'pop > 0', selectionType: 'new' }, '/webgis/select-attr', state)
  assert.deepEqual(all.body.rowIndices, [0, 1, 2, 3])
})

test('update-props：图层设为不可选时释放服务端登记的该图层选中 / update-props: marking a layer non-selectable releases its server-side registered selection', async () => {
  const state = defQueryState()
  // 服务端只为 DuckDB 图层登记选中令牌：预置本图层的两条与另一图层的一条
  const token = (id, layerId) => ({ id, layerId, rids: [1], totalCount: 1, createdAt: Date.now() })
  state.selectionTokens.set('sel_a', token('sel_a', 'cities'))
  state.selectionTokens.set('sel_b', token('sel_b', 'cities'))
  state.selectionTokens.set('sel_other', token('sel_other', 'other'))
  assert.equal(state.selectionTokens.size, 3)

  const res = await callRoute(handleLayerAction, { id: 'cities', action: 'update-props', selectable: false }, '/webgis/layer', state)
  assert.equal(res.status, 200)
  assert.equal(state.layers[0].selectable, false)
  assert.deepEqual([...state.selectionTokens.keys()], ['sel_other'], '只释放本图层的选中')
})

test('rowLookupOf：按原始行号取要素（下标缓存与定义查询过滤后的缓存） / rowLookupOf: fetch features by original row index (index cache and cache filtered by definition query)', () => {
  const mk = (name) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [0, 0] }, properties: { name } })
  // 未过滤缓存：数组下标即行号
  const plain = { type: 'FeatureCollection', features: [mk('a'), mk('b'), mk('c')] }
  const byIndex = rowLookupOf(plain)
  assert.equal(byIndex(1).properties.name, 'b')
  assert.equal(byIndex(5), undefined)

  // 过滤缓存：只含第 1、3 行，带 __i
  const filtered = {
    type: 'FeatureCollection',
    features: [
      { ...mk('b'), properties: { name: 'b', __i: 1 } },
      { ...mk('d'), properties: { name: 'd', __i: 3 } },
    ],
  }
  const byRow = rowLookupOf(filtered)
  assert.equal(byRow(3).properties.name, 'd')
  assert.equal(byRow(1).properties.name, 'b')
  assert.equal(byRow(0), undefined, '被定义查询排除的行取不到')
  assert.equal(byRow(2), undefined, '过滤后的数组下标不再当行号用')
})

test('查询条件缺省值：normalizeLayerWhere 把空值和全选条件（1=1）规范为「全选」，并去掉 WHERE 前缀 / Definition query defaults: normalizeLayerWhere normalizes empty values and select-all conditions (1=1) to "select all" and strips the WHERE prefix', () => {
  assert.equal(DEFAULT_LAYER_WHERE, '1=1')

  // 全选：null、空串、1=1 的各种写法（可带 WHERE 前缀）→ null
  for (const all of [null, '', '   ', '1=1', '1 = 1', ' 1=1 ', 'WHERE 1=1', 'where 1 = 1', 'Where  1=1']) {
    assert.equal(normalizeLayerWhere(all), null, JSON.stringify(all))
  }
  // 实际条件：去掉 WHERE 关键字，保留条件本身
  assert.equal(normalizeLayerWhere('pop > 100'), 'pop > 100')
  assert.equal(normalizeLayerWhere(' WHERE pop > 100 '), 'pop > 100')
  assert.equal(normalizeLayerWhere('where city = \'北京\''), "city = '北京'")
  // 不是全选的字面量比较仍是实际条件
  assert.equal(normalizeLayerWhere('1=2'), '1=2')
  // 非字符串：表示本次不修改
  assert.equal(normalizeLayerWhere(undefined), undefined)
  assert.equal(normalizeLayerWhere(123), undefined)

  // 解析与求值辅助函数同样把全选条件视为「不过滤」
  assert.equal(parseLayerWhere('1=1'), undefined)
  assert.equal(parseLayerWhere('WHERE 1=1'), undefined)
  assert.equal(layerWherePredicate('1=1'), null)
  assert.equal(layerWherePredicate("region = '华北'")({ region: '华北' }), true)
})

test('查询条件缺省值：图层元数据默认返回 1=1；保存 1=1 等同于清除；复制粘贴保留查询条件 / Definition query defaults: layer metadata returns 1=1 by default; saving 1=1 equals clearing; copy-paste preserves the definition query', async () => {
  const state = defQueryState()
  const layer = state.layers[0]
  const update = (body) => callRoute(handleLayerAction, { id: 'cities', action: 'update-props', ...body }, '/webgis/layer', state)

  // 未设置查询条件：元数据给出缺省值，不计算过滤后数量
  const meta0 = await callRoute(handleLayerMeta, undefined, '/webgis/layer-meta?id=cities', state)
  assert.equal(meta0.body.meta.where, '1=1')
  assert.equal(meta0.body.meta.filteredCount, undefined)

  // 带 WHERE 前缀的条件：去掉前缀后保存
  const rev0 = layer.rev
  const set = await update({ where: 'WHERE pop > 1000' })
  assert.equal(set.status, 200)
  assert.equal(layer.where, 'pop > 1000')
  assert.equal(layer.rev, rev0 + 1)
  const meta1 = await callRoute(handleLayerMeta, undefined, '/webgis/layer-meta?id=cities', state)
  assert.equal(meta1.body.meta.where, 'pop > 1000')
  assert.equal(meta1.body.meta.filteredCount, 2)

  // 复制粘贴：查询条件随图层带过去
  const state2 = emptyWebgisState()
  copyLayerToClipboard(layer)
  const pasted = pasteLayerFromClipboard(state2)
  assert.equal(pasted.where, 'pop > 1000')

  // 保存缺省值 1=1：等同于清除，回到全选，rev 再 +1
  const toDefault = await update({ where: DEFAULT_LAYER_WHERE })
  assert.equal(toDefault.status, 200)
  assert.equal(layer.where, undefined)
  assert.equal(layer.rev, rev0 + 2)
  const meta2 = await callRoute(handleLayerMeta, undefined, '/webgis/layer-meta?id=cities', state)
  assert.equal(meta2.body.meta.where, '1=1')
  assert.equal(meta2.body.meta.filteredCount, undefined)

  // 已是全选时再保存 1=1：成功，rev 不变
  const again = await update({ where: '1 = 1' })
  assert.equal(again.status, 200)
  assert.equal(layer.rev, rev0 + 2)

  // 剪贴板里的查询条件是全选条件：粘贴出的图层不带查询条件
  copyLayerToClipboard({ ...layer, where: '1=1' })
  const pastedAll = pasteLayerFromClipboard(emptyWebgisState())
  assert.equal(pastedAll.where, undefined)
})

test('reload：数据库源图层按新查询条件重新加载数据并保留外观；条件错误时原图层不变 / reload: database-source layers reload data under the new definition query and keep their style; on a bad query the original layer is unchanged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-reload-'))
  const duckFile = join(dir, 'cities.duckdb')
  const db = await DuckDBInstance.create(duckFile)
  const conn = await db.connect()
  await conn.run('CREATE TABLE cities (id INTEGER, name VARCHAR, pop INTEGER, lon DOUBLE, lat DOUBLE)')
  await conn.run("INSERT INTO cities VALUES (1, 'Beijing', 2100, 116.4, 39.9), (2, 'Shanghai', 2500, 121.47, 31.23), (3, 'Yinchuan', 300, 106.2, 38.4)")
  conn.closeSync()
  db.closeSync()
  const mgr = createDataSourcesManager({
    ctx: { credentials: { resolve: async () => null, set: async () => {} }, logger: { warn: () => {} } },
    storeFile: join(dir, 'webgis-datasources.json'),
    legacyPostgisFile: join(dir, 'webgis-postgis.json'),
    getLegacyPostgis: () => ({}),
  })
  try {
    const input = validateDataSourceInput({ id: 'duck_cities', type: 'duckdb', name: '城市 DuckDB', filePath: duckFile })
    assert.equal(input.ok, true)
    if (!input.ok) return
    await mgr.saveSource(input.source, { setDefault: true })

    // 添加时带条件：只加载匹配的 2 行，并在图层上记录重载来源
    const added = await mgr.queryToLayer('duck_cities', 'cities', { where: 'pop > 2000' })
    assert.equal(added.rowCount, 2)
    assert.equal(added.layer.reload.kind, 'db')
    assert.equal(added.layer.reload.sourceId, 'duck_cities')
    assert.match(added.layer.reload.table, /cities$/)
    // 来源信息只有数据源编号和表名，不含连接地址和账号密码
    assert.deepEqual(Object.keys(added.layer.reload).sort(), ['kind', 'sourceId', 'table'])
    // 「文件/表名」：数据库源图层显示表名
    assert.equal(inspectLayerMetadata(added.layer).sourceName, added.layer.reload.table)

    const state = emptyWebgisState()
    const layer = added.layer
    layer.name = '城市图层'
    layer.groupId = 'grp_1'
    layer.visible = false
    layer.opacity = 0.5
    layer.selectable = false
    layer.zoomRange = { min: 3, max: 12 }
    state.layers = [layer]
    const dropped = []
    const api = { ...defQueryApi(), datasources: mgr, dropLayerResources: (stale) => { dropped.push(stale.duckTable) } }
    const reload = async (body) => {
      const res = mockRes()
      await handleLayerAction(mockReq(body), res, new URL('http://localhost/webgis/layer-action'), '/webgis/layer-action', 'sess-reload', state, api)
      const responseBody = await res.json()
      return { status: res.status, body: responseBody }
    }
    const rev0 = layer.rev

    // 放宽为全选：重新查询后取回全部 3 行
    const widened = await reload({ id: layer.id, action: 'reload', where: '1=1' })
    assert.equal(widened.status, 200)
    assert.equal(widened.body.ok, true)
    assert.equal(widened.body.rowCount, 3)
    assert.equal(widened.body.truncated, false)
    assert.equal(widened.body.where, '1=1')
    assert.equal(layer.featureCount, 3)
    assert.equal(layer.where, undefined)
    // 外观与位置信息全部保留
    assert.equal(layer.name, '城市图层')
    assert.equal(layer.groupId, 'grp_1')
    assert.equal(layer.visible, false)
    assert.equal(layer.opacity, 0.5)
    assert.equal(layer.selectable, false)
    assert.deepEqual(layer.zoomRange, { min: 3, max: 12 })
    assert.equal(layer.reload.sourceId, 'duck_cities')
    // 版本号递增，客户端据此丢弃缓存；旧资源释放一次
    assert.equal(layer.rev, rev0 + 1)
    assert.equal(dropped.length, 1)

    // 收窄条件：只保留 1 行，并记为图层的查询条件
    const narrowed = await reload({ id: layer.id, action: 'reload', where: "name = 'Yinchuan'" })
    assert.equal(narrowed.status, 200)
    assert.equal(narrowed.body.rowCount, 1)
    assert.equal(layer.featureCount, 1)
    assert.equal(layer.where, "name = 'Yinchuan'")
    assert.equal(layer.rev, rev0 + 2)

    // 字段不存在、语法错误：返回 400，图层保持上一次的数据
    const badField = await reload({ id: layer.id, action: 'reload', where: 'nofield = 1' })
    assert.equal(badField.status, 400)
    assert.match(badField.body.message, /重新加载图层失败/)
    const badSyntax = await reload({ id: layer.id, action: 'reload', where: 'pop >' })
    assert.equal(badSyntax.status, 400)
    assert.equal(layer.featureCount, 1)
    assert.equal(layer.where, "name = 'Yinchuan'")
    assert.equal(layer.rev, rev0 + 2)

    // 缺少查询条件
    const noWhere = await reload({ id: layer.id, action: 'reload' })
    assert.equal(noWhere.status, 400)

    // 不是从数据库源添加的图层：不能重新加载
    const plain = makeResultLayer({ id: 'plain', name: '文件图层', geojson: { type: 'FeatureCollection', features: [] }, source: 'import' })
    state.layers.push(plain)
    const unsupported = await reload({ id: 'plain', action: 'reload', where: null })
    assert.equal(unsupported.status, 400)
    assert.match(unsupported.body.message, /不能重新加载/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('本地文件图层记录加载路径：图层属性元数据返回 sourcePath，复制粘贴保留 / Local file layers record their load path: layer properties metadata returns sourcePath and copy-paste preserves it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-loadpath-'))
  const file = join(dir, 'points.geojson')
  writeFileSync(file, JSON.stringify({
    type: 'FeatureCollection',
    features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [116.3, 39.9] }, properties: { name: 'A' } }],
  }))
  try {
    const state = emptyWebgisState()
    const res = mockRes()
    const api = { ...defQueryApi(), effectiveAmap: () => ({ key: '' }), effectiveTile3D: () => ({}), dropLayerResources: () => {} }
    await handleLoadLocal(mockReq({ path: file }), res, new URL('http://localhost/webgis/load-local'), '/webgis/load-local', 'sess-load', state, api)
    const body = await res.json()
    assert.equal(res.status, 200)
    assert.equal(body.ok, true)

    const layer = state.layers.find((l) => l.id === body.layerId)
    assert.equal(layer.sourcePath, file)
    assert.equal(inspectLayerMetadata(layer).sourcePath, file)
    // 「文件/表名」：本地文件图层显示文件名
    assert.equal(inspectLayerMetadata(layer).sourceName, 'points.geojson')

    // 复制粘贴：加载路径跟着图层走
    copyLayerToClipboard(layer)
    assert.equal(pasteLayerFromClipboard(emptyWebgisState()).sourcePath, file)

    // 不是按路径加载的图层：没有加载路径这一项
    const memoryLayer = makeResultLayer({ id: 'mem', name: '内存图层', geojson: { type: 'FeatureCollection', features: [] }, source: 'draw' })
    assert.equal(inspectLayerMetadata(memoryLayer).sourcePath, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('图层摘要带查询条件过滤后的要素数：已加载完的图层在内存里数，未物化的 DuckDB 图层在全表上统计 / Layer summary reports feature counts after the definition query: fully loaded layers are counted in memory, un-materialized DuckDB layers over the full table', async () => {
  const names = Array.from({ length: 60 }, (_, i) => `n${i + 1}`)
  const features = names.map((name, i) => ({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [113 + i * 0.1, 23] },
    properties: { name, pop: (i + 1) * 10 },
  }))
  const fc = { type: 'FeatureCollection', features }

  // 已加载完的图层
  const plain = makeResultLayer({ id: 'plain', name: '全量图层', geojson: fc, source: 'import' })
  assert.equal(summarize(plain).filteredCount, undefined, '没有查询条件时不下发')
  plain.where = 'pop > 300'
  assert.equal(summarize(plain).filteredCount, 30)
  plain.where = 'pop > 600'
  assert.equal(summarize(plain).filteredCount, 0, '条件变化后重新统计')
  plain.where = undefined
  assert.equal(summarize(plain).filteredCount, undefined, '清除条件后不再下发')

  // 未物化的 DuckDB 图层：本地只有抽样，按全表统计
  const big = await ingestBigGeojson(fc, getDuckDb(), 1)
  try {
    const duckLayer = makeResultLayer({
      id: 'big',
      name: '大图层',
      geojson: { type: 'FeatureCollection', features: big.geojson.features.slice(0, 2) },
      source: 'import',
      duckTable: big.duckTable,
      totalCount: big.totalCount,
      materialized: false,
    })
    assert.ok(duckLayer.geojson.features.length < 5, '本地 geojson 应为抽样')
    duckLayer.where = 'pop > 300'
    assert.equal(summarize(duckLayer).filteredCount, undefined, '全表统计完成前不下发')
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(summarize(duckLayer).filteredCount, 30, '全表统计得到 30，而不是抽样里的数量')
  } finally {
    await getDuckDb().dropTable(big.duckTable)
  }
})

test('地图名称：打开工程后为文件名（不含后缀），清空图层后恢复为未保存 / Map name: becomes the file name (without extension) after opening a project and resets to unsaved when all layers are cleared', async () => {
  const { serializeRgisProject } = await import('../lib/rgis-project.js')
  const api = {
    ...defQueryApi(),
    effectiveAmap: () => ({ key: '' }),
    effectiveTile3D: () => ({}),
    dropLayerResources: () => {},
  }
  const call = async (handler, body, path, state) => {
    const res = mockRes()
    const url = new URL(`http://localhost${path}`)
    await handler(mockReq(body), res, url, path, 'sess-mapname', state, api)
    // 路由不返回内部的异步任务：先等响应体，再读状态码
    const responseBody = await res.json()
    return { status: res.status, body: responseBody }
  }

  // 用一个已有图层的会话生成工程文件
  const source = emptyWebgisState()
  source.layers = [makeResultLayer({
    id: 'a',
    name: '图层A',
    geojson: { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [116.3, 39.9] }, properties: { name: 'A' } }] },
    source: 'import',
  })]
  const exported = await serializeRgisProject(source, { projectName: '世界地图基础数据', format: 'rgis' })
  const b64 = Buffer.from(exported.rgisJson, 'utf8').toString('base64')

  const state = emptyWebgisState()
  assert.equal(state.mapName, undefined, '新会话没有地图名称')

  const imported = await call(handleImport, { name: '世界地图基础数据.rgis', data: b64, mode: 'replace' }, '/webgis/import', state)
  assert.equal(imported.status, 200)
  assert.ok(imported.body.ok)
  assert.equal(state.mapName, '世界地图基础数据')
  assert.ok(state.layers.length > 0, '工程的图层已加入')

  // 清空图层：客户端通知服务端恢复为未保存地图
  const cleared = await call(handleLayerAction, { action: 'set-map-name', name: null }, '/webgis/layer-action', state)
  assert.equal(cleared.status, 200)
  assert.equal(cleared.body.mapName, null)
  assert.equal(state.mapName, null)
})
