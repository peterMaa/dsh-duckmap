import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  clampComparePct,
  compareLayerRank,
  compareSummaries,
  isCompareEligibleLayer,
  pruneCompareIds,
} from '../lib/client/compare-logic.js'

const layer = (id, extra = {}) => ({
  id,
  name: id,
  featureCount: 1,
  bbox: null,
  visible: true,
  color: '#3b82f6',
  rev: 0,
  source: 'import',
  geometryTypes: ['Point'],
  cluster: false,
  mode: 'points',
  ...extra,
})

test('isCompareEligibleLayer：普通矢量/栅格可对比，deck 特效/raw 与 3D Tiles 排除 / eligible filter', () => {
  assert.equal(isCompareEligibleLayer(layer('pts')), true)
  assert.equal(isCompareEligibleLayer(layer('poly', { geometryTypes: ['Polygon'] })), true)
  assert.equal(isCompareEligibleLayer(layer('raster', { mode: 'raster', raster: { kind: 'xyz', url: 'https://x/{z}/{x}/{y}.png' } })), true)
  assert.equal(isCompareEligibleLayer(layer('raster-no-url', { mode: 'raster' })), false)
  assert.equal(isCompareEligibleLayer(layer('deck-raw', { renderer: 'deck' })), false)
  assert.equal(isCompareEligibleLayer(layer('arc', { mode: 'arc' })), false)
  assert.equal(isCompareEligibleLayer(layer('wall', { mode: 'wall' })), false)
  assert.equal(isCompareEligibleLayer(layer('t3d', { mode: 'tile3d' })), false)
  assert.equal(isCompareEligibleLayer(layer('tile', { mode: 'tile' })), false)
})

test('compareLayerRank：栅格 < 面 < 线 < 点，蜂窝按面 / stacking ranks', () => {
  assert.equal(compareLayerRank(layer('r', { mode: 'raster', raster: { kind: 'xyz', url: 'x' } })), 0)
  assert.equal(compareLayerRank(layer('p', { geometryTypes: ['Polygon'] })), 1)
  assert.equal(compareLayerRank(layer('hex', { geometryTypes: ['Point'], mode: 'hex' })), 1)
  assert.equal(compareLayerRank(layer('l', { geometryTypes: ['LineString'] })), 2)
  assert.equal(compareLayerRank(layer('pt', { geometryTypes: ['Point'] })), 3)
  assert.equal(compareLayerRank(layer('mix', { geometryTypes: ['Polygon', 'Point'] })), 3)
})

test('compareSummaries：仅保留选中且合格的图层，并按点>线>面自下而上排序 / filters and orders bottom-to-top', () => {
  const layers = [
    layer('poly', { geometryTypes: ['Polygon'] }),
    layer('pt2', { geometryTypes: ['Point'] }),
    layer('line', { geometryTypes: ['LineString'] }),
    layer('raster', { mode: 'raster', raster: { kind: 'xyz', url: 'https://x' } }),
    layer('deck', { renderer: 'deck' }),
    layer('pt1', { geometryTypes: ['Point'] }),
  ]
  const sorted = compareSummaries(layers, ['poly', 'pt2', 'line', 'raster', 'deck', 'pt1'])
  assert.deepEqual(sorted.map((l) => l.id), ['raster', 'poly', 'line', 'pt2', 'pt1'])
  assert.deepEqual(compareSummaries(layers, ['pt2', 'pt1']).map((l) => l.id), ['pt2', 'pt1'])
})

test('clampComparePct：钳制 0–100，非法值回退 50 / clamps to 0-100 with 50 fallback', () => {
  assert.equal(clampComparePct(-5), 0)
  assert.equal(clampComparePct(42.5), 42.5)
  assert.equal(clampComparePct(150), 100)
  assert.equal(clampComparePct(Number.NaN), 50)
  assert.equal(clampComparePct(Number.POSITIVE_INFINITY), 50)
})

test('pruneCompareIds：移除已删除或不再支持的图层 / prunes deleted or unsupported ids', () => {
  const layers = [layer('a'), layer('b', { renderer: 'deck' }), layer('c', { geometryTypes: ['Polygon'] })]
  assert.deepEqual(pruneCompareIds(layers, ['a', 'b', 'gone', 'c']), ['a', 'c'])
})
