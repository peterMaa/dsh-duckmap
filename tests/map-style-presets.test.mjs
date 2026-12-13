import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MAP_STYLE_PRESETS,
  DEFAULT_STYLE_PRESET_ID,
  CONTINUOUS_COLOR_RAMPS,
  sampleContinuousRamp,
  formatGraduatedRange,
  detectNumericFieldsFromProps,
  defaultChartSymbol,
  sanitizeChartSymbol,
  getStylePreset,
  defaultVisualStyle,
  applyPresetToStyle,
  sanitizeVisualStyle,
  detectLabelFieldsFromProps,
  pickDefaultLabelField,
  labelSizePx,
  labelSizeFromPx,
  isDefaultVisualStyle,
} from '../lib/map-style-presets.js'
import {
  palettePaint,
  makeRenderLayer,
  makeOutlineLayer,
  makeLabelLayer,
  makeHeatLayer,
  makeHexLayer,
  makeClusterLayer,
  makeClusterCountLayer,
  layerOpacityOf,
  inZoomRange,
  zoomRangeZoomProps,
  ALL_RENDER_SUFFIXES,
} from '../lib/client/map-render-spec.js'
import {
  featureAnchor,
  formatChartLabel,
  computeChartItems,
} from '../lib/client/chart-symbols.js'
import { buildThematic } from '../lib/thematic.js'

test('MAP_STYLE_PRESETS 包含 8 套预设且默认首个为「简单线条」 / MAP_STYLE_PRESETS contains 8 presets with "simple-line" as default first preset', () => {
  assert.equal(MAP_STYLE_PRESETS.length, 8)
  assert.equal(DEFAULT_STYLE_PRESET_ID, 'simple-line')
  assert.equal(MAP_STYLE_PRESETS[0].id, 'simple-line')
  assert.equal(MAP_STYLE_PRESETS[0].nameZh, '简单线条')
  assert.equal(MAP_STYLE_PRESETS[0].fillMode, 'single')

  const ids = new Set(MAP_STYLE_PRESETS.map((p) => p.id))
  assert.equal(ids.size, 8)
  for (const p of MAP_STYLE_PRESETS) {
    assert.equal(p.swatches.length, 4, `${p.id} 应有 4 个预览圆点`)
    assert.ok(p.nameZh.length > 0 && p.nameEn.length > 0)
    assert.ok(p.fillOpacity >= 0 && p.fillOpacity <= 1)
    assert.ok(p.strokeWidth >= 0 && p.strokeWidth <= 6)
    for (const hex of [p.fillColor, p.strokeColor, p.labelColor, p.labelHaloColor, ...p.swatches]) {
      assert.match(hex, /^#[0-9a-f]{6}$/i, `${p.id} 色值非法: ${hex}`)
    }
    if (p.fillMode === 'palette') {
      assert.ok(Array.isArray(p.palette) && p.palette.length >= 4, `${p.id} palette 至少 4 色`)
    }
  }
})

test('defaultVisualStyle 与 applyPresetToStyle 保留用户开关/标注字段偏好 / defaultVisualStyle and applyPresetToStyle preserve user toggle and label field preferences', () => {
  const def = defaultVisualStyle()
  assert.equal(def.presetId, 'simple-line')
  assert.equal(def.showBorder, true)
  assert.equal(def.showLabels, false)
  assert.equal(def.labelSize, 'sm')
  assert.equal(isDefaultVisualStyle(def), true)

  const neon = applyPresetToStyle('cyber-neon', {
    showBorder: false,
    showLabels: true,
    labelSize: 'lg',
    labelField: '区划名称',
  })
  assert.equal(neon.presetId, 'cyber-neon')
  assert.equal(neon.showBorder, false)
  assert.equal(neon.showLabels, true)
  assert.equal(neon.labelSize, 'lg')
  assert.equal(neon.labelField, '区划名称')
  assert.ok(Array.isArray(neon.palette) && neon.palette.length >= 4)
  assert.equal(isDefaultVisualStyle(neon), false)

  const backSimple = applyPresetToStyle('simple-line', neon)
  assert.equal(backSimple.palette, undefined)
  assert.equal(backSimple.labelField, '区划名称')
})

test('sanitizeVisualStyle 边界钳制与非法输入兜底 / sanitizeVisualStyle clamps bounds and falls back on invalid inputs', () => {
  assert.equal(sanitizeVisualStyle(null), null)
  assert.equal(sanitizeVisualStyle([]), null)
  const clean = sanitizeVisualStyle({
    presetId: 'unknown-preset',
    palette: ['#abc', 'bad-color', '#123456'],
    showBorder: false,
    showLabels: true,
    labelSize: 'md',
    labelField: '  name  ',
    fillOpacity: 1.8,
    strokeWidth: -2,
    strokeColor: '#F0A',
    fillColor: 'not-a-hex',
    labelColor: '#112233',
  })
  assert.ok(clean)
  assert.equal(clean.presetId, 'simple-line')
  assert.deepEqual(clean.palette, ['#aabbcc', '#123456'])
  assert.equal(clean.showBorder, false)
  assert.equal(clean.showLabels, true)
  assert.equal(clean.labelSize, 'md')
  assert.equal(clean.labelField, 'name')
  assert.equal(clean.fillOpacity, 1)
  assert.equal(clean.strokeWidth, 0)
  assert.equal(clean.strokeColor, '#ff00aa')
  assert.equal(clean.fillColor, getStylePreset('simple-line').fillColor)
  assert.equal(clean.labelColor, '#112233')
})

test('detectLabelFieldsFromProps 与 pickDefaultLabelField 优先识别中文/英文地名列 / detectLabelFieldsFromProps and pickDefaultLabelField prioritize Chinese/English place-name columns', () => {
  const res1 = detectLabelFieldsFromProps([
    { __i: 0, __layer: 'x', adcode: 640100, area: 123.4, 名称: '银川市', remark: '首府' },
    { __i: 1, __layer: 'x', adcode: 640200, area: 98.1, 名称: '石嘴山市', remark: '' },
  ])
  assert.equal(res1.defaultField, '名称')
  assert.ok(!res1.fields.includes('__i'))
  assert.ok(res1.fields.includes('名称'))
  assert.ok(res1.fields.includes('adcode'))

  assert.equal(pickDefaultLabelField(['id', 'code', 'Name', 'pop']), 'Name')
  assert.equal(pickDefaultLabelField(['区划名称', '人口']), '区划名称')
  assert.equal(pickDefaultLabelField(['col_a', 'col_b']), 'col_a')
  assert.equal(pickDefaultLabelField([]), undefined)
})

test('labelSizePx / labelSizeFromPx 档位互转 / Convert between label size tiers and pixel sizes', () => {
  assert.equal(labelSizePx('sm'), 11)
  assert.equal(labelSizePx('md'), 13)
  assert.equal(labelSizePx('lg'), 16)
  assert.equal(labelSizeFromPx(10), 'sm')
  assert.equal(labelSizeFromPx(13), 'md')
  assert.equal(labelSizeFromPx(16), 'lg')
})

test('map-render-spec：palettePaint、makeRenderLayer、makeOutlineLayer 与 makeLabelLayer / palettePaint, makeRenderLayer, makeOutlineLayer, and makeLabelLayer', () => {
  assert.ok(ALL_RENDER_SUFFIXES.includes('label'))
  assert.ok(ALL_RENDER_SUFFIXES.includes('outline'))

  const expr = palettePaint(['#f472b6', '#38bdf8', '#fde047'])
  assert.ok(Array.isArray(expr))
  assert.equal(expr[0], 'match')
  assert.equal(expr[2], 0)
  assert.equal(expr[3], '#f472b6')
  assert.equal(expr[4], 1)
  assert.equal(expr[5], '#38bdf8')

  const neon = applyPresetToStyle('cyber-neon', { showBorder: false, showLabels: true, labelSize: 'lg', labelField: '名称' })
  const fillLayer = makeRenderLayer('gis-a-fill', 'gis-a', 'fill', { color: '#ec4899', visualStyle: neon })
  assert.equal(fillLayer.paint['fill-opacity'], neon.fillOpacity)
  assert.equal(fillLayer.paint['fill-outline-color'], 'rgba(0, 0, 0, 0)')
  assert.ok(Array.isArray(fillLayer.paint['fill-color']))

  const outlineLayer = makeOutlineLayer('gis-a-outline', 'gis-a', { color: '#ec4899', visualStyle: neon }, true)
  assert.equal(outlineLayer.layout.visibility, 'none')
  assert.equal(outlineLayer.paint['line-color'], neon.strokeColor)
  assert.equal(outlineLayer.paint['line-width'], neon.strokeWidth)

  const labelLayer = makeLabelLayer('gis-a-label', 'gis-a', { color: '#ec4899', visualStyle: neon }, '名称', true)
  assert.equal(labelLayer.type, 'symbol')
  assert.equal(labelLayer.layout.visibility, 'visible')
  assert.equal(labelLayer.layout['text-size'], 16)
  assert.equal(labelLayer.paint['text-color'], neon.labelColor)
  assert.equal(labelLayer.paint['text-halo-color'], neon.labelHaloColor)
  assert.ok(ALL_RENDER_SUFFIXES.includes('chart'))
})

test('CONTINUOUS_COLOR_RAMPS：8 套连续色带、任意级数平滑插值与反转色带 / 8 continuous color ramps, smooth interpolation for arbitrary class counts, and reversed ramps', () => {
  assert.equal(CONTINUOUS_COLOR_RAMPS.length, 8)
  for (const r of CONTINUOUS_COLOR_RAMPS) {
    assert.ok(r.stops.length >= 5, `${r.id} 至少 5 个色标停靠点`)
    const fwd = sampleContinuousRamp(r.id, 5, false)
    const rev = sampleContinuousRamp(r.id, 5, true)
    assert.equal(fwd.length, 5)
    assert.deepEqual(rev, [...fwd].reverse())
    for (const c of fwd) assert.match(c, /^#[0-9a-f]{6}$/i)
  }
  assert.equal(formatGraduatedRange(2, 2.56), '2 – 2.56')
  assert.equal(formatGraduatedRange(null, 10), '≤ 10')
})

test('buildThematic：支持 8 套连续色带、反转色带及 min/max 边界记录 / Support 8 continuous color ramps, reversed ramps, and min/max bounds recording', () => {
  const fc = {
    type: 'FeatureCollection',
    features: [2, 2.2, 2.56, 2.9, 3.33, 3.75].map((v, i) => ({
      type: 'Feature',
      properties: { 名称: `区${i}`, 亩产_吨: v },
      geometry: { type: 'Point', coordinates: [117 + i * 0.1, 36] },
    })),
  }
  const fwd = buildThematic(fc, { field: '亩产_吨', method: 'jenks', classes: 5, ramp: 'ylorrd', reversed: false })
  const rev = buildThematic(fc, { field: '亩产_吨', method: 'jenks', classes: 5, ramp: 'ylorrd', reversed: true })
  assert.equal(fwd.ok, true)
  assert.equal(rev.ok, true)
  assert.equal(fwd.spec.min, 2)
  assert.equal(fwd.spec.max, 3.75)
  assert.equal(rev.spec.reversed, true)
  assert.deepEqual(rev.spec.colors, [...fwd.spec.colors].reverse())
})

test('detectNumericFieldsFromProps 与图表符号校验/锚点/缩放/标注计算 / detectNumericFieldsFromProps and chart symbol validation, anchor, scaling, and label computation', () => {
  const numFields = detectNumericFieldsFromProps([
    { __i: 0, 名称: '山东', 调研面积_万亩: 16, 调研产量_万吨: '60', 有效: true },
    { __i: 1, 名称: '江苏', 调研面积_万亩: 30, 调研产量_万吨: 87, 有效: false },
  ])
  assert.deepEqual(numFields, ['调研面积_万亩', '调研产量_万吨'])

  const defChart = defaultChartSymbol(numFields)
  assert.equal(defChart.enabled, true)
  assert.equal(defChart.type, 'bar')
  assert.equal(defChart.fields.length, 2)
  assert.equal(defChart.sizeMode, 'sum')
  assert.equal(defChart.labelMode, 'value')

  const sanitized = sanitizeChartSymbol({
    enabled: true,
    type: 'pie',
    fields: [{ field: '调研面积_万亩', color: '#5b84d7' }, { field: '调研产量_万吨', color: '#d97724' }],
    sizeMode: 'sum',
    minSize: 2,
    maxSize: 200,
    fixedSize: 30,
    labelMode: 'value_percent',
    showBackground: true,
    backgroundColor: '#fff',
    outlineColor: '#333',
    outlineWidth: 10,
  })
  assert.ok(sanitized)
  assert.equal(sanitized.type, 'pie')
  assert.equal(sanitized.minSize, 8)
  assert.equal(sanitized.maxSize, 120)
  assert.equal(sanitized.backgroundColor, '#ffffff')
  assert.equal(sanitized.outlineColor, '#333333')
  assert.equal(sanitized.outlineWidth, 4)

  // 凹多边形锚点落在内部 / Concave/polygon anchor falls inside interior
  const anchor = featureAnchor({
    type: 'Polygon',
    coordinates: [[[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]]],
  })
  assert.deepEqual(anchor, [2, 2])

  // 4 种标注格式 / 4 label formatting modes
  assert.equal(formatChartLabel(16, 76, 'none'), '')
  assert.equal(formatChartLabel(16, 76, 'value'), '16')
  assert.equal(formatChartLabel(16, 76, 'percent'), '21%')
  assert.equal(formatChartLabel(16, 76, 'value_percent'), '16(21%)')

  // 按总和缩放 vs 固定大小 / Scale by sum vs fixed size
  const fc = {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: { a: 16, b: 60 }, geometry: { type: 'Point', coordinates: [117, 36] } },
      { type: 'Feature', properties: { a: 30, b: 87 }, geometry: { type: 'Point', coordinates: [119, 32] } },
    ],
  }
  const sumItems = computeChartItems(fc, {
    ...defChart,
    fields: [{ field: 'a', color: '#5b84d7' }, { field: 'b', color: '#d97724' }],
    sizeMode: 'sum',
    minSize: 18,
    maxSize: 48,
  })
  assert.equal(sumItems.length, 2)
  assert.equal(sumItems[0].size, 18)
  assert.equal(sumItems[1].size, 48)

  const fixedItems = computeChartItems(fc, {
    ...defChart,
    fields: [{ field: 'a', color: '#5b84d7' }, { field: 'b', color: '#d97724' }],
    sizeMode: 'fixed',
    fixedSize: 34,
  })
  assert.equal(fixedItems[0].size, 34)
  assert.equal(fixedItems[1].size, 34)
})

test('map-render-spec：图层整体不透明度与样式透明度相乘；可见范围判定与 maplibre 范围属性 / Multiply layer opacity with style opacity; zoom visibility check and MapLibre zoom range props', () => {
  const near = (a, b) => Math.abs(a - b) < 1e-9
  const neon = applyPresetToStyle('cyber-neon', { showBorder: true })

  // 有样式：样式填充透明度 × 图层透明度；无样式：缺省值 × 图层透明度 / With style: style fillOpacity * layer opacity; without style: default * layer opacity
  const styledFill = makeRenderLayer('gis-a-fill', 'gis-a', 'fill', { color: '#ec4899', visualStyle: neon, opacity: 0.5 })
  assert.ok(near(styledFill.paint['fill-opacity'], neon.fillOpacity * 0.5))
  const plainFill = makeRenderLayer('gis-a-fill', 'gis-a', 'fill', { color: '#ec4899', opacity: 0.5 })
  assert.ok(near(plainFill.paint['fill-opacity'], 0.45 * 0.5))
  const line = makeRenderLayer('gis-a-line', 'gis-a', 'line', { color: '#ec4899', opacity: 0.5 })
  assert.equal(line.paint['line-opacity'], 0.5)
  const circle = makeRenderLayer('gis-a-circle', 'gis-a', 'circle', { color: '#ec4899', opacity: 0.5 })
  assert.equal(circle.paint['circle-opacity'], 0.5)
  assert.equal(makeOutlineLayer('gis-a-outline', 'gis-a', { color: '#ec4899', opacity: 0.5 }, true).paint['line-opacity'], 0.5)
  assert.equal(makeLabelLayer('gis-a-label', 'gis-a', { color: '#ec4899', visualStyle: neon, opacity: 0.5 }, '名称', true).paint['text-opacity'], 0.5)

  // 热力 / 蜂窝 / 聚合圈：在各自原有不透明度上乘图层透明度 / Heatmap / hexbin / cluster circle: multiply base opacity by layer opacity
  assert.ok(near(makeHeatLayer('gis-a-heat', 'gis-a', 0, 0.5).paint['heatmap-opacity'], 0.85 * 0.5))
  assert.ok(near(makeHexLayer('gis-a-hex', 'gis-a', 10, 100, 0.5).paint['fill-extrusion-opacity'], 0.82 * 0.5))
  assert.equal(makeClusterLayer('gis-a-cluster', 'gis-a', '#3b82f6', 0.5).paint['circle-opacity'], 0.5)
  assert.equal(makeClusterCountLayer('gis-a-cluster-count', 'gis-a', 0.5).paint['text-opacity'], 0.5)

  // 缺省不改变原有表现 / Omitting opacity preserves original default behavior
  assert.equal(makeHeatLayer('gis-a-heat', 'gis-a', 0).paint['heatmap-opacity'], 0.85)
  assert.equal(makeHexLayer('gis-a-hex', 'gis-a', 10, 100).paint['fill-extrusion-opacity'], 0.82)
  assert.equal(makeRenderLayer('gis-a-fill', 'gis-a', 'fill', { color: '#ec4899' }).paint['fill-opacity'], 0.45)

  // layerOpacityOf：缺省与非法值按 1，越界值钳制 / layerOpacityOf: default/invalid values resolve to 1, out-of-range values are clamped
  assert.equal(layerOpacityOf({}), 1)
  assert.equal(layerOpacityOf({ opacity: 'x' }), 1)
  assert.equal(layerOpacityOf({ opacity: Number.NaN }), 1)
  assert.equal(layerOpacityOf({ opacity: 2 }), 1)
  assert.equal(layerOpacityOf({ opacity: -1 }), 0)

  // inZoomRange：min ≤ zoom < max；缺省边界 0 / 24；未设置范围恒为 true / inZoomRange: min <= zoom < max; default bounds 0 / 24; always true when unset
  const zr = { min: 5, max: 12 }
  assert.equal(inZoomRange(zr, 4.99), false)
  assert.equal(inZoomRange(zr, 5), true)
  assert.equal(inZoomRange(zr, 11.99), true)
  assert.equal(inZoomRange(zr, 12), false)
  assert.equal(inZoomRange(undefined, 3), true)
  assert.equal(inZoomRange({ min: 3 }, 2), false)
  assert.equal(inZoomRange({ min: 3 }, 3), true)
  assert.equal(inZoomRange({ min: 3 }, 23.5), true)
  // 只设 min：max 取缺省 24，超过 24 不可见 / Only min set: max defaults to 24, invisible above 24
  assert.equal(inZoomRange({ min: 3 }, 30), false)
  assert.equal(inZoomRange({ max: 18 }, 18.5), false)

  // zoomRangeZoomProps：未设置时显式给出 0 / 24（供清除范围后复位） / zoomRangeZoomProps: explicitly return 0 / 24 when unset (for resetting cleared range)
  assert.deepEqual(zoomRangeZoomProps(undefined), { minzoom: 0, maxzoom: 24 })
  assert.deepEqual(zoomRangeZoomProps(zr), { minzoom: 5, maxzoom: 12 })
})
