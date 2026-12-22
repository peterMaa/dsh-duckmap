/**
 * 设置卡配置路由：vision-config / postgis-config / postgis-action（GUI 卡片读写）。
 * 拆分自 src/index.ts 的 HTTP 路由大 handler；行为零变化。
 * 密码不落盘：文件只存凭据引用 passwordRef，真实值存 DSH 凭据存储/环境变量（api.ctx.credentials）。
 * Settings card config routes: vision-config / postgis-config / postgis-action (read/write for GUI settings cards).
 * Extracted from src/index.ts monolithic HTTP route handler with zero behavior changes.
 * Passwords never touch disk: config files store only credential reference passwordRef, while real secrets live in DSH credential store or env vars (api.ctx.credentials).
 */
import { writeFile } from 'node:fs/promises'
import { json, jsonError, readBody } from './http-utils.js'
import { configKey, DEFAULT_CLUSTER, type PostgisClusterConfig, type PostgisConfig } from './postgis.js'
import { AMAP_KEY_REF, amapView, type AmapConfig } from './amap-config.js'
import { TIANDITU_KEY_REF, tiandituView, type TiandituConfig } from './tianditu-config.js'
import { CARTO_KEY_REF, cartoView, type CartoConfig } from './carto-config.js'
import {
  CESIUM_ION_TOKEN_REF,
  GOOGLE_3DTILES_KEY_REF,
  tile3dView,
  type Tile3DConfig,
} from './tile3d-config.js'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { RouteApi, RouteHandler } from './route-shared.js'

export const handleVisionConfigGet: RouteHandler = (_req, res, _url, _pathname, _sessionId, _state, api) => {
  // 读视觉模型配置（GUI 卡片用；优先 GUI 值，其次插件配置） / Read vision model config (for GUI card; GUI value takes precedence over plugin config)
  const vc = api.visionCfg.get()
  json(res, {
    provider: vc?.provider ?? api.config.vision?.provider ?? '',
    model: vc?.model ?? api.config.vision?.model ?? '',
    baseURL: vc?.baseURL ?? api.config.vision?.baseURL ?? '',
    apiKeyEnv: vc?.apiKeyEnv ?? api.config.vision?.apiKeyEnv ?? '',
  })
}

export const handleVisionConfigPost: RouteHandler = (req, res, _url, _pathname, _sessionId, _state, api) => {
  // 写视觉模型配置（GUI 卡片保存）：校验并持久化。 / Write vision model config (saved from GUI card): validate and persist.
  // 未提供的可选字段（baseURL/apiKeyEnv）保留旧值——GUI 卡片只发 provider/model， / Unspecified optional fields (baseURL/apiKeyEnv) preserve existing values—GUI card only submits provider/model
  // 不会覆盖手动在配置文件里设的直连端点。 / so manually configured direct endpoints in the file are not overwritten.
  return void (async () => {
    try {
      const raw = await readBody(req, 16 * 1024)
      const data = JSON.parse(raw) as Record<string, unknown>
      const provider = typeof data.provider === 'string' ? data.provider.trim() : ''
      const model = typeof data.model === 'string' ? data.model.trim() : ''
      const baseURL = typeof data.baseURL === 'string' ? data.baseURL.trim() : ''
      const apiKeyEnv = typeof data.apiKeyEnv === 'string' ? data.apiKeyEnv.trim() : ''
      if (provider.length > 200 || model.length > 200 || apiKeyEnv.length > 200 || baseURL.length > 500) {
        return jsonError(res, 400, '字段过长')
      }
      const cur = api.visionCfg.get()
      if (!provider && !model) {
        api.visionCfg.set(null)
      } else {
        api.visionCfg.set({
          provider,
          model,
          baseURL: baseURL !== '' ? baseURL : cur?.baseURL,
          apiKeyEnv: apiKeyEnv !== '' ? apiKeyEnv : cur?.apiKeyEnv,
        })
      }
      await writeFile(api.visionFile, JSON.stringify(api.visionCfg.get() ?? {}), 'utf8').catch((err: unknown) => {
        api.ctx.logger.warn('[webgis] 视觉模型配置持久化失败: %s', err instanceof Error ? err.message : String(err))
      })
      json(res, { ok: true, provider, model })
    } catch (err) {
      jsonError(res, 400, err instanceof Error ? err.message : '请求体无效')
    }
  })()
}

export const handleAmapConfigGet: RouteHandler = (_req, res, _url, _pathname, _sessionId, _state, api) => {
  // 高德密钥不回显明文：仅返回「前 4 + **** + 后 4」掩码与是否已配置。 / Do not echo plaintext AMap key: return only masked "first 4 + **** + last 4" and configured flag.
  json(res, amapView(api.effectiveAmap()))
}

export const handleAmapConfigPost: RouteHandler = (req, res, _url, _pathname, _sessionId, _state, api) => {
  // 保存或清除高德开放平台 Web 服务 Key；密钥存入 DSH 凭据存储，磁盘仅保留引用。 / Save or clear AMap Open Platform Web Service key; store secret in DSH credential store and keep only reference on disk.
  return void (async () => {
    try {
      const raw = await readBody(req, 16 * 1024)
      const data = JSON.parse(raw) as Record<string, unknown>
      if (data.clear === true) {
        await api.ctx.credentials.set(credentialRef(AMAP_KEY_REF), '').catch(() => {})
        const cleared: AmapConfig = { key: '' }
        api.amapCfg.set(cleared)
        await writeFile(api.amapFile, JSON.stringify({ keyRef: AMAP_KEY_REF }), 'utf8').catch(() => {})
        return void json(res, { ok: true, ...amapView(cleared) })
      }
      const keyInput = typeof data.key === 'string' ? data.key.trim() : ''
      if (keyInput.length > 500) return jsonError(res, 400, '密钥过长')
      const current = api.effectiveAmap()
      let key = current.key
      if (keyInput && !keyInput.includes('****') && keyInput !== amapView(current).keyMask) {
        await api.ctx.credentials.set(credentialRef(AMAP_KEY_REF), keyInput).catch((err: unknown) => {
          api.ctx.logger.warn('[webgis] 高德密钥写入凭据存储失败: %s', err instanceof Error ? err.message : String(err))
        })
        key = keyInput
      }
      const next: AmapConfig = { key }
      api.amapCfg.set(next)
      await writeFile(api.amapFile, JSON.stringify({ keyRef: AMAP_KEY_REF }), 'utf8').catch((err: unknown) => {
        api.ctx.logger.warn('[webgis] 高德配置持久化失败: %s', err instanceof Error ? err.message : String(err))
      })
      json(res, { ok: true, ...amapView(next) })
    } catch (err) {
      jsonError(res, 400, err instanceof Error ? err.message : '请求体无效')
    }
  })()
}

export const handleTiandituConfigGet: RouteHandler = (_req, res, _url, _pathname, _sessionId, _state, api) => {
  // 密钥不回显：只给掩码与是否已设置，让设置页能显示「前 4 + **** + 后 4」。 / Do not echo plaintext key: return only masked value and configured flag ("first 4 + **** + last 4") for settings UI.
  json(res, tiandituView(api.effectiveTianditu()))
}

export const handleTiandituConfigPost: RouteHandler = (req, res, _url, _pathname, _sessionId, _state, api) => {
  // 保存天地图服务选择与密钥。留空或提交当前掩码 = 保留原密钥（避免掩码覆盖真实值）。 / Save Tianditu service toggles and key. Empty input or current mask preserves existing key (prevents overwriting real secret with mask).
  return void (async () => {
    try {
      const raw = await readBody(req, 16 * 1024)
      const data = JSON.parse(raw) as Record<string, unknown>
      const keyInput = typeof data.key === 'string' ? data.key.trim() : ''
      if (keyInput.length > 500) return jsonError(res, 400, '密钥过长')
      const current = api.effectiveTianditu()
      const vector = typeof data.vector === 'boolean' ? data.vector : current.vector
      const imagery = typeof data.imagery === 'boolean' ? data.imagery : current.imagery
      let key = current.key
      // 掩码串本身（或被改动的掩码）一律视为「不修改密钥」，避免把掩码写回凭据。 / Treat masked strings (or edited masks) as "keep existing key" so masked text is never written back as the credential.
      if (keyInput && !keyInput.includes('****') && keyInput !== tiandituView(current).keyMask) {
        await api.ctx.credentials.set(credentialRef(TIANDITU_KEY_REF), keyInput).catch((err: unknown) => {
          api.ctx.logger.warn('[webgis] 天地图密钥写入凭据存储失败: %s', err instanceof Error ? err.message : String(err))
        })
        key = keyInput
      }
      const next: TiandituConfig = { key, vector, imagery }
      api.tiandituCfg.set(next)
      // 落盘只写凭据引用与服务选择，绝不写明文密钥。 / Persist only credential reference and service toggles to disk, never plaintext keys.
      await writeFile(api.tiandituFile, JSON.stringify({ keyRef: TIANDITU_KEY_REF, vector, imagery }), 'utf8').catch((err: unknown) => {
        api.ctx.logger.warn('[webgis] 天地图配置持久化失败: %s', err instanceof Error ? err.message : String(err))
      })
      json(res, { ok: true, ...tiandituView(next) })
    } catch (err) {
      jsonError(res, 400, err instanceof Error ? err.message : '请求体无效')
    }
  })()
}

export const handleCartoConfigGet: RouteHandler = (_req, res, _url, _pathname, _sessionId, _state, api) => {
  json(res, cartoView(api.effectiveCarto()))
}

export const handleCartoConfigPost: RouteHandler = (req, res, _url, _pathname, _sessionId, _state, api) => {
  // 保存或清除 CartoDB API Key；密钥存入凭据存储，磁盘仅保留引用。 / Save or clear CartoDB API key; store secret in credential storage and keep only reference on disk.
  return void (async () => {
    try {
      const raw = await readBody(req, 16 * 1024)
      const data = JSON.parse(raw) as Record<string, unknown>
      if (data.clear === true) {
        await api.ctx.credentials.set(credentialRef(CARTO_KEY_REF), '').catch(() => {})
        const cleared: CartoConfig = { key: '' }
        api.cartoCfg.set(cleared)
        await writeFile(api.cartoFile, JSON.stringify({ keyRef: CARTO_KEY_REF }), 'utf8').catch(() => {})
        return void json(res, { ok: true, ...cartoView(cleared) })
      }
      const keyInput = typeof data.key === 'string' ? data.key.trim() : ''
      if (keyInput.length > 500) return jsonError(res, 400, '密钥过长')
      const current = api.effectiveCarto()
      let key = current.key
      if (keyInput && !keyInput.includes('****') && keyInput !== cartoView(current).keyMask) {
        await api.ctx.credentials.set(credentialRef(CARTO_KEY_REF), keyInput).catch((err: unknown) => {
          api.ctx.logger.warn('[webgis] CartoDB 密钥写入凭据存储失败: %s', err instanceof Error ? err.message : String(err))
        })
        key = keyInput
      }
      const next: CartoConfig = { key }
      api.cartoCfg.set(next)
      await writeFile(api.cartoFile, JSON.stringify({ keyRef: CARTO_KEY_REF }), 'utf8').catch((err: unknown) => {
        api.ctx.logger.warn('[webgis] CartoDB 配置持久化失败: %s', err instanceof Error ? err.message : String(err))
      })
      json(res, { ok: true, ...cartoView(next) })
    } catch (err) {
      jsonError(res, 400, err instanceof Error ? err.message : '请求体无效')
    }
  })()
}

export const handleTile3DConfigGet: RouteHandler = (_req, res, _url, _pathname, _sessionId, _state, api) => {
  json(res, tile3dView(api.effectiveTile3D()))
}

export const handleTile3DConfigPost: RouteHandler = (req, res, _url, _pathname, _sessionId, _state, api) => {
  return void (async () => {
    try {
      const raw = await readBody(req, 16 * 1024)
      const data = JSON.parse(raw) as Record<string, unknown>
      const current = api.effectiveTile3D()
      const currentView = tile3dView(current)

      let cesiumIonToken = current.cesiumIonToken
      if (data.clearCesium === true) {
        await api.ctx.credentials.set(credentialRef(CESIUM_ION_TOKEN_REF), '').catch(() => {})
        cesiumIonToken = ''
      } else if (typeof data.cesiumIonToken === 'string') {
        const inp = data.cesiumIonToken.trim()
        if (inp.length > 2048) return jsonError(res, 400, 'Cesium Ion Token 过长')
        if (inp && !inp.includes('****') && inp !== currentView.cesiumIonTokenMask) {
          await api.ctx.credentials.set(credentialRef(CESIUM_ION_TOKEN_REF), inp).catch((err: unknown) => {
            api.ctx.logger.warn('[webgis] Cesium Ion Token 写入凭据存储失败: %s', err instanceof Error ? err.message : String(err))
          })
          cesiumIonToken = inp
        }
      }

      let googleMapsApiKey = current.googleMapsApiKey
      if (data.clearGoogle === true) {
        await api.ctx.credentials.set(credentialRef(GOOGLE_3DTILES_KEY_REF), '').catch(() => {})
        googleMapsApiKey = ''
      } else if (typeof data.googleMapsApiKey === 'string') {
        const inp = data.googleMapsApiKey.trim()
        if (inp.length > 512) return jsonError(res, 400, 'Google API Key 过长')
        if (inp && !inp.includes('****') && inp !== currentView.googleMapsApiKeyMask) {
          await api.ctx.credentials.set(credentialRef(GOOGLE_3DTILES_KEY_REF), inp).catch((err: unknown) => {
            api.ctx.logger.warn('[webgis] Google 3D Tiles API Key 写入凭据存储失败: %s', err instanceof Error ? err.message : String(err))
          })
          googleMapsApiKey = inp
        }
      }

      const next: Tile3DConfig = { cesiumIonToken, googleMapsApiKey }
      api.tile3dCfg.set(next)
      await writeFile(
        api.tile3dFile,
        JSON.stringify({
          cesiumIonTokenRef: CESIUM_ION_TOKEN_REF,
          googleMapsApiKeyRef: GOOGLE_3DTILES_KEY_REF,
        }),
        'utf8',
      ).catch((err: unknown) => {
        api.ctx.logger.warn('[webgis] 3D Tiles 配置持久化失败: %s', err instanceof Error ? err.message : String(err))
      })
      json(res, { ok: true, ...tile3dView(next) })
    } catch (err) {
      jsonError(res, 400, err instanceof Error ? err.message : '请求体无效')
    }
  })()
}

export const handlePostgisConfigGet: RouteHandler = (_req, res, _url, _pathname, _sessionId, _state, api) => {
  // 读 PostGIS 连接配置（GUI 卡片用；密码不回显，只给是否已设置；阈值给默认值） / Read PostGIS connection config (for GUI card; password not echoed, returns passwordSet boolean and default cluster thresholds)
  const cfg = api.effectivePostgis()
  json(res, {
    host: cfg.host ?? '',
    port: cfg.port ?? 5432,
    database: cfg.database ?? '',
    user: cfg.user ?? '',
    passwordSet: Boolean(cfg.password),
    cluster: {
      askFrom: cfg.cluster?.askFrom ?? DEFAULT_CLUSTER.askFrom,
      autoClusterFrom: cfg.cluster?.autoClusterFrom ?? DEFAULT_CLUSTER.autoClusterFrom,
      maxLoad: cfg.cluster?.maxLoad ?? DEFAULT_CLUSTER.maxLoad,
    },
  })
}

export const handlePostgisConfigPost: RouteHandler = (req, res, _url, _pathname, _sessionId, _state, api) => {
  // 写 PostGIS 连接配置（GUI 卡片保存）：持久化到 GUI 文件；密码留空 = 保留旧密码。 / Write PostGIS connection config (GUI card save): persist to GUI file; empty password preserves existing password.
  return void (async () => {
    try {
      const raw = await readBody(req, 16 * 1024)
      const data = JSON.parse(raw) as Record<string, unknown>
      const host = typeof data.host === 'string' ? data.host.trim() : ''
      const database = typeof data.database === 'string' ? data.database.trim() : ''
      const user = typeof data.user === 'string' ? data.user.trim() : ''
      const password = typeof data.password === 'string' ? data.password.trim() : ''
      const portNum = Number(data.port)
      const port = Number.isInteger(portNum) && portNum > 0 && portNum <= 65535 ? portNum : undefined
      const cluster: PostgisClusterConfig = {}
      for (const key of ['askFrom', 'autoClusterFrom', 'maxLoad'] as const) {
        const n = Number(data[key])
        if (Number.isInteger(n) && n > 0) cluster[key] = n
      }
      if (host.length > 200 || database.length > 200 || user.length > 200 || password.length > 500) {
        return jsonError(res, 400, '字段过长')
      }
      if (!host && !database) return jsonError(res, 400, '至少需要填写 host 与 database')
      const prevKey = configKey(api.effectivePostgis())
      const next: PostgisConfig = { host, database, user, ...(port ? { port } : {}) }
      if (Object.keys(cluster).length > 0) next.cluster = cluster
      const cur = api.postgisCfg.get()
      if (password) {
        // 密码写入 DSH 凭据存储（不落 GUI 配置文件），内存持有解析值用于本次连接。 / Store password in DSH credential store (never in GUI config file), keeping resolved value in memory for active connections.
        await api.ctx.credentials.set(credentialRef(api.postgisPasswordRef), password).catch((err: unknown) => {
          api.ctx.logger.warn('[webgis] PostGIS 密码写入凭据存储失败: %s', err instanceof Error ? err.message : String(err))
        })
        next.password = password
      } else if (cur?.password) {
        next.password = cur.password // 密码留空 = 保留旧密码（内存中） / Empty password = keep existing password (in memory)
      }
      api.postgisCfg.set(next)
      // 落盘：只存凭据引用，绝不写明文密码。 / Disk persistence: store only credential reference, never plaintext password.
      const toFile = { ...next, passwordRef: api.postgisPasswordRef } as Record<string, unknown>
      delete toFile.password
      await writeFile(api.postgisFile, JSON.stringify(toFile), 'utf8').catch((err: unknown) => {
        api.ctx.logger.warn('[webgis] PostGIS 配置持久化失败: %s', err instanceof Error ? err.message : String(err))
      })
      // 连接目标变了 → 库结构缓存作废（避免引用别的库的表） / Connection target changed -> invalidate cached DB schema (avoids referencing tables from another DB)
      if (configKey(api.effectivePostgis()) !== prevKey) await api.db.clearSchema()
      json(res, { ok: true })
    } catch (err) {
      jsonError(res, 400, err instanceof Error ? err.message : '请求体无效')
    }
  })()
}

export const handlePostgisAction: RouteHandler = (req, res, _url, _pathname, _sessionId, _state, api) => {
  // PostGIS 操作：test 测试连接 / scan 重新读取库结构 / clear 清除库结构 / PostGIS actions: test connection / scan (reload DB schema) / clear cached DB schema
  return void (async () => {
    try {
      const raw = await readBody(req, 16 * 1024)
      const data = JSON.parse(raw) as { action?: unknown }
      const action = typeof data.action === 'string' ? data.action : ''
      if (action === 'test') {
        const r = await api.db.test()
        json(res, { ok: r.ok, message: r.message })
      } else if (action === 'scan') {
        const { tables, fromCache } = await api.db.ensureSchema(true)
        json(res, { ok: true, tables: tables.length, fromCache, message: `数据库结构已重新读取：${tables.length} 个表/视图` })
      } else if (action === 'clear') {
        await api.db.clearSchema()
        json(res, { ok: true, message: '数据库结构已清除（下次 AI 查库时会重新扫描）' })
      } else {
        jsonError(res, 400, '未知 action（test / scan / clear）')
      }
    } catch (err) {
      jsonError(res, 400, err instanceof Error ? err.message : '数据库操作失败')
    }
  })()
}
