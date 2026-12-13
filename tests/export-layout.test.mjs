import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  exportFilename,
  exportOutputSize,
  formatMeters,
  layoutBoxes,
  layoutPage,
  legendItemsFromLayers,
  northArrowPath,
  normalizeExportDpi,
  normalizeExportLayoutStyle,
  normalizeExportOrientation,
  normalizeExportPaper,
  paperSupportsOrientation,
  scalebarBar,
} from '../lib/client/export-layout.js'

const fixed = new Date('2026-09-03T00:00:00Z')

test('legendItemsFromLayers：可见性/ids 过滤 + 面/线/点取色 / legendItemsFromLayers: visibility/ids filtering + polygon/line/point color picking', () => {
  const layers = [
    { id: 'ds_1', name: '建筑', visible: true, color: '#ef4444', fillColor: '#f97316', geometryTypes: ['Polygon'], materialized: false, featureCount: 50000, totalCount: 130176 },
    { id: 'ds_2', name: '路网', visible: true, color: '#22c55e', geometryTypes: ['LineString'], materialized: true, featureCount: 5, totalCount: 5 },
    { id: 'import_1', name: 'POI', visible: true, color: '#8b5cf6', fillColor: '#06b6d4', geometryTypes: ['Point'], materialized: true, featureCount: 99, totalCount: 99 },
    { id: 'hidden', name: '藏', visible: false, color: '#000', geometryTypes: ['Point'], materialized: true, featureCount: 1, totalCount: 1 },
  ]
  const all = legendItemsFromLayers(layers)
  assert.equal(all.length, 3)
  assert.deepEqual(all[0], { name: '建筑', fill: '#f97316', stroke: '#ef4444', kind: 'fill', note: '（共 130176，抽样 50000）' })
  assert.equal(all[1].kind, 'line')
  assert.equal(all[1].fill, '#22c55e')
  assert.equal(all[2].kind, 'circle')
  assert.equal(all[2].fill, '#06b6d4')
  assert.equal(all[2].stroke, '#8b5cf6')
  const only = legendItemsFromLayers(layers, { ids: ['ds_1', 'import_1'] })
  assert.deepEqual(only.map((i) => i.name), ['建筑', 'POI'])
})

test('legendItemsFromLayers：showLegend === false 从图例排除 / legendItemsFromLayers: showLegend === false excludes a layer from the legend', () => {
  const layers = [
    { id: 'a', name: '图层A', visible: true, color: '#ef4444', geometryTypes: ['Polygon'], materialized: true, featureCount: 10, totalCount: 10 },
    { id: 'b', name: '图层B', visible: true, color: '#22c55e', showLegend: false, geometryTypes: ['Point'], materialized: true, featureCount: 5, totalCount: 5 },
    { id: 'c', name: '图层C', visible: true, color: '#8b5cf6', showLegend: true, geometryTypes: ['LineString'], materialized: true, featureCount: 3, totalCount: 3 },
  ]
  const items = legendItemsFromLayers(layers)
  assert.deepEqual(items.map((i) => i.name), ['图层A', '图层C'])
})

test('northArrowPath：8 点、关于 cx 左右对称、顶部是尖端 / northArrowPath: 8 points, symmetric about cx, tip at the top', () => {
  const p = northArrowPath(100, 100, 20)
  assert.equal(p.length, 8)
  assert.ok(p.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y)))
  assert.equal(p[0][0], 100)
  assert.equal(p[0][1], 80)
  for (let i = 1; i < p.length; i++) {
    assert.ok(Math.abs((p[i][0] - 100) - -(p[p.length - i][0] - 100)) < 1e-6, 'x 对称')
  }
})

test('formatMeters / scalebarBar', () => {
  assert.equal(formatMeters(500), '500 m')
  assert.equal(formatMeters(2000), '2 km')
  assert.equal(formatMeters(2500), '2.5 km')
  const mpp = 2 // 每像素 2 米
  const bar = scalebarBar(mpp, 300)
  assert.ok(bar.pixels > 0 && bar.pixels <= 300, `pixels 在 (0,300]，实际 ${bar.pixels}`)
  assert.ok(bar.pixels >= 40, `不要太小：${bar.pixels}`)
  assert.equal(bar.label, formatMeters(bar.meters))
  // 圆整到 1/2/5 × 10^k
  const mant = bar.meters / 10 ** Math.floor(Math.log10(bar.meters))
  assert.ok([1, 2, 5].some((d) => Math.abs(mant - d) < 1e-9), `mantissa ${mant} 属 1/2/5`)
})

test('exportFilename：非法字符清洗 / 中文保留 / 空标题兜底 / exportFilename: scrubs invalid characters, keeps Chinese, falls back for an empty title', () => {
  assert.equal(exportFilename('a:b*c?.d', fixed), 'a_b_c_.d-2026-09-03.png')
  assert.equal(exportFilename('广州-建筑', fixed), '广州-建筑-2026-09-03.png')
  assert.equal(exportFilename('', fixed), 'webgis-map-2026-09-03.png')
  assert.equal(exportFilename('   ', fixed), 'webgis-map-2026-09-03.png')
})

test('layoutBoxes：矩形都在画布内，标题在最上，图例/比例尺/指北针不越界 / layoutBoxes: all rectangles stay on the canvas, title on top, legend/scale bar/north arrow in bounds', () => {
  const w = 1200
  const h = 800
  const items = legendItemsFromLayers([
    { id: 'a', name: '建筑', visible: true, color: '#f97316', geometryTypes: ['Polygon'], materialized: true, featureCount: 2, totalCount: 2 },
    { id: 'b', name: '路网', visible: true, color: '#22c55e', geometryTypes: ['LineString'], materialized: true, featureCount: 1, totalCount: 1 },
  ])
  const ly = layoutBoxes(w, h, items, { title: '测试出图', legend: true, north: true, scale: true, note: '© OSM' })
  const boxes = [ly.title, ly.legend?.box, ly.north, ly.scale, ly.note].filter(Boolean)
  for (const b of boxes) {
    assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= w && b.y + b.h <= h, `越界 ${JSON.stringify(b)}`)
  }
  assert.ok(ly.title.y < (ly.north?.y ?? 0), '标题应在指北针上方')
  assert.ok((ly.scale?.y ?? 0) > (ly.legend?.box.y ?? 0), '图例在比例尺上方')
  for (const row of ly.legend?.rows ?? []) {
    assert.ok(row.x >= ly.legend.box.x && row.y >= ly.legend.box.y, '图例行在 box 内')
  }
})

test('legendItemsFromLayers：优先读取 visualStyle 填充色与描边色 / legendItemsFromLayers: prefers visualStyle fill and stroke colors', () => {
  const items = legendItemsFromLayers([
    {
      id: 'styled_1',
      name: '区划',
      visible: true,
      color: '#3b82f6',
      fillColor: '#60a5fa',
      visualStyle: { fillColor: '#f472b6', strokeColor: '#ec4899', showBorder: true },
      geometryTypes: ['Polygon'],
    },
    {
      id: 'styled_2',
      name: '无边界区划',
      visible: true,
      color: '#3b82f6',
      visualStyle: { fillColor: '#4ade80', strokeColor: '#15803d', showBorder: false },
      geometryTypes: ['Polygon'],
    },
  ])
  assert.equal(items[0].fill, '#f472b6')
  assert.equal(items[0].stroke, '#ec4899')
  assert.equal(items[1].fill, '#4ade80')
  assert.equal(items[1].stroke, '#4ade80')
})

test('exportOutputSize：纸张按毫米和 DPI 换算，方向决定长短边，屏幕尺寸固定，超过上限等比缩小 / exportOutputSize: paper converted from mm and DPI, orientation decides long/short sides, fixed screen size, proportional downscale above the cap', () => {
  assert.deepEqual(exportOutputSize('A4', 'landscape', 150, { w: 800, h: 600 }), { w: 1754, h: 1240 })
  assert.deepEqual(exportOutputSize('A4', 'portrait', 150, { w: 800, h: 600 }), { w: 1240, h: 1754 })
  assert.deepEqual(exportOutputSize('A4', 'landscape', 300, { w: 800, h: 600 }), { w: 3508, h: 2480 })
  assert.deepEqual(exportOutputSize('letter', 'landscape', 96, { w: 800, h: 600 }), { w: 1054, h: 816 })
  assert.deepEqual(exportOutputSize('fhd', 'portrait', 300, { w: 800, h: 600 }), { w: 1920, h: 1080 })
  assert.deepEqual(exportOutputSize('window', 'landscape', 300, { w: 812.4, h: 600.6 }), { w: 812, h: 601 })
  const a0 = exportOutputSize('A0', 'landscape', 300, { w: 800, h: 600 })
  assert.equal(a0.w, 8192, '超过单边上限时缩到上限')
  assert.ok(Math.abs(a0.w / a0.h - 1189 / 841) < 0.01, '缩小后保持纸张比例')
})

test('出图参数归一：未知纸张回到 A4，方向只有两种，分辨率只有三档，样式只有四种 / Export option normalization: unknown paper falls back to A4, only two orientations, three resolutions and four styles', () => {
  assert.equal(normalizeExportPaper('A3'), 'A3')
  assert.equal(normalizeExportPaper('nope'), 'A4')
  assert.equal(normalizeExportPaper(undefined), 'A4')
  assert.equal(normalizeExportOrientation('landscape'), 'landscape')
  assert.equal(normalizeExportOrientation('diagonal'), 'portrait')
  assert.equal(normalizeExportDpi(300), 300)
  assert.equal(normalizeExportDpi(200), 150)
  assert.equal(normalizeExportDpi('300'), 150)
  assert.equal(normalizeExportLayoutStyle('mapLeft'), 'mapLeft')
  assert.equal(normalizeExportLayoutStyle('banner'), 'classic')
  assert.equal(paperSupportsOrientation('A4'), true)
  assert.equal(paperSupportsOrientation('window'), false)
  assert.equal(paperSupportsOrientation('uhd'), false)
})

const pageItems = legendItemsFromLayers([
  { id: 'a', name: '峰值分区', visible: true, color: '#c2410c', fillColor: '#fb923c', geometryTypes: ['Polygon'], materialized: true, featureCount: 2, totalCount: 2 },
  { id: 'b', name: '监测站点', visible: true, color: '#1d4ed8', geometryTypes: ['Point'], materialized: true, featureCount: 1, totalCount: 1 },
  { id: 'c', name: '主要道路', visible: true, color: '#22c55e', geometryTypes: ['LineString'], materialized: true, featureCount: 1, totalCount: 1 },
])

function overlaps(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

function assertInside(rect, w, h, label) {
  assert.ok(rect.w > 0 && rect.h > 0, `${label} 尺寸为正`)
  assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.w <= w && rect.y + rect.h <= h, `${label} 越界 ${JSON.stringify(rect)}`)
}

for (const style of ['classic', 'editorial', 'mapRight', 'mapLeft']) {
  for (const [w, h] of [[1240, 1754], [1754, 1240]]) {
    test(`layoutPage ${style} ${w}×${h}：文字与地图分开摆放，各元素在画布内且互不重叠 / layoutPage ${style} ${w}x${h}: text and map placed separately, every element on the canvas and non-overlapping`, () => {
      const ly = layoutPage(w, h, pageItems, {
        style, title: '峰值分区分析图', subtitle: '2026 年 12 月', legend: true, north: true, scale: true, note: '© 高德地图', locator: true,
      })
      const boxes = [ly.map, ly.title, ly.subtitle, ly.rule, ly.infoBox, ly.legend?.box, ly.ramp?.box, ly.north, ly.scale, ly.note, ly.locator?.box]
        .filter(Boolean)
      for (const b of boxes) assertInside(b, w, h, style)
      assert.equal(ly.title.y < ly.subtitle.y, true, '副标题在标题下方')
      assert.equal(ly.legend.rows.length, 3, '三个图层都在图例里')
      for (const row of ly.legend.rows) {
        assert.ok(row.x >= ly.legend.box.x && row.y >= ly.legend.box.y, '图例行在面板内')
        assert.ok(row.y + row.h <= ly.legend.box.y + ly.legend.box.h + 0.5, '图例行不超出面板')
      }
      for (const other of [ly.title, ly.subtitle, ly.rule, ly.infoBox, ly.legend?.box, ly.ramp?.box, ly.scale, ly.note]) {
        if (other) assert.equal(overlaps(ly.map, other), false, `地图不应压住 ${JSON.stringify(other)}`)
      }
      // 经典样式的图例就放在底部信息框里，两者是同一个矩形
      if (style !== 'classic') {
        assert.equal(overlaps(ly.legend.box, ly.ramp?.box ?? ly.scale), false, '图例面板不压住色带或比例尺')
      }
      if (ly.ramp) {
        assert.equal(ly.ramp.steps.length, 3, '色带每个图层一格')
        assert.equal(overlaps(ly.ramp.box, ly.scale), false, '色带与比例尺分开')
      }
      // 指北针画在地图上
      assert.ok(ly.north.x >= ly.map.x && ly.north.x + ly.north.w <= ly.map.x + ly.map.w, '指北针在地图内')
      assert.ok(ly.north.y >= ly.map.y && ly.north.y + ly.north.h <= ly.map.y + ly.map.h, '指北针在地图内')
      // 定位器只在社论样式里出现
      assert.equal(Boolean(ly.locator), style === 'editorial', '定位器只在社论样式里')
      if (style === 'editorial') {
        assert.ok(ly.locator.box.x >= ly.map.x + ly.map.w, '定位器在右侧一栏，不压地图')
        assert.ok(ly.locator.extent.x > ly.locator.box.x && ly.locator.extent.x + ly.locator.extent.w < ly.locator.box.x + ly.locator.box.w, '范围框在定位器内')
      }
      if (style === 'mapRight') assert.ok(ly.title.x + ly.title.w <= ly.map.x, '右图样式里标题在地图左侧')
      if (style === 'mapLeft') assert.ok(ly.legend.box.x >= ly.map.x + ly.map.w, '左图样式里图例面板在地图右侧')
      if (style === 'classic') assert.ok(ly.infoBox.y >= ly.map.y + ly.map.h, '经典样式的信息框在地图下方')
    })
  }
}

test('layoutPage：取消勾选的元素不占位置；图例图层多时模块化样式截掉放不下的行 / layoutPage: unchecked elements take no space; with many legend layers the modular style drops rows that do not fit', () => {
  const none = layoutPage(1754, 1240, pageItems, { style: 'classic' })
  assert.equal(none.title, undefined)
  assert.equal(none.legend, undefined)
  assert.equal(northOf(none), true)
  function northOf(ly) { return ly.north === undefined }
  assert.equal(none.scale, undefined)
  assert.equal(none.note, undefined)
  assert.equal(none.infoBox, undefined)
  assert.ok(none.map.h > layoutPage(1754, 1240, pageItems, { style: 'classic', note: 'x' }).map.h, '没有信息框时地图更高')

  const many = Array.from({ length: 30 }, (_, i) => ({ name: `图层${i}`, fill: '#fb923c', stroke: '#c2410c', kind: 'fill', note: '' }))
  const crowded = layoutPage(1754, 1240, many, { style: 'mapRight', legend: true, scale: true })
  assert.ok(crowded.legend.rows.length < 30, '放不下的图例行不显示')
  assert.ok(crowded.legend.box.y + crowded.legend.box.h <= crowded.ramp.box.y, '图例面板不压住色带')
  assert.equal(crowded.ramp.steps.length, 30, '色带每个图层都有一格')
})
