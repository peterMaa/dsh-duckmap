import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  ALL_GIS_EXTS,
  NEW_SPATIAL_EXTS,
  SNIFF_HEAD_BYTES,
  extractXmlRoot,
  extOf,
  formatFromExt,
  looksLikeGdbDir,
  probeSqliteKind,
  sniffFile,
  sniffHead,
} from '../lib/formats/sniff.js'
import { TileArchiveError } from '../lib/tiles/errors.js'
import { makeFgb, makeGpkg, makeKmz, makeMbtiles, makePmtiles, sampleGpx, sampleKml } from './_fixtures.mjs'

function tmpDir() {
  return mkdtempSync(join(tmpdir(), 'duckmap-sniff-'))
}

const enc = (s) => Buffer.from(s, 'utf8')

test('sniffHead：SQLite magic 按 sqliteKind 区分 MBTiles / GPKG / 其他 / SQLite magic distinguishes MBTiles/GPKG/other', () => {
  const sqlite = Buffer.concat([enc('SQLite format 3\u0000'), Buffer.alloc(100)])
  const mb = sniffHead(sqlite, 'x.bin', { sqliteKind: 'mbtiles' })
  assert.equal(mb.format, 'mbtiles')
  assert.equal(mb.basis, 'magic')
  assert.equal(mb.magicKind, 'sqlite')
  assert.equal(mb.sqliteKind, 'mbtiles')

  const gp = sniffHead(sqlite, 'x.bin', { sqliteKind: 'gpkg' })
  assert.equal(gp.format, 'gpkg')
  assert.equal(gp.sqliteKind, 'gpkg')

  const other = sniffHead(sqlite, 'x.db', { sqliteKind: 'other' })
  assert.equal(other.format, 'unknown')
  assert.equal(other.basis, 'magic')
  assert.match(other.reason, /不是 MBTiles 或 GPKG/)

  // 内容优先于扩展名：.mbtiles 但实际是 GPKG / content wins over extension
  assert.equal(sniffHead(sqlite, 'wrong.mbtiles', { sqliteKind: 'gpkg' }).format, 'gpkg')
  assert.equal(sniffHead(sqlite, 'wrong.gpkg', { sqliteKind: 'mbtiles' }).format, 'mbtiles')
  // 扩展名提示但 sqliteKind=other 时保留扩展名并说明 / ext hint with reason when kind=other
  const hinted = sniffHead(sqlite, 'x.mbtiles', { sqliteKind: 'other' })
  assert.equal(hinted.format, 'mbtiles')
  assert.match(hinted.reason, /缺少 MBTiles 瓦片表/)
  // 纯字节（未探测）按扩展名提示，否则 unknown / bytes-only fallback
  assert.equal(sniffHead(sqlite, 'x.gpkg').format, 'gpkg')
  assert.equal(sniffHead(sqlite, 'x.mbtiles').format, 'mbtiles')
  assert.equal(sniffHead(sqlite, 'x.bin').format, 'unknown')
})

test('sniffHead：PMTiles / Parquet / FGB / ZIP 魔数识别 / magic detection for PMTiles, Parquet, FGB, ZIP', () => {
  const pm = sniffHead(enc('PMTiles\x03'.padEnd(64, '\u0000')), 'tile.bin')
  assert.equal(pm.format, 'pmtiles')
  assert.equal(pm.magicKind, 'pmtiles')
  assert.equal(pm.basis, 'magic')

  const pq = sniffHead(Buffer.concat([enc('PAR1'), Buffer.alloc(32)]), 'noext')
  assert.equal(pq.format, 'geoparquet')
  assert.equal(pq.magicKind, 'parquet')

  const fgb = sniffHead(new Uint8Array([0x66, 0x67, 0x62, 0x03, 0x66, 0x67, 0x62, 0x00, 1, 2]), 'data.bin')
  assert.equal(fgb.format, 'fgb')
  assert.equal(fgb.magicKind, 'fgb')

  const zip = sniffHead(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]), 'a.bin')
  assert.equal(zip.format, 'zip')
  assert.equal(zip.magicKind, 'zip')
  // 扩展名细分：KMZ / RGIS；其余 ZIP 归 zip / ext refinement
  assert.equal(sniffHead(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), 'x.kmz').format, 'kmz')
  assert.equal(sniffHead(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), 'x.rgis').format, 'rgis')
  assert.equal(sniffHead(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), 'x.rgispkg').format, 'rgis')
  assert.equal(sniffHead(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), 'x.zip').format, 'zip')
  // 伪 ZIP 扩展名但非 ZIP 内容按内容判定 / fake zip ext with non-zip content
  const fakeZip = sniffHead(enc('hello world not a zip'), 'x.zip')
  assert.equal(fakeZip.format, 'unknown')
})

test('sniffHead：XML 根元素 KML/GPX；未知根报错 / XML root KML/GPX and unknown root reason', () => {
  const kml = sniffHead(enc('<?xml version="1.0"?>\n<!-- c -->\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document/></kml>'), 'renamed.dat')
  assert.equal(kml.format, 'kml')
  assert.equal(kml.basis, 'content')
  assert.equal(kml.magicKind, 'xml')
  assert.equal(kml.xmlRoot, 'kml')
  const gpx = sniffHead(enc('<gpx version="1.1"><wpt lat="1" lon="2"/></gpx>'), 'track.bin')
  assert.equal(gpx.format, 'gpx')
  assert.equal(gpx.xmlRoot, 'gpx')
  // 带 BOM / 命名空间前缀 / BOM+注释 / BOM, namespace prefix, comment
  assert.equal(sniffHead(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), enc('<?xml version="1.0"?><kml:gpx xmlns:kml="x"></kml:gpx>')]), 'a.xml').format, 'gpx')
  const unknownXml = sniffHead(enc('<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>'), 'a.dat')
  assert.equal(unknownXml.format, 'unknown')
  assert.equal(unknownXml.xmlRoot, 'svg')
  assert.match(unknownXml.reason, /不支持的 XML 根元素 <svg>/)
})

test('extractXmlRoot：BOM / XML 声明 / 注释 / DOCTYPE / 命名空间 / extractXmlRoot variants', () => {
  assert.equal(extractXmlRoot('<?xml version="1.0"?><kml><a/></kml>'), 'kml')
  assert.equal(extractXmlRoot('﻿  <!-- hi --><GPX:gpx></GPX:gpx>'), 'gpx')
  assert.equal(extractXmlRoot('<!DOCTYPE kml><kml></kml>'), 'kml')
  assert.equal(extractXmlRoot('not xml'), null)
  assert.equal(extractXmlRoot(''), null)
})

test('sniffHead：TopoJSON / GeoJSON / GeoJSONL / NDJSON / RS 分隔判定 / JSON family classification', () => {
  const topo = JSON.stringify({ type: 'Topology', objects: { a: { type: 'GeometryCollection', geometries: [] } }, arcs: [] })
  const t = sniffHead(enc(topo), 'data.dat')
  assert.equal(t.format, 'topojson')
  assert.equal(t.basis, 'content')
  assert.equal(t.jsonKind, 'topojson')

  const gj = JSON.stringify({ type: 'FeatureCollection', features: [] })
  const g = sniffHead(enc(gj), 'noext')
  assert.equal(g.format, 'geojson')
  assert.equal(g.jsonKind, 'geojson')

  const nd = `${JSON.stringify({ type: 'Feature', geometry: { type: 'Point', coordinates: [1, 2] }, properties: {} })}\n${JSON.stringify({ type: 'Feature', geometry: { type: 'Point', coordinates: [3, 4] }, properties: {} })}\n`
  const n = sniffHead(enc(nd), 'data.log')
  assert.equal(n.format, 'geojsonl')
  assert.equal(n.jsonKind, 'geojsonl')

  const rs = `\u001e${JSON.stringify({ type: 'Point', coordinates: [1, 2] })}\u001e`
  assert.equal(sniffHead(enc(rs), 'x.txt').format, 'geojsonl')

  // 单行 JSONL 依扩展名 / single-feature line requires jsonl extension
  const one = JSON.stringify({ type: 'Feature', geometry: { type: 'Point', coordinates: [1, 2] }, properties: {} })
  assert.equal(sniffHead(enc(one), 'pts.ndjson').format, 'geojsonl')
  assert.equal(sniffHead(enc(one), 'pts.geojson').format, 'geojson')
  assert.equal(sniffHead(enc('{"hello": 1}'), 'x.bin').format, 'unknown')

  // 大 GeoJSON 头部截断：无完整 JSON 时按扩展名兜底 / truncated large GeoJSON falls back to ext
  const truncated = `{"type":"FeatureCollection","features":[${JSON.stringify({ type: 'Feature', geometry: { type: 'Point', coordinates: [1, 2] }, properties: { pad: 'x'.repeat(200) } })}`
  assert.equal(sniffHead(enc(truncated), 'big.geojson').format, 'geojson')
  assert.equal(sniffHead(enc('{"type":"Feature","properties":{},"geometry":null}'), 'a.geojson').jsonKind, 'geojson')
})

test('sniffHead：TAB/MIF 文本头、CSV 兜底、空文件、目录与未知格式 / TAB/MIF headers, CSV fallback, empty, directories, unknown', () => {
  assert.equal(sniffHead(enc('!table\n'), 'a.txt').format, 'tab')
  assert.equal(sniffHead(enc('!version 300\n'), 'a.dat').format, 'tab')
  assert.equal(sniffHead(enc('Version 450\n'), 'a.dat').format, 'mif')
  assert.equal(sniffHead(enc('!charset "WindowsChinese"\n'), 'x.dat').format, 'mif')
  assert.equal(sniffHead(enc('id,name\n1,a\n'), 'poi.csv').format, 'csv')
  assert.equal(sniffHead(enc('id\tname\n1\ta\n'), 'poi.tsv').format, 'csv')
  assert.equal(sniffHead(enc('garbage text here'), 'weird.mbtiles').format, 'unknown')
  assert.match(sniffHead(enc('garbage text here'), 'weird.mbtiles').reason, /内容与扩展名/)

  const empty = sniffHead(new Uint8Array(0), 'x.geojson', { size: 0 })
  assert.equal(empty.basis, 'empty')
  assert.equal(empty.magicKind, 'empty')
  assert.equal(empty.format, 'geojson')

  const unknown = sniffHead(enc('garbage binary \u0001\u0002'), 'noext')
  assert.equal(unknown.format, 'unknown')
  assert.equal(unknown.basis, 'unknown')

  const dir = sniffHead(new Uint8Array(0), 'data.gdb', { isDirectory: true })
  assert.equal(dir.format, 'gdb')
  assert.equal(dir.isDirectory, true)
  const dirByHint = sniffHead(new Uint8Array(0), 'data.bin', { isDirectory: true, dirHintGdb: true })
  assert.equal(dirByHint.format, 'gdb')
  assert.equal(dirByHint.basis, 'content')
  const dirOther = sniffHead(new Uint8Array(0), 'folder', { isDirectory: true })
  assert.equal(dirOther.format, 'unknown')
  assert.match(dirOther.reason, /目录/)
})

test('extOf / formatFromExt / 扩展名映射 / extension mapping', () => {
  assert.equal(extOf('/a/b/CITY.GeoJSON'), 'geojson')
  assert.equal(extOf('noext'), '')
  assert.equal(formatFromExt('mbtiles'), 'mbtiles')
  assert.equal(formatFromExt('pmtiles'), 'pmtiles')
  assert.equal(formatFromExt('gpkg'), 'gpkg')
  assert.equal(formatFromExt('parquet'), 'geoparquet')
  assert.equal(formatFromExt('geoparquet'), 'geoparquet')
  assert.equal(formatFromExt('fgb'), 'fgb')
  assert.equal(formatFromExt('kml'), 'kml')
  assert.equal(formatFromExt('kmz'), 'kmz')
  assert.equal(formatFromExt('gpx'), 'gpx')
  assert.equal(formatFromExt('topojson'), 'topojson')
  assert.equal(formatFromExt('geojsonl'), 'geojsonl')
  assert.equal(formatFromExt('geojsonseq'), 'geojsonl')
  assert.equal(formatFromExt('ndjson'), 'geojsonl')
  assert.equal(formatFromExt('jsonl'), 'geojsonl')
  assert.equal(formatFromExt('tab'), 'tab')
  assert.equal(formatFromExt('mif'), 'mif')
  assert.equal(formatFromExt('gdb'), 'gdb')
  assert.equal(formatFromExt('rgis'), 'rgis')
  assert.equal(formatFromExt('unknown'), null)
  assert.ok(NEW_SPATIAL_EXTS.includes('mbtiles') && NEW_SPATIAL_EXTS.includes('ndjson'))
  for (const e of ['csv', 'shp', 'geojson', 'mbtiles', 'pmtiles', 'gpkg', 'parquet', 'fgb', 'kml', 'kmz', 'gpx', 'topojson', 'ndjson', 'tab', 'mif', 'gdb']) {
    assert.ok(ALL_GIS_EXTS.includes(e), `ALL_GIS_EXTS 应包含 ${e}`)
  }
  assert.equal(SNIFF_HEAD_BYTES, 64 * 1024)
})

test('sniffFile：按文件内容嗅探真实夹具（SQLite 家族/PMTiles/Parquet/KML/GPX/空文件/目录） / sniffFile over real fixtures', async () => {
  const dir = tmpDir()
  try {
    const mb = makeMbtiles(join(dir, 'tile.mbtiles'), { metadata: { format: 'png' }, tiles: [{ z: 0, x: 0, y: 0, data: Buffer.from([1, 2, 3]) }] })
    const mbSniff = await sniffFile(mb)
    assert.equal(mbSniff.format, 'mbtiles')
    assert.equal(mbSniff.sqliteKind, 'mbtiles')
    // 无扩展名同样识别 / no extension still detected
    const mbNoExt = join(dir, 'tile-noext')
    writeFileSync(mbNoExt, readFileSync(mb))
    assert.equal((await sniffFile(mbNoExt)).format, 'mbtiles')

    const gpkg = makeGpkg(join(dir, 'data.gpkg'), {
      layers: [{ name: 'pts', geometryType: 'POINT', rows: [{ geometry: { type: 'Point', coordinates: [1, 2] }, props: { name: 'a' } }] }],
    })
    const gpSniff = await sniffFile(gpkg)
    assert.equal(gpSniff.format, 'gpkg')
    assert.equal(gpSniff.sqliteKind, 'gpkg')

    const otherSqlite = join(dir, 'other.db')
    const db = new DatabaseSync(otherSqlite)
    db.exec('CREATE TABLE foo (id INTEGER)')
    db.close()
    assert.equal(probeSqliteKind(otherSqlite), 'other')
    assert.equal((await sniffFile(otherSqlite)).format, 'unknown')

    const pm = makePmtiles(join(dir, 'tiles.bin'), { tileType: 2, tileCompression: 1, tiles: [{ z: 0, x: 0, y: 0, data: Buffer.from([1]) }] })
    const pmSniff = await sniffFile(pm)
    assert.equal(pmSniff.format, 'pmtiles')
    assert.equal(pmSniff.magicKind, 'pmtiles')

    const pq = join(dir, 'data.bin')
    writeFileSync(pq, Buffer.concat([enc('PAR1'), Buffer.alloc(16, 7)]))
    assert.equal((await sniffFile(pq)).format, 'geoparquet')

    const fgb = makeFgb(join(dir, 'pts.bin'), {
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [1, 2] }, properties: { name: 'a' } }],
    }, 4326)
    assert.equal((await sniffFile(fgb)).format, 'fgb')

    const kmzPath = join(dir, 'doc.kmz')
    writeFileSync(kmzPath, makeKmz({ 'doc.kml': sampleKml() }))
    const kmzSniff = await sniffFile(kmzPath)
    assert.equal(kmzSniff.format, 'kmz')
    assert.equal(kmzSniff.magicKind, 'zip')

    const kmlWrongExt = join(dir, 'stuff.xlsx')
    writeFileSync(kmlWrongExt, sampleKml())
    const kSniff = await sniffFile(kmlWrongExt)
    assert.equal(kSniff.format, 'kml')
    assert.equal(kSniff.basis, 'content')
    assert.equal(kSniff.xmlRoot, 'kml')

    const gpxNoExt = join(dir, 'trackfile')
    writeFileSync(gpxNoExt, sampleGpx())
    assert.equal((await sniffFile(gpxNoExt)).format, 'gpx')

    const topoWrong = join(dir, 'topo.txt')
    writeFileSync(topoWrong, JSON.stringify({ type: 'Topology', objects: {}, arcs: [] }))
    assert.equal((await sniffFile(topoWrong)).format, 'topojson')

    const ndWrong = join(dir, 'points.dat')
    writeFileSync(ndWrong, `${JSON.stringify({ type: 'Point', coordinates: [1, 2] })}\n${JSON.stringify({ type: 'Point', coordinates: [3, 4] })}\n`)
    assert.equal((await sniffFile(ndWrong)).format, 'geojsonl')

    const empty = join(dir, 'empty.geojson')
    writeFileSync(empty, '')
    const emptySniff = await sniffFile(empty)
    assert.equal(emptySniff.basis, 'empty')
    assert.equal(emptySniff.magicKind, 'empty')

    // 目录：.gdb 与内容提示 / directories
    const gdbDir = join(dir, 'park.gdb')
    mkdirSync(gdbDir)
    assert.equal(await looksLikeGdbDir(gdbDir), false)
    writeFileSync(join(gdbDir, 'a00000001.gdbtable'), Buffer.from('gdb'))
    assert.equal(await looksLikeGdbDir(gdbDir), true)
    const gdbSniff = await sniffFile(gdbDir)
    assert.equal(gdbSniff.format, 'gdb')
    assert.equal(gdbSniff.isDirectory, true)
    const gdbRenamed = join(dir, 'parkdir')
    mkdirSync(gdbRenamed)
    writeFileSync(join(gdbRenamed, 'timestamps'), 'x')
    const renamedSniff = await sniffFile(gdbRenamed)
    assert.equal(renamedSniff.format, 'gdb')
    assert.equal(renamedSniff.basis, 'content')

    // 不存在文件 / missing file
    await assert.rejects(sniffFile(join(dir, 'nope.mbtiles')), (err) => {
      assert.ok(err instanceof TileArchiveError)
      assert.equal(err.code, 'FILE_NOT_FOUND')
      return true
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
