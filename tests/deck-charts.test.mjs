// deck-charts 单测：弧线图 / 轨迹图 / 围墙图 / 辐射图的图层构造（纯配置层，可 Node 直接测）。 / deck-charts unit tests: layer construction for arc / trips / wall / radial charts (pure config layer, runnable directly in Node).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  makeDeckChartLayers,
  prepareTripsDataset,
  formatTripsTimestamp,
  tripsProgress,
  wallHeightFor,
  radialRadiusFor,
} from '../lib/client/deck-charts.js'

/** deck Layer 会把常量 accessor 归一化成常量、函数 accessor 保留为函数；统一取值。 / deck Layer normalizes constant accessors to constants and keeps function accessors as functions; unified helper to read values. */
function acc(props, name, feature) {
  const v = props[name]
  return typeof v === 'function' ? v(feature) : v
}

/** 构造一条线要素。 / Build a LineString feature. */
function line(coords, props = {}) {
  return { type: 'Feature', properties: props, geometry: { type: 'LineString', coordinates: coords } }
}
/** 构造一个面要素。 / Build a Polygon feature. */
function poly(coords, props = {}) {
  return { type: 'Feature', properties: props, geometry: { type: 'Polygon', coordinates: [coords] } }
}
/** 构造一个点要素。 / Build a Point feature. */
function pt(lng, lat, props = {}) {
  return { type: 'Feature', properties: props, geometry: { type: 'Point', coordinates: [lng, lat] } }
}
const fc = (features) => ({ type: 'FeatureCollection', features })
const BBOX = [110, 30, 120, 40]
const SPEC = (mode, geojson, over = {}) => ({ id: 'r1', mode, geojson, bbox: BBOX, color: '#f97316', visible: true, ...over })

test('makeDeckChartLayers 按 mode 分发四种出图 / makeDeckChartLayers dispatches four chart modes', () => {
  const arc = makeDeckChartLayers(SPEC('arc', fc([line([[110, 30], [120, 40]])])))
  const trips = makeDeckChartLayers(SPEC('trips', fc([line([[110, 30], [115, 35], [120, 40]])])), 0.5)
  const wall = makeDeckChartLayers(SPEC('wall', fc([poly([[110, 30], [120, 30], [120, 40], [110, 40], [110, 30]])])))
  const radial = makeDeckChartLayers(SPEC('radial', fc([pt(116, 39)])))
  assert.equal(arc[0].constructor.name, 'ArcLayer')
  assert.equal(trips[0].constructor.name, 'TripsLayer')
  assert.equal(wall[0].constructor.name, 'PolygonLayer')
  assert.equal(radial[0].constructor.name, 'ScatterplotLayer')
})

test('弧线图：每段线的首尾点连弧（OD 流向），可见性/线宽透传 / Arc chart: connects first and last points of each line (OD flow), passes through visibility and width', () => {
  const geo = fc([
    line([[110, 30], [120, 40]], { v: 3 }),
    line([[100, 20], [130, 50]]),
  ])
  const layers = makeDeckChartLayers(SPEC('arc', geo, { params: { width: 5 }, visible: false }))
  assert.equal(layers.length, 1)
  const [l] = layers
  assert.equal(l.props.visible, false)
  assert.equal(l.props.data.length, 2)
  // accessor 语义：source=首点、target=末点 / accessor semantics: source = first point, target = last point
  assert.deepEqual(acc(l.props, 'getSourcePosition', geo.features[0]), [110, 30])
  assert.deepEqual(acc(l.props, 'getTargetPosition', geo.features[0]), [120, 40])
  assert.deepEqual(acc(l.props, 'getSourcePosition', geo.features[1]), [100, 20])
  assert.deepEqual(acc(l.props, 'getTargetPosition', geo.features[1]), [130, 50])
  assert.equal(acc(l.props, 'getWidth', geo.features[0]), 5)
  assert.deepEqual(acc(l.props, 'getSourceColor', geo.features[0]), [249, 115, 22, 220])
  assert.deepEqual(acc(l.props, 'getTargetColor', geo.features[0]), [249, 115, 22, 110])
})

test('弧线图：greatCircle 大圆 + 流量字段映射线宽/深浅（opt-in） / Arc chart: greatCircle + flow field mapping to line width and opacity (opt-in)', () => {
  const geo = fc([
    line([[110, 30], [120, 40]], { flow: 0 }),
    line([[100, 20], [130, 50]], { flow: 100 }),
  ])
  const [l] = makeDeckChartLayers(SPEC('arc', geo, { params: { greatCircle: 1, flow: 1, width: 8 } }))
  assert.equal(l.props.greatCircle, true)
  // 线宽：flow=0 → 1，flow=100（峰值）→ 1+8=9 / Line width: flow=0 -> 1, flow=100 (peak) -> 1+8=9
  assert.equal(acc(l.props, 'getWidth', geo.features[0]), 1)
  assert.equal(acc(l.props, 'getWidth', geo.features[1]), 9)
  // 颜色深浅随流量：源色 alpha 150→255、目标色 alpha 60→150 / Alpha scales with flow: source alpha 150->255, target alpha 60->150
  assert.deepEqual(acc(l.props, 'getSourceColor', geo.features[0]), [249, 115, 22, 150])
  assert.deepEqual(acc(l.props, 'getSourceColor', geo.features[1]), [249, 115, 22, 255])
  assert.deepEqual(acc(l.props, 'getTargetColor', geo.features[0]), [249, 115, 22, 60])
  assert.deepEqual(acc(l.props, 'getTargetColor', geo.features[1]), [249, 115, 22, 150])
})

test('弧线图：缺省无大圆、无流量映射（常量宽度/颜色，旧行为回归） / Arc chart: defaults to no greatCircle and no flow mapping (constant width/color, legacy behavior regression)', () => {
  const geo = fc([line([[110, 30], [120, 40]])])
  const [l] = makeDeckChartLayers(SPEC('arc', geo))
  assert.equal(l.props.greatCircle, false)
  assert.equal(l.props.getWidth, 2)
  assert.deepEqual(l.props.getSourceColor, [249, 115, 22, 220])
  assert.deepEqual(l.props.getTargetColor, [249, 115, 22, 110])
})

test('轨迹图：原生 TripsLayer 渐变拖尾 + 时间戳归一化（防 float32 精度抖动） / Trips chart: native TripsLayer fade trail + timestamp normalization (prevents float32 precision jitter)', () => {
  const geo = fc([line([[110, 30], [115, 35], [120, 40]])])
  const layers = makeDeckChartLayers(SPEC('trips', geo), 0.5)
  assert.equal(layers.length, 1)
  const [trips] = layers
  assert.equal(trips.constructor.name, 'TripsLayer')
  assert.equal(trips.props.data.length, 1)
  assert.equal(trips.props.fadeTrail, true)
  const d = trips.props.data[0]
  assert.deepEqual(d.path, [[110, 30, 0], [115, 35, 0], [120, 40, 0]])
  assert.deepEqual(d.timestamps, [0, 1, 2]) // 缺时间属性按顶点索引合成 / synthesized from vertex indices when timestamps property is absent
  assert.equal(trips.props.currentTime, 1) // loopLength=2, progress=0.5 → currentTime=1
  assert.deepEqual(acc(trips.props, 'getPath', d), [[110, 30, 0], [115, 35, 0], [120, 40, 0]])
  assert.deepEqual(acc(trips.props, 'getTimestamps', d), [0, 1, 2])
  assert.deepEqual(acc(trips.props, 'getColor', d), [249, 115, 22])

  // 有大数值 timestamps（如 Unix 秒级 1700000100）→ 归一化为从 0 开始，避免 float32 抖动 / Large timestamps (e.g. Unix seconds 1700000100) -> normalized to start at 0 to avoid float32 jitter
  const geo2 = fc([line([[110, 30], [120, 40]], { timestamps: [1_700_000_100, 1_700_000_200], vendor: 1 })])
  const prep = prepareTripsDataset(geo2, '#f97316')
  assert.equal(prep.tMin, 1_700_000_100)
  assert.equal(prep.tMax, 1_700_000_200)
  assert.equal(prep.loopLength, 100)
  assert.equal(prep.timeKind, 'unix-s')
  assert.deepEqual(prep.trips[0].timestamps, [0, 100])
  assert.deepEqual(prep.trips[0].color, [23, 184, 190]) // vendor=1 官方青色 / vendor=1 official cyan
  const [l2] = makeDeckChartLayers(SPEC('trips', geo2), 0.5, { prepared: prep })
  assert.equal(l2.props.currentTime, 50)
  assert.equal(formatTripsTimestamp(prep, 0.5).length > 0, true)
})

test('轨迹图：可选叠加半透明全路径静态底线（showBasePath / params.basePath） / Trips chart: optional translucent static full-path base line (showBasePath / params.basePath)', () => {
  const geo = fc([line([[110, 30], [115, 35], [120, 40]])])
  const withOption = makeDeckChartLayers(SPEC('trips', geo), 0.5, { showBasePath: true })
  assert.equal(withOption.length, 2)
  assert.equal(withOption[0].constructor.name, 'PathLayer')
  assert.equal(withOption[1].constructor.name, 'TripsLayer')
  assert.equal(acc(withOption[0].props, 'getColor', withOption[0].props.data[0])[3], 58)

  const withParam = makeDeckChartLayers(SPEC('trips', geo, { params: { basePath: 1 } }), 0.25)
  assert.equal(withParam.length, 2)
  assert.equal(withParam[0].constructor.name, 'PathLayer')
  assert.equal(withParam[1].constructor.name, 'TripsLayer')
})

test('围墙图：面要素拉伸成 3D（getPolygon 吃 rings），高度按 bbox 或 params 覆盖 / Wall chart: extrudes polygons to 3D (getPolygon takes rings), height derived from bbox or overridden by params', () => {
  const ring = [[110, 30], [120, 30], [120, 40], [110, 40], [110, 30]]
  const geo = fc([poly(ring), poly([[100, 20], [105, 20], [105, 25], [100, 25], [100, 20]])])
  const [l] = makeDeckChartLayers(SPEC('wall', geo))
  assert.equal(l.props.extruded, true)
  assert.equal(l.props.data.length, 2)
  assert.deepEqual(acc(l.props, 'getPolygon', geo.features[0]), [ring])
  assert.equal(acc(l.props, 'getElevation', geo.features[0]), wallHeightFor(BBOX))
  const [l2] = makeDeckChartLayers(SPEC('wall', geo, { params: { height: 300 } }))
  assert.equal(acc(l2.props, 'getElevation', geo.features[0]), 300)
  const fill = acc(l.props, 'getFillColor', geo.features[0])
  assert.ok(fill[3] < 255, '填充应半透明')
})

test('围墙图：描边宽可经 params.width 覆盖（缺省 2） / Wall chart: stroke width overridable via params.width (defaults to 2)', () => {
  const ring = [[110, 30], [120, 30], [120, 40], [110, 40], [110, 30]]
  const geo = fc([poly(ring)])
  const [l] = makeDeckChartLayers(SPEC('wall', geo))
  assert.equal(l.props.lineWidthMinPixels, 2)
  const [l2] = makeDeckChartLayers(SPEC('wall', geo, { params: { width: 8 } }))
  assert.equal(l2.props.lineWidthMinPixels, 8)
})

test('辐射图：点要素绕点画米制半径圆（影响范围），半径可覆盖 / Radial chart: draws meter-radius circles around points (influence area) with overridable radius', () => {
  const geo = fc([pt(116, 39), pt(117, 40)])
  const [l] = makeDeckChartLayers(SPEC('radial', geo))
  assert.equal(l.props.radiusUnits, 'meters')
  assert.equal(l.props.filled, true)
  assert.equal(l.props.stroked, true)
  assert.equal(acc(l.props, 'getRadius', geo.features[0]), radialRadiusFor(BBOX))
  const [l2] = makeDeckChartLayers(SPEC('radial', geo, { params: { radius: 20000 } }))
  assert.equal(acc(l2.props, 'getRadius', geo.features[0]), 20000)
  assert.equal(l.props.data.length, 2)
})

test('tripsProgress：相位能真正走到 1（头点到达终点）再回绕——回归「走不到终点就重来」bug / tripsProgress: phase reaches 1 (head reaches destination) before wrapping — regression for early-restart bug', () => {
  // speed=0.1：10 秒一个完整周期，相位随 tripsTime 持续累加（tripsTime 在 MapView 里不取模） / speed=0.1: 10s per full cycle, phase accumulates continuously with tripsTime (not modulo-wrapped in MapView)
  assert.equal(tripsProgress(0, 0.1), 0)
  assert.equal(tripsProgress(2.5, 0.1), 0.25)
  assert.equal(tripsProgress(5, 0.1), 0.5) // 中途：走到一半（旧 bug：相位被压死在 0.1） / Midpoint: halfway (old bug clamped phase to 0.1)
  assert.ok(Math.abs(tripsProgress(9.9, 0.1) - 0.99) < 1e-9) // 接近终点 / Near destination
  assert.equal(tripsProgress(10, 0.1), 0) // 走满一圈后回绕 / Wraps around after completing full cycle
  // speed=1：1 秒一圈 / speed=1: 1s per cycle
  assert.equal(tripsProgress(1.5, 1), 0.5)
})

test('wallHeightFor / radialRadiusFor：缺 bbox 给兜底；有 bbox 按短边推算 / wallHeightFor / radialRadiusFor: fallback without bbox; derived from shorter side with bbox', () => {
  assert.ok(wallHeightFor(BBOX) >= 40 && wallHeightFor(BBOX) <= 500)
  assert.equal(wallHeightFor(null), 200)
  assert.ok(radialRadiusFor(BBOX) > 0)
  assert.equal(radialRadiusFor(null), 50000)
})

test('图层整体不透明度：作为乘数叠加到四种出图层；缺省、非法值按 1 处理，越界值钳制 / Layer opacity: applied as multiplier across all four chart types; defaults/invalid treated as 1, out-of-range clamped', () => {
  const lineGeo = fc([line([[110, 30], [115, 35], [120, 40]])])
  const polyGeo = fc([poly([[110, 30], [120, 30], [120, 40], [110, 40], [110, 30]])])
  const ptGeo = fc([pt(116, 39)])
  const near = (a, b) => Math.abs(a - b) < 1e-9

  // 缺省：保持各层原有的不透明度 / Default: retain each layer's base opacity
  assert.equal(makeDeckChartLayers(SPEC('arc', lineGeo))[0].props.opacity, 1)
  assert.ok(near(makeDeckChartLayers(SPEC('trips', lineGeo), 0.5)[0].props.opacity, 0.92))
  assert.ok(near(makeDeckChartLayers(SPEC('wall', polyGeo))[0].props.opacity, 0.85))
  assert.equal(makeDeckChartLayers(SPEC('radial', ptGeo))[0].props.opacity, 1)

  // opacity = 0.5：在各自原有不透明度基础上乘 0.5 / opacity = 0.5: multiply each layer's base opacity by 0.5
  const half = { opacity: 0.5 }
  assert.equal(makeDeckChartLayers(SPEC('arc', lineGeo, half))[0].props.opacity, 0.5)
  assert.ok(near(makeDeckChartLayers(SPEC('trips', lineGeo, half), 0.5)[0].props.opacity, 0.46))
  assert.ok(near(makeDeckChartLayers(SPEC('wall', polyGeo, half))[0].props.opacity, 0.425))
  assert.equal(makeDeckChartLayers(SPEC('radial', ptGeo, half))[0].props.opacity, 0.5)

  // 非法值按 1 处理；越界值钳制到 0~1 / Invalid values treated as 1; out-of-range values clamped to 0..1
  assert.equal(makeDeckChartLayers(SPEC('arc', lineGeo, { opacity: 'x' }))[0].props.opacity, 1)
  assert.equal(makeDeckChartLayers(SPEC('radial', ptGeo, { opacity: 4 }))[0].props.opacity, 1)
  assert.equal(makeDeckChartLayers(SPEC('radial', ptGeo, { opacity: -1 }))[0].props.opacity, 0)
})
