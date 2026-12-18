import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildRasterTileLayer,
  buildTileMapSpec,
  buildTileSource,
  buildVectorTileLayers,
  darkenColor,
  parseVectorTileLayerId,
  safeSublayerSlug,
  tileRasterLayerId,
  tileSourceId,
  vectorTileLayerId,
} from '../lib/client/tile-layer-style.js'
import {
  TILE_PALETTE,
  assignSublayerColors,
  colorForSublayerId,
  combineGeometryKinds,
  hashSublayerId,
  mvtTypeToKind,
} from '../lib/tile-style.js'

function rasterSpec(over = {}) {
  return {
    provider: 'mbtiles',
    tileKind: 'raster',
    archiveId: 'arc_1',
    token: 'a'.repeat(32),
    urlTemplate: `/webgis/tiles/${'a'.repeat(32)}/{z}/{x}/{y}.png`,
    format: 'png',
    tileSize: 256,
    minzoom: 2,
    maxzoom: 12,
    bounds: [100, 20, 120, 40],
    scheme: 'xyz',
    opacity: 1,
    ...over,
  }
}

function vectorSpec(sublayers, over = {}) {
  return {
    provider: 'pmtiles',
    tileKind: 'vector',
    archiveId: 'arc_2',
    token: 'b'.repeat(32),
    urlTemplate: `/webgis/tiles/${'b'.repeat(32)}/{z}/{x}/{y}.pbf`,
    format: 'pbf',
    tileSize: 512,
    minzoom: 0,
    maxzoom: 14,
    scheme: 'xyz',
    opacity: 1,
    sublayers,
    ...over,
  }
}

test('host tile-style：确定性色板与稳定散列 / deterministic palette and stable hashing', () => {
  assert.equal(TILE_PALETTE.length, 10)
  assert.equal(hashSublayerId('roads'), hashSublayerId('roads'))
  assert.notEqual(hashSublayerId('roads'), hashSublayerId('water'))
  assert.equal(colorForSublayerId('roads'), colorForSublayerId('roads'))
  assert.ok(TILE_PALETTE.includes(colorForSublayerId('roads')))
  assert.equal(colorForSublayerId(''), TILE_PALETTE[0])
  // 显式合法色保留，缺失/非法重新分配 / explicit valid colors preserved; missing/invalid reassigned
  const assigned = assignSublayerColors([
    { id: 'a', geometryType: 'point', visible: true, color: '#123456' },
    { id: 'b', geometryType: 'line', visible: true, color: 'not-a-color' },
    { id: 'c', geometryType: 'polygon', visible: true },
  ])
  assert.equal(assigned[0].color, '#123456')
  assert.equal(assigned[1].color, colorForSublayerId('b'))
  assert.equal(assigned[2].color, colorForSublayerId('c'))
  // 输入不被修改 / input not mutated
  assert.equal(assigned !== assigned.map((x) => x), true)
})

test('host tile-style：几何类型合并与 MVT 类型映射 / geometry kind combining and MVT type mapping', () => {
  assert.equal(combineGeometryKinds([]), 'unknown')
  assert.equal(combineGeometryKinds(['point']), 'point')
  assert.equal(combineGeometryKinds(['line', 'line']), 'line')
  assert.equal(combineGeometryKinds(['point', 'polygon']), 'mixed')
  assert.equal(combineGeometryKinds(['mixed']), 'mixed')
  assert.equal(mvtTypeToKind(1), 'point')
  assert.equal(mvtTypeToKind(2), 'line')
  assert.equal(mvtTypeToKind(3), 'polygon')
  assert.equal(mvtTypeToKind(9), 'unknown')
})

test('safeSublayerSlug：特殊字符/大小写/空格/emoji 唯一且确定 / unique and deterministic for arbitrary ids', () => {
  const ids = ['roads', 'Roads', 'a b', 'a-b', 'a_b', '道路/主干道', 'x'.repeat(100), '😀', '']
  const slugs = ids.map((id) => safeSublayerSlug(id))
  for (const s of slugs) assert.match(s, /^[a-z0-9_]+$/)
  assert.equal(new Set(slugs).size, ids.length, `slug 应唯一：${slugs.join(', ')}`)
  assert.equal(safeSublayerSlug('Roads'), safeSublayerSlug('Roads'))
  const longSlug = safeSublayerSlug('X'.repeat(200))
  assert.ok(longSlug.length <= 39)
  assert.equal(safeSublayerSlug(''), safeSublayerSlug(''))
})

test('tile-layer-style id 构造与解析：source/raster/vt 层 id / id construction and parsing', () => {
  assert.equal(tileSourceId('tile_1'), 'gis-tile_1-tile-src')
  assert.equal(tileRasterLayerId('tile_1'), 'gis-tile_1-tile-raster')
  const vtId = vectorTileLayerId('tile_2', 'roads/主干', 'line')
  assert.ok(vtId.startsWith('gis-tile_2-vt-'))
  assert.ok(vtId.endsWith('-line'))
  const parsed = parseVectorTileLayerId(vtId)
  assert.equal(parsed?.layerId, 'tile_2')
  assert.equal(parsed?.kind, 'line')
  assert.equal(parseVectorTileLayerId('gis-x-tile-raster'), null)
  assert.equal(parseVectorTileLayerId('not-a-layer'), null)
  for (const kind of ['fill', 'line', 'circle', 'symbol']) {
    const id = vectorTileLayerId('tile_9', 'name with space', kind)
    assert.equal(parseVectorTileLayerId(id)?.layerId, 'tile_9')
    assert.equal(parseVectorTileLayerId(id)?.kind, kind)
  }
})

test('darkenColor：#rgb/#rrggbb 压暗，非法输入回退 / darken hex colors with fallback', () => {
  assert.equal(darkenColor('#ffffff', 0.25), '#bfbfbf')
  assert.equal(darkenColor('#000000', 0.25), '#000000')
  assert.equal(darkenColor('#fff', 0.5), '#808080')
  assert.equal(darkenColor('#3b82f6', 0.25), '#2c62b9')
  // 越界 amount 被 clamp / amount clamped
  assert.equal(darkenColor('#ffffff', -1), '#ffffff')
  assert.equal(darkenColor('#ffffff', 5), '#000000')
  assert.equal(darkenColor('oops', 0.2), 'oops')
  assert.equal(darkenColor('', 0.2), '#1d4ed8')
})

test('buildTileSource：栅格与矢量 source 规格 / raster and vector source specs', () => {
  const rs = buildTileSource(rasterSpec())
  assert.equal(rs.type, 'raster')
  assert.equal(rs.tileSize, 256)
  assert.equal(rs.scheme, 'xyz')
  assert.deepEqual(rs.tiles, [`/webgis/tiles/${'a'.repeat(32)}/{z}/{x}/{y}.png`])
  assert.equal(rs.minzoom, 2)
  assert.equal(rs.maxzoom, 12)
  assert.deepEqual(rs.bounds, [100, 20, 120, 40])

  const vs = buildTileSource(vectorSpec([]))
  assert.equal(vs.type, 'vector')
  assert.equal(vs.scheme, 'xyz')
  assert.equal(vs.minzoom, 0)
  assert.equal(vs.maxzoom, 14)
  assert.equal('tileSize' in vs, false)

  // 缺省 zoom / 非法 bounds 处理 / defaults + invalid bounds ignored
  const bare = buildTileSource(rasterSpec({ minzoom: undefined, maxzoom: undefined, bounds: [1, 2, 3] }))
  assert.equal(bare.minzoom, 0)
  assert.equal(bare.maxzoom, 22)
  assert.equal('bounds' in bare, false)
})

test('buildRasterTileLayer：256 栅格层、透明度与显隐/zoomRange / raster layer opacity, visibility and zoomRange', () => {
  const layer = buildRasterTileLayer(rasterSpec(), { layerId: 'tile_1', layerOpacity: 0.5, visible: true, zoomRange: { min: 4, max: 10 } })
  assert.equal(layer.id, 'gis-tile_1-tile-raster')
  assert.equal(layer.type, 'raster')
  assert.equal(layer.source, 'gis-tile_1-tile-src')
  assert.equal(layer.paint['raster-opacity'], 0.5)
  assert.equal(layer.paint['raster-fade-duration'], 0)
  assert.equal(layer.layout.visibility, 'visible')
  assert.equal(layer.minzoom, 4)
  assert.equal(layer.maxzoom, 10)

  const off = buildRasterTileLayer(rasterSpec({ opacity: 0.3 }), { layerId: 'tile_1', visible: false })
  assert.equal(off.layout.visibility, 'none')
  assert.equal(off.paint['raster-opacity'], 0.3)
  // 超界透明度 clamp / opacity clamped
  assert.equal(buildRasterTileLayer(rasterSpec(), { layerId: 't', layerOpacity: 0 }).paint['raster-opacity'], 0.05)
  assert.equal(buildRasterTileLayer(rasterSpec(), { layerId: 't', layerOpacity: 9 }).paint['raster-opacity'], 1)
})

test('buildVectorTileLayers：几何类型→MapLibre 层类型与顺序 / geometry kind -> MapLibre layer types', () => {
  const spec = vectorSpec([
    { id: 'polys', geometryType: 'polygon', visible: true, color: '#ff0000', opacity: 1 },
    { id: 'lines', geometryType: 'line', visible: true, color: '#00ff00', opacity: 1 },
    { id: 'points', geometryType: 'point', visible: true, color: '#0000ff', opacity: 1 },
    { id: 'mixed1', geometryType: 'mixed', visible: true, color: '#123456', opacity: 1 },
    { id: 'unknown1', geometryType: 'unknown', visible: true, color: '#654321', opacity: 1 },
  ])
  const layers = buildVectorTileLayers(spec, { layerId: 'tile_7' })
  const bySourceLayer = (id) => layers.filter((l) => l['source-layer'] === id)
  assert.deepEqual(bySourceLayer('polys').map((l) => l.type), ['fill', 'line'])
  assert.deepEqual(bySourceLayer('lines').map((l) => l.type), ['line'])
  assert.deepEqual(bySourceLayer('points').map((l) => l.type), ['circle'])
  assert.deepEqual(bySourceLayer('mixed1').map((l) => l.type), ['circle', 'line', 'fill'])
  assert.deepEqual(bySourceLayer('unknown1').map((l) => l.type), ['circle', 'line', 'fill'])
  for (const l of layers) {
    assert.equal(l.source, 'gis-tile_7-tile-src')
    assert.match(l.id, /^gis-tile_7-vt-/)
    assert.equal(l.layout.visibility, 'visible')
  }
  // polygon outline 用压暗色、fill 半透明 / polygon outline uses darkened color and translucent fill
  const fill = bySourceLayer('polys').find((l) => l.type === 'fill')
  assert.equal(fill.paint['fill-color'], '#ff0000')
  assert.equal(fill.paint['fill-opacity'], 0.35)
  assert.equal(fill.paint['fill-outline-color'], darkenColor('#ff0000', 0.25))
  const outline = bySourceLayer('polys').find((l) => l.type === 'line')
  assert.equal(outline.paint['line-color'], darkenColor('#ff0000', 0.25))
  // 无显式 color 用确定性色板 / fallback to deterministic palette
  const noColor = buildVectorTileLayers(vectorSpec([{ id: 'pts2', geometryType: 'point', visible: true }]), { layerId: 'tile_8' })
  assert.equal(noColor[0].paint['circle-color'], colorForSublayerId('pts2'))
})

test('buildVectorTileLayers：opacity 相乘、visibility 跳过、zoomRange 叠加 / opacity multiply, visibility skip, zoomRange overlay', () => {
  const spec = vectorSpec([
    { id: 'pts', geometryType: 'point', visible: true, color: '#ff0000', opacity: 0.5 },
    { id: 'hidden', geometryType: 'line', visible: false, color: '#00ff00', opacity: 1 },
    { id: 'zoom', geometryType: 'line', visible: true, color: '#0000ff', opacity: 1, minzoom: 5, maxzoom: 9 },
  ])
  const layers = buildVectorTileLayers(spec, { layerId: 'tile_3', layerOpacity: 0.5, zoomRange: { min: 2, max: 12 } })
  assert.equal(layers.some((l) => l['source-layer'] === 'hidden'), false, '隐藏子层不生成样式')
  const pt = layers.find((l) => l['source-layer'] === 'pts')
  assert.equal(pt.paint['circle-opacity'], 0.25)
  assert.equal(pt.paint['circle-stroke-opacity'], 0.25)
  assert.equal(pt.minzoom, 2)
  assert.equal(pt.maxzoom, 12)
  const zm = layers.find((l) => l['source-layer'] === 'zoom')
  assert.equal(zm.minzoom, 2) // layer zoomRange 优先于子层 / layer zoomRange overrides sublayer
  assert.equal(zm.maxzoom, 12)
  // 无 layer zoomRange 时使用子层 minzoom/maxzoom / sublayer zoom range used when layer has none
  const subOnly = buildVectorTileLayers(spec, { layerId: 'tile_3' })
  const zm2 = subOnly.find((l) => l['source-layer'] === 'zoom')
  assert.equal(zm2.minzoom, 5)
  assert.equal(zm2.maxzoom, 9)
  // layerOpacity 与 sublayer opacity 均 clamp / both clamped
  const clamped = buildVectorTileLayers(
    vectorSpec([{ id: 'p', geometryType: 'point', visible: true, opacity: 0.01 }]),
    { layerId: 't', layerOpacity: 2 },
  )
  assert.equal(clamped[0].paint['circle-opacity'], 0.05)
})

test('buildVectorTileLayers：symbol 标注仅在 hasGlyphs 且存在 name/name:zh/title 字段时生成 / symbol labels require glyphs + label field', () => {
  const spec = vectorSpec([
    { id: 'named', geometryType: 'point', visible: true, color: '#ff0000', opacity: 0.8, fields: ['id', 'name:zh'] },
    { id: 'named2', geometryType: 'polygon', visible: true, fields: ['name'] },
    { id: 'noName', geometryType: 'line', visible: true, fields: ['id', 'class'] },
    { id: 'noFields', geometryType: 'point', visible: true },
    { id: 'hiddenName', geometryType: 'point', visible: false, fields: ['name'] },
  ])
  const noGlyphs = buildVectorTileLayers(spec, { layerId: 't', hasGlyphs: false })
  assert.equal(noGlyphs.some((l) => l.type === 'symbol'), false)
  const withGlyphs = buildVectorTileLayers(spec, { layerId: 't', hasGlyphs: true, layerOpacity: 0.5, visible: false })
  const symbols = withGlyphs.filter((l) => l.type === 'symbol')
  assert.deepEqual(symbols.map((l) => l['source-layer']).sort(), ['named', 'named2'])
  const sym = symbols.find((l) => l['source-layer'] === 'named')
  assert.equal(sym.layout.visibility, 'none')
  assert.equal(sym.paint['text-color'], darkenColor('#ff0000', 0.35))
  assert.deepEqual(sym.layout['text-field'], ['coalesce', ['get', 'name'], ['get', 'name:zh'], ['get', 'title'], ''])
  // 无字段的 sublayer 仅 style 几何，无 symbol / geometry layer exists but no symbol
  assert.ok(withGlyphs.some((l) => l['source-layer'] === 'noName' && l.type === 'line'))
  assert.equal(withGlyphs.some((l) => l['source-layer'] === 'noFields' && l.type === 'symbol'), false)
  assert.equal(withGlyphs.some((l) => l['source-layer'] === 'hiddenName'), false)
})

test('buildTileMapSpec：栅格/矢量组合返回 sourceId/source/layers / combined spec for raster and vector', () => {
  const r = buildTileMapSpec(rasterSpec(), { layerId: 'tile_1', layerOpacity: 0.7 })
  assert.equal(r.sourceId, 'gis-tile_1-tile-src')
  assert.equal(r.source.type, 'raster')
  assert.equal(r.layers.length, 1)
  assert.equal(r.layers[0].type, 'raster')
  assert.equal(r.layers[0].paint['raster-opacity'], 0.7)

  const v = buildTileMapSpec(vectorSpec([{ id: 'p', geometryType: 'point', visible: true, fields: ['name'] }]), { layerId: 'tile_2', hasGlyphs: true })
  assert.equal(v.sourceId, 'gis-tile_2-tile-src')
  assert.equal(v.source.type, 'vector')
  assert.deepEqual(v.layers.map((l) => l.type), ['circle', 'symbol'])
})
