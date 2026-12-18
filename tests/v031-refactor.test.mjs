// V-0.3.1 架构重构单测：在线地图服务目录与迁移、基础底图方案（1~10 校验/只读默认方案/排序解析）、 / V-0.3.1 architecture refactor unit tests: online map service catalog & migration, basemap schemes (1..10 validation, read-only default, ordered resolution),
// 多数据库源校验与 DuckDB 文件只读连接/列表示例表/转图层、多媒体面板类型检测与停用态白名单。 / multi-datasource validation & DuckDB read-only connection/table listing/layer query, media pane kind detection, and disabled-state allowlist.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DuckDBInstance } from '@duckdb/node-api'

import {
  BUILTIN_MAP_SERVICES,
  buildFullServiceCatalog,
  migrateOverlayToCustomServices,
  sampleTileUrlForTest,
  validateCustomMapService,
} from '../lib/map-services-catalog.js'
import {
  DEFAULT_SCHEME_ID,
  MAX_SCHEME_SERVICES,
  defaultBasemapScheme,
  emptyBasemapSchemesState,
  parseBasemapSchemes,
  removeBasemapScheme,
  resolveActiveSchemeBaseMaps,
  setActiveBasemapScheme,
  upsertBasemapScheme,
  validateBasemapSchemeInput,
} from '../lib/basemap-schemes.js'
import {
  readBasemapSchemes,
  readCustomMapServices,
  writeBasemapSchemes,
} from '../lib/map-resources-io.js'
import {
  emptyDataSourcesStore,
  parseDataSourcesStore,
  pickDefaultGeometryColumn,
  removeDataSource,
  setDefaultDataSource,
  upsertDataSource,
  validateDataSourceInput,
} from '../lib/datasources.js'
import { createDataSourcesManager } from '../lib/datasources-manager.js'
import { makeResultLayer } from '../lib/geo-processing.js'
import {
  detectPaneMediaKind,
  openHtmlPaneInState,
  removeHtmlPanesBySourcePath,
  updateHtmlPanePathsInState,
} from '../lib/html-panes.js'
import { detectClientMediaKind } from '../lib/client/html-panes-store.js'
import { emptyWebgisState } from '../lib/session-state.js'
import { isWebgisRouteBlocked, setPluginEnabled } from '../lib/enabled.js'

test('在线地图服务目录：内置 8 服务 + 自定义校验 + 旧叠加服务幂等迁移并留备份 / Online map service catalog: 8 built-in services, custom service validation, and idempotent legacy overlay migration with backup', async () => {
  assert.ok(BUILTIN_MAP_SERVICES.length >= 8)
  assert.ok(BUILTIN_MAP_SERVICES.some((s) => s.provider === 'esri' && s.id === 'esri-topo'))

  const bad = validateCustomMapService({ name: 'test', kind: 'xyz', url: 'ftp://bad' })
  assert.equal(bad.ok, false)

  const ok = validateCustomMapService({
    name: '自建 WMS',
    kind: 'wms',
    category: '影像',
    url: 'https://example.com/wms?BBOX={bbox-epsg-3857}',
    tileSize: 512,
  })
  assert.equal(ok.ok, true)
  if (ok.ok) {
    assert.equal(ok.service.category, '影像')
    assert.equal(ok.service.tileSize, 512)
  }

  const testUrl = sampleTileUrlForTest('https://t0.tianditu.gov.cn/DataServer?T=vec_w&x={x}&y={y}&l={z}&tk={tk}', 'xyz', 'mykey')
  assert.ok(testUrl.includes('x=6') && testUrl.includes('y=3') && testUrl.includes('l=3') && testUrl.includes('tk=mykey'))

  // 旧版 webgis-services.json 幂等迁移 / Idempotent migration of legacy webgis-services.json
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-v031-svc-'))
  try {
    const legacy = join(dir, 'webgis-services.json')
    const target = join(dir, 'webgis-map-services.json')
    writeFileSync(legacy, JSON.stringify({
      services: [
        { id: 'svc_1', name: '本地影像瓦片', kind: 'xyz', url: 'https://tiles.example.com/{z}/{x}/{y}.png', visible: true },
      ],
    }))
    const first = await readCustomMapServices(target, legacy)
    assert.equal(first.length, 1)
    assert.equal(first[0].id, 'svc_1')
    assert.equal(first[0].category, '影像')
    assert.equal(existsSync(join(dir, 'webgis-services.bak.json')), true)
    assert.equal(existsSync(target), true)

    // 再次读取幂等 / Subsequent reads are idempotent
    const second = await readCustomMapServices(target, legacy)
    assert.deepEqual(second, first)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  const migrated = migrateOverlayToCustomServices([
    { id: 'ov1', name: '路网叠加', kind: 'wmts', url: 'https://a.b/{z}/{x}/{y}.png', visible: false },
  ])
  assert.equal(migrated.length, 1)
  assert.equal(migrated[0].category, '矢量')
})

test('基础底图方案：默认方案只读、用户方案 1~10 校验、增删改启用与顺序解析 / Basemap schemes: read-only default scheme, 1..10 validation for user schemes, CRUD/activation, and ordered resolution', async () => {
  const def = defaultBasemapScheme()
  assert.equal(def.id, DEFAULT_SCHEME_ID)
  assert.equal(def.readonly, true)
  assert.equal(def.serviceIds.length, 6)

  // 禁止修改默认方案 / Modifying default scheme is rejected
  assert.equal(validateBasemapSchemeInput({ id: DEFAULT_SCHEME_ID, name: '改默认', serviceIds: ['default'] }).ok, false)
  // 禁止空列表 / Empty service list is rejected
  assert.equal(validateBasemapSchemeInput({ name: '空方案', serviceIds: [] }).ok, false)
  // 禁止超过 10 个服务 / More than 10 services is rejected
  const eleven = Array.from({ length: MAX_SCHEME_SERVICES + 1 }, (_, i) => `s_${i}`)
  assert.equal(validateBasemapSchemeInput({ name: '超限方案', serviceIds: eleven }).ok, false)

  // 合法方案：顺序严格保留，第 1 项为默认底图 / Valid scheme: order strictly preserved, first entry acts as default basemap
  const v = validateBasemapSchemeInput({
    id: 'scheme_field',
    name: '野外遥感方案',
    serviceIds: ['esri-imagery', 'default', 'esri-topo'],
  })
  assert.equal(v.ok, true)
  if (!v.ok) return

  let st = emptyBasemapSchemesState()
  st = upsertBasemapScheme(st, v.scheme)
  st = setActiveBasemapScheme(st, 'scheme_field')
  assert.equal(st.activeSchemeId, 'scheme_field')

  const catalog = buildFullServiceCatalog([])
  const resolved = resolveActiveSchemeBaseMaps(st, catalog)
  assert.equal(resolved.schemeId, 'scheme_field')
  assert.deepEqual(resolved.maps.map((m) => m.id), ['esri-imagery', 'default', 'esri-topo'])

  // 磁盘往返 / Disk persistence round-trip
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-v031-scheme-'))
  try {
    const file = join(dir, 'webgis-basemap-schemes.json')
    await writeBasemapSchemes(st, file)
    const reloaded = await readBasemapSchemes(file)
    assert.equal(reloaded.activeSchemeId, 'scheme_field')
    assert.equal(reloaded.schemes.length, 2)
    assert.equal(reloaded.schemes[0].id, DEFAULT_SCHEME_ID)
    assert.equal(reloaded.schemes[0].readonly, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  // 删除当前激活方案后自动回退到默认方案；尝试删除默认方案被忽略 / Deleting active scheme falls back to default; deleting default scheme is ignored
  const afterDel = removeBasemapScheme(st, 'scheme_field')
  assert.equal(afterDel.activeSchemeId, DEFAULT_SCHEME_ID)
  assert.equal(afterDel.schemes.length, 1)
  const afterDelDef = removeBasemapScheme(afterDel, DEFAULT_SCHEME_ID)
  assert.equal(afterDelDef.schemes.length, 1)

  // 损坏 JSON 兜底返回默认方案 / Corrupted JSON falls back to default scheme
  assert.equal(parseBasemapSchemes('{bad json').activeSchemeId, DEFAULT_SCHEME_ID)
})

test('多数据库源：校验 + DuckDB 文件只读连接测试 + 列表示例表 + 转地图图层 / Multi-datasource: validation, read-only DuckDB file connection test, table listing, and query-to-layer', async () => {
  const badPg = validateDataSourceInput({ type: 'postgresql', host: '', database: '' })
  assert.equal(badPg.ok, false)

  const okPg = validateDataSourceInput({
    id: 'pg_1',
    type: 'postgresql',
    name: '本地 PG',
    host: '127.0.0.1',
    port: 5432,
    database: 'gis_demo',
    user: 'postgres',
  })
  assert.equal(okPg.ok, true)

  let dsStore = emptyDataSourcesStore()
  if (okPg.ok) dsStore = upsertDataSource(dsStore, okPg.source, true)
  assert.equal(dsStore.defaultSourceId, 'pg_1')
  assert.equal(parseDataSourcesStore(JSON.stringify(dsStore)).sources.length, 1)

  // 创建临时真实 DuckDB 文件并验证只读测试、表列表与直接上图 / Create temporary real DuckDB file to verify read-only test, table listing, and direct layer loading
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-v031-duck-'))
  const duckFile = join(dir, 'cities.duckdb')
  try {
    const db = await DuckDBInstance.create(duckFile)
    const conn = await db.connect()
    await conn.run('CREATE TABLE cities (id INTEGER, name VARCHAR, lon DOUBLE, lat DOUBLE)')
    await conn.run("INSERT INTO cities VALUES (1, 'Beijing', 116.4074, 39.9042), (2, 'Shanghai', 121.4737, 31.2304)")
    await conn.run('CREATE TABLE meta_only (k VARCHAR, v VARCHAR)')
    await conn.run("INSERT INTO meta_only VALUES ('ver', '1')")
    conn.closeSync()
    db.closeSync()

    const fakeCtx = {
      credentials: {
        resolve: async () => null,
        set: async () => {},
      },
      logger: { warn: () => {} },
    }
    const mgr = createDataSourcesManager({
      ctx: fakeCtx,
      storeFile: join(dir, 'webgis-datasources.json'),
      legacyPostgisFile: join(dir, 'webgis-postgis.json'),
      getLegacyPostgis: () => ({}),
    })

    const duckInput = validateDataSourceInput({
      id: 'duck_cities',
      type: 'duckdb',
      name: '城市 DuckDB',
      filePath: duckFile,
    })
    assert.equal(duckInput.ok, true)
    if (!duckInput.ok) return

    const testRes = await mgr.testDraft(duckInput.source)
    assert.equal(testRes.ok, true)
    assert.ok(testRes.message.includes('2'))

    await mgr.saveSource(duckInput.source, { setDefault: true })
    const views = await mgr.listViews()
    assert.equal(views.sources.length, 1)
    assert.equal(views.defaultSourceId, 'duck_cities')

    const listed = await mgr.listTables('duck_cities', true)
    assert.equal(listed.tables.length, 2)
    const citiesTbl = listed.tables.find((t) => t.name === 'cities')
    const metaTbl = listed.tables.find((t) => t.name === 'meta_only')
    assert.equal(citiesTbl?.hasGeometry, true)
    assert.equal(metaTbl?.hasGeometry, false)

    const added = await mgr.queryToLayer('duck_cities', 'cities')
    assert.equal(added.rowCount, 2)
    assert.equal(added.layer.featureCount, 2)
    assert.equal(added.layer.geojson.features[0].geometry.type, 'Point')

    // 查询条件（SQL WHERE）过滤与 SQL 注入拦截 / SQL WHERE filter and SQL injection blocking
    const filtered = await mgr.queryToLayer('duck_cities', 'cities', { where: "name = 'Beijing'" })
    assert.equal(filtered.rowCount, 1)
    assert.equal(filtered.layer.geojson.features[0].properties.name, 'Beijing')
    // 查询条件同时记为图层的元数据，之后可在图层属性里查看和修改 / WHERE clause is stored as layer metadata for later inspection and editing in layer properties
    assert.equal(filtered.layer.where, "name = 'Beijing'")

    // 全选条件（可带 WHERE 前缀）等同于不设条件：加载全部要素，图层上不保存查询条件 / Select-all tautology (with optional WHERE prefix) equals no filter: loads all features and omits layer.where
    const allRows = await mgr.queryToLayer('duck_cities', 'cities', { where: 'WHERE 1=1' })
    assert.equal(allRows.rowCount, 2)
    assert.equal(allRows.layer.where, undefined)

    await assert.rejects(
      () => mgr.queryToLayer('duck_cities', 'cities', { where: '1=1; DROP TABLE cities' }),
      /./,
    )
    await assert.rejects(
      () => mgr.queryToLayer('duck_cities', 'cities', { where: "unknown_col = 'x'" }),
      /未知字段/,
    )

    // 多几何字段默认优先选择带空间索引的几何列 / Prefer geometry column with spatial index when multiple geometry columns exist
    const picked = pickDefaultGeometryColumn([
      { column: 'raw_geom', type: 'Polygon', srid: 4326 },
      { column: 'idx_geom', type: 'MultiPolygon', srid: 4326, hasSpatialIndex: true },
    ])
    assert.equal(picked?.column, 'idx_geom')
    const fallbackPicked = pickDefaultGeometryColumn([
      { column: 'geom_a', type: 'Point', srid: 4326 },
      { column: 'geom_b', type: 'LineString', srid: 4326 },
    ])
    assert.equal(fallbackPicked?.column, 'geom_a')

    const setDef = setDefaultDataSource(dsStore, 'pg_1')
    assert.equal(removeDataSource(setDef, 'pg_1').sources.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('网页 HTML / 多媒体面板类型识别与停用态白名单 / Web HTML & multimedia pane kind detection and disabled-state route allowlist', () => {
  assert.equal(detectPaneMediaKind('report.html'), 'html')
  assert.equal(detectPaneMediaKind('map.png'), 'image')
  assert.equal(detectPaneMediaKind('photo.JPEG'), 'image')
  assert.equal(detectPaneMediaKind('flythrough.mp4'), 'video')
  assert.equal(detectPaneMediaKind('sales.dash'), 'dash')
  assert.equal(detectPaneMediaKind('BOARD.DASH?rev=1'), 'dash')
  assert.equal(detectPaneMediaKind('report.html?x=.dash'), 'html')
  assert.equal(detectClientMediaKind('demo.webp?t=1'), 'image')
  assert.equal(detectClientMediaKind('demo.mp4'), 'video')
  assert.equal(detectClientMediaKind('sales.dash?t=1'), 'dash')
  assert.equal(detectClientMediaKind('report.html'), 'html')

  setPluginEnabled(false)
  try {
    assert.equal(isWebgisRouteBlocked('/webgis/map-services'), false)
    assert.equal(isWebgisRouteBlocked('/webgis/basemap-schemes'), false)
    assert.equal(isWebgisRouteBlocked('/webgis/datasources'), false)
    assert.equal(isWebgisRouteBlocked('/webgis/datasources/test'), false)
    assert.equal(isWebgisRouteBlocked('/webgis/online/add'), true)
  } finally {
    setPluginEnabled(true)
  }
})

test('大数据库图层渲染策略：preferRenderer=deck、截断标识与点自动聚合 / Large DB layer render policy: preferRenderer=deck, truncation flag, and automatic point clustering', async () => {
  // 1) preferRenderer='deck' 使大面图层（如 8 万多边形）路由至 deck，有 duckTable 时进一步走 Arrow / 1) preferRenderer='deck' routes large polygon layers (e.g. 80k polygons) to deck, and to Arrow when duckTable is present
  const polyFc = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: { id: 1 },
        geometry: { type: 'Polygon', coordinates: [[[116, 39], [116.1, 39], [116.1, 39.1], [116, 39.1], [116, 39]]] },
      },
    ],
  }
  const deckGeoLayer = makeResultLayer({
    id: 'big_poly_geo',
    name: 'big_poly_geo',
    geojson: polyFc,
    source: 'postgis',
    totalCount: 80_000,
    preferRenderer: 'deck',
  })
  assert.equal(deckGeoLayer.renderer, 'deck')
  assert.equal(deckGeoLayer.dataFormat, 'geojson')

  const deckArrowLayer = makeResultLayer({
    id: 'big_poly_arrow',
    name: 'big_poly_arrow',
    geojson: polyFc,
    source: 'postgis',
    totalCount: 80_000,
    duckTable: 't_mock',
    duckGeom: { column: 'geom', format: 'geometry', sourceCrs: null },
    preferRenderer: 'deck',
  })
  assert.equal(deckArrowLayer.renderer, 'deck')
  assert.equal(deckArrowLayer.dataFormat, 'arrow')

  // 2) DuckDB 数据源：超 maxLoad 返回 truncated=true；点要素超 askFrom 自动开启聚合 / 2) DuckDB datasource: sets truncated=true above maxLoad and auto-enables clustering for points above askFrom
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-db-big-'))
  try {
    const dbPath = join(dir, 'pts.duckdb')
    const db = await DuckDBInstance.create(dbPath)
    const conn = await db.connect()
    try {
      await conn.run('CREATE TABLE pts (id INTEGER, lon DOUBLE, lat DOUBLE)')
      await conn.run(
        'INSERT INTO pts VALUES (1,116.1,39.1),(2,116.2,39.2),(3,116.3,39.3),(4,116.4,39.4),(5,116.5,39.5),(6,116.6,39.6),(7,116.7,39.7),(8,116.8,39.8)',
      )
    } finally {
      conn.closeSync()
      db.closeSync()
    }

    const fakeCtx = {
      credentials: { resolve: async () => null, set: async () => {} },
      logger: { warn: () => {} },
    }
    const mgr = createDataSourcesManager({
      ctx: fakeCtx,
      storeFile: join(dir, 'webgis-datasources.json'),
      legacyPostgisFile: join(dir, 'webgis-postgis.json'),
      getLegacyPostgis: () => ({}),
    })
    await mgr.saveSource({
      id: 'duck_trunc',
      type: 'duckdb',
      name: 'Truncated',
      filePath: dbPath,
      cluster: { askFrom: 3, autoClusterFrom: 100, maxLoad: 5 },
    })
    const res = await mgr.queryToLayer('duck_trunc', 'pts')
    assert.equal(res.rowCount, 5)
    assert.equal(res.truncated, true)
    assert.equal(res.cluster, true)
    assert.equal(res.layer.cluster, true)

    // WHERE 过滤到 2 行（<= askFrom 且 <= maxLoad）：不截断、不聚合 / WHERE filtered down to 2 rows (<= askFrom and <= maxLoad): neither truncated nor clustered
    const resSmall = await mgr.queryToLayer('duck_trunc', 'pts', { where: 'id <= 2' })
    assert.equal(resSmall.rowCount, 2)
    assert.equal(resSmall.truncated, undefined)
    assert.equal(resSmall.cluster, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('看板窗格状态操作：无静态 token、sourcePath/sourceMtimeMs 同步、重命名/删除联动 / dash pane state helpers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-v031-dash-'))
  try {
    const dashPath = join(dir, 'sales.dash')
    const valid = JSON.stringify({
      format: 'duckmap-dashboard',
      schemaVersion: 1,
      meta: { title: '销售看板', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
      cards: [],
    })
    writeFileSync(dashPath, valid)
    const badPath = join(dir, 'bad.dash')
    writeFileSync(badPath, '{ not json')

    const state = emptyWebgisState()
    // 注入一个普通 HTML 窗格，确保 dash 重命名/删除不误伤
    state.htmlPanes = [{
      id: 'pane_html', title: 'report.html', url: '/webgis/html-pane/abcdef0123456789/report.html',
      mediaKind: 'html', sourcePath: join(dir, 'report.html'), createdAt: 1,
    }]
    state.htmlPaneFocusId = 'pane_html'
    state.htmlPanesSeq = 1

    // 首次打开：dash 不签发静态 token，url 为空，记录工作区相对路径与 mtime
    const first = await openHtmlPaneInState(state, 'sess-dash', dashPath, undefined, {
      mediaKind: 'dash', relPath: 'boards/sales.dash', sourceMtimeMs: 111, validated: true,
    })
    assert.equal(first.existed, false)
    assert.equal(first.pane.mediaKind, 'dash')
    assert.equal(first.pane.url, '', 'dash 窗格不得签发静态 token URL')
    assert.equal(first.pane.sourcePath, 'boards/sales.dash')
    assert.equal(first.pane.sourceMtimeMs, 111)
    assert.equal(first.pane.title, 'sales')
    assert.equal(state.htmlPaneFocusId, first.pane.id)
    assert.equal(state.htmlPanesSeq, 2)
    const dashId = first.pane.id

    // 再次打开：按 sourcePath 聚焦并更新 mtime / 标题
    const again = await openHtmlPaneInState(state, 'sess-dash', dashPath, '销售看板', {
      mediaKind: 'dash', relPath: 'boards/sales.dash', sourceMtimeMs: 222, validated: true,
    })
    assert.equal(again.existed, true)
    assert.equal(again.pane.id, dashId)
    assert.equal(again.pane.title, '销售看板')
    assert.equal(again.pane.sourceMtimeMs, 222)
    assert.equal(state.htmlPanes.length, 2)
    assert.equal(state.htmlPanesSeq, 3)

    // 非法 dash 文件（未预校验路径）：拒绝且不新增窗格
    await assert.rejects(
      () => openHtmlPaneInState(state, 'sess-dash', badPath, undefined, { mediaKind: 'dash' }),
      (e) => e.code === 'DOC_INVALID' && /看板文件校验失败/.test(e.message),
    )
    assert.equal(state.htmlPanes.length, 2)

    // 重命名同步：sourcePath、标题（默认 basename 派生的标题）与 mtime 同步，普通 HTML 窗格不受影响
    const defaultTitlePane = await openHtmlPaneInState(emptyWebgisState(), 'sess-dash2', dashPath, undefined, {
      mediaKind: 'dash', relPath: 'boards/sales.dash', sourceMtimeMs: 111, validated: true,
    })
    assert.equal(defaultTitlePane.pane.title, 'sales')
    const st2 = emptyWebgisState()
    st2.htmlPanes = [defaultTitlePane.pane]
    st2.htmlPaneFocusId = defaultTitlePane.pane.id
    st2.htmlPanesSeq = 1
    assert.equal(updateHtmlPanePathsInState(st2, 'boards/other.dash', 'boards/x.dash'), 0, '不匹配的路径不更新')
    assert.equal(updateHtmlPanePathsInState(st2, 'boards/sales.dash', 'boards/renamed.dash', 333), 1)
    assert.equal(st2.htmlPanes[0].sourcePath, 'boards/renamed.dash')
    assert.equal(st2.htmlPanes[0].sourceMtimeMs, 333)
    assert.equal(st2.htmlPanes[0].title, 'renamed')
    assert.equal(st2.htmlPanesSeq, 2)

    // 删除同步：移除 dash 窗格并回退焦点；HTML 窗格保持不动
    assert.equal(removeHtmlPanesBySourcePath(state, 'boards/nope.dash'), 0)
    const removed = removeHtmlPanesBySourcePath(state, 'boards/sales.dash')
    assert.equal(removed, 1)
    assert.equal(state.htmlPanes.length, 1)
    assert.equal(state.htmlPanes[0].id, 'pane_html')
    assert.equal(state.htmlPaneFocusId, 'pane_html')
    assert.equal(state.htmlPanesSeq, 4)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
