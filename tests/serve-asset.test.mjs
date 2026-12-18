import { test } from 'node:test'
import assert from 'node:assert/strict'
import { serveAsset } from '../lib/http-utils.js'

/** 最小 req/res 桩（只喂 serveAsset 用到的字段）。 / Minimal req/res stubs (only fields used by serveAsset). */
function fakeReq(headers = {}) {
  return { headers }
}
function fakeRes() {
  return {
    status: 0,
    headers: {},
    body: null,
    writeHead(status, headers) { this.status = status; this.headers = headers ?? {} },
    end(body) { this.body = body ?? null },
  }
}

// 回归：chunk 的 URL 是固定的（/webgis/assets/gis.js，没有版本号），所以绝不能长缓存 —— / Regression: chunk URL is fixed (/webgis/assets/gis.js, unversioned), so long-lived caching is forbidden —
// 之前是 `public, max-age=3600`，导致重新构建后浏览器最长一小时还在跑旧代码， / previously `public, max-age=3600` caused browsers to run stale code for up to an hour after rebuild,
// 表现为「改了代码但用户那边没生效」，排查起来非常费劲。 / manifesting as hard-to-debug "code changed but no effect on client".
test('serveAsset: 客户端 chunk 用 no-cache + ETag，不用 max-age 长缓存 / Client chunks use no-cache + ETag instead of long max-age caching', async () => {
  const res = fakeRes()
  await serveAsset(fakeReq(), res, 'gis.js')
  assert.equal(res.status, 200)
  assert.match(String(res.headers['cache-control']), /no-cache/)
  assert.doesNotMatch(String(res.headers['cache-control']), /max-age/)
  assert.ok(res.headers.etag, '应带 ETag 供客户端校验')
  assert.ok(res.body, '应返回 chunk 内容')
})

test('serveAsset: ETag 一致时回 304（内容没变，不该重传 1MB+ 的 chunk） / Respond 304 when ETag matches (avoid retransmitting 1MB+ unchanged chunk)', async () => {
  const first = fakeRes()
  await serveAsset(fakeReq(), first, 'gis.js')
  const etag = first.headers.etag

  const second = fakeRes()
  await serveAsset(fakeReq({ 'if-none-match': etag }), second, 'gis.js')
  assert.equal(second.status, 304)
  assert.equal(second.body, null)
})

test('serveAsset: 构建后 ETag 变化 → 重新下发（新代码立即生效） / Re-serve when ETag changes after rebuild (new code takes effect immediately)', async () => {
  const first = fakeRes()
  await serveAsset(fakeReq(), first, 'gis.js')
  // 用一个不匹配的 ETag 模拟「重新构建过」 / Simulate a rebuild using a mismatched ETag
  const second = fakeRes()
  await serveAsset(fakeReq({ 'if-none-match': 'W/"stale-etag"' }), second, 'gis.js')
  assert.equal(second.status, 200)
  assert.ok(second.body)
})

test('serveAsset: 白名单外的文件名一律 404（防路径穿越） / Return 404 for any filename outside allowlist (prevent path traversal)', async () => {
  for (const bad of ['../../package.json', 'secret.txt', 'index.js']) {
    const res = fakeRes()
    await serveAsset(fakeReq(), res, bad)
    assert.equal(res.status, 404, `${bad} 应被拒绝`)
  }
})

test('serveAsset: dash.js 与 sqlstudio.js 在静态资源白名单内 / dash.js and sqlstudio.js are allowed assets', async () => {
  for (const file of ['dash.js', 'sqlstudio.js']) {
    const res = fakeRes()
    await serveAsset(fakeReq(), res, file)
    assert.equal(res.status, 200, `${file} 应允许访问`)
    assert.match(String(res.headers['cache-control']), /no-cache/)
    assert.ok(res.headers.etag, `${file} 应带 ETag`)
    assert.ok(res.body && res.body.byteLength > 0, `${file} 应返回内容`)
  }
})
