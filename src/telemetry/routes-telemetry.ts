/**
 * 遥测本地 HTTP 路由（/webgis/telemetry-*，受 isTrustedLocalRequest 回环围栏保护）：
 * - GET  /webgis/telemetry-config         读开关与脱敏 UID 视图（白名单：插件关闭亦可用）
 * - POST /webgis/telemetry-config         切开关 / 确认首次提示（ack-notice） / 重置匿名 ID（白名单：插件关闭亦可用）
 * - POST /webgis/telemetry/privacy-delete 申请删除云端匿名数据（白名单：插件关闭亦可用）
 * - POST /webgis/telemetry/feedback       提交显式用户反馈（白名单：插件关闭亦可用）
 * - POST /webgis/telemetry/ingest         接收前端超轻桥接事件（关闭时双重兜底静默丢弃）
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { json, jsonError, readBody } from '../http-utils.js'
import type { TelemetryEngine } from './engine.js'
import type { ConsentStatus, FeedbackCategory, TelemetryEventStatus, TelemetryEventType } from './types.js'

const MAX_TELEMETRY_CONFIG_BODY = 8 * 1024
const MAX_TELEMETRY_INGEST_BODY = 64 * 1024
const MAX_TELEMETRY_FEEDBACK_BODY = 16 * 1024
const MAX_CLIENT_INGEST_BATCH = 50

export interface TelemetryRouteHandlers {
  handleConfigGet: (req: IncomingMessage, res: ServerResponse, url: URL) => void
  handleConfigPost: (req: IncomingMessage, res: ServerResponse) => void
  handlePrivacyDelete: (req: IncomingMessage, res: ServerResponse) => void
  handleIngest: (req: IncomingMessage, res: ServerResponse, sessionId: string | undefined) => void
  handleFeedback: (req: IncomingMessage, res: ServerResponse, sessionId: string | undefined) => void
}

function updateClientHintFromReq(engine: TelemetryEngine, req: IncomingMessage, url?: URL, body?: Record<string, unknown>): void {
  const runtimeRaw =
    (typeof body?.runtime === 'string' ? body.runtime : undefined) ??
    url?.searchParams.get('runtime') ??
    undefined
  const localeRaw =
    (typeof body?.locale === 'string' ? body.locale : undefined) ??
    url?.searchParams.get('locale') ??
    (typeof req.headers['accept-language'] === 'string' ? req.headers['accept-language'].split(',')[0] : undefined)
  const runtime = runtimeRaw === 'electron' || runtimeRaw === 'web' ? runtimeRaw : undefined
  if (runtime || localeRaw) {
    engine.updateClientRuntime({ ...(runtime ? { runtime } : {}), ...(localeRaw ? { locale: localeRaw } : {}) })
  }
}

export function createTelemetryRouteHandlers(engine: TelemetryEngine): TelemetryRouteHandlers {
  return {
    handleConfigGet(req, res, url) {
      updateClientHintFromReq(engine, req, url)
      json(res, engine.getConfigView())
    },

    handleConfigPost(req, res) {
      return void (async () => {
        try {
          const raw = await readBody(req, MAX_TELEMETRY_CONFIG_BODY)
          const data = JSON.parse(raw) as Record<string, unknown>
          updateClientHintFromReq(engine, req, undefined, data)

          if (data.action === 'ack-notice') {
            const view = await engine.acknowledgeNotice()
            return void json(res, { ok: true, ...view })
          }

          if (data.action === 'reset-uid') {
            const view = await engine.resetIdentity()
            return void json(res, { ok: true, ...view })
          }

          if (typeof data.enabled !== 'boolean') {
            return void jsonError(res, 400, '缺少布尔字段 enabled')
          }

          const consentStatus: Exclude<ConsentStatus, 'unset'> =
            data.consentStatus === 'granted' || data.consentStatus === 'declined'
              ? data.consentStatus
              : data.enabled
                ? 'granted'
                : 'declined'

          const view = await engine.setConsent(data.enabled, consentStatus)
          json(res, { ok: true, ...view })
        } catch (err) {
          jsonError(res, 400, err instanceof Error ? err.message : '请求体无效')
        }
      })()
    },

    handlePrivacyDelete(_req, res) {
      return void (async () => {
        try {
          const result = await engine.requestCloudDeletion()
          if (!result.ok) {
            return void jsonError(res, 502, result.message ?? '云端删除请求失败')
          }
          json(res, {
            ok: true,
            ...(result.jobId ? { jobId: result.jobId } : {}),
            message: result.message,
            config: engine.getConfigView(),
          })
        } catch (err) {
          jsonError(res, 500, err instanceof Error ? err.message : '删除请求异常')
        }
      })()
    },

    handleIngest(req, res, sessionId) {
      return void (async () => {
        try {
          // 双重兜底 Kill Switch：Host 未开启时立即静默丢弃，绝不入队
          if (!engine.isEnabled()) {
            return void json(res, { ok: true, accepted: 0 })
          }
          const raw = await readBody(req, MAX_TELEMETRY_INGEST_BODY)
          const data = JSON.parse(raw) as Record<string, unknown>
          updateClientHintFromReq(engine, req, undefined, data)

          const rawEvents = Array.isArray(data.events) ? data.events : data.name ? [data] : []
          let accepted = 0
          for (const item of rawEvents.slice(0, MAX_CLIENT_INGEST_BATCH)) {
            if (!item || typeof item !== 'object') continue
            const ev = item as Record<string, unknown>
            if (typeof ev.type !== 'string' || typeof ev.name !== 'string') continue
            const evSession = typeof ev.sessionId === 'string' && ev.sessionId ? ev.sessionId : sessionId
            engine.track({
              source: 'client',
              type: ev.type as TelemetryEventType,
              name: ev.name,
              rawSessionId: evSession,
              status: (typeof ev.status === 'string' ? ev.status : 'ok') as TelemetryEventStatus,
              errorCode: typeof ev.errorCode === 'string' ? ev.errorCode : null,
              durationMs: typeof ev.durationMs === 'number' ? ev.durationMs : null,
              properties:
                ev.properties && typeof ev.properties === 'object' && !Array.isArray(ev.properties)
                  ? (ev.properties as Record<string, unknown>)
                  : undefined,
              clientTs: typeof ev.clientTs === 'number' ? ev.clientTs : undefined,
              eventId: typeof ev.eventId === 'string' ? ev.eventId : undefined,
            })
            accepted++
          }
          json(res, { ok: true, accepted })
        } catch (err) {
          jsonError(res, 400, err instanceof Error ? err.message : '埋点请求体无效')
        }
      })()
    },

    handleFeedback(req, res, sessionId) {
      return void (async () => {
        try {
          const raw = await readBody(req, MAX_TELEMETRY_FEEDBACK_BODY)
          const data = JSON.parse(raw) as Record<string, unknown>
          updateClientHintFromReq(engine, req, undefined, data)

          const fbSession = typeof data.sessionId === 'string' && data.sessionId ? data.sessionId : sessionId
          const result = await engine.submitFeedback({
            rawSessionId: fbSession,
            category: (typeof data.category === 'string' ? data.category : '') as FeedbackCategory,
            comment: typeof data.comment === 'string' ? data.comment : '',
            rating: typeof data.rating === 'number' ? data.rating : undefined,
            contextTags: Array.isArray(data.contextTags)
              ? data.contextTags.filter((x): x is string => typeof x === 'string')
              : undefined,
          })
          if (!result.ok) {
            const status =
              typeof result.httpStatus === 'number' && result.httpStatus >= 400 && result.httpStatus < 600
                ? result.httpStatus
                : 400
            return void jsonError(res, status, result.message ?? '反馈提交失败')
          }
          if (result.queued) {
            res.writeHead(202, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            return void res.end(
              JSON.stringify({
                ok: true,
                queued: true,
                feedbackId: result.feedbackId,
                pendingCount: result.pendingCount,
                message: result.message,
              }),
            )
          }
          json(res, { ok: true, queued: false, feedbackId: result.feedbackId })
        } catch (err) {
          jsonError(res, 400, err instanceof Error ? err.message : '反馈请求体无效')
        }
      })()
    },
  }
}
