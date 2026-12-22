/**
 * CartoDB 配置：API Key 只存凭据存储（GUI 配置文件仅保留引用）。
 * /webgis/state 下发完整 key 给底图瓦片使用；设置页 GET 只回掩码，避免明文回显。
 *
 * CartoDB config: API key lives only in the credential store (the GUI config file keeps just a reference).
 * /webgis/state ships the full key for basemap tiles; the settings GET returns a mask only, never the plaintext.
 */

/** 凭据引用名（POSIX 标识符；同名环境变量也可直接提供密钥）。 / Credential reference name (POSIX identifier; a same-named env var may also supply the key). */
export const CARTO_KEY_REF = 'WEBGIS_CARTO_KEY'

/** 生效配置：key 为内存中的完整值，永不回显到设置页。 / Effective config: `key` holds the full in-memory value and is never echoed back to the settings page. */
export interface CartoConfig {
  key: string
}

/** GUI 配置文件形状：只存凭据引用，不存明文密钥。 / Shape of the GUI config file: stores only the credential reference, never the plaintext key. */
export interface CartoStored {
  keyRef?: string
}

/** 设置页可见的视图：密钥只保留前 4 位与后 4 位。 / Settings-page view: the key is reduced to its first and last 4 characters. */
export interface CartoView {
  keyMask: string
  keySet: boolean
}

/** 掩码：长密钥显示「前 4 + **** + 后 4」，短密钥全部打码。 / Masking: long keys show "first 4 + **** + last 4"; short keys are masked entirely. */
export function maskCartoKey(key: string): string {
  if (!key) return ''
  if (key.length <= 8) return '****'
  return `${key.slice(0, 4)}****${key.slice(-4)}`
}

/** 内存配置 → 可安全下发浏览器的设置视图。 / In-memory config to a browser-safe settings view. */
export function cartoView(cfg: CartoConfig): CartoView {
  return {
    keyMask: maskCartoKey(cfg.key),
    keySet: cfg.key.length > 0,
  }
}
