/**
 * 对话文件一键上图客户端入口（右键菜单「用 GIS 窗口打开」+ 对话内文件拖拽增强 + Dropzone 接收器）： / Chat file one-click-to-map client entry (context-menu "Open in GIS window" + in-chat file drag enhancement + Dropzone receiver):
 *
 * 1. 原生对接 DSH `@deepseek-ai/dsh-client-ui-context-menu`（经 Cordis 运行时动态探测 `contextMenus`， / 1. Native integration with DSH `@deepseek-ai/dsh-client-ui-context-menu` (dynamically detect `contextMenus` via the Cordis runtime,
 *    不引入跨插件值 import 以遵守 tsdown 纯度门）； / avoiding cross-plugin value imports to satisfy the tsdown purity gate);
 * 2. 对话 DOM 增强兜底：为对话流中的可上图文件引用（如 `渲染文档 · xxx.xlsx`、`@xxx.xlsx`、文件链接） / 2. Chat-DOM enhancement fallback: for mappable file references in the chat stream (e.g. `rendered doc · xxx.xlsx`, `@xxx.xlsx`, file links),
 *    补挂原生拖拽载荷（`application/x-dsh-duckmap-file`）与浮动右键菜单项（紧跟「在浮窗中打开」之后）； / attach native drag payloads (`application/x-dsh-duckmap-file`) and a floating context-menu item (right after "Open in floating window");
 * 3. 统一上图状态反馈 store（`useFileEntryToast`），在地图顶部实时展示解析/地理编码进度与结果。 / 3. Unified map-import status feedback store (`useFileEntryToast`) showing parse/geocode progress and results at the top of the map.
 */
import { useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { sessionUrl } from './sessionUrl.js'
import { webgisModeStore } from './webgisMode.js'
import { detectClientMediaKind, iframePanesStore, type ServerHtmlPaneEntry } from './html-panes-store.js'
import { isRgisZipBytes } from '../map-style-presets.js'

export const DuckMap_DRAG_MIME = 'application/x-dsh-duckmap-file'
const DSH_FILE_DRAG_MIME = 'application/x-dsh-file'

/** 支持通过右键「用 GIS 窗口打开」及拖拽直接上图的文件扩展名。 / File extensions that can be opened in the GIS window via context menu or drag-and-drop. */
export const GIS_FILE_EXT_RE = /\.(xlsx|xls|csv|geojson|json|shp|zip|kml|gpkg|gdb|tab|mif|rgis|rgisx|rgispkg)$/i
/** RustGIS 工程文件扩展名（导入前弹框由用户选择追加或清空重开）。 / RustGIS project file extension (a dialog lets the user append or clear-and-reopen before import). */
export const RGIS_FILE_EXT_RE = /\.(rgis|rgisx|rgispkg)$/i
/** HTML / 多媒体（图片、MP4）文件扩展名（支持拖入/右键在地图分屏面板中打开）。 / HTML / media (image, MP4) file extensions (support drag/right-click opening in the map split-view panel). */
export const HTML_FILE_EXT_RE = /\.(html?|png|jpe?g|gif|webp|svg|mp4)$/i

export function isGisSupportedFile(nameOrPath: string | null | undefined): boolean {
  if (!nameOrPath || typeof nameOrPath !== 'string') return false
  const clean = nameOrPath.split(/[?#]/)[0]?.trim() ?? ''
  return GIS_FILE_EXT_RE.test(clean)
}

export function isHtmlFile(nameOrPath: string | null | undefined): boolean {
  if (!nameOrPath || typeof nameOrPath !== 'string') return false
  const clean = nameOrPath.split(/[?#]/)[0]?.trim() ?? ''
  return HTML_FILE_EXT_RE.test(clean)
}

function isGisOrHtmlFile(nameOrPath: string | null | undefined): boolean {
  return isGisSupportedFile(nameOrPath) || isHtmlFile(nameOrPath)
}

export function isRgisProjectFile(nameOrPath: string | null | undefined): boolean {
  if (!nameOrPath || typeof nameOrPath !== 'string') return false
  const clean = nameOrPath.split(/[?#]/)[0]?.trim() ?? ''
  return RGIS_FILE_EXT_RE.test(clean)
}

export type ProjectImportMode = 'merge' | 'replace'

export interface PendingProjectPrompt {
  name: string
  resolve: (mode: ProjectImportMode | null) => void
}

interface FileEntrySharedStore {
  projectPromptState: PendingProjectPrompt | null
  projectPromptListeners: Set<() => void>
  toastState: FileEntryToast | null
  toastTimer: ReturnType<typeof setTimeout> | null
  toastListeners: Set<() => void>
  activeCurrentSessionId: string | undefined
  activeCurrentCwd: string | undefined
}

/**
 * 跨 chunk 共享状态单例：shell（lib/client.js，挂载 GisSurface）与懒 chunk / Cross-chunk shared state singleton: the shell (lib/client.js, mounting GisSurface) and lazy chunks
 * （assets/gis.js，挂载 MapView / LayerPanel；assets/export.js，挂载 ExportMapDialog） / (assets/gis.js mounting MapView / LayerPanel; assets/export.js mounting ExportMapDialog)
 * 为独立 tsdown 产物；若用模块局部变量，懒 chunk 触发的 showFileEntryToast 不会通知 / are separate tsdown outputs; with module-local variables, showFileEntryToast triggered from a lazy chunk would not notify
 * GisSurface 里的 useFileEntryToast。挂到 globalThis 后各 chunk 共享同一套状态与订阅者。 / useFileEntryToast in GisSurface. Hanging it on globalThis makes every chunk share the same state and subscribers.
 */
function getSharedFileEntryStore(): FileEntrySharedStore {
  const g = globalThis as unknown as { __dshWebgisFileEntryStore?: FileEntrySharedStore }
  if (!g.__dshWebgisFileEntryStore) {
    g.__dshWebgisFileEntryStore = {
      projectPromptState: null,
      projectPromptListeners: new Set<() => void>(),
      toastState: null,
      toastTimer: null,
      toastListeners: new Set<() => void>(),
      activeCurrentSessionId: undefined,
      activeCurrentCwd: undefined,
    }
  }
  return g.__dshWebgisFileEntryStore
}

function emitProjectPrompt(): void {
  for (const fn of getSharedFileEntryStore().projectPromptListeners) fn()
}

/** 订阅待确认的 .rgis 工程导入弹框状态（由 GisSurface 统一渲染）。 / Subscribe to the pending .rgis project import dialog state (rendered centrally by GisSurface). */
export function usePendingProjectImport(): PendingProjectPrompt | null {
  return useSyncExternalStore(
    (fn) => {
      const store = getSharedFileEntryStore()
      store.projectPromptListeners.add(fn)
      return () => {
        store.projectPromptListeners.delete(fn)
      }
    },
    () => getSharedFileEntryStore().projectPromptState,
  )
}

/** 弹框请用户选择「追加到当前地图」或「清空并重新打开」；取消返回 null。 / Ask the user to "append to current map" or "clear and reopen"; returns null when cancelled. */
export function requestProjectImportMode(fileName: string): Promise<ProjectImportMode | null> {
  const store = getSharedFileEntryStore()
  if (store.projectPromptState) {
    const prev = store.projectPromptState
    store.projectPromptState = null
    prev.resolve(null)
  }
  return new Promise<ProjectImportMode | null>((resolve) => {
    store.projectPromptState = { name: fileName, resolve }
    emitProjectPrompt()
  })
}

export function resolveProjectImportMode(mode: ProjectImportMode | null): void {
  const store = getSharedFileEntryStore()
  if (!store.projectPromptState) return
  const cur = store.projectPromptState
  store.projectPromptState = null
  emitProjectPrompt()
  cur.resolve(mode)
}

export interface ConversationFileRef {
  name: string
  path?: string
  url?: string
}

export interface FileEntryToast {
  kind: 'loading' | 'ok' | 'fail'
  text: string
}

export function syncActiveSessionForFileEntry(sessionId: string | undefined, cwd?: string | undefined): void {
  const store = getSharedFileEntryStore()
  store.activeCurrentSessionId = sessionId
  store.activeCurrentCwd = cwd
}

function setEntryToast(next: FileEntryToast | null, autoHideMs = 0): void {
  const store = getSharedFileEntryStore()
  if (store.toastTimer) {
    clearTimeout(store.toastTimer)
    store.toastTimer = null
  }
  store.toastState = next
  for (const fn of store.toastListeners) fn()
  if (next && autoHideMs > 0) {
    store.toastTimer = setTimeout(() => {
      store.toastState = null
      store.toastTimer = null
      for (const fn of store.toastListeners) fn()
    }, autoHideMs)
  }
}

/** 其他模块（如出图弹窗「发给 Agent」、图层面板「保存」）复用同一条顶部提示条。 / Other modules (e.g. export dialog "send to Agent", layer panel "Save") reuse the same top banner. */
export function showFileEntryToast(kind: FileEntryToast['kind'], text: string, autoHideMs = 0): void {
  setEntryToast({ kind, text }, autoHideMs)
}

export function useFileEntryToast(): FileEntryToast | null {
  return useSyncExternalStore(
    (fn) => {
      const store = getSharedFileEntryStore()
      store.toastListeners.add(fn)
      return () => {
        store.toastListeners.delete(fn)
      }
    },
    () => getSharedFileEntryStore().toastState,
  )
}

function fileToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const s = String(reader.result ?? '')
      const comma = s.indexOf(',')
      resolve(comma >= 0 ? s.slice(comma + 1) : s)
    }
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'))
    reader.readAsDataURL(blob)
  })
}

/** 上传浏览器 File/Blob 到 /webgis/import。 / Upload a browser File/Blob to /webgis/import. */
export async function importBrowserFileToGis(
  file: Blob,
  name: string,
  sessionId: string | undefined,
  explicitMode?: ProjectImportMode,
): Promise<void> {
  let mode: ProjectImportMode | undefined = explicitMode
  let isProject = isRgisProjectFile(name)
  if (!isProject && /\.zip$/i.test(name)) {
    try {
      const ab = await file.arrayBuffer()
      isProject = isRgisZipBytes(new Uint8Array(ab))
    } catch {
      isProject = false
    }
  }
  if (isProject && !mode) {
    webgisModeStore.setMode(sessionId, 'gis')
    const chosen = await requestProjectImportMode(name)
    if (!chosen) return
    mode = chosen
  }
  setEntryToast({ kind: 'loading', text: `正在解析并上图：${name}…` })
  try {
    const data = await fileToBase64(file)
    const res = await fetch(sessionUrl(sessionId, '/webgis/import'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, data, ...(mode ? { mode } : {}) }),
    })
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string }
    if (!res.ok || body.ok === false) {
      throw new Error(body.message ?? `HTTP ${res.status}`)
    }
    setEntryToast({ kind: 'ok', text: body.message ?? `已上图：${name}` }, 4500)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    setEntryToast({ kind: 'fail', text: `上图失败：${msg}` }, 6500)
  }
}

/** 按对话内 HTML 引用在地图分屏 iframe 面板中打开。 / Open an in-chat HTML reference in the map split-view iframe panel. */
export async function openConversationHtmlInPane(
  ref: ConversationFileRef,
  sessionId: string | undefined = getSharedFileEntryStore().activeCurrentSessionId,
  clientCwd: string | undefined = getSharedFileEntryStore().activeCurrentCwd,
): Promise<void> {
  webgisModeStore.setMode(sessionId, 'gis')
  const display = ref.name || ref.path?.split(/[\\/]/).pop() || 'HTML'
  setEntryToast({ kind: 'loading', text: `正在地图分屏打开：${display}…` })
  try {
    const candidatePath = ref.path || (!ref.url ? ref.name : undefined)
    if (candidatePath) {
      const res = await fetch(sessionUrl(sessionId, '/webgis/html-pane/open'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          path: candidatePath,
          title: display,
          ...(clientCwd ? { clientCwd } : {}),
        }),
      })
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        message?: string
        pane?: ServerHtmlPaneEntry
        panes?: ServerHtmlPaneEntry[]
        htmlPanesSeq?: number
      }
      if (res.ok && body.ok !== false && Array.isArray(body.panes)) {
        iframePanesStore.syncFromServer(body.panes, body.htmlPanesSeq ?? Date.now(), body.pane?.id ?? null)
        setEntryToast({ kind: 'ok', text: body.message ?? `已在地图分屏打开：${display}` }, 4000)
        return
      }
      if (!ref.url) {
        throw new Error(body.message ?? `HTTP ${res.status}`)
      }
    }
    if (ref.url) {
      const dl = await fetch(ref.url, { credentials: 'same-origin' })
      if (!dl.ok) throw new Error(`拉取 HTML 失败（HTTP ${dl.status}）`)
      const htmlText = await dl.text()
      iframePanesStore.addLocalPane(display, htmlText)
      setEntryToast({ kind: 'ok', text: `已在地图分屏打开：${display}` }, 4000)
      return
    }
    throw new Error('缺少 HTML 文件路径或地址')
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    setEntryToast({ kind: 'fail', text: `打开分屏失败：${msg}` }, 6500)
  }
}

/** 按对话内引用（宿主机路径或网关下载 URL）切入 GIS 模式并上图。 / Switch to GIS mode and add the in-chat reference (host path or gateway download URL) to the map. */
export async function openConversationFileInGis(
  ref: ConversationFileRef,
  sessionId: string | undefined = getSharedFileEntryStore().activeCurrentSessionId,
): Promise<void> {
  if (isHtmlFile(ref.path || ref.url || ref.name)) {
    return openConversationHtmlInPane(ref, sessionId)
  }
  // 1) 立即将当前会话切到左侧 GIS 地图模式 / 1) Immediately switch the current session to left-side GIS map mode
  webgisModeStore.setMode(sessionId, 'gis')
  const display = ref.name || ref.path?.split(/[\\/]/).pop() || '数据文件'

  let projectMode: ProjectImportMode | undefined
  if (isRgisProjectFile(ref.path || ref.url || display)) {
    const chosen = await requestProjectImportMode(display)
    if (!chosen) return
    projectMode = chosen
  }

  setEntryToast({ kind: 'loading', text: `正在解析并上图：${display}…` })

  try {
    // 优先走宿主机本地路径直读（零浏览器往返拷贝，支持大 Excel 与相对工作区路径） / Prefer direct host-local path reads (zero browser round-trip copies; supports large Excel files and relative workspace paths)
    if (ref.path) {
      const res = await fetch(sessionUrl(sessionId, '/webgis/load-local'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: ref.path, ...(projectMode ? { mode: projectMode } : {}) }),
      })
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string }
      if (res.ok && body.ok !== false) {
        setEntryToast({ kind: 'ok', text: body.message ?? `已上图：${display}` }, 4500)
        return
      }
      if (!ref.url) {
        throw new Error(body.message ?? `HTTP ${res.status}`)
      }
    }

    // 回退：若是网关授权 URL（如附件或预览流），浏览器同源拉取 Blob 后走 /webgis/import / Fallback: for a gateway-authorized URL (attachment or preview stream), fetch the Blob same-origin in the browser and use /webgis/import
    if (ref.url) {
      const dl = await fetch(ref.url, { credentials: 'same-origin' })
      if (!dl.ok) throw new Error(`拉取文件失败（HTTP ${dl.status}）`)
      const blob = await dl.blob()
      await importBrowserFileToGis(blob, display, sessionId, projectMode)
      return
    }

    // 仅拿到文件名时，交给宿主机按会话工作目录尝试同名查找 / When only a file name is available, let the host look it up by name under the session workspace
    if (ref.name) {
      const res = await fetch(sessionUrl(sessionId, '/webgis/load-local'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: ref.name, ...(projectMode ? { mode: projectMode } : {}) }),
      })
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string }
      if (!res.ok || body.ok === false) throw new Error(body.message ?? `HTTP ${res.status}`)
      setEntryToast({ kind: 'ok', text: body.message ?? `已上图：${display}` }, 4500)
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    setEntryToast({ kind: 'fail', text: `上图失败：${msg}` }, 6500)
  }
}

/** 判断一次 drag 事件是否携带可识别的文件载荷（避免普通文字选择拖拽误触发地图热区）。 / Whether a drag event carries a recognizable file payload (prevents ordinary text-selection drags from triggering the map hot zone). */
export function hasFileDragPayload(dt: DataTransfer | null | undefined): boolean {
  if (!dt) return false
  const types = Array.from(dt.types ?? [])
  return (
    types.includes('Files')
    || types.includes(DuckMap_DRAG_MIME)
    || types.includes(DSH_FILE_DRAG_MIME)
    || types.includes('DownloadURL')
  )
}

/** 处理地图区域或左侧唤醒热区的 drop 事件（兼容 OS 原生文件、DSH 内部令牌与对话文件引用）。 / Handle drop events on the map area or the left wake-up hot zone (OS files, DSH internal tokens, and chat file references). */
export async function handleGisDropTransfer(
  dt: DataTransfer | null | undefined,
  sessionId: string | undefined,
): Promise<boolean> {
  if (!dt) return false
  webgisModeStore.setMode(sessionId, 'gis')

  // 1) 对话内增强文件引用载荷（含精确工作区/本地路径） / 1) Enhanced in-chat file-reference payload (with exact workspace/local path)
  const DuckMapRaw = dt.getData(DuckMap_DRAG_MIME)
  if (DuckMapRaw) {
    try {
      const parsed = JSON.parse(DuckMapRaw) as ConversationFileRef
      if (parsed && (parsed.path || parsed.url || parsed.name)) {
        if (isHtmlFile(parsed.path || parsed.url || parsed.name)) {
          await openConversationHtmlInPane(parsed, sessionId)
        } else {
          await openConversationFileInGis(parsed, sessionId)
        }
        return true
      }
    } catch {
      // 继续尝试后续载荷格式 / Continue trying subsequent payload formats
    }
  }

  // 2) 原生浏览器 File 列表（从桌面 Finder 或支持原生文件的卡片拖入） / 2) Native browser File list (dragged from Finder or a card supporting native files)
  if (dt.files && dt.files.length > 0) {
    let handled = false
    for (const file of Array.from(dt.files)) {
      // Electron Desktop preload 可能在 File 对象上暴露宿主机真实路径 path / Electron Desktop preload may expose the real host path as `path` on the File object
      const hostPath = (file as File & { path?: string }).path
      if (hostPath && isHtmlFile(hostPath)) {
        await openConversationHtmlInPane({ name: file.name, path: hostPath }, sessionId)
        handled = true
      } else if (isHtmlFile(file.name)) {
        try {
          const mk = detectClientMediaKind(file.name)
          if (mk === 'image' || mk === 'video') {
            iframePanesStore.addLocalMediaPane(file.name, URL.createObjectURL(file), mk)
          } else {
            const htmlText = await file.text()
            iframePanesStore.addLocalPane(file.name, htmlText)
          }
          setEntryToast({ kind: 'ok', text: `已在地图分屏打开：${file.name}` }, 4000)
          handled = true
        } catch (err) {
          setEntryToast({ kind: 'fail', text: `读取文件失败：${err instanceof Error ? err.message : String(err)}` }, 5000)
          handled = true
        }
      } else if (hostPath && isGisSupportedFile(hostPath)) {
        await openConversationFileInGis({ name: file.name, path: hostPath }, sessionId)
        handled = true
      } else if (isGisSupportedFile(file.name)) {
        await importBrowserFileToGis(file, file.name, sessionId)
        handled = true
      }
    }
    if (handled) return true
    const firstName = dt.files[0]?.name ?? '文件'
    setEntryToast({ kind: 'fail', text: `暂不支持该文件格式：${firstName}（支持 .xlsx/.csv/.geojson/.shp/.zip/.html）` }, 5000)
    return true
  }

  // 3) DownloadURL 或 URI/纯文本路径兜底（DSH `ui-file-drag` 跨区传递常用格式 `mime:filename:url`） / 3) DownloadURL or URI/plain-text path fallback (the common `mime:filename:url` format used by DSH `ui-file-drag` across regions)
  const dlUrl = dt.getData('DownloadURL')
  if (dlUrl) {
    const m = /^[^:]+:([^:]+):(.+)$/.exec(dlUrl)
    if (m && isHtmlFile(m[1])) {
      await openConversationHtmlInPane({ name: m[1]!, url: m[2]! }, sessionId)
      return true
    }
    if (m && isGisSupportedFile(m[1])) {
      await openConversationFileInGis({ name: m[1]!, url: m[2]! }, sessionId)
      return true
    }
  }

  const uri = (dt.getData('text/uri-list') || dt.getData('text/plain') || '').trim()
  if (uri && isHtmlFile(uri)) {
    const name = uri.split(/[\\/]/).pop() ?? uri
    if (/^https?:\/\//i.test(uri)) {
      await openConversationHtmlInPane({ name, url: uri }, sessionId)
    } else {
      await openConversationHtmlInPane({ name, path: uri.replace(/^file:\/\//i, '') }, sessionId)
    }
    return true
  }
  if (uri && isGisSupportedFile(uri)) {
    const name = uri.split(/[\\/]/).pop() ?? uri
    if (/^https?:\/\//i.test(uri)) {
      await openConversationFileInGis({ name, url: uri }, sessionId)
    } else {
      await openConversationFileInGis({ name, path: uri.replace(/^file:\/\//i, '') }, sessionId)
    }
    return true
  }

  return false
}

/** 从任意对象（DSH contextMenu targetValue）中提取可上图/分屏打开的路径或 URL。 / Extract a mappable/split-view path or URL from an arbitrary object (DSH contextMenu targetValue). */
function extractFileRefFromTarget(val: unknown): ConversationFileRef | null {
  if (!val) return null
  if (typeof val === 'string') {
    return isGisOrHtmlFile(val) ? { name: val.split(/[\\/]/).pop() ?? val, path: val } : null
  }
  if (typeof val !== 'object') return null
  const rec = val as Record<string, unknown>
  const candidates = [
    rec.path, rec.filePath, rec.workspacePath, rec.resourceAddress, rec.targetPath, rec.href, rec.url, rec.name, rec.title,
  ]
  let foundPath: string | undefined
  let foundUrl: string | undefined
  let foundName: string | undefined
  for (const c of candidates) {
    if (typeof c !== 'string' || !c.trim()) continue
    const s = c.trim()
    if (!isGisOrHtmlFile(s)) continue
    if (/^https?:\/\//i.test(s)) foundUrl = foundUrl ?? s
    else foundPath = foundPath ?? s
    foundName = foundName ?? (s.split(/[\\/]/).pop() ?? s)
  }
  // 嵌套子对象（如 `{ file: { path } }` 或 `{ resource: { path } }`）一层展开 / Expand one level of nested sub-objects (e.g. `{ file: { path } }` or `{ resource: { path } }`)
  if (!foundPath && !foundUrl) {
    for (const subKey of ['file', 'resource', 'item', 'entry', 'attachment']) {
      if (rec[subKey] && typeof rec[subKey] === 'object') {
        const nested = extractFileRefFromTarget(rec[subKey])
        if (nested) return nested
      }
    }
    return null
  }
  return {
    name: foundName ?? 'dataset',
    ...(foundPath ? { path: foundPath } : {}),
    ...(foundUrl ? { url: foundUrl } : {}),
  }
}

/** 从对话区内的 DOM 节点向上查找可上图文件元素（如 `渲染文档 · xxx.xlsx`、`@xxx.xlsx` 引用胶囊、`<a>`）。 / Walk up from a DOM node in the chat area to find a mappable file element (e.g. `rendered doc · xxx.xlsx`, `@xxx.xlsx` chip, `<a>`). */
function findGisFileElementInConversation(target: EventTarget | null): { el: HTMLElement; ref: ConversationFileRef } | null {
  if (!(target instanceof HTMLElement)) return null
  const inConv = target.closest('[data-slot="main.conversation"], [data-slot="conversation"]')
  if (!inConv) return null

  let cur: HTMLElement | null = target
  for (let depth = 0; cur && cur !== inConv && depth < 6; depth++, cur = cur.parentElement) {
    const attrs = [
      cur.getAttribute('data-path'),
      cur.getAttribute('data-file-path'),
      cur.getAttribute('data-workspace-path'),
      cur.getAttribute('data-resource-address'),
      cur.getAttribute('title'),
      cur instanceof HTMLAnchorElement ? cur.getAttribute('href') : null,
    ]
    for (const a of attrs) {
      if (a && isGisOrHtmlFile(a)) {
        const isHttp = /^https?:\/\//i.test(a)
        return {
          el: cur,
          ref: {
            name: a.split(/[\\/]/).pop() ?? a,
            ...(isHttp ? { url: a } : { path: a }),
          },
        }
      }
    }
    // 识别对话工具行里的内联文件名节点（如截图中虚线下划线的 `xxx.xlsx` / `xxx.html`） / Recognize inline file-name nodes in chat tool rows (e.g. the dashed-underlined `xxx.xlsx` / `xxx.html` in screenshots)
    const txt = (cur.textContent ?? '').trim()
    if (txt.length > 0 && txt.length <= 180 && !txt.includes('\n') && isGisOrHtmlFile(txt)) {
      // 去除前缀如「渲染文档 · 」或 `@` / Strip prefixes such as "rendered doc · " or `@`
      const cleaned = txt.replace(/^.*·\s*/, '').replace(/^@/, '').trim()
      if (isGisOrHtmlFile(cleaned)) {
        return {
          el: cur,
          ref: {
            name: cleaned.split(/[\\/]/).pop() ?? cleaned,
            path: cleaned,
          },
        }
      }
    }
  }
  return null
}

/**
 * 安装对话内文件「右键用 GIS 窗口打开」与「拖拽至左侧地图」全链路集成。 / Install the full in-chat integration: "Open in GIS window" context menu and "drag to the left map".
 */
export function installConversationFileEntry(ctx: Context): void {
  const getLabel = (isHtml = false): string => {
    try {
      const lang = document.documentElement.lang?.toLowerCase() ?? 'zh'
      if (isHtml) return lang.startsWith('en') ? 'Open in Map Pane' : '在地图分屏打开'
      return lang.startsWith('en') ? 'Open in GIS Window' : '用 GIS 窗口打开'
    } catch {
      return isHtml ? '在地图分屏打开' : '用 GIS 窗口打开'
    }
  }

  // ---- 层 1：对接 DSH 原生 ctx.contextMenus 服务（若宿主挂载了 ui-context-menu）---- / Layer 1: integrate with the native DSH ctx.contextMenus service (if the host mounted ui-context-menu)
  interface ContextMenuService {
    registeredKinds?: { getSnapshot?: () => ReadonlySet<string> | readonly string[] }
    register: (spec: {
      id: string
      target: string
      order?: number
      resolve: (value: unknown) => unknown
    }) => () => void
  }

  const bindContextMenus = (cm: ContextMenuService): (() => void) => {
    const disposers: Array<() => void> = []
    const registeredTargets = new Set<string>()
    const tryRegisterTarget = (kind: string): void => {
      if (registeredTargets.has(kind)) return
      // 跳过明显与文件无关的目标（如会话标题栏、会话列表行） / Skip targets clearly unrelated to files (e.g. session title bar, session list rows)
      if (kind === 'sessionHeader' || kind === 'session' || kind === 'message') return
      try {
        const dispose = cm.register({
          id: `dsh-duckmap:open-in-gis:${kind}`,
          target: kind,
          order: 25,
          resolve: (targetValue: unknown) => {
            const ref = extractFileRefFromTarget(targetValue)
            if (!ref) return null
            const html = isHtmlFile(ref.path || ref.url || ref.name)
            return {
              id: html ? 'dsh-duckmap:open-in-map-pane' : 'dsh-duckmap:open-in-gis',
              label: getLabel(html),
              run: () => {
                if (html) void openConversationHtmlInPane(ref)
                else void openConversationFileInGis(ref)
              },
            }
          },
        })
        registeredTargets.add(kind)
        disposers.push(dispose)
      } catch {
        // 个别目标限制失败静默跳过 / Silently skip targets that fail individual restrictions
      }
    }

    const commonFileTargets = [
      'file', 'workspacePath', 'fileReference', 'resource', 'deliverable', 'documentPreview', 'attachment',
    ]
    for (const k of commonFileTargets) tryRegisterTarget(k)
    const snap = cm.registeredKinds?.getSnapshot?.()
    if (snap) {
      for (const k of snap) tryRegisterTarget(k)
    }
    return () => {
      for (const d of disposers) {
        try { d() } catch { /* ignore */ }
      }
    }
  }

  const dynamicCtx = ctx as unknown as {
    get?: (name: string) => unknown
    inject?: (deps: string[], cb: (scoped: Record<string, unknown>) => void) => void
  }
  const existingCm = dynamicCtx.get?.('contextMenus') as ContextMenuService | undefined
  if (existingCm && typeof existingCm.register === 'function') {
    ctx.effect(() => bindContextMenus(existingCm))
  } else if (typeof dynamicCtx.inject === 'function') {
    try {
      dynamicCtx.inject(['contextMenus'], (scoped) => {
        const cm = scoped.contextMenus as ContextMenuService | undefined
        const eff = scoped.effect as ((fn: () => () => void) => void) | undefined
        if (cm && typeof cm.register === 'function') {
          if (typeof eff === 'function') eff(() => bindContextMenus(cm))
          else bindContextMenus(cm)
        }
      })
    } catch {
      // 未安装 contextMenus 服务时不阻断客户端 / Do not block the client when the contextMenus service is not installed
    }
  }

  // ---- 层 2：对话区文件元素 DOM 级拖拽赋能 + 浮动右键菜单无缝补齐 ---- / Layer 2: DOM-level drag enablement for chat file elements + seamless floating context-menu completion
  if (typeof document === 'undefined') return

  ctx.effect(() => {
    let lastContextRef: { ref: ConversationFileRef; at: number } | null = null

    const onPointerDown = (e: PointerEvent): void => {
      if (e.button !== 0) return
      const hit = findGisFileElementInConversation(e.target)
      if (!hit) return
      if (!hit.el.hasAttribute('draggable')) {
        hit.el.setAttribute('draggable', 'true')
      }
    }

    const onDragStart = (e: DragEvent): void => {
      const hit = findGisFileElementInConversation(e.target)
      if (!hit || !e.dataTransfer) return
      e.dataTransfer.effectAllowed = 'copyMove'
      e.dataTransfer.setData(DuckMap_DRAG_MIME, JSON.stringify(hit.ref))
      if (!e.dataTransfer.getData('text/plain')) {
        e.dataTransfer.setData('text/plain', hit.ref.path ?? hit.ref.url ?? hit.ref.name)
      }
    }

    const injectMenuEntryIfNeeded = (menuEl: HTMLElement, ref: ConversationFileRef): void => {
      if (menuEl.querySelector('[data-duckmap-open-gis="true"]')) return
      const items = Array.from(menuEl.querySelectorAll<HTMLElement>('[role="menuitem"], button'))
      if (items.length === 0) return
      // 若层 1 已成功注入同名菜单项，则无需重复插入 / If Layer 1 already injected a menu item with the same name, no duplicate insertion is needed
      const html = isHtmlFile(ref.path || ref.url || ref.name)
      const label = getLabel(html)
      if (items.some((it) => (it.textContent ?? '').includes(label))) return

      // 优先插在「在浮窗中打开 / Open in floating panel」或「在侧边栏打开」之后，视觉与原生菜单完全融为一体 / Prefer inserting after "Open in floating panel" or "Open in sidebar" so it blends visually with the native menu
      const anchorItem = items.find((it) => /浮窗|侧边栏|floating|sidebar/i.test(it.textContent ?? '')) ?? items[0]!
      const clone = anchorItem.cloneNode(true) as HTMLElement
      clone.setAttribute('data-duckmap-open-gis', 'true')
      // 保留首个 SVG 图标槽位并替换为简洁地图图标，更新文字节点 / Keep the first SVG icon slot, replace it with a simple map icon, and update the text node
      const svg = clone.querySelector('svg')
      if (svg) {
        svg.innerHTML = '<path d="M3 6.5 9 4l6 2.5 6-2.5v13l-6 2.5-6-2.5-6 2.5v-13Z" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linejoin="round"/><path d="M9 4v13M15 6.5v13" stroke="currentColor" stroke-width="1.4"/>'
        svg.setAttribute('viewBox', '0 0 24 24')
      }
      const textWalker = document.createTreeWalker(clone, NodeFilter.SHOW_TEXT)
      let replaced = false
      let node = textWalker.nextNode()
      while (node) {
        if ((node.nodeValue ?? '').trim()) {
          if (!replaced) {
            node.nodeValue = label
            replaced = true
          } else {
            node.nodeValue = ''
          }
        }
        node = textWalker.nextNode()
      }
      if (!replaced) clone.textContent = label

      clone.onclick = (ev) => {
        ev.preventDefault()
        ev.stopPropagation()
        // 触发 Escape 关闭宿主当前打开的右键菜单浮层 / Dispatch Escape to close the host's currently open context-menu overlay
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        void openConversationFileInGis(ref)
      }
      anchorItem.insertAdjacentElement('afterend', clone)
    }

    const onContextMenu = (e: MouseEvent): void => {
      const hit = findGisFileElementInConversation(e.target)
      if (!hit) {
        lastContextRef = null
        return
      }
      lastContextRef = { ref: hit.ref, at: Date.now() }
      // 等宿主渲染右键菜单 Portal 后检查并补齐条目 / Wait for the host to render the context-menu Portal, then check and complete the entries
      requestAnimationFrame(() => {
        if (!lastContextRef || Date.now() - lastContextRef.at > 800) return
        const menus = Array.from(document.querySelectorAll<HTMLElement>('[role="menu"]'))
        const topMenu = menus[menus.length - 1]
        if (topMenu) injectMenuEntryIfNeeded(topMenu, hit.ref)
      })
    }

    const menuObserver = new MutationObserver((mutations) => {
      if (!lastContextRef || Date.now() - lastContextRef.at > 1000) return
      for (const m of mutations) {
        for (const added of Array.from(m.addedNodes)) {
          if (!(added instanceof HTMLElement)) continue
          const menu = added.matches('[role="menu"]') ? added : added.querySelector<HTMLElement>('[role="menu"]')
          if (menu) injectMenuEntryIfNeeded(menu, lastContextRef.ref)
        }
      }
    })
    menuObserver.observe(document.body, { childList: true, subtree: true })

    // DSH 桌面端把对话里的图片做成系统级原生拖拽，拖回本窗口时只带 Files 类型，DSH 的附件遮罩会把它当成外部文件显示。 / DSH Desktop makes in-chat images system-native drags; when dragged back into this window they carry only the Files type, and DSH's attachment overlay treats them as external files.
    // 这里在应用内原生拖拽进行期间拦下 dragenter（遮罩只在 dragenter 里激活），dragover 和 drop 照常放行， / Here, intercept dragenter while an in-app native drag is in progress (the overlay activates only on dragenter), while dragover and drop pass through,
    // 所以图片拖到输入框仍可添加；从访达拖入的文件没有经过本窗口的 dragstart，遮罩照常显示。 / so images can still be dropped into the composer; files dragged in from Finder never went through this window's dragstart, so the overlay shows normally.
    const NATIVE_DRAG_START_GRACE_MS = 3000
    const NATIVE_DRAG_IDLE_MS = 2000
    let nativeDragDeadline = 0
    const isPlainFileDrag = (dt: DataTransfer | null): boolean => {
      const types = Array.from(dt?.types ?? [])
      return types.includes('Files') && !types.includes(DuckMap_DRAG_MIME) && !types.includes(DSH_FILE_DRAG_MIME)
    }
    // DSH 改用系统拖拽时会取消网页内拖拽（阻止默认行为）；在冒泡阶段读取，确保晚于 DSH 自己的处理 / When DSH uses system drag it cancels in-page drags (preventDefault); read during bubbling to run after DSH's own handler
    const onDragStartBubble = (e: DragEvent): void => {
      if (e.defaultPrevented && e.target instanceof Element) {
        nativeDragDeadline = performance.now() + NATIVE_DRAG_START_GRACE_MS
      }
    }
    const onNativeDragEnter = (e: DragEvent): void => {
      if (performance.now() >= nativeDragDeadline || !isPlainFileDrag(e.dataTransfer)) return
      e.stopPropagation()
    }
    const onNativeDragOver = (e: DragEvent): void => {
      if (performance.now() < nativeDragDeadline && isPlainFileDrag(e.dataTransfer)) {
        nativeDragDeadline = performance.now() + NATIVE_DRAG_IDLE_MS
      }
    }
    const endNativeDrag = (): void => {
      nativeDragDeadline = 0
    }

    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('dragstart', onDragStart, true)
    document.addEventListener('dragstart', onDragStartBubble, false)
    document.addEventListener('contextmenu', onContextMenu, true)
    window.addEventListener('dragenter', onNativeDragEnter, true)
    window.addEventListener('dragover', onNativeDragOver, true)
    window.addEventListener('drop', endNativeDrag, true)
    window.addEventListener('dragend', endNativeDrag, true)
    return () => {
      menuObserver.disconnect()
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('dragstart', onDragStart, true)
      document.removeEventListener('dragstart', onDragStartBubble, false)
      document.removeEventListener('contextmenu', onContextMenu, true)
      window.removeEventListener('dragenter', onNativeDragEnter, true)
      window.removeEventListener('dragover', onNativeDragOver, true)
      window.removeEventListener('drop', endNativeDrag, true)
      window.removeEventListener('dragend', endNativeDrag, true)
    }
  })
}
