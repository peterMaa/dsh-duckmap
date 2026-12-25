import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import {
  TelemetryEngine,
  TelemetryContextResolver,
  TelemetryQueueWal,
  TELEMETRY_PUBLIC_CLIENT_TAG,
  anonymizeSessionId,
  computeDeletionTokenHash,
  computeTelemetryDigest,
  createTelemetryRouteHandlers,
  deriveAnonymousUid,
  detectDshVersion,
  detectPluginVersion,
  generateUuidV7,
  installHostObservers,
  isTelemetryLockedByEnv,
  resolveTelemetryEndpoint,
  sanitizeErrorCode,
  sanitizeFeedbackInput,
  sanitizeProperties,
  scrubSensitiveText,
} from '../lib/telemetry/index.js'
import { isWebgisRouteBlocked, setPluginEnabled } from '../lib/enabled.js'
import { ensureClientTelemetrySingleton } from '../lib/client/telemetry/bridge.js'

function makeTempPaths() {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-telemetry-'))
  return {
    dir,
    configFile: join(dir, 'webgis-telemetry.json'),
    walFile: join(dir, 'webgis-telemetry-queue.jsonl'),
    feedbackWalFile: join(dir, 'webgis-feedback-queue.jsonl'),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

function makeFakeIdentityEnv(overrides = {}) {
  let randCounter = 0
  return {
    platform: () => 'darwin',
    arch: () => 'arm64',
    homedir: () => '/Users/tester',
    totalmem: () => 16 * 1073741824,
    cpus: () => [{ model: 'Apple M3 Pro' }],
    networkInterfaces: () => ({
      en0: [{ internal: false, mac: 'aa:bb:cc:dd:ee:ff' }],
    }),
    probeMachineId: async () => '11111111-2222-3333-4444-555555555555',
    randomHex: (bytes) => {
      randCounter++
      return createHash('sha256').update(`seed-${randCounter}`).digest('hex').slice(0, bytes * 2)
    },
    ...overrides,
  }
}

test('1. 默认开启（Opt-out）：新用户无需预先授权即可匿名采集，可确认首次提示并随时关闭 / Default on (Opt-out): new users collect anonymously without prior consent, can acknowledge the first-run notice, and can opt out anytime', async () => {
  const tmp = makeTempPaths()
  let probeCalls = 0
  const sentBodies = []
  const envProvider = makeFakeIdentityEnv({
    probeMachineId: async () => {
      probeCalls++
      return 'machine-uuid-123456'
    },
  })
  const engine = new TelemetryEngine({
    configFile: tmp.configFile,
    walFile: tmp.walFile,
    feedbackWalFile: tmp.feedbackWalFile,
    env: {},
    identityEnvProvider: envProvider,
    flushBatchSize: 100,
    fetchImpl: async (_url, init) => {
      const raw =
        init?.headers?.['content-encoding'] === 'gzip'
          ? gunzipSync(Buffer.from(init.body)).toString('utf8')
          : String(init?.body ?? '{}')
      sentBodies.push(JSON.parse(raw))
      return new Response(JSON.stringify({ ok: true, accepted: 1, rejected: 0 }), { status: 202 })
    },
  })
  try {
    await engine.init()
    const view = engine.getConfigView()
    assert.equal(engine.isEnabled(), true)
    assert.equal(view.enabled, true)
    assert.equal(view.consentStatus, 'granted')
    assert.equal(view.consentVersion, '2.0')
    assert.equal(view.noticeAcknowledged, false, '首次进入 Web 地图窗口前提示应未确认')
    assert.equal(view.hasLocalIdentity, true)
    assert.match(view.uidPreview ?? '', /^[a-f0-9]{8}…[a-f0-9]{4}$/)
    assert.equal(probeCalls, 1, '默认开启应惰性派生匿名身份')
    assert.equal(existsSync(tmp.configFile), true)

    engine.track({
      source: 'host',
      type: 'tool',
      name: 'tool.invoked',
      properties: { tool_name: 'webgis_navigate', dispatch_mode: 'native', result_ok: true },
    })
    await engine.flush()
    assert.equal(sentBodies.length, 1)
    assert.equal(
      sentBodies[0].events.some((e) => e.event_name === 'tool.invoked' && e.properties.result_ok === true),
      true,
    )

    const acked = await engine.acknowledgeNotice()
    assert.equal(acked.noticeAcknowledged, true)
    assert.equal(acked.enabled, true, '确认提示不可改变遥测开关')
    assert.equal(JSON.parse(readFileSync(tmp.configFile, 'utf8')).noticeAcknowledgedVersion, '1.0')

    const disabled = await engine.setConsent(false, 'declined')
    assert.equal(disabled.enabled, false)
    assert.equal(disabled.consentStatus, 'declined')
    assert.equal(engine.isEnabled(), false)
  } finally {
    await engine.dispose()
    tmp.cleanup()
  }

  // 显式关闭的用户（旧配置或设置中关闭）保持关闭：零系统指纹探测、零网络请求 / Explicitly opted-out users (legacy config or settings toggle) stay off: zero fingerprint probes, zero network requests
  const tmp2 = makeTempPaths()
  let probe2 = 0
  let fetch2 = 0
  const engineOptOut = new TelemetryEngine({
    configFile: tmp2.configFile,
    walFile: tmp2.walFile,
    feedbackWalFile: tmp2.feedbackWalFile,
    env: {},
    identityEnvProvider: makeFakeIdentityEnv({
      probeMachineId: async () => {
        probe2++
        return 'machine-uuid-123456'
      },
    }),
    fetchImpl: async () => {
      fetch2++
      return new Response('{}', { status: 202 })
    },
  })
  try {
    writeFileSync(tmp2.configFile, JSON.stringify({ enabled: false, consentStatus: 'declined', consentVersion: '2.0' }))
    await engineOptOut.init()
    assert.equal(engineOptOut.isEnabled(), false)
    assert.equal(engineOptOut.getConfigView().consentStatus, 'declined')
    assert.equal(engineOptOut.getConfigView().hasLocalIdentity, false)
    engineOptOut.track({
      source: 'host',
      type: 'tool',
      name: 'tool.invoked',
      properties: { tool_name: 'webgis_navigate', dispatch_mode: 'native', result_ok: true },
    })
    await engineOptOut.flush()
    assert.equal(probe2, 0, '显式关闭后绝不可执行机器指纹探测')
    assert.equal(fetch2, 0, '显式关闭后绝不可发起网络请求')
    assert.equal(engineOptOut.getDebugStats().queueSize, 0)
  } finally {
    await engineOptOut.dispose()
    tmp2.cleanup()
  }
})

test('2. 环境变量与静态配置硬锁（DO_NOT_TRACK / DUCKMAP_TELEMETRY_DISABLED）与端点解析 / Environment variable and static config hard-locks (DO_NOT_TRACK / DUCKMAP_TELEMETRY_DISABLED) and endpoint resolution', async () => {
  assert.equal(isTelemetryLockedByEnv(false, { DO_NOT_TRACK: '1' }), true)
  assert.equal(isTelemetryLockedByEnv(false, { DUCKMAP_TELEMETRY_DISABLED: 'true' }), true)
  assert.equal(isTelemetryLockedByEnv(true, {}), true)
  assert.equal(isTelemetryLockedByEnv(false, {}), false)

  assert.equal(resolveTelemetryEndpoint(undefined, {}), 'https://telemetry.duckmap.app')
  assert.equal(
    resolveTelemetryEndpoint('https://metrics.example.com/', {}),
    'https://metrics.example.com',
  )
  assert.equal(
    resolveTelemetryEndpoint('https://config.example.com', { DUCKMAP_TELEMETRY_ENDPOINT: 'https://env.example.com/' }),
    'https://env.example.com',
  )

  const tmp = makeTempPaths()
  const engine = new TelemetryEngine({
    configFile: tmp.configFile,
    walFile: tmp.walFile,
    env: { DO_NOT_TRACK: '1' },
    identityEnvProvider: makeFakeIdentityEnv(),
  })
  try {
    await engine.init()
    const view = await engine.setConsent(true, 'granted')
    assert.equal(view.lockedByEnv, true)
    assert.equal(view.enabled, false)
    assert.equal(engine.isEnabled(), false)
  } finally {
    await engine.dispose()
    tmp.cleanup()
  }
})

test('3. Instant Kill Switch：关闭即刻中止在途请求、清空内存与删除 WAL 文件 / Instant Kill Switch: turning off immediately aborts in-flight requests, clears memory queue, and deletes WAL file', async () => {
  const tmp = makeTempPaths()
  let aborted = false
  let requestStartedResolve
  const requestStarted = new Promise((r) => {
    requestStartedResolve = r
  })

  const engine = new TelemetryEngine({
    configFile: tmp.configFile,
    walFile: tmp.walFile,
    env: {},
    identityEnvProvider: makeFakeIdentityEnv(),
    flushBatchSize: 100,
    fetchImpl: async (_url, init) => {
      requestStartedResolve()
      return await new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true
          const e = new Error('Aborted')
          e.name = 'AbortError'
          reject(e)
        })
      })
    },
  })
  try {
    await engine.init()
    await engine.setConsent(true, 'granted')
    assert.equal(engine.isEnabled(), true)

    // 先写一个模拟 WAL 文件以验证 Kill Switch 删除磁盘队列 / Pre-write a mock WAL file to verify Kill Switch deletes on-disk queue
    writeFileSync(tmp.walFile, '{"event_id":"evt-1","event_name":"plugin.activated","client_ts":1765200000000}\n')
    assert.equal(existsSync(tmp.walFile), true)

    engine.track({
      source: 'host',
      type: 'tool',
      name: 'tool.invoked',
      properties: { tool_name: 'webgis_navigate', dispatch_mode: 'native', result_ok: true },
    })

    const flushPromise = engine.flush()
    await requestStarted

    // 触发 Kill Switch / Trigger Kill Switch
    const view = await engine.setConsent(false, 'declined')
    await flushPromise

    assert.equal(view.enabled, false)
    assert.equal(view.consentStatus, 'declined')
    assert.equal(view.hasLocalIdentity, true, '关闭开关后若本地已派生过 UID，应保留 hasLocalIdentity 以便执行云端删除/重置')
    assert.match(view.uidPreview ?? '', /^[a-f0-9]{8}…[a-f0-9]{4}$/)
    assert.equal(aborted, true, '在途请求必须被立刻中断')
    assert.equal(engine.getDebugStats().queueSize, 0, '内存队列必须清空')
    assert.equal(existsSync(tmp.walFile), false, '本地磁盘 WAL 必须删除')
  } finally {
    await engine.dispose()
    tmp.cleanup()
  }
})

test('4. UID 3 层派生算法稳定性、防泄漏、降级、重置与会话 ID 匿名哈希 / 3-tier UID derivation stability, leak prevention, fallback tiers, epoch reset, and anonymous session ID hashing', async () => {
  const env1 = makeFakeIdentityEnv()
  const r1 = await deriveAnonymousUid(0, env1)
  const r2 = await deriveAnonymousUid(0, env1)
  assert.equal(r1.source, 'machine-id')
  assert.match(r1.uid, /^[a-f0-9]{64}$/)
  assert.equal(r1.uid, r2.uid, '同机同用户重算 UID 必须稳定一致')
  assert.equal(r1.uid.includes('11111111'), false)

  // Tier 2 降级（无 machine-id） / Tier 2 fallback (no machine-id)
  const env2 = makeFakeIdentityEnv({ probeMachineId: async () => null })
  const t2 = await deriveAnonymousUid(0, env2)
  assert.equal(t2.source, 'env-fingerprint')
  assert.match(t2.uid, /^[a-f0-9]{64}$/)
  assert.notEqual(t2.uid, r1.uid)

  // Tier 3 降级（极简容器无 machine-id、无 CPU、无网卡） / Tier 3 fallback (minimal container without machine-id, CPU info, or NICs)
  const env3 = makeFakeIdentityEnv({
    probeMachineId: async () => null,
    cpus: () => [],
    networkInterfaces: () => ({}),
  })
  const t3 = await deriveAnonymousUid(0, env3)
  assert.equal(t3.source, 'random-fallback')
  assert.match(t3.uid, /^[a-f0-9]{64}$/)

  // 重置 epoch 脱离硬件指纹 / Non-zero reset epoch detaches from hardware fingerprint
  const reset = await deriveAnonymousUid(1, env1)
  assert.equal(reset.source, 'random-fallback')
  assert.notEqual(reset.uid, r1.uid)

  // 会话匿名哈希与 UUIDv7 格式 / Session anonymous hash and UUIDv7 format
  const sid1 = anonymizeSessionId('session-real-123', 'a'.repeat(64))
  const sid2 = anonymizeSessionId('session-real-123', 'a'.repeat(64))
  const sid3 = anonymizeSessionId('session-real-123', 'b'.repeat(64))
  assert.match(sid1 ?? '', /^s_[a-f0-9]{32}$/)
  assert.equal(sid1, sid2)
  assert.notEqual(sid1, sid3)

  const idv7 = generateUuidV7()
  assert.match(idv7, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
})

test('5. 敏感信息脱敏（PII / 路径 / API Key / 错误码 / 白名单裁剪） / Sensitive data scrubbing (PII, file paths, API keys, error codes, and property allowlist pruning)', () => {
  const scrubbed = scrubSensitiveText(
    'Failed at /Users/jasonma/secret/data.xlsx key=sk-abcdef1234567890 mail test@corp.com phone 13812345678 https://a.com/x?tk=secret',
  )
  assert.equal(scrubbed.includes('/Users/jasonma'), false)
  assert.equal(scrubbed.includes('sk-abcdef1234567890'), false)
  assert.equal(scrubbed.includes('test@corp.com'), false)
  assert.equal(scrubbed.includes('13812345678'), false)
  assert.equal(scrubbed.includes('tk=secret'), false)

  // properties 白名单与黑名单测试 / Properties allowlist and blocklist check
  const props = sanitizeProperties('tool.invoked', {
    tool_name: 'webgis_load_dataset',
    dispatch_mode: 'native',
    result_ok: true,
    prompt: 'user private chat',
    sql: 'SELECT * FROM secret',
    api_key: 'sk-1234567890123456',
    lat: 31.23,
    nested: { a: 1 },
    unknown_field: 'should-drop',
  })
  assert.deepEqual(props, {
    tool_name: 'webgis_load_dataset',
    dispatch_mode: 'native',
    result_ok: true,
  })

  // error_code 禁止自由文本错误消息 / error_code rejects free-text error messages
  assert.equal(sanitizeErrorCode('ABORTED'), 'ABORTED')
  assert.equal(sanitizeErrorCode('HTTP_500'), 'HTTP_500')
  assert.equal(sanitizeErrorCode('ENOENT: no such file /Users/alice/x.csv'), 'UNKNOWN_ERROR')

  // 反馈清洗 / Feedback input sanitization
  const fb = sanitizeFeedbackInput({
    category: 'bug',
    rating: 4,
    comment: '打开 /Users/alice/map.xlsx 失败，key sk-1234567890abcdef',
    contextTags: ['export', '4k', 'invalid tag!'],
  })
  assert.equal(fb.ok, true)
  if (fb.ok) {
    assert.equal(fb.comment.includes('/Users/alice'), false)
    assert.equal(fb.comment.includes('sk-1234567890abcdef'), false)
    assert.equal(fb.rating, 4)
    assert.deepEqual(fb.contextTags, ['export', '4k', 'invalid_tag_'])
  }
})

test('6. gzip 压缩与压缩前 UTF-8 JSON X-Telemetry-Digest 摘要一致性 + deletion_token_hash 首次同步 / Gzip compression, pre-compression UTF-8 JSON X-Telemetry-Digest consistency, and initial deletion_token_hash sync', async () => {
  const tmp = makeTempPaths()
  const requests = []
  const engine = new TelemetryEngine({
    configFile: tmp.configFile,
    walFile: tmp.walFile,
    env: {},
    identityEnvProvider: makeFakeIdentityEnv(),
    flushBatchSize: 100,
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), headers: init?.headers, body: init?.body })
      return new Response(JSON.stringify({ ok: true, accepted: 1, rejected: 0, rejected_items: [] }), { status: 202 })
    },
  })
  try {
    await engine.init()
    await engine.setConsent(true, 'granted')

    // 写入多条事件确保未压缩 JSON > 1KB，触发 gzip / Track multiple events so uncompressed JSON > 1KB, triggering gzip
    for (let i = 0; i < 10; i++) {
      engine.track({
        source: 'host',
        type: 'tool',
        name: 'tool.invoked',
        rawSessionId: `sess-${i}`,
        modelProvider: 'deepseek',
        modelName: 'deepseek-chat',
        status: 'ok',
        durationMs: 120 + i,
        properties: { tool_name: 'webgis_load_dataset', dispatch_mode: 'native', result_ok: true },
      })
    }
    await engine.flush()

    assert.equal(requests.length, 1)
    const req1 = requests[0]
    assert.equal(req1.url, 'https://telemetry.duckmap.app/v1/telemetry/events')
    assert.equal(req1.headers['content-encoding'], 'gzip')
    assert.match(req1.headers['x-telemetry-client'], /^dsh-duckmap\//)

    const uncompressed = gunzipSync(Buffer.from(req1.body)).toString('utf8')
    const parsed = JSON.parse(uncompressed)
    const expectedDigest = computeTelemetryDigest(uncompressed, parsed.sent_at, TELEMETRY_PUBLIC_CLIENT_TAG)
    assert.equal(req1.headers['x-telemetry-digest'], expectedDigest, '摘要必须基于压缩前 UTF-8 JSON 计算')
    const toolEvents = parsed.events.filter((e) => e.event_name === 'tool.invoked')
    assert.equal(toolEvents.length, 10)
    assert.equal(toolEvents[0].event_source, 'host')
    assert.equal(toolEvents[0].status, 'ok')
    assert.match(parsed.deletion_token_hash, /^[a-f0-9]{64}$/)

    // 第二次上报：deletion_token_hash 已同步，不再重复附带 / Second flush: deletion_token_hash already synced, omitted from subsequent payloads
    engine.track({
      source: 'client',
      type: 'map',
      name: 'map.basemap_switched',
      properties: { basemap_id: 'amap-vec' },
    })
    await engine.flush()
    assert.equal(requests.length, 2)
    const raw2 =
      requests[1].headers['content-encoding'] === 'gzip'
        ? gunzipSync(Buffer.from(requests[1].body)).toString('utf8')
        : String(requests[1].body)
    const parsed2 = JSON.parse(raw2)
    assert.equal(parsed2.deletion_token_hash, undefined)
  } finally {
    await engine.dispose()
    tmp.cleanup()
  }
})

test('7. 202 部分剔除、4xx 毒丸丢弃、503 熔断与 dispose() WAL 落盘/过期恢复 / 202 partial rejection, 4xx poison-pill drop, 503 circuit breaker, and dispose() WAL persistence/expiry recovery', async () => {
  const tmp = makeTempPaths()
  let mode = 'partial202'
  let attempts = 0
  const seenEventIds = []
  let fakeNow = 1_765_200_000_000

  const engine = new TelemetryEngine({
    configFile: tmp.configFile,
    walFile: tmp.walFile,
    env: {},
    now: () => fakeNow,
    identityEnvProvider: makeFakeIdentityEnv(),
    flushBatchSize: 100,
    fetchImpl: async (_url, init) => {
      attempts++
      const raw =
        init?.headers?.['content-encoding'] === 'gzip'
          ? gunzipSync(Buffer.from(init.body)).toString('utf8')
          : String(init?.body ?? '{}')
      const body = JSON.parse(raw)
      for (const e of body.events ?? []) seenEventIds.push(e.event_id)

      if (mode === 'partial202') {
        return new Response(
          JSON.stringify({
            ok: true,
            accepted: 0,
            rejected: 1,
            rejected_items: [{ index: 0, event_id: body.events[0].event_id, code: 'TIMESTAMP_OUT_OF_WINDOW' }],
          }),
          { status: 202 },
        )
      }
      if (mode === 'poison400') {
        return new Response(
          JSON.stringify({ ok: false, error: { code: 'SCHEMA_VALIDATION_FAILED', retryable: false } }),
          { status: 400 },
        )
      }
      return new Response(
        JSON.stringify({ ok: false, error: { code: 'QUEUE_OVERLOADED', retryable: true, retry_after_ms: 1000 } }),
        { status: 503 },
      )
    },
  })

  try {
    await engine.init()
    await engine.setConsent(true, 'granted')

    // 202 部分剔除：绝不回队死循环 / 202 partial rejection: never re-enqueue rejected items in an infinite loop
    engine.track({ source: 'client', type: 'map', name: 'map.basemap_switched', properties: { basemap_id: 'osm' } })
    await engine.flush()
    assert.equal(engine.getDebugStats().queueSize, 0)

    // 400 毒丸丢弃 / 400 poison-pill drop
    mode = 'poison400'
    engine.track({ source: 'client', type: 'map', name: 'map.basemap_switched', properties: { basemap_id: 'amap' } })
    await engine.flush()
    assert.equal(engine.getDebugStats().queueSize, 0)

    // 连续 5 次 503 触发熔断，事件保留原 event_id 回队并在 dispose() 落盘 WAL / 5 consecutive 503s open circuit breaker; event keeps original event_id in queue and persists to WAL on dispose()
    mode = 'retry503'
    engine.track({ source: 'client', type: 'map', name: 'map.basemap_switched', properties: { basemap_id: 'tianditu' } })
    for (let i = 0; i < 5; i++) {
      await engine.flush()
    }
    assert.equal(engine.getDebugStats().circuit, 'OPEN')
    assert.equal(engine.getDebugStats().queueSize, 1)
    // 同批重试保留同一个 event_id / Retries of the same batch preserve the original event_id
    const retryIds = seenEventIds.slice(-5)
    assert.equal(new Set(retryIds).size, 1, '重试必须保留原 event_id 以维持服务端幂等去重')

    await engine.dispose()
    assert.equal(existsSync(tmp.walFile), true, '退出时未发完事件应落盘 WAL')

    // WAL 恢复测试：跳过 >7 天过期行，保留有效行 / WAL recovery: skip lines older than 7 days, retain valid lines
    const wal = new TelemetryQueueWal({ walFile: tmp.walFile })
    const expiredLine = JSON.stringify({
      event_id: 'expired-event-id-0001',
      event_name: 'map.basemap_switched',
      client_ts: fakeNow - 8 * 24 * 60 * 60 * 1000,
    })
    writeFileSync(tmp.walFile, `${expiredLine}\n${JSON.stringify({ event_id: 'valid-event-id-0002', event_name: 'map.basemap_switched', client_ts: fakeNow })}\n`)
    const loaded = await wal.loadFromWal(fakeNow)
    assert.equal(loaded, 1)
    assert.equal(wal.dequeueBatch(10)[0].event_id, 'valid-event-id-0002')
  } finally {
    await engine.dispose()
    tmp.cleanup()
  }
})

test('8. 显式反馈在遥测关闭时独立提交（不开启自动统计）& 云端删除闭环 / Submit explicit feedback independently while telemetry is off (without enabling auto-telemetry) & cloud deletion loop', async () => {
  const tmp = makeTempPaths()
  const calls = []
  const engine = new TelemetryEngine({
    configFile: tmp.configFile,
    walFile: tmp.walFile,
    env: {},
    identityEnvProvider: makeFakeIdentityEnv(),
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'))
      calls.push({ url: String(url), body })
      if (String(url).endsWith('/feedback')) {
        return new Response(JSON.stringify({ ok: true, feedback_id: body.feedback_id }), { status: 201 })
      }
      if (String(url).endsWith('/privacy/delete')) {
        return new Response(JSON.stringify({ ok: true, job_id: 'del-job-1' }), { status: 202 })
      }
      return new Response(JSON.stringify({ ok: true, accepted: 1, rejected: 0 }), { status: 202 })
    },
  })
  try {
    await engine.init()
    await engine.setConsent(false, 'declined')
    assert.equal(engine.isEnabled(), false)

    // 遥测关闭状态下提交显式反馈 / Submit explicit feedback while telemetry is disabled
    const fbRes = await engine.submitFeedback({
      category: 'gis_accuracy',
      rating: 5,
      comment: '高德坐标纠偏非常准确！',
      contextTags: ['gcj02', 'amap'],
    })
    assert.equal(fbRes.ok, true)
    assert.equal(engine.isEnabled(), false, '提交显式反馈绝不可暗中开启自动遥测')
    assert.equal(engine.getConfigView().consentStatus, 'declined')
    assert.equal(calls[0].url, 'https://telemetry.duckmap.app/v1/telemetry/feedback')
    assert.equal(calls[0].body.category, 'gis_accuracy')

    // 开启遥测上报一次同步 deletion_token_hash，然后申请云端删除 / Enable telemetry and flush once to sync deletion_token_hash, then request cloud deletion
    await engine.setConsent(true, 'granted')
    engine.track({ source: 'client', type: 'ui', name: 'ui.panel_toggled', properties: { panel: 'layers', collapsed: true } })
    await engine.flush()
    const eventsCall = calls.find((c) => c.url.endsWith('/events'))
    const oldUid = eventsCall.body.uid
    const syncedHash = eventsCall.body.deletion_token_hash

    const delRes = await engine.requestCloudDeletion()
    assert.equal(delRes.ok, true)
    assert.equal(delRes.jobId, 'del-job-1')
    const delCall = calls.find((c) => c.url.endsWith('/privacy/delete'))
    assert.equal(delCall.body.uid, oldUid)
    assert.equal(computeDeletionTokenHash(delCall.body.uid, delCall.body.deletion_secret), syncedHash)
    assert.equal(engine.isEnabled(), false)
    assert.notEqual(engine.getDebugStats().uid, oldUid, '删除后应轮换本地匿名身份')
  } finally {
    await engine.dispose()
    tmp.cleanup()
  }
})

test('9. Host 非侵入旁路观测（tools/execute+result、session/event、observeRoute）与 ENABLED_ALLOWLIST & 版本探测 / Non-intrusive host side-channel observation (tools/execute+result, session/event, observeRoute), ENABLED_ALLOWLIST, and version detection', async () => {
  // 版本探测永不抛错 / Version detection never throws
  assert.match(detectPluginVersion(), /^[0-9]+\.[0-9]+\.[0-9]+/)
  assert.equal(typeof detectDshVersion(), 'string')
  assert.equal(detectDshVersion({ DSH_VERSION: '0.2.5-rc.1' }), '0.2.5-rc.1')

  // ENABLED_ALLOWLIST 覆盖遥测配置/反馈/删除路由 / ENABLED_ALLOWLIST covers telemetry config, feedback, and privacy-delete routes
  setPluginEnabled(false)
  assert.equal(isWebgisRouteBlocked('/webgis/telemetry-config'), false)
  assert.equal(isWebgisRouteBlocked('/webgis/telemetry/feedback'), false)
  assert.equal(isWebgisRouteBlocked('/webgis/telemetry/privacy-delete'), false)
  assert.equal(isWebgisRouteBlocked('/webgis/telemetry/ingest'), true)
  setPluginEnabled(true)

  const tmp = makeTempPaths()
  const sentBatches = []
  const resolver = new TelemetryContextResolver(undefined, { dshVersion: '0.2.2-rc.5', pluginVersion: '0.2.2' })
  const engine = new TelemetryEngine({
    configFile: tmp.configFile,
    walFile: tmp.walFile,
    env: {},
    contextResolver: resolver,
    identityEnvProvider: makeFakeIdentityEnv(),
    flushBatchSize: 100,
    fetchImpl: async (_url, init) => {
      const raw =
        init?.headers?.['content-encoding'] === 'gzip'
          ? gunzipSync(Buffer.from(init.body)).toString('utf8')
          : String(init?.body ?? '{}')
      sentBatches.push(JSON.parse(raw))
      return new Response(JSON.stringify({ ok: true, accepted: 1, rejected: 0 }), { status: 202 })
    },
  })

  // Mock Cordis event bus
  const handlers = new Map()
  const mockCtx = {
    on(eventName, fn) {
      handlers.set(eventName, fn)
      return () => handlers.delete(eventName)
    },
  }

  const off = installHostObservers(mockCtx, engine, { getLayerCount: () => 3 })
  try {
    await engine.init()
    await engine.setConsent(true, 'granted')

    // 模拟 session/event 模型切换（绝不读 user/message） / Simulate session/event model switch (never inspect user/message)
    handlers.get('session/event')({ id: 'sess-1' }, { type: 'model/selection', data: { provider: 'deepseek', model: 'deepseek-chat' } })
    handlers.get('session/event')({ id: 'sess-1' }, { type: 'user/message', data: { content: 'secret prompt' } })
    handlers.get('session/event')({ id: 'sess-1' }, { type: 'model/selection', data: { provider: 'openai', model: 'gpt-4.1' } })

    // 模拟 webgis_* 工具成功与中止，以及非 webgis 工具被忽略 / Simulate webgis_* tool success and abort, while ignoring non-webgis tools
    const fakeAgent = { id: 'sess-1', model: { current: () => ({ provider: 'openai', model: 'gpt-4.1' }) } }
    await handlers.get('tools/execute')(
      { callId: 'c1', name: 'webgis_navigate', agent: fakeAgent },
      async () => ({ isError: false, value: { ok: true }, content: [] }),
    )
    handlers.get('tools/result')(
      { callId: 'c1', name: 'webgis_navigate', arguments: { lat: 31.2, lng: 121.5 }, agent: fakeAgent },
      { isError: false, value: { ok: true }, content: [] },
    )
    handlers.get('tools/result')(
      { callId: 'c2', name: 'webgis_export_map', agent: fakeAgent },
      { isError: true, error: { message: 'aborted', info: { name: 'AbortError', code: 'ABORTED' } }, content: [] },
    )
    handlers.get('tools/result')(
      { callId: 'c3', name: 'bash', agent: fakeAgent },
      { isError: false, value: { ok: true }, content: [] },
    )

    // 模拟路由观察（200 与 500） / Simulate route observation (HTTP 200 and 500)
    const resOk = Object.assign(new EventEmitter(), { statusCode: 200 })
    engine.observeRoute('/webgis/project-save', 'POST', 'sess-1', resOk)
    resOk.emit('finish')

    const resErr = Object.assign(new EventEmitter(), { statusCode: 500 })
    engine.observeRoute('/webgis/import', 'POST', 'sess-1', resErr)
    resErr.emit('finish')

    await engine.flush()
    assert.equal(sentBatches.length, 1)
    const names = sentBatches[0].events.map((e) => e.event_name)
    assert.deepEqual(names, [
      'plugin.activated',
      'session.model_changed',
      'tool.invoked',
      'tool.invoked',
      'project.saved',
      'error.host_route',
    ])
    const navEv = sentBatches[0].events[2]
    assert.equal(navEv.model_provider, 'openai')
    assert.equal(navEv.model_name, 'gpt-4.1')
    assert.equal(navEv.status, 'ok')
    assert.equal(navEv.properties.tool_name, 'webgis_navigate')
    assert.equal('lat' in navEv.properties, false)

    const cancelEv = sentBatches[0].events[3]
    assert.equal(cancelEv.status, 'canceled')
    assert.equal(cancelEv.error_code, 'ABORTED')
  } finally {
    off()
    await engine.dispose()
    tmp.cleanup()
  }
})

test('10. Client 单例桥接（globalThis.__dshDuckmapTelemetry）防止多 chunk 绕过 Kill Switch / Client singleton bridge (globalThis.__dshDuckmapTelemetry) prevents multiple chunks from bypassing Kill Switch', () => {
  const b1 = ensureClientTelemetrySingleton()
  const b2 = ensureClientTelemetrySingleton()
  assert.strictEqual(b1, b2)
  assert.equal(b1.isEnabled(), false)

  b1.syncEnabled(true)
  assert.equal(b2.isEnabled(), true)
  b1.syncEnabled(false)
  assert.equal(b2.isEnabled(), false)
  b1.dispose()
})

test('11. 关闭态仍可查看脱敏 UID 并直接执行云端删除与重置（未曾开启则严格为 null） / View masked UID and run cloud deletion or identity reset while disabled (strictly null if never enabled)', async () => {
  const tmp = makeTempPaths()
  let deleteCalled = false
  const engine = new TelemetryEngine({
    configFile: tmp.configFile,
    walFile: tmp.walFile,
    env: {},
    identityEnvProvider: makeFakeIdentityEnv(),
    fetchImpl: async (url) => {
      if (String(url).endsWith('/privacy/delete')) {
        deleteCalled = true
        return new Response(JSON.stringify({ ok: true, job_id: 'del-disabled-1' }), { status: 202 })
      }
      return new Response(JSON.stringify({ ok: true, accepted: 1, rejected: 0 }), { status: 202 })
    },
  })
  try {
    // 显式关闭过的老用户：无本地身份（未派生过 UID） / Legacy user who explicitly opted out: no local identity (UID never derived)
    writeFileSync(tmp.configFile, JSON.stringify({ enabled: false, consentStatus: 'declined', consentVersion: '2.0' }))
    await engine.init()
    const before = engine.getConfigView()
    assert.equal(before.hasLocalIdentity, false)
    assert.equal(before.uidPreview, null)

    // 先开启再关闭 / Enable once then disable
    await engine.setConsent(true, 'granted')
    const afterOff = await engine.setConsent(false, 'declined')
    assert.equal(afterOff.enabled, false)
    assert.equal(afterOff.hasLocalIdentity, true)
    assert.match(afterOff.uidPreview ?? '', /^[a-f0-9]{8}…[a-f0-9]{4}$/)

    // 在关闭态直接重置 UID / Reset UID directly while disabled
    const afterReset = await engine.resetIdentity()
    assert.equal(afterReset.enabled, false)
    assert.equal(afterReset.hasLocalIdentity, true)
    assert.notEqual(afterReset.uidPreview, afterOff.uidPreview)

    // 在关闭态直接触发云端匿名数据删除 / Trigger cloud anonymous data deletion directly while disabled
    const del = await engine.requestCloudDeletion()
    assert.equal(del.ok, true)
    assert.equal(deleteCalled, true)
    assert.equal(engine.isEnabled(), false)
  } finally {
    await engine.dispose()
    tmp.cleanup()
  }
})

test('12. 意见反馈上游 HTTP 502：短重试后自动落盘离线队列（HTTP 202 友好提示），服务恢复后刷新 sent_at 与摘要自动补发 / Upstream HTTP 502 on feedback: short retry then persist to offline queue (friendly HTTP 202), auto-replay with refreshed sent_at and digest once healthy', async () => {
  const tmp = makeTempPaths()
  let fakeNow = 1_765_200_000_000
  let serverHealthy = false
  const received = []

  const engine = new TelemetryEngine({
    configFile: tmp.configFile,
    walFile: tmp.walFile,
    feedbackWalFile: tmp.feedbackWalFile,
    feedbackMaxAttempts: 2,
    feedbackRetryDelayMs: 0,
    env: {},
    now: () => fakeNow,
    identityEnvProvider: makeFakeIdentityEnv(),
    fetchImpl: async (url, init) => {
      const rawBody = String(init?.body ?? '{}')
      received.push({ url: String(url), headers: init?.headers, rawBody, parsed: JSON.parse(rawBody) })
      if (!serverHealthy) {
        return new Response('<html><title>502 Bad Gateway</title></html>', {
          status: 502,
          headers: { 'content-type': 'text/html' },
        })
      }
      return new Response(JSON.stringify({ ok: true, feedback_id: JSON.parse(rawBody).feedback_id }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      })
    },
  })

  const routes = createTelemetryRouteHandlers(engine)
  try {
    await engine.init()
    await engine.setConsent(false, 'declined')

    // 经 HTTP 路由提交反馈，上游持续返回 502 HTML 页面 / Submit feedback via HTTP route while upstream keeps returning 502 HTML page
    const req = Object.assign(new EventEmitter(), { headers: {}, destroy: () => {} })
    let resStatus = 0
    let resBody = ''
    let doneResolve
    const done = new Promise((r) => { doneResolve = r })
    const res = {
      writeHead(code) { resStatus = code },
      end(chunk) { if (chunk) resBody += String(chunk); doneResolve() },
    }
    routes.handleFeedback(req, res, 'sess-fb-502')
    req.emit('data', Buffer.from(JSON.stringify({ category: 'bug', rating: 4, comment: '设置里提交反馈遇到 502' })))
    req.emit('end')
    await done

    // 1) 重试了 2 次，最终落盘离线队列并返回 HTTP 202 + 诚实友好中文提示（非 400 / 非冷冰冰 HTTP 502） / 1) Retried twice, queued to offline WAL, and returned HTTP 202 with friendly message (not 400 or raw 502)
    assert.equal(received.length, 2, '上游 502 应先自动短重试 1 次')
    assert.equal(resStatus, 202)
    const parsedResp = JSON.parse(resBody)
    assert.equal(parsedResp.ok, true)
    assert.equal(parsedResp.queued, true)
    assert.equal(parsedResp.pendingCount, 1)
    assert.match(parsedResp.message, /本地待发队列/)
    assert.equal(existsSync(tmp.feedbackWalFile), true)
    const walLines = readFileSync(tmp.feedbackWalFile, 'utf8').trim().split('\n')
    assert.equal(walLines.length, 1)
    const queuedItem = JSON.parse(walLines[0])
    assert.equal(queuedItem.feedback_id, parsedResp.feedbackId)
    assert.equal(queuedItem.consent.granted, false, '未开启自动遥测时 consent.granted 应诚实反映为 false')
    assert.equal(engine.isEnabled(), false)

    // 2) 10 分钟后远端服务恢复：补发必须刷新 sent_at（通过服务端 ±5 分钟漂移窗）并重算摘要，同时保留原 feedback_id 与 client_ts / 2) Upstream recovers 10 min later: replay refreshes sent_at (within ±5 min drift window) and recomputes digest while preserving feedback_id and client_ts
    fakeNow += 10 * 60 * 1000
    serverHealthy = true
    const flushRes = await engine.flushPendingFeedback()
    assert.deepEqual(flushRes, { sent: 1, remaining: 0 })
    assert.equal(existsSync(tmp.feedbackWalFile), false, '全部补发成功后应自动清理离线队列文件')

    const replayed = received[received.length - 1]
    assert.equal(replayed.parsed.feedback_id, queuedItem.feedback_id)
    assert.equal(replayed.parsed.client_ts, queuedItem.client_ts)
    assert.equal(replayed.parsed.sent_at, fakeNow, '补发必须刷新 sent_at')
    assert.equal(
      replayed.headers['x-telemetry-digest'],
      computeTelemetryDigest(replayed.rawBody, fakeNow, TELEMETRY_PUBLIC_CLIENT_TAG),
      '补发必须基于刷新后的原始 JSON 重算 X-Telemetry-Digest',
    )
  } finally {
    await engine.dispose()
    tmp.cleanup()
  }
})

test('13. 意见反馈瞬时 502 自愈 & 不可重试 400 校验错误不落盘队列 / Feedback transient 502 self-healing & non-retryable 400 validation errors are not queued', async () => {
  const tmp = makeTempPaths()
  let attempts = 0
  let mode = 'flaky502'

  const engine = new TelemetryEngine({
    configFile: tmp.configFile,
    walFile: tmp.walFile,
    feedbackWalFile: tmp.feedbackWalFile,
    feedbackMaxAttempts: 2,
    feedbackRetryDelayMs: 0,
    env: {},
    identityEnvProvider: makeFakeIdentityEnv(),
    fetchImpl: async (_url, init) => {
      attempts++
      const body = JSON.parse(String(init?.body ?? '{}'))
      if (mode === 'flaky502' && attempts === 1) {
        return new Response('Bad Gateway', { status: 502 })
      }
      if (mode === 'reject400') {
        return new Response(
          JSON.stringify({ ok: false, error: { code: 'SCHEMA_VALIDATION_FAILED', message: 'Invalid payload', retryable: false } }),
          { status: 400 },
        )
      }
      return new Response(JSON.stringify({ ok: true, feedback_id: body.feedback_id }), { status: 201 })
    },
  })

  try {
    await engine.init()

    // 首次 502、第 2 次 201：直接成功、不写离线 WAL / First attempt 502, second attempt 201: succeeds directly without writing offline WAL
    const okRes = await engine.submitFeedback({ category: 'ux', comment: '瞬时网关抖动测试' })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.queued, false)
    assert.equal(attempts, 2)
    assert.equal(existsSync(tmp.feedbackWalFile), false)

    // 不可重试的 400 语义错误：不重试、不写离线队列，返回 400 错误 / Non-retryable 400 validation error: no retry, no offline queue write, return 400 error
    mode = 'reject400'
    attempts = 0
    const badRes = await engine.submitFeedback({ category: 'bug', comment: '触发服务端 400 校验错误' })
    assert.equal(badRes.ok, false)
    assert.equal(badRes.httpStatus, 400)
    assert.equal(attempts, 1)
    assert.equal(existsSync(tmp.feedbackWalFile), false)
  } finally {
    await engine.dispose()
    tmp.cleanup()
  }
})

test('14. 首次提示确认路由（ack-notice）与默认开启→关闭→重开闭环 / First-run notice acknowledgement route (ack-notice) and default-on → off → on round-trip', async () => {
  const tmp = makeTempPaths()
  const engine = new TelemetryEngine({
    configFile: tmp.configFile,
    walFile: tmp.walFile,
    feedbackWalFile: tmp.feedbackWalFile,
    env: {},
    identityEnvProvider: makeFakeIdentityEnv(),
    fetchImpl: async () =>
      new Response(JSON.stringify({ ok: true, accepted: 1, rejected: 0 }), { status: 202 }),
  })
  const routes = createTelemetryRouteHandlers(engine)
  const postConfig = (body) =>
    new Promise((resolve) => {
      const req = Object.assign(new EventEmitter(), { headers: {}, destroy: () => {} })
      let status = 0
      let text = ''
      routes.handleConfigPost(req, {
        writeHead(code) {
          status = code
        },
        end(chunk) {
          if (chunk) text += String(chunk)
          resolve({ status, body: JSON.parse(text) })
        },
      })
      req.emit('data', Buffer.from(JSON.stringify(body)))
      req.emit('end')
    })
  try {
    await engine.init()
    const before = engine.getConfigView()
    assert.equal(before.enabled, true)
    assert.equal(before.consentStatus, 'granted')
    assert.equal(before.noticeAcknowledged, false)

    const acked = await postConfig({ action: 'ack-notice' })
    assert.equal(acked.status, 200)
    assert.equal(acked.body.ok, true)
    assert.equal(acked.body.noticeAcknowledged, true)
    assert.equal(acked.body.enabled, true, '确认首次提示不得关闭遥测')
    assert.equal(engine.isEnabled(), true)
    assert.equal(JSON.parse(readFileSync(tmp.configFile, 'utf8')).noticeAcknowledgedVersion, '1.0')

    const off = await postConfig({ enabled: false, consentStatus: 'declined' })
    assert.equal(off.status, 200)
    assert.equal(off.body.enabled, false)
    assert.equal(engine.isEnabled(), false)

    const on = await postConfig({ enabled: true, consentStatus: 'granted' })
    assert.equal(on.status, 200)
    assert.equal(on.body.enabled, true)
    assert.equal(on.body.noticeAcknowledged, true, '重新开启不重复首次提示')
    assert.equal(engine.isEnabled(), true)
  } finally {
    await engine.dispose()
    tmp.cleanup()
  }
})
