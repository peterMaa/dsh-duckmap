import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  abbreviateCount,
  CLUSTER_MEMBERS_PROP,
  CLUSTER_PROP,
  coincidentStatsOf,
  DEFAULT_CLUSTER_TOLERANCE_M,
  mergeCoincidentPoints,
} from '../lib/coincident-cluster.js'
import { makeResultLayer } from '../lib/geo-processing.js'
import { handleLayerAction } from '../lib/routes-layers.js'
import { handleLayerAttrs } from '../lib/routes-state.js'
import { clearLayerClipboard, copyLayerToClipboard, pasteLayerFromClipboard } from '../lib/layer-clipboard.js'
import { emptyWebgisState } from '../lib/session-state.js'

// ---- 辅助：模拟 HTTP req/res（与 where-expr.test.mjs 保持一致） / Helpers: mock HTTP req/res (consistent with where-expr.test.mjs) ----

function mockReq(bodyObj) {
  const ee = new EventEmitter()
  ee.headers = {}
  ee.destroy = () => {}
  const payload = bodyObj === undefined ? '' : (typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj))
  queueMicrotask(() => {
    if (payload) ee.emit('data', Buffer.from(payload, 'utf8'))
    ee.emit('end')
  })
  return ee
}

function mockRes() {
  let resolveDone
  const done = new Promise((r) => { resolveDone = r })
  const res = {
    status: 0,
    headers: {},
    rawBody: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = headers ?? {}
    },
    end(chunk) {
      if (chunk) this.rawBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      resolveDone()
    },
    async json() {
      await done
      return JSON.parse(this.rawBody)
    },
  }
  return res
}

const api = () => ({
  ctx: { get: () => undefined, logger: { info: () => {}, warn: () => {} } },
  seqs: { pickSeq: 0, importSeq: 0, exportSeq: 0, navigateSeq: 0, basemapSeq: 0, referenceSeq: 0 },
  bumpActivateGis: () => {},
})

async function callRoute(handler, body, path, state) {
  const res = mockRes()
  await handler(mockReq(body), res, new URL(`http://localhost${path}`), path.split('?')[0], 'sess-cc', state, api())
  const responseBody = await res.json()
  return { status: res.status, body: responseBody }
}

const pt = (lon, lat, props = {}) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [lon, lat] }, properties: props })
const fcOf = (features) => ({ type: 'FeatureCollection', features })

// 赤道上 0.001° ≈ 111.32m：构造已知米级间距的点集合 / 0.001° at equator ≈ 111.32m: construct point sets with known meter-level spacing
const M = 0.001 / 111.32 // 1 米对应的经度度数 / longitude degrees per meter

// =========================================================================
// 1. coincident-cluster.ts 纯函数：归并 / 统计 / 缩写 / Pure functions: merge / stats / abbreviate
// =========================================================================

test('mergeCoincidentPoints：同点位的多点合并成一个气泡，独立点保留 / mergeCoincidentPoints: merge coincident points into one bubble and keep isolated points', () => {
  const fc = fcOf([
    pt(0, 0, { name: 'a' }),
    pt(0, 0, { name: 'b' }),
    pt(0, 0, { name: 'c' }),
    pt(0.01, 0.01, { name: 'far' }),
  ])
  const merged = mergeCoincidentPoints(fc, DEFAULT_CLUSTER_TOLERANCE_M)
  // 1 个气泡 + 1 个独立点 / 1 bubble + 1 isolated point
  assert.equal(merged.features.length, 2)
  const bubble = merged.features.find((f) => f.properties[CLUSTER_PROP] === true)
  const plain = merged.features.find((f) => f.properties[CLUSTER_PROP] !== true)
  assert.ok(bubble)
  assert.equal(bubble.properties.point_count, 3)
  assert.equal(bubble.properties.point_count_abbreviated, '3')
  assert.deepEqual(bubble.properties[CLUSTER_MEMBERS_PROP], [0, 1, 2])
  assert.deepEqual(bubble.geometry.coordinates, [0, 0])
  assert.equal(plain?.properties.name, 'far')
  // 输入不被修改 / Input remains unmutated
  assert.equal(fc.features.length, 4)
})

test('mergeCoincidentPoints：按重合值判定——55m 合并、220m 不合并；链式传递归并同组 / mergeCoincidentPoints: threshold check — 55m merges, 220m stays separate; transitive chaining merges into one group', () => {
  const near = mergeCoincidentPoints(fcOf([pt(0, 0), pt(55 * M, 0)]), 100)
  assert.equal(near.features.length, 1)
  assert.equal(near.features[0].properties.point_count, 2)

  const far = mergeCoincidentPoints(fcOf([pt(0, 0), pt(220 * M, 0)]), 100)
  assert.equal(far.features.length, 2)
  assert.equal(far.features[0].properties[CLUSTER_PROP], undefined)

  // A-B 60m、B-C 60m、A-C 120m：并查集传递闭包 → 三点归一组 / A-B 60m, B-C 60m, A-C 120m: union-find transitive closure -> all 3 grouped together
  const chain = mergeCoincidentPoints(fcOf([pt(0, 0), pt(60 * M, 0), pt(120 * M, 0)]), 100)
  const bubbles = chain.features.filter((f) => f.properties[CLUSTER_PROP] === true)
  assert.equal(bubbles.length, 1)
  assert.equal(bubbles[0].properties.point_count, 3)
  // 质心在 B 点 / Centroid lies at point B
  assert.ok(Math.abs(bubbles[0].geometry.coordinates[0] - 60 * M) < 1e-12)
})

test('mergeCoincidentPoints：无重合时原样返回同一引用；非纯点集合不处理 / mergeCoincidentPoints: returns same reference when no points coincide; skips non-pure-point collections', () => {
  const distinct = fcOf([pt(0, 0), pt(1, 1)])
  assert.equal(mergeCoincidentPoints(distinct, 100), distinct)

  const mixed = fcOf([
    pt(0, 0),
    { type: 'Feature', geometry: { type: 'LineString', coordinates: [[0, 0], [1, 1]] }, properties: {} },
  ])
  assert.equal(mergeCoincidentPoints(mixed, 100), mixed)
})

test('coincidentStatsOf：total / coincident / groups；非纯点返回 null / coincidentStatsOf: total / coincident / groups; returns null for non-pure-point collections', () => {
  const fc = fcOf([pt(0, 0), pt(0, 0), pt(30 * M, 0), pt(5, 5)])
  const stats = coincidentStatsOf(fc, 100)
  assert.deepEqual(stats, { total: 4, coincident: 3, groups: 1 })

  assert.equal(coincidentStatsOf(fcOf([{ type: 'Feature', geometry: { type: 'LineString', coordinates: [[0, 0], [1, 1]] }, properties: {} }]), 100), null)
  // 空集合不算纯点 / Empty collection is not treated as pure points
  assert.equal(coincidentStatsOf(fcOf([]), 100), null)
})

test('abbreviateCount：与 supercluster point_count_abbreviated 风格一致 / abbreviateCount: consistent with supercluster point_count_abbreviated style', () => {
  assert.equal(abbreviateCount(168), '168')
  assert.equal(abbreviateCount(999), '999')
  assert.equal(abbreviateCount(1200), '1.2k')
  assert.equal(abbreviateCount(9500), '9.5k')
  assert.equal(abbreviateCount(15000), '15k')
  assert.equal(abbreviateCount(3400000), '3.4M')
})

test('mergeCoincidentPoints：大群重合点走快速并查（>64 候选不再两两校验） / mergeCoincidentPoints: large cluster uses fast union-find (skips pairwise check for >64 candidates)', () => {
  const features = []
  for (let i = 0; i < 300; i++) features.push(pt(i * 0.1 * M, i * 0.1 * M)) // 全部落在 ~3.5m 范围内 / all fall within ~3.5m
  const merged = mergeCoincidentPoints(fcOf(features), 100)
  assert.equal(merged.features.length, 1)
  assert.equal(merged.features[0].properties.point_count, 300)
})

// =========================================================================
// 2. makeResultLayer：创建图层时按重合点自动开启「聚合显示」 / Auto-enable clustering on layer creation when coincident points exist
// =========================================================================

test('makeResultLayer：存在重合点的纯点图层默认开启聚合（重合值 100 米 + 统计） / makeResultLayer: pure-point layer with coincident points enables clustering by default (100m tolerance + stats)', () => {
  const layer = makeResultLayer({ id: 'a', name: '重合点', geojson: fcOf([pt(0, 0), pt(0, 0), pt(2, 2)]), source: 'import' })
  assert.equal(layer.cluster, true)
  assert.equal(layer.clusterTolerance, DEFAULT_CLUSTER_TOLERANCE_M)
  assert.deepEqual(layer.clusterStats, { total: 3, coincident: 2 })
})

test('makeResultLayer：无重合 / 非纯点 / 显式 false / 非物化 都不自动聚合 / makeResultLayer: no auto-clustering when non-coincident, non-pure-point, explicit false, or unmaterialized', () => {
  const distinct = makeResultLayer({ id: 'b', name: '分散', geojson: fcOf([pt(0, 0), pt(2, 2)]), source: 'import' })
  assert.equal(distinct.cluster, false)
  assert.equal(distinct.clusterTolerance, undefined)

  const mixed = makeResultLayer({
    id: 'c', name: '混合', source: 'import',
    geojson: fcOf([pt(0, 0), pt(0, 0), { type: 'Feature', geometry: { type: 'LineString', coordinates: [[0, 0], [1, 1]] }, properties: {} }]),
  })
  assert.equal(mixed.cluster, false)

  const forcedOff = makeResultLayer({ id: 'd', name: '显式关', geojson: fcOf([pt(0, 0), pt(0, 0)]), source: 'import', cluster: false })
  assert.equal(forcedOff.cluster, false)
  assert.equal(forcedOff.clusterTolerance, undefined)

  // 非物化（geojson 只是抽样）：按抽样计数会虚报，不自动聚合 / Unmaterialized (geojson is sampled only): sample count would misreport, so skip auto-clustering
  const sampled = makeResultLayer({ id: 'e', name: '抽样', geojson: fcOf([pt(0, 0), pt(0, 0)]), source: 'import', materialized: false, totalCount: 100000 })
  assert.equal(sampled.cluster, false)

  // 显式 true（行数阈值路径）：不落 clusterTolerance（supercluster 语义） / Explicit true (row-count threshold path): leaves clusterTolerance unset (supercluster semantics)
  const threshold = makeResultLayer({ id: 'f', name: '阈值', geojson: fcOf([pt(0, 0), pt(0, 0)]), source: 'import', cluster: true })
  assert.equal(threshold.cluster, true)
  assert.equal(threshold.clusterTolerance, undefined)
})

// =========================================================================
// 3. update-props：聚合开关 / 重合值 / 统计重算 / 非点图层拒绝 / update-props: cluster toggle / tolerance / stats recomputation / non-point rejection
// =========================================================================

function dupState() {
  const fc = fcOf([
    pt(0, 0, { name: 'p1', region: 'north' }),
    pt(0, 0, { name: 'p2', region: 'north' }),
    pt(40 * M, 0, { name: 'p3', region: 'north' }),
    pt(10, 10, { name: 'p4', region: 'south' }),
  ])
  const state = emptyWebgisState()
  state.layers = [makeResultLayer({ id: 'pts', name: '重合点', geojson: fc, source: 'import' })]
  return state
}

test('update-props：开启聚合默认重合值 100 并带回统计；改重合值统计重算；关闭后清干净 / update-props: enabling clustering sets default 100m tolerance with stats; changing tolerance recomputes stats; disabling clears state', async () => {
  const state = dupState()
  const update = (body) => callRoute(handleLayerAction, { id: 'pts', action: 'update-props', ...body }, '/webgis/layer-action', state)
  const layer = state.layers[0]

  // 建层时已自动开启（有重合）：确认统计在场 / Auto-enabled on creation (coincident points present): verify stats exist
  assert.equal(layer.cluster, true)
  assert.deepEqual(layer.clusterStats, { total: 4, coincident: 3 })

  // 关闭 → 再开启：默认重合值补上（100 米），统计按 where 过滤后的要素重算 / Disable -> re-enable: default tolerance (100m) restored and stats recomputed over where-filtered features
  assert.equal((await update({ cluster: false })).status, 200)
  assert.equal(layer.cluster, false)

  const on = await update({ cluster: true })
  assert.equal(on.status, 200)
  assert.equal(on.body.cluster, true)
  assert.equal(on.body.clusterTolerance, DEFAULT_CLUSTER_TOLERANCE_M)
  assert.deepEqual(on.body.clusterStats, { total: 4, coincident: 3 })

  // 重合值调小到 20 米：p3（40m）不再与 p1/p2 重合 / Lower tolerance to 20m: p3 (40m) no longer coincides with p1/p2
  const tol = await update({ clusterTolerance: 20 })
  assert.equal(tol.status, 200)
  assert.equal(layer.clusterTolerance, 20)
  assert.deepEqual(layer.clusterStats, { total: 4, coincident: 2 })

  // 重合值越界收敛到 [1, 10000] / Out-of-bounds tolerance clamped to [1, 10000]
  await update({ clusterTolerance: 999999 })
  assert.equal(layer.clusterTolerance, 10000)
})

test('update-props：定义查询变化后聚合统计只按匹配要素重算 / update-props: cluster stats recomputed over matching features only after definition query changes', async () => {
  const state = dupState()
  const layer = state.layers[0]
  const update = (body) => callRoute(handleLayerAction, { id: 'pts', action: 'update-props', ...body }, '/webgis/layer-action', state)

  // 只留 south：唯一一个点，无重合 → 统计归零 / Keep only south: single point, no coincidence -> stats drop to 0
  const res = await update({ where: "region = 'south'" })
  assert.equal(res.status, 200)
  assert.equal(layer.where, "region = 'south'")
  assert.deepEqual(layer.clusterStats, { total: 1, coincident: 0 })

  // 清除定义查询：统计恢复全量 / Clear definition query: stats restored to full dataset
  await update({ where: null })
  assert.equal(layer.where, undefined)
  assert.deepEqual(layer.clusterStats, { total: 4, coincident: 3 })
})

test('update-props：非纯点图层开启聚合返回 400 / update-props: enabling clustering on non-pure-point layer returns 400', async () => {
  const state = emptyWebgisState()
  state.layers = [makeResultLayer({
    id: 'poly', name: '面', source: 'import',
    geojson: fcOf([{ type: 'Feature', geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] }, properties: {} }]),
  })]
  const res = await callRoute(handleLayerAction, { id: 'poly', action: 'update-props', cluster: true }, '/webgis/layer-action', state)
  assert.equal(res.status, 400)
  assert.equal(res.body.ok, false)
})

// =========================================================================
// 4. layer-attrs rows：聚合气泡点击弹窗按行号集合取整行 / layer-attrs rows: fetch full rows by row indices for cluster popup
// =========================================================================

test('handleLayerAttrs：rows=0,2 返回指定行（含列并集），非法行号忽略 / handleLayerAttrs: rows=0,2 returns specified rows (with union of columns) and ignores invalid indices', async () => {
  const state = emptyWebgisState()
  state.layers = [makeResultLayer({
    id: 'pts', name: '点', source: 'import',
    geojson: fcOf([
      pt(0, 0, { name: 'a', pop: 1 }),
      pt(0, 0, { name: 'b', pop: 2 }),
      pt(1, 1, { name: 'c', extra: 'x' }),
    ]),
  })]
  const res = await callRoute(handleLayerAttrs, undefined, '/webgis/layer-attrs?id=pts&rows=0,2,999', state)
  assert.equal(res.status, 200)
  assert.equal(res.body.total, 2)
  assert.deepEqual(res.body.rows.map((r) => r.name), ['a', 'c'])
  assert.deepEqual([...res.body.keys].sort(), ['extra', 'name', 'pop'])
})

// =========================================================================
// 5. 图层复制粘贴：聚合设置（开关 + 重合值）随图层携带 / Layer copy-paste: cluster settings (toggle + tolerance) carried along
// =========================================================================

test('copyLayerToClipboard / pasteLayerFromClipboard：显式关闭的聚合与重合值原样还原 / copyLayerToClipboard / pasteLayerFromClipboard: explicitly disabled clustering and tolerance restored verbatim', () => {
  const state = emptyWebgisState()
  const layer = makeResultLayer({ id: 'src', name: '重合点', geojson: fcOf([pt(0, 0), pt(0, 0)]), source: 'import' })
  // 用户显式关掉自动聚合、并调过重合值 / User explicitly turned off auto-clustering and adjusted tolerance
  layer.cluster = false
  layer.clusterTolerance = 250
  copyLayerToClipboard(layer)
  const pasted = pasteLayerFromClipboard(state)
  assert.ok(pasted)
  assert.equal(pasted.cluster, false) // 不被自动检测覆盖 / not overridden by auto-detection
  assert.equal(pasted.clusterTolerance, 250)
  clearLayerClipboard()
})

// =========================================================================
// 6. 过滤（定义查询）后客户端归并：气泡数量随过滤集变化 / Client-side merging after definition query filtering: bubble count adapts to filtered set
// =========================================================================

test('定义查询过滤后的要素集上做归并：计数只含匹配要素 / Merging over definition-query-filtered features: count includes matching features only', () => {
  const feats = [
    pt(0, 0, { region: 'north' }),
    pt(0, 0, { region: 'north' }),
    pt(0, 0, { region: 'south' }),
    pt(9, 9, { region: 'south' }),
  ]
  // 模拟 /webgis/layer-render 的定义查询过滤（region = 'north'） / Simulate /webgis/layer-render definition query filtering (region = 'north')
  const filtered = feats.filter((f) => f.properties.region === 'north')
  const merged = mergeCoincidentPoints(fcOf(filtered), DEFAULT_CLUSTER_TOLERANCE_M)
  assert.equal(merged.features.length, 1)
  assert.equal(merged.features[0].properties.point_count, 2)
})
