import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Compression, TileType } from 'pmtiles'
import { FileHandleSource, createPmTilesDecompress, openPmtiles } from '../lib/tiles/pmtiles.js'
import { TileArchiveError } from '../lib/tiles/errors.js'
import { TileCorruptError, decodeVectorTileLayers } from '../lib/tiles/mvt.js'
import { gzipBytes, makeMvtTile, makePmtiles, PNG_TILE, JPG_TILE, WEBP_TILE } from './_fixtures.mjs'

function tmpDir() {
  return mkdtempSync(join(tmpdir(), 'duckmap-pmtiles-'))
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
    features: [{ id: 10, type: 'point', geometry: [500, 500], properties: { name: 'Cafe' } }],
  },
])

function patchHeader(file, patches) {
  const buf = Buffer.from(readFileSync(file))
  for (const [offset, value] of patches) buf.writeUInt8(value, offset)
  writeFileSync(file, buf)
}

test('openPmtiles：header / metadata / bounds / zoom / scheme / 瓦片读取 / header, metadata and tile reads', async () => {
  const dir = tmpDir()
  try {
    const file = makePmtiles(join(dir, 'raster.pmtiles'), {
      tileType: TileType.Png,
      tileCompression: 1,
      metadata: { name: '底图', description: 'd', attribution: '©', version: '2.0' },
      tiles: [
        { z: 0, x: 0, y: 0, data: PNG_TILE },
        { z: 1, x: 0, y: 0, data: PNG_TILE },
        { z: 1, x: 1, y: 0, data: PNG_TILE },
        { z: 1, x: 0, y: 1, data: PNG_TILE },
        { z: 1, x: 1, y: 1, data: PNG_TILE },
      ],
      minZoom: 0,
      maxZoom: 1,
      bounds: [116.3, 39.8, 116.5, 40.0],
      centerZoom: 1,
      centerLon: 116.4,
      centerLat: 39.9,
    })
    const h = await openPmtiles(file)
    try {
      assert.equal(h.provider, 'pmtiles')
      assert.equal(h.closed, false)
      assert.equal(h.header.specVersion, 3)
      assert.equal(h.metadata.name, '底图')
      assert.equal(h.metadata.description, 'd')
      assert.equal(h.metadata.attribution, '©')
      assert.equal(h.metadata.version, '2.0')
      assert.equal(h.metadata.format, 'png')
      assert.equal(h.metadata.tileKind, 'raster')
      assert.equal(h.metadata.tileSize, 256)
      assert.equal(h.metadata.scheme, 'xyz')
      assert.equal(h.metadata.minzoom, 0)
      assert.equal(h.metadata.maxzoom, 1)
      assert.deepEqual(h.metadata.bounds, [116.3, 39.8, 116.5, 40])
      assert.equal(h.metadata.vector_layers, undefined)
      // z=0 与 z=1 四个 Hilbert 瓦片均可读
      for (const [z, x, y] of [[0, 0, 0], [1, 0, 0], [1, 1, 0], [1, 0, 1], [1, 1, 1]]) {
        const tile = await h.getTile(z, x, y)
        assert.ok(tile, `瓦片 ${z}/${x}/${y} 应存在`)
        assert.deepEqual(Buffer.from(tile), Buffer.from(PNG_TILE))
      }
      // 超出 zoom / 越界坐标 / 未存储瓦片返回 null（不视为损坏）
      assert.equal(await h.getTile(5, 1, 1), null)
      assert.equal(await h.getTile(0, 1, 0), null)
      assert.equal(await h.getTile(-1, 0, 0), null)
      assert.equal(await h.getTile(30, 0, 0), null)
    } finally {
      await h.close()
    }
    assert.equal(h.closed, true)
    assert.equal(await h.getTile(0, 0, 0), null, '关闭后返回 null')
    assert.deepEqual(await h.sampleTiles(), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('openPmtiles：range 读取统计（padding 大文件不整包读） / range-read stats prove no full-file read', async () => {
  const dir = tmpDir()
  try {
    const file = makePmtiles(join(dir, 'padded.pmtiles'), {
      tileType: TileType.Png,
      tileCompression: 1,
      metadata: { name: 'padded' },
      tiles: [
        { z: 0, x: 0, y: 0, data: PNG_TILE },
        { z: 8, x: 100, y: 100, data: PNG_TILE },
      ],
      minZoom: 0,
      maxZoom: 8,
      paddingBytes: 400_000,
    })
    const fileSize = readFileSync(file).byteLength
    assert.ok(fileSize > 400_000, `夹具应带大 padding：${fileSize}`)
    const h = await openPmtiles(file)
    try {
      const t = await h.getTile(0, 0, 0)
      assert.ok(t)
      assert.ok(h.stats.reads > 0)
      // 官方库固定 16KB 头部预读 + 根目录/元数据/单个瓦片的范围读；相对 400KB 文件仅读约 16KB
      assert.ok(h.stats.reads <= 8, `读取次数应很少，实际 ${h.stats.reads}`)
      assert.ok(h.stats.bytes <= 16_384 + 4096, `只应读头部 16KB 级 + 少量元数据，实际 ${h.stats.bytes}`)
      assert.ok(h.stats.bytes < fileSize / 4, `不得整包读取（${h.stats.bytes} vs ${fileSize}）`)
    } finally {
      await h.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('openPmtiles：TileType 映射 MVT/PNG/JPEG/WebP 与矢量获取 / tile type mapping', async () => {
  const dir = tmpDir()
  try {
    for (const [type, data, expectFormat, expectKind] of [
      [TileType.Png, PNG_TILE, 'png', 'raster'],
      [TileType.Jpeg, JPG_TILE, 'jpg', 'raster'],
      [TileType.Webp, WEBP_TILE, 'webp', 'raster'],
    ]) {
      const file = makePmtiles(join(dir, `t-${type}.pmtiles`), {
        tileType: type,
        tileCompression: 1,
        metadata: { name: `type-${type}` },
        tiles: [{ z: 0, x: 0, y: 0, data }],
      })
      const h = await openPmtiles(file)
      try {
        assert.equal(h.metadata.format, expectFormat)
        assert.equal(h.metadata.tileKind, expectKind)
        assert.equal(h.metadata.tileSize, 256)
        assert.deepEqual(Buffer.from(await h.getTile(0, 0, 0)), Buffer.from(data))
      } finally {
        await h.close()
      }
    }

    // 矢量：MVT 未压缩 + Gzip 压缩均可读
    for (const tileCompression of [1, 2]) {
      const file = makePmtiles(join(dir, `vec-${tileCompression}.pmtiles`), {
        tileType: TileType.Mvt,
        tileCompression,
        metadata: { name: 'vec', vector_layers: [{ id: 'roads', fields: ['name', 'class', 'lanes'] }, { id: 'poi', fields: ['name'] }] },
        tiles: [{ z: 0, x: 0, y: 0, data: VECTOR_TILE }],
      })
      const h = await openPmtiles(file)
      try {
        assert.equal(h.metadata.format, 'pbf')
        assert.equal(h.metadata.tileKind, 'vector')
        assert.equal(h.metadata.tileSize, 512)
        const out = await h.getTile(0, 0, 0)
        assert.ok(out)
        assert.deepEqual(Buffer.from(out), Buffer.from(VECTOR_TILE))
        const decoded = decodeVectorTileLayers(out)
        assert.deepEqual(decoded.layers.map((l) => l.name).sort(), ['poi', 'roads'])
      } finally {
        await h.close()
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('openPmtiles：internalCompression=Gzip 时目录与元数据正常解压 / gzip internal compression', async () => {
  const dir = tmpDir()
  try {
    const file = makePmtiles(join(dir, 'gzip-internal.pmtiles'), {
      tileType: TileType.Mvt,
      tileCompression: Compression.Gzip,
      internalCompression: Compression.Gzip,
      metadata: { name: 'gzip-internal', vector_layers: [{ id: 'roads', fields: ['name'] }, { id: 'poi', fields: ['name'] }] },
      tiles: [
        { z: 0, x: 0, y: 0, data: VECTOR_TILE },
        { z: 1, x: 0, y: 0, data: VECTOR_TILE },
      ],
      maxZoom: 1,
    })
    const h = await openPmtiles(file)
    try {
      assert.equal(h.metadata.name, 'gzip-internal')
      assert.equal(h.metadata.format, 'pbf')
      const out = await h.getTile(1, 0, 0)
      assert.deepEqual(Buffer.from(out), Buffer.from(VECTOR_TILE))
    } finally {
      await h.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('openPmtiles：缺失 vector_layers 自动采样发现 source-layer / vector layer discovery without metadata', async () => {
  const dir = tmpDir()
  try {
    const file = makePmtiles(join(dir, 'vec-discover.pmtiles'), {
      tileType: TileType.Mvt,
      tileCompression: 1,
      metadata: { name: 'auto-vec' },
      tiles: [
        { z: 0, x: 0, y: 0, data: VECTOR_TILE },
        { z: 1, x: 0, y: 0, data: VECTOR_TILE },
      ],
      maxZoom: 1,
    })
    const h = await openPmtiles(file)
    try {
      assert.ok(h.metadata.vector_layers, '应自动发现 vector_layers')
      const ids = h.metadata.vector_layers.map((v) => v.id).sort()
      assert.deepEqual(ids, ['poi', 'roads'])
      const roads = h.metadata.vector_layers.find((v) => v.id === 'roads')
      assert.equal(roads.geometryType, 'line')
      assert.ok(roads.fields.includes('name') && roads.fields.includes('lanes') && roads.fields.includes('class'))
      const poi = h.metadata.vector_layers.find((v) => v.id === 'poi')
      assert.equal(poi.geometryType, 'point')
    } finally {
      await h.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('openPmtiles：不支持的 tileType/压缩方式/v2/坏魔数/过小文件报错 / unsupported types, compressions, versions and corrupt files', async () => {
  const dir = tmpDir()
  try {
    await assert.rejects(openPmtiles(join(dir, 'nope.pmtiles')), (err) => err instanceof TileArchiveError && err.code === 'TILE_ARCHIVE_NOT_FOUND')

    const small = join(dir, 'small.pmtiles')
    writeFileSync(small, 'PMTiles\x03' + 'x'.repeat(50))
    await assert.rejects(openPmtiles(small), (err) => err instanceof TileArchiveError && err.code === 'TILE_ARCHIVE_INVALID')

    const good = () => makePmtiles(join(dir, `good-${Math.random().toString(36).slice(2)}.pmtiles`), {
      tileType: TileType.Png,
      tileCompression: 1,
      metadata: {},
      tiles: [{ z: 0, x: 0, y: 0, data: PNG_TILE }],
    })

    // 坏魔数
    const badMagic = good()
    patchHeader(badMagic, [[0, 0x42], [1, 0x41], [2, 0x44]])
    await assert.rejects(openPmtiles(badMagic), (err) => err instanceof TileArchiveError && err.code === 'TILE_ARCHIVE_INVALID' && /魔数|PMTiles/.test(err.message))

    // v2（header byte 7 改 2）
    const v2 = good()
    patchHeader(v2, [[7, 2]])
    await assert.rejects(openPmtiles(v2), (err) => err instanceof TileArchiveError && err.code === 'TILE_FORMAT_UNSUPPORTED')

    // v4（library 可能先报 spec version）
    const v4 = good()
    patchHeader(v4, [[7, 4]])
    await assert.rejects(openPmtiles(v4), (err) => err instanceof TileArchiveError && err.code === 'TILE_FORMAT_UNSUPPORTED')

    // AVIF tileType=5
    const avif = good()
    patchHeader(avif, [[99, TileType.Avif]])
    await assert.rejects(openPmtiles(avif), (err) => err instanceof TileArchiveError && err.code === 'TILE_FORMAT_UNSUPPORTED' && /AVIF/.test(err.message))

    // Unknown tileType=0
    const unknownType = good()
    patchHeader(unknownType, [[99, 0]])
    await assert.rejects(openPmtiles(unknownType), (err) => err instanceof TileArchiveError && err.code === 'TILE_FORMAT_UNSUPPORTED')

    // tileCompression Brotli=3 / Zstd=4
    for (const c of [Compression.Brotli, Compression.Zstd]) {
      const f = good()
      patchHeader(f, [[98, c]])
      await assert.rejects(openPmtiles(f), (err) => err instanceof TileArchiveError && err.code === 'TILE_FORMAT_UNSUPPORTED')
    }
    // internalCompression Brotli=3
    const ic = good()
    patchHeader(ic, [[97, Compression.Brotli]])
    await assert.rejects(openPmtiles(ic), (err) => err instanceof TileArchiveError && err.code === 'TILE_FORMAT_UNSUPPORTED')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createPmTilesDecompress：None/Gzip/Unknown 解压与 Brotli/Zstd 拒绝 / custom decompressor behavior', async () => {
  const dec = createPmTilesDecompress()
  const raw = new Uint8Array([1, 2, 3, 4])
  const ab = (u) => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength)

  const none = await dec(ab(raw), Compression.None)
  assert.deepEqual(Buffer.from(none), Buffer.from(raw))
  assert.notEqual(none, ab(raw), 'None 返回复制后的 ArrayBuffer')

  const gz = gzipBytes(raw)
  const ungz = await dec(ab(gz), Compression.Gzip)
  assert.deepEqual(Buffer.from(ungz), Buffer.from(raw))

  // Unknown：按 gzip 魔数嗅探，否则原样返回
  assert.deepEqual(Buffer.from(await dec(ab(gz), Compression.Unknown)), Buffer.from(raw))
  assert.deepEqual(Buffer.from(await dec(ab(raw), Compression.Unknown)), Buffer.from(raw))

  // Brotli / Zstd 明确报错
  await assert.rejects(Promise.resolve().then(() => dec(ab(raw), Compression.Brotli)), (err) => err instanceof TileArchiveError && err.code === 'TILE_FORMAT_UNSUPPORTED')
  await assert.rejects(Promise.resolve().then(() => dec(ab(raw), Compression.Zstd)), (err) => err instanceof TileArchiveError && err.code === 'TILE_FORMAT_UNSUPPORTED')

  // 坏 gzip 抛错
  await assert.rejects(Promise.resolve().then(() => dec(ab(new Uint8Array([0x1f, 0x8b, 0, 0, 0xFF])), Compression.Gzip)))
})

test('FileHandleSource：range 读、零长度、越界与取消 / range reads, zero length, out-of-range and abort', async () => {
  const dir = tmpDir()
  try {
    const file = join(dir, 'range.bin')
    writeFileSync(file, Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'))
    const fh = await open(file, 'r')
    try {
      const stats = { reads: 0, bytes: 0 }
      const src = new FileHandleSource(fh, 'test-key', stats)
      assert.equal(src.getKey(), 'test-key')
      const r1 = await src.getBytes(5, 4)
      assert.deepEqual(Buffer.from(r1.data), Buffer.from('5678'))
      assert.equal(stats.reads, 1)
      assert.equal(stats.bytes, 4)
      // length 0 不读盘
      const r0 = await src.getBytes(0, 0)
      assert.equal(r0.data.byteLength, 0)
      assert.equal(stats.reads, 1)
      // 部分读到 EOF 时返回实际字节
      const rTail = await src.getBytes(30, 20)
      assert.deepEqual(Buffer.from(rTail.data), Buffer.from('UVWXYZ'))
      assert.equal(stats.bytes, 10)
      // 完全越界抛错
      await assert.rejects(src.getBytes(1000, 10), /越界/)
      // 取消信号
      const ac = new AbortController()
      ac.abort()
      await assert.rejects(src.getBytes(0, 1, ac.signal), /取消/)
      // 负数 length 视为 0
      const rNeg = await src.getBytes(0, -5)
      assert.equal(rNeg.data.byteLength, 0)
    } finally {
      await fh.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('openPmtiles：坏瓦片 gzip 数据抛 TileCorruptError / corrupt tile payload throws TileCorruptError', async () => {
  const dir = tmpDir()
  try {
    const bad = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff])
    const file = makePmtiles(join(dir, 'bad-tile.pmtiles'), {
      tileType: TileType.Mvt,
      tileCompression: 2,
      metadata: { vector_layers: [{ id: 'roads' }] },
      tiles: [{ z: 0, x: 0, y: 0, data: bad }],
    })
    // 夹具在写入时对 data gzip 一次，坏 gzip 被再次包装；改用 tileCompression=1 直接存坏 gzip
    const file2 = makePmtiles(join(dir, 'bad-tile2.pmtiles'), {
      tileType: TileType.Mvt,
      tileCompression: 1,
      metadata: { vector_layers: [{ id: 'roads' }] },
      tiles: [{ z: 0, x: 0, y: 0, data: bad }],
    })
    void file
    const h = await openPmtiles(file2)
    try {
      await assert.rejects(h.getTile(0, 0, 0), (err) => err instanceof TileCorruptError && err.code === 'TILE_CORRUPT')
    } finally {
      await h.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
