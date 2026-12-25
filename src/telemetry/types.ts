/**
 * dsh-duckmap 埋点系统端到端冻结契约（Client TS ↔ Server API ↔ MySQL DDL）。
 *
 * 严格遵循：
 * - 默认开启（Opt-out），首次进入 Web 地图窗口一次性提示，可在设置中随时关闭
 * - 最小化采集，仅保留工具调用成功率等匿名指标；绝不采集 PII / Prompt / SQL / 路径 / 坐标 / API Key
 * - 64 位小写 hex 不可逆 UID
 * - 扁平白名单 properties，绝不采集 PII / Prompt / SQL / 路径 / 坐标 / API Key
 *
 * Frozen end-to-end contract for the dsh-duckmap telemetry system (Client TS <-> Server API <-> MySQL DDL).
 *
 * Strictly follows:
 * - On by default (opt-out) with a one-time notice when first entering the Web Map window, and can be turned off anytime in settings
 * - Minimized collection: anonymous metrics such as tool-call success rates only; never collect PII / prompts / SQL / paths / coordinates / API keys
 * - Irreversible 64-bit lowercase hex UID
 * - Flat allowlisted properties; never collect PII / prompts / SQL / paths / coordinates / API keys
 */

export const TELEMETRY_APP_ID = 'dsh-duckmap' as const
export const TELEMETRY_SCHEMA_VERSION = 1 as const
export const TELEMETRY_CONSENT_VERSION = '2.0' as const
export const TELEMETRY_NOTICE_VERSION = '1.0' as const
export const TELEMETRY_PUBLIC_CLIENT_TAG = 'dsh-duckmap-telemetry-v1' as const
export const DEFAULT_TELEMETRY_ENDPOINT = 'https://telemetry.duckmap.app'

export type ConsentStatus = 'unset' | 'granted' | 'declined'
export type TelemetryEventSource = 'host' | 'client'
export type TelemetryEventStatus = 'ok' | 'error' | 'canceled'
export type TelemetryRuntime = 'node-host' | 'electron' | 'web'
export type TelemetryOs = 'darwin' | 'win32' | 'linux' | 'unknown'
export type TelemetryArch = 'arm64' | 'x64' | 'ia32' | 'unknown'

export const TELEMETRY_EVENT_TYPES = [
  'lifecycle',
  'session',
  'tool',
  'map',
  'export',
  'project',
  'error',
  'ui',
] as const
export type TelemetryEventType = (typeof TELEMETRY_EVENT_TYPES)[number]

export const FEEDBACK_CATEGORIES = [
  'bug',
  'feature',
  'performance',
  'ux',
  'gis_accuracy',
  'other',
] as const
export type FeedbackCategory = (typeof FEEDBACK_CATEGORIES)[number]

/**
 * 冻结事件白名单：event_name -> 所属 event_type 与允许的扁平 properties 键集合。
 * 任何未登记的事件名或属性键均在客户端入口丢弃/剔除。
 *
 * Frozen event allowlist: event_name -> owning event_type plus the set of allowed flat property keys.
 * Any unregistered event name or property key is dropped/stripped at the client entry point.
 */
export const EVENT_CATALOG: Readonly<
  Record<string, { readonly type: TelemetryEventType; readonly allowedProps: readonly string[] }>
> = {
  // lifecycle
  'plugin.activated': {
    type: 'lifecycle',
    allowedProps: ['enabled', 'has_amap_key', 'has_tianditu_key', 'has_vision_cfg', 'has_postgis_cfg'],
  },
  'plugin.enabled_changed': {
    type: 'lifecycle',
    allowedProps: ['enabled'],
  },
  // session
  'session.gis_entered': {
    type: 'session',
    allowedProps: ['trigger'],
  },
  'session.gis_exited': {
    type: 'session',
    allowedProps: ['gis_duration_ms'],
  },
  'session.model_changed': {
    type: 'session',
    allowedProps: ['prev_model_provider', 'prev_model_name'],
  },
  'session.ended': {
    type: 'session',
    allowedProps: ['layer_count_bucket', 'tool_call_count', 'gis_duration_ms'],
  },
  // tool
  'tool.invoked': {
    type: 'tool',
    allowedProps: ['tool_name', 'dispatch_mode', 'result_ok'],
  },
  // map
  'map.basemap_switched': {
    type: 'map',
    allowedProps: ['basemap_id'],
  },
  'map.layer_imported': {
    type: 'map',
    allowedProps: ['file_ext', 'feature_count_bucket', 'entry_channel', 'http_status'],
  },
  'map.layer_exported': {
    type: 'map',
    allowedProps: ['file_ext', 'http_status'],
  },
  'map.layer_styled': {
    type: 'map',
    allowedProps: ['style_mode', 'action'],
  },
  'map.measure_used': {
    type: 'map',
    allowedProps: ['geom_type'],
  },
  'map.draw_saved': {
    type: 'map',
    allowedProps: ['geom_type', 'feature_count_bucket'],
  },
  'map.render_error': {
    type: 'map',
    allowedProps: ['renderer', 'error_name'],
  },
  // export
  'export.completed': {
    type: 'export',
    allowedProps: ['size_preset', 'quality_2x', 'extent', 'has_legend', 'trigger'],
  },
  'export.sent_to_agent': {
    type: 'export',
    allowedProps: ['size_preset', 'quality_2x', 'extent', 'has_legend', 'trigger'],
  },
  'export.cancelled': {
    type: 'export',
    allowedProps: ['trigger'],
  },
  // project
  'project.saved': {
    type: 'project',
    allowedProps: ['format', 'save_target', 'layer_count_bucket'],
  },
  'project.imported': {
    type: 'project',
    allowedProps: ['format', 'import_mode', 'layer_count_bucket'],
  },
  // ui
  'ui.panel_toggled': {
    type: 'ui',
    allowedProps: ['panel', 'collapsed'],
  },
  'ui.panel_resized': {
    type: 'ui',
    allowedProps: ['panel'],
  },
  'ui.gis_assistant_triggered': {
    type: 'ui',
    allowedProps: ['trigger'],
  },
  // error
  'error.host_route': {
    type: 'error',
    allowedProps: ['route_key', 'http_status', 'error_name'],
  },
  'error.client_runtime': {
    type: 'error',
    allowedProps: ['error_name', 'source_area'],
  },
  'error.worker_job': {
    type: 'error',
    allowedProps: ['job_kind', 'error_name'],
  },
}

export type FlatPropertyValue = string | number | boolean | null
export type TelemetryProperties = Record<string, FlatPropertyValue>

export interface TelemetryEnv {
  dsh_version: string
  plugin_version: string
  os: TelemetryOs
  arch: TelemetryArch
  locale: string
  runtime: TelemetryRuntime
}

export interface TelemetryEventEnvelope {
  event_id: string
  event_source: TelemetryEventSource
  event_type: TelemetryEventType
  event_name: string
  client_ts: number
  session_id: string | null
  model_provider: string | null
  model_name: string | null
  status: TelemetryEventStatus
  error_code: string | null
  duration_ms: number | null
  properties: TelemetryProperties
}

export interface TelemetryBatchPayload {
  schema_version: typeof TELEMETRY_SCHEMA_VERSION
  app_id: typeof TELEMETRY_APP_ID
  sent_at: number
  uid: string
  consent: {
    granted: true
    version: string
  }
  deletion_token_hash?: string
  env: TelemetryEnv
  events: TelemetryEventEnvelope[]
}

export interface TelemetryFeedbackPayload {
  schema_version: typeof TELEMETRY_SCHEMA_VERSION
  app_id: typeof TELEMETRY_APP_ID
  sent_at: number
  uid: string
  consent: {
    granted: boolean
    version: string
  }
  env: TelemetryEnv
  feedback_id: string
  client_ts: number
  session_id: string | null
  model_provider: string | null
  model_name: string | null
  rating?: 1 | 2 | 3 | 4 | 5
  category: FeedbackCategory
  comment: string
  context_tags?: string[]
}

export interface TelemetryDeletePayload {
  schema_version: typeof TELEMETRY_SCHEMA_VERSION
  app_id: typeof TELEMETRY_APP_ID
  sent_at: number
  uid: string
  deletion_secret: string
}

export type UidSource = 'machine-id' | 'env-fingerprint' | 'random-fallback'

export interface TelemetryStoredConfig {
  enabled: boolean
  consentStatus: ConsentStatus
  consentVersion: string
  uid: string | null
  uidAlgoVersion: number
  uidSource: UidSource | null
  resetEpoch: number
  sessionSalt: string | null
  deletionSecret: string | null
  deletionTokenSynced: boolean
  /** 已确认的首次提示版本（与当前 TELEMETRY_NOTICE_VERSION 不一致时需再次提示）。 / Acknowledged first-run notice version (re-notify when it differs from the current TELEMETRY_NOTICE_VERSION). */
  noticeAcknowledgedVersion: string | null
  updatedAt: number
}

export interface TelemetryConfigView {
  enabled: boolean
  consentStatus: ConsentStatus
  consentVersion: string
  lockedByEnv: boolean
  hasLocalIdentity: boolean
  uidPreview: string | null
  /** 当前版本的首次进入提示是否已确认。 / Whether the current first-run notice version has been acknowledged. */
  noticeAcknowledged: boolean
}

export interface TelemetryPluginConfig {
  /** 在 cordis.patch.yml 中强制禁用遥测。 / Force-disable telemetry in cordis.patch.yml. */
  disabled?: boolean
  /** 自定义采集端点（默认 https://telemetry.duckmap.app，仍可用 DUCKMAP_TELEMETRY_ENDPOINT 环境变量或本配置项 endpoint 覆盖）。 / Custom collection endpoint (defaults to https://telemetry.duckmap.app; still overridable via the DUCKMAP_TELEMETRY_ENDPOINT environment variable or the endpoint plugin config). */
  endpoint?: string
}

export interface TrackEventInput {
  source: TelemetryEventSource
  type: TelemetryEventType
  name: string
  rawSessionId?: string
  modelProvider?: string | null
  modelName?: string | null
  status?: TelemetryEventStatus
  errorCode?: string | null
  durationMs?: number | null
  properties?: Record<string, unknown>
  clientTs?: number
  eventId?: string
}

export interface FeedbackInput {
  rawSessionId?: string
  rating?: number
  category: FeedbackCategory
  comment: string
  contextTags?: string[]
}
