import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { strToU8, unzipSync, zipSync } from 'fflate'
import {
  applyRgisProjectToState,
  buildRgisBasemapMeta,
  buildSessionReferencePrompt,
  cameraToNavigate,
  isRgisFileName,
  isRgisZipBuffer,
  parseRgisProject,
  resolveSafeExternalPath,
  RGIS_SAFE_UNIT_RAMPS,
  sanitizeBasemapUrl,
  sanitizeTileUrl,
  saveRgisProjectToWorkspace,
  serializeRgisProject,
  shouldExportAsRgisPkg,
  toRgisRamp,
} from '../lib/rgis-project.js'
import { makeResultLayer } from '../lib/geo-processing.js'
import { inspectSource, loadSelectedLayers } from '../lib/formats/registry.js'
import { buildLayerFromLoadResult } from '../lib/format-layer-builder.js'
import {
  __resetTileArchivesForTests, getTileArchiveDebugState, getTileBytesByToken, hasTileArchiveToken,
} from '../lib/tiles/archive-manager.js'
import { gzipBytes, makeMbtiles, makeMvtTile } from './_fixtures.mjs'
import { emptyWebgisState } from '../lib/session-state.js'
import {
  isInternalDshDir,
  readSessionTitleSafe,
  resolveSessionWorkDir,
  resolveSessionWorkDirDetailed,
} from '../lib/host-workdir.js'

test('isRgisFileName：识别 .rgis / .rgisx / .rgispkg / Recognize .rgis, .rgisx, and .rgispkg extensions', () => {
  assert.equal(isRgisFileName('demo.rgis'), true)
  assert.equal(isRgisFileName('/tmp/old.RGISX'), true)
  assert.equal(isRgisFileName('https://example.com/pkg/a.rgispkg?dl=1'), true)
  assert.equal(isRgisFileName('data.geojson'), false)
})

test('parseRgisProject：解析 RustGIS Format 2（含 Graduated 断点 k→k-1、图层顺序反转、瓦片叠加与相机换算） / Parse RustGIS Format 2 (Graduated breaks k->k-1, layer order reversal, tile overlays, and camera conversion)', async () => {
  const sample = {
    format: 2,
    requires: ['classified-point-size', 'tile-resampling'],
    name: 'Earthquakes & Roads',
    active_map: 0,
    maps: [
      {
        name: 'Main Map',
        projection: 'WebMercator',
        camera: { center: { x: 12956470, y: 4852031 }, res: 300, bearing: 0, pitch: 0 },
        tiles: [
          { name: 'Custom XYZ', kind: 'raster', url: 'https://tiles.example.com/{z}/{x}/{y}.png', visible: true },
        ],
        // RustGIS index 0 在最顶层：TopPoints 在上，BottomPoly 在下 / RustGIS index 0 is topmost: TopPoints above, BottomPoly below
        layers: [
          {
            id: 1,
            name: 'TopPoints',
            visible: true,
            dataset: {
              name: 'TopPoints',
              geometry_type: 'Point',
              fields: [
                { name: 'depth_km', ty: 'Integer', alias: null },
                { name: 'mag', ty: 'Double', alias: null },
              ],
              features: [
                { id: 1, geometry: { Point: { x: 116.4, y: 39.9 } }, attrs: [{ Int: 24 }, { Float: 7.1 }] },
                { id: 2, geometry: { Point: { x: 121.5, y: 31.2 } }, attrs: [{ Int: 180 }, { Float: 4.6 }] },
              ],
            },
            renderer: {
              Graduated: {
                field: 'depth_km',
                breaks: [24.0, 180.0],
                symbols: [
                  { fill: [255, 243, 214, 255], stroke: [255, 255, 255, 255], stroke_width: 1.0, size: 8.0, marker: 'Circle' },
                  { fill: [142, 27, 58, 255], stroke: [255, 255, 255, 255], stroke_width: 1.0, size: 8.0, marker: 'Circle' },
                ],
                ramp: 'Blues',
                method: 'NaturalBreaks',
                min: 24.0,
                classes: 2,
              },
            },
          },
          {
            id: 2,
            name: 'BottomPoly',
            visible: false,
            dataset: {
              name: 'BottomPoly',
              geometry_type: 'Polygon',
              fields: [{ name: 'cat', ty: 'Text', alias: null }],
              features: [
                {
                  id: 10,
                  geometry: {
                    Polygon: [[[{ x: 116, y: 39 }, { x: 117, y: 39 }, { x: 117, y: 40 }, { x: 116, y: 40 }]]],
                  },
                  attrs: [{ Text: 'Urban' }],
                },
              ],
            },
            renderer: {
              Unique: {
                field: 'cat',
                classes: [
                  ['Urban', { fill: [34, 197, 94, 180], stroke: [20, 83, 45, 255], stroke_width: 1.2, size: 0, marker: 'Circle' }],
                ],
                other: { fill: [156, 163, 175, 180], stroke: [100, 100, 100, 255], stroke_width: 1, size: 0, marker: 'Circle' },
                ramp: 'Set2',
              },
            },
          },
        ],
      },
    ],
  }

  const parsed = await parseRgisProject(JSON.stringify(sample))
  assert.equal(parsed.projectName, 'Earthquakes & Roads')
  assert.equal(parsed.layers.length, 2)
  // DSH-DuckMap 数组末尾在最顶层 → BottomPoly 在前，TopPoints 在后 / DSH-DuckMap array tail is topmost -> BottomPoly first, TopPoints last
  assert.equal(parsed.layers[0].name, 'BottomPoly')
  assert.equal(parsed.layers[0].visible, false)
  assert.equal(parsed.layers[0].thematic?.method, 'category')
  assert.deepEqual(parsed.layers[0].thematic?.categories, ['Urban'])
  assert.equal(parsed.layers[0].thematic?.colors[0], '#22c55e')
  // 多边形首尾自动闭合 / Polygon ring auto-closes start and end vertices
  const ring = parsed.layers[0].geojson.features[0].geometry.coordinates[0]
  assert.deepEqual(ring[0], ring[ring.length - 1])

  assert.equal(parsed.layers[1].name, 'TopPoints')
  assert.equal(parsed.layers[1].visible, true)
  assert.equal(parsed.layers[1].pointRadius, 4)
  assert.equal(parsed.layers[1].thematic?.method, 'jenks')
  // RustGIS k=2 上界 → DSH-DuckMap k-1=1 分界点 / RustGIS k=2 upper bounds -> DSH-DuckMap k-1=1 inner break
  assert.deepEqual(parsed.layers[1].thematic?.breaks, [24])
  assert.deepEqual(parsed.layers[1].thematic?.colors, ['#fff3d6', '#8e1b3a'])
  assert.equal(parsed.layers[1].geojson.features[0].properties.depth_km, 24)
  assert.equal(parsed.layers[1].geojson.features[0].properties.mag, 7.1)

  assert.equal(parsed.overlayServices.length, 1)
  assert.equal(parsed.overlayServices[0].url, 'https://tiles.example.com/{z}/{x}/{y}.png')

  assert.ok(parsed.navigate)
  assert.ok(Math.abs(parsed.navigate.lng - 116.39) < 0.05)
  assert.ok(Math.abs(parsed.navigate.lat - 39.9) < 0.05)
})

test('serializeRgisProject → parseRgisProject：多图层、混合几何拆分、分级设色与顺序往返无损 / Lossless round-trip for multi-layer, mixed-geometry split, choropleth, and layer order', async () => {
  const st = emptyWebgisState()
  const baseLayer = makeResultLayer({
    id: 'res_1',
    name: 'MixedLayer',
    source: 'import',
    color: '#ef4444',
    geojson: {
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', geometry: { type: 'Point', coordinates: [116.3, 39.9] }, properties: { score: 10, label: 'A' } },
        {
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: [[116.3, 39.9], [116.5, 39.95]] },
          properties: { score: 80, label: 'B' },
        },
      ],
    },
  })
  // 模拟含无几何属性行的图层（makeResultLayer 默认清洗空几何，这里直接追加以覆盖 tables 导出分支） / Simulate layer with null-geometry attribute row (appended directly to cover tables export branch)
  baseLayer.geojson.features.push({ type: 'Feature', geometry: null, properties: { score: 0, label: 'NoGeom' } })
  const topLayer = makeResultLayer({
    id: 'res_2',
    name: 'ChoroplethPoints',
    source: 'import',
    color: '#3b82f6',
    geojson: {
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', geometry: { type: 'Point', coordinates: [120.1, 30.2] }, properties: { gdp: 100 } },
        { type: 'Feature', geometry: { type: 'Point', coordinates: [120.2, 30.3] }, properties: { gdp: 500 } },
        { type: 'Feature', geometry: { type: 'Point', coordinates: [120.3, 30.4] }, properties: { gdp: 900 } },
      ],
    },
  })
  topLayer.thematic = {
    field: 'gdp',
    method: 'quantile',
    breaks: [200, 600],
    colors: ['#eff3ff', '#6baed6', '#08519c'],
    missing: 0,
    ramp: 'blues',
  }
  st.layers = [baseLayer, topLayer]

  const exported = await serializeRgisProject(st, {
    projectName: 'RoundTrip Demo',
    format: 'auto',
    overlayServices: [
      { id: 'svc-1', name: 'Secret Tile', kind: 'xyz', url: 'https://user:pass@tiles.example.com/{z}/{x}/{y}.png?tk=SECRET123&layer=vec', visible: true },
    ],
  })
  assert.equal(exported.format, 'rgis')
  assert.equal(exported.layerCount, 3) // ChoroplethPoints + MixedLayer(点) + MixedLayer(线) / ChoroplethPoints + MixedLayer(Point) + MixedLayer(Line)
  assert.equal(exported.tableCount, 1) // 无几何行写入 tables / Null-geometry rows exported to tables
  // 密钥已脱敏 / Secret tokens redacted
  assert.ok(!exported.rgisJson.includes('SECRET123'))
  assert.ok(!exported.rgisJson.includes('user:pass'))
  assert.ok(exported.rgisJson.includes('layer=vec'))

  const reimported = await parseRgisProject(exported.rgisJson)
  assert.equal(reimported.layers.length, 3)
  assert.equal(reimported.layers[reimported.layers.length - 1].name, 'ChoroplethPoints')
  assert.deepEqual(reimported.layers[reimported.layers.length - 1].thematic?.breaks, [200, 600])
  assert.deepEqual(reimported.layers[reimported.layers.length - 1].thematic?.colors, ['#eff3ff', '#6baed6', '#08519c'])
  assert.equal(reimported.tableCount, 1)
})

test('selectable / showLegend / zoomRange 通过 .rgis 序列化→解析→应用往返无损 / Lossless .rgis serialize -> parse -> apply round-trip for selectable, showLegend, and zoomRange', async () => {
  const st = emptyWebgisState()
  const layer = makeResultLayer({
    id: 'res_props',
    name: '属性往返层',
    source: 'import',
    color: '#3b82f6',
    geojson: {
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', geometry: { type: 'Point', coordinates: [116.3, 39.9] }, properties: { name: 'A' } },
        { type: 'Feature', geometry: { type: 'Point', coordinates: [121.4, 31.2] }, properties: { name: 'B' } },
      ],
    },
  })
  layer.selectable = false
  layer.showLegend = false
  layer.zoomRange = { min: 5, max: 15 }
  layer.where = "pop > 1000"
  layer.reload = { kind: 'db', sourceId: 'pg_main', table: 'public.cities', geometryColumn: 'geom', sridOverride: 4326 }
  layer.opacity = 0.5
  st.layers = [layer]

  // 序列化 / Serialize
  const exported = await serializeRgisProject(st, { projectName: 'Props RoundTrip', format: 'auto' })
  assert.equal(exported.format, 'rgis')

  // 解析回来 / Parse back
  const reimported = await parseRgisProject(exported.rgisJson)
  assert.equal(reimported.layers.length, 1)
  const parsed = reimported.layers[0]
  assert.equal(parsed.selectable, false)
  assert.equal(parsed.showLegend, false)
  assert.deepEqual(parsed.zoomRange, { min: 5, max: 15 })
  assert.equal(parsed.where, 'pop > 1000')
  assert.deepEqual(parsed.reload, { kind: 'db', sourceId: 'pg_main', table: 'public.cities', geometryColumn: 'geom', sridOverride: 4326 })
  assert.equal(parsed.opacity, 0.5)

  // 应用到 state，验证 GisLayer 字段 / Apply to state and verify GisLayer fields
  const st2 = emptyWebgisState()
  await applyRgisProjectToState(reimported, st2, 'sess_test', 'replace', {
    seqs: { importSeq: 0, navigateSeq: 0, basemapSeq: 0 },
  })
  assert.equal(st2.layers.length, 1)
  const applied = st2.layers[0]
  assert.equal(applied.selectable, false)
  assert.equal(applied.showLegend, false)
  assert.deepEqual(applied.zoomRange, { min: 5, max: 15 })
  assert.equal(applied.where, 'pop > 1000')
  assert.deepEqual(applied.reload, { kind: 'db', sourceId: 'pg_main', table: 'public.cities', geometryColumn: 'geom', sridOverride: 4326 })
  assert.equal(applied.opacity, 0.5)

  // 验证 JSON 中包含 DuckMap 扩展字段 / Verify DuckMap extension fields exist in JSON
  assert.ok(exported.rgisJson.includes('dsh_show_legend'))
  assert.ok(exported.rgisJson.includes('dsh_zoom_range'))
  assert.ok(exported.rgisJson.includes('dsh_where'))
  // 重载来源写入工程：只有数据源编号和表名等定位信息，不含连接地址与账号密码 / Reload descriptor written to project: only locator metadata (sourceId, table, etc.), never host/credentials
  assert.ok(exported.rgisJson.includes('dsh_reload'))
  const findReload = (node) => {
    if (!node || typeof node !== 'object') return undefined
    if (node.dsh_reload && typeof node.dsh_reload === 'object') return node.dsh_reload
    for (const value of Object.values(node)) {
      const hit = findReload(Array.isArray(value) ? Object.fromEntries(value.map((v, i) => [i, v])) : value)
      if (hit) return hit
    }
    return undefined
  }
  const writtenReload = findReload(JSON.parse(exported.rgisJson))
  assert.ok(writtenReload, '工程文件里应有 dsh_reload')
  assert.deepEqual(Object.keys(writtenReload).sort(), ['geometryColumn', 'kind', 'sourceId', 'sridOverride', 'table'])
  assert.equal(writtenReload.sourceId, 'pg_main')
  assert.ok(exported.rgisJson.includes('pop > 1000'))
  assert.ok(exported.rgisJson.includes('dsh_opacity'))
})

test('矢量层不透明度：缺省 1 不写入 .rgis；越界值在解析时钳制到 0.05~1 / Vector layer opacity: default 1 omitted from .rgis; out-of-range values clamped to 0.05..1 on parse', async () => {
  const mk = (id) => makeResultLayer({
    id,
    name: id,
    source: 'import',
    color: '#3b82f6',
    geojson: {
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [116.3, 39.9] }, properties: { name: 'A' } }],
    },
  })
  const st = emptyWebgisState()
  st.layers = [mk('opaque')]
  const exported = await serializeRgisProject(st, { projectName: 'Opacity', format: 'auto' })
  assert.equal(exported.rgisJson.includes('dsh_opacity'), false)

  // 手写越界与非法值，验证解析侧钳制 / 忽略 / Manually inject out-of-range and invalid values to verify clamping/ignoring on parse
  const json = JSON.parse(exported.rgisJson)
  const layer0 = json.maps[0].layers[0]
  const withOutOfRange = JSON.parse(JSON.stringify(json))
  withOutOfRange.maps[0].layers[0] = { ...layer0, dsh_opacity: 7 }
  assert.equal((await parseRgisProject(JSON.stringify(withOutOfRange))).layers[0].opacity, 1)
  const withBadType = JSON.parse(JSON.stringify(json))
  withBadType.maps[0].layers[0] = { ...layer0, dsh_opacity: '50%' }
  assert.equal((await parseRgisProject(JSON.stringify(withBadType))).layers[0].opacity, undefined)
})

test('自动打包决策（shouldExportAsRgisPkg）与 .rgispkg ZIP 往返 / Auto-packaging decision (shouldExportAsRgisPkg) and .rgispkg ZIP round-trip', async () => {
  const normal = makeResultLayer({
    id: 'l1',
    name: 'Small',
    source: 'import',
    geojson: { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [116, 39] }, properties: {} }] },
  })
  assert.equal(shouldExportAsRgisPkg([normal]), false)

  const bigUnmaterialized = {
    ...normal,
    id: 'big_1',
    name: 'BigLayer',
    materialized: false,
    totalCount: 150_000,
  }
  assert.equal(shouldExportAsRgisPkg([normal, bigUnmaterialized]), true)

  // 手动构造含外部 CSV 的 .rgispkg ZIP 包并解析 / Manually build and parse a .rgispkg ZIP containing an external CSV
  const pkgProject = {
    format: 2,
    name: 'Zip Pkg Test',
    active_map: 0,
    maps: [
      {
        name: 'Map',
        layers: [
          {
            id: 1,
            name: 'ExternalPoints',
            visible: true,
            dataset: { name: 'ExternalPoints', geometry_type: 'Point', fields: [], features: [], source: 'data/pts.csv' },
            renderer: { Single: { fill: [59, 130, 246, 255], stroke: [255, 255, 255, 255], stroke_width: 1, size: 10, marker: 'Circle' } },
            source: { path: 'data/pts.csv' },
          },
        ],
      },
    ],
  }
  const pkgBytes = zipSync({
    'demo.rgis': strToU8(JSON.stringify(pkgProject)),
    'data/pts.csv': strToU8('name,lon,lat\nP1,116.4,39.9\nP2,121.4,31.2\n'),
  })
  const parsed = await parseRgisProject(pkgBytes)
  assert.equal(parsed.layers.length, 1)
  assert.equal(parsed.layers[0].geojson.features.length, 2)

  // auto 模式下含 >10 万行未物化图层导出为 .rgispkg ZIP / In auto mode, layers with >100k unmaterialized rows export as .rgispkg ZIP
  const st = emptyWebgisState()
  st.layers = [bigUnmaterialized]
  const autoExp = await serializeRgisProject(st, { format: 'auto', projectName: 'AutoPkg' })
  assert.equal(autoExp.format, 'rgispkg')
  assert.ok(autoExp.pkgBytes)
  const files = unzipSync(autoExp.pkgBytes)
  assert.ok(Object.keys(files).some((k) => k.endsWith('.rgis')))
})

test('兼容性与安全护栏：拒绝 format>2、未知 requires、../ 路径穿越及脱敏 URL / Compatibility and safety guards: reject format>2, unknown requires, ../ path traversal, and sanitize URLs', async () => {
  await assert.rejects(
    () => parseRgisProject(JSON.stringify({ format: 3, name: 'Future', maps: [], active_map: 0 })),
    /format 3/,
  )
  await assert.rejects(
    () => parseRgisProject(JSON.stringify({ format: 2, requires: ['future-quantum-cap'], name: 'FutureCap', maps: [], active_map: 0 })),
    /future-quantum-cap/,
  )
  assert.equal(resolveSafeExternalPath('/tmp/proj', '../secret.geojson'), null)
  assert.equal(resolveSafeExternalPath('/tmp/proj', '/etc/passwd'), null)
  assert.ok(resolveSafeExternalPath('/tmp/proj', 'data/ok.geojson')?.endsWith('/tmp/proj/data/ok.geojson'))
  assert.equal(
    sanitizeTileUrl('https://a:b@example.com/{z}/{x}/{y}.png?tk=123&key=abc&style=8'),
    'https://example.com/{z}/{x}/{y}.png?style=8',
  )
  assert.equal(cameraToNavigate(null), null)
})

test('applyRgisProjectToState：merge（追加到当前地图）与 replace（清空并重新打开）语义校验 / Verify merge (append to current map) and replace (clear and reopen) semantics', async () => {
  const st = emptyWebgisState()
  const existing = makeResultLayer({
    id: 'old_1',
    name: 'ExistingLayer',
    source: 'import',
    geojson: { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [104, 35] }, properties: {} }] },
  })
  st.layers = [existing]

  const dir = mkdtempSync(join(tmpdir(), 'dsh-duckmap-rgis-test-'))
  try {
    writeFileSync(join(dir, 'extra.geojson'), JSON.stringify({
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [113.2, 23.1] }, properties: { city: '广州' } }],
    }))
    const parsed = await parseRgisProject(
      JSON.stringify({
        format: 2,
        name: 'LocalRel',
        active_map: 0,
        maps: [{
          name: 'Map',
          layers: [{
            id: 1,
            name: 'GZ',
            visible: true,
            dataset: { name: 'GZ', geometry_type: 'Point', fields: [], features: [], source: 'extra.geojson' },
            renderer: { Single: { fill: [255, 0, 0, 255], stroke: [255, 255, 255, 255], stroke_width: 1, size: 10, marker: 'Circle' } },
          }],
        }],
      }),
      { baseDir: dir },
    )

    const dropped = []
    const deps = {
      seqs: { importSeq: 0, navigateSeq: 0 },
      dropLayerResources: (l) => dropped.push(l.id),
    }

    // 1) merge：保留旧图层并追加新图层 / 1) merge: retain existing layers and append new ones
    const resMerge = await applyRgisProjectToState(parsed, st, 'sess-1', 'merge', deps)
    assert.equal(resMerge.mode, 'merge')
    assert.equal(dropped.length, 0)
    assert.equal(st.layers.length, 2)
    assert.equal(st.layers[0].id, 'old_1')
    assert.equal(st.layers[1].name, 'GZ')

    // 2) replace：释放旧图层资源并重新打开 / 2) replace: release old layer resources and reopen
    const resReplace = await applyRgisProjectToState(parsed, st, 'sess-1', 'replace', deps)
    assert.equal(resReplace.mode, 'replace')
    assert.equal(dropped.length, 2)
    assert.equal(st.layers.length, 1)
    assert.equal(st.layers[0].name, 'GZ')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})


test('工程元数据：保存时间与会话来源往返，并生成「引用原会话」提示 / Project metadata: savedAt and session origin round-trip, generating reference prompt for cross-session import', async () => {
  const now = new Date('2026-12-03T04:00:00.000Z')
  const exported = await serializeRgisProject(emptyWebgisState(), {
    projectName: 'Meta', format: 'rgis', now,
    session: { id: 'session-abc', name: '浦东分析' },
  })
  const doc = JSON.parse(exported.rgisJson)
  assert.equal(doc.metadata.dsh.savedAt, now.toISOString())
  assert.equal(doc.metadata.dsh.sessionId, 'session-abc')
  assert.equal(doc.metadata.dsh.sessionName, '浦东分析')

  const parsed = await parseRgisProject(exported.rgisJson)
  assert.equal(parsed.dsh?.sessionId, 'session-abc')
  assert.equal(parsed.dsh?.sessionName, '浦东分析')
  // 同会话导入不提示 / Same-session import produces no prompt
  assert.equal(buildSessionReferencePrompt(parsed.dsh, 'session-abc', 1), null)
  // 跨会话导入生成规范引用 / Cross-session import generates formatted session reference prompt
  const prompt = buildSessionReferencePrompt(parsed.dsh, 'session-other', 7)
  assert.equal(prompt?.seq, 7)
  assert.match(prompt.text, /浦东分析/)
  assert.match(prompt.text, /dsh-session:[A-Za-z0-9_-]+/)
  assert.match(prompt.text, /原会话参考背景和地图数据已加载/)
})

test('visualStyle 与 .rgis 双向联动：无损还原预设/色板 + 兼容标准 RustGIS transparency/labels / Two-way visualStyle <-> .rgis sync: lossless preset/palette round-trip + standard RustGIS transparency/labels compatibility', async () => {
  const poly = makeResultLayer({
    id: 'poly_style',
    name: '行政区划',
    source: 'import',
    geojson: {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { 名称: '银川市' },
          geometry: {
            type: 'Polygon',
            coordinates: [[[106.1, 38.4], [106.4, 38.4], [106.4, 38.6], [106.1, 38.6], [106.1, 38.4]]],
          },
        },
      ],
    },
  })
  poly.visualStyle = {
    presetId: 'cyber-neon',
    palette: ['#f472b6', '#38bdf8', '#fde047', '#c084fc'],
    showBorder: true,
    showLabels: true,
    labelSize: 'lg',
    labelField: '名称',
    fillOpacity: 0.26,
    strokeWidth: 1.75,
    strokeColor: '#ec4899',
    fillColor: '#f472b6',
    labelColor: '#f8fafc',
    labelHaloColor: '#0f172a',
  }

  const exported = await serializeRgisProject({ layers: [poly], navigate: null }, { format: 'rgis' })
  const doc = JSON.parse(exported.rgisJson)
  const rl = doc.maps[0].layers[0]
  assert.equal(rl.transparency, 74)
  assert.equal(rl.labels.enabled, true)
  assert.equal(rl.labels.field, '名称')
  assert.equal(rl.labels.size, 16)
  assert.equal(rl.labels.halo, true)
  assert.equal(rl.labels.bold, false)
  assert.equal(rl.labels.placement, 'Auto')
  assert.equal(rl.labels.min_scale, null)
  assert.equal(rl.labels.max_scale, null)
  assert.equal(rl.renderer.Single.stroke_width, 1.75)

  // 1) DuckMap 双向无损还原（含 presetId 与 palette） / 1) Lossless DuckMap round-trip (including presetId and palette)
  const parsed = await parseRgisProject(exported.rgisJson)
  assert.equal(parsed.layers[0].visualStyle?.presetId, 'cyber-neon')
  assert.deepEqual(parsed.layers[0].visualStyle?.palette, ['#f472b6', '#38bdf8', '#fde047', '#c084fc'])
  assert.equal(parsed.layers[0].visualStyle?.showLabels, true)
  assert.equal(parsed.layers[0].visualStyle?.labelField, '名称')
  assert.equal(parsed.layers[0].visualStyle?.labelSize, 'lg')

  // 2) 剥离 dsh_style 模拟外部 RustGIS 桌面端保存的 .rgis：仍应从 transparency / labels / Single 还原样式 / 2) Strip dsh_style to simulate external RustGIS desktop .rgis: still reconstruct style from transparency, labels, and Single
  delete rl.dsh_style
  const parsedPlain = await parseRgisProject(JSON.stringify(doc))
  assert.equal(parsedPlain.layers[0].visualStyle?.presetId, 'custom')
  assert.equal(parsedPlain.layers[0].visualStyle?.fillOpacity, 0.26)
  assert.equal(parsedPlain.layers[0].visualStyle?.showLabels, true)
  assert.equal(parsedPlain.layers[0].visualStyle?.labelField, '名称')
  assert.equal(parsedPlain.layers[0].visualStyle?.labelSize, 'lg')
  assert.equal(parsedPlain.layers[0].visualStyle?.strokeColor, '#ec4899')
})

test('chartSymbol（叠加图表符号）与 .rgis 双向无损往返 / Lossless two-way round-trip for chartSymbol (overlay chart symbols) and .rgis', async () => {
  const poly = makeResultLayer({
    id: 'poly_chart',
    name: '调研区域',
    source: 'import',
    geojson: {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { 调研面积_万亩: 16, 调研产量_万吨: 60 },
          geometry: {
            type: 'Polygon',
            coordinates: [[[116, 35], [118, 35], [118, 37], [116, 37], [116, 35]]],
          },
        },
      ],
    },
  })
  poly.chartSymbol = {
    enabled: true,
    type: 'bar',
    fields: [
      { field: '调研面积_万亩', color: '#5b84d7' },
      { field: '调研产量_万吨', color: '#d97724' },
    ],
    sizeMode: 'sum',
    minSize: 18,
    maxSize: 48,
    fixedSize: 32,
    labelMode: 'value_percent',
    showBackground: true,
    backgroundColor: '#ffffff',
    outlineColor: '#475569',
    outlineWidth: 0.75,
  }
  const exported = await serializeRgisProject({ layers: [poly], navigate: null }, { format: 'rgis' })
  const parsed = await parseRgisProject(exported.rgisJson)
  assert.deepEqual(parsed.layers[0].chartSymbol, poly.chartSymbol)
})

test('toRgisRamp 与分级导出：所有色带均严格映射至 RustGIS 合法 ColorRamp 枚举，杜绝 unknown variant / toRgisRamp and graduated export: map all color ramps strictly to valid RustGIS ColorRamp enums without unknown variants', async () => {
  const allInputs = [
    'ylorrd', 'gnbu', 'ylgn', 'purples', 'bluered', 'greys', 'turbo', 'viridis',
    'blues', 'greens', 'oranges', 'reds', 'spectral', 'set2', 'custom', 'unknown-ramp', '',
  ]
  for (const r of allInputs) {
    const out = toRgisRamp(r)
    assert.ok(RGIS_SAFE_UNIT_RAMPS.has(out), `色带 ${r} 映射结果 ${out} 不在 RustGIS 合法枚举内`)
  }
  assert.equal(toRgisRamp('ylorrd'), 'Ember')
  assert.equal(toRgisRamp('gnbu'), 'Lagoon')
  assert.equal(toRgisRamp('ylgn'), 'Forest')
  assert.equal(toRgisRamp('purples'), 'Dusk')
  assert.equal(toRgisRamp('bluered'), 'Thermal')
  assert.equal(toRgisRamp('greys'), 'Greys')
  assert.equal(toRgisRamp('turbo'), 'Turbo')
  assert.equal(toRgisRamp('viridis'), 'Viridis')

  const poly = makeResultLayer({
    id: 'grad_ramp_check',
    name: '亩产分级',
    source: 'import',
    geojson: {
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', properties: { v: 1 }, geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] } },
        { type: 'Feature', properties: { v: 5 }, geometry: { type: 'Polygon', coordinates: [[[1, 0], [2, 0], [2, 1], [1, 1], [1, 0]]] } },
      ],
    },
  })
  poly.thematic = {
    field: 'v',
    method: 'jenks',
    breaks: [3],
    colors: ['#fef0d9', '#b30000'],
    missing: 0,
    ramp: 'ylorrd',
  }
  const exported = await serializeRgisProject({ layers: [poly], navigate: null }, { format: 'rgis' })
  const doc = JSON.parse(exported.rgisJson)
  assert.equal(doc.maps[0].layers[0].renderer.Graduated.ramp, 'Ember')
})

test('format=zip 便携压缩包：在 work/temp 下组装 data/ 与 .rgis、打包后自动清理、支持免解压与异地解压导入 / format=zip portable archive: stage data/ and .rgis under work/temp, auto-clean after zipping, and support direct or unpacked import', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-work-zip-'))
  const unpackDir = mkdtempSync(join(tmpdir(), 'dsh-unpack-zip-'))
  try {
    const poly = makeResultLayer({
      id: 'l_poly',
      name: '省份统计',
      source: 'import',
      geojson: {
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: { 名称: '山东省', 亩产: 3.5, 产量: 60 },
            geometry: { type: 'Polygon', coordinates: [[[116, 35], [118, 35], [118, 37], [116, 37], [116, 35]]] },
          },
          {
            type: 'Feature',
            properties: { 名称: '江苏省', 亩产: 2.8, 产量: 87 },
            geometry: { type: 'Polygon', coordinates: [[[118, 31], [120, 31], [120, 33], [118, 33], [118, 31]]] },
          },
        ],
      },
    })
    poly.thematic = {
      field: '亩产',
      method: 'jenks',
      breaks: [3.1],
      colors: ['#fef0d9', '#b30000'],
      missing: 0,
      ramp: 'ylorrd',
      min: 2.8,
      max: 3.5,
    }
    poly.visualStyle = {
      presetId: 'simple-line',
      showBorder: true,
      showLabels: true,
      labelSize: 'md',
      labelField: '名称',
      fillOpacity: 0.72,
      strokeWidth: 1.5,
      strokeColor: '#3b82f6',
      fillColor: '#60a5fa',
      labelColor: '#1e293b',
      labelHaloColor: '#ffffff',
    }
    poly.chartSymbol = {
      enabled: true,
      type: 'bar',
      fields: [{ field: '产量', color: '#5b84d7' }],
      sizeMode: 'sum',
      minSize: 18,
      maxSize: 48,
      fixedSize: 32,
      labelMode: 'value',
      showBackground: true,
      backgroundColor: '#ffffff',
      outlineColor: '#475569',
      outlineWidth: 0.75,
    }

    const pt = makeResultLayer({
      id: 'l_pt',
      name: '省份统计', // 故意重名，验证 data/ 下自动去重 / Intentional duplicate name to verify automatic deduplication under data/
      source: 'draw',
      geojson: {
        type: 'FeatureCollection',
        features: [
          { type: 'Feature', properties: { name: '测点A' }, geometry: { type: 'Point', coordinates: [117, 36] } },
        ],
      },
    })

    const exported = await serializeRgisProject(
      { layers: [poly, pt], navigate: null },
      { format: 'zip', projectName: '华东分析', workDir },
    )
    assert.equal(exported.format, 'zip')
    assert.ok(exported.pkgBytes && exported.pkgBytes.byteLength > 0)
    // work/temp 临时组装目录已自动清理，无残留 / Temporary staging directory work/temp is auto-cleaned without residue
    assert.equal(existsSync(join(workDir, 'temp')), false)

    // 区分工程 .zip 与普通 Shapefile .zip / Distinguish project .zip from plain Shapefile .zip
    assert.equal(isRgisZipBuffer(exported.pkgBytes), true)
    const fakeShpZip = zipSync({ 'roads.shp': strToU8('shp'), 'roads.dbf': strToU8('dbf') })
    assert.equal(isRgisZipBuffer(fakeShpZip), false)

    // 校验压缩包目录结构：含 .rgis + data/*.geojson（重名已去重） / Verify archive layout: contains .rgis + data/*.geojson (duplicate names deduplicated)
    const entries = unzipSync(exported.pkgBytes)
    const keys = Object.keys(entries).sort()
    assert.ok(keys.includes('华东分析.rgis'))
    const dataKeys = keys.filter((k) => k.startsWith('data/') && k.endsWith('.geojson'))
    assert.equal(dataKeys.length, 2)

    // 校验 .rgis 内容严格对齐 RustGIS 桌面端规范（dataset.source 相对路径 + 内嵌要素 + 合法 ColorRamp/labels） / Verify .rgis conforms strictly to RustGIS desktop spec (relative dataset.source + embedded features + valid ColorRamp/labels)
    const doc = JSON.parse(exported.rgisJson)
    const rgisPoly = doc.maps[0].layers.find((l) => l.dataset.geometry_type === 'Polygon')
    assert.ok(rgisPoly)
    assert.match(rgisPoly.dataset.source, /^data\/.*\.geojson$/)
    assert.equal(rgisPoly.dataset.features.length, 2)
    assert.equal(rgisPoly.source, undefined)
    assert.equal(rgisPoly.renderer.Graduated.ramp, 'Ember')
    assert.equal(rgisPoly.labels.halo, true)

    // 路径 1：免解压直接打开 .zip / Path 1: open .zip directly without extracting
    const direct = await parseRgisProject(exported.pkgBytes)
    assert.equal(direct.layers.length, 2)
    assert.equal(direct.layers[0].thematic?.field, '亩产')
    assert.equal(direct.layers[0].chartSymbol?.type, 'bar')
    assert.equal(direct.layers[0].visualStyle?.labelField, '名称')

    // 路径 2：解压到另一工作空间目录后读取（并验证清空 features 后仍能沿 data/ 相对路径还原） / Path 2: unpack into another directory and load (verifying restoration via relative data/ path when embedded features are cleared)
    mkdirSync(join(unpackDir, 'data'), { recursive: true })
    for (const [k, v] of Object.entries(entries)) {
      writeFileSync(join(unpackDir, k), v)
    }
    const strippedDoc = JSON.parse(exported.rgisJson)
    for (const l of strippedDoc.maps[0].layers) l.dataset.features = []
    const unpacked = await parseRgisProject(JSON.stringify(strippedDoc), { baseDir: unpackDir })
    assert.equal(unpacked.layers.length, 2)
    assert.equal(unpacked.layers[0].geojson.features.length, 2)
    assert.equal(unpacked.layers[1].geojson.features.length, 1)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(unpackDir, { recursive: true, force: true })
  }
})

test('saveRgisProjectToWorkspace：生成 {项目名}_duckmap 单文件夹并支持覆盖清理旧 data/ 文件与完整还原 / Create {name}_duckmap folder, clean orphaned data/ files on overwrite, and restore completely', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-ws-save-'))
  try {
    const poly = makeResultLayer({
      id: 'ws_poly',
      name: '宁夏县区',
      source: 'import',
      geojson: {
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: { 名称: '银川市', 人口: 280 },
            geometry: { type: 'Polygon', coordinates: [[[106, 38], [107, 38], [107, 39], [106, 39], [106, 38]]] },
          },
        ],
      },
    })
    poly.visualStyle = {
      presetId: 'colorful-border',
      palette: ['#93c5fd', '#86efac', '#fde68a', '#f9a8d4'],
      showBorder: true,
      showLabels: true,
      labelSize: 'sm',
      labelField: '名称',
      fillOpacity: 0.28,
      strokeWidth: 1.75,
      strokeColor: '#3b82f6',
      fillColor: '#93c5fd',
      labelColor: '#1e293b',
      labelHaloColor: '#ffffff',
    }
    const stalePt = makeResultLayer({
      id: 'ws_pt_old',
      name: '旧站点',
      source: 'import',
      geojson: {
        type: 'FeatureCollection',
        features: [
          { type: 'Feature', properties: { 站名: 'A' }, geometry: { type: 'Point', coordinates: [106.2, 38.5] } },
        ],
      },
    })

    // 首次保存：包含 2 个图层 / Initial save: includes 2 layers
    const saved1 = await saveRgisProjectToWorkspace({ layers: [poly, stalePt], navigate: null }, workDir, {
      projectName: '宁夏调研',
    })
    assert.equal(saved1.projectDirName, '宁夏调研_duckmap')
    assert.equal(saved1.projectDir, join(workDir, '宁夏调研_duckmap'))
    assert.equal(saved1.rgisFileName, '宁夏调研.rgis')
    assert.equal(saved1.dataDirName, 'data')
    assert.equal(saved1.rgisPath, join(workDir, '宁夏调研_duckmap', '宁夏调研.rgis'))
    assert.equal(saved1.dataDir, join(workDir, '宁夏调研_duckmap', 'data'))
    assert.equal(existsSync(saved1.rgisPath), true)
    assert.equal(existsSync(join(saved1.projectDir, 'data/宁夏县区.geojson')), true)
    assert.equal(existsSync(join(saved1.projectDir, 'data/旧站点.geojson')), true)

    // 覆盖保存（删除了「旧站点」）：应清理旧 data/ 下已删图层的孤立文件 / Overwrite save (after removing "旧站点"): clean up orphaned file under data/
    const saved = await saveRgisProjectToWorkspace({ layers: [poly], navigate: null }, workDir, {
      projectName: '宁夏调研',
      basemap: { id: 'amap-img' },
    })
    assert.equal(saved.projectDirName, '宁夏调研_duckmap')
    assert.equal(saved.rgisFileName, '宁夏调研.rgis')
    assert.equal(saved.dataDirName, 'data')
    assert.equal(saved.dataFiles.length, 1)
    assert.equal(saved.dataFiles[0], 'data/宁夏县区.geojson')
    assert.equal(existsSync(join(saved.projectDir, 'data/宁夏县区.geojson')), true)
    assert.equal(existsSync(join(saved.projectDir, 'data/旧站点.geojson')), false)
    assert.equal(saved.message, '已保存「宁夏调研」至 ' + join(workDir, '宁夏调研_duckmap') + '（宁夏调研.rgis 及 data/，共 1 个图层）')

    // 名称含文件名不支持的字符：目录和文件名被清理，提示里仍写用户输入的名称并说明实际使用的名字 / Name with invalid filename chars: sanitize dir/file names while quoting user input and actual filename in message
    const savedOdd = await saveRgisProjectToWorkspace({ layers: [poly], navigate: null }, workDir, {
      projectName: '宁夏 调研.v2',
    })
    assert.equal(savedOdd.projectDirName, '宁夏_调研_v2_duckmap')
    assert.ok(savedOdd.message.startsWith('已保存「宁夏 调研.v2」至 '), `提示应写输入的名称：${savedOdd.message}`)
    assert.match(savedOdd.message, /目录和文件名使用「宁夏_调研_v2」/)
    await rmSync(savedOdd.projectDir, { recursive: true, force: true })
    const rgisText = readFileSync(saved.rgisPath, 'utf8')
    const doc = JSON.parse(rgisText)
    assert.equal(doc.maps[0].basemap, 'Paper')
    assert.equal(doc.maps[0].tiles, undefined)
    assert.equal(doc.metadata.dsh.basemap.id, 'amap-img')
    assert.equal(doc.maps[0].layers[0].dataset.source, 'data/宁夏县区.geojson')
    assert.equal(doc.maps[0].layers[0].dataset.features.length, 1)
    assert.equal(doc.maps[0].layers[0].labels.halo, true)

    // 模拟重开该单文件夹中的 .rgis（清空内嵌 features 验证 data/ 相对路径读取） / Simulate reopening .rgis from project folder (clear embedded features to verify relative data/ loading)
    doc.maps[0].layers[0].dataset.features = []
    const reloaded = await parseRgisProject(JSON.stringify(doc), { baseDir: saved.projectDir })
    assert.equal(reloaded.layers.length, 1)
    assert.equal(reloaded.layers[0].geojson.features.length, 1)
    assert.equal(reloaded.layers[0].visualStyle?.presetId, 'colorful-border')
    assert.equal(reloaded.layers[0].visualStyle?.labelField, '名称')
    assert.equal(reloaded.basemap?.id, 'amap-img')
    assert.equal(reloaded.basemap?.crs, 'GCJ02')
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('metadata.dsh.basemap 往返、脱敏（天地图保留 {tk}）、RustGIS Paper 兼容及 replace/merge 底图语义 / metadata.dsh.basemap round-trip, token redaction (preserving {tk} for Tianditu), RustGIS Paper compatibility, and replace/merge basemap semantics', async () => {
  // 1) 天地图底图：即使传入真实密钥，也绝不泄露，且保留 {tk} 占位模板 / 1) Tianditu basemap: never leak real key and preserve {tk} placeholder template
  assert.equal(
    sanitizeBasemapUrl('https://t0.tianditu.gov.cn/DataServer?T=vec_w&x={x}&y={y}&l={z}&tk=REAL_SECRET_TK_999'),
    'https://t0.tianditu.gov.cn/DataServer?T=vec_w&x={x}&y={y}&l={z}&tk={tk}',
  )
  const stTdt = emptyWebgisState()
  stTdt.basemap = {
    seq: 1,
    id: 'tianditu-vec',
    name: '天地图',
    kind: 'raster',
    url: 'https://t0.tianditu.gov.cn/DataServer?T=vec_w&x={x}&y={y}&l={z}&tk=LEAKED_KEY',
    labelUrl: 'https://t0.tianditu.gov.cn/DataServer?T=cva_w&x={x}&y={y}&l={z}&tk=LEAKED_KEY',
    crs: 'WGS84',
    tileSize: 256,
    source: 'client',
  }
  const expTdt = await serializeRgisProject(stTdt, { projectName: 'TdtProj', format: 'rgis' })
  assert.ok(!expTdt.rgisJson.includes('LEAKED_KEY'))
  const tdtDoc = JSON.parse(expTdt.rgisJson)
  assert.equal(tdtDoc.maps[0].basemap, 'Paper')
  assert.equal(tdtDoc.maps[0].tiles, undefined)
  assert.equal(tdtDoc.metadata.dsh.basemap.id, 'tianditu-vec')
  assert.ok(tdtDoc.metadata.dsh.basemap.url.includes('tk={tk}'))
  assert.ok(tdtDoc.metadata.dsh.basemap.labelUrl.includes('tk={tk}'))

  const parsedTdt = await parseRgisProject(expTdt.rgisJson)
  assert.equal(parsedTdt.basemap?.id, 'tianditu-vec')
  assert.equal(parsedTdt.basemap?.crs, 'WGS84')

  // 2) 自定义 default baseTileUrl（带 Basic Auth 与私有 key）：脱敏且自动识别 WGS84 / 2) Custom default baseTileUrl (with Basic Auth and private key): redact secrets and detect WGS84
  const customMeta = buildRgisBasemapMeta(
    { id: 'default' },
    'https://u:p@tiles.mycorp.local/{z}/{x}/{y}.png?apikey=TOPSECRET&v=2',
  )
  assert.equal(customMeta?.id, 'default')
  assert.equal(customMeta?.crs, 'WGS84')
  assert.ok(!customMeta?.url?.includes('TOPSECRET'))
  assert.ok(!customMeta?.url?.includes('u:p'))
  assert.ok(customMeta?.url?.includes('v=2'))

  // 3) OSM Liberty 矢量样式底图往返 / 3) OSM Liberty vector style basemap round-trip
  const expOsm = await serializeRgisProject(emptyWebgisState(), {
    projectName: 'OsmProj',
    format: 'rgis',
    basemap: { id: 'openfreemap-liberty' },
  })
  const parsedOsm = await parseRgisProject(expOsm.rgisJson)
  assert.equal(parsedOsm.basemap?.id, 'openfreemap-liberty')
  assert.equal(parsedOsm.basemap?.kind, 'style')
  assert.equal(parsedOsm.basemap?.crs, 'WGS84')

  // 4) applyRgisProjectToState：merge 保留当前底图，replace 恢复工程底图并递增 seq / 4) applyRgisProjectToState: merge keeps current basemap; replace restores project basemap and bumps seq
  const targetState = emptyWebgisState()
  targetState.basemap = { seq: 5, id: 'esri-imagery', kind: 'raster', crs: 'WGS84', source: 'client' }
  const deps = { seqs: { importSeq: 0, navigateSeq: 0, basemapSeq: 2 }, dropLayerResources: () => {} }

  const resMerge = await applyRgisProjectToState(parsedOsm, targetState, 's-1', 'merge', deps)
  assert.equal(resMerge.basemap, undefined)
  assert.equal(targetState.basemap?.id, 'esri-imagery')
  assert.equal(targetState.basemap?.seq, 5)

  const resReplace = await applyRgisProjectToState(parsedOsm, targetState, 's-1', 'replace', deps)
  assert.equal(resReplace.basemap?.id, 'openfreemap-liberty')
  assert.equal(targetState.basemap?.id, 'openfreemap-liberty')
  assert.equal(targetState.basemap?.source, 'project')
  assert.equal(targetState.basemap?.seq, 6)
  assert.equal(deps.seqs.basemapSeq, 6)
})

/** 构造模拟 Cordis 4.1 严格 inject 护栏的 Proxy ctx：直接读未声明服务属性即抛错，只能经 ctx.get(name) 读取。 / Build a Proxy ctx simulating Cordis 4.1 strict inject guard: direct undeclared service property access throws; must use ctx.get(name). */
function makeStrictCordisCtx(services) {
  const target = {
    logger: { info() {}, warn() {}, error() {} },
    get(name) {
      return services[name]
    },
  }
  return new Proxy(target, {
    get(t, prop, receiver) {
      if (prop in t || typeof prop === 'symbol') return Reflect.get(t, prop, receiver)
      throw new Error(`cannot get property "${String(prop)}" without inject`)
    },
  })
}

test('resolveSessionWorkDirDetailed + readSessionTitleSafe：工作区根目录优先、拒绝 DSH 内部目录且绝不回退 process.cwd() / Prioritize workspace root, reject internal DSH directories, and never fall back to process.cwd()', async () => {
  const dirWorkspace = mkdtempSync(join(tmpdir(), 'dsh-ws-root-'))
  const dirAgentSub = mkdtempSync(join(tmpdir(), 'dsh-agent-cd-sub-'))
  const dirSession = mkdtempSync(join(tmpdir(), 'dsh-session-cwd-'))
  const dirQueryHeader = mkdtempSync(join(tmpdir(), 'dsh-query-header-'))
  const dirQueryProj = mkdtempSync(join(tmpdir(), 'dsh-query-proj-'))
  const dirClientHint = mkdtempSync(join(tmpdir(), 'dsh-client-hint-'))
  const dirDefault = mkdtempSync(join(tmpdir(), 'dsh-default-cwd-'))
  const fakeInternalDir = join(tmpdir(), 'fake-home', '.dsh', 'sessions', 'sess-internal')
  try {
    // 0) 内部目录护栏校验 / 0) Internal DSH directory guard check
    assert.equal(isInternalDshDir(fakeInternalDir), true)
    assert.equal(isInternalDshDir(dirWorkspace), false)

    // 1) workspaceRegistry 优先于运行期 cd 后的 agents+workingDirectory.ensure / 1) workspaceRegistry takes priority over runtime-cd agents + workingDirectory.ensure
    const ctx1 = makeStrictCordisCtx({
      workspaceRegistry: { list: () => [{ path: dirWorkspace, sessionIds: ['s1'] }] },
      sessions: { get: (id) => (id === 's1' ? { header: { cwd: dirSession } } : undefined) },
      agents: { get: (id) => (id === 's1' ? { id } : undefined) },
      workingDirectory: { ensure: async () => dirAgentSub, defaultDirectory: dirDefault },
    })
    assert.throws(() => ctx1.agents, /without inject/)
    assert.deepEqual(await resolveSessionWorkDirDetailed(ctx1, 's1'), {
      dir: dirWorkspace,
      source: 'workspace-registry',
    })

    // 2) workspaceRegistry 未命中时，sessions.get(id).header.cwd 优先于 workingDirectory.ensure / 2) When workspaceRegistry misses, sessions.get(id).header.cwd takes priority over workingDirectory.ensure
    const ctx2 = makeStrictCordisCtx({
      agents: { get: (id) => (id === 's2' ? { id } : undefined) },
      sessions: { get: (id) => (id === 's2' ? { header: { cwd: dirSession } } : undefined) },
      workingDirectory: { ensure: async () => dirAgentSub, defaultDirectory: dirDefault },
      sessionQuery: { readTitle: async (id) => (id === 's2' ? { title: '北京专题分析' } : undefined) },
    })
    assert.deepEqual(await resolveSessionWorkDirDetailed(ctx2, 's2'), {
      dir: dirSession,
      source: 'session-header',
    })
    assert.equal(await readSessionTitleSafe(ctx2, 's2'), '北京专题分析')

    // 3) sessionQuery.observeSession(id)：优先 header.cwd（非 projection），且释放 observation / 3) sessionQuery.observeSession(id): prefer header.cwd over projection and dispose observation
    let disposed = false
    const ctx3 = makeStrictCordisCtx({
      sessionQuery: {
        observeSession: async (id) => (id === 's3'
          ? {
              header: { cwd: dirQueryHeader },
              projections: { values: { workingDirectory: dirQueryProj } },
              dispose: () => { disposed = true },
            }
          : undefined),
      },
    })
    assert.deepEqual(await resolveSessionWorkDirDetailed(ctx3, 's3'), {
      dir: dirQueryHeader,
      source: 'session-query-header',
    })
    assert.equal(disposed, true)

    // 4) 前 3 项未命中或指向 DSH 内部目录（~/.dsh/sessions/...）时，自动跳过并落到有效源 / 4) Skip when top 3 sources miss or point to internal DSH dir (~/.dsh/sessions/...) and fall back to valid source
    const ctx4 = makeStrictCordisCtx({
      sessions: { get: () => ({ header: { cwd: fakeInternalDir } }) },
      agents: { get: (id) => (id === 's4' ? { id } : undefined) },
      workingDirectory: { ensure: async () => dirAgentSub, defaultDirectory: dirDefault },
    })
    assert.deepEqual(await resolveSessionWorkDirDetailed(ctx4, 's4'), {
      dir: dirAgentSub,
      source: 'agent-workdir',
    })

    // 5) 客户端 cwd 提示（仅接受真实存在的绝对路径且非内部目录）；非法/内部提示回退到 defaultDirectory / 5) Client cwd hint (only existing non-internal absolute paths); invalid/internal hints fall back to defaultDirectory
    const ctx5 = makeStrictCordisCtx({
      workingDirectory: { defaultDirectory: dirDefault },
    })
    assert.deepEqual(await resolveSessionWorkDirDetailed(ctx5, 's5', dirClientHint), {
      dir: dirClientHint,
      source: 'client-cwd-hint',
    })
    assert.deepEqual(await resolveSessionWorkDirDetailed(ctx5, 's5', fakeInternalDir), {
      dir: dirDefault,
      source: 'default-directory',
    })
    assert.deepEqual(await resolveSessionWorkDirDetailed(ctx5, 's5', 'relative/path'), {
      dir: dirDefault,
      source: 'default-directory',
    })

    // 6) 全部未命中（且无有效默认目录）时返回 undefined，绝不静默返回 process.cwd() / 6) Return undefined when all sources miss (and defaultDirectory is invalid); never silently return process.cwd()
    const ctxEmpty = makeStrictCordisCtx({
      workingDirectory: { defaultDirectory: fakeInternalDir },
    })
    assert.equal(await resolveSessionWorkDirDetailed(ctxEmpty, 's-none'), undefined)
    assert.equal(await resolveSessionWorkDir(ctxEmpty, ''), undefined)

    // 7) 联合 saveRgisProjectToWorkspace 端到端验证：解析到会话工作区目录后创建 {项目名}_duckmap/ / 7) End-to-end check with saveRgisProjectToWorkspace: resolve session workDir and create {name}_duckmap/
    const resolvedWorkDir = await resolveSessionWorkDir(ctx2, 's2')
    const layer = makeResultLayer({
      id: 'ws_save_layer',
      name: '示例面图层',
      source: 'import',
      geojson: {
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: { 名称: '测试区块', 值: 42 },
            geometry: { type: 'Polygon', coordinates: [[[116, 39], [117, 39], [117, 40], [116, 40], [116, 39]]] },
          },
        ],
      },
    })
    const saved = await saveRgisProjectToWorkspace(
      { layers: [layer], navigate: null },
      resolvedWorkDir,
      { projectName: '北京测试项目', session: { id: 's2', name: await readSessionTitleSafe(ctx2, 's2') } },
    )
    assert.equal(saved.projectDirName, '北京测试项目_duckmap')
    assert.equal(saved.rgisFileName, '北京测试项目.rgis')
    assert.equal(saved.dataDirName, 'data')
    assert.equal(existsSync(join(dirSession, '北京测试项目_duckmap', '北京测试项目.rgis')), true)
    assert.equal(existsSync(join(dirSession, '北京测试项目_duckmap', 'data', '示例面图层.geojson')), true)
    const parsedBack = await parseRgisProject(readFileSync(saved.rgisPath, 'utf8'), { baseDir: saved.projectDir })
    assert.equal(parsedBack.layers.length, 1)
    assert.equal(parsedBack.dsh?.sessionName, '北京专题分析')
    assert.equal(parsedBack.basemap?.id, 'default')
  } finally {
    rmSync(dirWorkspace, { recursive: true, force: true })
    rmSync(dirAgentSub, { recursive: true, force: true })
    rmSync(dirSession, { recursive: true, force: true })
    rmSync(dirQueryHeader, { recursive: true, force: true })
    rmSync(dirQueryProj, { recursive: true, force: true })
    rmSync(dirClientHint, { recursive: true, force: true })
    rmSync(dirDefault, { recursive: true, force: true })
  }
})

// ======================= 本地离线瓦片图层 .rgis 持久化 / 重连 =======================

test('.rgis 瓦片图层持久化：只存元数据与 sourcePath（不含 token），重开校验路径并重新签发令牌；.rgispkg 不内嵌瓦片包 / tile layer persistence, reconnect and archive exclusion', async () => {
  await __resetTileArchivesForTests()
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-rgis-tile-'))
  try {
    const VECTOR_TILE = makeMvtTile([
      { name: 'roads', features: [{ id: 1, type: 'line', geometry: [[0, 0], [100, 100]], properties: { name: 'Main' } }] },
      { name: 'poi', features: [{ id: 10, type: 'point', geometry: [500, 500], properties: { name: 'Cafe' } }] },
    ])
    const file = makeMbtiles(join(dir, 'city.mbtiles'), {
      metadata: {
        format: 'pbf',
        name: '城市矢量瓦片',
        json: JSON.stringify({
          vector_layers: [
            { id: 'roads', fields: ['name'], description: '道路' },
            { id: 'poi', fields: ['name'], description: '兴趣点' },
          ],
        }),
      },
      tiles: [{ z: 0, x: 0, y: 0, data: gzipBytes(VECTOR_TILE) }],
    })
    const { inspect } = await inspectSource({}, file, { persistPlan: false })
    const loaded = await loadSelectedLayers({}, {
      inspect, realPath: file, fileName: 'city.mbtiles', displayPath: file,
    })
    const layer = buildLayerFromLoadResult({ id: 'tile_1', result: loaded.layers[0], source: 'import' })
    const originalToken = layer.tile.token
    assert.match(originalToken, /^[a-f0-9]{32}$/)
    assert.equal(layer.tile.sourcePath, file)
    // 模拟用户在图层面板的修改：子层显隐/透明度/颜色、整体透明度、缩放范围、图例开关
    layer.tile.opacity = 0.7
    layer.opacity = 0.7
    layer.tile.sublayers.find((s) => s.id === 'roads').visible = false
    layer.tile.sublayers.find((s) => s.id === 'roads').opacity = 0.4
    layer.tile.sublayers.find((s) => s.id === 'roads').color = '#ff0000'
    layer.zoomRange = { min: 2, max: 12 }
    layer.showLegend = false

    const st = emptyWebgisState()
    st.layers = [layer]
    assert.equal(shouldExportAsRgisPkg(st.layers), false, '瓦片图层不应触发 .rgispkg 自动升级')

    // 1) .rgis 导出：只含元数据与 sourcePath，绝不含 token / archiveId / urlTemplate
    const exported = await serializeRgisProject(st, { projectName: 'TileProj', format: 'auto' })
    assert.equal(exported.format, 'rgis')
    assert.equal(exported.layerCount, 1)
    const raw = exported.rgisJson
    assert.equal(raw.includes(originalToken), false, '导出不应包含令牌')
    assert.equal(raw.includes('urlTemplate'), false)
    assert.equal(raw.includes('archiveId'), false)
    const doc = JSON.parse(raw)
    const rl = doc.maps[0].layers[0]
    assert.equal(rl.dataset.source, file)
    assert.equal(rl.dsh_opacity, 0.7)
    assert.equal(rl.dsh_show_legend, false)
    assert.deepEqual(rl.dsh_zoom_range, { min: 2, max: 12 })
    const persisted = rl.dsh_tile
    assert.equal(persisted.provider, 'mbtiles')
    assert.equal(persisted.tileKind, 'vector')
    assert.equal(persisted.format, 'pbf')
    assert.equal(persisted.sourcePath, file)
    assert.equal(persisted.opacity, 0.7)
    assert.equal(persisted.title, '城市矢量瓦片')
    assert.equal(persisted.token, undefined)
    const roadsMeta = persisted.sublayers.find((s) => s.id === 'roads')
    assert.equal(roadsMeta.visible, false)
    assert.equal(roadsMeta.opacity, 0.4)
    assert.equal(roadsMeta.color, '#ff0000')
    assert.deepEqual(roadsMeta.fields, ['name'])
    const poiMeta = persisted.sublayers.find((s) => s.id === 'poi')
    assert.equal(poiMeta.visible, true)

    // 2) 解析：恢复 tile 元数据与 sourcePath
    const parsed = await parseRgisProject(raw)
    assert.equal(parsed.layers.length, 1)
    assert.equal(parsed.layers[0].tile.provider, 'mbtiles')
    assert.equal(parsed.layers[0].tile.sourcePath, file)
    assert.equal(parsed.layers[0].tile.sublayers.find((s) => s.id === 'roads').visible, false)
    assert.equal(parsed.layers[0].opacity, 0.7)

    // 3) 模拟服务重启后重新打开：令牌重新签发、子层样式恢复、可正常取瓦片
    await __resetTileArchivesForTests()
    const st2 = emptyWebgisState()
    const dropped = []
    const deps = {
      seqs: { importSeq: 0, navigateSeq: 0 },
      dropLayerResources: (l) => dropped.push(l.id),
    }
    const res = await applyRgisProjectToState(parsed, st2, 'sess-tile', 'replace', deps)
    assert.equal(res.mode, 'replace')
    assert.equal(st2.layers.length, 1)
    const rt = st2.layers[0]
    assert.equal(rt.mode, 'tile')
    assert.equal(rt.tile.provider, 'mbtiles')
    assert.match(rt.tile.token, /^[a-f0-9]{32}$/)
    assert.notEqual(rt.tile.token, originalToken, '重开应签发新令牌')
    assert.equal(hasTileArchiveToken(rt.tile.token), true)
    assert.equal(rt.tile.urlTemplate, `/webgis/tiles/${rt.tile.token}/{z}/{x}/{y}.pbf`)
    assert.equal(rt.tile.opacity, 0.7)
    assert.equal(rt.opacity, 0.7)
    assert.deepEqual(rt.zoomRange, { min: 2, max: 12 })
    assert.equal(rt.showLegend, false)
    const rtRoads = rt.tile.sublayers.find((s) => s.id === 'roads')
    assert.equal(rtRoads.visible, false)
    assert.equal(rtRoads.opacity, 0.4)
    assert.equal(rtRoads.color, '#ff0000')
    assert.equal(rt.tile.sublayers.find((s) => s.id === 'poi').visible, true)
    assert.equal(rt.tile.sourcePath, file)
    const dbg = getTileArchiveDebugState()
    assert.equal(dbg.tokens.length, 1)
    assert.equal(dbg.records[0].sourcePath, file)
    assert.deepEqual(dbg.records[0].layerIds, [rt.id])
    const bytes = await getTileBytesByToken(rt.tile.token, 0, 0, 0)
    assert.ok(bytes && bytes.byteLength > 0)

    // 4) 来源路径缺失：保留占位（空 token）并给出提示，不创建归档
    await __resetTileArchivesForTests()
    const missingFile = join(dir, 'gone.mbtiles')
    const missingDoc = {
      ...doc,
      maps: [{
        ...doc.maps[0],
        layers: [{ ...rl, dsh_tile: { ...persisted, sourcePath: missingFile } }],
      }],
    }
    const parsedMissing = await parseRgisProject(JSON.stringify(missingDoc))
    const st3 = emptyWebgisState()
    await applyRgisProjectToState(parsedMissing, st3, 'sess-tile', 'replace', {
      seqs: { importSeq: 0, navigateSeq: 0 },
      dropLayerResources: () => {},
    })
    assert.equal(st3.layers.length, 1)
    assert.equal(st3.layers[0].mode, 'tile')
    assert.equal(st3.layers[0].tile.token, '')
    assert.equal(st3.layers[0].tile.urlTemplate, '')
    assert.ok(parsedMissing.notices.some((n) => /来源文件不存在/.test(n) && /gone\.mbtiles/.test(n)))
    assert.equal(getTileArchiveDebugState().records.length, 0)

    // 5) 未记录 sourcePath：同样保留占位并提示
    const { sourcePath: _omit, ...noPathTile } = persisted
    const noPathDoc = {
      ...doc,
      maps: [{
        ...doc.maps[0],
        layers: [{ ...rl, dsh_tile: noPathTile }],
      }],
    }
    const parsedNoPath = await parseRgisProject(JSON.stringify(noPathDoc))
    const st4 = emptyWebgisState()
    await applyRgisProjectToState(parsedNoPath, st4, 'sess-tile', 'replace', {
      seqs: { importSeq: 0, navigateSeq: 0 },
      dropLayerResources: () => {},
    })
    assert.equal(st4.layers[0].tile.token, '')
    assert.ok(parsedNoPath.notices.some((n) => /未记录本地来源路径/.test(n)))

    // 6) .rgispkg 不内嵌瓦片归档，只记录来源路径并给出提示
    const pkg = await serializeRgisProject(st, { projectName: 'TilePkg', format: 'rgispkg' })
    assert.equal(pkg.format, 'rgispkg')
    assert.ok(pkg.pkgBytes && pkg.pkgBytes.byteLength > 0)
    assert.ok(pkg.notices.some((n) => /未内嵌瓦片归档/.test(n) && n.includes(file)))
    const entries = unzipSync(pkg.pkgBytes)
    assert.equal(Object.keys(entries).some((name) => /\.(mbtiles|pmtiles)$/i.test(name)), false, '.rgispkg 不应内嵌瓦片包文件')
    const inner = JSON.parse(Buffer.from(entries[Object.keys(entries).find((n) => n.endsWith('.rgis'))]).toString('utf8'))
    assert.equal(inner.maps[0].layers[0].dsh_tile.sourcePath, file)
    assert.equal(JSON.stringify(inner).includes(originalToken), false)
  } finally {
    await __resetTileArchivesForTests()
    rmSync(dir, { recursive: true, force: true })
  }
})
