import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  TILE_FEATURE_PATH_RE,
  TILE_JSON_PATH_RE,
  TILE_PATH_RE,
  handleTileAsset,
  isTileTokenStaticRead,
  validateTileCoord,
} from '../lib/routes-tiles.js'
import { isLoopbackHost, isTrustedLocalRequest } from '../lib/http-utils.js'
import {
  __resetTileArchivesForTests,
  registerTileArchive,
  releaseTileLayer,
} from '../lib/tiles/archive-manager.js'
import { gzipBytes, makeMbtiles, makeMvtTile, makePmtiles, PNG_TILE, JPG_TILE } from './_fixtures.mjs'

function mockReq({ method = 'GET', body, headers = {} } = {}) {
  const req = new EventEmitter()
  req.method = method
  req.headers = { host: 'localhost:3000', ...headers }
  req.destroy = () => {}
  if (body !== undefined) {
    const buf = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)
    queueMicrotask(() => {
      req.emit('data', Buffer.isBuffer(buf) ? buf : Buffer.from(buf))
      req.emit('end')
    })
  } else {
    queueMicrotask(() => req.emit('end'))
  }
  return req
}

function mockRes() {
  const headers = {}
  let status = 0
  const chunks = []
  let resolveDone
  const done = new Promise((r) => { resolveDone = r })
  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader(k, v) { headers[String(k).toLowerCase()] = v },
    getHeader(k) { return headers[String(k).toLowerCase()] },
    writeHead(s, h = {}) {
      status = s
      for (const [k, v] of Object.entries(h)) headers[String(k).toLowerCase()] = v
      res.headersSent = true
      return res
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      res.writableEnded = true
      resolveDone()
      return res
    },
  }
  return {
    res,
    done,
    get status() { return status },
    headers,
    bytes() { return Buffer.concat(chunks) },
    text() { return Buffer.concat(chunks).toString('utf8') },
    json() { return JSON.parse(Buffer.concat(chunks).toString('utf8')) },
  }
}

async function call(path, { method = 'GET', body, headers = {} } = {}) {
  const url = new URL(path, 'http://localhost')
  const req = mockReq({ method, body, headers })
  const out = mockRes()
  await handleTileAsset(req, out.res, url, url.pathname)
  await out.done
  return out
}

const VECTOR_TILE = makeMvtTile([
  {
    name: 'roads',
    features: [
      { id: 1, type: 'line', geometry: [[0, 0], [100, 100]], properties: { name: 'Main St', class: 'primary' } },
      { id: 2, type: 'line', geometry: [[0, 100], [200, 50]], properties: { name: '2nd Ave', lanes: 2 } },
    ],
  },
  {
    name: 'poi',
    features: [{ id: 10, type: 'point', geometry: [500, 500], properties: { name: 'Cafe', open: true } }],
  },
])

test('TILE 路径正则严格性：令牌必须 32 位小写 hex，坐标纯数字，扩展名白名单 / strict path regexes', () => {
  const tok = 'a'.repeat(32)
  assert.ok(TILE_PATH_RE.test(`/webgis/tiles/${tok}/0/0/0.png`))
  assert.ok(TILE_PATH_RE.test(`/webgis/tiles/${tok}/12/3372/1551.jpeg`))
  assert.ok(TILE_PATH_RE.test(`/webgis/tiles/${tok}/14/1/2.pbf`))
  assert.ok(TILE_PATH_RE.test(`/webgis/tiles/${tok}/14/1/2.mvt`))
  assert.ok(TILE_PATH_RE.test(`/webgis/tiles/${tok}/1/0/0.webp`))
  // 大小写 hex 拒绝
  assert.equal(TILE_PATH_RE.test(`/webgis/tiles/${'A'.repeat(32)}/0/0/0.png`), false)
  assert.equal(TILE_PATH_RE.test(`/webgis/tiles/${'a'.repeat(31)}/0/0/0.png`), false)
  assert.equal(TILE_PATH_RE.test(`/webgis/tiles/${'a'.repeat(33)}/0/0/0.png`), false)
  // 路径穿越 / 额外段
  assert.equal(TILE_PATH_RE.test(`/webgis/tiles/${tok}/../0/0/0.png`), false)
  assert.equal(TILE_PATH_RE.test(`/webgis/tiles/${tok}/0/0/0.png/extra`), false)
  assert.equal(TILE_PATH_RE.test(`/webgis/tiles/${tok}/0/0/0.gif`), false)
  assert.equal(TILE_PATH_RE.test(`/webgis/tiles/${tok}/0/0/0.png?x=1`), false)
  assert.equal(TILE_PATH_RE.test(`/webgis/tiles/${tok}/-1/0/0.png`), false)
  // tilejson / feature
  assert.ok(TILE_JSON_PATH_RE.test(`/webgis/tiles/${tok}/tilejson.json`))
  assert.ok(TILE_FEATURE_PATH_RE.test(`/webgis/tiles/${tok}/feature`))
  assert.equal(TILE_FEATURE_PATH_RE.test(`/webgis/tiles/${tok}/feature/`), false)
})

test('validateTileCoord：z∈[0,30] 与 x/y∈[0,2^z-1] 严格整数校验 / coordinate validation', () => {
  assert.deepEqual(validateTileCoord(0, 0, 0), { ok: true, z: 0, x: 0, y: 0 })
  assert.deepEqual(validateTileCoord('1', '1', '0'), { ok: true, z: 1, x: 1, y: 0 })
  assert.deepEqual(validateTileCoord(30, 2 ** 30 - 1, 2 ** 30 - 1), { ok: true, z: 30, x: 2 ** 30 - 1, y: 2 ** 30 - 1 })
  for (const bad of [
    [-1, 0, 0], [31, 0, 0], [1.5, 0, 0], ['abc', 0, 0], ['', 0, 0],
    [1, 2, 0], [1, 0, 2], [0, 1, 0], [1, -1, 0], [1, '1.5', 0], [1, 0, NaN], [NaN, 0, 0],
  ]) {
    const r = validateTileCoord(bad[0], bad[1], bad[2])
    assert.equal(r.ok, false, `${JSON.stringify(bad)} 应被拒绝`)
    assert.ok(typeof r.message === 'string' && r.message.length > 0)
  }
})

test('handleTileAsset：栅格瓦片 GET/HEAD/OPTIONS 响应头与字节 / raster tile responses', async () => {
  await __resetTileArchivesForTests()
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-tile-routes-'))
  try {
    const file = makeMbtiles(join(dir, 'raster.mbtiles'), {
      metadata: { format: 'png', name: '栅格底图', bounds: '116.3,39.8,116.5,40.0', minzoom: '0', maxzoom: '2' },
      tiles: [
        { z: 0, x: 0, y: 0, data: PNG_TILE },
        { z: 2, x: 1, y: 2, data: PNG_TILE },
      ],
    })
    const reg = await registerTileArchive({ provider: 'mbtiles', sourcePath: file, layerId: 'tile_1' })
    const token = reg.token

    const r = await call(`/webgis/tiles/${token}/0/0/0.png`)
    assert.equal(r.status, 200)
    assert.equal(r.headers['content-type'], 'image/png')
    assert.equal(r.headers['content-length'], String(PNG_TILE.byteLength))
    assert.equal(r.headers['cache-control'], 'private, max-age=300')
    assert.equal(r.headers['access-control-allow-origin'], '*')
    assert.equal(r.headers['x-content-type-options'], 'nosniff')
    assert.deepEqual(r.bytes(), Buffer.from(PNG_TILE))

    // TMS 翻转后的 z=2 (x=1,y=2) 也可读
    const r2 = await call(`/webgis/tiles/${token}/2/1/2.png`)
    assert.equal(r2.status, 200)
    assert.deepEqual(r2.bytes(), Buffer.from(PNG_TILE))

    // HEAD：200 同样 headers 但无 body
    const h = await call(`/webgis/tiles/${token}/0/0/0.png`, { method: 'HEAD' })
    assert.equal(h.status, 200)
    assert.equal(h.headers['content-type'], 'image/png')
    assert.equal(h.headers['content-length'], String(PNG_TILE.byteLength))
    assert.equal(h.bytes().byteLength, 0)

    // OPTIONS 预检：204 + CORS
    const o = await call(`/webgis/tiles/${token}/0/0/0.png`, { method: 'OPTIONS' })
    assert.equal(o.status, 204)
    assert.equal(o.headers['access-control-allow-origin'], '*')
    assert.equal(o.headers['access-control-allow-methods'], 'GET, HEAD, OPTIONS')
    assert.equal(o.headers['access-control-allow-headers'], '*')
    assert.equal(o.headers['cache-control'], 'no-store')
    assert.equal(o.bytes().byteLength, 0)

    // 非法路径
    const badPath = await call(`/webgis/tiles/${token}/not-a-route`)
    assert.equal(badPath.status, 404)
    assert.equal(badPath.json().code, 'TILE_PATH_INVALID')

    // 非法坐标 400（URL 中可匹配正则但超出范围）
    const badCoord = await call(`/webgis/tiles/${token}/1/2/0.png`)
    assert.equal(badCoord.status, 400)
    assert.equal(badCoord.json().code, 'TILE_COORD_INVALID')
    const badZ = await call(`/webgis/tiles/${token}/31/0/0.png`)
    assert.equal(badZ.status, 400)
    assert.equal(badZ.json().code, 'TILE_COORD_INVALID')

    // 方法不允许：POST/DELETE 到瓦片内容路径 → 405 + Allow
    const post = await call(`/webgis/tiles/${token}/0/0/0.png`, { method: 'POST' })
    assert.equal(post.status, 405)
    assert.equal(post.json().code, 'METHOD_NOT_ALLOWED')
    assert.equal(post.headers.allow, 'GET, HEAD, OPTIONS')
    const del = await call(`/webgis/tiles/${token}/0/0/0.png`, { method: 'DELETE' })
    assert.equal(del.status, 405)

    // 未知令牌 404
    const unknown = await call(`/webgis/tiles/${'f'.repeat(32)}/0/0/0.png`)
    assert.equal(unknown.status, 404)
    assert.equal(unknown.json().code, 'TILE_TOKEN_UNKNOWN')

    // 格式不符 404（png 归档请求 .jpg/.jpeg/.webp/.pbf/.mvt）
    for (const ext of ['jpg', 'jpeg', 'webp', 'pbf', 'mvt']) {
      const mm = await call(`/webgis/tiles/${token}/0/0/0.${ext}`)
      assert.equal(mm.status, 404, `请求 .${ext} 应 404`)
      assert.equal(mm.json().code, 'TILE_FORMAT_MISMATCH')
    }

    // 合法请求但缺失瓦片 → 204 No Content（微调 1）
    const missing = await call(`/webgis/tiles/${token}/2/0/0.png`)
    assert.equal(missing.status, 204)
    assert.equal(missing.bytes().byteLength, 0)
    assert.equal(missing.headers['cache-control'], 'private, max-age=300')
    assert.equal(missing.headers['access-control-allow-origin'], '*')
    assert.equal(missing.headers['x-content-type-options'], 'nosniff')

    // TileJSON
    const tj = await call(`/webgis/tiles/${token}/tilejson.json`)
    assert.equal(tj.status, 200)
    assert.equal(tj.headers['content-type'], 'application/json; charset=utf-8')
    assert.equal(tj.headers['access-control-allow-origin'], '*')
    const doc = tj.json()
    assert.equal(doc.tilejson, '3.0.0')
    assert.equal(doc.scheme, 'xyz')
    assert.deepEqual(doc.tiles, [`/webgis/tiles/${token}/{z}/{x}/{y}.png`])
    assert.equal(doc.name, '栅格底图')
    assert.deepEqual(doc.bounds, [116.3, 39.8, 116.5, 40])
    assert.equal(doc.minzoom, 0)
    assert.equal(doc.maxzoom, 2)
    assert.equal(doc.vector_layers, undefined)
    const tjHead = await call(`/webgis/tiles/${token}/tilejson.json`, { method: 'HEAD' })
    assert.equal(tjHead.status, 200)
    assert.equal(tjHead.bytes().byteLength, 0)
    assert.ok(Number(tjHead.headers['content-length']) > 0)
    const tjPost = await call(`/webgis/tiles/${token}/tilejson.json`, { method: 'POST' })
    assert.equal(tjPost.status, 405)
    assert.equal(tjPost.headers.allow, 'GET, HEAD, OPTIONS')
    const tjUnknown = await call(`/webgis/tiles/${'e'.repeat(32)}/tilejson.json`)
    assert.equal(tjUnknown.status, 404)
    assert.equal(tjUnknown.json().code, 'TILE_TOKEN_UNKNOWN')

    // 栅格归档不支持 /feature
    const notVec = await call(`/webgis/tiles/${token}/feature`, { method: 'POST', body: { z: 0, x: 0, y: 0 } })
    assert.equal(notVec.status, 400)
    assert.equal(notVec.json().code, 'TILE_NOT_VECTOR')

    // 吊销令牌后 404 TILE_TOKEN_UNKNOWN（含 tilejson / feature）
    assert.equal(releaseTileLayer({ id: 'tile_1', tile: { token } }), true)
    for (const p of [`/webgis/tiles/${token}/0/0/0.png`, `/webgis/tiles/${token}/tilejson.json`]) {
      const gone = await call(p)
      assert.equal(gone.status, 404)
      assert.equal(gone.json().code, 'TILE_TOKEN_UNKNOWN')
    }
    const featGone = await call(`/webgis/tiles/${token}/feature`, { method: 'POST', body: { z: 0, x: 0, y: 0 } })
    assert.equal(featGone.status, 404)
    assert.equal(featGone.json().code, 'TILE_TOKEN_UNKNOWN')
  } finally {
    await __resetTileArchivesForTests()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('handleTileAsset：矢量瓦片 .pbf/.mvt、TileJSON vector_layers、/feature 检索与损坏瓦片 404 / vector tiles, TileJSON, feature lookup, corrupt 404', async () => {
  await __resetTileArchivesForTests()
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-tile-routes-v-'))
  try {
    const file = makeMbtiles(join(dir, 'vec.mbtiles'), {
      metadata: {
        format: 'pbf',
        name: '矢量归档',
        json: JSON.stringify({ vector_layers: [{ id: 'roads', fields: ['name', 'class', 'lanes'], description: '道路' }, { id: 'poi', fields: ['name', 'open'] }] }),
      },
      tiles: [{ z: 0, x: 0, y: 0, data: gzipBytes(VECTOR_TILE) }],
    })
    const reg = await registerTileArchive({ provider: 'mbtiles', sourcePath: file, layerId: 'tile_v' })
    const token = reg.token

    const r = await call(`/webgis/tiles/${token}/0/0/0.pbf`)
    assert.equal(r.status, 200)
    assert.equal(r.headers['content-type'], 'application/x-protobuf')
    assert.deepEqual(r.bytes(), Buffer.from(VECTOR_TILE))
    // .mvt 同样接受
    const rmvt = await call(`/webgis/tiles/${token}/0/0/0.mvt`)
    assert.equal(rmvt.status, 200)
    assert.equal(rmvt.headers['content-type'], 'application/x-protobuf')
    // png 请求格式不符
    const mismatch = await call(`/webgis/tiles/${token}/0/0/0.png`)
    assert.equal(mismatch.status, 404)
    assert.equal(mismatch.json().code, 'TILE_FORMAT_MISMATCH')
    // 缺失矢量瓦片 → 204
    const missing = await call(`/webgis/tiles/${token}/1/1/1.pbf`)
    assert.equal(missing.status, 204)
    assert.equal(missing.bytes().byteLength, 0)

    // TileJSON 含 vector_layers（fields 映射为 String，geometry_type）
    const tj = (await call(`/webgis/tiles/${token}/tilejson.json`)).json()
    assert.equal(tj.tiles[0], `/webgis/tiles/${token}/{z}/{x}/{y}.pbf`)
    assert.ok(Array.isArray(tj.vector_layers))
    const roads = tj.vector_layers.find((v) => v.id === 'roads')
    assert.ok(roads)
    assert.equal(roads.description, '道路')
    assert.deepEqual(Object.keys(roads.fields).sort(), ['class', 'lanes', 'name'])
    assert.equal(roads.geometry_type, 'line')
    assert.equal(roads.fields.name, 'String')

    // /feature：全量检索
    const all = await call(`/webgis/tiles/${token}/feature`, { method: 'POST', body: { z: 0, x: 0, y: 0 } })
    assert.equal(all.status, 200)
    assert.equal(all.headers['access-control-allow-origin'], '*')
    assert.equal(all.headers['cache-control'], 'no-store')
    const allJson = all.json()
    assert.equal(allJson.ok, true)
    assert.equal(allJson.token, token)
    assert.equal(allJson.z, 0)
    assert.equal(allJson.features.length, 3)
    const cafe = allJson.features.find((f) => f.sourceLayer === 'poi')
    assert.equal(cafe.id, 10)
    assert.equal(cafe.geometryType, 'Point')
    assert.deepEqual(cafe.properties, { name: 'Cafe', open: true })
    assert.equal(cafe.geometry.type, 'Point')

    // sourceLayer 过滤
    const roadsOnly = (await call(`/webgis/tiles/${token}/feature`, { method: 'POST', body: { z: 0, x: 0, y: 0, sourceLayer: 'roads' } })).json()
    assert.equal(roadsOnly.features.length, 2)
    assert.ok(roadsOnly.features.every((f) => f.sourceLayer === 'roads'))

    // featureId 过滤（数字或字符串）
    const byId = (await call(`/webgis/tiles/${token}/feature`, { method: 'POST', body: { z: 0, x: 0, y: 0, featureId: 2 } })).json()
    assert.equal(byId.features.length, 1)
    assert.equal(byId.features[0].properties.name, '2nd Ave')
    const byIdStr = (await call(`/webgis/tiles/${token}/feature`, { method: 'POST', body: { z: 0, x: 0, y: 0, featureId: '10' } })).json()
    assert.equal(byIdStr.features.length, 1)
    assert.equal(byIdStr.features[0].properties.name, 'Cafe')

    // properties 过滤
    const byProp = (await call(`/webgis/tiles/${token}/feature`, { method: 'POST', body: { z: 0, x: 0, y: 0, properties: ['open'] } })).json()
    assert.equal(byProp.features.length, 1)
    assert.equal(byProp.features[0].properties.name, 'Cafe')

    // 坐标可来自 query string（空 body）
    const viaQuery = (await call(`/webgis/tiles/${token}/feature?z=0&x=0&y=0`, { method: 'POST' })).json()
    assert.equal(viaQuery.features.length, 3)

    // 缺失瓦片检索返回空数组
    const emptyTile = (await call(`/webgis/tiles/${token}/feature`, { method: 'POST', body: { z: 1, x: 0, y: 0 } })).json()
    assert.deepEqual(emptyTile.features, [])

    // 非法坐标 / 坏 JSON / 方法错误 / OPTIONS
    const badCoord = await call(`/webgis/tiles/${token}/feature`, { method: 'POST', body: { z: 1, x: 5, y: 0 } })
    assert.equal(badCoord.status, 400)
    assert.equal(badCoord.json().code, 'TILE_COORD_INVALID')
    const noCoord = await call(`/webgis/tiles/${token}/feature`, { method: 'POST', body: {} })
    assert.equal(noCoord.status, 400)
    const badJson = await call(`/webgis/tiles/${token}/feature`, { method: 'POST', body: '{oops' })
    assert.equal(badJson.status, 400)
    assert.equal(badJson.json().code, 'BAD_JSON')
    const getFeat = await call(`/webgis/tiles/${token}/feature`)
    assert.equal(getFeat.status, 405)
    assert.equal(getFeat.headers.allow, 'POST, OPTIONS')
    const optFeat = await call(`/webgis/tiles/${token}/feature`, { method: 'OPTIONS' })
    assert.equal(optFeat.status, 204)
    assert.equal(optFeat.headers['access-control-allow-methods'], 'POST, OPTIONS')

    // 坏瓦片：gzip 损坏 → 404 TILE_CORRUPT
    const corruptFile = makeMbtiles(join(dir, 'corrupt.mbtiles'), {
      metadata: { format: 'pbf' },
      tiles: [{ z: 0, x: 0, y: 0, data: new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff]) }],
    })
    const corruptReg = await registerTileArchive({ provider: 'mbtiles', sourcePath: corruptFile, layerId: 'tile_c' })
    const corrupt = await call(`/webgis/tiles/${corruptReg.token}/0/0/0.pbf`)
    assert.equal(corrupt.status, 404)
    assert.equal(corrupt.json().code, 'TILE_CORRUPT')
    const corruptFeat = await call(`/webgis/tiles/${corruptReg.token}/feature`, { method: 'POST', body: { z: 0, x: 0, y: 0 } })
    assert.equal(corruptFeat.status, 404)
    assert.equal(corruptFeat.json().code, 'TILE_CORRUPT')
  } finally {
    await __resetTileArchivesForTests()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('handleTileAsset：PMTiles 栅格经同一令牌路由提供 / PMTiles served through the same token route', async () => {
  await __resetTileArchivesForTests()
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-tile-routes-pm-'))
  try {
    const file = makePmtiles(join(dir, 'tiles.pmtiles'), {
      tileType: 3, // Jpeg
      tileCompression: 1,
      metadata: { name: 'pmtiles-jpg' },
      tiles: [{ z: 0, x: 0, y: 0, data: JPG_TILE }],
    })
    const reg = await registerTileArchive({ provider: 'pmtiles', sourcePath: file, layerId: 'tile_p' })
    assert.ok(reg.urlTemplate.endsWith('/{z}/{x}/{y}.jpg'))
    const ok = await call(`/webgis/tiles/${reg.token}/0/0/0.jpg`)
    assert.equal(ok.status, 200)
    assert.equal(ok.headers['content-type'], 'image/jpeg')
    assert.deepEqual(ok.bytes(), Buffer.from(JPG_TILE))
    // jpeg 扩展名也映射到同一归档格式 jpg
    const jpeg = await call(`/webgis/tiles/${reg.token}/0/0/0.jpeg`)
    assert.equal(jpeg.status, 200)
    // 缺失瓦片 204
    const miss = await call(`/webgis/tiles/${reg.token}/1/0/0.jpg`)
    assert.equal(miss.status, 204)
    // png 请求不匹配
    const mm = await call(`/webgis/tiles/${reg.token}/0/0/0.png`)
    assert.equal(mm.status, 404)
    assert.equal(mm.json().code, 'TILE_FORMAT_MISMATCH')
  } finally {
    await __resetTileArchivesForTests()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('信任围栏：isLoopbackHost / isTrustedLocalRequest（防 DNS rebinding 与跨站 CSRF） / trust fence helpers', () => {
  assert.equal(isLoopbackHost({ headers: { host: 'localhost:3000' } }), true)
  assert.equal(isLoopbackHost({ headers: { host: 'localhost' } }), true)
  assert.equal(isLoopbackHost({ headers: { host: '127.0.0.1:8080' } }), true)
  assert.equal(isLoopbackHost({ headers: { host: '127.8.9.10:1' } }), true)
  assert.equal(isLoopbackHost({ headers: { host: '[::1]:3000' } }), true)
  assert.equal(isLoopbackHost({ headers: { host: 'evil.com' } }), false)
  assert.equal(isLoopbackHost({ headers: { host: '127.0.0.1.evil.com' } }), false)
  assert.equal(isLoopbackHost({ headers: { host: 'localhost.evil.com' } }), false)
  assert.equal(isLoopbackHost({ headers: { host: '192.168.1.5:3000' } }), false)
  assert.equal(isLoopbackHost({ headers: {} }), false)
  assert.equal(isLoopbackHost({ headers: { host: 'http://localhost' } }), false)

  // 同源放行
  assert.equal(isTrustedLocalRequest({ headers: { host: 'localhost:3000' } }), true)
  assert.equal(isTrustedLocalRequest({ headers: { host: 'localhost:3000', origin: 'http://localhost:3000' } }), true)
  assert.equal(isTrustedLocalRequest({ headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' } }), true)
  // 跨源 / opaque Origin / cross-site 拒绝
  assert.equal(isTrustedLocalRequest({ headers: { host: 'localhost:3000', origin: 'http://localhost:9999' } }), false)
  assert.equal(isTrustedLocalRequest({ headers: { host: 'localhost:3000', origin: 'https://evil.com' } }), false)
  assert.equal(isTrustedLocalRequest({ headers: { host: 'localhost:3000', origin: 'null' } }), false)
  assert.equal(isTrustedLocalRequest({ headers: { host: 'localhost:3000', 'sec-fetch-site': 'cross-site' } }), false)
  assert.equal(isTrustedLocalRequest({ headers: { host: 'localhost:3000', origin: 'http://localhost:3000', 'sec-fetch-site': 'same-origin' } }), true)
  // 非回环 Host 拒绝（DNS rebinding）
  assert.equal(isTrustedLocalRequest({ headers: { host: 'evil.com', origin: 'http://evil.com' } }), false)
})

test('isTileTokenStaticRead：仅 GET/HEAD/OPTIONS 的瓦片静态读享特例，/feature POST 需完整同源围栏 / tile static-read classifier', () => {
  const tok = 'a'.repeat(32)
  assert.equal(isTileTokenStaticRead('GET', `/webgis/tiles/${tok}/0/0/0.png`), true)
  assert.equal(isTileTokenStaticRead('HEAD', `/webgis/tiles/${tok}/0/0/0.png`), true)
  assert.equal(isTileTokenStaticRead('OPTIONS', `/webgis/tiles/${tok}/0/0/0.png`), true)
  assert.equal(isTileTokenStaticRead('get', `/webgis/tiles/${tok}/0/0/0.png`), true)
  assert.equal(isTileTokenStaticRead('GET', `/webgis/tiles/${tok}/tilejson.json`), true)
  assert.equal(isTileTokenStaticRead('POST', `/webgis/tiles/${tok}/0/0/0.png`), false)
  assert.equal(isTileTokenStaticRead('POST', `/webgis/tiles/${tok}/feature`), false)
  assert.equal(isTileTokenStaticRead('GET', `/webgis/tiles/${tok}/feature`), false)
  assert.equal(isTileTokenStaticRead('GET', '/webgis/state'), false)
  assert.equal(isTileTokenStaticRead('GET', '/webgis/tiles3d/x'), false)
  // index.ts 信任围栏使用该分类器并保留 loopback Host 检查
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  assert.match(src, /isTileTokenStaticRead\(reqMethod, pathname\)/)
  assert.match(src, /if \(isTokenStaticRead\) \{\s*if \(!isLoopbackHost\(req\)\) \{\s*return void jsonError\(res, 403, 'forbidden'\)/)
})
