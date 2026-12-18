import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openMbtiles, quickProbeMbtiles } from '../lib/tiles/mbtiles.js'
import { TileArchiveError } from '../lib/tiles/errors.js'
import { TileCorruptError, decodeVectorTileLayers, parseVectorTile } from '../lib/tiles/mvt.js'
import {
  __resetTileArchivesForTests,
  attachTileLayerRef,
  getTileArchiveDebugState,
  getTileBytesByToken,
  hasTileArchiveToken,
  registerTileArchive,
  releaseTileLayer,
  releaseTileToken,
} from '../lib/tiles/archive-manager.js'
import { PNG_TILE, JPG_TILE, WEBP_TILE, gzipBytes, makeMbtiles, makeMvtTile } from './_fixtures.mjs'

function tmpDir() {
  return mkdtempSync(join(tmpdir(), 'duckmap-mbtiles-'))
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
    features: [
      { id: 10, type: 'point', geometry: [500, 500], properties: { name: 'Cafe', open: true } },
    ],
  },
])

test('openMbtiles：只读打开并解析 metadata（name/description/attribution/version/bounds/zoom/format） / metadata parsing', async () => {
  const dir = tmpDir()
  try {
    const file = makeMbtiles(join(dir, 'm.mbtiles'), {
      metadata: {
        name: '北京瓦片',
        description: 'desc here',
        attribution: '© test',
        version: '1.2.3',
        format: 'png',
        bounds: '116.3,39.8,116.5,40.0',
        minzoom: '2',
        maxzoom: '12',
        center: '116.4,39.9,10',
      },
      tiles: [{ z: 2, x: 0, y: 0, data: PNG_TILE }],
    })
    const h = await openMbtiles(file)
    try {
      assert.equal(h.provider, 'mbtiles')
      assert.equal(h.closed, false)
      assert.equal(h.metadata.name, '北京瓦片')
      assert.equal(h.metadata.description, 'desc here')
      assert.equal(h.metadata.attribution, '© test')
      assert.equal(h.metadata.version, '1.2.3')
      assert.equal(h.metadata.format, 'png')
      assert.equal(h.metadata.tileKind, 'raster')
      assert.equal(h.metadata.tileSize, 256)
      assert.equal(h.metadata.scheme, 'tms')
      assert.deepEqual(h.metadata.bounds, [116.3, 39.8, 116.5, 40.0])
      assert.equal(h.metadata.minzoom, 2)
      assert.equal(h.metadata.maxzoom, 12)
      const tile = await h.getTile(2, 0, 0)
      assert.ok(tile && Buffer.compare(Buffer.from(tile), Buffer.from(PNG_TILE)) === 0)
    } finally {
      h.close()
    }
    assert.equal(h.closed, true)
    assert.equal(await h.getTile(2, 0, 0), null, '关闭后不再返回瓦片')
    assert.deepEqual(await h.sampleTiles(), [], '关闭后采样为空')
    assert.equal(quickProbeMbtiles(file).ok, true)
    assert.equal(quickProbeMbtiles(file).hasTiles, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('openMbtiles：TMS Y 轴翻转（z=0/1/12）与 scheme=xyz 不翻转 / TMS Y-flip and xyz passthrough', async () => {
  const dir = tmpDir()
  try {
    // 默认 TMS：写入 y 为 XYZ 行号，夹具按 2^z-1-y 存储
    const tiles = [
      { z: 0, x: 0, y: 0, data: PNG_TILE },
      { z: 1, x: 0, y: 0, data: JPG_TILE },
      { z: 1, x: 1, y: 1, data: PNG_TILE },
      { z: 12, x: 3372, y: 100, data: PNG_TILE },
    ]
    const file = makeMbtiles(join(dir, 'tms.mbtiles'), { metadata: { format: 'png' }, tiles, tms: true })
    // 验证存储行号确实是翻转后的
    const db = new DatabaseSync(file, { readOnly: true })
    const stored12 = db.prepare('SELECT tile_row FROM tiles WHERE zoom_level = 12 AND tile_column = 3372').get()
    const stored1 = db.prepare('SELECT tile_row FROM tiles WHERE zoom_level = 1 AND tile_column = 0').get()
    db.close()
    assert.equal(Number(stored12.tile_row), 2 ** 12 - 1 - 100)
    assert.equal(Number(stored1.tile_row), 1) // z=1,y=0 → row 1

    const h2 = await openMbtiles(makeMbtiles(join(dir, 'tms2.mbtiles'), { metadata: { format: 'png' }, tiles, tms: true }))
    try {
      assert.equal(h2.metadata.format, 'png')
      assert.equal(h2.metadata.scheme, 'tms')
      assert.equal((await h2.getTile(0, 0, 0))?.byteLength, PNG_TILE.byteLength)
      assert.ok(await h2.getTile(1, 0, 0), 'z=1 x=0 y=0 (存储 row=1)')
      assert.ok(await h2.getTile(1, 1, 1), 'z=1 x=1 y=1 (存储 row=0)')
      assert.equal(await h2.getTile(1, 0, 1), null, '未存储的瓦片返回 null')
      assert.ok(await h2.getTile(12, 3372, 100), 'z=12 大坐标 TMS 翻转')
      assert.equal(await h2.getTile(12, 3372, 3995), null)
      // 非法 zoom 越界不影响，仅查表
      assert.equal(await h2.getTile(3, 0, 0), null)
    } finally {
      h2.close()
    }

    // scheme=xyz 不翻转
    const xyzFile = makeMbtiles(join(dir, 'xyz.mbtiles'), { metadata: { format: 'png', scheme: 'xyz' }, tiles, tms: false })
    const hx = await openMbtiles(xyzFile)
    try {
      assert.equal(hx.metadata.scheme, 'xyz')
      assert.ok(await hx.getTile(1, 0, 0))
      assert.ok(await hx.getTile(1, 1, 1))
      assert.equal(await hx.getTile(1, 0, 1), null)
      assert.ok(await hx.getTile(12, 3372, 100))
    } finally {
      hx.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('openMbtiles：矢量 gzip / 未压缩 PBF 解压与解析、metadata.type=pbf / vector tiles gzip and raw pbf', async () => {
  const dir = tmpDir()
  try {
    const gz = gzipBytes(VECTOR_TILE)
    const gzFile = makeMbtiles(join(dir, 'vec-gz.mbtiles'), {
      metadata: {
        format: 'pbf',
        name: '矢量',
        json: JSON.stringify({ vector_layers: [{ id: 'roads', fields: ['name', 'class', 'lanes'] }, { id: 'poi', fields: ['name', 'open'] }] }),
      },
      tiles: [{ z: 0, x: 0, y: 0, data: gz }],
    })
    const h = await openMbtiles(gzFile)
    try {
      assert.equal(h.metadata.format, 'pbf')
      assert.equal(h.metadata.tileKind, 'vector')
      assert.equal(h.metadata.tileSize, 512)
      const out = await h.getTile(0, 0, 0)
      assert.ok(out, 'gzip 瓦片应解压返回')
      assert.deepEqual(Buffer.from(out), Buffer.from(VECTOR_TILE))
      const decoded = decodeVectorTileLayers(out)
      assert.deepEqual(decoded.layers.map((l) => l.name).sort(), ['poi', 'roads'])
      assert.equal(decoded.layers.find((l) => l.name === 'roads').geometryType, 'line')
      assert.equal(decoded.layers.find((l) => l.name === 'roads').featureCount, 2)
      assert.equal(decoded.layers.find((l) => l.name === 'poi').geometryType, 'point')
      assert.deepEqual(decoded.layers.find((l) => l.name === 'roads').fields.sort(), ['class', 'lanes', 'name'])
      // 采样补齐 geometryType 与 fields 并集
      const roadsMeta = h.metadata.vector_layers.find((v) => v.id === 'roads')
      assert.equal(roadsMeta.geometryType, 'line')
      assert.ok(roadsMeta.fields.includes('name') && roadsMeta.fields.includes('lanes'))
      assert.equal(parseVectorTile(out).layers.roads.length, 2)
    } finally {
      h.close()
    }

    // 未压缩 PBF
    const rawFile = makeMbtiles(join(dir, 'vec-raw.mbtiles'), {
      metadata: { format: 'pbf' },
      tiles: [
        { z: 0, x: 0, y: 0, data: VECTOR_TILE },
        { z: 1, x: 0, y: 0, data: VECTOR_TILE },
      ],
    })
    const hr = await openMbtiles(rawFile)
    try {
      assert.deepEqual(Buffer.from(await hr.getTile(0, 0, 0)), Buffer.from(VECTOR_TILE))
      assert.equal(hr.metadata.tileKind, 'vector')
    } finally {
      hr.close()
    }

    // metadata.type=pbf（无 metadata.format）
    const typeFile = makeMbtiles(join(dir, 'vec-type.mbtiles'), {
      metadata: { type: 'pbf' },
      tiles: [{ z: 0, x: 0, y: 0, data: gzipBytes(VECTOR_TILE) }],
    })
    const ht = await openMbtiles(typeFile)
    try {
      assert.equal(ht.metadata.format, 'pbf')
    } finally {
      ht.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('openMbtiles：缺失 format 时按瓦片魔数嗅探 PNG/JPG/WebP/PBF，缺失 metadata 表容忍 / format sniffing and missing metadata table', async () => {
  const dir = tmpDir()
  try {
    for (const [name, data, expect] of [
      ['png', PNG_TILE, 'png'],
      ['jpg', JPG_TILE, 'jpg'],
      ['webp', WEBP_TILE, 'webp'],
      ['pbf-gz', gzipBytes(VECTOR_TILE), 'pbf'],
      ['pbf-raw', VECTOR_TILE, 'pbf'],
    ]) {
      const file = makeMbtiles(join(dir, `${name}.mbtiles`), {
        metadata: { name: 'sniff' },
        tiles: [{ z: 0, x: 0, y: 0, data }],
      })
      const h = await openMbtiles(file)
      try {
        assert.equal(h.metadata.format, expect, `${name} 应由首瓦片嗅探得到`)
        assert.equal(h.metadata.tileKind, expect === 'pbf' ? 'vector' : 'raster')
      } finally {
        h.close()
      }
    }
    // metadata 表完全缺失：仍按瓦片嗅探
    const noMeta = makeMbtiles(join(dir, 'nometa.mbtiles'), {
      dropMetadataTable: true,
      tiles: [{ z: 0, x: 0, y: 0, data: PNG_TILE }],
    })
    const h = await openMbtiles(noMeta)
    try {
      assert.equal(h.metadata.format, 'png')
      assert.equal(h.metadata.minzoom, 0, '缺 minzoom 时由 MIN(zoom_level) 回退')
      assert.equal(h.metadata.maxzoom, 0)
      assert.equal(h.metadata.scheme, 'tms')
    } finally {
      h.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('openMbtiles：metadata 缺 minzoom/maxzoom 用表内 MIN/MAX 回退；viewTiles 视图支持 / zoom fallback and view support', async () => {
  const dir = tmpDir()
  try {
    const file = makeMbtiles(join(dir, 'zoom.mbtiles'), {
      metadata: { format: 'png' },
      tiles: [
        { z: 3, x: 1, y: 1, data: PNG_TILE },
        { z: 5, x: 2, y: 2, data: PNG_TILE },
      ],
    })
    const h = await openMbtiles(file)
    try {
      assert.equal(h.metadata.minzoom, 3)
      assert.equal(h.metadata.maxzoom, 5)
    } finally {
      h.close()
    }

    const viewFile = makeMbtiles(join(dir, 'view.mbtiles'), {
      metadata: { format: 'png', minzoom: '0', maxzoom: '0' },
      viewTiles: true,
      tiles: [{ z: 0, x: 0, y: 0, data: PNG_TILE }],
    })
    assert.equal(quickProbeMbtiles(viewFile).ok, true)
    const hv = await openMbtiles(viewFile)
    try {
      assert.ok(await hv.getTile(0, 0, 0))
    } finally {
      hv.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('openMbtiles：缺失 vector_layers 自动采样发现 source-layer / auto-discover vector layers when metadata.json lacks vector_layers', async () => {
  const dir = tmpDir()
  try {
    const file = makeMbtiles(join(dir, 'discover.mbtiles'), {
      metadata: { format: 'pbf', name: 'auto' },
      tiles: [
        { z: 2, x: 0, y: 0, data: gzipBytes(VECTOR_TILE) },
        { z: 2, x: 1, y: 0, data: gzipBytes(VECTOR_TILE) },
      ],
    })
    const h = await openMbtiles(file)
    try {
      assert.ok(h.metadata.vector_layers, '应自动发现 vector_layers')
      const ids = h.metadata.vector_layers.map((v) => v.id).sort()
      assert.deepEqual(ids, ['poi', 'roads'])
      const roads = h.metadata.vector_layers.find((v) => v.id === 'roads')
      assert.equal(roads.geometryType, 'line')
      assert.ok(roads.fields.includes('name') && roads.fields.includes('lanes') && roads.fields.includes('class'))
      assert.equal(roads.featureCount, 4, '采样 2 个瓦片 × 每瓦片 2 条道路要素')
      const poi = h.metadata.vector_layers.find((v) => v.id === 'poi')
      assert.equal(poi.geometryType, 'point')
      assert.ok(poi.fields.includes('open'))
      // 采样瓦片返回解压后字节
      const samples = await h.sampleTiles()
      assert.ok(samples.length >= 1)
      assert.equal(samples[0][0] !== 0x1f || samples[0][1] !== 0x8b, true, 'sampleTiles 应返回已解压字节')
    } finally {
      h.close()
    }

    // 损坏的 metadata.json 被容忍
    const badJson = makeMbtiles(join(dir, 'badjson.mbtiles'), {
      metadata: { format: 'pbf', json: '{not-json' },
      tiles: [{ z: 0, x: 0, y: 0, data: VECTOR_TILE }],
    })
    const hb = await openMbtiles(badJson)
    try {
      assert.equal(hb.metadata.format, 'pbf')
      assert.ok(hb.metadata.vector_layers?.length >= 1)
    } finally {
      hb.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('openMbtiles：空/损坏/缺 tiles 表/0 瓦片/未知格式均抛 TileArchiveError / invalid archives rejected', async () => {
  const dir = tmpDir()
  try {
    await assert.rejects(openMbtiles(join(dir, 'nope.mbtiles')), (err) => {
      assert.ok(err instanceof TileArchiveError)
      assert.equal(err.code, 'TILE_ARCHIVE_NOT_FOUND')
      return true
    })
    // < 100 字节
    const tiny = join(dir, 'tiny.mbtiles')
    writeFileSync(tiny, 'abc')
    await assert.rejects(openMbtiles(tiny), (err) => err instanceof TileArchiveError && err.code === 'TILE_ARCHIVE_INVALID')
    // 非 SQLite 的 200 字节文件
    const garbage = join(dir, 'garbage.mbtiles')
    writeFileSync(garbage, Buffer.alloc(256, 0x41))
    await assert.rejects(openMbtiles(garbage), (err) => err instanceof TileArchiveError && err.code === 'TILE_ARCHIVE_INVALID')
    assert.equal(quickProbeMbtiles(garbage).ok, false)
    // SQLite 缺 tiles 表
    const noTiles = join(dir, 'notiles.mbtiles')
    const db1 = new DatabaseSync(noTiles)
    db1.exec('CREATE TABLE metadata (name TEXT, value TEXT)')
    db1.close()
    await assert.rejects(openMbtiles(noTiles), (err) => err instanceof TileArchiveError && err.code === 'TILE_ARCHIVE_INVALID' && /不含瓦片表/.test(err.message))
    // tiles 表 0 行
    const emptyTiles = makeMbtiles(join(dir, 'empty.mbtiles'), { metadata: { format: 'png' }, tiles: [] })
    await assert.rejects(openMbtiles(emptyTiles), (err) => err instanceof TileArchiveError && err.code === 'TILE_ARCHIVE_INVALID' && /不含瓦片表或瓦片为空/.test(err.message))
    // 无法识别瓦片格式
    const unknownFmt = makeMbtiles(join(dir, 'unknown.mbtiles'), {
      metadata: { format: 'gif' },
      tiles: [{ z: 0, x: 0, y: 0, data: new Uint8Array([0x47, 0x49, 0x46, 0x38]) }],
    })
    await assert.rejects(openMbtiles(unknownFmt), (err) => err instanceof TileArchiveError && err.code === 'TILE_FORMAT_UNSUPPORTED')
    // 目录不是文件
    await assert.rejects(openMbtiles(dir), (err) => err instanceof TileArchiveError && err.code === 'TILE_ARCHIVE_INVALID')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('openMbtiles：坏 gzip 瓦片抛 TileCorruptError / corrupt gzip rejected', async () => {
  const bad = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff])
  const dir = tmpDir()
  try {
    const file = makeMbtiles(join(dir, 'bad.mbtiles'), { metadata: { format: 'pbf' }, tiles: [{ z: 0, x: 0, y: 0, data: bad }] })
    const h = await openMbtiles(file)
    try {
      await assert.rejects(h.getTile(0, 0, 0), (err) => err instanceof TileCorruptError && err.code === 'TILE_CORRUPT')
    } finally {
      h.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('archive-manager：MBTiles 令牌 LRU / negative cache / 吊销 / 句柄状态 / token LRU, negative cache, revocation', async () => {
  await __resetTileArchivesForTests()
  const dir = tmpDir()
  try {
    const file = makeMbtiles(join(dir, 'lru.mbtiles'), {
      metadata: { format: 'png', name: 'lru' },
      tiles: [
        { z: 0, x: 0, y: 0, data: PNG_TILE },
        { z: 1, x: 0, y: 0, data: PNG_TILE },
      ],
    })
    const reg = await registerTileArchive({ provider: 'mbtiles', sourcePath: file, layerId: 'tile_1' })
    assert.match(reg.token, /^[a-f0-9]{32}$/)
    assert.equal(reg.urlTemplate, `/webgis/tiles/${reg.token}/{z}/{x}/{y}.png`)
    assert.equal(reg.metadata.name, 'lru')
    assert.equal(hasTileArchiveToken(reg.token), true)
    // 同 provider+realpath 复用令牌并追加图层引用
    const reg2 = await registerTileArchive({ provider: 'mbtiles', sourcePath: file, layerId: 'tile_2' })
    assert.equal(reg2.token, reg.token)
    assert.equal(reg2.archiveId, reg.archiveId)

    let st = getTileArchiveDebugState()
    assert.equal(st.tokens.length, 1)
    assert.deepEqual(st.records[0].layerIds.sort(), ['tile_1', 'tile_2'])
    assert.equal(st.records[0].handleOpen, true)

    // 首次读取填充 LRU
    const t1 = await getTileBytesByToken(reg.token, 0, 0, 0)
    assert.deepEqual(Buffer.from(t1), Buffer.from(PNG_TILE))
    st = getTileArchiveDebugState()
    assert.equal(st.records[0].cachedEntries, 1)
    assert.equal(st.lruEntries, 1)
    assert.ok(st.lruBytes >= PNG_TILE.byteLength)
    // 二次命中缓存（不新增条目）
    const t2 = await getTileBytesByToken(reg.token, 0, 0, 0)
    assert.equal(t2, t1, 'LRU 命中返回同一字节对象')
    assert.equal(getTileArchiveDebugState().records[0].cachedEntries, 1)

    // 缺失瓦片 → null 且进入 negative cache
    assert.equal(await getTileBytesByToken(reg.token, 5, 3, 4), null)
    st = getTileArchiveDebugState()
    assert.equal(st.records[0].negativeEntries, 1)
    assert.equal(await getTileBytesByToken(reg.token, 5, 3, 4), null, 'negative cache 命中')
    assert.equal(getTileArchiveDebugState().records[0].negativeEntries, 1)

    // 未知令牌抛 TILE_ARCHIVE_NOT_FOUND
    await assert.rejects(getTileBytesByToken('f'.repeat(32), 0, 0, 0), (err) => err instanceof TileArchiveError && err.code === 'TILE_ARCHIVE_NOT_FOUND')

    // 释放一个图层：refcount 未归零，令牌仍有效
    assert.equal(releaseTileLayer({ id: 'tile_1', tile: { token: reg.token } }), false)
    assert.equal(hasTileArchiveToken(reg.token), true)
    assert.ok(await getTileBytesByToken(reg.token, 0, 0, 0))
    // 释放最后一个图层：吊销令牌、关闭句柄、清理缓存
    assert.equal(releaseTileLayer({ id: 'tile_2', tile: { token: reg.token } }), true)
    assert.equal(hasTileArchiveToken(reg.token), false)
    st = getTileArchiveDebugState()
    assert.equal(st.tokens.length, 0)
    assert.equal(st.records.length, 0, '释放后归档记录移除')
    assert.equal(st.lruEntries, 0, 'LRU 缓存已清理')
    await assert.rejects(getTileBytesByToken(reg.token, 0, 0, 0), (err) => err instanceof TileArchiveError && err.code === 'TILE_ARCHIVE_NOT_FOUND')

    // attach 不存在令牌返回 false；releaseTileToken 强制释放
    assert.equal(attachTileLayerRef('a'.repeat(32), 'x'), false)
    const reg3 = await registerTileArchive({ provider: 'mbtiles', sourcePath: file, layerId: 'tile_9' })
    assert.equal(attachTileLayerRef(reg3.token, 'tile_10'), true)
    assert.equal(releaseTileToken(reg3.token), true)
    assert.equal(hasTileArchiveToken(reg3.token), false)
    assert.equal(releaseTileToken(reg3.token), false)
  } finally {
    await __resetTileArchivesForTests()
    rmSync(dir, { recursive: true, force: true })
  }
})
