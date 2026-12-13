/**
 * DSH 宿主外观主题同步（浅色 / 深色 / 跟随系统）。
 *
 * 调研自 `@deepseek-ai/dsh-client-ui-layout`（ThemePresenter）：
 * DSH 切换外观时会同步执行三项写入：
 * 1. 通过 Cordis 客户端服务 `ctx.theme.getTheme()` 与事件 `theme/change` 广播 `ThemeSnapshot`（`active.colorScheme` 为 `'light' | 'dark'`）；
 * 2. 在 `document.documentElement` 设置 `style.colorScheme = scheme` 及 `data-ds-theme-source="light" | "dark" | "system"`；
 * 3. 在 `document.body` 上切换 `data-ds-dark-theme` 属性（深色存在，浅色移除）。
 *
 * 本模块零硬依赖宿主主题包（遵守客户端 bundle 纯度门与 Cordis 4 inject 护栏）：
 * - 通过 `ctx.get('theme')` + `ctx.on('theme/change')` 优先接收权威主题快照；
 * - 同时监听 `html` / `body` 属性变更（MutationObserver）与 `prefers-color-scheme` 媒体查询；
 * - 统一在 `document.documentElement` 维护跨 chunk 共享属性 `data-duckmap-theme="light" | "dark"`，
 *   供 `webgis.module.css` 与 `selection.module.css` 的 `:global(:root[data-duckmap-theme="light"])` 毫秒级即时响应。
 *
 * DSH host appearance theme sync (light / dark / follow-system).
 *
 * Based on the `@deepseek-ai/dsh-client-ui-layout` ThemePresenter behavior:
 * when DSH switches appearance it performs three writes:
 * 1. broadcasts a `ThemeSnapshot` through the Cordis client service `ctx.theme.getTheme()` and the `theme/change` event (`active.colorScheme` is `'light' | 'dark'`);
 * 2. sets `style.colorScheme = scheme` and `data-ds-theme-source="light" | "dark" | "system"` on `document.documentElement`;
 * 3. toggles the `data-ds-dark-theme` attribute on `document.body` (present for dark, removed for light).
 *
 * This module has no hard dependency on the host theme package (respects the client bundle purity gate and the Cordis 4 inject guardrail):
 * - prefers authoritative theme snapshots via `ctx.get('theme')` + `ctx.on('theme/change')`;
 * - also watches `html` / `body` attribute mutations (MutationObserver) and the `prefers-color-scheme` media query;
 * - keeps the cross-chunk shared attribute `data-duckmap-theme="light" | "dark"` on `document.documentElement`,
 *   so `:global(:root[data-duckmap-theme="light"])` rules in `webgis.module.css` and `selection.module.css` react within milliseconds.
 */
import type { Context } from '@deepseek-ai/cordis'

export type DuckmapTheme = 'light' | 'dark'

/** 跨 chunk 共享的根 DOM 主题属性名。 / Root DOM theme attribute name shared across chunks. */
export const DUCKMAP_THEME_ATTR = 'data-duckmap-theme'

interface DshThemeSnapshotLike {
  active?: { colorScheme?: unknown }
  preference?: unknown
}

interface DshThemeServiceLike {
  getTheme?: () => DshThemeSnapshotLike | undefined
}

function parseColorScheme(raw: unknown): DuckmapTheme | null {
  if (raw === 'light' || raw === 'dark') return raw
  if (typeof raw === 'string') {
    const low = raw.trim().toLowerCase()
    if (low === 'light' || low === 'dark') return low
  }
  return null
}

/** 解析 CSS rgb()/rgba() 背景色亮度；透明或无法解析时返回 null。 / Infer the theme from CSS rgb()/rgba() background brightness; returns null when transparent or unparsable. */
function themeFromBgColor(bg: string): DuckmapTheme | null {
  const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i.exec(bg)
  if (!m) return null
  const r = Number(m[1])
  const g = Number(m[2])
  const b = Number(m[3])
  const a = m[4] === undefined ? 1 : Number(m[4])
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) return null
  if (a < 0.1) return null
  const luminance = 0.299 * r + 0.587 * g + 0.114 * b
  return luminance > 140 ? 'light' : 'dark'
}

/** 从可选的 Cordis `ctx.theme` 服务读取权威配色方案。 / Read the authoritative color scheme from the optional Cordis `ctx.theme` service. */
function readThemeFromContext(ctx?: Context): DuckmapTheme | null {
  if (!ctx) return null
  try {
    const getter = (ctx as unknown as { get?: (name: string) => unknown }).get
    if (typeof getter !== 'function') return null
    const svc = getter.call(ctx, 'theme') as DshThemeServiceLike | undefined
    return parseColorScheme(svc?.getTheme?.()?.active?.colorScheme)
  } catch {
    return null
  }
}

/**
 * 探测当前 DSH 外观模式（`'light' | 'dark'`）：
 * 1. DSH Cordis `ctx.theme.getTheme().active.colorScheme`；
 * 2. DSH `ThemePresenter` DOM 标记（`body[data-ds-dark-theme]` + `html[data-ds-theme-source]` + `html.style.colorScheme`）；
 * 3. 通用 DOM 标记（`data-theme` / `.dark` / `.light`）；
 * 4. `body` 计算背景色亮度；
 * 5. `prefers-color-scheme` 媒体查询（兜底默认 `'dark'`）。
 */
export function detectDshTheme(ctx?: Context): DuckmapTheme {
  const fromCtx = readThemeFromContext(ctx)
  if (fromCtx) return fromCtx

  if (typeof document === 'undefined') return 'dark'
  const root = document.documentElement
  const body = document.body

  // DSH ThemePresenter 官方 DOM 协议：深色在 body 挂 data-ds-dark-theme，浅色移除它 / Official DSH ThemePresenter DOM protocol: dark adds data-ds-dark-theme to body, light removes it
  if (body?.hasAttribute('data-ds-dark-theme')) return 'dark'
  if (root.hasAttribute('data-ds-theme-source')) {
    const inlineScheme = parseColorScheme(root.style.colorScheme)
    if (inlineScheme) return inlineScheme
    return 'light'
  }

  // 通用显式 DOM 属性 / class 兼容 / Generic explicit DOM attribute and class compatibility
  const explicit =
    parseColorScheme(root.style.colorScheme)
    ?? parseColorScheme(root.dataset.theme)
    ?? parseColorScheme(body?.dataset.theme)
  if (explicit) return explicit

  if (root.classList.contains('dark') || body?.classList.contains('dark')) return 'dark'
  if (root.classList.contains('light') || body?.classList.contains('light')) return 'light'

  // 计算样式（color-scheme 与背景亮度） / Computed styles (color-scheme and background brightness)
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    try {
      const rootCs = parseColorScheme(window.getComputedStyle(root).colorScheme)
      if (rootCs) return rootCs
    } catch {
      // 忽略样式计算异常 / Ignore computed-style failures
    }
    if (body) {
      try {
        const bgTheme = themeFromBgColor(window.getComputedStyle(body).backgroundColor)
        if (bgTheme) return bgTheme
      } catch {
        // 忽略样式计算异常 / Ignore computed-style failures
      }
    }
  }

  // 跟随系统媒体查询兜底 / Fall back to the follow-system media query
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
    } catch {
      // 忽略 / Ignore
    }
  }
  return 'dark'
}

/** 读取当前已同步的 DuckMap 主题（未初始化时实时探测）。 / Read the currently synced DuckMap theme (probes live when not initialized). */
export function getDuckmapTheme(): DuckmapTheme {
  if (typeof document !== 'undefined') {
    const attr = parseColorScheme(document.documentElement.getAttribute(DUCKMAP_THEME_ATTR))
    if (attr) return attr
  }
  return detectDshTheme()
}

function applyDuckmapThemeAttr(theme: DuckmapTheme): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  if (root.getAttribute(DUCKMAP_THEME_ATTR) !== theme) {
    root.setAttribute(DUCKMAP_THEME_ATTR, theme)
  }
}

/**
 * 安装 DSH 外观主题同步器：立即写入 `html[data-duckmap-theme]`，并监听宿主事件、DOM 属性及系统配色变化。
 * 返回清理函数，推荐通过 `ctx.effect(() => installDshThemeSync(ctx))` 挂载。
 *
 * Install the DSH appearance theme synchronizer: writes `html[data-duckmap-theme]` immediately and watches host events,
 * DOM attributes and system color-scheme changes. Returns a cleanup function; mount it with `ctx.effect(() => installDshThemeSync(ctx))`.
 */
export function installDshThemeSync(ctx?: Context): () => void {
  const sync = (explicit?: DuckmapTheme | null): void => {
    applyDuckmapThemeAttr(explicit ?? detectDshTheme(ctx))
  }

  // 首次同步在首帧绘制前执行，避免主题闪烁 / First sync runs before the first frame paints, avoiding a theme flash
  sync()

  const cleanups: Array<() => void> = []

  // 1) 订阅 DSH 原生 Cordis `theme/change` 事件（浅色 / 深色 / 跟随系统切换毫秒级直达） / 1) Subscribe to the native Cordis `theme/change` event (light / dark / follow-system switches arrive within milliseconds)
  if (ctx) {
    try {
      const onFn = (ctx as unknown as {
        on?: (event: string, listener: (snapshot: DshThemeSnapshotLike) => void) => (() => void) | void
      }).on
      if (typeof onFn === 'function') {
        const off = onFn.call(ctx, 'theme/change', (snapshot: DshThemeSnapshotLike) => {
          sync(parseColorScheme(snapshot?.active?.colorScheme))
        })
        if (typeof off === 'function') cleanups.push(off)
      }
    } catch {
      // 宿主无 theme/change 事件时静默忽略，由 DOM / matchMedia 兜底 / Host has no theme/change event: ignore silently, the DOM and matchMedia fallbacks cover it
    }
  }

  // 2) MutationObserver 监听 html & body 主题属性（不监听 data-duckmap-theme，避免自触发死循环） / 2) MutationObserver watches html & body theme attributes (not data-duckmap-theme, to avoid self-triggered loops)
  if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
    const observer = new MutationObserver(() => {
      sync()
    })
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['style', 'class', 'data-theme', 'data-ds-theme-source'],
    })
    if (document.body) {
      observer.observe(document.body, {
        attributes: true,
        attributeFilter: ['data-ds-dark-theme', 'class', 'data-theme', 'style'],
      })
    }
    cleanups.push(() => observer.disconnect())
  }

  // 3) 监听系统配色变更（覆盖「跟随系统」模式下 OS 暗/亮切换） / 3) Watch system color-scheme changes (covers OS dark/light switches in follow-system mode)
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      const mq = window.matchMedia('(prefers-color-scheme: dark)')
      const onMediaChange = (): void => { sync() }
      if (typeof mq.addEventListener === 'function') {
        mq.addEventListener('change', onMediaChange)
        cleanups.push(() => mq.removeEventListener('change', onMediaChange))
      } else if (typeof mq.addListener === 'function') {
        mq.addListener(onMediaChange)
        cleanups.push(() => mq.removeListener(onMediaChange))
      }
    } catch {
      // 忽略 / Ignore
    }
  }

  return () => {
    for (const fn of cleanups) {
      try { fn() } catch { /* ignore */ }
    }
  }
}
