import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { zipSync } from 'fflate'
import {
  countKmlPlacemarksFile,
  parseKmlCoordinates,
  parseKmlFile,
  parseKmlGeometry,
  parseKmlText,
} from '../lib/formats/parsers/kml.js'
import {
  KMZ_MAX_ENTRIES,
  extractKmlFromKmz,
  isUnsafeZipEntryName,
  isZipMagic,
  listKmzEntries,
  pickKmzKmlEntry,
} from '../lib/formats/parsers/kmz.js'
import {
  GPX_LAYERS,
  normalizeGpxProp,
  parseGpxFile,
  parseGpxText,
  scanGpxFile,
} from '../lib/formats/parsers/gpx.js'
import {
  inspectTopology,
  loadTopologyObject,
  parseTopologyText,
  readTopologyFile,
} from '../lib/formats/parsers/topojson.js'
import {
  fgbBoundsOf,
  fgbGeometryTypeName,
  isFgbMagic,
  iterateFgbRows,
  readFgbHeader,
  readFgbRows,
  resolveFgbCrs,
} from '../lib/formats/parsers/fgb.js'
import {
  decodeGeoParquetWkb,
  inspectGeoParquet,
  loadGeoParquetLayer,
  parseGeoParquetCrsValue,
  readGeoParquetMeta,
  toGeoParquetSummary,
} from '../lib/formats/parsers/geoparquet.js'
import {
  isGeoJsonLinesGeometryType,
  normalizeGeoJsonLineProp,
  readGeoJsonLines,
  rowsFromGeoJsonRecord,
  scanGeoJsonLines,
  streamGeoJsonLines,
} from '../lib/formats/parsers/geojsonl.js'
import { inspectSource, loadSelectedLayers } from '../lib/formats/registry.js'
import { DuckDbEngine } from '../lib/duckdb/engine.js'
import { TileArchiveError } from '../lib/tiles/errors.js'
import {
  makeFgb,
  makeGeoParquet,
  makeKmz,
  sampleGpx,
  sampleKml,
  sampleTopology,
  wkbHex,
} from './_fixtures.mjs'

function tmpDir() {
  return mkdtempSync(join(tmpdir(), 'duckmap-formats-'))
}

/** 不依赖 DuckDB spatial 的 stub 引擎，用于验证纯 JS 回退加载链路。 */
function stubEngine({ threshold = 50000 } = {}) {
  let seq = 0
  const tables = new Map()
  return {
    threshold,
    hasSpatial: false,
    ensureSpatial: async () => false,
    nextTableName: () => `tbl_${++seq}`,
    createTableFromWkbRows: async (name) => { tables.set(name, { cols: [], rows: [] }) },
    insertWkbBatch: async (name, cols, batch) => {
      const t = tables.get(name)
      if (t) { t.cols = cols; t.rows.push(...batch) }
    },
    dropTable: async (name) => { tables.delete(name) },
    tableNames: () => [...tables.keys()],
    tables,
  }
}

// ======================= KML =======================

test('KML 解析器：Point/LineString/Polygon/MultiGeometry + ExtendedData / KML placemark parsing', () => {
  const res = parseKmlText(sampleKml())
  assert.equal(res.badCount, 0)
  assert.deepEqual(res.warnings, [])
  assert.equal(res.rows.length, 4)

  const [pt, line, poly, multi] = res.rows
  assert.deepEqual(pt.geometry, { type: 'Point', coordinates: [116.39, 39.9] })
  assert.equal(pt.properties.name, '点A')
  assert.equal(pt.properties.description, 'desc-a')
  assert.equal(pt.properties.code, 'P1')

  assert.equal(line.geometry.type, 'LineString')
  assert.equal(line.geometry.coordinates.length, 2)
  assert.deepEqual(line.geometry.coordinates[0], [116.3, 39.8])
  assert.equal(line.properties.name, '线B')

  assert.equal(poly.geometry.type, 'Polygon')
  assert.equal(poly.geometry.coordinates.length, 1)
  assert.equal(poly.geometry.coordinates[0].length, 5, '外环应自动闭合')
  assert.equal(poly.properties.name, '面C')

  assert.equal(multi.geometry.type, 'GeometryCollection')
  assert.equal(multi.geometry.geometries.length, 2)
  assert.deepEqual(multi.geometry.geometries[0], { type: 'Point', coordinates: [116.5, 39.5] })
  assert.equal(multi.properties.name, '多几何D')
})

test('KML：parseKmlCoordinates / parseKmlGeometry 单元测试（Polygon 洞、LinearRing、单几何 MultiGeometry） / KML helper units', () => {
  assert.deepEqual(parseKmlCoordinates('116.3,39.9,0\n116.4,39.95,10'), [[116.3, 39.9], [116.4, 39.95]])
  assert.deepEqual(parseKmlCoordinates('bad,1 1'), [])
  assert.deepEqual(parseKmlCoordinates('1,2 x,y 3,4'), [[1, 2], [3, 4]])
  assert.deepEqual(parseKmlCoordinates(''), [])
  assert.deepEqual(parseKmlCoordinates(null), [])

  assert.deepEqual(parseKmlGeometry({ Point: { coordinates: '1,2,0' } }), { type: 'Point', coordinates: [1, 2] })
  assert.equal(parseKmlGeometry({ LineString: { coordinates: '1,2' } }), null, '少于 2 点的线无效')
  const ring = parseKmlGeometry({ LinearRing: { coordinates: '0,0 4,0 4,4 0,0' } })
  assert.equal(ring.type, 'LineString')
  assert.equal(ring.coordinates.length, 4)
  assert.equal(parseKmlGeometry({ LinearRing: { coordinates: '0,0 4,0' } }), null)

  const withHole = parseKmlGeometry({
    Polygon: {
      outerBoundaryIs: { LinearRing: { coordinates: '0,0 4,0 4,4 0,4 0,0' } },
      innerBoundaryIs: { LinearRing: { coordinates: '1,1 2,1 2,2 1,2 1,1' } },
    },
  })
  assert.equal(withHole.type, 'Polygon')
  assert.equal(withHole.coordinates.length, 2)
  assert.equal(withHole.coordinates[1].length, 5)

  const singleMulti = parseKmlGeometry({ MultiGeometry: { Point: { coordinates: '1,2' } } })
  assert.deepEqual(singleMulti, { type: 'Point', coordinates: [1, 2] })
  assert.equal(parseKmlGeometry({ MultiGeometry: {} }), null)
  assert.equal(parseKmlGeometry({}), null)
})

test('KML：样式/NetworkLink 警告、坏 Placemark 跳过、DTD 拒绝、空/非 KML 报错 / KML warnings, bad placemarks and rejection', () => {
  const xml = `<?xml version="1.0"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document>
    <Style id="s1"><IconStyle/></Style>
    <NetworkLink><Link><href>http://example.com/x.kml</href></Link></NetworkLink>
    <Placemark><name>good</name><Point><coordinates>1,2</coordinates></Point></Placemark>
    <Placemark><name>bad</name></Placemark>
  </Document></kml>`
  const res = parseKmlText(xml)
  assert.equal(res.rows.length, 1)
  assert.equal(res.badCount, 1)
  assert.ok(res.warnings.some((w) => /样式/.test(w)))
  assert.ok(res.warnings.some((w) => /NetworkLink/.test(w)))
  assert.ok(res.warnings.some((w) => /已跳过 1 个无效 Placemark/.test(w)))

  assert.throws(() => parseKmlText('  '), (err) => err instanceof TileArchiveError && err.code === 'EMPTY_FILE')
  assert.throws(() => parseKmlText('<foo><bar/></foo>'), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE' && /缺少 <kml>/.test(err.message))
  assert.throws(() => parseKmlText('<kml><Document/></kml>'), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE' && /未找到可解析/.test(err.message))
  assert.throws(() => parseKmlText('<kml><Placemark><name>x</name></Placemark></kml>'), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE' && /没有有效几何/.test(err.message))
  const dtd = '<?xml version="1.0"?><!DOCTYPE kml [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><kml/>'
  assert.throws(() => parseKmlText(dtd), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE' && /DTD/.test(err.message))
})

test('KML 文件：parseKmlFile / countKmlPlacemarksFile / 缺失与空文件 / KML file helpers', async () => {
  const dir = tmpDir()
  try {
    const file = join(dir, 'doc.kml')
    writeFileSync(file, sampleKml())
    const res = await parseKmlFile(file)
    assert.equal(res.rows.length, 4)
    assert.equal(await countKmlPlacemarksFile(file), 4)
    assert.equal(await countKmlPlacemarksFile(join(dir, 'missing.kml')), 0)

    const empty = join(dir, 'empty.kml')
    writeFileSync(empty, '')
    await assert.rejects(parseKmlFile(empty), (err) => err instanceof TileArchiveError && err.code === 'EMPTY_FILE')
    await assert.rejects(parseKmlFile(join(dir, 'missing.kml')), (err) => err instanceof TileArchiveError && err.code === 'FILE_NOT_FOUND')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ======================= KMZ =======================

test('KMZ：doc.kml 提取、多个 KML 警告、pickKmzKmlEntry 选择规则 / KMZ extraction and selection', async () => {
  const dir = tmpDir()
  try {
    const bytes = makeKmz({ 'doc.kml': sampleKml(), 'images/icon.png': new Uint8Array([1, 2, 3]) })
    assert.equal(isZipMagic(bytes), true)
    assert.equal(isZipMagic(new Uint8Array([0x50, 0x4b, 0x03])), false)
    const entries = listKmzEntries(bytes)
    assert.deepEqual(entries.map((e) => e.name).sort(), ['doc.kml', 'images/icon.png'])
    const ex = extractKmlFromKmz(bytes)
    assert.equal(ex.entryName, 'doc.kml')
    assert.equal(ex.entries, 2)
    assert.deepEqual(ex.warnings, [])
    assert.match(Buffer.from(ex.kmlBytes).toString('utf8'), /<Placemark>/)

    // 多个 KML：doc.kml 优先并警告
    const multi = makeKmz({ 'doc.kml': sampleKml(), 'extra.kml': '<kml><Document/></kml>' })
    const exMulti = extractKmlFromKmz(multi)
    assert.equal(exMulti.entryName, 'doc.kml')
    assert.ok(exMulti.warnings.some((w) => /多个 KML/.test(w)))

    // pickKmzKmlEntry 规则
    const e = (name, originalSize) => ({ name, originalSize, compressedSize: 1 })
    assert.equal(pickKmzKmlEntry([e('a.kml', 100), e('sub/doc.kml', 10)]).name, 'sub/doc.kml')
    assert.equal(pickKmzKmlEntry([e('a.kml', 10), e('b.kml', 50), e('._b.kml', 999)]).name, 'b.kml')
    assert.equal(pickKmzKmlEntry([e('readme.txt', 10), e('._doc.kml', 50)]), null)

    // 无 KML 条目
    assert.throws(() => extractKmlFromKmz(makeKmz({ 'readme.txt': 'hi' })), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE' && /未找到 \.kml/.test(err.message))
    assert.throws(() => extractKmlFromKmz(new Uint8Array(0)), (err) => err instanceof TileArchiveError && err.code === 'EMPTY_FILE')

    // 文件链路
    const kmzFile = join(dir, 'doc.kmz')
    writeFileSync(kmzFile, bytes)
    const engine = stubEngine()
    const { inspect } = await inspectSource(engine, kmzFile, { persistPlan: false })
    assert.equal(inspect.format, 'kmz')
    assert.equal(inspect.status, 'ready')
    assert.equal(inspect.layers[0].featureCount, 4)
    const loaded = await loadSelectedLayers(engine, { inspect, realPath: kmzFile, fileName: 'doc.kmz', displayPath: kmzFile })
    assert.equal(loaded.layers.length, 1)
    assert.equal(loaded.layers[0].data.totalCount, 4)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('KMZ 安全：zip slip 拒绝、压缩炸弹（压缩比）拒绝、条目数上限 / zip slip, compression bomb, entry cap', () => {
  assert.equal(isUnsafeZipEntryName('../evil.kml'), true)
  assert.equal(isUnsafeZipEntryName('/abs.kml'), true)
  assert.equal(isUnsafeZipEntryName('a/../b.kml'), true)
  assert.equal(isUnsafeZipEntryName('a/./b.kml'), true)
  assert.equal(isUnsafeZipEntryName('a\\b.kml'), true)
  assert.equal(isUnsafeZipEntryName('C:\\x.kml'), true)
  assert.equal(isUnsafeZipEntryName('folder/doc.kml'), false)
  assert.equal(isUnsafeZipEntryName('doc.kml'), false)

  // zip slip
  const slip = makeKmz({ '../evil.kml': sampleKml() })
  assert.throws(() => extractKmlFromKmz(slip), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE' && /zip slip|非法路径/.test(err.message))
  assert.throws(() => listKmzEntries(slip), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE')

  // 压缩炸弹：>1MB 且压缩比 >200
  const bomb = zipSync({ 'doc.kml': new Uint8Array(1200 * 1024) }, { level: 9 })
  assert.throws(() => extractKmlFromKmz(bomb), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE' && /压缩比|压缩炸弹/.test(err.message))

  // 条目数 > KMZ_MAX_ENTRIES
  const many = {}
  for (let i = 0; i < KMZ_MAX_ENTRIES + 1; i++) many[`f${i}.txt`] = 'x'
  const manyZip = makeKmz(many)
  assert.throws(() => listKmzEntries(manyZip), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE' && /条目数超过上限/.test(err.message))
  assert.equal(KMZ_MAX_ENTRIES, 512)
})

// ======================= GPX =======================

test('GPX：waypoints / tracks（多 trkseg → MultiLineString）/ routes 三层解析，ele 数值化 / GPX layer parsing', () => {
  const res = parseGpxText(sampleGpx())
  assert.equal(res.badCount, 0)
  assert.deepEqual(res.warnings, [])
  assert.equal(res.layers.waypoints.length, 2)
  assert.equal(res.layers.tracks.length, 1)
  assert.equal(res.layers.routes.length, 1)
  assert.deepEqual([...GPX_LAYERS], ['waypoints', 'tracks', 'routes'])

  const w1 = res.layers.waypoints[0]
  assert.deepEqual(w1.geometry, { type: 'Point', coordinates: [116.39, 39.9] })
  assert.equal(w1.properties.name, 'W1')
  assert.equal(w1.properties.ele, 43.5, 'ele 应为数字')
  assert.equal(typeof w1.properties.ele, 'number')
  assert.deepEqual(res.layers.waypoints[1].properties, { name: 'W2' })

  const trk = res.layers.tracks[0]
  assert.equal(trk.geometry.type, 'MultiLineString')
  assert.equal(trk.geometry.coordinates.length, 2)
  assert.equal(trk.properties.name, 'T1')

  const rte = res.layers.routes[0]
  assert.equal(rte.geometry.type, 'LineString')
  assert.equal(rte.geometry.coordinates.length, 2)
  assert.equal(rte.properties.name, 'R1')
})

test('GPX：非法经纬度跳过计数、DTD 拒绝、空/非 GPX 报错、文件扫描与解析 / GPX invalid nodes and file helpers', async () => {
  const dir = tmpDir()
  try {
    const xml = `<gpx version="1.1"><wpt lat="100" lon="200"><name>bad</name></wpt><wpt lat="39.9" lon="116.3"><name>ok</name></wpt></gpx>`
    const res = parseGpxText(xml)
    assert.equal(res.layers.waypoints.length, 1)
    assert.equal(res.badCount, 1)
    assert.ok(res.warnings.some((w) => /已跳过 1 个无效 GPX 节点/.test(w)))

    assert.throws(() => parseGpxText(''), (err) => err instanceof TileArchiveError && err.code === 'EMPTY_FILE')
    assert.throws(() => parseGpxText('<kml/>'), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE' && /缺少 <gpx>/.test(err.message))
    assert.throws(() => parseGpxText('<!DOCTYPE gpx [<!ENTITY x "y">]><gpx/>'), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE' && /DTD/.test(err.message))

    const file = join(dir, 'track.gpx')
    writeFileSync(file, sampleGpx())
    const scan = await scanGpxFile(file)
    assert.deepEqual(scan, { waypoints: 2, tracks: 1, routes: 1 })
    const parsed = await parseGpxFile(file)
    assert.equal(parsed.layers.waypoints.length, 2)

    const badFile = join(dir, 'bad.gpx')
    writeFileSync(badFile, '<foo/>')
    await assert.rejects(scanGpxFile(badFile), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE')
    const empty = join(dir, 'empty.gpx')
    writeFileSync(empty, '')
    await assert.rejects(parseGpxFile(empty), (err) => err instanceof TileArchiveError && err.code === 'EMPTY_FILE')
    await assert.rejects(parseGpxFile(join(dir, 'nope.gpx')), (err) => err instanceof TileArchiveError && err.code === 'FILE_NOT_FOUND')

    assert.equal(normalizeGpxProp('x'), 'x')
    assert.equal(normalizeGpxProp(5), 5)

    // inspectSource + loadSelectedLayers（纯 JS 回退）
    const engine = stubEngine()
    const { inspect } = await inspectSource(engine, file, { persistPlan: false })
    assert.equal(inspect.format, 'gpx')
    assert.deepEqual(inspect.layers.map((l) => l.name), ['waypoints', 'tracks', 'routes'])
    assert.equal(inspect.layers[0].geometryType, 'Point')
    assert.equal(inspect.layers[0].featureCount, 2)
    assert.equal(inspect.layers[0].title, '航点')
    assert.equal(inspect.layers[1].title, '轨迹')
    assert.equal(inspect.layers[2].title, '路线')
    const loaded = await loadSelectedLayers(engine, { inspect, realPath: file, fileName: 'track.gpx', displayPath: file })
    assert.equal(loaded.layers.length, 3)
    assert.equal(loaded.layers[0].data.totalCount, 2)
    assert.equal(loaded.layers[1].data.geojson.features[0].geometry.type, 'MultiLineString')
    assert.equal(loaded.layers[2].data.totalCount, 1)
    // 只加载 tracks 层
    const onlyTracks = await loadSelectedLayers(engine, { inspect, realPath: file, fileName: 'track.gpx', displayPath: file }, { layer: 'tracks' })
    assert.equal(onlyTracks.layers.length, 1)
    assert.equal(onlyTracks.layers[0].candidate.name, 'tracks')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ======================= TopoJSON =======================

test('TopoJSON：parseTopologyText / inspectTopology / loadTopologyObject 与坏对象跳过 / TopoJSON parsing and inspection', () => {
  const topo = parseTopologyText(JSON.stringify(sampleTopology(2)))
  assert.equal(topo.type, 'Topology')
  const res = inspectTopology(topo)
  assert.deepEqual(res.warnings, [])
  assert.deepEqual(res.objects.map((o) => o.name), ['pts', 'roads'])
  const pts = res.objects.find((o) => o.name === 'pts')
  assert.equal(pts.featureCount, 2)
  assert.equal(pts.geometryType, 'Point')
  assert.ok(pts.fields.includes('name') && pts.fields.includes('score'))
  const roads = res.objects.find((o) => o.name === 'roads')
  assert.equal(roads.featureCount, 1)
  assert.equal(roads.geometryType, 'LineString')
  assert.ok(roads.fields.includes('name'))

  const loadedPts = loadTopologyObject(topo, 'pts')
  assert.equal(loadedPts.rows.length, 2)
  assert.equal(loadedPts.badCount, 0)
  assert.deepEqual(loadedPts.rows[0].geometry, { type: 'Point', coordinates: [116.3, 39.9] })
  assert.equal(loadedPts.rows[0].properties.name, 'A')
  assert.equal(loadedPts.rows[0].properties.score, 1)
  const loadedRoads = loadTopologyObject(topo, 'roads')
  assert.equal(loadedRoads.rows[0].geometry.type, 'LineString')
  assert.equal(loadedRoads.rows[0].geometry.coordinates.length, 2)
  assert.throws(() => loadTopologyObject(topo, 'missing'), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE')

  // 坏对象：跳过并警告
  const broken = { ...sampleTopology(2), objects: { ...sampleTopology(2).objects, broken: null } }
  const badRes = inspectTopology(broken)
  assert.equal(badRes.objects.length, 2)
  assert.ok(badRes.warnings.some((w) => /已跳过损坏的 TopoJSON 对象「broken」/.test(w)))
  // 全部对象损坏
  assert.throws(() => inspectTopology({ type: 'Topology', objects: { broken: null }, arcs: [] }), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE')

  // 解析错误
  assert.throws(() => parseTopologyText(''), (err) => err instanceof TileArchiveError && err.code === 'EMPTY_FILE')
  assert.throws(() => parseTopologyText('{bad'), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE')
  assert.throws(() => parseTopologyText('{"type":"FeatureCollection"}'), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE' && /Topology/.test(err.message))
  assert.throws(() => parseTopologyText('{"type":"Topology"}'), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE' && /objects/.test(err.message))
})

test('TopoJSON 文件：readTopologyFile、inspectSource 与多对象加载 / TopoJSON file pipeline', async () => {
  const dir = tmpDir()
  try {
    const file = join(dir, 'sample.topojson')
    writeFileSync(file, JSON.stringify(sampleTopology(2)))
    const topo = await readTopologyFile(file)
    assert.equal(topo.type, 'Topology')
    const empty = join(dir, 'empty.topojson')
    writeFileSync(empty, '')
    await assert.rejects(readTopologyFile(empty), (err) => err instanceof TileArchiveError && err.code === 'EMPTY_FILE')
    await assert.rejects(readTopologyFile(join(dir, 'nope.topojson')), (err) => err instanceof TileArchiveError && err.code === 'FILE_NOT_FOUND')

    const engine = stubEngine()
    const { inspect } = await inspectSource(engine, file, { persistPlan: false })
    assert.equal(inspect.format, 'topojson')
    assert.equal(inspect.status, 'ready')
    assert.equal(inspect.effectiveSpatialLayers, 2)
    const loaded = await loadSelectedLayers(engine, { inspect, realPath: file, fileName: 'sample.topojson', displayPath: file })
    assert.equal(loaded.layers.length, 2)
    assert.ok(loaded.layers[0].sourceGroup)
    assert.equal(loaded.layers.find((l) => l.candidate.name === 'pts').data.geojson.features.length, 2)
    assert.equal(loaded.layers.find((l) => l.candidate.name === 'roads').data.totalCount, 1)

    const single = await loadSelectedLayers(engine, { inspect, realPath: file, fileName: 'sample.topojson', displayPath: file }, { layers: ['roads'] })
    assert.equal(single.layers.length, 1)
    assert.equal(single.layers[0].candidate.name, 'roads')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ======================= FlatGeobuf =======================

test('FGB：readFgbHeader / iterateFgbRows / readFgbRows / CRS 解析（数字 code、EPSG、WGS84） / FGB parsing and CRS resolution', async () => {
  const dir = tmpDir()
  try {
    const fc = {
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', geometry: { type: 'Point', coordinates: [116.3, 39.9] }, properties: { name: 'A', score: 1 } },
        { type: 'Feature', geometry: { type: 'Point', coordinates: [116.4, 39.95] }, properties: { name: 'B', score: 2 } },
      ],
    }
    const file = makeFgb(join(dir, 'pts.fgb'), fc, 4326)
    const head = readFileSync(file)
    assert.equal(isFgbMagic(new Uint8Array(head.subarray(0, 8))), true)
    assert.equal(isFgbMagic(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0])), false)

    const header = await readFgbHeader(file)
    assert.equal(header.geometryType, 'Point')
    assert.equal(header.geometryTypeCode, 1)
    assert.equal(header.featureCount, 2)
    assert.ok(header.fields.includes('name') && header.fields.includes('score'))
    assert.equal(header.crs, null, '4326 归一为 WGS84（crs null）')
    assert.deepEqual(header.warnings, [], '数字 code 4326 不应产生未声明 CRS 警告')
    // 官方 flatgeobuf 序列化器不写 envelope（bounds 缺省）；bounds 来自 header.envelope
    assert.equal(header.bounds, undefined)
    assert.equal(fgbBoundsOf(header), null)
    const withBounds = { ...header, bounds: [116.3, 39.9, 116.4, 39.95] }
    assert.deepEqual(fgbBoundsOf(withBounds), [116.3, 39.9, 116.4, 39.95])
    assert.notEqual(fgbBoundsOf(withBounds), withBounds.bounds, '返回副本')

    const rows = []
    const iter = await iterateFgbRows(file, (row, index) => { rows.push({ index, ...row }) })
    assert.equal(iter.total, 2)
    assert.equal(iter.badCount, 0)
    assert.ok(iter.header)
    assert.equal(rows.length, 2)
    assert.deepEqual(rows.map((r) => r.index), [0, 1])
    assert.deepEqual(rows[0].geometry, { type: 'Point', coordinates: [116.3, 39.9] })
    assert.equal(rows[0].properties.name, 'A')
    assert.equal(rows[0].properties.score, 1)
    const all = await readFgbRows(file)
    assert.equal(all.rows.length, 2)
    assert.equal(all.badCount, 0)

    // EPSG:3857（数字 code 3857）
    const f3857 = makeFgb(join(dir, 'm.fgb'), {
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [12950000, 4820000] }, properties: { name: 'M' } }],
    }, 3857)
    const h3857 = await readFgbHeader(f3857)
    assert.equal(h3857.crs, 'EPSG:3857')
    assert.deepEqual(h3857.warnings, [])

    // resolveFgbCrs 分支
    assert.deepEqual(resolveFgbCrs(null), { crs: null, warning: 'FGB 未声明 CRS，按 WGS84 处理' })
    assert.equal(resolveFgbCrs({ org: 'EPSG', code: 4326 }).crs, null)
    assert.equal(resolveFgbCrs({ org: 'EPSG', code: 4326 }).warning, undefined)
    const r3857 = resolveFgbCrs({ org: 'EPSG', code: 3857, wkt: 'PROJCS["x"]' })
    assert.equal(r3857.crs, 'EPSG:3857')
    assert.equal(r3857.definition, 'PROJCS["x"]')
    assert.equal(resolveFgbCrs({ org: '', code: 4326 }).crs, null)
    assert.equal(resolveFgbCrs({ org: '', code: 3857 }).crs, 'EPSG:3857')
    assert.equal(resolveFgbCrs({ org: 'OGC', code_string: 'CRS84' }).crs, null)
    assert.equal(resolveFgbCrs({ org: 'OGC', name: 'WGS 84' }).crs, null)
    assert.equal(resolveFgbCrs({ name: 'WGS 84' }).crs, null)
    assert.equal(resolveFgbCrs({ code_string: 'EPSG:3857' }).crs, 'EPSG:3857')
    assert.equal(resolveFgbCrs({ wkt: 'GEOGCS["WGS 84",AUTHORITY["EPSG","4326"]]' }).crs, null)
    const wkt3857 = resolveFgbCrs({ wkt: 'PROJCS["x",AUTHORITY["EPSG","32650"]]' })
    assert.equal(wkt3857.crs, 'EPSG:32650')
    assert.ok(wkt3857.definition)
    const esriWkt = resolveFgbCrs({ org: 'ESRI', code: 102100, wkt: 'PROJCS["x"]' })
    assert.equal(esriWkt.crs, 'ESRI:102100')
    assert.ok(esriWkt.warning && /未识别为 EPSG/.test(esriWkt.warning))
    const esriNoWkt = resolveFgbCrs({ org: 'ESRI', code: 102100 })
    assert.equal(esriNoWkt.crs, 'ESRI:102100')
    assert.ok(esriNoWkt.warning && /未识别/.test(esriNoWkt.warning))
    const nameOnly = resolveFgbCrs({ name: 'foo' })
    assert.equal(nameOnly.crs, 'foo')
    assert.ok(nameOnly.warning)

    assert.equal(fgbGeometryTypeName(1), 'Point')
    assert.equal(fgbGeometryTypeName(2), 'LineString')
    assert.equal(fgbGeometryTypeName(3), 'Polygon')
    assert.equal(fgbGeometryTypeName(4), 'MultiPoint')
    assert.equal(fgbGeometryTypeName(5), 'MultiLineString')
    assert.equal(fgbGeometryTypeName(6), 'MultiPolygon')
    assert.equal(fgbGeometryTypeName(7), 'GeometryCollection')
    assert.equal(fgbGeometryTypeName(0), 'Unknown')
    assert.equal(fgbGeometryTypeName(undefined), 'Unknown')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('FGB：损坏/截断/空文件报错；inspectSource 与回退加载（含 3857 变换） / FGB errors and pipeline', async () => {
  const dir = tmpDir()
  try {
    const garbage = join(dir, 'garbage.fgb')
    writeFileSync(garbage, Buffer.alloc(200, 0x41))
    await assert.rejects(readFgbHeader(garbage), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE')
    const fakeMagic = join(dir, 'fake.fgb')
    writeFileSync(fakeMagic, Buffer.concat([Buffer.from([0x66, 0x67, 0x62, 0x03, 0x66, 0x67, 0x62, 0x00]), Buffer.alloc(200, 0x41)]))
    await assert.rejects(readFgbHeader(fakeMagic), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE')
    const empty = join(dir, 'empty.fgb')
    writeFileSync(empty, '')
    await assert.rejects(readFgbHeader(empty), (err) => err instanceof TileArchiveError && err.code === 'EMPTY_FILE')
    await assert.rejects(readFgbHeader(join(dir, 'nope.fgb')), (err) => err instanceof TileArchiveError && err.code === 'FILE_NOT_FOUND')

    // 正常 4326 文件经 inspectSource + 纯 JS 回退加载
    const file = makeFgb(join(dir, 'pts.fgb'), {
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', geometry: { type: 'Point', coordinates: [116.3, 39.9] }, properties: { name: 'A', score: 1 } },
        { type: 'Feature', geometry: { type: 'Point', coordinates: [116.4, 39.95] }, properties: { name: 'B', score: 2 } },
      ],
    }, 4326)
    const engine = stubEngine()
    const { inspect } = await inspectSource(engine, file, { persistPlan: false })
    assert.equal(inspect.format, 'fgb')
    assert.equal(inspect.status, 'ready')
    const cand = inspect.layers[0]
    assert.equal(cand.geometryType, 'Point')
    assert.equal(cand.featureCount, 2)
    assert.equal(cand.crs, 'EPSG:4326')
    assert.ok(cand.fields.includes('name') && cand.fields.includes('score'))
    const loaded = await loadSelectedLayers(engine, { inspect, realPath: file, fileName: 'pts.fgb', displayPath: file })
    assert.equal(loaded.layers.length, 1)
    assert.equal(loaded.layers[0].data.totalCount, 2)
    assert.deepEqual(loaded.layers[0].data.warnings, [])
    assert.equal(loaded.layers[0].data.geojson.features[0].properties.name, 'A')

    // 3857 文件：默认按声明 CRS 转换到 WGS84；显式 sourceCrs=EPSG:4326 覆盖则保持原坐标
    const f3857 = makeFgb(join(dir, 'm.fgb'), {
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [12950000, 4820000] }, properties: { name: 'M' } }],
    }, 3857)
    const insp2 = await inspectSource(engine, f3857, { persistPlan: false })
    assert.equal(insp2.inspect.layers[0].crs, 'EPSG:3857')
    const loaded3857 = await loadSelectedLayers(engine, { inspect: insp2.inspect, realPath: f3857, fileName: 'm.fgb', displayPath: f3857 })
    const [lon, lat] = loaded3857.layers[0].data.geojson.features[0].geometry.coordinates
    // [12950000, 4820000] (EPSG:3857) ≈ [116.3318, 39.6831]
    assert.ok(Math.abs(lon - 116.3318) < 0.01 && Math.abs(lat - 39.6831) < 0.01, `3857→4326 转换结果：${lon},${lat}`)
    const loadedRaw = await loadSelectedLayers(engine, { inspect: insp2.inspect, realPath: f3857, fileName: 'm.fgb', displayPath: f3857 }, { sourceCrs: 'EPSG:4326' })
    assert.deepEqual(loadedRaw.layers[0].data.geojson.features[0].geometry.coordinates, [12950000, 4820000])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ======================= GeoParquet =======================

const sampleGeoMeta = (over = {}) => ({
  version: '1.1.0',
  primary_column: 'geometry',
  columns: {
    geometry: {
      encoding: 'WKB',
      geometry_types: ['Point'],
      crs: 'EPSG:4326',
      bbox: [116.2, 39.8, 116.5, 40.0],
      covering: {
        bbox: {
          xmin: ['bbox', 'xmin'], ymin: ['bbox', 'ymin'], xmax: ['bbox', 'xmax'], ymax: ['bbox', 'ymax'],
        },
      },
      ...over,
    },
  },
})

const sampleParquetRows = [
  { id: 1, name: 'A', geometry: { type: 'Point', coordinates: [116.3, 39.9] } },
  { id: 2, name: 'B', geometry: { type: 'Point', coordinates: [116.4, 39.95] } },
]

test('GeoParquet：parseGeoParquetCrsValue 缺省/null/字符串/PROJJSON/未知 / CRS metadata parsing', () => {
  const def = parseGeoParquetCrsValue(undefined, false)
  assert.equal(def.crs, 'EPSG:4326')
  assert.equal(def.kind, 'default')
  assert.equal(def.normalized, null)

  const none = parseGeoParquetCrsValue(null, true)
  assert.equal(none.kind, 'none')
  assert.equal(none.crs, 'EPSG:4326')
  assert.equal(none.raw, null)
  assert.ok(none.warning && /null/.test(none.warning))

  const declared3857 = parseGeoParquetCrsValue('EPSG:3857', true)
  assert.equal(declared3857.kind, 'declared')
  assert.equal(declared3857.crs, 'EPSG:3857')
  assert.equal(declared3857.normalized, 'EPSG:3857')
  assert.equal(declared3857.raw, 'EPSG:3857')

  const declared4326 = parseGeoParquetCrsValue('EPSG:4326', true)
  assert.equal(declared4326.normalized, null)
  assert.equal(declared4326.crs, 'EPSG:4326')

  const crs84 = parseGeoParquetCrsValue('OGC:CRS84', true)
  assert.equal(crs84.kind, 'declared')
  assert.equal(crs84.crs, 'EPSG:4326')
  assert.equal(crs84.normalized, null)

  assert.equal(parseGeoParquetCrsValue('urn:ogc:def:crs:EPSG::3857', true).crs, 'EPSG:3857')
  assert.equal(parseGeoParquetCrsValue('https://www.opengis.net/def/crs/EPSG/0/3857', true).crs, 'EPSG:3857')

  const projjsonId = parseGeoParquetCrsValue({ type: 'GeographicCRS', name: 'WGS 84', id: { authority: 'EPSG', code: 4326 } }, true)
  assert.equal(projjsonId.kind, 'declared')
  assert.equal(projjsonId.crs, 'EPSG:4326')
  assert.equal(projjsonId.normalized, null)

  const projjsonComp = parseGeoParquetCrsValue({ type: 'ProjectedCRS', name: 'x', components: [{ id: { authority: 'EPSG', code: 3857 } }] }, true)
  assert.equal(projjsonComp.crs, 'EPSG:3857')
  assert.equal(projjsonComp.normalized, 'EPSG:3857')

  const projjsonStr = parseGeoParquetCrsValue({ id: 'EPSG:32650' }, true)
  assert.equal(projjsonStr.crs, 'EPSG:32650')

  const projjsonName = parseGeoParquetCrsValue({ type: 'GeographicCRS', name: 'WGS 84' }, true)
  assert.equal(projjsonName.kind, 'declared')
  assert.equal(projjsonName.crs, 'EPSG:4326')

  const projjsonUnknown = parseGeoParquetCrsValue({ type: 'ProjectedCRS', name: 'Some Custom CRS' }, true)
  assert.equal(projjsonUnknown.kind, 'unknown')
  assert.equal(projjsonUnknown.crs, 'PROJJSON:Some Custom CRS')
  assert.ok(projjsonUnknown.warning && /PROJJSON/.test(projjsonUnknown.warning))

  const weirdStr = parseGeoParquetCrsValue('MY-CRS', true)
  assert.equal(weirdStr.kind, 'unknown')
  assert.equal(weirdStr.crs, 'MY-CRS')
  assert.ok(weirdStr.warning && /无法解析/.test(weirdStr.warning))

  const weirdNum = parseGeoParquetCrsValue(42, true)
  assert.equal(weirdNum.kind, 'unknown')
  assert.equal(weirdNum.crs, 'EPSG:4326')
  assert.ok(weirdNum.warning && /无法识别/.test(weirdNum.warning))
})

test('GeoParquet：元数据解析（bbox/covering 保留）、inspect/load 全量与 WKB 解码 / metadata, inspect and load', async () => {
  const dir = tmpDir()
  try {
    const engine = new DuckDbEngine()
    const file = await makeGeoParquet(engine, join(dir, 'city.parquet'), { geo: sampleGeoMeta(), rows: sampleParquetRows })

    const meta = await readGeoParquetMeta(engine, file)
    assert.ok(meta)
    assert.equal(meta.version, '1.1.0')
    assert.equal(meta.primaryColumn, 'geometry')
    assert.equal(meta.encoding, 'WKB')
    assert.deepEqual(meta.geometryTypes, ['Point'])
    assert.equal(meta.crs, 'EPSG:4326')
    assert.equal(meta.crsKind, 'declared')
    assert.deepEqual(meta.bbox, [116.2, 39.8, 116.5, 40.0])
    assert.deepEqual(meta.covering, sampleGeoMeta().columns.geometry.covering)
    assert.equal(meta.columnsMeta.geometry.encoding, 'WKB')
    assert.equal(meta.columnsMeta.geometry.crsPresent, true)

    const insp = await inspectGeoParquet(engine, file, 'city.parquet')
    assert.equal(insp.candidate.name, 'city')
    assert.equal(insp.candidate.geometryType, 'Point')
    assert.equal(insp.candidate.featureCount, 2)
    assert.equal(insp.candidate.fieldCount, 2)
    assert.deepEqual(insp.candidate.fields, ['id', 'name'])
    assert.equal(insp.candidate.crs, 'EPSG:4326')
    assert.equal(insp.candidate.spatial, true)
    assert.deepEqual(insp.warnings, [])
    assert.deepEqual(insp.columns, ['id', 'name', 'geometry'])
    // 微调 2：摘要保留 bbox / covering
    const summary = toGeoParquetSummary(insp.meta)
    assert.deepEqual(summary.bbox, [116.2, 39.8, 116.5, 40.0])
    assert.deepEqual(summary.covering, sampleGeoMeta().columns.geometry.covering)
    assert.equal(summary.primaryColumn, 'geometry')
    assert.equal(summary.crs, 'EPSG:4326')

    const loaded = await loadGeoParquetLayer(engine, file, insp)
    assert.equal(loaded.totalCount, 2)
    assert.equal(loaded.geojson.features.length, 2)
    assert.equal(loaded.small, true)
    assert.equal(loaded.materialized, true)
    assert.equal(loaded.duckTable, undefined)
    assert.equal(loaded.crsInfo.status, 'declared')
    assert.equal(loaded.crsInfo.crs, null)
    assert.deepEqual(loaded.fullBbox, [116.3, 39.9, 116.4, 39.95])
    const f0 = loaded.geojson.features[0]
    assert.equal(f0.properties.id, 1)
    assert.equal(f0.properties.name, 'A')
    assert.deepEqual(f0.geometry, { type: 'Point', coordinates: [116.3, 39.9] })

    // decodeGeoParquetWkb
    assert.deepEqual(decodeGeoParquetWkb(Buffer.from(wkbHex({ type: 'Point', coordinates: [1, 2] }), 'hex')), { type: 'Point', coordinates: [1, 2] })
    assert.equal(decodeGeoParquetWkb(new Uint8Array([1, 2])), null)

    // inspectSource + loadSelectedLayers（统一入口）
    const { inspect } = await inspectSource(engine, file, { persistPlan: false })
    assert.equal(inspect.format, 'geoparquet')
    assert.equal(inspect.status, 'ready')
    assert.equal(inspect.layers.length, 1)
    assert.deepEqual(inspect.layers[0].fields, ['id', 'name'])
    assert.deepEqual(inspect.geoParquet.bbox, [116.2, 39.8, 116.5, 40.0])
    assert.deepEqual(inspect.geoParquet.covering, sampleGeoMeta().columns.geometry.covering)
    const viaRegistry = await loadSelectedLayers(engine, { inspect, realPath: file, fileName: 'city.parquet', displayPath: file })
    assert.equal(viaRegistry.layers.length, 1)
    assert.equal(viaRegistry.layers[0].kind, 'vector')
    assert.equal(viaRegistry.layers[0].data.totalCount, 2)
    assert.equal(viaRegistry.layers[0].data.duckGeom, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('GeoParquet：无 geo 元数据的普通 Parquet 按 WKB 列嗅探；无几何列报 UNSUPPORTED_FORMAT / plain parquet WKB sniffing', async () => {
  const dir = tmpDir()
  try {
    const engine = new DuckDbEngine()
    const plain = await makeGeoParquet(engine, join(dir, 'plain.parquet'), { plain: true, rows: sampleParquetRows })
    assert.equal(await readGeoParquetMeta(engine, plain), null)
    const insp = await inspectGeoParquet(engine, plain, 'plain.parquet')
    assert.equal(insp.meta.missingGeoMetadata, true)
    assert.equal(insp.meta.primaryColumn, 'geometry')
    assert.ok(insp.warnings.some((w) => /缺少 GeoParquet geo 元数据/.test(w)))
    assert.equal(insp.candidate.note, '缺少 GeoParquet geo 元数据，按 WKB 几何列加载')
    assert.equal(insp.candidate.geometryType, 'Point')
    assert.deepEqual(insp.candidate.fields, ['id', 'name'])
    assert.equal(insp.featureCount, 2)

    const loaded = await loadGeoParquetLayer(engine, plain, insp)
    assert.equal(loaded.totalCount, 2)
    assert.equal(loaded.geojson.features.length, 2)
    assert.ok(loaded.warnings.some((w) => /缺少 GeoParquet geo 元数据/.test(w)))
    assert.equal(loaded.crsInfo.status, 'declared')
    // 统一入口 summary 标注 missingGeoMetadata
    const { inspect } = await inspectSource(engine, plain, { persistPlan: false })
    assert.equal(inspect.geoParquet.missingGeoMetadata, true)

    // 普通 Parquet 且没有可解 WKB 的二进制列
    const noGeo = await makeGeoParquet(engine, join(dir, 'nogeo.parquet'), { plain: true, rows: [{ id: 1, name: 'A' }] })
    await assert.rejects(inspectGeoParquet(engine, noGeo, 'nogeo.parquet'), (err) => err instanceof TileArchiveError && err.code === 'UNSUPPORTED_FORMAT')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('GeoParquet：CRS 3857 转换 / sourceCrs 覆盖 / CRS null 与未知警告 / CRS transform, override and warnings', async () => {
  const dir = tmpDir()
  try {
    const engine = new DuckDbEngine()
    const rows3857 = [
      { id: 1, name: 'M', geometry: { type: 'Point', coordinates: [12950000, 4820000] } },
    ]
    const file3857 = await makeGeoParquet(engine, join(dir, 'm3857.parquet'), {
      geo: sampleGeoMeta({ crs: 'EPSG:3857', bbox: [12940000, 4810000, 12960000, 4830000] }),
      rows: rows3857,
    })
    const insp3857 = await inspectGeoParquet(engine, file3857, 'm3857.parquet')
    assert.equal(insp3857.candidate.crs, 'EPSG:3857')
    assert.equal(insp3857.meta.crsKind, 'declared')
    const loaded = await loadGeoParquetLayer(engine, file3857, insp3857)
    assert.equal(loaded.crsInfo.crs, 'EPSG:3857')
    assert.equal(loaded.crsInfo.status, 'declared')
    const [lon, lat] = loaded.geojson.features[0].geometry.coordinates
    // [12950000, 4820000] (EPSG:3857) ≈ [116.3318, 39.6831]
    assert.ok(Math.abs(lon - 116.3318) < 0.01 && Math.abs(lat - 39.6831) < 0.01, `3857→WGS84：${lon},${lat}`)
    // sourceCrs 覆盖：不转换，保留原坐标
    const raw = await loadGeoParquetLayer(engine, file3857, insp3857, { sourceCrs: 'EPSG:4326' })
    assert.deepEqual(raw.geojson.features[0].geometry.coordinates, [12950000, 4820000])
    assert.equal(raw.crsInfo.crs, 'EPSG:4326')

    // CRS null → 警告 + 摘要保留 crsRaw null
    const fileNull = await makeGeoParquet(engine, join(dir, 'crsnull.parquet'), { geo: sampleGeoMeta({ crs: null }), rows: sampleParquetRows })
    const inspNull = await inspectGeoParquet(engine, fileNull, 'crsnull.parquet')
    assert.equal(inspNull.meta.crsKind, 'none')
    assert.equal(inspNull.meta.crsRaw, null)
    assert.ok(inspNull.warnings.some((w) => /CRS 为 null/.test(w)))
    assert.equal(inspNull.candidate.note, 'CRS 未声明（null），按 WGS84 处理')
    const summaryNull = toGeoParquetSummary(inspNull.meta)
    assert.equal(Object.prototype.hasOwnProperty.call(summaryNull, 'crsRaw'), true)
    assert.equal(summaryNull.crsRaw, null)
    assert.ok(summaryNull.crsWarning)
    const loadedNull = await loadGeoParquetLayer(engine, fileNull, inspNull)
    assert.ok(loadedNull.warnings.some((w) => /CRS 为 null/.test(w)))

    // CRS 无法识别 → 警告
    const fileUnknown = await makeGeoParquet(engine, join(dir, 'crsunknown.parquet'), { geo: sampleGeoMeta({ crs: 'MY-CRS' }), rows: sampleParquetRows })
    const inspUnknown = await inspectGeoParquet(engine, fileUnknown, 'crsunknown.parquet')
    assert.equal(inspUnknown.candidate.crs, 'MY-CRS')
    assert.equal(inspUnknown.meta.crsKind, 'unknown')
    assert.ok(inspUnknown.warnings.some((w) => /无法解析 GeoParquet 的 CRS/.test(w)))
    const loadedUnknown = await loadGeoParquetLayer(engine, fileUnknown, inspUnknown)
    assert.equal(loadedUnknown.crsInfo.status, 'assumed-undefined')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('GeoParquet：元数据错误、编码不支持、几何列缺失/非二进制、PAR1 magic 校验 / corrupt and unsupported GeoParquet', async () => {
  const dir = tmpDir()
  try {
    const engine = new DuckDbEngine()
    // 坏 JSON geo 元数据
    const badJson = join(dir, 'badjson.parquet')
    await engine.run(`COPY (SELECT 1 AS id, from_hex('${wkbHex({ type: 'Point', coordinates: [1, 2] })}')::BLOB AS geometry) TO '${badJson}' (FORMAT PARQUET, KV_METADATA {geo: '{broken'})`)
    await assert.rejects(readGeoParquetMeta(engine, badJson), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE' && /不是合法 JSON/.test(err.message))
    await assert.rejects(inspectGeoParquet(engine, badJson, 'badjson.parquet'), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE')

    // geo 缺少 columns
    const noColumns = await makeGeoParquet(engine, join(dir, 'nocols.parquet'), {
      geo: { version: '1.0.0', primary_column: 'geometry' },
      rows: sampleParquetRows,
    })
    await assert.rejects(readGeoParquetMeta(engine, noColumns), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE' && /缺少 columns/.test(err.message))

    // geo 缺少主几何列定义
    const noPrimaryDef = await makeGeoParquet(engine, join(dir, 'noprim.parquet'), {
      geo: { version: '1.0.0', primary_column: 'geometry', columns: { other: { encoding: 'WKB' } } },
      rows: sampleParquetRows,
    })
    await assert.rejects(readGeoParquetMeta(engine, noPrimaryDef), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE' && /缺少主几何列/.test(err.message))

    // 不支持的编码（非 WKB）
    const wkz = await makeGeoParquet(engine, join(dir, 'wkbz.parquet'), {
      geo: sampleGeoMeta({ encoding: 'WKBZ' }),
      rows: sampleParquetRows,
    })
    await assert.rejects(readGeoParquetMeta(engine, wkz), (err) => err instanceof TileArchiveError && err.code === 'UNSUPPORTED_FORMAT' && /WKBZ/.test(err.message))

    // 声明的几何列在文件中不存在
    const missingCol = await makeGeoParquet(engine, join(dir, 'missingcol.parquet'), {
      geo: { version: '1.0.0', primary_column: 'other', columns: { other: { encoding: 'WKB' } } },
      rows: sampleParquetRows,
    })
    await assert.rejects(inspectGeoParquet(engine, missingCol, 'missingcol.parquet'), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE' && /在文件中不存在/.test(err.message))

    // 几何列不是二进制类型
    const nonBinary = await makeGeoParquet(engine, join(dir, 'nonbinary.parquet'), {
      geo: { version: '1.0.0', primary_column: 'name', columns: { name: { encoding: 'WKB' } } },
      rows: [{ id: 1, name: 'A' }],
    })
    await assert.rejects(inspectGeoParquet(engine, nonBinary, 'nonbinary.parquet'), (err) => err instanceof TileArchiveError && err.code === 'UNSUPPORTED_FORMAT' && /不是 WKB 二进制类型/.test(err.message))

    // 魔数校验
    const garbage = join(dir, 'garbage.parquet')
    writeFileSync(garbage, Buffer.alloc(200, 0x41))
    await assert.rejects(inspectGeoParquet(engine, garbage, 'garbage.parquet'), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE' && /PAR1/.test(err.message))
    const short = join(dir, 'short.parquet')
    writeFileSync(short, 'PAR1')
    await assert.rejects(inspectGeoParquet(engine, short, 'short.parquet'), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE' && /过短/.test(err.message))
    const empty = join(dir, 'empty.parquet')
    writeFileSync(empty, '')
    await assert.rejects(inspectGeoParquet(engine, empty, 'empty.parquet'), (err) => err instanceof TileArchiveError && err.code === 'EMPTY_FILE')
    await assert.rejects(inspectGeoParquet(engine, join(dir, 'nope.parquet'), 'nope.parquet'), (err) => err instanceof TileArchiveError && err.code === 'FILE_NOT_FOUND')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('GeoParquet：超过阈值的大文件保留 WKB 表 + 抽样展示 / large file keeps DuckDB table with sampling', async () => {
  const dir = tmpDir()
  try {
    const engine = new DuckDbEngine()
    const smallEngine = new DuckDbEngine({ papaparseThreshold: 1 })
    const rows = [
      { id: 1, name: 'A', geometry: { type: 'Point', coordinates: [116.3, 39.9] } },
      { id: 2, name: 'B', geometry: { type: 'Point', coordinates: [116.4, 39.95] } },
      { id: 3, name: 'C', geometry: { type: 'Point', coordinates: [116.5, 40.0] } },
    ]
    const file = await makeGeoParquet(engine, join(dir, 'big.parquet'), { geo: sampleGeoMeta(), rows })
    const insp = await inspectGeoParquet(smallEngine, file, 'big.parquet')
    assert.equal(insp.featureCount, 3)
    const loaded = await loadGeoParquetLayer(smallEngine, file, insp)
    assert.equal(loaded.totalCount, 3)
    assert.equal(loaded.small, false)
    assert.equal(loaded.materialized, false)
    assert.ok(loaded.duckTable, '应保留 DuckDB WKB 表')
    assert.equal(loaded.duckGeom.column, 'geometry')
    assert.equal(loaded.duckGeom.format, 'wkb')
    assert.equal(loaded.geojson.features.length, 1, '超过阈值时仅抽样展示 1 行')
    assert.deepEqual(loaded.fullBbox, [116.3, 39.9, 116.5, 40.0], '全量 bbox 扫描所有 WKB 行')
    assert.match(loaded.note, /抽样/)
    assert.ok(smallEngine.tableNames().includes(loaded.duckTable))
    const countRows = await smallEngine.run(`SELECT COUNT(*) AS c FROM ${loaded.duckTable}`)
    assert.equal(Number(countRows[0].c), 3)
    await smallEngine.dropTable(loaded.duckTable)
    assert.equal(smallEngine.tableNames().includes(loaded.duckTable), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ======================= GeoJSONL / NDJSON =======================

test('GeoJSONL：Feature/裸 Geometry/FeatureCollection 展开/lon-lat 对象/RS/BOM/坏行跳过 / streaming parser behavior', async () => {
  const dir = tmpDir()
  try {
    const content = [
      '\uFEFF{"type":"Feature","geometry":{"type":"Point","coordinates":[116.3,39.9]},"properties":{"name":"A","n":1}}',
      '',
      '\u001e{"type":"Point","coordinates":[116.4,39.95]}',
      '{"type":"FeatureCollection","features":[{"type":"Feature","geometry":{"type":"LineString","coordinates":[[0,0],[1,1]]},"properties":{"name":"B"}},{"type":"Feature","geometry":{"type":"Point","coordinates":[2,2]},"properties":{"name":"C"}}]}',
      '{"lon":116.5,"lat":39.8,"name":"D"}',
      '{"geometry":{"type":"Point","coordinates":[3,3]},"foo":"bar"}',
      'not json',
      '{"hello":"world"}',
      '',
    ].join('\n')
    const file = join(dir, 'mixed.ndjson')
    writeFileSync(file, content)

    const rows = []
    const res = await streamGeoJsonLines(file, (row, index) => { rows.push({ index, ...row }) })
    assert.equal(res.total, 6)
    assert.equal(res.badCount, 2)
    assert.deepEqual(res.badLineNumbers, [7, 8])
    assert.equal(res.geometryType, 'Mixed')
    assert.ok(res.fields.includes('name') && res.fields.includes('n') && res.fields.includes('lon') && res.fields.includes('foo'))
    assert.equal(rows.length, 6)
    assert.equal(rows[0].properties.name, 'A')
    assert.equal(rows[1].geometry.type, 'Point')
    assert.equal(rows[1].properties && Object.keys(rows[1].properties).length, 0, '裸 Geometry 无属性')
    assert.equal(rows[2].geometry.type, 'LineString')
    assert.equal(rows[3].properties.name, 'C')
    assert.deepEqual(rows[4].geometry, { type: 'Point', coordinates: [116.5, 39.8] })
    assert.equal(rows[4].properties.name, 'D')
    assert.equal(rows[5].properties.foo, 'bar')
    assert.deepEqual(rows[5].geometry, { type: 'Point', coordinates: [3, 3] })

    const scan = await scanGeoJsonLines(file)
    assert.equal(scan.featureCount, 6)
    assert.equal(scan.badCount, 2)
    assert.deepEqual(scan.badLineNumbers, [7, 8])
    assert.equal(scan.geometryType, 'Mixed')

    const read = await readGeoJsonLines(file)
    assert.equal(read.rows.length, 6)
    assert.equal(read.result.total, 6)

    // 超过 maxFeatures 抛 FILE_TOO_LARGE
    await assert.rejects(streamGeoJsonLines(file, () => {}, { maxFeatures: 2 }), (err) => err instanceof TileArchiveError && err.code === 'FILE_TOO_LARGE')

    // inspectSource + loadSelectedLayers
    const engine = stubEngine()
    const { inspect } = await inspectSource(engine, file, { persistPlan: false })
    assert.equal(inspect.format, 'geojsonl')
    assert.equal(inspect.layers[0].featureCount, 6)
    assert.equal(inspect.layers[0].geometryType, 'Mixed')
    assert.ok(inspect.warnings.some((w) => /已跳过 2 行/.test(w)))
    assert.equal(inspect.layers[0].name, 'mixed')
    const loaded = await loadSelectedLayers(engine, { inspect, realPath: file, fileName: 'mixed.ndjson', displayPath: file })
    assert.equal(loaded.layers.length, 1)
    assert.equal(loaded.layers[0].data.totalCount, 6)
    assert.equal(loaded.layers[0].data.small, true)
    assert.equal(loaded.layers[0].data.materialized, true)
    assert.ok(loaded.layers[0].data.warnings.some((w) => /已跳过 2 行/.test(w)))

    // 全坏行 → inspect 抛 CORRUPT_FILE
    const badFile = join(dir, 'allbad.ndjson')
    writeFileSync(badFile, 'not json\n{"hello":1}\n')
    await assert.rejects(inspectSource(engine, badFile, { persistPlan: false }), (err) => err instanceof TileArchiveError && err.code === 'CORRUPT_FILE')

    // 空文件 / 缺失文件
    const empty = join(dir, 'empty.ndjson')
    writeFileSync(empty, '')
    await assert.rejects(streamGeoJsonLines(empty, () => {}), (err) => err instanceof TileArchiveError && err.code === 'EMPTY_FILE')
    await assert.rejects(streamGeoJsonLines(join(dir, 'nope.ndjson'), () => {}), (err) => err instanceof TileArchiveError && err.code === 'FILE_NOT_FOUND')

    // 坏行最多记录 5 个行号
    const manyBadFile = join(dir, 'manybad.ndjson')
    writeFileSync(manyBadFile, Array.from({ length: 8 }, (_, i) => `bad${i}`).join('\n') + '\n')
    const manyBad = await scanGeoJsonLines(manyBadFile)
    assert.equal(manyBad.badCount, 8)
    assert.equal(manyBad.badLineNumbers.length, 5)
    assert.deepEqual(manyBad.badLineNumbers, [1, 2, 3, 4, 5])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('GeoJSONL：rowsFromGeoJsonRecord / normalizeGeoJsonLineProp / isGeoJsonLinesGeometryType 单元测试 / parser helper units', () => {
  const feature = rowsFromGeoJsonRecord({ type: 'Feature', geometry: { type: 'Point', coordinates: [1, 2] }, properties: { a: 1 } })
  assert.equal(feature.rows.length, 1)
  assert.equal(feature.bad, 0)
  assert.equal(feature.rows[0].properties.a, 1)

  const fc = rowsFromGeoJsonRecord({
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', geometry: { type: 'Point', coordinates: [1, 2] }, properties: {} },
      { type: 'Feature', geometry: null, properties: {} },
      { type: 'Feature', geometry: { type: 'Point', coordinates: [3, 4] }, properties: { b: 2 } },
    ],
  })
  assert.equal(fc.rows.length, 2)
  assert.equal(fc.bad, 1)

  assert.equal(rowsFromGeoJsonRecord({ type: 'FeatureCollection', features: 'x' }).bad, 1)
  assert.equal(rowsFromGeoJsonRecord({ type: 'Feature', geometry: null, properties: {} }).bad, 1)
  assert.equal(rowsFromGeoJsonRecord({ type: 'Point', coordinates: [1, 2] }).rows.length, 1)
  assert.equal(rowsFromGeoJsonRecord({ geometry: { type: 'LineString', coordinates: [[0, 0], [1, 1]] }, name: 'x' }).rows[0].properties.name, 'x')
  const lonlat = rowsFromGeoJsonRecord({ lng: '116.3', latitude: '39.9', label: 'p' })
  assert.equal(lonlat.rows.length, 1)
  assert.deepEqual(lonlat.rows[0].geometry, { type: 'Point', coordinates: [116.3, 39.9] })
  assert.equal(lonlat.rows[0].properties.label, 'p')
  assert.equal(rowsFromGeoJsonRecord({ lng: 'abc', lat: '39.9' }).bad, 1)
  assert.equal(rowsFromGeoJsonRecord('str').bad, 1)
  assert.equal(rowsFromGeoJsonRecord(null).bad, 1)
  assert.equal(rowsFromGeoJsonRecord([1, 2]).bad, 1)
  assert.equal(rowsFromGeoJsonRecord({}, 3).bad, 1)

  assert.equal(normalizeGeoJsonLineProp('x'), 'x')
  assert.equal(normalizeGeoJsonLineProp(2), 2)
  assert.equal(normalizeGeoJsonLineProp(null), null)
  assert.equal(isGeoJsonLinesGeometryType('Point'), true)
  assert.equal(isGeoJsonLinesGeometryType('MultiPolygon'), true)
  assert.equal(isGeoJsonLinesGeometryType('Nope'), false)
})

test('GeoJSONL：超过阈值分批入 DuckDB WKB 表（真实 DuckDbEngine） / large NDJSON batch inserts into DuckDB', async () => {
  const dir = tmpDir()
  try {
    const file = join(dir, 'many.ndjson')
    const lines = []
    for (let i = 0; i < 5; i++) {
      lines.push(JSON.stringify({ type: 'Feature', geometry: { type: 'Point', coordinates: [116 + i * 0.01, 39 + i * 0.01] }, properties: { name: `P${i}`, idx: i } }))
    }
    writeFileSync(file, lines.join('\n') + '\n')

    const engine = new DuckDbEngine({ papaparseThreshold: 2 })
    const { inspect } = await inspectSource(engine, file, { persistPlan: false })
    assert.equal(inspect.layers[0].featureCount, 5)
    const loaded = await loadSelectedLayers(engine, { inspect, realPath: file, fileName: 'many.ndjson', displayPath: file })
    assert.equal(loaded.layers.length, 1)
    const data = loaded.layers[0].data
    assert.equal(data.totalCount, 5)
    assert.equal(data.small, false)
    assert.equal(data.materialized, false)
    assert.ok(data.duckTable, '超过阈值应建 DuckDB WKB 表')
    assert.equal(data.duckGeom.column, '__wkb')
    assert.equal(data.duckGeom.format, 'wkb')
    assert.equal(data.geojson.features.length, 2, '阈值内行用于前端抽样展示')
    assert.equal(data.geojson.features[0].geometry.type, 'Point')
    assert.match(data.note, /抽样/)
    assert.ok(data.note.includes('geometry') || data.note.includes('坐标系'))
    const cols = await engine.run(`DESCRIBE ${data.duckTable}`)
    const colNames = cols.map((c) => String(c.column_name))
    assert.ok(colNames.includes('__rid') && colNames.includes('__wkb'))
    assert.ok(colNames.includes('name') && colNames.includes('idx'))
    const count = await engine.run(`SELECT COUNT(*) AS c FROM ${data.duckTable}`)
    assert.equal(Number(count[0].c), 5)
    const wkbCheck = await engine.run(`SELECT __wkb FROM ${data.duckTable} ORDER BY __rid LIMIT 1`)
    assert.ok(wkbCheck[0].__wkb instanceof Uint8Array)
    await engine.dropTable(data.duckTable)
    assert.equal(engine.tableNames().includes(data.duckTable), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
