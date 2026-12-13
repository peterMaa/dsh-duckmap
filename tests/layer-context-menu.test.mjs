// V-0.3.1 图层右键菜单重构单测：全局跨会话复制/粘贴剪贴板、图层元数据探测、以及 .rgis 分组持久化往返。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { makeResultLayer } from '../lib/geo-processing.js'
import { emptyWebgisState } from '../lib/session-state.js'
import {
  clearLayerClipboard,
  copyLayerToClipboard,
  getLayerClipboardSummary,
  inspectLayerMetadata,
  pasteLayerFromClipboard,
} from '../lib/layer-clipboard.js'
import {
  applyRgisProjectToState,
  parseRgisProject,
  serializeRgisProject,
} from '../lib/rgis-project.js'

function sampleLayer(id = 'l1', name = '城市点位') {
  return makeResultLayer({
    id,
    name,
    geojson: {
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', properties: { city: '北京', pop: 2189, capital: true }, geometry: { type: 'Point', coordinates: [116.4, 39.9] } },
        { type: 'Feature', properties: { city: '上海', pop: 2487, capital: false }, geometry: { type: 'Point', coordinates: [121.47, 31.23] } },
      ],
    },
    source: 'import',
    color: '#3b82f6',
  })
}

test('全局图层剪贴板：深拷贝数据与样式，支持跨会话与多次粘贴且互不污染 / global layer clipboard deep-copies data and style, supporting cross-session and repeated pastes without contaminating each other', () => {
  clearLayerClipboard()
  assert.equal(getLayerClipboardSummary().hasItem, false)

  const stA = emptyWebgisState()
  const orig = sampleLayer('r1', '测试图层')
  orig.visualStyle = {
    presetId: 'classic',
    showBorder: true,
    showLabels: true,
    labelField: 'city',
    labelSize: 'md',
    fillOpacity: 0.65,
    strokeWidth: 2,
    strokeColor: '#1d4ed8',
    fillColor: '#60a5fa',
    labelColor: '#0f172a',
  }
  stA.layers = [orig]

  const clip = copyLayerToClipboard(orig)
  assert.equal(clip.hasItem, true)
  assert.equal(clip.name, '测试图层')

  // 修改原图层后，再粘贴到另一个完全独立的会话 stB
  orig.name = '已改名'
  orig.geojson.features[0].properties.city = '已篡改'

  const stB = emptyWebgisState()
  const p1 = pasteLayerFromClipboard(stB)
  assert.ok(p1)
  assert.equal(p1.name, '测试图层 副本')
  assert.equal(p1.geojson.features[0].properties.city, '北京')
  assert.equal(p1.visualStyle?.fillColor, '#60a5fa')
  assert.equal(stB.layers.length, 1)

  // 同会话再次粘贴自动递增序号
  const p2 = pasteLayerFromClipboard(stB, p1.id)
  assert.ok(p2)
  assert.equal(p2.name, '测试图层 副本 2')
  assert.equal(stB.layers.length, 2)

  // 3D Tiles 拒绝复制
  const t3 = { ...sampleLayer('t3', '3D模型'), mode: 'tile3d' }
  assert.throws(() => copyLayerToClipboard(t3), /不支持复制/)

  // selectable / showLegend 随剪贴板复制并粘贴到新图层
  const selLayer = sampleLayer('sel1', '可选层')
  selLayer.selectable = false
  selLayer.showLegend = false
  const selClip = copyLayerToClipboard(selLayer)
  assert.equal(selClip.hasItem, true)
  const stSel = emptyWebgisState()
  const pastedSel = pasteLayerFromClipboard(stSel)
  assert.ok(pastedSel)
  assert.equal(pastedSel.selectable, false)
  assert.equal(pastedSel.showLegend, false)

  // zoomRange 随剪贴板复制并粘贴到新图层
  const zrLayer = sampleLayer('zr1', '范围层')
  zrLayer.zoomRange = { min: 4, max: 12 }
  copyLayerToClipboard(zrLayer)
  const stZr = emptyWebgisState()
  const pastedZr = pasteLayerFromClipboard(stZr)
  assert.ok(pastedZr)
  assert.deepEqual(pastedZr.zoomRange, { min: 4, max: 12 })

  // where 随剪贴板复制并粘贴到新图层
  const whereLayer = sampleLayer('wh1', '查询层')
  whereLayer.where = "pop > 500"
  copyLayerToClipboard(whereLayer)
  const stWh = emptyWebgisState()
  const pastedWh = pasteLayerFromClipboard(stWh)
  assert.ok(pastedWh)
  assert.equal(pastedWh.where, "pop > 500")

  // opacity 随剪贴板复制并粘贴到新图层
  const opLayer = sampleLayer('op1', '半透明层')
  opLayer.opacity = 0.4
  copyLayerToClipboard(opLayer)
  const stOp = emptyWebgisState()
  const pastedOp = pasteLayerFromClipboard(stOp)
  assert.ok(pastedOp)
  assert.equal(pastedOp.opacity, 0.4)

  clearLayerClipboard()
})

test('inspectLayerMetadata：矢量层 opacity 缺省 1，并反映图层设置 / vector layers default to opacity 1 and the value reflects the layer setting', () => {
  assert.equal(inspectLayerMetadata(sampleLayer('o1', '缺省层')).opacity, 1)
  const faded = sampleLayer('o2', '半透明层')
  faded.opacity = 0.3
  assert.equal(inspectLayerMetadata(faded).opacity, 0.3)
})

test('inspectLayerMetadata：返回字段类型推导、样例值、BBox 与坐标系 / returns inferred field types, sample values, bbox, and CRS', () => {
  const layer = sampleLayer('m1', '元数据层')
  const meta = inspectLayerMetadata(layer)
  assert.equal(meta.name, '元数据层')
  assert.equal(meta.featureCount, 2)
  assert.equal(meta.crs, 'EPSG:4326 (WGS-84)')
  assert.ok(meta.bbox && meta.bbox.length === 4)
  const byName = new Map(meta.fields.map((f) => [f.name, f]))
  assert.equal(byName.get('city')?.type, 'String')
  assert.equal(byName.get('city')?.sample, '北京')
  assert.equal(byName.get('pop')?.type, 'Number')
  assert.equal(byName.get('capital')?.type, 'Boolean')
  // P0 重构：symbologySummary 与 origin 字段
  assert.equal(typeof meta.symbologySummary, 'string')
  assert.ok(meta.symbologySummary.length > 0)
  assert.equal(typeof meta.origin, 'string')
  assert.ok(meta.origin.length > 0)
  // P1 重构：selectable / showLegend 字段（缺省 true）
  assert.equal(meta.selectable, true)
  assert.equal(meta.showLegend, true)
})

test('inspectLayerMetadata：selectable / showLegend 反映图层设置 / selectable and showLegend reflect the layer settings', () => {
  const layer = sampleLayer('p1', '属性层')
  layer.selectable = false
  layer.showLegend = false
  const meta = inspectLayerMetadata(layer)
  assert.equal(meta.selectable, false)
  assert.equal(meta.showLegend, false)

  // 显式 true 也正确反映
  const layer2 = sampleLayer('p2', '属性层2')
  layer2.selectable = true
  layer2.showLegend = true
  const meta2 = inspectLayerMetadata(layer2)
  assert.equal(meta2.selectable, true)
  assert.equal(meta2.showLegend, true)
})

test('inspectLayerMetadata：zoomRange 反映图层设置 / zoomRange reflects the layer settings', () => {
  // 缺省无 zoomRange
  const plain = sampleLayer('z1', '无范围层')
  assert.equal(inspectLayerMetadata(plain).zoomRange, undefined)

  // 设置可见范围
  const ranged = sampleLayer('z2', '范围层')
  ranged.zoomRange = { min: 5, max: 15 }
  const meta = inspectLayerMetadata(ranged)
  assert.deepEqual(meta.zoomRange, { min: 5, max: 15 })

  // 仅设置 min
  const minOnly = sampleLayer('z3', '仅最小')
  minOnly.zoomRange = { min: 3 }
  assert.deepEqual(inspectLayerMetadata(minOnly).zoomRange, { min: 3 })

  // 仅设置 max
  const maxOnly = sampleLayer('z4', '仅最大')
  maxOnly.zoomRange = { max: 18 }
  assert.deepEqual(inspectLayerMetadata(maxOnly).zoomRange, { max: 18 })
})

test('inspectLayerMetadata：where 字段反映查询条件设置 / the where field reflects the definition query', () => {
  // 缺省：全选条件 1=1，不计算过滤后数量
  const plain = sampleLayer('w1', '无查询层')
  assert.equal(inspectLayerMetadata(plain).where, '1=1')
  assert.equal(inspectLayerMetadata(plain).filteredCount, undefined)

  // 设置定义查询
  const queried = sampleLayer('w2', '查询层')
  queried.where = "pop > 1000 AND city LIKE '%北京%'"
  assert.equal(inspectLayerMetadata(queried).where, "pop > 1000 AND city LIKE '%北京%'")
})

test('inspectLayerMetadata：symbologySummary 按 thematic / chartSymbol / visualStyle / 单符号 归纳 / symbologySummary summarizes thematic, chartSymbol, visualStyle, or a single symbol', () => {
  // 单符号（无任何样式配置）
  const plain = sampleLayer('s1', '单符号层')
  assert.equal(inspectLayerMetadata(plain).symbologySummary, '单符号')

  // 预设样式
  const styled = sampleLayer('s2', '预设层')
  styled.visualStyle = {
    presetId: 'cyber-neon', showBorder: true, showLabels: false, labelSize: 'sm',
    fillOpacity: 0.26, strokeWidth: 1.75, strokeColor: '#ec4899', fillColor: '#f472b6', labelColor: '#f8fafc',
  }
  assert.equal(inspectLayerMetadata(styled).symbologySummary, '预设样式: 赛博霓虹')

  // 自定义预设
  const custom = sampleLayer('s3', '自定义层')
  custom.visualStyle = {
    presetId: 'custom', showBorder: true, showLabels: false, labelSize: 'sm',
    fillOpacity: 0.3, strokeWidth: 1, strokeColor: '#333', fillColor: '#999', labelColor: '#000',
  }
  assert.equal(inspectLayerMetadata(custom).symbologySummary, '预设样式: custom')

  // 分级色彩（Jenks）
  const graded = sampleLayer('s4', '分级层')
  graded.thematic = {
    field: 'pop', method: 'jenks', colors: ['#a', '#b', '#c'], breaks: [2000, 2300],
    missing: 0, ramp: 'blues', min: 2189, max: 2487,
  }
  assert.equal(inspectLayerMetadata(graded).symbologySummary, '分级色彩: pop (自然断点, 3 级)')

  // 分类色彩
  const cat = sampleLayer('s5', '分类层')
  cat.thematic = {
    field: 'city', method: 'category', colors: ['#a', '#b'], breaks: [],
    categories: ['北京', '上海'], missing: 0, ramp: 'set2',
  }
  assert.equal(inspectLayerMetadata(cat).symbologySummary, '分类色彩: city (2 类)')

  // 图表符号
  const chart = sampleLayer('s6', '图表层')
  chart.chartSymbol = {
    enabled: true, type: 'pie', fields: [{ field: 'pop', color: '#5b84d7' }],
    sizeMode: 'sum', minSize: 18, maxSize: 48, fixedSize: 32,
    labelMode: 'none', showBackground: true, backgroundColor: '#fff', outlineColor: '#475569', outlineWidth: 0.75,
  }
  assert.equal(inspectLayerMetadata(chart).symbologySummary, '图表符号: 饼形 (1 个字段)')

  // thematic 优先级高于 chartSymbol 与 visualStyle
  assert.equal(inspectLayerMetadata(graded).symbologySummary.startsWith('分级色彩'), true)
})

test('inspectLayerMetadata：origin 按 source / duckTable / raster / tile3d 归纳 / origin summarizes source, duckTable, raster, and tile3d', () => {
  // 本地文件导入
  assert.equal(inspectLayerMetadata(sampleLayer('o1', '导入层')).origin, '本地文件导入')

  // DuckDB 内存表
  const duck = sampleLayer('o2', '大表层')
  duck.source = 'csv'
  duck.duckTable = 'csv_data_1'
  assert.equal(inspectLayerMetadata(duck).origin, 'DuckDB 内存表: csv_data_1')

  // PostGIS
  const pg = sampleLayer('o3', '查询层')
  pg.source = 'postgis'
  assert.equal(inspectLayerMetadata(pg).origin, 'PostGIS 查询结果')

  // 空间分析结果
  const result = sampleLayer('o4', '缓冲层')
  result.source = 'gis-result'
  assert.equal(inspectLayerMetadata(result).origin, '空间分析结果')

  // 3D Tiles
  const t3 = sampleLayer('o5', '3D层')
  t3.mode = 'tile3d'
  t3.tile3d = { provider: 'cesium-ion', url: 'https://example.com/tileset.json', ionAssetId: 75343 }
  assert.equal(inspectLayerMetadata(t3).origin, '3D Tiles (Cesium Ion)')
})

test('.rgis 工程分组持久化：metadata.dsh.layerGroups 导出与导入往返无损 / project layer groups under metadata.dsh.layerGroups survive export and import losslessly', async () => {
  const st = emptyWebgisState()
  const l1 = sampleLayer('l1', '道路网')
  const l2 = sampleLayer('l2', '兴趣点')
  l1.groupId = 'grp_infra'
  l2.groupId = 'grp_infra'
  st.layerGroups = [{ id: 'grp_infra', name: '基础设施', collapsed: true }]
  st.layers = [l1, l2]

  const serialized = await serializeRgisProject(st, { projectName: '分组测试', format: 'rgis' })
  const parsed = await parseRgisProject(Buffer.from(serialized.rgisJson, 'utf8'))
  assert.equal(parsed.dsh?.layerGroups?.length, 1)
  assert.equal(parsed.dsh?.layerGroups?.[0]?.name, '基础设施')
  assert.equal(parsed.dsh?.layerGroups?.[0]?.collapsed, true)
  assert.deepEqual(parsed.dsh?.layerGroups?.[0]?.layerNames, ['道路网', '兴趣点'])

  const st2 = emptyWebgisState()
  await applyRgisProjectToState(parsed, st2, 'sess_test', 'replace', {
    seqs: { importSeq: 0, navigateSeq: 0, basemapSeq: 0 },
  })
  assert.equal(st2.layerGroups.length, 1)
  assert.equal(st2.layerGroups[0].name, '基础设施')
  assert.equal(st2.layerGroups[0].collapsed, true)
  assert.equal(st2.layers.length, 2)
  assert.equal(st2.layers[0].groupId, st2.layerGroups[0].id)
  assert.equal(st2.layers[1].groupId, st2.layerGroups[0].id)
})
