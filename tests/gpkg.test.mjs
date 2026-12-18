import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  getGpkgSrsDefinition,
  inspectGpkgSqlite,
  iterateGpkgLayer,
  parseGpkgGeometryBlob,
} from '../lib/formats/parsers/gpkg-sqlite.js'
import { inspectSource, loadSelectedLayers } from '../lib/formats/registry.js'
import { TileArchiveError } from '../lib/tiles/errors.js'
import { makeGpkg, makeGpkgBlob } from './_fixtures.mjs'

function tmpDir() {
  return mkdtempSync(join(tmpdir(), 'duckmap-gpkg-'))
}

/** 纯 JS 回退加载用的 stub 引擎（不联网、不启动 DuckDB）。 */
function stubEngine({ threshold = 50000, spatial = false } = {}) {
  let seq = 0
  const tables = new Map()
  return {
    threshold,
    hasSpatial: spatial,
    ensureSpatial: async () => spatial,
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

function baseFixture(dir) {
  return makeGpkg(join(dir, 'sample.gpkg'), {
    layers: [
      {
        name: 'roads',
        title: '道路图层',
        description: '道路描述',
        geometryType: 'LINESTRING',
        srsId: 4326,
        fields: [{ name: 'name', type: 'TEXT' }, { name: 'rank', type: 'INTEGER' }],
        rows: [
          { geometry: { type: 'LineString', coordinates: [[116.3, 39.9], [116.4, 39.95]] }, props: { name: '长安街', rank: 1 } },
          { geometry: { type: 'LineString', coordinates: [[116.3, 39.8], [116.5, 39.85]] }, props: { name: '二环', rank: 2 } },
        ],
      },
      {
        name: 'poi',
        title: '兴趣点',
        description: 'POI 描述',
        geometryType: 'POINT',
        srsId: 3857,
        envelopeType: 1,
        fields: [{ name: 'name', type: 'TEXT' }],
        rows: [
          { geometry: { type: 'Point', coordinates: [12950000, 4820000] }, props: { name: '中心' } },
        ],
      },
      { name: 'attrs', geometryType: 'Table', fields: [] },
      { name: 'basemap_tiles', contentDataType: 'tiles', fields: [] },
    ],
  })
}

test('inspectGpkgSqlite：多图层枚举、字段/几何类型/CRS/要素数与非空间跳过 / layer enumeration', () => {
  const dir = tmpDir()
  try {
    const file = baseFixture(dir)
    const res = inspectGpkgSqlite(file)
    assert.equal(res.layers.length, 4)
    assert.deepEqual(res.warnings, [])
    const names = res.layers.map((l) => l.name)
    assert.deepEqual(names, ['roads', 'poi', 'attrs', 'basemap_tiles'])

    const roads = res.layers.find((l) => l.name === 'roads')
    assert.equal(roads.spatial, true)
    assert.equal(roads.title, '道路图层')
    assert.equal(roads.description, '道路描述')
    assert.equal(roads.geometryType, 'LineString')
    assert.equal(roads.geometryColumn, 'geom')
    assert.equal(roads.featureCount, 2)
    assert.ok(roads.fields.includes('fid'))
    assert.ok(roads.fields.includes('name') && roads.fields.includes('rank'))
    assert.equal(roads.fields.includes('geom'), false, '字段列表不含几何列')
    assert.equal(roads.crs, 'EPSG:4326')
    assert.equal(roads.crsUndefined, false)
    assert.equal(roads.srsId, 4326)
    assert.equal(roads.dataType, 'features')
    assert.equal(roads.note, undefined)

    const poi = res.layers.find((l) => l.name === 'poi')
    assert.equal(poi.spatial, true)
    assert.equal(poi.geometryType, 'Point')
    assert.equal(poi.crs, 'EPSG:3857')
    assert.equal(poi.crsOrg, 'EPSG')
    assert.equal(poi.srsId, 3857)
    assert.equal(poi.featureCount, 1)

    const attrs = res.layers.find((l) => l.name === 'attrs')
    assert.equal(attrs.spatial, false)
    assert.equal(attrs.geometryType, 'Table')
    assert.equal(attrs.dataType, 'attributes')
    assert.equal(attrs.note, '非空间内容，跳过')
    assert.deepEqual(attrs.fields, [])

    const tiles = res.layers.find((l) => l.name === 'basemap_tiles')
    assert.equal(tiles.spatial, false)
    assert.equal(tiles.geometryType, 'Raster')
    assert.equal(tiles.dataType, 'tiles')
    assert.equal(tiles.note, '非空间内容，跳过')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('inspectGpkgSqlite：CRS 未定义（srs 0/-1）、缺失 SRS 定义、非 EPSG 组织提示 / CRS warnings', () => {
  const dir = tmpDir()
  try {
    const file = makeGpkg(join(dir, 'crs.gpkg'), {
      srs: [
        { srs_id: 5000, organization: 'CUSTOM', organization_coordsys_id: 0, definition: 'LOCAL_CS["x"]' },
        { srs_id: 3857, organization: 'EPSG', organization_coordsys_id: 3857, definition: 'PROJCS["WGS 84 / Pseudo-Mercator"]' },
      ],
      layers: [
        { name: 'undef0', geometryType: 'POINT', srsId: 0, rows: [{ geometry: { type: 'Point', coordinates: [1, 2] }, props: { name: 'a' } }] },
        { name: 'undefneg', geometryType: 'POINT', srsId: -1, rows: [{ geometry: { type: 'Point', coordinates: [1, 2] }, props: { name: 'a' } }] },
        { name: 'missing_srs', geometryType: 'POINT', srsId: 9999, rows: [{ geometry: { type: 'Point', coordinates: [1, 2] }, props: { name: 'a' } }] },
        { name: 'custom_org', geometryType: 'POINT', srsId: 5000, rows: [{ geometry: { type: 'Point', coordinates: [1, 2] }, props: { name: 'a' } }] },
        { name: 'mercator', geometryType: 'POINT', srsId: 3857, rows: [{ geometry: { type: 'Point', coordinates: [1, 2] }, props: { name: 'a' } }] },
      ],
    })
    const res = inspectGpkgSqlite(file)
    const byName = Object.fromEntries(res.layers.map((l) => [l.name, l]))
    assert.equal(byName.undef0.crsUndefined, true)
    assert.equal(byName.undef0.crs, 'EPSG:4326')
    assert.equal(byName.undef0.note, 'CRS 未定义，按 WGS84 处理')
    assert.ok(byName.undef0.warnings.some((w) => /未定义/.test(w)))
    assert.equal(byName.undefneg.crsUndefined, true)
    assert.ok(byName.undefneg.warnings.some((w) => /未定义/.test(w)))

    assert.equal(byName.missing_srs.crsUndefined, true)
    assert.ok(byName.missing_srs.warnings.some((w) => /未在 gpkg_spatial_ref_sys 中定义/.test(w)))

    assert.equal(byName.custom_org.crsUndefined, true)
    assert.equal(byName.custom_org.crsOrg, 'CUSTOM')
    assert.ok(byName.custom_org.warnings.some((w) => /无法映射到 EPSG/.test(w)))

    assert.equal(byName.mercator.crsUndefined, false)
    assert.equal(byName.mercator.crs, 'EPSG:3857')
    assert.deepEqual(byName.mercator.warnings, [])
    assert.ok(res.warnings.length >= 4)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('inspectGpkgSqlite：缺失 gpkg_geometry_columns / 声明表不存在 的要素层标记为非空间并附注 / broken layer declarations', () => {
  const dir = tmpDir()
  try {
    const file = makeGpkg(join(dir, 'broken.gpkg'), {
      layers: [
        { name: 'ok', geometryType: 'POINT', rows: [{ geometry: { type: 'Point', coordinates: [1, 2] }, props: { name: 'ok' } }] },
        { name: 'nogeomcol', geometryType: 'POINT', missingGeomColumns: true, rows: [{ geometry: { type: 'Point', coordinates: [1, 2] }, props: { name: 'x' } }] },
        { name: 'ghost', geometryType: 'POINT', missingTable: true },
      ],
    })
    const res = inspectGpkgSqlite(file)
    const byName = Object.fromEntries(res.layers.map((l) => [l.name, l]))
    assert.equal(byName.ok.spatial, true)
    assert.equal(byName.nogeomcol.spatial, false)
    assert.equal(byName.nogeomcol.geometryType, 'Table')
    assert.match(byName.nogeomcol.note, /缺少几何列定义/)
    assert.equal(byName.ghost.spatial, false)
    assert.match(byName.ghost.note, /不存在/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('inspectGpkgSqlite：损坏文件 / 非 SQLite / 缺 gpkg_contents / 空 contents / 无空间层 抛 CORRUPT_FILE / corrupt GPKG rejection', () => {
  const dir = tmpDir()
  try {
    const garbage = join(dir, 'garbage.gpkg')
    writeFileSync(garbage, Buffer.alloc(256, 0x42))
    assert.throws(() => inspectGpkgSqlite(garbage), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE')

    const plain = join(dir, 'plain.gpkg')
    const db = new DatabaseSync(plain)
    db.exec('CREATE TABLE foo (id INTEGER)')
    db.close()
    assert.throws(() => inspectGpkgSqlite(plain), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE' && /缺少 gpkg_contents/.test(err.message))

    const emptyContents = makeGpkg(join(dir, 'empty.gpkg'), { layers: [] })
    assert.throws(() => inspectGpkgSqlite(emptyContents), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE' && /不含任何图层/.test(err.message))

    const onlyNonSpatial = makeGpkg(join(dir, 'nonspatial.gpkg'), { layers: [{ name: 'attrs', geometryType: 'Table' }] })
    assert.throws(() => inspectGpkgSqlite(onlyNonSpatial), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE' && /没有有效的空间要素图层/.test(err.message))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseGpkgGeometryBlob：Point/LineString/Polygon、信封（0/1/2/4）、SRID、空几何、坏 blob / geometry blob parsing', () => {
  const point = { type: 'Point', coordinates: [116.39, 39.9] }
  const line = { type: 'LineString', coordinates: [[116.3, 39.8], [116.4, 39.9], [116.5, 40.0]] }
  const poly = { type: 'Polygon', coordinates: [[[116.3, 39.9], [116.4, 39.9], [116.4, 40.0], [116.3, 40.0], [116.3, 39.9]]] }
  for (const envelopeType of [0, 1, 2, 4]) {
    for (const [geom, srsId] of [[point, 4326], [line, 3857], [poly, 4326]]) {
      const blob = makeGpkgBlob(geom, srsId, envelopeType)
      const out = parseGpkgGeometryBlob(blob)
      assert.equal(out.srsId, srsId)
      assert.deepEqual(out.geometry, geom)
    }
  }
  // 手工构造：header（大端/小端）+ 空几何标志位 0x10
  const emptyLe = new Uint8Array(8)
  emptyLe[0] = 0x47; emptyLe[1] = 0x50; emptyLe[2] = 0; emptyLe[3] = 0x01 | 0x10
  new DataView(emptyLe.buffer).setInt32(4, 4326, true)
  assert.deepEqual(parseGpkgGeometryBlob(emptyLe), { geometry: null, srsId: 4326 })
  // 大端 + 空几何
  const emptyBe = new Uint8Array(8)
  emptyBe[0] = 0x47; emptyBe[1] = 0x50; emptyBe[2] = 0; emptyBe[3] = 0x10
  new DataView(emptyBe.buffer).setInt32(4, 3857, false)
  assert.deepEqual(parseGpkgGeometryBlob(emptyBe), { geometry: null, srsId: 3857 })

  // 坏 blob
  assert.throws(() => parseGpkgGeometryBlob(new Uint8Array(4)), /过短/)
  assert.throws(() => parseGpkgGeometryBlob(new Uint8Array([0x58, 0x59, 0, 1, 0, 0, 0, 0])), /magic/)
  // 有效头 + 垃圾 WKB
  const badWkb = new Uint8Array(8 + 4)
  badWkb[0] = 0x47; badWkb[1] = 0x50; badWkb[3] = 1
  badWkb.set([0xff, 0xff, 0xff, 0xff], 8)
  assert.throws(() => parseGpkgGeometryBlob(badWkb), /WKB|缺少/)
  // 带 envelope 但长度不足（缺少 WKB）
  const truncated = new Uint8Array(8 + 32) // envType 1 需要 8+32 头，但无 WKB 数据
  truncated[0] = 0x47; truncated[1] = 0x50; truncated[3] = 1 | (1 << 1)
  assert.throws(() => parseGpkgGeometryBlob(truncated), /缺少 WKB/)
})

test('getGpkgSrsDefinition：读取 4326/3857 WKT，未知/缺失返回 null / SRS definitions', () => {
  const dir = tmpDir()
  try {
    const file = baseFixture(dir)
    assert.equal(getGpkgSrsDefinition(file, 4326), 'GEOGCS["WGS 84"]')
    assert.equal(getGpkgSrsDefinition(file, 3857), 'PROJCS["WGS 84 / Pseudo-Mercator"]')
    assert.equal(getGpkgSrsDefinition(file, 99999), null)
    assert.equal(getGpkgSrsDefinition(join(dir, 'missing.gpkg'), 4326), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('iterateGpkgLayer：分页流式读取、坏几何计数、缺失/非空间/空文件错误 / paging, bad geometry counting and errors', async () => {
  const dir = tmpDir()
  try {
    const file = baseFixture(dir)
    // 追加 1 条坏几何 + 1 条 NULL 几何到 roads
    const db = new DatabaseSync(file)
    const ins = db.prepare('INSERT INTO roads (geom, name, rank) VALUES (?, ?, ?)')
    ins.run(Buffer.from('BADBLOB!'), '坏几何', 9)
    ins.run(null, '空几何', 9)
    db.close()

    const rows = []
    const res = await iterateGpkgLayer(file, 'roads', (row, idx) => { rows.push({ idx, ...row }) }, { pageSize: 1 })
    assert.equal(res.total, 2)
    assert.equal(res.badCount, 2)
    assert.equal(res.layer.name, 'roads')
    assert.equal(rows.length, 2)
    assert.deepEqual(rows.map((r) => r.idx), [0, 1])
    assert.equal(rows[0].properties.name, '长安街')
    assert.equal(rows[0].properties.rank, 1)
    assert.deepEqual(rows[0].geometry, { type: 'LineString', coordinates: [[116.3, 39.9], [116.4, 39.95]] })

    // 3857 图层（带 envelope）也能读取
    const poiRows = []
    const poiRes = await iterateGpkgLayer(file, 'poi', (row) => { poiRows.push(row) })
    assert.equal(poiRes.total, 1)
    assert.equal(poiRows[0].properties.name, '中心')
    assert.deepEqual(poiRows[0].geometry, { type: 'Point', coordinates: [12950000, 4820000] })

    // maxFeatures 超限 → FILE_TOO_LARGE
    await assert.rejects(
      iterateGpkgLayer(file, 'roads', () => {}, { maxFeatures: 1 }),
      (err) => err instanceof TileArchiveError && err.code === 'FILE_TOO_LARGE',
    )
    // 不存在的图层 / 非空间表
    await assert.rejects(iterateGpkgLayer(file, 'nope', () => {}), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE')
    await assert.rejects(iterateGpkgLayer(file, 'attrs', () => {}), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE')
    // 空文件 / 不存在文件
    const empty = join(dir, 'empty.gpkg')
    writeFileSync(empty, '')
    await assert.rejects(iterateGpkgLayer(empty, 'roads', () => {}), (err) => err instanceof TileArchiveError && err.code === 'EMPTY_FILE')
    await assert.rejects(iterateGpkgLayer(join(dir, 'nope.gpkg'), 'roads', () => {}), (err) => err instanceof TileArchiveError && err.code === 'FILE_NOT_FOUND')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('inspectSource / loadSelectedLayers：GPKG 多图层探测、非空间跳过、SQLite 回退加载 / registry integration via SQLite fallback', async () => {
  const dir = tmpDir()
  try {
    const file = baseFixture(dir)
    const engine = stubEngine()
    const { inspect, plan } = await inspectSource(engine, file, { persistPlan: false })
    assert.equal(inspect.ok, true)
    assert.equal(inspect.format, 'gpkg')
    assert.equal(inspect.kind, 'vector-layers')
    assert.equal(inspect.status, 'ready')
    assert.equal(inspect.fileName, 'sample.gpkg')
    assert.equal(inspect.layerCount, 4)
    assert.equal(inspect.effectiveSpatialLayers, 2)
    assert.equal(inspect.exceedsThreshold, false)
    assert.equal(inspect.threshold, 10)
    assert.equal(plan, null)
    assert.match(inspect.runId, /^[a-f0-9]{32,64}$/)
    const roadsCand = inspect.layers.find((l) => l.name === 'roads')
    assert.equal(roadsCand.spatial, true)
    assert.equal(roadsCand.geometryType, 'LineString')
    assert.equal(roadsCand.title, '道路图层')
    assert.equal(roadsCand.featureCount, 2)
    assert.ok(roadsCand.fields.includes('name') && roadsCand.fields.includes('rank'))
    const attrsCand = inspect.layers.find((l) => l.name === 'attrs')
    assert.equal(attrsCand.spatial, false)
    assert.equal(attrsCand.note, '非空间内容，跳过')
    assert.deepEqual(inspect.skipped.map((s) => s.name), ['attrs', 'basemap_tiles'])

    // 自动全选（≤阈值）：加载 2 个空间图层并跳过非空间
    const loaded = await loadSelectedLayers(engine, {
      inspect, realPath: file, fileName: 'sample.gpkg', displayPath: file,
    })
    assert.equal(loaded.status, 'loaded')
    assert.equal(loaded.format, 'gpkg')
    assert.equal(loaded.layers.length, 2)
    assert.equal(loaded.failed.length, 0)
    assert.equal(loaded.skipped.length, 2)
    assert.match(loaded.message, /已上图 2 个图层/)
    const roadsLayer = loaded.layers.find((l) => l.candidate.name === 'roads')
    assert.equal(roadsLayer.kind, 'vector')
    assert.equal(roadsLayer.displayName, '道路图层')
    assert.equal(roadsLayer.data.totalCount, 2)
    assert.equal(roadsLayer.data.small, true)
    assert.equal(roadsLayer.data.geojson.features.length, 2)
    assert.deepEqual(roadsLayer.data.geojson.features[0].geometry, { type: 'LineString', coordinates: [[116.3, 39.9], [116.4, 39.95]] })
    assert.equal(roadsLayer.data.geojson.features[0].properties.name, '长安街')
    assert.equal(roadsLayer.sourceGroup?.fileName, 'sample.gpkg')
    assert.equal(roadsLayer.sourceGroup?.format, 'gpkg')
    assert.equal(loaded.layers[1].sourceGroup?.id, roadsLayer.sourceGroup?.id, '同源多图层共享 sourceGroup')

    // 显式选单层 + 不加载其它层
    const single = await loadSelectedLayers(engine, {
      inspect, realPath: file, fileName: 'sample.gpkg', displayPath: file,
    }, { layers: ['poi'] })
    assert.equal(single.layers.length, 1)
    assert.equal(single.layers[0].candidate.name, 'poi')
    assert.equal(single.layers[0].data.totalCount, 1)
    assert.equal(single.layers[0].data.crsInfo.crs, 'EPSG:3857')

    // 未知层 / 非空间层错误
    await assert.rejects(loadSelectedLayers(engine, { inspect, realPath: file, fileName: 'sample.gpkg', displayPath: file }, { layers: ['nope'] }), (err) => err instanceof TileArchiveError && err.code === 'LAYER_NOT_FOUND')
    await assert.rejects(loadSelectedLayers(engine, { inspect, realPath: file, fileName: 'sample.gpkg', displayPath: file }, { layers: ['attrs'] }), (err) => err instanceof TileArchiveError && err.code === 'INVALID_REQUEST')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('GPKG：>10 层触发 needs_selection，选层加载成功；全部失败抛首个错误 / threshold selection and failure propagation', async () => {
  const dir = tmpDir()
  try {
    const layers = []
    for (let i = 0; i < 12; i++) {
      layers.push({
        name: `layer_${String(i).padStart(2, '0')}`,
        geometryType: 'POINT',
        rows: [
          { geometry: { type: 'Point', coordinates: [116 + i * 0.01, 39 + i * 0.01] }, props: { name: `L${i}`, idx: i } },
        ],
      })
    }
    layers.push({ name: 'empty_geom', geometryType: 'POINT', rows: [{ geometry: null, props: { name: 'bad' } }] })
    const file = makeGpkg(join(dir, 'many.gpkg'), { layers })
    const engine = stubEngine()
    const { inspect } = await inspectSource(engine, file, { persistPlan: false })
    assert.equal(inspect.status, 'needs_selection')
    assert.equal(inspect.needsSelection, true)
    assert.equal(inspect.exceedsThreshold, true)
    assert.equal(inspect.threshold, 10)
    assert.equal(inspect.effectiveSpatialLayers, 13)
    assert.equal(inspect.layerCount, 13)

    // 未指定图层 → LAYER_SELECTION_REQUIRED
    await assert.rejects(
      loadSelectedLayers(engine, { inspect, realPath: file, fileName: 'many.gpkg', displayPath: file }),
      (err) => err instanceof TileArchiveError && err.code === 'LAYER_SELECTION_REQUIRED',
    )

    // 指定 2 层加载成功
    const sel = await loadSelectedLayers(engine, { inspect, realPath: file, fileName: 'many.gpkg', displayPath: file }, { layers: ['layer_11', 'layer_00'] })
    assert.equal(sel.layers.length, 2)
    assert.deepEqual(sel.layers.map((l) => l.candidate.name), ['layer_11', 'layer_00'])
    assert.equal(sel.layers[0].data.geojson.features[0].properties.name, 'L11')
    assert.equal(sel.failed.length, 0)

    // 单层无有效几何 → 全部失败抛出 CORRUPT_FILE
    await assert.rejects(
      loadSelectedLayers(engine, { inspect, realPath: file, fileName: 'many.gpkg', displayPath: file }, { layers: ['empty_geom'] }),
      (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE',
    )

    // 部分失败：empty_geom 与 layer_00 一起选 → layer_00 成功、empty_geom 记入 failed
    const partial = await loadSelectedLayers(engine, { inspect, realPath: file, fileName: 'many.gpkg', displayPath: file }, { layers: ['empty_geom', 'layer_00'] })
    assert.equal(partial.layers.length, 1)
    assert.equal(partial.failed.length, 1)
    assert.equal(partial.failed[0].name, 'empty_geom')
    assert.equal(partial.failed[0].code, 'CORRUPT_FILE')
    assert.match(partial.message, /失败 1 层/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
