/**
 * 地图全屏与主界面左侧任务栏（跨代码包共享，挂在 globalThis 单例上：地图层与图层面板各在自己的代码包里）。
 *
 * 左侧任务栏由 DSH 主程序管理，本插件只读取它的页面结构：
 * - 主程序在左侧栏收起时，才把「重新打开左侧栏」的按钮（data-sidebar-opener）显示在窗口左上角，
 *   它会被地图面板盖住，所以图层面板标题行里提供一个同样式的按钮，点击时触发原按钮；
 * - 左侧栏显示时，主程序的切换按钮是 data-sidebar-toggle。
 *
 * 对话列在 GIS 模式下由本插件排版（地图为对话列让出宽度）。「对话最小化」就是把让出的宽度设为 0，
 * 地图铺满，对话内容仍在原处，恢复后回到原来的宽度。
 *
 * Fullscreen map and the host's left sidebar (shared across code packages via a globalThis singleton: the map layer and layer panel live in separate bundles).
 *
 * The sidebar is owned by the DSH host; this plugin only reads its page structure:
 * - When the sidebar is collapsed, the host shows its "reopen sidebar" button (data-sidebar-opener) at the top-left of the window.
 *   That button is covered by the map panel, so the layer panel header provides an identically styled button that clicks the original;
 * - When the sidebar is visible, the host's toggle button is data-sidebar-toggle.
 *
 * In GIS mode this plugin lays out the chat column (the map yields width to it). "Chat minimized" means the yielded width is set to 0,
 * letting the map fill the screen while the chat content stays in place and returns to its previous width when restored.
 */
import { useSyncExternalStore } from 'react'

const KEY_STORE = '__webgisGisLayoutStore'

interface GisLayoutState {
  /** 对话列是否已最小化（地图全屏）。 / Whether the chat column is minimized (fullscreen map). */
  chatMinimized: boolean
  /** DSH 主程序的左侧任务栏是否处于收起状态。 / Whether the DSH host's left sidebar is collapsed. */
  sidebarCollapsed: boolean
}

interface GisLayoutStore {
  state: GisLayoutState
  listeners: Set<() => void>
  observer: MutationObserver | null
  observedFrame: Element | null
}

function getStore(): GisLayoutStore {
  const g = globalThis as unknown as Record<string, GisLayoutStore | undefined>
  if (!g[KEY_STORE]) {
    g[KEY_STORE] = {
      state: { chatMinimized: false, sidebarCollapsed: false },
      listeners: new Set(),
      observer: null,
      observedFrame: null,
    }
  }
  return g[KEY_STORE]
}

/** DSH 主程序的三栏网格容器：左侧栏的收起状态写在它的 data-sidebar-collapsed 属性上。 / The DSH host's three-column grid container: its data-sidebar-collapsed attribute records the sidebar's collapsed state. */
function hostFrame(): HTMLElement | null {
  const overlay = document.querySelector('[data-shell-overlay]')
  return overlay ? (overlay.parentElement as HTMLElement | null) : null
}

function readSidebarCollapsed(): boolean {
  return hostFrame()?.hasAttribute('data-sidebar-collapsed') ?? false
}

/** 左侧栏收起状态变化时通知订阅者；容器可能晚于首次订阅才出现，每次通知时都确认已在监听。 / Notify subscribers when the sidebar collapsed state changes; the container may appear after the first subscribe, so re-check the observer on every notify. */
function syncSidebarObserver(): void {
  const store = getStore()
  const frame = hostFrame()
  if (!frame || store.observedFrame === frame || typeof MutationObserver === 'undefined') return
  store.observer?.disconnect()
  const update = (): void => {
    const collapsed = readSidebarCollapsed()
    if (collapsed !== store.state.sidebarCollapsed) {
      store.state.sidebarCollapsed = collapsed
      notify()
    }
  }
  store.observer = new MutationObserver(update)
  store.observer.observe(frame, { attributes: true, attributeFilter: ['data-sidebar-collapsed'] })
  store.observedFrame = frame
  update()
}

function notify(): void {
  syncSidebarObserver()
  for (const listener of getStore().listeners) listener()
}

function subscribe(listener: () => void): () => void {
  const store = getStore()
  store.listeners.add(listener)
  syncSidebarObserver()
  return () => {
    store.listeners.delete(listener)
  }
}

/** 第一个在页面上占位的元素（同一类按钮可能同时存在收起态和展开态两份）。 / First element that occupies space on the page (the same button may exist in both collapsed and expanded copies). */
function firstVisible(selector: string): HTMLElement | null {
  for (const el of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
    const r = el.getBoundingClientRect()
    if (r.width > 0 && r.height > 0) return el
  }
  return null
}

/** DSH 主程序的左侧任务栏当前是否收起。 / Whether the DSH host's left sidebar is currently collapsed. */
export function isHostSidebarCollapsed(): boolean {
  syncSidebarObserver()
  return getStore().state.sidebarCollapsed
}

/** 显示左侧任务栏：触发主程序自己的「重新打开左侧栏」按钮。返回是否找到了该按钮。 / Show the left sidebar by clicking the host's own "reopen sidebar" button. Returns whether that button was found. */
export function showHostSidebar(): boolean {
  if (!isHostSidebarCollapsed()) return true
  const opener = firstVisible('[data-sidebar-opener]') ?? firstVisible('[data-sidebar-toggle]')
  if (!opener) return false
  opener.click()
  return true
}

/** 隐藏左侧任务栏：触发主程序自己的左侧栏切换按钮。返回是否找到了该按钮。 / Hide the left sidebar by clicking the host's own sidebar toggle. Returns whether that button was found. */
export function hideHostSidebar(): boolean {
  if (isHostSidebarCollapsed()) return true
  const toggle = firstVisible('[data-sidebar-toggle]')
  if (!toggle) return false
  toggle.click()
  return true
}

/** 对话列是否已最小化（地图全屏）。 / Whether the chat column is minimized (fullscreen map). */
export function useChatMinimized(): boolean {
  return useSyncExternalStore(subscribe, () => getStore().state.chatMinimized)
}

/** DSH 主程序的左侧任务栏是否收起。 / Whether the DSH host's left sidebar is collapsed. */
export function useHostSidebarCollapsed(): boolean {
  return useSyncExternalStore(subscribe, () => getStore().state.sidebarCollapsed)
}

export function setChatMinimized(minimized: boolean): void {
  const store = getStore()
  if (store.state.chatMinimized === minimized) return
  store.state.chatMinimized = minimized
  notify()
}
