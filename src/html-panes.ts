/**
 * 地图 iframe panes 分屏视图：宿主机安全只读静态文件服务 + 会话状态管理 + AI 工具。
 * Map iframe split-pane view: secure host read-only static file server, session state management, and AI tools.
 *
 * 安全设计：
 * - 注册接口（POST /webgis/html-pane/open 与 AI 工具）受信任围栏或宿主上下文保护，签发 128-bit 随机 token；
 * - 静态读取路由（GET/HEAD /webgis/html-pane/<token>/*）仅允许 loopback Host，放行沙箱 iframe 的
 *   不透明源（Origin: null），严格用 realpath 限制在已注册 HTML 文件所在父目录内（防 .. 与符号链接逃逸）；
 * - 客户端 <iframe sandbox="allow-scripts allow-forms allow-downloads allow-popups"> 不授 allow-same-origin，
 *   因此页面内脚本既能加载同目录 ./data.json / ./app.js 与外部 CDN，又完全无法调用 /webgis/* 或 DSH API。
 * Security design:
 * - Registration endpoints (POST /webgis/html-pane/open & AI tool) are protected by trust boundary or host context and issue 128-bit random tokens;
 * - Static read routes (GET/HEAD /webgis/html-pane/<token>/...) enforce loopback Host, allow sandboxed iframe opaque Origin (Origin: null),
 *   and strictly confine resolved realpath within the registered HTML file's parent directory (preventing `..` and symlink escape);
 * - Client `<iframe sandbox="allow-scripts allow-forms allow-downloads allow-popups">` omits `allow-same-origin`,
 *   allowing scripts to load sibling `./data.json` / `./app.js` and external CDNs while blocking access to `/webgis/*` or DSH APIs.
 */
import { randomBytes } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, resolve as resolvePath, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { json, jsonError, notFound, readBody } from './http-utils.js'
import { resolveSessionWorkDir } from './host-workdir.js'
import type { HtmlPaneEntry, WebgisState } from './session-state.js'
import type { RouteApi, RouteHandler } from './route-shared.js'
import { text } from './wait-utils.js'

const PANE_FILE_EXT_RE = /\.(html?|png|jpe?g|gif|webp|svg|mp4)$/i
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg)$/i
const VIDEO_EXT_RE = /\.mp4$/i
const MAX_STATIC_FILE_BYTES = 256 * 1024 * 1024

export function detectPaneMediaKind(filePath: string): 'html' | 'image' | 'video' {
  if (VIDEO_EXT_RE.test(filePath)) return 'video'
  if (IMAGE_EXT_RE.test(filePath)) return 'image'
  return 'html'
}

interface RegisteredHtmlToken {
  token: string
  sessionKey: string
  rootDir: string
  entryFile: string
}

/** 进程级只读 HTML 静态目录令牌表（按会话销毁自动回收）。 / Process-wide read-only HTML static directory token registry (auto-revoked on session disposal). */
const htmlTokens = new Map<string, RegisteredHtmlToken>()

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.geojson': 'application/geo+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.wasm': 'application/wasm',
  '.csv': 'text/csv; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.pbf': 'application/x-protobuf',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
}

function mimeForFile(filePath: string): string {
  return MIME_BY_EXT[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
}

/** 释放指定会话关联的全部 HTML 静态令牌。 / Revoke all HTML static tokens associated with a session. */
export function revokeHtmlPaneTokensForSession(sessionId: string): void {
  for (const [token, rec] of htmlTokens.entries()) {
    if (rec.sessionKey === sessionId) htmlTokens.delete(token)
  }
}

/** 释放单个 pane URL 对应的令牌。 / Revoke the token extracted from a single pane URL. */
function revokeTokenByUrl(url: string): void {
  const m = /^\/webgis\/html-pane\/([a-f0-9]{16,64})\//.exec(url)
  if (m?.[1]) htmlTokens.delete(m[1])
}

/** 解析会话内的本地 HTML 文件路径（优先会话工作区，兜底绝对路径与 process.cwd）。 / Resolve local HTML/media file path within a session (prefers session workspace, falling back to absolute path and process.cwd). */
export async function resolveHtmlFilePath(
  ctx: Context,
  rawPath: string,
  sessionId: string | undefined,
  clientCwd?: string,
): Promise<string> {
  const cleaned = decodeURIComponent(rawPath.trim().replace(/^file:\/\//i, '').replace(/^@/, ''))
  if (!cleaned) throw new Error('文件路径为空')
  if (!PANE_FILE_EXT_RE.test(cleaned)) {
    throw new Error(`仅支持 .html/.htm、图片（png/jpg/gif/webp/svg）与 .mp4 视频：${basename(cleaned)}`)
  }
  if (isAbsolute(cleaned) || /^[a-zA-Z]:[\\/]/.test(cleaned)) {
    if (!existsSync(cleaned)) throw new Error(`HTML 文件不存在：${cleaned}`)
    return realpath(cleaned)
  }
  const workDir = await resolveSessionWorkDir(ctx, sessionId, clientCwd)
  if (workDir) {
    const candidate = resolvePath(workDir, cleaned)
    if (existsSync(candidate)) return realpath(candidate)
  }
  if (clientCwd && isAbsolute(clientCwd)) {
    const fromHint = resolvePath(clientCwd, cleaned)
    if (existsSync(fromHint)) return realpath(fromHint)
  }
  const fromCwd = resolvePath(process.cwd(), cleaned)
  if (existsSync(fromCwd)) return realpath(fromCwd)
  throw new Error(`找不到本地 HTML 文件：${cleaned}`)
}

/** 注册或聚焦一个 HTML 窗格到指定会话状态，返回窗格条目与是否新增。 / Register or focus an HTML pane in session state, returning the pane entry and whether it already existed. */
export async function openHtmlPaneInState(
  state: WebgisState,
  sessionId: string | undefined,
  absRealPath: string,
  title?: string,
): Promise<{ pane: HtmlPaneEntry; existed: boolean }> {
  const st = await stat(absRealPath)
  if (!st.isFile()) throw new Error(`目标不是文件：${absRealPath}`)
  if (!PANE_FILE_EXT_RE.test(absRealPath)) {
    throw new Error('仅支持 .html/.htm、图片（png/jpg/gif/webp/svg）与 .mp4 视频文件')
  }

  const existing = state.htmlPanes.find((p) => p.sourcePath === absRealPath)
  if (existing) {
    if (title && title.trim()) existing.title = title.trim().slice(0, 120)
    state.htmlPaneFocusId = existing.id
    state.htmlPanesSeq += 1
    return { pane: existing, existed: true }
  }

  const token = randomBytes(16).toString('hex')
  const rootDir = dirname(absRealPath)
  const entryFile = basename(absRealPath)
  const sessionKey = sessionId && sessionId.trim() ? sessionId : 'anon'
  htmlTokens.set(token, { token, sessionKey, rootDir, entryFile })

  const pane: HtmlPaneEntry = {
    id: `pane_${token.slice(0, 10)}`,
    title: (title?.trim() || entryFile).slice(0, 120),
    url: `/webgis/html-pane/${token}/${encodeURIComponent(entryFile)}`,
    mediaKind: detectPaneMediaKind(entryFile),
    sourcePath: absRealPath,
    createdAt: Date.now(),
  }
  state.htmlPanes = [...state.htmlPanes, pane]
  state.htmlPaneFocusId = pane.id
  state.htmlPanesSeq += 1
  return { pane, existed: false }
}

/** 从会话状态中关闭一个或全部 HTML 窗格。 / Close one or all HTML panes in session state. */
export function closeHtmlPanesInState(state: WebgisState, id?: string): number {
  if (!id) {
    const count = state.htmlPanes.length
    for (const p of state.htmlPanes) revokeTokenByUrl(p.url)
    state.htmlPanes = []
    state.htmlPaneFocusId = null
    if (count > 0) state.htmlPanesSeq += 1
    return count
  }
  const target = state.htmlPanes.find((p) => p.id === id)
  if (!target) return 0
  revokeTokenByUrl(target.url)
  state.htmlPanes = state.htmlPanes.filter((p) => p.id !== id)
  if (state.htmlPaneFocusId === id) {
    state.htmlPaneFocusId = state.htmlPanes[state.htmlPanes.length - 1]?.id ?? null
  }
  state.htmlPanesSeq += 1
  return 1
}

/** HTTP POST /webgis/html-pane/open：客户端拖入/选择工作区 HTML 文件后注册为分屏窗格。 / HTTP POST /webgis/html-pane/open: register a workspace HTML/media file dragged or selected by client as a split-pane view. */
export const handleHtmlPaneOpen: RouteHandler = (req, res, _url, _pathname, sessionId, state, api) => {
  return void (async () => {
    try {
      const raw = await readBody(req, 32 * 1024)
      const data = JSON.parse(raw) as { path?: unknown; title?: unknown; clientCwd?: unknown }
      const inputPath = typeof data.path === 'string' ? data.path.trim() : ''
      if (!inputPath) return void jsonError(res, 400, '缺少 HTML 文件路径 path')
      const title = typeof data.title === 'string' ? data.title.trim() : undefined
      const clientCwd = typeof data.clientCwd === 'string' ? data.clientCwd.trim() : undefined
      const resolved = await resolveHtmlFilePath(api.ctx, inputPath, sessionId, clientCwd)
      const { pane, existed } = await openHtmlPaneInState(state, sessionId, resolved, title)
      api.bumpActivateGis(sessionId)
      json(res, {
        ok: true,
        pane,
        existed,
        panes: state.htmlPanes,
        focusId: state.htmlPaneFocusId,
        seq: state.htmlPanesSeq,
        message: existed ? `已定位分屏视图：${pane.title}` : `已在分屏视图打开：${pane.title}`,
      })
    } catch (err) {
      jsonError(res, 400, err instanceof Error ? err.message : '打开 HTML 窗格失败')
    }
  })()
}

/** HTTP POST /webgis/html-pane/close：关闭单个或全部服务端注册的 HTML 窗格。 / HTTP POST /webgis/html-pane/close: close one or all server-registered HTML panes. */
export const handleHtmlPaneClose: RouteHandler = (req, res, _url, _pathname, _sessionId, state) => {
  return void (async () => {
    try {
      const raw = await readBody(req, 8 * 1024)
      const data = JSON.parse(raw || '{}') as { id?: unknown; clearAll?: unknown }
      const id = data.clearAll === true ? undefined : (typeof data.id === 'string' && data.id.trim() ? data.id.trim() : undefined)
      const removed = closeHtmlPanesInState(state, id)
      json(res, {
        ok: true,
        removed,
        panes: state.htmlPanes,
        focusId: state.htmlPaneFocusId,
        seq: state.htmlPanesSeq,
      })
    } catch (err) {
      jsonError(res, 400, err instanceof Error ? err.message : '关闭 HTML 窗格失败')
    }
  })()
}

/** 校验并读取令牌目录内的静态文件（带符号链接逃逸防护）。 / Validate and resolve a static file inside a token's root directory (with symlink escape protection). */
export async function resolveTokenStaticFile(
  rootDir: string,
  rawRelPath: string,
): Promise<{ absPath: string; size: number } | null> {
  if (!rawRelPath || rawRelPath.includes('\0')) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(rawRelPath)
  } catch {
    return null
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null
  const segments = decoded.split('/').filter(Boolean)
  if (segments.length === 0 || segments.some((s) => s === '.' || s === '..')) return null
  const candidate = resolvePath(rootDir, ...segments)
  if (candidate !== rootDir && !candidate.startsWith(rootDir + sep)) return null
  try {
    const realRoot = await realpath(rootDir)
    const realTarget = await realpath(candidate)
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) return null
    const st = await stat(realTarget)
    if (!st.isFile() || st.size > MAX_STATIC_FILE_BYTES) return null
    return { absPath: realTarget, size: st.size }
  } catch {
    return null
  }
}

/**
 * HTTP GET/HEAD/OPTIONS /webgis/html-pane/<token>/<relPath...>
 * 为沙箱 iframe 提供受限只读静态资源服务（支持相对路径 JS/CSS/GeoJSON）。
 * Serve restricted read-only static assets for sandboxed iframes (supports relative JS/CSS/GeoJSON).
 */
export const handleHtmlPaneAsset: RouteHandler = async (req, res, _url, pathname) => {
  const method = (req.method ?? 'GET').toUpperCase()
  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, HEAD, OPTIONS',
      'access-control-allow-headers': '*',
      'cache-control': 'no-store',
    })
    return void res.end()
  }
  if (method !== 'GET' && method !== 'HEAD') {
    return void jsonError(res, 405, 'method not allowed')
  }
  const m = /^\/webgis\/html-pane\/([a-f0-9]{16,64})\/(.+)$/.exec(pathname)
  if (!m?.[1] || !m[2]) return void notFound(res, 'invalid html pane path')
  const rec = htmlTokens.get(m[1])
  if (!rec) return void notFound(res, 'html pane token expired or unknown')
  const fileInfo = await resolveTokenStaticFile(rec.rootDir, m[2])
  if (!fileInfo) return void notFound(res, 'html pane asset not found')

  const headers: Record<string, string> = {
    'content-type': mimeForFile(fileInfo.absPath),
    'content-length': String(fileInfo.size),
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'x-content-type-options': 'nosniff',
  }
  if (method === 'HEAD') {
    res.writeHead(200, headers)
    return void res.end()
  }
  const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : ''
  const rangeMatch = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim())
  if (rangeMatch && fileInfo.size > 0) {
    const start = rangeMatch[1] ? Number(rangeMatch[1]) : 0
    const end = rangeMatch[2] ? Math.min(fileInfo.size - 1, Number(rangeMatch[2])) : fileInfo.size - 1
    if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start <= end && end < fileInfo.size) {
      res.writeHead(206, {
        ...headers,
        'content-range': `bytes ${start}-${end}/${fileInfo.size}`,
        'content-length': String(end - start + 1),
      })
      createReadStream(fileInfo.absPath, { start, end }).pipe(res)
      return
    }
  }
  try {
    if (fileInfo.size > 8 * 1024 * 1024) {
      res.writeHead(200, headers)
      createReadStream(fileInfo.absPath).pipe(res)
      return
    }
    const buf = await readFile(fileInfo.absPath)
    res.writeHead(200, { ...headers, 'content-length': String(buf.byteLength) })
    res.end(buf)
  } catch {
    notFound(res, 'failed to read html pane asset')
  }
}

/** 注册 AI 工具：允许 Agent 生成可视化 HTML 后一键在地图右侧/底部分屏打开或关闭。 / Register AI tools allowing the Agent to open or close generated visualization HTML pages in right/bottom map split panes. */
export function registerHtmlPaneTools(
  ctx: Context,
  deps: {
    stateFor: (sessionId: string | undefined) => WebgisState
    bumpActivateGis: (sessionId?: string) => void
  },
): void {
  ctx.tools.register(defineTool({
    name: 'webgis_open_html_pane',
    description:
      '将本地或当前工作区生成的可视化 HTML 页面（如 Deck.gl / ECharts / MapLibre / Plotly 交互报告）一键在地图分屏视图（iframe panes，默认停靠右侧）中打开。'
      + '支持自动展开地图窗口、加载同目录相对路径的 .json/.geojson/.js/.css 资产。当你在工作区生成了可交互 HTML 图表或专题页面并希望用户直接在地图旁对照查看时调用。',
    parameters: {
      path: {
        type: 'string',
        required: true,
        description: 'HTML 文件路径（当前工作区相对路径或宿主机绝对路径，须以 .html 或 .htm 结尾）',
      },
      title: {
        type: 'string',
        description: '分屏子窗格显示标题（可选，缺省使用文件名）',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          paneId: { type: 'string' },
          title: { type: 'string' },
          totalPanes: { type: 'integer' },
          message: { type: 'string' },
        },
      },
      render: (_a, v) => text(JSON.stringify(v)),
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const sessionId = exec.agent?.id
      try {
        const resolved = await resolveHtmlFilePath(ctx, args.path, sessionId)
        const st = deps.stateFor(sessionId)
        const { pane, existed } = await openHtmlPaneInState(st, sessionId, resolved, args.title)
        deps.bumpActivateGis(sessionId)
        return {
          ok: true,
          paneId: pane.id,
          title: pane.title,
          totalPanes: st.htmlPanes.length,
          message: existed
            ? `已在地图分屏中定位到已有视图「${pane.title}」（共 ${st.htmlPanes.length} 个分屏）`
            : `已在地图分屏中打开「${pane.title}」（共 ${st.htmlPanes.length} 个分屏，用户可在分屏右上角切换右侧/底部停靠及同屏显示 1~3 个）`,
        }
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : '打开 HTML 分屏失败',
        }
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'webgis_close_html_pane',
    description: '关闭地图分屏视图（iframe panes）中的指定 HTML 窗格，或不传 paneId 时清空全部 HTML 分屏。',
    parameters: {
      paneId: { type: 'string', description: '要关闭的窗格 id（不传则关闭全部 HTML 分屏）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          removed: { type: 'integer' },
          remaining: { type: 'integer' },
          message: { type: 'string' },
        },
      },
      render: (_a, v) => text(JSON.stringify(v)),
    },
    isConcurrencySafe: () => false,
    execute(args, exec) {
      const st = deps.stateFor(exec.agent?.id)
      const id = typeof args.paneId === 'string' && args.paneId.trim() ? args.paneId.trim() : undefined
      const removed = closeHtmlPanesInState(st, id)
      return Promise.resolve({
        ok: true,
        removed,
        remaining: st.htmlPanes.length,
        message: removed > 0 ? `已关闭 ${removed} 个 HTML 分屏（剩余 ${st.htmlPanes.length} 个）` : '当前没有可关闭的 HTML 分屏',
      } as unknown as { ok: boolean; removed: number; remaining: number; message: string })
    },
  }))
}
