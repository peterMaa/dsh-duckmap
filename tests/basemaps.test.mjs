import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  AMAP_VEC_TILES,
  BASE_MAPS,
  baseMapAction,
  fillTiandituKey,
  isGcj02Basemap,
  needsTiandituKey,
} from '../lib/basemaps.js'

test('底图目录：已彻底移除 Carto，默认高德标准地图，id 唯一且两类齐全 / Basemap catalog: Carto removed, Amap standard as default, unique IDs and both categories present', () => {
  const ids = new Set(BASE_MAPS.map((d) => d.id))
  assert.equal(ids.size, BASE_MAPS.length, 'id 唯一')
  for (const d of BASE_MAPS) {
    assert.ok(!/carto/i.test(d.id) && !/carto/i.test(d.name) && !/carto/i.test(d.url), `已彻底移除 Carto: ${d.id}`)
    assert.ok(d.kind === 'raster' || d.kind === 'style', `${d.id} kind 合法`)
    assert.ok(d.name && d.category, `${d.id} 有名称/分类`)
    if (d.id !== 'default') assert.ok(d.url, `${d.id} url 非空`)
  }
  const cats = new Set(BASE_MAPS.map((d) => d.category))
  assert.ok(cats.has('矢量') && cats.has('影像'), '矢量与影像两类齐全')

  const dft = BASE_MAPS[0]
  assert.equal(dft.id, 'default', '首项为 default')
  assert.ok(dft.name.includes('高德'), '默认底图为高德地图')
  assert.equal(dft.crs, 'GCJ02', '高德默认底图标记为 GCJ02')
  assert.ok(AMAP_VEC_TILES.includes('autonavi.com'), '默认瓦片源指向高德地图服务')
  assert.ok(isGcj02Basemap(dft, AMAP_VEC_TILES), 'isGcj02Basemap 识别默认高德瓦片')
  assert.ok(!isGcj02Basemap(dft, 'https://tile.openstreetmap.org/{z}/{x}/{y}.png'), '自定义非高德 baseTileUrl 自动切回 WGS84')

  const amapImg = BASE_MAPS.find((d) => d.id === 'amap-img')
  assert.ok(amapImg && amapImg.labelUrl, '包含高德卫星影像及路网注记层')
  assert.equal(amapImg.crs, 'GCJ02')
  assert.ok(BASE_MAPS.some((d) => d.kind === 'style'), '保留 OpenFreeMap 矢量样式底图')
})

test('天地图矢量底图：矢量分组、带注记 URL、瓦片模板含 {tk} 占位 / Tianditu vector basemap: vector category, label URL, and {tk} placeholder in tile template', () => {
  const tdt = BASE_MAPS.find((d) => d.id === 'tianditu-vec')
  assert.ok(tdt, '目录含 tianditu-vec')
  assert.equal(tdt.category, '矢量')
  assert.equal(tdt.kind, 'raster')
  assert.equal(tdt.crs, 'WGS84')
  assert.ok(tdt.url.includes('T=vec_w') && tdt.url.includes('{tk}'))
  assert.ok(tdt.labelUrl?.includes('T=cva_w') && tdt.labelUrl.includes('{tk}'))
  assert.ok(needsTiandituKey(tdt), '标记为需要密钥')
  const esri = BASE_MAPS.find((d) => d.id === 'esri-imagery')
  const dft = BASE_MAPS.find((d) => d.id === 'default')
  assert.ok(esri && dft)
  assert.ok(!needsTiandituKey(esri), 'esri 不需要密钥')
  assert.ok(!needsTiandituKey(dft), '高德默认底图免密钥即用')
})

test('天地图影像底图：影像分组、img_w + cia_w 注记、需要密钥 / Tianditu imagery basemap: imagery category, img_w + cia_w labels, requires key', () => {
  const img = BASE_MAPS.find((d) => d.id === 'tianditu-img')
  assert.ok(img, '目录含 tianditu-img')
  assert.equal(img.category, '影像')
  assert.equal(img.kind, 'raster')
  assert.ok(img.url.includes('T=img_w') && img.url.includes('{tk}'))
  assert.ok(img.labelUrl?.includes('T=cia_w') && img.labelUrl.includes('{tk}'))
  assert.ok(needsTiandituKey(img), '标记为需要密钥')
})

test('fillTiandituKey：填充 {tk} 占位，无占位原样 / fillTiandituKey: replaces {tk} placeholder, leaves string unchanged when absent', () => {
  assert.equal(fillTiandituKey('https://x/tile?tk={tk}', 'abc123'), 'https://x/tile?tk=abc123')
  assert.equal(fillTiandituKey('https://x/{z}/{x}/{y}.png', 'abc123'), 'https://x/{z}/{x}/{y}.png')
})

test('baseMapAction: 样式→setStyleUrl；光栅+base源→setTiles；光栅无base源→setStyleRaster / baseMapAction: style -> setStyleUrl; raster + base source -> setTiles; raster without base source -> setStyleRaster', () => {
  const style = BASE_MAPS.find((d) => d.kind === 'style')
  const raster = BASE_MAPS.find((d) => d.id === 'esri-imagery')
  assert.ok(style && raster)
  assert.deepEqual(baseMapAction(style, true), { kind: 'setStyleUrl', url: style.url })
  assert.deepEqual(baseMapAction(style, false), { kind: 'setStyleUrl', url: style.url })
  assert.deepEqual(baseMapAction(raster, true), { kind: 'setTiles', url: raster.url })
  assert.deepEqual(baseMapAction(raster, false), { kind: 'setStyleRaster', url: raster.url })
})

test('baseMapAction: 注记层有无匹配才 setTiles，不匹配整样式重建 / baseMapAction: setTiles only when label layer presence matches, otherwise rebuild raster style', () => {
  const amapImg = BASE_MAPS.find((d) => d.id === 'amap-img')
  const esri = BASE_MAPS.find((d) => d.id === 'esri-imagery')
  assert.ok(amapImg && esri)
  assert.deepEqual(baseMapAction(amapImg, true, true), { kind: 'setTiles', url: amapImg.url, labelUrl: amapImg.labelUrl })
  assert.deepEqual(baseMapAction(amapImg, true, false), { kind: 'setStyleRaster', url: amapImg.url, labelUrl: amapImg.labelUrl })
  assert.deepEqual(baseMapAction(esri, true, true), { kind: 'setStyleRaster', url: esri.url })
})


test('底图精简：矢量 3 个（高德地图/天地图/OSM Liberty），影像 3 个（高德影像/天地图影像/Esri影像） / Streamlined basemaps: 3 vector (Amap/Tianditu/OSM Liberty) and 3 imagery (Amap/Tianditu/Esri)', () => {
  const vec = BASE_MAPS.filter((d) => d.category === '矢量').map((d) => d.id)
  const img = BASE_MAPS.filter((d) => d.category === '影像').map((d) => d.id)
  assert.deepEqual(vec, ['default', 'tianditu-vec', 'openfreemap-liberty'], '矢量分组顺序与数量')
  assert.deepEqual(img, ['amap-img', 'tianditu-img', 'esri-imagery'], '影像分组顺序与数量')
  assert.ok(!BASE_MAPS.some((d) => d.id === 'amap-light' || /商务/.test(d.name)), '已删除高德商务浅色')

  const names = Object.fromEntries(BASE_MAPS.map((d) => [d.id, d.name]))
  assert.equal(names.default, '高德地图')
  assert.equal(names['tianditu-vec'], '天地图')
  assert.equal(names['openfreemap-liberty'], 'OSM Liberty')
  assert.equal(names['amap-img'], '高德影像')
  assert.equal(names['tianditu-img'], '天地图影像')
  assert.equal(names['esri-imagery'], 'Esri影像')
})
