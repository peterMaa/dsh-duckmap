// V-0.2.3 新功能单测：iframe panes 分页与静态路由安全、Deck.gl Trips JSON 识别、Tile3DLayer 配置与校验。 / V-0.2.3 feature unit tests: iframe panes pagination & static route security, Deck.gl Trips JSON detection, and Tile3DLayer config & validation.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { computeIframePageSlice, iframePanesStore } from '../lib/client/html-panes-store.js'
import { resolveTokenStaticFile } from '../lib/html-panes.js'
import { tryParseDeckTripsJson } from '../lib/dataset-load.js'
import { isTileset3DJson } from '../lib/tile3d.js'
import { maskSecretKey, tile3dView } from '../lib/tile3d-config.js'
import { isWebgisRouteBlocked, setPluginEnabled } from '../lib/enabled.js'
import { isLoopbackHost } from '../lib/http-utils.js'

test('iframe panes：按页翻页（1-2 → 3-4）与单窗放大/页码钳制 / Pagination (1-2 -> 3-4), single-pane maximize, and page index clamping', () => {
  const panes = [1, 2, 3, 4, 5].map((n) => ({
    id: `p${n}`,
    title: `view-${n}.html`,
    origin: 'server',
    createdAt: n,
  }))

  // 默认 maxVisible=1：每页 1 个，共 5 页 / Default maxVisible=1: 1 per page, 5 pages total
  const p0 = computeIframePageSlice(panes, 0, 1, null)
  assert.equal(p0.totalPages, 5)
  assert.deepEqual(p0.visible.map((p) => p.id), ['p1'])

  // maxVisible=2：第 0 页 [p1, p2]，第 1 页 [p3, p4]，第 2 页 [p5] / maxVisible=2: page 0 [p1, p2], page 1 [p3, p4], page 2 [p5]
  const page0 = computeIframePageSlice(panes, 0, 2, null)
  assert.equal(page0.totalPages, 3)
  assert.deepEqual(page0.visible.map((p) => p.id), ['p1', 'p2'])
  assert.equal(page0.startIndex, 0)
  assert.equal(page0.endIndex, 1)

  const page1 = computeIframePageSlice(panes, 1, 2, null)
  assert.deepEqual(page1.visible.map((p) => p.id), ['p3', 'p4'])
  assert.equal(page1.startIndex, 2)
  assert.equal(page1.endIndex, 3)

  // 越界页码自动钳制到末页 / Out-of-range page index clamps to last page
  const clamped = computeIframePageSlice(panes, 99, 2, null)
  assert.equal(clamped.page, 2)
  assert.deepEqual(clamped.visible.map((p) => p.id), ['p5'])

  // 单窗放大只渲染该窗格 / Single-pane maximize renders only that pane
  const maxed = computeIframePageSlice(panes, 0, 3, 'p4')
  assert.deepEqual(maxed.visible.map((p) => p.id), ['p4'])
  assert.equal(maxed.startIndex, 3)
  assert.equal(maxed.endIndex, 3)
})

test('resolveTokenStaticFile：realpath 沙箱防 .. 路径穿越、空字节与符号链接逃逸 / realpath sandbox blocks .. path traversal, null bytes, and symlink escapes', async () => {
  const base = mkdtempSync(join(tmpdir(), 'duckmap-v023-'))
  const rootDir = join(base, 'sandbox')
  const outsideDir = join(base, 'outside')
  mkdirSync(join(rootDir, 'assets'), { recursive: true })
  mkdirSync(outsideDir, { recursive: true })

  const indexFile = join(rootDir, 'index.html')
  const nestedAsset = join(rootDir, 'assets', 'data.json')
  const secretFile = join(outsideDir, 'secret.txt')
  writeFileSync(indexFile, '<h1>ok</h1>')
  writeFileSync(nestedAsset, '{"a":1}')
  writeFileSync(secretFile, 'TOP_SECRET')
  symlinkSync(secretFile, join(rootDir, 'escape-link.txt'))

  try {
    const ok1 = await resolveTokenStaticFile(rootDir, 'index.html')
    assert.ok(ok1 && ok1.absPath.endsWith('index.html') && ok1.size > 0)

    const ok2 = await resolveTokenStaticFile(rootDir, 'assets/data.json')
    assert.ok(ok2 && ok2.absPath.endsWith('data.json') && ok2.size > 0)

    // 路径穿越被拒绝 / Path traversal rejected
    assert.equal(await resolveTokenStaticFile(rootDir, '../outside/secret.txt'), null)
    assert.equal(await resolveTokenStaticFile(rootDir, 'assets/../../outside/secret.txt'), null)
    // 空字节被拒绝 / Null byte rejected
    assert.equal(await resolveTokenStaticFile(rootDir, 'index.html\0.png'), null)
    // 符号链接逃逸到 rootDir 之外被拒绝 / Symlink escaping outside rootDir rejected
    assert.equal(await resolveTokenStaticFile(rootDir, 'escape-link.txt'), null)
    // 不存在的文件返回 null / Non-existent file returns null
    assert.equal(await resolveTokenStaticFile(rootDir, 'missing.js'), null)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('tryParseDeckTripsJson：识别 Deck.gl TripsLayer JSON 数组并转为带 _timestamps 的 GeoJSON / Detect Deck.gl TripsLayer JSON array and convert to GeoJSON with timestamps', () => {
  const sample = [
    {
      vendor: 0,
      path: [[-74.009, 40.713], [-74.005, 40.716], [-74.001, 40.720]],
      timestamps: [100, 120, 155],
    },
    {
      vendor: 1,
      path: [[-73.99, 40.73, 12], [-73.98, 40.74, 15]],
      timestamps: [110, 180],
    },
  ]
  const fc = tryParseDeckTripsJson(sample)
  assert.ok(fc)
  assert.equal(fc.type, 'FeatureCollection')
  assert.equal(fc.features.length, 2)
  assert.equal(fc.features[0].geometry.type, 'LineString')
  assert.deepEqual(fc.features[0].properties.timestamps, [100, 120, 155])
  assert.equal(fc.features[0].properties.vendor, 0)
  assert.deepEqual(fc.features[1].properties.timestamps, [110, 180])

  // 普通对象或无 timestamps 数组不应误判 / Plain objects or arrays without timestamps are not misclassified
  assert.equal(tryParseDeckTripsJson({ type: 'FeatureCollection', features: [] }), null)
  assert.equal(tryParseDeckTripsJson([{ name: 'a', value: 1 }]), null)
})

test('isTileset3DJson：准确区分 3D Tiles tileset.json 与普通 GeoJSON / Accurately distinguish 3D Tiles tileset.json from regular GeoJSON', () => {
  assert.equal(
    isTileset3DJson({
      asset: { version: '1.0' },
      geometricError: 500,
      root: { boundingVolume: { box: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1] } },
    }),
    true,
  )
  assert.equal(isTileset3DJson({ type: 'FeatureCollection', features: [] }), false)
  assert.equal(isTileset3DJson({ asset: { version: '1.0' } }), false)
  assert.equal(isTileset3DJson(null), false)
})

test('Tile3D 密钥掩码与路由白名单/回环校验 / Tile3D secret key masking, route allowlist, and loopback host check', () => {
  assert.equal(maskSecretKey(''), '')
  assert.equal(maskSecretKey('short'), '****')
  assert.equal(maskSecretKey('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'), 'eyJh****VCJ9')

  const view = tile3dView({
    cesiumIonToken: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    googleMapsApiKey: 'AIzaSyTestKey1234567890',
  })
  assert.equal(view.cesiumIonTokenSet, true)
  assert.equal(view.cesiumIonTokenMask, 'eyJh****VCJ9')
  assert.equal(view.googleMapsApiKeySet, true)
  assert.equal(view.googleMapsApiKeyMask, 'AIza****7890')

  // 停用态白名单包含 3D Tiles 配置与懒加载资产 / Disabled-state allowlist includes 3D Tiles config and lazy-loaded assets
  setPluginEnabled(false)
  try {
    assert.equal(isWebgisRouteBlocked('/webgis/tile3d-config'), false)
    assert.equal(isWebgisRouteBlocked('/webgis/tile3d.js'), false)
    assert.equal(isWebgisRouteBlocked('/webgis/draco_decoder.wasm'), false)
    assert.equal(isWebgisRouteBlocked('/webgis/draco_wasm_wrapper.js'), false)
    assert.equal(isWebgisRouteBlocked('/webgis/tile3d/add'), true)
  } finally {
    setPluginEnabled(true)
  }

  // loopback Host 校验 / Loopback Host validation
  assert.equal(isLoopbackHost({ headers: { host: '127.0.0.1:4321' } }), true)
  assert.equal(isLoopbackHost({ headers: { host: 'localhost:3000' } }), true)
  assert.equal(isLoopbackHost({ headers: { host: '[::1]:8080' } }), true)
  assert.equal(isLoopbackHost({ headers: { host: 'evil.example.com' } }), false)
})

test('iframe panes 客户端 store：dash 服务端窗格保留 sourcePath/sourceMtimeMs 与 mediaKind，不依赖 url 渲染 / dash server pane store fields', () => {
  iframePanesStore.resetForSessionSwitch()
  try {
    const pane = {
      id: 'pane_dash', title: '销售看板', url: '', mediaKind: 'dash',
      sourcePath: 'boards/sales.dash', sourceMtimeMs: 12345, createdAt: 10,
    }
    iframePanesStore.addOrFocusServerPane(pane, { panes: [pane], seq: 3, focus: true })
    const snap = iframePanesStore.getSnapshot()
    assert.equal(snap.panelOpen, true)
    assert.equal(snap.panes.length, 1)
    assert.equal(snap.panes[0].mediaKind, 'dash')
    assert.equal(snap.panes[0].url, '')
    assert.equal(snap.panes[0].sourcePath, 'boards/sales.dash')
    assert.equal(snap.panes[0].sourceMtimeMs, 12345)
    assert.equal(snap.panes[0].origin, 'server')

    // syncFromServer：缺少显式 mediaKind 时按 sourcePath 推断 dash，并保留 mtime
    iframePanesStore.resetForSessionSwitch()
    iframePanesStore.syncFromServer([
      { id: 'pane_d2', title: 'kpi', url: '', sourcePath: 'boards/kpi.dash', sourceMtimeMs: 77, createdAt: 11 },
    ], 4)
    const snap2 = iframePanesStore.getSnapshot()
    assert.equal(snap2.panes[0].mediaKind, 'dash')
    assert.equal(snap2.panes[0].sourcePath, 'boards/kpi.dash')
    assert.equal(snap2.panes[0].sourceMtimeMs, 77)
    assert.equal(snap2.panelOpen, true)

    // 翻页逻辑对 dash 窗格同样适用（仅按 id/顺序，不看 url）
    const slice = computeIframePageSlice(snap2.panes, 0, 1, null)
    assert.equal(slice.totalPages, 1)
    assert.equal(slice.visible[0].id, 'pane_d2')
  } finally {
    iframePanesStore.resetForSessionSwitch()
  }
})
