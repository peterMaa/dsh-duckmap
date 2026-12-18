import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  GIS_FILE_EXT_RE, getPendingLayerSelection, handleGisDropTransfer, hideFileEntryToast,
  importBrowserFileToGis, isDashFile, isGisSupportedFile, isNeedsSelectionBody, isStudioDocFile,
  openConversationDashInPane, openConversationFileInGis, openConversationHtmlInPane,
  resolveLayerSelection, signalHostDragEnd, summarizeLoadToast, workspaceFileRefFromPath,
} from '../lib/client/file-entry.js'
import { iframePanesStore } from '../lib/client/html-panes-store.js'
import { gdbUploadGuide, uploadLimitGuide } from '../lib/upload-limits.js'
import { sampleTopology } from './_fixtures.mjs'
import { isPathInsideWorkspace, isRealPathInsideWorkspace, normalizeLocalPathInput } from '../lib/local-path.js'
import { handleLoadLocal } from '../lib/routes-layers.js'
import { emptyWebgisState } from '../lib/session-state.js'

function mockReq(bodyObj) {
  const ee = new EventEmitter()
  ee.headers = {}
  ee.destroy = () => {}
  queueMicrotask(() => {
    ee.emit('data', Buffer.from(JSON.stringify(bodyObj), 'utf8'))
    ee.emit('end')
  })
  return ee
}

function mockRes() {
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })
  return {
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
}

function makeLoadApi(workDir) {
  return {
    ctx: {
      get: (name) => name === 'workspaceRegistry'
        ? { list: () => [{ path: workDir, sessionIds: ['sess-drag'] }] }
        : undefined,
      logger: { info: () => {}, warn: () => {} },
    },
    seqs: { pickSeq: 0, importSeq: 0, exportSeq: 0, navigateSeq: 0, basemapSeq: 0, referenceSeq: 0 },
    bumpActivateGis: () => {},
    effectiveAmap: () => ({ key: '' }),
    effectiveTile3D: () => ({}),
    dropLayerResources: () => {},
  }
}

async function loadLocal(body, workDir, state) {
  const res = mockRes()
  await handleLoadLocal(
    mockReq(body),
    res,
    new URL('http://localhost/webgis/load-local'),
    '/webgis/load-local',
    'sess-drag',
    state,
    makeLoadApi(workDir),
  )
  const responseBody = await res.json()
  return { status: res.status, body: responseBody }
}

test('workspaceFileRefFromPath：csv/geojson/shp/zip 生成带 workspaceOnly 的路径引用 / builds workspaceOnly refs for supported spatial files', () => {
  assert.deepEqual(workspaceFileRefFromPath('/ws/data/city.geojson'), {
    name: 'city.geojson',
    path: '/ws/data/city.geojson',
    workspaceOnly: true,
  })
  assert.equal(workspaceFileRefFromPath('/ws/data/points.CSV')?.name, 'points.CSV')
  assert.equal(workspaceFileRefFromPath('/ws/data/roads.shp')?.name, 'roads.shp')
  assert.equal(workspaceFileRefFromPath('/ws/data/roads.zip')?.name, 'roads.zip')
  assert.equal(workspaceFileRefFromPath('C:\\ws\\data\\parcels.SHP')?.name, 'parcels.SHP')
})

test('workspaceFileRefFromPath：拒绝 sidecar/普通文件/空值 / rejects sidecars, unrelated files and empty values', () => {
  for (const bad of [undefined, null, '', '   ', '/ws/data/roads.dbf', '/ws/data/roads.shx', '/ws/data/roads.prj', '/ws/readme.txt']) {
    assert.equal(workspaceFileRefFromPath(bad), null, `应拒绝：${String(bad)}`)
  }
})

test('signalHostDragEnd：在 window 上补发 dragend 供宿主复位外部文件拖拽蒙层 / dispatches window dragend to reset the host drop overlay', () => {
  const previous = globalThis.window
  const seen = []
  globalThis.window = { dispatchEvent: (event) => { seen.push(event.type); return true } }
  try {
    signalHostDragEnd()
    assert.deepEqual(seen, ['dragend'])
  } finally {
    if (previous === undefined) delete globalThis.window
    else globalThis.window = previous
  }
})

test('normalizeLocalPathInput：普通路径保留字面 % 与 %20，仅 file:// 解码 / keeps literal % and %20 in plain paths, decodes only file:// URIs', () => {
  assert.equal(normalizeLocalPathInput('/data/100%city.csv'), '/data/100%city.csv')
  assert.equal(normalizeLocalPathInput('/data/a%20b.csv'), '/data/a%20b.csv')
  assert.equal(normalizeLocalPathInput('@/data/a b.csv'), '/data/a b.csv')
  assert.equal(normalizeLocalPathInput('file:///data/a%20b.csv'), '/data/a b.csv')
  assert.equal(normalizeLocalPathInput('FILE:///data/folder%2Fname.csv'), '/data/folder/name.csv')
  // 非法 file:// 转义不抛错，原样保留 / Malformed file:// escapes do not throw and stay raw
  assert.equal(normalizeLocalPathInput('file:///data/100%city.csv'), '/data/100%city.csv')
  assert.equal(normalizeLocalPathInput('  '), '')
})

test('工作区边界：词法与 realpath 双重校验，拒绝外部路径与符号链接逃逸 / rejects outside paths and symlink escapes', async () => {
  const base = mkdtempSync(join(tmpdir(), 'duckmap-wsdrag-'))
  try {
    const root = join(base, 'workspace')
    const outside = join(base, 'outside')
    mkdirSync(join(root, 'data'), { recursive: true })
    mkdirSync(outside, { recursive: true })
    const insideFile = join(root, 'data', 'inside.geojson')
    const outsideFile = join(outside, 'outside.geojson')
    writeFileSync(insideFile, '{}')
    writeFileSync(outsideFile, '{}')

    assert.equal(isPathInsideWorkspace(root, insideFile), true)
    assert.equal(isPathInsideWorkspace(root, outsideFile), false)
    assert.equal(isPathInsideWorkspace(root, join(base, 'workspace2', 'x.geojson')), false)
    assert.equal(isPathInsideWorkspace(root, root), false)
    // 以 .. 开头的合法文件名不应被误判为越界 / a legal name starting with .. is not outside
    const dotNameFile = join(root, 'data', '..odd.geojson')
    writeFileSync(dotNameFile, '{}')
    assert.equal(isPathInsideWorkspace(root, dotNameFile), true)
    assert.equal(await isRealPathInsideWorkspace(root, dotNameFile), true)

    assert.equal(await isRealPathInsideWorkspace(root, insideFile), true)
    assert.equal(await isRealPathInsideWorkspace(root, outsideFile), false)

    const linkInside = join(root, 'data', 'link-inside.geojson')
    const linkOutside = join(root, 'data', 'link-outside.geojson')
    symlinkSync(insideFile, linkInside)
    symlinkSync(outsideFile, linkOutside)
    assert.equal(await isRealPathInsideWorkspace(root, linkInside), true)
    assert.equal(await isRealPathInsideWorkspace(root, linkOutside), false)
    assert.equal(await isRealPathInsideWorkspace(root, join(root, 'data', 'missing.geojson')), false)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('/webgis/load-local：workspaceOnly 拒绝外部路径，既有不带标记的外部路径保持可读 / workspaceOnly blocks outside paths while legacy external paths still load', async () => {
  const base = mkdtempSync(join(tmpdir(), 'duckmap-wsdrag-route-'))
  try {
    const root = join(base, 'workspace')
    const outside = join(base, 'outside')
    mkdirSync(root, { recursive: true })
    mkdirSync(outside, { recursive: true })
    const fc = JSON.stringify({
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [116.3, 39.9] }, properties: { name: 'A' } }],
    })
    const insideFile = join(root, 'inside.geojson')
    const outsideFile = join(outside, 'outside.geojson')
    writeFileSync(insideFile, fc)
    writeFileSync(outsideFile, fc)

    const state = emptyWebgisState()
    const inside = await loadLocal({ path: insideFile, workspaceOnly: true }, root, state)
    assert.equal(inside.status, 200)
    assert.equal(inside.body.ok, true)
    assert.equal(state.layers.length, 1)

    const denied = await loadLocal({ path: outsideFile, workspaceOnly: true }, root, state)
    assert.equal(denied.status, 403)
    assert.equal(denied.body.ok, false)
    assert.match(denied.body.message, /当前工作区/)
    assert.equal(state.layers.length, 1)

    // 既有聊天附件/右键打开不带 workspaceOnly：保持原行为，外部路径仍可加载
    const legacy = await loadLocal({ path: outsideFile }, root, state)
    assert.equal(legacy.status, 200)
    assert.equal(legacy.body.ok, true)
    assert.equal(state.layers.length, 2)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('/webgis/load-local：字面 % 文件名与 file:// %20 路径都能正常加载 / literal % filenames and file:// %20 paths both load', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-wsdrag-pct-'))
  try {
    const fc = JSON.stringify({
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [121.5, 31.2] }, properties: { name: 'B' } }],
    })
    const literalPct = join(root, '100%city.geojson')
    const spaced = join(root, 'a b.geojson')
    writeFileSync(literalPct, fc)
    writeFileSync(spaced, fc)
    const state = emptyWebgisState()

    const pct = await loadLocal({ path: literalPct, workspaceOnly: true }, root, state)
    assert.equal(pct.status, 200)
    assert.equal(pct.body.ok, true)

    const fileUri = `file://${spaced.split('/').map(encodeURIComponent).join('/')}`
    const uri = await loadLocal({ path: fileUri, workspaceOnly: true }, root, state)
    assert.equal(uri.status, 200)
    assert.equal(uri.body.ok, true)
    assert.equal(state.layers.length, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ======================= 扩展格式 / 选层弹窗 / 32MB 引导 / 多文件拖拽 =======================

function toastNow() {
  return globalThis.__dshWebgisFileEntryStore?.toastState ?? null
}

async function waitPending(timeoutMs = 1500) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const p = getPendingLayerSelection()
    if (p) return p
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error('等待选层弹窗超时')
}

function jsonFetchResponse(body, status = 200) {
  return {
    ok: status < 400,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
  }
}

function installFileReaderPolyfill() {
  if (typeof globalThis.FileReader !== 'undefined') return () => {}
  class TestFileReader {
    constructor() {
      this.onload = null
      this.onerror = null
      this.result = null
      this.error = null
    }
    readAsDataURL(blob) {
      blob.arrayBuffer().then((ab) => {
        this.result = `data:application/octet-stream;base64,${Buffer.from(ab).toString('base64')}`
        this.onload?.()
      }, (err) => {
        this.error = err
        this.onerror?.()
      })
    }
  }
  globalThis.FileReader = TestFileReader
  return () => { delete globalThis.FileReader }
}

test('workspaceFileRefFromPath / isGisSupportedFile：新增矢量与瓦片格式扩展名及 .gdb 目录 / new extensions and .gdb dir', () => {
  const exts = ['mbtiles', 'pmtiles', 'gpkg', 'kml', 'kmz', 'gpx', 'fgb', 'parquet', 'geoparquet', 'ndjson', 'geojsonl', 'geojsonseq', 'topojson', 'tab', 'mif']
  for (const ext of exts) {
    const p = `/ws/data/city.${ext}`
    assert.deepEqual(workspaceFileRefFromPath(p), { name: `city.${ext}`, path: p, workspaceOnly: true }, ext)
    assert.equal(isGisSupportedFile(p), true, ext)
    assert.equal(GIS_FILE_EXT_RE.test(`x.${ext.toUpperCase()}`), true, ext)
  }
  // .gdb 目录（含尾部斜杠）
  assert.deepEqual(workspaceFileRefFromPath('/ws/data/city.gdb/'), {
    name: 'city.gdb',
    path: '/ws/data/city.gdb/',
    workspaceOnly: true,
  })
  assert.equal(isGisSupportedFile('C:\\ws\\city.GDB\\'), true)
  assert.equal(isGisSupportedFile('/ws/data/city.gdb?rev=1'), true)
  // 不支持的文件
  for (const bad of ['/ws/a.dbf', '/ws/a.shx', '/ws/a.prj', '/ws/a.cpg', '/ws/readme.md', '/ws/a.sqlite', '/ws/a.txt']) {
    assert.equal(workspaceFileRefFromPath(bad), null, bad)
    assert.equal(isGisSupportedFile(bad), false, bad)
  }
  assert.deepEqual(workspaceFileRefFromPath('/ws/data/roads.gdb'), {
    name: 'roads.gdb',
    path: '/ws/data/roads.gdb',
    workspaceOnly: true,
  }, '.gdb 无尾斜杠同样是支持的目录路径')
})

test('summarizeLoadToast / isNeedsSelectionBody：多图层汇总、跳过、部分失败与判定 / toast summary and needs_selection guard', () => {
  // 多图层成功
  assert.deepEqual(
    summarizeLoadToast({ layers: [{ name: 'roads' }, { name: 'poi' }] }, 'fallback'),
    { kind: 'ok', text: '已加载 2 层：roads、poi' },
  )
  // 单层带 message + skipped + warnings
  assert.deepEqual(
    summarizeLoadToast({
      layers: [{ name: 'a' }], message: '已上图 a：5 个要素',
      skipped: [{ name: 'attrs' }], warnings: ['w1', 'w2'],
    }, 'fallback'),
    { kind: 'ok', text: '已上图 a：5 个要素；跳过非空间表：attrs；提示：w1；w2' },
  )
  // 单层无 message → 用图层名
  assert.deepEqual(
    summarizeLoadToast({ layers: [{ name: 'a' }] }, 'fallback'),
    { kind: 'ok', text: '已上图：a' },
  )
  // 无图层走 body.message / fallback
  assert.deepEqual(summarizeLoadToast({ layers: [], message: 'm' }, 'fallback'), { kind: 'ok', text: 'm' })
  assert.deepEqual(summarizeLoadToast({}, 'fallback'), { kind: 'ok', text: 'fallback' })
  // 部分失败
  assert.deepEqual(
    summarizeLoadToast({
      layers: [{ name: 'pts' }], failed: [{ name: 'ghost', message: 'bad' }], skipped: [{ name: 'attrs' }],
    }, 'fallback'),
    { kind: 'ok', text: '已加载 1 层，失败 1 层：ghost（bad）；已加载：pts；跳过非空间表：attrs' },
  )
  // 全部失败
  assert.deepEqual(
    summarizeLoadToast({ layers: [], failed: [{ name: 'ghost', error: 'boom' }] }, 'fallback'),
    { kind: 'fail', text: '加载失败：ghost（boom）' },
  )
  // 未知字段名回退
  assert.equal(
    summarizeLoadToast({ layers: [], failed: [{}] }, 'fallback').text,
    '加载失败：未知图层（未知错误）',
  )

  const good = { ok: true, status: 'needs_selection', runId: 'a'.repeat(64), fileName: 'm.gpkg', threshold: 10, layers: [] }
  assert.equal(isNeedsSelectionBody(good), true)
  assert.equal(isNeedsSelectionBody({ ...good, status: 'loaded' }), false)
  assert.equal(isNeedsSelectionBody({ ...good, ok: false }), false)
  assert.equal(isNeedsSelectionBody({ ...good, runId: '' }), false)
  assert.equal(isNeedsSelectionBody({ ...good, threshold: '10' }), false)
  assert.equal(isNeedsSelectionBody({ ...good, layers: 'x' }), false)
  assert.equal(isNeedsSelectionBody(null), false)
  assert.equal(isNeedsSelectionBody(undefined), false)
})

test('openConversationFileInGis：首次 load-local 返回 needs_selection 弹出选层 → 提交后加载所选图层 / selection dialog over load-local', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-wsdrag-sel-'))
  const savedFetch = globalThis.fetch
  try {
    const file = join(dir, 'many.topojson')
    writeFileSync(file, JSON.stringify(sampleTopology(12)))
    const calls = []
    const runId = 'b'.repeat(64)
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body)
      calls.push({ url: String(url), body })
      if (!body.runId) {
        return jsonFetchResponse({
          ok: true,
          status: 'needs_selection',
          format: 'topojson',
          kind: 'vector-layers',
          fileName: 'many.topojson',
          runId,
          threshold: 10,
          layerCount: 12,
          effectiveSpatialLayers: 12,
          exceedsThreshold: true,
          layers: Array.from({ length: 12 }, (_, i) => ({ name: i < 2 ? ['pts', 'roads'][i] : `layer_${i}`, spatial: true })),
        })
      }
      return jsonFetchResponse({
        ok: true,
        status: 'loaded',
        format: 'topojson',
        layers: body.layers.map((name) => ({ id: `import_${name}`, name })),
      })
    }

    const pendingPromise = openConversationFileInGis({ name: 'many.topojson', path: file, workspaceOnly: true }, 'sess-drag')
    const pending = await waitPending()
    assert.equal(pending.inspect.runId, runId)
    assert.equal(pending.inspect.layers.length, 12)
    assert.equal(pending.inspect.fileName, 'many.topojson')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, '/webgis/load-local?session=sess-drag')
    assert.deepEqual(calls[0].body, { path: file, workspaceOnly: true })
    assert.equal(toastNow()?.kind, 'loading')
    assert.match(toastNow()?.text ?? '', /正在解析并上图：many\.topojson/)

    await pending.submit(['pts', 'layer_2'])
    assert.equal(getPendingLayerSelection(), null, '提交成功后弹窗应关闭')
    await pendingPromise
    assert.equal(calls.length, 2)
    assert.equal(calls[1].url, '/webgis/load-local?session=sess-drag')
    assert.deepEqual(calls[1].body, { runId, layers: ['pts', 'layer_2'] })
    assert.equal(toastNow()?.kind, 'ok')
    assert.equal(toastNow()?.text, '已加载 2 层：pts、layer_2')
  } finally {
    hideFileEntryToast()
    globalThis.fetch = savedFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

test('openConversationFileInGis：取消选层关闭弹窗并清除 loading；提交失败保留弹窗可重试 / cancel and retry on failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-wsdrag-sel2-'))
  const savedFetch = globalThis.fetch
  try {
    const file = join(dir, 'many.topojson')
    writeFileSync(file, JSON.stringify(sampleTopology(12)))
    const runId = 'c'.repeat(64)
    const needsBody = {
      ok: true, status: 'needs_selection', format: 'topojson', kind: 'vector-layers',
      fileName: 'many.topojson', runId, threshold: 10, effectiveSpatialLayers: 12,
      exceedsThreshold: true, layers: Array.from({ length: 12 }, (_, i) => ({ name: `l${i}`, spatial: true })),
    }

    // 1) 取消：不发起第二次请求，toast 清空
    let calls = 0
    globalThis.fetch = async () => { calls += 1; return jsonFetchResponse(needsBody) }
    const cancelPromise = openConversationFileInGis({ name: 'many.topojson', path: file }, 'sess-drag')
    const pending1 = await waitPending()
    assert.equal(calls, 1)
    resolveLayerSelection()
    await cancelPromise
    assert.equal(getPendingLayerSelection(), null)
    assert.equal(toastNow(), null)
    assert.equal(calls, 1, '取消后不应再发请求')
    hideFileEntryToast()

    // 2) 第一次提交失败（PLAN_EXPIRED）→ 弹窗保留、toast 报错；第二次提交成功
    let postCalls = 0
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body)
      if (!body.runId) return jsonFetchResponse(needsBody)
      postCalls += 1
      if (postCalls === 1) return jsonFetchResponse({ ok: false, message: '图层选择已过期（超过 10 分钟）', code: 'PLAN_EXPIRED' }, 400)
      return jsonFetchResponse({ ok: true, status: 'loaded', layers: [{ name: 'l3' }] })
    }
    const retryPromise = openConversationFileInGis({ name: 'many.topojson', path: file }, 'sess-drag')
    const pending2 = await waitPending()
    await assert.rejects(() => pending2.submit(['l3']), /图层选择已过期/)
    assert.ok(getPendingLayerSelection(), '失败后弹窗应保留可重试')
    assert.equal(toastNow()?.kind, 'fail')
    assert.match(toastNow()?.text ?? '', /上图失败：图层选择已过期/)
    await pending2.submit(['l3'])
    assert.equal(getPendingLayerSelection(), null)
    await retryPromise
    assert.equal(toastNow()?.kind, 'ok')
    assert.equal(toastNow()?.text, '已上图：l3')
  } finally {
    hideFileEntryToast()
    globalThis.fetch = savedFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

test('openConversationFileInGis：URL 回退 content-length 超 32MB 直接引导且不发起 import / >32MB URL fallback', async () => {
  const savedFetch = globalThis.fetch
  try {
    const calls = []
    globalThis.fetch = async (url) => {
      calls.push(String(url))
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(33 * 1024 * 1024) : null) },
        blob: async () => ({ size: 33 * 1024 * 1024 }),
      }
    }
    await openConversationFileInGis({ name: 'big.pmtiles', url: 'https://gw.example.test/files/big.pmtiles' }, 'sess-drag')
    assert.equal(calls.length, 1, '超限后不应继续拉取或调用 /webgis/import')
    assert.equal(calls[0], 'https://gw.example.test/files/big.pmtiles')
    assert.equal(toastNow()?.kind, 'fail')
    assert.match(toastNow()?.text ?? '', /上图失败：/)
    assert.match(toastNow()?.text ?? '', /32MB/)
    assert.match(toastNow()?.text ?? '', /big\.pmtiles/)
    assert.match(toastNow()?.text ?? '', /工作区/)
    const guide = uploadLimitGuide('big.pmtiles', 33 * 1024 * 1024)
    assert.equal(toastNow()?.text, `上图失败：${guide}`)
  } finally {
    hideFileEntryToast()
    globalThis.fetch = savedFetch
  }
})

test('importBrowserFileToGis：.gdb 与 >32MB 前置拒绝不读取文件、不发请求；普通上传 needs_selection 二次提交不重传 data / browser upload flow', async () => {
  const savedFetch = globalThis.fetch
  const restoreFileReader = installFileReaderPolyfill()
  let calls = 0
  globalThis.fetch = async () => { calls += 1; throw new Error('不应发请求') }
  try {
    // .gdb 目录
    await importBrowserFileToGis({ size: 10 }, 'city.gdb', 'sess-drag')
    assert.equal(toastNow()?.kind, 'fail')
    assert.equal(toastNow()?.text, gdbUploadGuide('city.gdb'))
    assert.match(toastNow()?.text ?? '', /File Geodatabase/)
    assert.match(toastNow()?.text ?? '', /工作区/)
    assert.equal(calls, 0)

    // >32MB 前置拒绝（不读文件内容）
    await importBrowserFileToGis({ size: 32 * 1024 * 1024 + 1 }, 'huge.mbtiles', 'sess-drag')
    assert.equal(toastNow()?.kind, 'fail')
    assert.match(toastNow()?.text ?? '', /32MB/)
    assert.match(toastNow()?.text ?? '', /huge\.mbtiles/)
    assert.equal(calls, 0)
    hideFileEntryToast()

    // 普通上传：首次 /webgis/import 带 base64 → needs_selection；二次提交只传 runId + layers
    const seen = []
    const runId = 'd'.repeat(64)
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body)
      seen.push({ url: String(url), body })
      if (!body.runId) {
        return jsonFetchResponse({
          ok: true, status: 'needs_selection', format: 'topojson', kind: 'vector-layers',
          fileName: 'small.topojson', runId, threshold: 10, effectiveSpatialLayers: 1,
          layers: [{ name: 'pts', spatial: true }],
        })
      }
      return jsonFetchResponse({ ok: true, status: 'loaded', layers: [{ name: 'pts' }], message: '已加载 pts' })
    }
    const topo = Buffer.from(JSON.stringify(sampleTopology(2)), 'utf8')
    const file = new File([topo], 'small.topojson', { type: 'application/json' })
    const p = importBrowserFileToGis(file, 'small.topojson', 'sess-drag')
    const pending = await waitPending()
    assert.equal(pending.inspect.runId, runId)
    assert.equal(seen.length, 1)
    assert.equal(seen[0].url, '/webgis/import?session=sess-drag')
    assert.equal(seen[0].body.name, 'small.topojson')
    assert.equal(Buffer.from(seen[0].body.data, 'base64').equals(topo), true, '首次上传应携带完整 base64 内容')
    await pending.submit(['pts'])
    await p
    assert.equal(seen.length, 2)
    assert.deepEqual(seen[1].body, { runId, layers: ['pts'] })
    assert.equal('data' in seen[1].body, false, '二次提交不应重传 data')
    assert.equal(toastNow()?.kind, 'ok')
    assert.equal(toastNow()?.text, '已加载 pts')
  } finally {
    hideFileEntryToast()
    globalThis.fetch = savedFetch
    restoreFileReader()
  }
})

test('handleGisDropTransfer：多文件失败汇总、gdb/32MB 引导、不支持格式提示与 DuckMap 引用拖拽 / drop transfer handling', async () => {
  const savedFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => { calls += 1; throw new Error('不应发请求') }
  try {
    // 1) 多文件（.gdb + 超 32MB）：逐个前置拒绝并汇总为一条 fail toast
    const dtMulti = {
      types: ['Files'],
      files: [
        { name: 'city.gdb', size: 10 },
        { name: 'huge.pmtiles', size: 32 * 1024 * 1024 + 5 },
      ],
      getData: () => '',
    }
    const handled = await handleGisDropTransfer(dtMulti, 'sess-drag')
    assert.equal(handled, true)
    assert.equal(calls, 0)
    assert.equal(toastNow()?.kind, 'fail')
    assert.match(toastNow()?.text ?? '', /失败 2 个：/)
    assert.match(toastNow()?.text ?? '', /city\.gdb/)
    assert.match(toastNow()?.text ?? '', /File Geodatabase/)
    assert.match(toastNow()?.text ?? '', /huge\.pmtiles/)
    assert.match(toastNow()?.text ?? '', /32MB/)
    hideFileEntryToast()

    // 2) 不支持格式提示包含新格式列表
    const dtUnsupported = {
      types: ['Files'],
      files: [{ name: 'notes.dbf', size: 12 }],
      getData: () => '',
    }
    assert.equal(await handleGisDropTransfer(dtUnsupported, 'sess-drag'), true)
    assert.equal(toastNow()?.kind, 'fail')
    assert.match(toastNow()?.text ?? '', /暂不支持该文件格式：notes\.dbf/)
    assert.match(toastNow()?.text ?? '', /\.mbtiles\/\.pmtiles/)
    hideFileEntryToast()

    // 3) 不支持格式且超 32MB：附带大小引导
    const dtUnsupportedBig = {
      types: ['Files'],
      files: [{ name: 'archive.dbf', size: 40 * 1024 * 1024 }],
      getData: () => '',
    }
    await handleGisDropTransfer(dtUnsupportedBig, 'sess-drag')
    assert.match(toastNow()?.text ?? '', /archive\.dbf/)
    assert.match(toastNow()?.text ?? '', /40\.0MB 超过 32MB 上传上限/)
    hideFileEntryToast()

    // 4) DuckMap 拖拽载荷（path）→ load-local 加载成功
    const dir = mkdtempSync(join(tmpdir(), 'duckmap-wsdrag-drop-'))
    try {
      const file = join(dir, 'small.topojson')
      writeFileSync(file, JSON.stringify(sampleTopology(2)))
      globalThis.fetch = async (url, init) => {
        calls += 1
        assert.equal(String(url), '/webgis/load-local?session=sess-drag')
        const body = JSON.parse(init.body)
        assert.deepEqual(body, { path: file, workspaceOnly: true })
        return jsonFetchResponse({ ok: true, status: 'loaded', layers: [{ name: 'pts' }, { name: 'roads' }] })
      }
      const ref = workspaceFileRefFromPath(file)
      const dtRef = {
        types: ['application/x-dsh-duckmap-file'],
        files: [],
        getData: (mime) => (mime === 'application/x-dsh-duckmap-file' ? JSON.stringify(ref) : ''),
      }
      assert.equal(await handleGisDropTransfer(dtRef, 'sess-drag'), true)
      assert.equal(calls, 1)
      assert.equal(toastNow()?.kind, 'ok')
      assert.equal(toastNow()?.text, '已加载 2 层：pts、roads')
      hideFileEntryToast()

      // 5) 空载荷返回 false
      assert.equal(await handleGisDropTransfer(null, 'sess-drag'), false)
      assert.equal(await handleGisDropTransfer({ types: [], files: [], getData: () => '' }, 'sess-drag'), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  } finally {
    hideFileEntryToast()
    globalThis.fetch = savedFetch
  }
})

test('dash 文件识别与工作区引用：.dash 仅以 workspaceOnly 引用，.sql/.nb 不走 GIS 拖拽 / dash recognition & workspace refs', () => {
  assert.equal(isDashFile('boards/sales.dash'), true)
  assert.equal(isDashFile('C:\\ws\\a.DASH'), true)
  assert.equal(isDashFile('a.dash?rev=1'), true)
  assert.equal(isDashFile('a.html'), false)
  assert.equal(isDashFile(null), false)
  assert.equal(isStudioDocFile('q.sql'), true)
  assert.equal(isStudioDocFile('n.nb'), true)
  assert.equal(isStudioDocFile('d.dash'), true)
  assert.equal(isStudioDocFile('a.txt'), false)

  assert.deepEqual(workspaceFileRefFromPath('/ws/boards/sales.dash'), {
    name: 'sales.dash',
    path: '/ws/boards/sales.dash',
    workspaceOnly: true,
  })
  assert.equal(workspaceFileRefFromPath('/ws/q.sql'), null, '.sql 不走 GIS 拖拽引用')
  assert.equal(workspaceFileRefFromPath('/ws/n.nb'), null, '.nb 不走 GIS 拖拽引用')
})

test('openConversationDashInPane：仅本地工作区路径，拒绝 http(s) URL；成功写 store + openPanel / local workspace only & store sync', async () => {
  const savedFetch = globalThis.fetch
  const calls = []
  const pane = {
    id: 'pane_dash1', title: 'sales', url: '', mediaKind: 'dash',
    sourcePath: 'boards/sales.dash', sourceMtimeMs: 1234, createdAt: 99,
  }
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) })
    return jsonFetchResponse({ ok: true, pane, panes: [pane], focusId: pane.id, seq: 5, message: '已在分屏视图打开：sales' })
  }
  try {
    iframePanesStore.resetForSessionSwitch()
    // 1) http(s) URL 直接拒绝：不发请求
    await openConversationDashInPane({ name: 'evil.dash', url: 'https://example.com/evil.dash' }, 'sess-drag')
    assert.equal(calls.length, 0)
    assert.equal(toastNow()?.kind, 'fail')
    assert.equal(toastNow()?.text, '看板文件需来自本地工作区')
    hideFileEntryToast()

    // 2) 本地工作区路径：POST /webgis/html-pane/open（workspaceOnly + clientCwd）
    await openConversationDashInPane({ name: 'sales.dash', path: 'boards/sales.dash' }, 'sess-drag', '/ws')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, '/webgis/html-pane/open?session=sess-drag')
    assert.deepEqual(calls[0].body, {
      path: 'boards/sales.dash',
      title: 'sales.dash',
      workspaceOnly: true,
      clientCwd: '/ws',
    })
    const snap = iframePanesStore.getSnapshot()
    assert.equal(snap.panelOpen, true)
    assert.equal(snap.panes.length, 1)
    assert.equal(snap.panes[0].id, 'pane_dash1')
    assert.equal(snap.panes[0].mediaKind, 'dash')
    assert.equal(snap.panes[0].sourcePath, 'boards/sales.dash')
    assert.equal(snap.panes[0].sourceMtimeMs, 1234)
    assert.equal(snap.panes[0].url, '')
    assert.equal(snap.panes[0].origin, 'server')
    assert.equal(toastNow()?.kind, 'ok')
    assert.equal(toastNow()?.text, '已在分屏视图打开：sales')
    hideFileEntryToast()

    // 3) 服务端失败：toast 报错且不污染 store
    iframePanesStore.resetForSessionSwitch()
    globalThis.fetch = async () => jsonFetchResponse({ ok: false, message: '看板文件校验失败：x' }, 400)
    await openConversationDashInPane({ name: 'bad.dash', path: 'bad.dash' }, 'sess-drag')
    assert.equal(toastNow()?.kind, 'fail')
    assert.match(toastNow()?.text ?? '', /打开看板失败：看板文件校验失败/)
    assert.equal(iframePanesStore.getSnapshot().panes.length, 0)
    assert.equal(iframePanesStore.getSnapshot().panelOpen, false)
  } finally {
    hideFileEntryToast()
    iframePanesStore.resetForSessionSwitch()
    globalThis.fetch = savedFetch
  }
})

test('handleGisDropTransfer：.dash URL 拒绝、无宿主机路径的原生文件拒绝，本地路径走 dash 面板 / dash drag routing', async () => {
  const savedFetch = globalThis.fetch
  const calls = []
  const pane = {
    id: 'pane_dash2', title: 'kpi', url: '', mediaKind: 'dash',
    sourcePath: 'kpi.dash', sourceMtimeMs: 42, createdAt: 7,
  }
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) })
    return jsonFetchResponse({ ok: true, pane, panes: [pane], focusId: pane.id, seq: 2 })
  }
  try {
    iframePanesStore.resetForSessionSwitch()

    // 1) URI http(s) .dash → 拒绝且不发请求
    assert.equal(await handleGisDropTransfer({
      types: ['text/uri-list'], files: [], getData: (m) => (m === 'text/uri-list' ? 'https://example.com/a.dash' : ''),
    }, 'sess-drag'), true)
    assert.equal(calls.length, 0)
    assert.equal(toastNow()?.kind, 'fail')
    assert.equal(toastNow()?.text, '看板文件需来自本地工作区')
    hideFileEntryToast()

    // 2) DownloadURL .dash URL → 拒绝且不发请求
    assert.equal(await handleGisDropTransfer({
      types: ['DownloadURL'], files: [],
      getData: (m) => (m === 'DownloadURL' ? 'application/octet-stream:x.dash:https://example.com/x.dash' : ''),
    }, 'sess-drag'), true)
    assert.equal(calls.length, 0)
    assert.equal(toastNow()?.kind, 'fail')
    hideFileEntryToast()

    // 3) 原生 File 无宿主机路径 → 拒绝（浏览器无法读工作区外本地 .dash）
    assert.equal(await handleGisDropTransfer({
      types: ['Files'], files: [{ name: 'local.dash', size: 100 }], getData: () => '',
    }, 'sess-drag'), true)
    assert.equal(calls.length, 0)
    assert.equal(toastNow()?.kind, 'fail')
    assert.equal(toastNow()?.text, '看板文件需来自本地工作区')
    hideFileEntryToast()

    // 4) 原生 File 带 Electron 宿主机路径 → 走 /html-pane/open workspaceOnly
    assert.equal(await handleGisDropTransfer({
      types: ['Files'], files: [{ name: 'kpi.dash', size: 100, path: 'kpi.dash' }], getData: () => '',
    }, 'sess-drag'), true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, '/webgis/html-pane/open?session=sess-drag')
    assert.equal(calls[0].body.workspaceOnly, true)
    assert.equal(calls[0].body.path, 'kpi.dash')
    assert.equal(iframePanesStore.getSnapshot().panes[0].mediaKind, 'dash')
    assert.equal(toastNow()?.kind, 'ok')
    hideFileEntryToast()

    // 5) DuckMap 拖拽引用（path）→ 走 dash 面板
    calls.length = 0
    assert.equal(await handleGisDropTransfer({
      types: ['application/x-dsh-duckmap-file'], files: [],
      getData: (m) => (m === 'application/x-dsh-duckmap-file'
        ? JSON.stringify({ name: 'kpi.dash', path: 'kpi.dash', workspaceOnly: true }) : ''),
    }, 'sess-drag'), true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].body.workspaceOnly, true)

    // 6) openConversationHtmlInPane 对 .dash 也自动路由到 dash（URL 仍拒绝）
    calls.length = 0
    await openConversationHtmlInPane({ name: 'x.dash', url: 'https://example.com/x.dash' }, 'sess-drag')
    assert.equal(calls.length, 0)
    assert.equal(toastNow()?.kind, 'fail')
    assert.equal(toastNow()?.text, '看板文件需来自本地工作区')
    hideFileEntryToast()

    // 7) 纯文本本地路径 .dash → 走 dash 面板（不当作 HTML）
    calls.length = 0
    assert.equal(await handleGisDropTransfer({
      types: ['text/plain'], files: [], getData: (m) => (m === 'text/plain' ? 'boards/kpi.dash' : ''),
    }, 'sess-drag'), true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].body.path, 'boards/kpi.dash')
    assert.equal(calls[0].body.workspaceOnly, true)
    assert.equal(toastNow()?.kind, 'ok')
  } finally {
    hideFileEntryToast()
    iframePanesStore.resetForSessionSwitch()
    globalThis.fetch = savedFetch
  }
})
