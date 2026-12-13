import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clampLat, clampLng, clampZoom, parseViewportInput } from '../lib/client/viewport-input.js'

test('clampZoom：四舍五入并钳制到 1–22 / Round and clamp zoom to 1..22', () => {
  assert.equal(clampZoom(11.6), 12)
  assert.equal(clampZoom(0.4), 1)
  assert.equal(clampZoom(22.7), 22)
  assert.equal(clampZoom(23), 22)
  assert.equal(clampZoom(1), 1)
  assert.equal(clampZoom(11.5), 12)
})

test('clampLng / clampLat：经纬度边界与 Web 墨卡托极限 / Longitude/latitude bounds and Web Mercator latitude limit', () => {
  assert.equal(clampLng(181), 180)
  assert.equal(clampLng(-181), -180)
  assert.equal(clampLng(121.4737), 121.4737)
  assert.equal(clampLat(90), 85.05112878)
  assert.equal(clampLat(-90), -85.05112878)
  assert.equal(clampLat(31.2304), 31.2304)
})

test('parseViewportInput：合法输入归一化，空/非数字返回 null / Normalize valid inputs; return null for empty or non-numeric values', () => {
  assert.deepEqual(parseViewportInput({ zoom: '12.6', lng: '121.4737', lat: '31.2304' }), {
    zoom: 13, lng: 121.4737, lat: 31.2304,
  })
  assert.deepEqual(parseViewportInput({ zoom: ' 3 ', lng: ' -200 ', lat: ' 90 ' }), {
    zoom: 3, lng: -180, lat: 85.05112878,
  })
  assert.equal(parseViewportInput({ zoom: '', lng: '1', lat: '2' }), null)
  assert.equal(parseViewportInput({ zoom: '1', lng: 'abc', lat: '2' }), null)
  assert.equal(parseViewportInput({ zoom: 'x', lng: '1', lat: '2' }), null)
})
