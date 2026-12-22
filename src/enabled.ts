/**
 * WebGIS 插件启停开关（运行态 + 持久化）。
 * WebGIS plugin enable/disable switch (runtime state + persistence).
 *
 * DSH 平台无 per-plugin enabled 钩子，这里自建一个模块级运行态开关：
 * - 默认启用（保证启动窗口与既有行为不变）；
 * - 持久化到 `~/.dsh/webgis-enabled.json`（与 vision/postgis 配置同目录同模式）；
 * - 关闭时：工具经 `ctx.tools.guard` 拒绝、数据 HTTP 路由 503，但设置相关路由常驻可用（卡片可重新开启）。
 * Since DSH lacks a per-plugin enabled hook, we maintain a module-level runtime switch:
 * - Enabled by default (preserving startup behavior);
 * - Persisted to `~/.dsh/webgis-enabled.json` (same directory and pattern as vision/postgis configs);
 * - When disabled: tools are rejected via `ctx.tools.guard` and data HTTP routes return 503, while settings routes stay available so the card can re-enable it.
 */

import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'

let enabled = true

const DEFAULT_FILE = join(homedir(), '.dsh', 'webgis-enabled.json')

/** 当前插件是否启用（默认 true）。 / Whether the plugin is currently enabled (default true). */
export function isPluginEnabled(): boolean {
  return enabled
}

/** 内存开关（路由 / 工具 guard / 客户端状态共用）。 / In-memory switch (shared by routes, tool guard, and client status). */
export function setPluginEnabled(v: boolean): void {
  enabled = v
}

/** 解析持久化文件内容；非法/缺字段默认启用。 / Parse persisted file content; defaults to enabled if invalid or missing fields. */
export function parseEnabled(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as { enabled?: unknown }
    return typeof parsed?.enabled === 'boolean' ? parsed.enabled : true
  } catch {
    return true
  }
}

/** 读文件 → 开关值（失败/不存在默认启用）。 / Read switch state from file (defaults to enabled on failure or if missing). */
export async function readEnabledFile(file = DEFAULT_FILE): Promise<boolean> {
  try {
    return parseEnabled(await readFile(file, 'utf8'))
  } catch {
    return true
  }
}

/** apply 启动时 fire-and-forget 读取（与 vision/postgis 配置读取同模式）。 / Fire-and-forget load during apply() startup (same pattern as vision/postgis config loading). */
export async function loadPluginEnabled(file = DEFAULT_FILE): Promise<void> {
  enabled = await readEnabledFile(file)
}

/** 写入内存 + 持久化（路由 / 卡片用）。 / Update in-memory state and persist to disk (used by routes and settings card). */
export async function savePluginEnabled(v: boolean, file = DEFAULT_FILE): Promise<void> {
  enabled = v
  await writeFile(file, JSON.stringify({ enabled: v }), 'utf8')
}

/** 插件关闭时仍允许访问的 /webgis/* 路径（配置读写 / 状态 / 静态资源）。 / Allowed /webgis/* paths when plugin is disabled (config read/write, status, static assets). */
export const ENABLED_ALLOWLIST: ReadonlySet<string> = new Set([
  '/webgis/vision-config',
  '/webgis/amap-config',
  '/webgis/tianditu-config',
  '/webgis/carto-config',
  '/webgis/tile3d-config',
  '/webgis/postgis-config',
  '/webgis/postgis-action',
  '/webgis/plugin-config',
  '/webgis/status',
  '/webgis/telemetry-config',
  '/webgis/telemetry/feedback',
  '/webgis/telemetry/privacy-delete',
  '/webgis/services',
  '/webgis/services/remove',
  '/webgis/services/visibility',
  '/webgis/map-services',
  '/webgis/map-services/custom',
  '/webgis/map-services/custom/remove',
  '/webgis/map-services/test',
  '/webgis/basemap-schemes',
  '/webgis/basemap-schemes/activate',
  '/webgis/basemap-schemes/remove',
  '/webgis/esri-vector-style',
  '/webgis/datasources',
  '/webgis/datasources/test',
  '/webgis/datasources/remove',
  '/webgis/datasources/default',
  '/webgis/datasources/tables',
  '/webgis/maplibre-gl.css',
  '/webgis/maplibre-gl-csp-worker.js',
  '/webgis/tile3d.js',
  '/webgis/draco_decoder.wasm',
  '/webgis/draco_wasm_wrapper.js',
])

/** 路由门：插件关闭且路径不在白名单 → 应拒绝（503）。 / Route gate: reject (503) when plugin is disabled and pathname is not allowlisted. */
export function isWebgisRouteBlocked(pathname: string): boolean {
  return !enabled && !ENABLED_ALLOWLIST.has(pathname)
}
