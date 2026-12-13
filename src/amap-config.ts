/**
 * 高德开放平台配置：Web 服务 API Key 只存 DSH 凭据存储（GUI 配置文件仅保留凭据引用，绝不落盘明文）。
 * 设置页 GET 只回掩码（「前 4 + **** + 后 4」）；地理编码与行政区边界服务在宿主进程内直接消费内存完整值。
 *
 * Amap (Gaode) Open Platform configuration: the Web Service API key is stored only in DSH credential storage (the GUI config file keeps just a credential reference, never plaintext on disk).
 * The settings GET returns a mask only ("first 4 + **** + last 4"); geocoding and administrative-boundary services consume the full in-memory value inside the host process.
 */

/** 高德开放平台 Web 服务密钥凭据引用名（POSIX 标识符；支持同名环境变量注入）。 / Credential reference name for the Amap Open Platform Web Service key (POSIX identifier; supports injection via an environment variable of the same name). */
export const AMAP_KEY_REF = 'WEBGIS_AMAP_KEY'

/** 内存态完整配置。 / Full in-memory configuration. */
export interface AmapConfig {
  key: string
}

/** 磁盘持久化形状（~/.dsh/webgis-amap.json）：仅存凭据引用。 / On-disk persisted shape (~/.dsh/webgis-amap.json): stores only the credential reference. */
export interface AmapStored {
  keyRef?: string
}

/** 设置页可见的安全脱敏视图。 / Sanitized view safe to expose to the settings page. */
export interface AmapView {
  keyMask: string
  keySet: boolean
}

/** 掩码：长度 >8 显示「前 4 + **** + 后 4」，短密钥全部打码。 / Masking: keys longer than 8 chars show "first 4 + **** + last 4"; shorter keys are fully masked. */
export function maskAmapKey(key: string): string {
  if (!key) return ''
  if (key.length <= 8) return '****'
  return `${key.slice(0, 4)}****${key.slice(-4)}`
}

/** 内存配置 → 可安全返回浏览器的设置视图。 / In-memory config -> settings view safe to return to the browser. */
export function amapView(cfg: AmapConfig): AmapView {
  return {
    keyMask: maskAmapKey(cfg.key),
    keySet: cfg.key.length > 0,
  }
}
