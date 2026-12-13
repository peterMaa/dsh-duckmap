/**
 * 基础底图方案（纯逻辑，零 Node 内置依赖，host 与 client 共用）。
 * Basemap scheme management (pure logic, zero Node built-in dependencies, shared by host and client).
 *
 * 规则： / Rules:
 * - 默认方案（id='default'）：固定为 3 个矢量 + 3 个影像（与 BASE_MAPS 完全一致），只读不可修改/删除，可复制为新方案； / Default scheme (id='default'): fixed 3 vector + 3 imagery basemaps (matching BASE_MAPS), read-only, clonable;
 * - 用户方案：可增、删、改、拖动组合「在线地图服务」，每个方案内服务数量严格限制 1～10 个； / User schemes: CRUD & reorderable combinations of 1–10 online map services;
 * - 方案内第 1 项 = 新打开 DuckMap 时的默认底图； / First service in a scheme = default basemap when opening DuckMap;
 * - 确认启用某个方案（activeSchemeId）后，之后新打开的 DuckMap 的底图组合同步为该方案配置。 / Activating a scheme (activeSchemeId) syncs the basemap switcher for newly opened DuckMap views.
 */
import { BASE_MAPS, type BaseMapDef } from './basemaps.js'
import {
  BUILTIN_MAP_SERVICES,
  catalogServiceToBaseMapDef,
  type CatalogMapService,
} from './map-services-catalog.js'

export const DEFAULT_SCHEME_ID = 'default'
export const DEFAULT_SCHEME_NAME = '默认方案'
export const MIN_SCHEME_SERVICES = 1
export const MAX_SCHEME_SERVICES = 10

/** 默认方案服务 ID 顺序（3 矢量 + 3 影像，与 BASE_MAPS 一致）。 / Service ID order of the default scheme (3 vector + 3 imagery, matching BASE_MAPS). */
export const DEFAULT_SCHEME_SERVICE_IDS: readonly string[] = BASE_MAPS.map((m) => m.id)

export interface BasemapScheme {
  id: string
  name: string
  /** 方案内有序地图服务 ID（1～10 个），第 1 项为默认底图。 / Ordered map service IDs (1–10 items); the first item is the default basemap. */
  serviceIds: string[]
  readonly?: boolean
  updatedAt?: number
}

export interface BasemapSchemesState {
  activeSchemeId: string
  schemes: BasemapScheme[]
}

export function defaultBasemapScheme(): BasemapScheme {
  return {
    id: DEFAULT_SCHEME_ID,
    name: DEFAULT_SCHEME_NAME,
    serviceIds: [...DEFAULT_SCHEME_SERVICE_IDS],
    readonly: true,
  }
}

export function emptyBasemapSchemesState(): BasemapSchemesState {
  return {
    activeSchemeId: DEFAULT_SCHEME_ID,
    schemes: [defaultBasemapScheme()],
  }
}

export function nextSchemeId(): string {
  return `scheme_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
}

/** 校验并归一化一个用户方案输入（拒绝修改默认方案、强制 1~10 个去重服务 ID）。 / Validate and normalize a user basemap scheme input (rejects default scheme edits, enforces 1–10 deduplicated service IDs). */
export function validateBasemapSchemeInput(
  input: unknown,
  validServiceIds?: ReadonlySet<string>,
): { ok: true; scheme: BasemapScheme } | { ok: false; message: string } {
  const raw = (input ?? {}) as Record<string, unknown>
  const rawId = typeof raw.id === 'string' ? raw.id.trim().slice(0, 80) : ''
  if (rawId === DEFAULT_SCHEME_ID) {
    return { ok: false, message: '默认方案不可修改，请复制为新方案后再编辑' }
  }
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 80) : ''
  if (!name) return { ok: false, message: '方案名称不能为空' }

  const rawIds = Array.isArray(raw.serviceIds) ? raw.serviceIds : []
  const seen = new Set<string>()
  const serviceIds: string[] = []
  for (const item of rawIds) {
    if (typeof item !== 'string') continue
    const sid = item.trim()
    if (!sid || seen.has(sid)) continue
    if (validServiceIds && !validServiceIds.has(sid)) continue
    seen.add(sid)
    serviceIds.push(sid)
  }

  if (serviceIds.length < MIN_SCHEME_SERVICES) {
    return { ok: false, message: `方案至少需要包含 ${MIN_SCHEME_SERVICES} 个地图服务` }
  }
  if (serviceIds.length > MAX_SCHEME_SERVICES) {
    return { ok: false, message: `每个方案最多只能组合 ${MAX_SCHEME_SERVICES} 个地图服务` }
  }

  return {
    ok: true,
    scheme: {
      id: rawId || nextSchemeId(),
      name,
      serviceIds,
      readonly: false,
      updatedAt: Date.now(),
    },
  }
}

/** 解析磁盘 JSON 为合法的方案状态（始终保证默认方案在首位且只读）。 / Parse persisted JSON into a valid schemes state (always keeps the read-only default scheme first). */
export function parseBasemapSchemes(raw: string): BasemapSchemesState {
  const base = defaultBasemapScheme()
  try {
    const parsed = JSON.parse(raw) as { activeSchemeId?: unknown; schemes?: unknown }
    const list = Array.isArray(parsed?.schemes) ? parsed.schemes : []
    const userSchemes: BasemapScheme[] = []
    const seen = new Set<string>([DEFAULT_SCHEME_ID])
    for (const item of list) {
      const v = validateBasemapSchemeInput(item)
      if (!v.ok || seen.has(v.scheme.id)) continue
      seen.add(v.scheme.id)
      const updatedAt = typeof (item as { updatedAt?: unknown })?.updatedAt === 'number'
        ? (item as { updatedAt: number }).updatedAt
        : v.scheme.updatedAt
      userSchemes.push({ ...v.scheme, updatedAt })
    }
    const schemes = [base, ...userSchemes]
    const activeRaw = typeof parsed?.activeSchemeId === 'string' ? parsed.activeSchemeId.trim() : DEFAULT_SCHEME_ID
    const activeSchemeId = schemes.some((s) => s.id === activeRaw) ? activeRaw : DEFAULT_SCHEME_ID
    return { activeSchemeId, schemes }
  } catch {
    return emptyBasemapSchemesState()
  }
}

export function upsertBasemapScheme(state: BasemapSchemesState, scheme: BasemapScheme): BasemapSchemesState {
  if (scheme.id === DEFAULT_SCHEME_ID) return state
  const existing = state.schemes.filter((s) => s.id !== DEFAULT_SCHEME_ID)
  const idx = existing.findIndex((s) => s.id === scheme.id)
  const nextUsers = existing.slice()
  if (idx < 0) nextUsers.push({ ...scheme, readonly: false })
  else nextUsers[idx] = { ...scheme, readonly: false }
  return {
    activeSchemeId: state.activeSchemeId,
    schemes: [defaultBasemapScheme(), ...nextUsers],
  }
}

export function removeBasemapScheme(state: BasemapSchemesState, id: string): BasemapSchemesState {
  if (!id || id === DEFAULT_SCHEME_ID) return state
  const nextSchemes = state.schemes.filter((s) => s.id === DEFAULT_SCHEME_ID || s.id !== id)
  const activeSchemeId = state.activeSchemeId === id ? DEFAULT_SCHEME_ID : state.activeSchemeId
  return { activeSchemeId, schemes: nextSchemes }
}

export function setActiveBasemapScheme(state: BasemapSchemesState, id: string): BasemapSchemesState {
  if (!state.schemes.some((s) => s.id === id)) return state
  return { ...state, activeSchemeId: id }
}

/**
 * 将当前激活方案解析为按顺序排列的 `BaseMapDef[]`，供新打开的 DuckMap 使用。
 * 若用户自定义方案引用的自定义服务全部被删除，则自动兜底回默认方案（BASE_MAPS）。
 * Resolve the active scheme into an ordered `BaseMapDef[]` for newly opened DuckMap instances,
 * falling back to the default scheme (`BASE_MAPS`) if all referenced custom services were deleted.
 */
export function resolveActiveSchemeBaseMaps(
  state: BasemapSchemesState,
  catalog: CatalogMapService[],
): { schemeId: string; schemeName: string; maps: BaseMapDef[] } {
  const active = state.schemes.find((s) => s.id === state.activeSchemeId) ?? defaultBasemapScheme()
  const byId = new Map<string, CatalogMapService>()
  for (const s of BUILTIN_MAP_SERVICES) byId.set(s.id, s)
  for (const s of catalog) byId.set(s.id, s)

  const maps: BaseMapDef[] = []
  for (const sid of active.serviceIds) {
    const svc = byId.get(sid)
    if (!svc) continue
    maps.push(catalogServiceToBaseMapDef(svc))
  }
  if (maps.length === 0) {
    return {
      schemeId: DEFAULT_SCHEME_ID,
      schemeName: DEFAULT_SCHEME_NAME,
      maps: [...BASE_MAPS],
    }
  }
  return {
    schemeId: active.id,
    schemeName: active.name,
    maps,
  }
}
