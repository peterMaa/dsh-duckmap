/**
 * 多层隐私脱敏与字段规整模块（Privacy Sanitizer）。
 *
 * 原则：
 * 1. 事件名必须命中 EVENT_CATALOG 注册字典；
 * 2. properties 严格扁平 + 键白名单 + 敏感键黑名单 + 值级 PII/路径/密钥正则擦除 + 4KB 上限；
 * 3. error_code 仅允许规范化错误码/错误类名，严禁上传原始 err.message（可能含文件路径或 SQL）；
 * 4. 长度上限 100% 对齐服务端 & MySQL 冻结契约。
 *
 * Privacy sanitizer with layers of redaction and field normalization.
 *
 * Principles:
 * 1. Event names must exist in the EVENT_CATALOG registry;
 * 2. properties are strictly flat, with a key allowlist, a sensitive-key blocklist, value-level PII/path/secret regex scrubbing, and a 4KB cap;
 * 3. error_code only accepts normalized error codes or standard error class names - never raw err.message (which may contain file paths or SQL);
 * 4. Length limits are 100% aligned with the server and the frozen MySQL contract.
 */
import {
  EVENT_CATALOG,
  FEEDBACK_CATEGORIES,
  type FeedbackCategory,
  type TelemetryEventStatus,
  type TelemetryEventType,
  type TelemetryProperties,
} from './types.js'

export const MAX_MODEL_PROVIDER_LEN = 64
export const MAX_MODEL_NAME_LEN = 128
export const MAX_ERROR_CODE_LEN = 64
export const MAX_VERSION_LEN = 32
export const MAX_PROP_KEYS = 24
export const MAX_PROP_KEY_LEN = 48
export const MAX_PROP_STR_LEN = 256
export const MAX_PROPS_BYTES = 4096
export const MAX_DURATION_MS = 86_400_000
export const MAX_FEEDBACK_COMMENT_LEN = 1000
export const MAX_FEEDBACK_TAGS = 10
export const MAX_FEEDBACK_TAG_LEN = 32

const FORBIDDEN_KEY_RE =
  /prompt|message|content|sql|query|key|token|secret|password|credential|cookie|auth|address|path|file(?:name)?|layer_name|lat|lng|lon|coord|bbox|geojson|email|phone|ip/i

const VERSION_CLEAN_RE = /[^0-9a-zA-Z._-]/g
const ERROR_CODE_CLEAN_RE = /[^a-zA-Z0-9_.:-]/g
const TAG_CLEAN_RE = /[^a-zA-Z0-9_.:-]/g
const FEEDBACK_CAT_SET: ReadonlySet<string> = new Set<FeedbackCategory>(FEEDBACK_CATEGORIES)

/** 擦除字符串值中的疑似敏感信息（API Key / 路径 / 邮箱 / 手机号 / URL 查询串）。 / Scrub suspected sensitive data from a string value (API keys / paths / emails / phone numbers / URL query strings). */
export function scrubSensitiveText(raw: string): string {
  let s = raw
  // Bearer / sk- / 疑似长密钥 / Bearer tokens, sk- keys, and suspected long secrets
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
  s = s.replace(/\b(?:sk|pk|ak|tk)-[A-Za-z0-9_-]{12,}/gi, '[REDACTED_KEY]')
  s = s.replace(/(?:api[_-]?key|token|secret|password|tk)\s*[:=]\s*[^\s&;,]{6,}/gi, '[REDACTED_SECRET]')
  // 邮箱与手机号 / Email addresses and phone numbers
  s = s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]')
  s = s.replace(/(?<!\d)(?:\+?86[- ]?)?1[3-9]\d{9}(?!\d)/g, '[REDACTED_PHONE]')
  // 本地绝对路径（Unix / macOS / Windows） / Local absolute paths (Unix / macOS / Windows)
  s = s.replace(/(?:\/(?:Users|home|var|tmp|etc|opt|mnt|Volumes)\/[^\s"'`,;)]+)/g, '[REDACTED_PATH]')
  s = s.replace(/(?:[A-Za-z]:\\(?:Users|Windows|Program Files|[^\s"'`,;)]+\\)[^\s"'`,;)]*)/g, '[REDACTED_PATH]')
  // URL query 敏感参数擦除 / Scrub sensitive URL query parameters
  s = s.replace(/(https?:\/\/[^\s?#]+)\?[^\s#]*/gi, '$1?[REDACTED_QUERY]')
  return s
}

/** 规范化版本串（dsh_version / plugin_version）。 / Normalize a version string (dsh_version / plugin_version). */
export function sanitizeVersion(raw: unknown, fallback = 'unknown'): string {
  if (typeof raw !== 'string') return fallback
  const cleaned = raw.trim().replace(VERSION_CLEAN_RE, '').slice(0, MAX_VERSION_LEN)
  return cleaned.length > 0 ? cleaned : fallback
}

/** 规范化 ASCII 标识（model_provider 等）。 / Normalize an ASCII identifier (model_provider etc.). */
export function sanitizeAsciiField(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') return null
  // 仅保留可见 ASCII / Keep visible ASCII only
  const cleaned = raw.trim().replace(/[^\x20-\x7e]/g, '').slice(0, maxLen)
  return cleaned.length > 0 ? cleaned : null
}

/** 规范化 UTF-8 标识（model_name 等）。 / Normalize a UTF-8 identifier (model_name etc.). */
export function sanitizeUtf8Field(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.trim().replace(/[\x00-\x1f\x7f]/g, '').slice(0, maxLen)
  return cleaned.length > 0 ? cleaned : null
}

/**
 * 规范化错误码：仅接受明确的短错误码或标准 Error 类名，严禁上传可能含本地路径/SQL 的自由错误消息。
 *
 * Normalize an error code: accept only explicit short codes or standard Error class names; never upload free-form
 * error messages that may contain local paths or SQL.
 */
export function sanitizeErrorCode(raw: unknown): string | null {
  if (raw == null) return null
  let candidate = ''
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    // 若包含空格或路径分隔符，视为自由错误消息而非错误码，降级为 UNKNOWN_ERROR / Treat anything containing whitespace or a path separator as a free-form message, not a code; downgrade to UNKNOWN_ERROR
    if (trimmed === '' || /[\s/\\]/.test(trimmed)) return 'UNKNOWN_ERROR'
    candidate = trimmed
  } else if (raw instanceof Error) {
    const withCode = raw as Error & { code?: unknown }
    if (typeof withCode.code === 'string' && !/[\s/\\]/.test(withCode.code)) {
      candidate = withCode.code
    } else if (raw.name && !/[\s/\\]/.test(raw.name)) {
      candidate = raw.name
    } else {
      candidate = 'ERROR'
    }
  } else {
    return 'UNKNOWN_ERROR'
  }
  const cleaned = candidate.replace(ERROR_CODE_CLEAN_RE, '_').slice(0, MAX_ERROR_CODE_LEN)
  return cleaned.length > 0 ? cleaned : 'UNKNOWN_ERROR'
}

/** 规范化耗时毫秒（0..86400000 整数）。 / Normalize a duration in milliseconds (integer in 0..86400000). */
export function sanitizeDurationMs(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null
  return Math.min(MAX_DURATION_MS, Math.round(raw))
}

/** 规范化事件状态枚举。 / Normalize the event status enum. */
export function sanitizeEventStatus(raw: unknown): TelemetryEventStatus {
  if (raw === 'error' || raw === 'canceled' || raw === 'ok') return raw
  return 'ok'
}

/** 校验事件是否命中注册字典，并返回规范化 event_type。 / Validate that an event exists in the registry and return its normalized event_type. */
export function resolveCatalogEvent(
  eventType: TelemetryEventType,
  eventName: string,
): { type: TelemetryEventType; allowedProps: ReadonlySet<string> } | null {
  const entry = EVENT_CATALOG[eventName]
  if (!entry || entry.type !== eventType) return null
  return { type: entry.type, allowedProps: new Set(entry.allowedProps) }
}

/** 离散分桶（避免暴露业务数据集精确规模）。 / Discretize counts into buckets (avoids exposing the exact size of a business dataset). */
export function bucketCount(n: number | undefined | null): string {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '0'
  if (n <= 10) return '1_10'
  if (n <= 100) return '11_100'
  if (n <= 1_000) return '101_1k'
  if (n <= 10_000) return '1k_10k'
  if (n <= 100_000) return '10k_100k'
  return '100k+'
}

/**
 * 清洗并裁剪 properties：
 * - 仅放行事件白名单键
 * - 强拦截敏感键名黑名单
 * - 仅保留标量（string | number | boolean | null）
 * - 限制键数 <= 24、键长 <= 48、值长 <= 256、总 JSON <= 4KB
 *
 * Clean and trim properties:
 * - Only keys allowlisted for the event are kept
 * - Sensitive key names are hard-blocked by the blocklist
 * - Only scalars are kept (string | number | boolean | null)
 * - Caps: at most 24 keys, key length <= 48, value length <= 256, total JSON <= 4KB
 */
export function sanitizeProperties(
  eventName: string,
  raw: Record<string, unknown> | undefined,
): TelemetryProperties {
  const out: TelemetryProperties = {}
  if (!raw || typeof raw !== 'object') return out
  const entry = EVENT_CATALOG[eventName]
  if (!entry) return out
  const allowed = new Set(entry.allowedProps)

  let keyCount = 0
  for (const [k, v] of Object.entries(raw)) {
    if (keyCount >= MAX_PROP_KEYS) break
    if (k.length === 0 || k.length > MAX_PROP_KEY_LEN) continue
    if (!allowed.has(k)) continue
    if (FORBIDDEN_KEY_RE.test(k)) continue

    if (v === null) {
      out[k] = null
      keyCount++
    } else if (typeof v === 'boolean') {
      out[k] = v
      keyCount++
    } else if (typeof v === 'number') {
      if (Number.isFinite(v)) {
        out[k] = v
        keyCount++
      }
    } else if (typeof v === 'string') {
      const scrubbed = scrubSensitiveText(v.replace(/[\x00-\x1f\x7f]/g, ' ').trim())
      out[k] = scrubbed.slice(0, MAX_PROP_STR_LEN)
      keyCount++
    }
    // 忽略嵌套对象 / 数组 / undefined / function / Ignore nested objects / arrays / undefined / functions
  }

  // 总序列化字节上限 4KB，超限从尾键裁剪 / Total serialized size cap of 4KB; drop trailing keys until under the limit
  while (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_PROPS_BYTES) {
    const keys = Object.keys(out)
    const last = keys[keys.length - 1]
    if (!last) break
    delete out[last]
  }
  return out
}

/** 校验并清洗显式用户反馈内容。 / Validate and sanitize explicit user feedback content. */
export function sanitizeFeedbackInput(input: {
  category?: unknown
  comment?: unknown
  rating?: unknown
  contextTags?: unknown
}): {
  ok: true
  category: FeedbackCategory
  comment: string
  rating?: 1 | 2 | 3 | 4 | 5
  contextTags?: string[]
} | { ok: false; message: string } {
  const categoryRaw = typeof input.category === 'string' ? input.category.trim() : ''
  if (!FEEDBACK_CAT_SET.has(categoryRaw)) {
    return { ok: false, message: '无效的反馈分类' }
  }
  const commentRaw = typeof input.comment === 'string' ? input.comment : ''
  // 剥离除换行/制表符外的控制字符，并擦除潜在密钥/路径/邮箱 / Strip control characters except newline/tab, and scrub potential secrets/paths/emails
  const cleanedComment = scrubSensitiveText(
    commentRaw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim(),
  )
  if (cleanedComment.length < 1) {
    return { ok: false, message: '反馈内容不能为空' }
  }
  const comment = cleanedComment.slice(0, MAX_FEEDBACK_COMMENT_LEN)

  let rating: 1 | 2 | 3 | 4 | 5 | undefined
  if (input.rating !== undefined && input.rating !== null && input.rating !== '') {
    const r = Number(input.rating)
    if (!Number.isInteger(r) || r < 1 || r > 5) {
      return { ok: false, message: '评分需为 1~5 的整数' }
    }
    rating = r as 1 | 2 | 3 | 4 | 5
  }

  let contextTags: string[] | undefined
  if (Array.isArray(input.contextTags)) {
    const tags: string[] = []
    for (const item of input.contextTags) {
      if (tags.length >= MAX_FEEDBACK_TAGS) break
      if (typeof item !== 'string') continue
      const t = item.trim().replace(TAG_CLEAN_RE, '_').slice(0, MAX_FEEDBACK_TAG_LEN)
      if (t.length > 0 && !tags.includes(t)) tags.push(t)
    }
    if (tags.length > 0) contextTags = tags
  }

  return {
    ok: true,
    category: categoryRaw as FeedbackCategory,
    comment,
    ...(rating !== undefined ? { rating } : {}),
    ...(contextTags ? { contextTags } : {}),
  }
}
