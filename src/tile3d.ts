/**
 * 3D Tiles 图层服务：
 * - 支持 4 类数据源：公开 HTTP(S) `tileset.json`、本地工作区 `tileset.json` 目录、Cesium Ion Asset、Google Photorealistic 3D Tiles；
 * - 本地目录经 128-bit 随机令牌签发只读静态路由 `/webgis/tiles3d/<token>/*`（realpath 防逃逸，支持 .b3dm/.pnts/.i3dm/.cmpt/.subtree/.glb/.gltf/.ktx2）；
 * - 注册 AI 工具 `webgis_add_3d_tiles` 与客户端路由 `POST /webgis/tile3d/add`。
 */
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, resolve as resolvePath } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { json, jsonError, notFound, readBody } from './http-utils.js'
import { resolveSessionWorkDir } from './host-workdir.js'
import { resolveTokenStaticFile } from './html-panes.js'
import { appendLayer, type GisLayer, type Tile3DSpec } from './geo-processing.js'
import type { Tile3DConfig } from './tile3d-config.js'
import type { WebgisState } from './session-state.js'
import type { RouteHandler } from './route-shared.js'
import { text } from './wait-utils.js'

const GOOGLE_3DTILES_ROOT_URL = 'https://tile.googleapis.com/v1/3dtiles/root.json'

interface RegisteredTile3DToken {
  token: string
  sessionKey: string
  rootDir: string
  entryFile: string
}

const tile3dTokens = new Map<string, RegisteredTile3DToken>()
let tile3dSeq = 0

const TILE3D_MIME: Record<string, string> = {
  '.json': 'application/json; charset=utf-8',
  '.b3dm': 'application/octet-stream',
  '.pnts': 'application/octet-stream',
  '.i3dm': 'application/octet-stream',
  '.cmpt': 'application/octet-stream',
  '.subtree': 'application/octet-stream',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.ktx2': 'image/ktx2',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.wasm': 'application/wasm',
}

function mimeForTile3D(filePath: string): string {
  return TILE3D_MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
}

/** 释放指定会话关联的全部本地 3D Tiles 静态令牌。 */
export function revokeTile3dTokensForSession(sessionId: string): void {
  for (const [token, rec] of tile3dTokens.entries()) {
    if (rec.sessionKey === sessionId) tile3dTokens.delete(token)
  }
}

/** 释放单个图层关联的本地 3D Tiles 令牌（删除/清空图层时调用）。 */
export function revokeTile3dTokenForLayer(layer: GisLayer): void {
  const url = layer.tile3d?.url
  if (!url) return
  const m = /^\/webgis\/tiles3d\/([a-f0-9]{16,64})\//.exec(url)
  if (m?.[1]) tile3dTokens.delete(m[1])
}

/** 判断解析后的 JSON 对象是否是 3D Tiles `tileset.json`（规范强制含 `asset.version` 与 `root`）。 */
export function isTileset3DJson(obj: unknown): boolean {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false
  const rec = obj as Record<string, unknown>
  const asset = rec.asset as Record<string, unknown> | undefined
  const root = rec.root as Record<string, unknown> | undefined
  return Boolean(
    asset && typeof asset === 'object' && typeof asset.version === 'string'
    && root && typeof root === 'object' && root.boundingVolume && typeof root.boundingVolume === 'object',
  )
}

/** 解析本地 tileset.json 路径（支持传目录或直接传 tileset.json 路径）。 */
export async function resolveLocalTilesetPath(
  ctx: Context,
  rawPath: string,
  sessionId: string | undefined,
  clientCwd?: string,
): Promise<string> {
  const cleaned = decodeURIComponent(rawPath.trim().replace(/^file:\/\//i, '').replace(/^@/, ''))
  if (!cleaned) throw new Error('本地 3D Tiles 路径为空')

  const candidates: string[] = []
  if (isAbsolute(cleaned) || /^[a-zA-Z]:[\\/]/.test(cleaned)) {
    candidates.push(cleaned)
  } else {
    const workDir = await resolveSessionWorkDir(ctx, sessionId, clientCwd)
    if (workDir) candidates.push(resolvePath(workDir, cleaned))
    if (clientCwd && isAbsolute(clientCwd)) candidates.push(resolvePath(clientCwd, cleaned))
    candidates.push(resolvePath(process.cwd(), cleaned))
  }

  for (const cand of candidates) {
    if (!existsSync(cand)) continue
    const real = await realpath(cand)
    const st = await stat(real)
    if (st.isDirectory()) {
      const inner = resolvePath(real, 'tileset.json')
      if (existsSync(inner)) return realpath(inner)
      throw new Error(`目录下未找到 tileset.json：${real}`)
    }
    if (st.isFile()) return real
  }
  throw new Error(`找不到本地 3D Tiles 文件或目录：${cleaned}`)
}

export interface AddTile3DInput {
  provider: 'url' | 'local' | 'cesium-ion' | 'google'
  url?: string
  path?: string
  ionAssetId?: number
  name?: string
  pointSize?: number
  opacity?: number
  zOffset?: number
  clientCwd?: string
}

/** 在指定会话状态中注册一个 Tile3DLayer 图层。 */
export async function addTile3DLayerToState(
  ctx: Context,
  state: WebgisState,
  sessionId: string | undefined,
  input: AddTile3DInput,
  keys: Tile3DConfig,
): Promise<GisLayer> {
  const provider = input.provider
  const pointSize = Number.isFinite(input.pointSize) ? Math.max(0.5, Math.min(24, Number(input.pointSize))) : 2
  const opacity = Number.isFinite(input.opacity) ? Math.max(0.05, Math.min(1, Number(input.opacity))) : 1
  const zOffset = Number.isFinite(input.zOffset) ? Math.max(-5000, Math.min(5000, Number(input.zOffset))) : 0

  let spec: Tile3DSpec
  let defaultName: string

  if (provider === 'url') {
    const u = (input.url ?? '').trim()
    if (!/^https?:\/\//i.test(u)) {
      throw new Error('公开 3D Tiles 地址须以 http:// 或 https:// 开头（通常指向 tileset.json）')
    }
    spec = { provider: 'url', url: u, pointSize, opacity, zOffset }
    try {
      const parsed = new URL(u)
      const segs = parsed.pathname.split('/').filter(Boolean)
      defaultName = segs.length >= 2 ? `${segs[segs.length - 2]} 3D Tiles` : `${parsed.hostname} 3D Tiles`
    } catch {
      defaultName = '3D Tiles'
    }
  } else if (provider === 'local') {
    const rawPath = (input.path ?? input.url ?? '').trim()
    if (!rawPath) throw new Error('请提供本地 tileset.json 文件或目录路径')
    const absPath = await resolveLocalTilesetPath(ctx, rawPath, sessionId, input.clientCwd)
    const token = randomBytes(16).toString('hex')
    const rootDir = dirname(absPath)
    const entryFile = basename(absPath)
    const sessionKey = sessionId && sessionId.trim() ? sessionId : 'anon'
    tile3dTokens.set(token, { token, sessionKey, rootDir, entryFile })
    spec = {
      provider: 'local',
      url: `/webgis/tiles3d/${token}/${encodeURIComponent(entryFile)}`,
      sourcePath: absPath,
      pointSize,
      opacity,
      zOffset,
    }
    defaultName = `${basename(rootDir)} (3D Tiles)`
  } else if (provider === 'cesium-ion') {
    const assetId = Number(input.ionAssetId)
    if (!Number.isInteger(assetId) || assetId <= 0) {
      throw new Error('请提供有效的 Cesium Ion Asset ID（正整数，例如 75343 / 96188 / 2275207）')
    }
    if (!keys.cesiumIonToken) {
      throw new Error('尚未配置 Cesium Ion Access Token，请先在「设置 → 插件 → DuckMap 插件配置 → 3D Tiles 密钥」中填写')
    }
    spec = {
      provider: 'cesium-ion',
      url: `https://assets.ion.cesium.com/${assetId}/tileset.json`,
      ionAssetId: assetId,
      pointSize,
      opacity,
      zOffset,
    }
    defaultName = `Cesium Ion #${assetId}`
  } else if (provider === 'google') {
    if (!keys.googleMapsApiKey) {
      throw new Error('尚未配置 Google Maps API Key，请先在「设置 → 插件 → DuckMap 插件配置 → 3D Tiles 密钥」中填写')
    }
    spec = {
      provider: 'google',
      url: GOOGLE_3DTILES_ROOT_URL,
      pointSize,
      opacity,
      zOffset,
    }
    defaultName = 'Google 3D Tiles'
  } else {
    throw new Error(`不支持的 3D Tiles 数据源类型：${String(provider)}`)
  }

  const id = `tile3d_${++tile3dSeq}`
  const name = (input.name?.trim() || defaultName).slice(0, 120)
  const layer: GisLayer = {
    id,
    name,
    geojson: { type: 'FeatureCollection', features: [] },
    featureCount: 0,
    bbox: null,
    visible: true,
    color: '#38bdf8',
    rev: 1,
    source: `tile3d:${provider}`,
    geometryTypes: ['3DTiles'],
    cluster: false,
    mode: 'tile3d',
    materialized: true,
    renderer: 'deck',
    dataFormat: 'geojson',
    tile3d: spec,
  }
  state.layers = appendLayer(state.layers, layer)
  return layer
}

/** HTTP POST /webgis/tile3d/add：客户端添加 3D Tiles 图层。 */
export const handleTile3DAdd: RouteHandler = (req, res, _url, _pathname, sessionId, state, api) => {
  return void (async () => {
    try {
      const raw = await readBody(req, 32 * 1024)
      const data = JSON.parse(raw) as Record<string, unknown>
      const provider = data.provider
      if (provider !== 'url' && provider !== 'local' && provider !== 'cesium-ion' && provider !== 'google') {
        return void jsonError(res, 400, 'provider 须为 url / local / cesium-ion / google')
      }
      const layer = await addTile3DLayerToState(
        api.ctx,
        state,
        sessionId,
        {
          provider,
          url: typeof data.url === 'string' ? data.url : undefined,
          path: typeof data.path === 'string' ? data.path : undefined,
          ionAssetId: typeof data.ionAssetId === 'number' ? data.ionAssetId : Number(data.ionAssetId),
          name: typeof data.name === 'string' ? data.name : undefined,
          pointSize: typeof data.pointSize === 'number' ? data.pointSize : undefined,
          opacity: typeof data.opacity === 'number' ? data.opacity : undefined,
          zOffset: typeof data.zOffset === 'number' ? data.zOffset : undefined,
          clientCwd: typeof data.clientCwd === 'string' ? data.clientCwd : undefined,
        },
        api.effectiveTile3D(),
      )
      api.bumpActivateGis(sessionId)
      json(res, {
        ok: true,
        layerId: layer.id,
        name: layer.name,
        message: `已加载 3D Tiles 图层：${layer.name}`,
      })
    } catch (err) {
      jsonError(res, 400, err instanceof Error ? err.message : '加载 3D Tiles 失败')
    }
  })()
}

/** HTTP GET/HEAD/OPTIONS /webgis/tiles3d/<token>/<relPath...>：本地 3D Tiles 静态文件只读服务。 */
export const handleTile3DAsset: RouteHandler = async (req, res, _url, pathname) => {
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
  const m = /^\/webgis\/tiles3d\/([a-f0-9]{16,64})\/(.+)$/.exec(pathname)
  if (!m?.[1] || !m[2]) return void notFound(res, 'invalid tiles3d path')
  const rec = tile3dTokens.get(m[1])
  if (!rec) return void notFound(res, 'tiles3d token expired or unknown')
  const fileInfo = await resolveTokenStaticFile(rec.rootDir, m[2])
  if (!fileInfo) return void notFound(res, 'tiles3d asset not found')

  const headers: Record<string, string> = {
    'content-type': mimeForTile3D(fileInfo.absPath),
    'content-length': String(fileInfo.size),
    'cache-control': 'no-cache',
    'access-control-allow-origin': '*',
    'x-content-type-options': 'nosniff',
  }
  if (method === 'HEAD') {
    res.writeHead(200, headers)
    return void res.end()
  }
  try {
    const buf = await readFile(fileInfo.absPath)
    res.writeHead(200, { ...headers, 'content-length': String(buf.byteLength) })
    res.end(buf)
  } catch {
    notFound(res, 'failed to read tiles3d asset')
  }
}

/** 注册 AI 工具：加载 3D Tiles（建筑白模 / 倾斜摄影 / LiDAR 点云 / Cesium Ion / Google Photorealistic 3D Tiles）。 */
export function registerTile3DTools(
  ctx: Context,
  deps: {
    stateFor: (sessionId: string | undefined) => WebgisState
    effectiveTile3D: () => Tile3DConfig
    bumpActivateGis: (sessionId?: string) => void
  },
): void {
  ctx.tools.register(defineTool({
    name: 'webgis_add_3d_tiles',
    description:
      '向地图加载 OGC 3D Tiles（建筑白模 b3dm / 倾斜摄影 / LiDAR 点云 pnts / Cesium Ion / Google Photorealistic 3D Tiles），'
      + '使用 Deck.gl 原生 Tile3DLayer 渲染，加载后自动飞向模型范围并切换至三维俯仰视角。'
      + '注意：3D Tiles 原生使用 WGS-84 坐标系，建议配合 OSM / Esri / 天地图等 WGS-84 底图使用。',
    parameters: {
      sourceType: {
        type: 'string',
        required: true,
        enum: ['url', 'local', 'cesium-ion', 'google'],
        description: '数据源类型：url=公开 HTTP(S) tileset.json；local=本地工作区 tileset.json 文件或目录；cesium-ion=Cesium Ion 资产；google=Google 实景 3D Tiles',
      },
      url: {
        type: 'string',
        description: '公开 3D Tiles 的 tileset.json URL（sourceType=url 时必填）',
      },
      path: {
        type: 'string',
        description: '本地 tileset.json 文件路径或其所在目录（sourceType=local 时必填）',
      },
      ionAssetId: {
        type: 'integer',
        description: 'Cesium Ion Asset ID（sourceType=cesium-ion 时必填，例如 75343、96188、2275207）',
      },
      name: {
        type: 'string',
        description: '图层显示名称（可选）',
      },
      pointSize: {
        type: 'number',
        description: '点云点径（像素，0.5~24，默认 2，仅 pnts 点云瓦片生效）',
      },
      opacity: {
        type: 'number',
        description: '不透明度（0.05~1，默认 1）',
      },
      zOffset: {
        type: 'number',
        description: '垂直高度偏移（米，-5000~5000，默认 0，用于贴地高程校正）',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          layerId: { type: 'string' },
          name: { type: 'string' },
          message: { type: 'string' },
        },
      },
      render: (_a, v) => text(JSON.stringify(v)),
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const sessionId = exec.agent?.id
      try {
        const st = deps.stateFor(sessionId)
        const layer = await addTile3DLayerToState(
          ctx,
          st,
          sessionId,
          {
            provider: args.sourceType as AddTile3DInput['provider'],
            url: args.url,
            path: args.path,
            ionAssetId: args.ionAssetId,
            name: args.name,
            pointSize: args.pointSize,
            opacity: args.opacity,
            zOffset: args.zOffset,
          },
          deps.effectiveTile3D(),
        )
        deps.bumpActivateGis(sessionId)
        return {
          ok: true,
          layerId: layer.id,
          name: layer.name,
          message: `已添加 3D Tiles 图层「${layer.name}」（id=${layer.id}），客户端将按需加载 Tile3D 渲染引擎并自动定位到三维视角。`,
        }
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : '加载 3D Tiles 失败',
        }
      }
    },
  }))
}
