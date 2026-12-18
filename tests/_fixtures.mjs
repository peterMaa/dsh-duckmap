/**
 * 自动化测试共用夹具生成器（纯 JS，不落库、不联网）：
 * MVT / MBTiles / PMTiles v3 / GPKG / FGB / KMZ / GeoParquet 等最小夹具。
 * Shared fixture builders for tests (pure JS, no network): MVT / MBTiles / PMTiles v3 / GPKG / FGB / KMZ / GeoParquet.
 */
import { DatabaseSync } from 'node:sqlite'
import { writeFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { PbfWriter } from 'pbf'
import { geojson as fgbGeojson } from 'flatgeobuf'
import { strToU8, zipSync } from 'fflate'
import wkx from 'wkx'
import { zxyToTileId as pmZxyToTileId } from 'pmtiles'

// ---- MVT 编码 / MVT encoding ----

function zigzag(n) {
  return ((n << 1) ^ (n >> 31)) >>> 0
}

function cmd(id, count) {
  return ((id & 0x7) | (count << 3)) >>> 0
}

function encodeGeometry(type, coords) {
  const out = []
  if (type === 'point') {
    const pts = Array.isArray(coords[0]) ? coords : [coords]
    out.push(cmd(1, pts.length))
    let cx = 0
    let cy = 0
    for (const [x, y] of pts) {
      out.push(zigzag(x - cx), zigzag(y - cy))
      cx = x
      cy = y
    }
  } else if (type === 'line') {
    const line = Array.isArray(coords[0][0]) ? coords[0] : coords
    out.push(cmd(1, 1), zigzag(line[0][0]), zigzag(line[0][1]))
    out.push(cmd(2, line.length - 1))
    let cx = line[0][0]
    let cy = line[0][1]
    for (let i = 1; i < line.length; i++) {
      out.push(zigzag(line[i][0] - cx), zigzag(line[i][1] - cy))
      cx = line[i][0]
      cy = line[i][1]
    }
  } else if (type === 'polygon') {
    const ring = Array.isArray(coords[0][0]) ? coords[0] : coords
    out.push(cmd(1, 1), zigzag(ring[0][0]), zigzag(ring[0][1]))
    out.push(cmd(2, ring.length - 1))
    let cx = ring[0][0]
    let cy = ring[0][1]
    for (let i = 1; i < ring.length; i++) {
      out.push(zigzag(ring[i][0] - cx), zigzag(ring[i][1] - cy))
      cx = ring[i][0]
      cy = ring[i][1]
    }
    out.push(cmd(7, 1))
  }
  return out
}

function encodeValue(v) {
  const w = new PbfWriter()
  if (typeof v === 'string') w.writeStringField(1, v)
  else if (typeof v === 'number') w.writeDoubleField(3, v)
  else if (typeof v === 'boolean') w.writeBooleanField(7, v)
  else w.writeStringField(1, String(v))
  return w.finish()
}

/**
 * 生成最小 MVT 瓦片字节。layers: [{ name, features: [{ id?, properties?, type: 'point'|'line'|'polygon', geometry }] }]
 * geometry 使用瓦片坐标（0..4096）。
 */
export function makeMvtTile(layers) {
  const tile = new PbfWriter()
  for (const layer of layers) {
    const layerW = new PbfWriter()
    layerW.writeVarintField(15, 2)
    layerW.writeStringField(1, layer.name)
    const keys = []
    const values = []
    const keyIndex = new Map()
    const valueIndex = new Map()
    const featureBufs = []
    for (const f of layer.features ?? []) {
      const props = f.properties ?? {}
      const tags = []
      for (const [k, v] of Object.entries(props)) {
        let ki = keyIndex.get(k)
        if (ki === undefined) {
          ki = keys.length
          keys.push(k)
          keyIndex.set(k, ki)
        }
        const vKey = `${typeof v}:${String(v)}`
        let vi = valueIndex.get(vKey)
        if (vi === undefined) {
          vi = values.length
          values.push(encodeValue(v))
          valueIndex.set(vKey, vi)
        }
        tags.push(ki, vi)
      }
      const fw = new PbfWriter()
      if (f.id !== undefined) fw.writeVarintField(1, f.id)
      if (tags.length) fw.writePackedVarint(2, tags)
      const typeCode = f.type === 'point' ? 1 : f.type === 'line' ? 2 : 3
      fw.writeVarintField(3, typeCode)
      fw.writePackedVarint(4, encodeGeometry(f.type, f.geometry))
      featureBufs.push(fw.finish())
    }
    for (const fb of featureBufs) layerW.writeBytesField(2, fb)
    for (const k of keys) layerW.writeStringField(3, k)
    for (const vb of values) layerW.writeBytesField(4, vb)
    layerW.writeVarintField(5, 4096)
    tile.writeBytesField(3, layerW.finish())
  }
  return tile.finish()
}

export function gzipBytes(bytes) {
  return new Uint8Array(gzipSync(bytes))
}

// ---- 最小合法 PNG / JPG / WebP 魔数 ----
export const PNG_TILE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
export const JPG_TILE = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1])
export const WEBP_TILE = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
])

// ---- MBTiles ----

/**
 * 生成 MBTiles SQLite 夹具。tiles: [{ z, x, y, data }]，y 为 XYZ 行号（默认按 TMS 翻转存储）。
 * opts.tms=false 时不翻转（写入原始 y）。
 */
export function makeMbtiles(filePath, { metadata = {}, tiles = [], tms = true, dropMetadataTable = false, viewTiles = false } = {}) {
  const db = new DatabaseSync(filePath)
  try {
    db.exec('PRAGMA journal_mode = DELETE')
    if (!dropMetadataTable) {
      db.exec('CREATE TABLE metadata (name TEXT, value TEXT)')
      const ins = db.prepare('INSERT INTO metadata (name, value) VALUES (?, ?)')
      for (const [k, v] of Object.entries(metadata)) {
        if (v !== undefined && v !== null) ins.run(k, String(v))
      }
    }
    if (viewTiles) {
      db.exec('CREATE TABLE _tiles_src (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB)')
      db.exec('CREATE VIEW tiles AS SELECT * FROM _tiles_src')
    } else {
      db.exec('CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB)')
    }
    const target = viewTiles ? '_tiles_src' : 'tiles'
    const ins = db.prepare(`INSERT INTO ${target} (zoom_level, tile_column, tile_row, tile_data) VALUES (?, ?, ?, ?)`)
    for (const t of tiles) {
      const row = tms ? (2 ** t.z) - 1 - t.y : t.y
      const data = t.data == null ? null : Buffer.from(t.data)
      ins.run(t.z, t.x, row, data)
    }
  } finally {
    db.close()
  }
  return filePath
}

// ---- PMTiles v3 ----

function writeVarintTo(arr, val) {
  let v = val >>> 0
  while (v > 0x7f) {
    arr.push((v & 0x7f) | 0x80)
    v >>>= 7
  }
  arr.push(v)
}

function encodeDirectory(entries) {
  const out = []
  writeVarintTo(out, entries.length)
  let prev = 0
  for (const e of entries) {
    writeVarintTo(out, e.tileId - prev)
    prev = e.tileId
  }
  for (const e of entries) writeVarintTo(out, e.runLength)
  for (const e of entries) writeVarintTo(out, e.length)
  for (const e of entries) writeVarintTo(out, e.offset + 1)
  return new Uint8Array(out)
}

function writeU64LE(view, offset, value) {
  const big = BigInt(value)
  view.setUint32(offset, Number(big & 0xffffffffn), true)
  view.setUint32(offset + 4, Number((big >> 32n) & 0xffffffffn), true)
}

/** Hilbert tileId 计算（直接复用 pmtiles 官方实现）。 */
export function zxyToTileId(z, x, y) {
  return pmZxyToTileId(z, x, y)
}

/**
 * 生成最小 PMTiles v3 归档。
 * opts: { tileType, tileCompression, internalCompression?, metadata, tiles:[{z,x,y,data}], minZoom?, maxZoom?, paddingBytes? }
 * tileType: 1=Mvt 2=Png 3=Jpeg 4=Webp；compression: 1=None 2=Gzip 3=Brotli 4=Zstd
 */
export function makePmtiles(filePath, opts = {}) {
  const {
    tileType = 2,
    tileCompression = 1,
    internalCompression = 1,
    metadata = {},
    tiles = [],
    minZoom = 0,
    maxZoom = 0,
    bounds = [-180, -85.05112878, 180, 85.05112878],
    centerZoom = 0,
    centerLon = 0,
    centerLat = 0,
    paddingBytes = 0,
    rootDirOverride = null,
  } = opts
  const entries = tiles.map((t) => ({ ...t, tileId: zxyToTileId(t.z, t.x, t.y) }))
  entries.sort((a, b) => a.tileId - b.tileId)
  let dataOffset = 0
  const tileDataChunks = []
  const dirEntries = []
  for (const t of entries) {
    let bytes = new Uint8Array(t.data)
    if (tileCompression === 2) bytes = gzipBytes(bytes)
    tileDataChunks.push(bytes)
    dirEntries.push({ tileId: t.tileId, offset: dataOffset, length: bytes.byteLength, runLength: 1 })
    dataOffset += bytes.byteLength
  }
  const tileData = Buffer.concat(tileDataChunks.map((c) => Buffer.from(c)))
  let rootDir = rootDirOverride ?? encodeDirectory(dirEntries)
  if (internalCompression === 2) rootDir = gzipBytes(rootDir)
  const metaBytes = new Uint8Array(Buffer.from(JSON.stringify(metadata), 'utf8'))
  const metadataOut = internalCompression === 2 ? gzipBytes(metaBytes) : metaBytes

  const rootOffset = 127
  const metaOffset = rootOffset + rootDir.byteLength
  const tileOffset = metaOffset + metadataOut.byteLength
  const fileLen = tileOffset + tileData.byteLength + paddingBytes
  const buf = Buffer.alloc(fileLen)
  buf.write('PMTiles', 0, 'ascii')
  buf.writeUInt8(3, 7)
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  writeU64LE(view, 8, rootOffset)
  writeU64LE(view, 16, rootDir.byteLength)
  writeU64LE(view, 24, metaOffset)
  writeU64LE(view, 32, metadataOut.byteLength)
  writeU64LE(view, 40, tileOffset + tileData.byteLength) // leafDirectoryOffset (empty)
  writeU64LE(view, 48, 0)
  writeU64LE(view, 56, tileOffset)
  writeU64LE(view, 64, tileData.byteLength)
  writeU64LE(view, 72, entries.length)
  writeU64LE(view, 80, entries.length)
  writeU64LE(view, 88, tileData.byteLength > 0 ? entries.length : 0)
  view.setUint8(96, 1) // clustered
  view.setUint8(97, internalCompression)
  view.setUint8(98, tileCompression)
  view.setUint8(99, tileType)
  view.setUint8(100, minZoom)
  view.setUint8(101, maxZoom)
  view.setInt32(102, Math.round(bounds[0] * 1e7), true)
  view.setInt32(106, Math.round(bounds[1] * 1e7), true)
  view.setInt32(110, Math.round(bounds[2] * 1e7), true)
  view.setInt32(114, Math.round(bounds[3] * 1e7), true)
  view.setUint8(118, centerZoom)
  view.setInt32(119, Math.round(centerLon * 1e7), true)
  view.setInt32(123, Math.round(centerLat * 1e7), true)
  buf.set(rootDir, rootOffset)
  buf.set(metadataOut, metaOffset)
  buf.set(tileData, tileOffset)
  writeFileSync(filePath, buf)
  return filePath
}

// ---- GPKG ----

/** 生成 GPKG 二进制几何 blob：GP header + 可选 envelope + WKB。 */
export function makeGpkgBlob(geom, srsId = 4326, envelopeType = 0) {
  const wkb = wkx.Geometry.parseGeoJSON(geom).toWkb()
  const envCount = envelopeType === 1 ? 4 : envelopeType === 2 || envelopeType === 3 ? 6 : envelopeType === 4 ? 8 : 0
  const headerLen = 8 + envCount * 8
  const out = Buffer.alloc(headerLen + wkb.byteLength)
  out[0] = 0x47 // 'G'
  out[1] = 0x50 // 'P'
  out[2] = 0 // version
  out[3] = 0x01 | (envelopeType << 1) // little-endian + envelope type
  out.writeInt32LE(srsId, 4)
  if (envCount > 0) {
    // 取几何首坐标构造简单 bbox / simple bbox from first coordinate
    const first = (() => {
      const stack = [geom.coordinates]
      let cur = geom.coordinates
      while (Array.isArray(cur) && Array.isArray(cur[0])) cur = cur[0]
      void stack
      return cur
    })()
    const [x, y] = first
    let off = 8
    out.writeDoubleLE(x, off); off += 8
    out.writeDoubleLE(x, off); off += 8
    out.writeDoubleLE(y, off); off += 8
    out.writeDoubleLE(y, off); off += 8
  }
  out.set(Buffer.from(wkb), headerLen)
  return new Uint8Array(out)
}

/**
 * 生成 GPKG SQLite 夹具。layers: [{ name, geometryType, srsId?, fields?: [{name,type}], rows: [{ geometry, props }], envelopeType?, contentDataType? }]
 * extraNonSpatial: 已通过 layers 中 geometryType:'Table' 或 contentDataType != 'features' 表达。
 */
export function makeGpkg(filePath, { layers = [], srs = [], extraContents = [] } = {}) {
  const db = new DatabaseSync(filePath)
  try {
    db.exec(`CREATE TABLE gpkg_spatial_ref_sys (
      srs_name TEXT NOT NULL, srs_id INTEGER NOT NULL PRIMARY KEY, organization TEXT NOT NULL,
      organization_coordsys_id INTEGER NOT NULL, definition TEXT NOT NULL, description TEXT)`)
    const defaultSrs = [
      { srs_id: 4326, organization: 'EPSG', organization_coordsys_id: 4326, definition: 'GEOGCS["WGS 84"]' },
      { srs_id: 3857, organization: 'EPSG', organization_coordsys_id: 3857, definition: 'PROJCS["WGS 84 / Pseudo-Mercator"]' },
      { srs_id: -1, organization: 'NONE', organization_coordsys_id: -1, definition: 'undefined' },
      { srs_id: 0, organization: 'NONE', organization_coordsys_id: 0, definition: 'undefined' },
      ...srs,
    ]
    const insSrs = db.prepare('INSERT OR REPLACE INTO gpkg_spatial_ref_sys (srs_name, srs_id, organization, organization_coordsys_id, definition, description) VALUES (?, ?, ?, ?, ?, ?)')
    for (const s of defaultSrs) insSrs.run(`srs_${s.srs_id}`, s.srs_id, s.organization, s.organization_coordsys_id, s.definition, '')

    db.exec('CREATE TABLE gpkg_contents (table_name TEXT NOT NULL PRIMARY KEY, data_type TEXT NOT NULL, identifier TEXT, description TEXT DEFAULT \'\', last_change DATETIME NOT NULL DEFAULT (strftime(\'%Y-%m-%dT%H:%M:%fZ\',\'now\')), min_x DOUBLE, min_y DOUBLE, max_x DOUBLE, max_y DOUBLE, srs_id INTEGER)')
    db.exec('CREATE TABLE gpkg_geometry_columns (table_name TEXT NOT NULL, column_name TEXT NOT NULL, geometry_type_name TEXT NOT NULL, srs_id INTEGER NOT NULL, z TINYINT NOT NULL, m TINYINT NOT NULL, CONSTRAINT pk_geom_cols PRIMARY KEY (table_name, column_name))')
    const insContents = db.prepare('INSERT INTO gpkg_contents (table_name, data_type, identifier, description, srs_id, min_x, min_y, max_x, max_y) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    const insGeomCol = db.prepare('INSERT INTO gpkg_geometry_columns (table_name, column_name, geometry_type_name, srs_id, z, m) VALUES (?, ?, ?, ?, 0, 0)')

    for (const layer of layers) {
      const dataType = layer.contentDataType ?? (layer.geometryType === 'Table' ? 'attributes' : 'features')
      insContents.run(layer.name, dataType, layer.title ?? layer.name, layer.description ?? '', layer.srsId ?? 4326,
        layer.bbox ? layer.bbox[0] : null, layer.bbox ? layer.bbox[1] : null, layer.bbox ? layer.bbox[2] : null, layer.bbox ? layer.bbox[3] : null)
      if (dataType !== 'features') {
        db.exec(`CREATE TABLE "${layer.name.replace(/"/g, '""')}" (id INTEGER PRIMARY KEY, name TEXT)`)
        continue
      }
      if (!layer.missingGeomColumns) {
        insGeomCol.run(layer.name, layer.geomColumn ?? 'geom', layer.geometryType ?? 'GEOMETRY', layer.srsId ?? 4326)
      }
      if (layer.missingTable) continue
      const fieldDefs = (layer.fields ?? [{ name: 'name', type: 'TEXT' }]).map((f) => `"${f.name.replace(/"/g, '""')}" ${f.type ?? 'TEXT'}`)
      const cols = ['fid INTEGER PRIMARY KEY AUTOINCREMENT', `"${layer.geomColumn ?? 'geom'}" BLOB`, ...fieldDefs]
      db.exec(`CREATE TABLE "${layer.name.replace(/"/g, '""')}" (${cols.join(', ')})`)
      const fieldNames = (layer.fields ?? [{ name: 'name', type: 'TEXT' }]).map((f) => f.name)
      const insRow = db.prepare(`INSERT INTO "${layer.name.replace(/"/g, '""')}" ("${layer.geomColumn ?? 'geom'}", ${fieldNames.map((n) => `"${n}"`).join(', ')}) VALUES (?, ${fieldNames.map(() => '?').join(', ')})`)
      for (const row of layer.rows ?? []) {
        const blob = row.geometry ? makeGpkgBlob(row.geometry, layer.srsId ?? 4326, layer.envelopeType ?? 0) : null
        insRow.run(blob, ...fieldNames.map((n) => row.props?.[n] ?? null))
      }
    }
    for (const c of extraContents) {
      insContents.run(c.table_name, c.data_type ?? 'tiles', c.identifier ?? c.table_name, '', c.srs_id ?? 0, null, null, null, null)
    }
  } finally {
    db.close()
  }
  return filePath
}

// ---- FGB ----

export function makeFgb(filePath, fc, crsCode = 4326) {
  const bytes = fgbGeojson.serialize(fc, crsCode)
  writeFileSync(filePath, Buffer.from(bytes))
  return filePath
}

// ---- KMZ ----

export function makeKmz(entries) {
  const zipEntries = {}
  for (const [name, content] of Object.entries(entries)) {
    zipEntries[name] = typeof content === 'string' ? strToU8(content) : content
  }
  return zipSync(zipEntries)
}

// ---- WKB / KML / GPX 文本 ----

export function wkbHex(geom) {
  return Buffer.from(wkx.Geometry.parseGeoJSON(geom).toWkb()).toString('hex').toUpperCase()
}

export function sampleKml() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2">
  <Document>
    <Placemark>
      <name>点A</name>
      <description>desc-a</description>
      <ExtendedData><Data name="code"><value>P1</value></Data></ExtendedData>
      <Point><coordinates>116.39,39.90,0</coordinates></Point>
    </Placemark>
    <Placemark>
      <name>线B</name>
      <LineString><coordinates>116.30,39.80 116.40,39.90</coordinates></LineString>
    </Placemark>
    <Placemark>
      <name>面C</name>
      <Polygon><outerBoundaryIs><LinearRing><coordinates>116.3,39.9 116.4,39.9 116.4,40.0 116.3,40.0 116.3,39.9</coordinates></LinearRing></outerBoundaryIs></Polygon>
    </Placemark>
    <Placemark>
      <name>多几何D</name>
      <MultiGeometry>
        <Point><coordinates>116.5,39.5</coordinates></Point>
        <Point><coordinates>116.6,39.6</coordinates></Point>
      </MultiGeometry>
    </Placemark>
  </Document>
</kml>`
}

export function sampleGpx() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1">
  <wpt lat="39.90" lon="116.39"><name>W1</name><ele>43.5</ele></wpt>
  <wpt lat="39.91" lon="116.40"><name>W2</name></wpt>
  <trk><name>T1</name><trkseg>
    <trkpt lat="39.8" lon="116.3"/><trkpt lat="39.9" lon="116.4"/>
  </trkseg><trkseg>
    <trkpt lat="39.7" lon="116.2"/><trkpt lat="39.75" lon="116.25"/>
  </trkseg></trk>
  <rte><name>R1</name><rtept lat="39.6" lon="116.1"/><rtept lat="39.65" lon="116.15"/></rte>
</gpx>`
}

export function sampleTopology(objectCount = 2) {
  const objects = {
    pts: {
      type: 'GeometryCollection',
      geometries: [
        { type: 'Point', coordinates: [116.3, 39.9], properties: { name: 'A', score: 1 } },
        { type: 'Point', coordinates: [116.4, 39.95], properties: { name: 'B', score: 2 } },
      ],
    },
    roads: {
      type: 'GeometryCollection',
      geometries: [
        { type: 'LineString', arcs: [0], properties: { name: 'Main' } },
      ],
    },
  }
  for (let i = 2; i < objectCount; i++) {
    objects[`layer_${i}`] = {
      type: 'GeometryCollection',
      geometries: [
        { type: 'Point', coordinates: [116 + i * 0.01, 39 + i * 0.01], properties: { idx: i } },
      ],
    }
  }
  return {
    type: 'Topology',
    objects,
    arcs: [
      [[116.3, 39.9], [116.5, 40.0]],
    ],
  }
}

// ---- GeoParquet ----

/** 用 DuckDB 引擎写一个带 geo 元数据的 parquet 文件（WKB BLOB 列）。 */
export async function makeGeoParquet(engine, filePath, { geo, rows, columns = ['id', 'name'], blobColumn = 'geometry', plain = false } = {}) {
  const esc = (s) => String(s).replace(/'/g, "''")
  const selects = []
  for (const r of rows ?? [{ id: 1, name: 'A', geometry: { type: 'Point', coordinates: [116.3, 39.9] } }]) {
    const exprs = [`${r.id} AS id`, `'${esc(r.name)}' AS name`]
    if (r.geometry) exprs.push(`from_hex('${wkbHex(r.geometry)}')::BLOB AS ${blobColumn}`)
    selects.push(`SELECT ${exprs.join(', ')}`)
  }
  const sqlRows = selects.join(' UNION ALL ')
  const metaClause = plain || !geo ? '' : `, KV_METADATA {geo: '${esc(JSON.stringify(geo))}'}`
  await engine.run(`COPY (${sqlRows}) TO '${esc(filePath)}' (FORMAT PARQUET${metaClause})`)
  return filePath
}
