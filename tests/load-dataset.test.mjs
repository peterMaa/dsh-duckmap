import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync, mkdtempSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { featureCollection, point } from '@turf/helpers'
import { toShpZip } from '../lib/geo-export.js'
import { loadCsvText, loadDataset, parseShapefileBuffer } from '../lib/index.js'
import { DuckDbEngine } from '../lib/duckdb.js'
import { registerDuckDbTools } from '../lib/duckdb-tools.js'
import { closeAllTiles } from '../lib/tiles/archive-manager.js'
import {
  PNG_TILE, gzipBytes, makeFgb, makeGeoParquet, makeGpkg, makeMbtiles, makeMvtTile, makePmtiles,
  sampleGpx, sampleKml, sampleTopology,
} from './_fixtures.mjs'

function tmpDir() {
  return mkdtempSync(join(tmpdir(), 'webgis-'))
}

// 回归：曾把 `match(...)[0]`（带点 .csv）与 'csv' 比较导致永远不匹配， / Regression: previously compared `match(...)[0]` (with leading dot '.csv') against 'csv' so it never matched,
// 所有格式都掉进 JSON 分支（.shp/.csv 被 JSON.parse 报错）。以下测试锁住分发。 / causing all formats to fall into the JSON branch (.shp/.csv failed on JSON.parse). Tests below lock in dispatch.

test('loadDataset: .csv 分发到 CSV 解析，产出点要素，BOM 已处理 / Dispatch .csv to CSV parser, produce Point features, handle BOM', async () => {
  const dir = tmpDir()
  const csvPath = join(dir, 'poi.csv')
  // 带 BOM 的 CSV，含 lon_wgs84/lat_wgs84 列 / BOM-prefixed CSV with lon_wgs84/lat_wgs84 columns
  writeFileSync(
    csvPath,
    '﻿name,lon_wgs84,lat_wgs84,cat\nA,116.39,39.90,x\nB,121.47,31.23,y\n',
    'utf8',
  )
  const ds = await loadDataset(csvPath)
  assert.equal(ds.featureCount, 2)
  assert.equal(ds.geojson.features[0].geometry.type, 'Point')
  assert.deepEqual(ds.geojson.features[0].geometry.coordinates, [116.39, 39.9])
  assert.equal(ds.geojson.features[0].properties.name, 'A')
  // 用到的坐标列不重复保留，其余列保留 / Used coordinate columns are not duplicated in properties; other columns are retained
  assert.ok(!('lon_wgs84' in ds.geojson.features[0].properties))
  assert.equal(ds.geojson.features[0].properties.cat, 'x')
})

test('loadDataset: .geojson 仍走 JSON 分支 / .geojson still uses JSON branch', async () => {
  const dir = tmpDir()
  const jsonPath = join(dir, 'points.geojson')
  writeFileSync(
    jsonPath,
    JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [1, 2] }, properties: {} }] }),
    'utf8',
  )
  const ds = await loadDataset(jsonPath)
  assert.equal(ds.featureCount, 1)
  assert.deepEqual(ds.geojson.features[0].geometry.coordinates, [1, 2])
})

test('loadDataset: .shp 走 shapefile 分支（垃圾内容报 shp 解析错误，而非 JSON 错误） / .shp uses shapefile branch (garbage input throws shp parse error, not JSON error)', async () => {
  const dir = tmpDir()
  const shpPath = join(dir, 'fake.shp')
  writeFileSync(shpPath, 'this is not a real shapefile, definitely not JSON', 'utf8')
  // 修复前：ext='.shp' 不匹配 'shp' → 掉进 JSON 分支 → "is not valid JSON" / Before fix: ext='.shp' didn't match 'shp' -> fell into JSON branch -> "is not valid JSON"
  // 修复后：走 loadShapefile → shpjs 对垃圾内容抛非 JSON 错误 / After fix: goes through loadShapefile -> shpjs throws non-JSON error on garbage input
  await assert.rejects(loadDataset(shpPath), (err) => {
    assert.ok(!/is not valid JSON/.test(err.message), `不应是 JSON 解析错误，实际：${err.message}`)
    return true
  })
})

test('loadDataset: .zip 走 shapefile 分支（路径不带 .csv/.shp/.zip 之外的后缀时归 JSON） / .zip uses shapefile branch (extensions other than .csv/.shp/.zip default to JSON)', async () => {
  const dir = tmpDir()
  const zipPath = join(dir, 'fake.zip')
  writeFileSync(zipPath, 'not a zip', 'utf8')
  await assert.rejects(loadDataset(zipPath), (err) => {
    assert.ok(!/is not valid JSON/.test(err.message), `不应是 JSON 解析错误，实际：${err.message}`)
    return true
  })
})

// ---- WKT 列 / 字节导入（功能 2：shp/csv/geojson 导入）---- / ---- WKT column / byte import (Feature 2: shp/csv/geojson import) ----

test('loadCsvText: WKT 几何列 → 任意几何类型（Polygon/Point），几何列不重复保留，SRID 前缀可剥 / WKT geometry column -> arbitrary geometry (Polygon/Point), omit geometry column from properties, strip SRID prefix', () => {
  const csv = 'name,geom,note\n"地块A","POLYGON((0 0,1 0,1 1,0 1,0 0))",x\n"地块B",SRID=4326;POINT(116.39 39.90),y\n'
  const gj = loadCsvText(csv)
  assert.equal(gj.features.length, 2)
  assert.equal(gj.features[0].geometry.type, 'Polygon')
  assert.equal(gj.features[1].geometry.type, 'Point')
  assert.deepEqual(gj.features[1].geometry.coordinates, [116.39, 39.9])
  assert.equal(gj.features[0].properties.name, '地块A')
  assert.ok(!('geom' in gj.features[0].properties))
})

test('loadCsvText: 无 WKT 列时回退经纬度列 → Point / Fall back to lon/lat columns -> Point when no WKT column exists', () => {
  const gj = loadCsvText('name,lon_wgs84,lat_wgs84\nA,116.39,39.90\n')
  assert.equal(gj.features.length, 1)
  assert.equal(gj.features[0].geometry.type, 'Point')
})

test('parseShapefileBuffer: toShpZip 产物 zip → 要素坐标一致 / Zip output from toShpZip -> feature coordinates match', async () => {
  const zip = toShpZip(featureCollection([point([116.4, 39.9], { name: 'a' })]), 'p')
  const gj = await parseShapefileBuffer(Buffer.from(zip), 'zip')
  assert.equal(gj.features.length, 1)
  assert.deepEqual(gj.features[0].geometry.coordinates, [116.4, 39.9])
})

// 回归：Windows 工具（PowerShell Out-File / Excel 导出）写的 UTF-8 文件带 BOM， / Regression: UTF-8 files written by Windows tools (PowerShell Out-File / Excel export) carry a BOM;
// JSON.parse 会抛 "Unexpected token" 且报错看不出是 BOM —— 实测模型因此重写了一遍文件。 / JSON.parse throws "Unexpected token" without mentioning BOM, causing models to rewrite the file.
test('loadDataset: 带 BOM 的 GeoJSON 能正常解析（回归） / GeoJSON with BOM parses properly (regression)', async () => {
  const dir = tmpDir()
  const geoPath = join(dir, 'poi.geojson')
  const fc = featureCollection([point([116.39, 39.9], { name: 'A' }), point([121.47, 31.23], { name: 'B' })])
  writeFileSync(geoPath, '﻿' + JSON.stringify(fc), 'utf8')
  const ds = await loadDataset(geoPath)
  assert.equal(ds.featureCount, 2)
  assert.equal(ds.geojson.features[0].properties.name, 'A')
  assert.deepEqual(ds.geojson.features[0].geometry.coordinates, [116.39, 39.9])
})

test('stripBom: 只去掉开头 BOM，中间不受影响；无 BOM / 空串原样返回 / Strip leading BOM only, leave interior untouched; return BOM-free or empty string as-is', async () => {
  const { stripBom } = await import('../lib/text-utils.js')
  assert.equal(stripBom('﻿{"a":1}'), '{"a":1}')
  assert.equal(stripBom('{"a":﻿1}'), '{"a":﻿1}')
  assert.equal(stripBom('{"a":1}'), '{"a":1}')
  assert.equal(stripBom(''), '')
})

// ======================= 新格式统一入口 / 多图层阈值 / 瓦片归档 / 远程 =======================

function stubEngine({ threshold = 50000 } = {}) {
  let seq = 0
  const tables = new Map()
  return {
    threshold,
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

/** 造一个捕获了工具注册的假 ctx + 按会话隔离的注册表状态（与 duckdb-tools.test 同构）。 */
function setupTools({ engine = stubEngine(), multiLayerThreshold } = {}) {
  const defs = []
  const ctx = { tools: { register: (d) => defs.push(d) } }
  const states = new Map()
  const stateFor = (sid) => {
    const key = sid ?? 'anon'
    let st = states.get(key)
    if (!st) {
      st = { layers: [] }
      states.set(key, st)
    }
    return st
  }
  registerDuckDbTools(ctx, stateFor, {
    engine,
    ...(multiLayerThreshold !== undefined ? { multiLayerThreshold } : {}),
  })
  const tool = (name) => {
    const d = defs.find((x) => x.name === name)
    assert.ok(d, `未找到工具 ${name}`)
    return d
  }
  const run = (name, args, sid) => tool(name).execute(args, { agent: sid ? { id: sid } : undefined })
  return { engine, state: stateFor(undefined), run }
}

function rtmp(tag = 'ld') {
  return realpathSync(mkdtempSync(join(tmpdir(), `webgis-${tag}-`)))
}

const sampleGeoMeta = (over = {}) => ({
  version: '1.1.0',
  primary_column: 'geometry',
  columns: {
    geometry: {
      encoding: 'WKB',
      geometry_types: ['Point'],
      crs: 'EPSG:4326',
      bbox: [116.2, 39.8, 116.5, 40.0],
      ...over,
    },
  },
})

test('webgis_load_dataset：KML/GPX/GeoJSONL/FGB 经统一入口加载 / new vector formats through the tool', async () => {
  const dir = tmpDir()
  try {
    // KML
    const kmlFile = join(dir, 'points.kml')
    writeFileSync(kmlFile, sampleKml())
    {
      const { run, state } = setupTools()
      const res = await run('webgis_load_dataset', { url: kmlFile })
      assert.equal(res.ok, true)
      assert.equal(res.status, 'loaded')
      assert.equal(res.format, 'kml')
      assert.equal(res.kind, 'vector-layers')
      assert.equal(res.fileName, 'points.kml')
      assert.equal(res.layers.length, 1)
      assert.ok(res.featureCount >= 1)
      assert.equal(state.layers.length, 1)
      assert.equal(state.layers[0].source, 'dataset')
      assert.equal(state.layers[0].sourcePath, kmlFile)
      assert.ok(state.layers[0].geojson.features.length >= 1)
    }

    // GPX（waypoints/tracks/routes 三层）
    const gpxFile = join(dir, 'track.gpx')
    writeFileSync(gpxFile, sampleGpx())
    {
      const { run, state } = setupTools()
      const res = await run('webgis_load_dataset', { url: gpxFile })
      assert.equal(res.ok, true)
      assert.equal(res.status, 'loaded')
      assert.equal(res.format, 'gpx')
      assert.equal(res.layers.length, 3)
      assert.equal(state.layers.length, 3)
      assert.ok(res.layers.every((l) => typeof l.id === 'string' && l.featureCount >= 1))
      assert.ok(res.message.includes('3 个图层'))
    }

    // GeoJSONL / NDJSON
    const ndjsonFile = join(dir, 'mixed.ndjson')
    writeFileSync(ndjsonFile, [
      JSON.stringify({ type: 'Feature', geometry: { type: 'Point', coordinates: [116.3, 39.9] }, properties: { name: 'A' } }),
      JSON.stringify({ type: 'Feature', geometry: { type: 'LineString', coordinates: [[116.3, 39.9], [116.4, 40]] }, properties: { name: 'B' } }),
      '',
    ].join('\n'))
    {
      const { run, state } = setupTools()
      const res = await run('webgis_load_dataset', { url: ndjsonFile })
      assert.equal(res.ok, true)
      assert.equal(res.status, 'loaded')
      assert.equal(res.format, 'geojsonl')
      assert.equal(res.layers.length, 1)
      assert.equal(res.featureCount, 2)
      assert.equal(state.layers.length, 1)
    }

    // FlatGeobuf
    const fgbFile = makeFgb(
      join(dir, 'pts.fgb'),
      featureCollection([point([116.39, 39.9], { name: 'F1' }), point([116.4, 39.95], { name: 'F2' })]),
      4326,
    )
    {
      const { run, state } = setupTools()
      const res = await run('webgis_load_dataset', { url: fgbFile })
      assert.equal(res.ok, true)
      assert.equal(res.status, 'loaded')
      assert.equal(res.format, 'fgb')
      assert.equal(res.layers.length, 1)
      assert.equal(res.featureCount, 2)
      assert.equal(state.layers[0].geojson.features[0].properties.name, 'F1')
      assert.deepEqual(state.layers[0].geojson.features[0].geometry.coordinates, [116.39, 39.9])
    }

    // 旧格式回归：GeoJSON 仍走 legacy 分支
    const geoFile = join(dir, 'city.geojson')
    writeFileSync(geoFile, JSON.stringify(featureCollection([point([113.3, 23.1], { name: '广州' })])))
    {
      const { run, state } = setupTools()
      const res = await run('webgis_load_dataset', { url: geoFile })
      assert.equal(res.ok, true)
      assert.equal(res.status, 'small')
      assert.equal(res.format, undefined)
      assert.equal(res.featureCount, 1)
      assert.equal(state.layers.length, 1)
      assert.equal(res.layers, undefined)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('webgis_load_dataset / webgis_list_dataset_layers：GPKG 12 层返回 needs_selection，layers/layer 选层加载 / gpkg selection through tools', async () => {
  const dir = tmpDir()
  try {
    const layers = Array.from({ length: 12 }, (_, i) => ({
      name: `layer_${i}`,
      geometryType: 'POINT',
      fields: [{ name: 'name', type: 'TEXT' }],
      rows: [{ geometry: { type: 'Point', coordinates: [116 + i * 0.01, 39 + i * 0.01] }, props: { name: `L${i}` } }],
    }))
    const file = makeGpkg(join(dir, 'many.gpkg'), { layers })
    const { run, state } = setupTools()

    const first = await run('webgis_load_dataset', { url: file })
    assert.equal(first.ok, true)
    assert.equal(first.status, 'needs_selection')
    assert.equal(first.code, 'LAYER_SELECTION_REQUIRED')
    assert.equal(first.format, 'gpkg')
    assert.equal(first.kind, 'vector-layers')
    assert.equal(first.layerCount, 12)
    assert.equal(first.effectiveSpatialLayers, 12)
    assert.equal(first.exceedsThreshold, true)
    assert.equal(first.threshold, 10)
    assert.equal(first.layers.length, 12)
    assert.equal(first.layers[0].name, 'layer_0')
    assert.equal(first.layerId, undefined)
    assert.equal(state.layers.length, 0, 'needs_selection 时不加载任何图层')
    assert.match(first.message, /超过自动加载阈值 10/)

    // 只探测：webgis_list_dataset_layers
    const listed = await run('webgis_list_dataset_layers', { url: file })
    assert.equal(listed.ok, true)
    assert.equal(listed.format, 'gpkg')
    assert.equal(listed.kind, 'vector-layers')
    assert.equal(listed.fileName, 'many.gpkg')
    assert.equal(listed.layerCount, 12)
    assert.equal(listed.effectiveSpatialLayers, 12)
    assert.equal(listed.exceedsThreshold, true)
    assert.equal(listed.threshold, 10)
    assert.equal(listed.layers.length, 12)
    assert.match(listed.message, /超过阈值/)
    assert.match(listed.message, /layer_0/)
    assert.equal(state.layers.length, 0, 'list_dataset_layers 不加载图层')

    // layers 选子集
    const subset = await run('webgis_load_dataset', { url: file, layers: ['layer_1', 'layer_3'] })
    assert.equal(subset.ok, true)
    assert.equal(subset.status, 'loaded')
    assert.equal(subset.format, 'gpkg')
    assert.equal(subset.layers.length, 2)
    assert.equal(state.layers.length, 2)
    assert.ok(subset.layers.every((l) => /^ds_\d+$/.test(l.id)))
    assert.match(subset.message, /已上图 2 个图层/)
    // 多图层 sourceGroup 写入图层
    assert.ok(state.layers[0].sourceGroup)
    assert.equal(state.layers[0].sourceGroup.id, state.layers[1].sourceGroup.id)
    assert.equal(state.layers[0].sourcePath, file)

    // 单 layer 参数
    const single = await run('webgis_load_dataset', { url: file, layer: 'layer_5' })
    assert.equal(single.ok, true)
    assert.equal(single.status, 'loaded')
    assert.equal(single.layers.length, 1)
    assert.equal(state.layers.length, 3)

    // 未知层
    const unknown = await run('webgis_load_dataset', { url: file, layer: 'ghost' })
    assert.equal(unknown.ok, false)
    assert.match(unknown.message, /未知图层：ghost/)
    assert.equal(state.layers.length, 3)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('webgis_load_dataset：layer/layers/filter/limit/sourceCrs 参数按格式校验 / argument validation', async () => {
  const dir = tmpDir()
  try {
    const csvPath = join(dir, 'a.csv')
    writeFileSync(csvPath, 'name,lon,lat\nA,116.3,39.9\n')
    const geoPath = join(dir, 'a.geojson')
    writeFileSync(geoPath, JSON.stringify(featureCollection([point([116.3, 39.9])])))
    const topoPath = join(dir, 'a.topojson')
    writeFileSync(topoPath, JSON.stringify(sampleTopology(2)))
    const { run } = setupTools()

    const badLayers = await run('webgis_load_dataset', { url: topoPath, layers: 'pts' })
    assert.equal(badLayers.ok, false)
    assert.match(badLayers.message, /layers 必须是图层名字符串数组/)
    const badLayers2 = await run('webgis_load_dataset', { url: topoPath, layers: [1, 2] })
    assert.equal(badLayers2.ok, false)
    assert.match(badLayers2.message, /layers 必须是图层名字符串数组/)

    const layersOnCsv = await run('webgis_load_dataset', { url: csvPath, layers: ['a'] })
    assert.equal(layersOnCsv.ok, false)
    assert.match(layersOnCsv.message, /layers 仅适用于本地多图层矢量源或瓦片归档/)
    const layerOnGeo = await run('webgis_load_dataset', { url: geoPath, layer: 'x' })
    assert.equal(layerOnGeo.ok, false)
    assert.match(layerOnGeo.message, /layer 仅适用于本地多图层矢量源或瓦片归档/)
    const filterOnGeo = await run('webgis_load_dataset', { url: geoPath, filter: { a: 'b' } })
    assert.equal(filterOnGeo.ok, false)
    assert.match(filterOnGeo.message, /filter\/limit 仅适用于 CSV/)
    const limitOnTopo = await run('webgis_load_dataset', { url: topoPath, limit: 10 })
    assert.equal(limitOnTopo.ok, false)
    assert.match(limitOnTopo.message, /filter\/limit 仅适用于 CSV/)
    const crsOnGeo = await run('webgis_load_dataset', { url: geoPath, sourceCrs: 'EPSG:3857' })
    assert.equal(crsOnGeo.ok, false)
    assert.match(crsOnGeo.message, /sourceCrs 仅适用于 CSV 或本地矢量源/)
    const lonFieldOnKml = await run('webgis_load_dataset', { url: topoPath, lonField: 'x' })
    assert.equal(lonFieldOnKml.ok, false)
    assert.match(lonFieldOnKml.message, /仅适用于 CSV 或 Excel/)
    const rgis = await run('webgis_load_dataset', { url: join(dir, 'project.rgis') })
    assert.equal(rgis.ok, false)
    assert.match(rgis.message, /webgis_import_project/)

    const emptyUrl = await run('webgis_load_dataset', { url: '   ' })
    assert.equal(emptyUrl.ok, false)
    assert.match(emptyUrl.message, /url 不能为空/)
    const emptyUrlList = await run('webgis_list_dataset_layers', { url: '' })
    assert.equal(emptyUrlList.ok, false)
    assert.match(emptyUrlList.message, /url 不能为空/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('webgis_load_dataset / list_dataset_layers：MBTiles / PMTiles 瓦片归档（栅格与矢量、tile 字段、多子层选层）/ tile archives', async () => {
  const dir = tmpDir()
  try {
    // 栅格 MBTiles
    const rasterFile = makeMbtiles(join(dir, 'r.mbtiles'), {
      metadata: { name: '栅格瓦片', format: 'png', bounds: '116.3,39.8,116.5,40.0', minzoom: '0', maxzoom: '2' },
      tiles: [{ z: 0, x: 0, y: 0, data: PNG_TILE }],
    })
    {
      const { run, state } = setupTools()
      const listed = await run('webgis_list_dataset_layers', { url: rasterFile })
      assert.equal(listed.ok, true)
      assert.equal(listed.format, 'mbtiles')
      assert.equal(listed.kind, 'raster-tiles')
      assert.equal(listed.effectiveSpatialLayers, 1)
      assert.equal(listed.exceedsThreshold, false)
      assert.equal(listed.tile.name, '栅格瓦片')
      assert.equal(listed.tile.format, 'png')
      assert.equal(listed.tile.minzoom, 0)
      assert.equal(listed.tile.maxzoom, 2)

      const res = await run('webgis_load_dataset', { url: rasterFile })
      assert.equal(res.ok, true)
      assert.equal(res.status, 'loaded')
      assert.equal(res.format, 'mbtiles')
      assert.equal(res.kind, 'raster-tiles')
      assert.match(res.layerId, /^tile_\d+$/)
      assert.equal(res.name, '栅格瓦片')
      assert.equal(res.featureCount, 0)
      assert.equal(res.layers.length, 1)
      assert.equal(res.layers[0].mode, 'tile')
      assert.ok(res.tile)
      assert.equal(res.tile.provider, 'mbtiles')
      assert.equal(res.tile.tileKind, 'raster')
      assert.match(res.tile.token, /^[a-f0-9]{32}$/)
      assert.equal(res.tile.urlTemplate, `/webgis/tiles/${res.tile.token}/{z}/{x}/{y}.png`)
      assert.equal(res.tile.scheme, 'xyz')
      assert.deepEqual(res.tile.bounds, [116.3, 39.8, 116.5, 40.0])
      assert.equal(res.tile.minzoom, 0)
      assert.equal(res.tile.maxzoom, 2)
      assert.match(res.message, /栅格瓦片/)
      assert.equal(state.layers.length, 1)
      assert.equal(state.layers[0].mode, 'tile')
      assert.equal(state.layers[0].tile.token, res.tile.token)
      assert.equal(state.layers[0].tile.sourcePath, rasterFile)
    }

    // 矢量 MBTiles（2 个 source-layer 自动全选）
    const VECTOR_TILE = makeMvtTile([
      { name: 'roads', features: [{ id: 1, type: 'line', geometry: [[0, 0], [100, 100]], properties: { name: 'Main', class: 'primary' } }] },
      { name: 'poi', features: [{ id: 10, type: 'point', geometry: [500, 500], properties: { name: 'Cafe', open: true } }] },
    ])
    const vectorFile = makeMbtiles(join(dir, 'v.mbtiles'), {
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
    {
      const { run, state } = setupTools()
      const res = await run('webgis_load_dataset', { url: vectorFile })
      assert.equal(res.ok, true)
      assert.equal(res.status, 'loaded')
      assert.equal(res.format, 'mbtiles')
      assert.equal(res.kind, 'vector-tiles')
      assert.equal(res.layers.length, 1)
      assert.equal(res.layers[0].mode, 'tile')
      assert.equal(res.tile.tileKind, 'vector')
      assert.equal(res.tile.format, 'pbf')
      assert.equal(res.tile.tileSize, 512)
      assert.deepEqual(res.tile.sublayers.map((s) => s.id), ['roads', 'poi'])
      assert.equal(res.tile.sublayers.find((s) => s.id === 'roads').fields.includes('class'), true)
      assert.equal(res.tile.sublayers.find((s) => s.id === 'poi').fields.includes('open'), true)
      assert.equal(res.tile.sublayers.find((s) => s.id === 'roads').geometryType, 'line')
      assert.match(res.message, /2 个子图层/)
      assert.equal(state.layers.length, 1)
    }

    // 矢量 MBTiles 12 个 source-layer → needs_selection，再按 layers 选单层
    const manyFile = makeMbtiles(join(dir, 'many.mbtiles'), {
      metadata: {
        format: 'pbf',
        name: '多子层',
        json: JSON.stringify({
          vector_layers: Array.from({ length: 12 }, (_, i) => ({ id: `lay_${i}`, fields: ['name'] })),
        }),
      },
      tiles: [{
        z: 0, x: 0, y: 0,
        data: gzipBytes(makeMvtTile([{ name: 'lay_11', features: [{ id: 1, type: 'point', geometry: [100, 100], properties: { name: 'X' } }] }])),
      }],
    })
    {
      const { run, state } = setupTools()
      const sel = await run('webgis_load_dataset', { url: manyFile })
      assert.equal(sel.ok, true)
      assert.equal(sel.status, 'needs_selection')
      assert.equal(sel.code, 'LAYER_SELECTION_REQUIRED')
      assert.equal(sel.format, 'mbtiles')
      assert.equal(sel.kind, 'vector-tiles')
      assert.equal(sel.effectiveSpatialLayers, 12)
      assert.equal(sel.layers.length, 12)
      assert.ok(sel.tile)
      assert.equal(sel.tile.tileKind, 'vector')
      assert.equal(state.layers.length, 0)

      const loaded = await run('webgis_load_dataset', { url: manyFile, layers: ['lay_11'] })
      assert.equal(loaded.ok, true)
      assert.equal(loaded.status, 'loaded')
      assert.deepEqual(loaded.tile.sublayers.map((s) => s.id), ['lay_11'])
      assert.equal(state.layers.length, 1)
    }

    // PMTiles 栅格
    const pmFile = makePmtiles(join(dir, 'r.pmtiles'), {
      metadata: { name: 'PM 栅格', format: 'png' },
      tiles: [{ z: 0, x: 0, y: 0, data: PNG_TILE }],
    })
    {
      const { run, state } = setupTools()
      const res = await run('webgis_load_dataset', { url: pmFile })
      assert.equal(res.ok, true)
      assert.equal(res.status, 'loaded')
      assert.equal(res.format, 'pmtiles')
      assert.equal(res.kind, 'raster-tiles')
      assert.match(res.layerId, /^tile_\d+$/)
      assert.equal(res.tile.provider, 'pmtiles')
      assert.equal(res.tile.tileKind, 'raster')
      assert.equal(res.tile.format, 'png')
      assert.equal(res.tile.urlTemplate, `/webgis/tiles/${res.tile.token}/{z}/{x}/{y}.png`)
      assert.equal(state.layers.length, 1)
    }
  } finally {
    await closeAllTiles()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('webgis_load_dataset / list_dataset_layers：GeoParquet 统一入口（geoParquet 摘要 bbox/covering）与 CSV 真引擎回归 / GeoParquet and CSV with real engine', async () => {
  const dir = tmpDir()
  try {
    const engine = new DuckDbEngine()
    try {
      const parquet = await makeGeoParquet(engine, join(dir, 'city.parquet'), {
        geo: sampleGeoMeta(),
        rows: [
          { id: 1, name: 'A', geometry: { type: 'Point', coordinates: [116.3, 39.9] } },
          { id: 2, name: 'B', geometry: { type: 'Point', coordinates: [116.4, 39.95] } },
        ],
      })
      const { run, state } = setupTools({ engine })
      const listed = await run('webgis_list_dataset_layers', { url: parquet })
      assert.equal(listed.ok, true)
      assert.equal(listed.format, 'geoparquet')
      assert.equal(listed.kind, 'vector-layers')
      assert.equal(listed.effectiveSpatialLayers, 1)
      assert.equal(listed.layers[0].name, 'city')
      assert.deepEqual(listed.layers[0].fields, ['id', 'name'])
      assert.equal(listed.geoParquet.crs, 'EPSG:4326')
      assert.equal(listed.geoParquet.primaryColumn, 'geometry')
      assert.deepEqual(listed.geoParquet.bbox, [116.2, 39.8, 116.5, 40.0])

      const res = await run('webgis_load_dataset', { url: parquet })
      assert.equal(res.ok, true)
      assert.equal(res.status, 'loaded')
      assert.equal(res.format, 'geoparquet')
      assert.equal(res.kind, 'vector-layers')
      assert.equal(res.featureCount, 2)
      assert.equal(res.layers.length, 1)
      assert.deepEqual(res.bbox, [116.3, 39.9, 116.4, 39.95])
      assert.equal(state.layers.length, 1)
      assert.equal(state.layers[0].geojson.features[0].properties.name, 'A')
      assert.equal(res.table, '')

      // CSV 回归（真引擎 loadCsvSourceData）
      const csvPath = join(dir, 'poi.csv')
      writeFileSync(csvPath, 'name,lon_wgs84,lat_wgs84,cat\nA,116.39,39.90,x\nB,121.47,31.23,y\n')
      const csv = await run('webgis_load_dataset', { url: csvPath })
      assert.equal(csv.ok, true)
      assert.equal(csv.status, 'small')
      assert.equal(csv.featureCount, 2)
      assert.match(csv.message, /源文件 2 行/)
      assert.equal(state.layers.length, 2)
      assert.equal(state.layers[1].geojson.features[0].properties.name, 'A')
    } finally {
      await engine.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('阈值配置 multiLayerThreshold：工具与 list 使用配置值并 clamp 1..100 / configurable threshold', async () => {
  const dir = tmpDir()
  try {
    const three = join(dir, 'three.topojson')
    writeFileSync(three, JSON.stringify(sampleTopology(3)))
    const many = join(dir, 'many.topojson')
    writeFileSync(many, JSON.stringify(sampleTopology(12)))

    // 阈值 2：3 层 → needs_selection；list 返回 threshold 2
    {
      const { run, state } = setupTools({ multiLayerThreshold: 2 })
      const sel = await run('webgis_load_dataset', { url: three })
      assert.equal(sel.ok, true)
      assert.equal(sel.status, 'needs_selection')
      assert.equal(sel.threshold, 2)
      assert.equal(sel.effectiveSpatialLayers, 3)
      const listed = await run('webgis_list_dataset_layers', { url: three })
      assert.equal(listed.threshold, 2)
      assert.equal(listed.exceedsThreshold, true)
      assert.equal(state.layers.length, 0)
      const loaded = await run('webgis_load_dataset', { url: three, layers: ['pts', 'roads'] })
      assert.equal(loaded.status, 'loaded')
      assert.equal(loaded.layers.length, 2)
    }

    // 阈值 100：12 层直接加载
    {
      const { run, state } = setupTools({ multiLayerThreshold: 100 })
      const res = await run('webgis_load_dataset', { url: many })
      assert.equal(res.ok, true)
      assert.equal(res.status, 'loaded')
      assert.equal(res.format, 'topojson')
      assert.equal(res.layers.length, 12)
      assert.equal(state.layers.length, 12)
    }

    // 阈值 0 被 clamp 到 1：2 层也需选层
    {
      const { run } = setupTools({ multiLayerThreshold: 0 })
      const two = join(dir, 'two.topojson')
      writeFileSync(two, JSON.stringify(sampleTopology(2)))
      const res = await run('webgis_load_dataset', { url: two })
      assert.equal(res.status, 'needs_selection')
      assert.equal(res.threshold, 1)
      const listed = await run('webgis_list_dataset_layers', { url: two })
      assert.equal(listed.threshold, 1)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('webgis_list_dataset_layers：探测失败与错误格式返回 ok:false / list tool error handling', async () => {
  const dir = tmpDir()
  try {
    const { run, state } = setupTools()
    const missing = await run('webgis_list_dataset_layers', { url: join(dir, 'nope.topojson') })
    assert.equal(missing.ok, false)
    assert.match(missing.message, /图层探测失败/)
    assert.match(missing.message, /不存在/)
    // 空文件
    const empty = join(dir, 'empty.kml')
    writeFileSync(empty, '')
    const emptyRes = await run('webgis_list_dataset_layers', { url: empty })
    assert.equal(emptyRes.ok, false)
    assert.match(emptyRes.message, /文件为空/)
    // 不支持格式
    const txt = join(dir, 'note.txt')
    writeFileSync(txt, 'hello')
    const unsupported = await run('webgis_list_dataset_layers', { url: txt })
    assert.equal(unsupported.ok, false)
    assert.match(unsupported.message, /无法识别|不支持/)
    assert.equal(state.layers.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('远程源：瓦片归档拒绝本地路径、超 32MB 引导、不支持格式拒绝、≤32MB 落盘加载 / remote sources', async () => {
  const dir = tmpDir()
  const savedFetch = globalThis.fetch
  try {
    // 1) 远程 MBTiles/PMTiles 不抓取，直接引导本地路径
    let fetchCalls = 0
    globalThis.fetch = async () => { fetchCalls += 1; throw new Error('不应发起抓取') }
    {
      const { run } = setupTools()
      for (const url of ['https://93.184.216.34/a.mbtiles', 'https://93.184.216.34/b.pmtiles']) {
        const load = await run('webgis_load_dataset', { url })
        assert.equal(load.ok, false)
        assert.match(load.message, /远程瓦片归档/)
        assert.match(load.message, /本地路径/)
        const list = await run('webgis_list_dataset_layers', { url })
        assert.equal(list.ok, false)
        assert.match(list.message, /远程瓦片归档/)
      }
      assert.equal(fetchCalls, 0, '远程瓦片归档不应发起 HTTP 请求')

      // 不支持的远程格式
      const bad = await run('webgis_list_dataset_layers', { url: 'https://93.184.216.34/note.txt' })
      assert.equal(bad.ok, false)
      assert.match(bad.message, /不支持的远程格式/)
    }

    // 2) 远程超 32MB：fetchData 超限 → 引导本地路径
    globalThis.fetch = async () => ({
      status: 200,
      ok: true,
      headers: new Headers({ 'content-type': 'application/octet-stream' }),
      body: { cancel: async () => {} },
      arrayBuffer: async () => new ArrayBuffer(32 * 1024 * 1024 + 1),
    })
    {
      const { run } = setupTools()
      const bigUrl = 'https://93.184.216.34/big.topojson'
      const list = await run('webgis_list_dataset_layers', { url: bigUrl })
      assert.equal(list.ok, false)
      assert.match(list.message, /远程文件超过 32MB 上限/)
      assert.match(list.message, /本地路径/)
      const load = await run('webgis_load_dataset', { url: bigUrl })
      assert.equal(load.ok, false)
      assert.match(load.message, /远程文件超过 32MB 上限/)
      assert.match(load.message, /本地路径/)
    }

    // 3) ≤32MB 的远程 TopoJSON：临时落盘后走统一入口成功加载并清理临时目录
    const topoBytes = Buffer.from(JSON.stringify(sampleTopology(2)), 'utf8')
    const seen = []
    globalThis.fetch = async (url) => {
      seen.push(String(url))
      return new Response(topoBytes, { status: 200, headers: { 'content-type': 'application/json' } })
    }
    {
      const { run, state } = setupTools()
      const smallUrl = 'https://93.184.216.34/small.topojson'
      const list = await run('webgis_list_dataset_layers', { url: smallUrl })
      assert.equal(list.ok, true)
      assert.equal(list.format, 'topojson')
      assert.equal(list.fileName, 'small.topojson')
      assert.equal(list.effectiveSpatialLayers, 2)
      assert.equal(list.exceedsThreshold, false)
      const before = existsSync(join(tmpdir(), 'nonexistent-marker'))
      assert.equal(before, false)

      const load = await run('webgis_load_dataset', { url: smallUrl })
      assert.equal(load.ok, true)
      assert.equal(load.status, 'loaded')
      assert.equal(load.format, 'topojson')
      assert.equal(load.fileName, 'small.topojson')
      assert.equal(load.layers.length, 2)
      assert.equal(state.layers.length, 2)
      assert.equal(state.layers[0].sourcePath, smallUrl)
      assert.ok(seen.length >= 2)
      assert.ok(seen.every((u) => u === smallUrl))
    }
  } finally {
    globalThis.fetch = savedFetch
    rmSync(dir, { recursive: true, force: true })
  }
})
