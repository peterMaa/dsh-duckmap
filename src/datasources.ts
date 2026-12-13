/**
 * 多数据库源模型与校验（纯逻辑，零 Node 内置依赖，host 与 client 共用）。
 *
 * 首批支持：
 * - `postgresql`：PostgreSQL / PostGIS（复用 `pg` 驱动）
 * - `duckdb`：本地 DuckDB 数据库文件（.duckdb / .db，只读模式，复用 `@duckdb/node-api`）
 *
 * Multi-database source model and validation (pure logic, no Node built-ins, shared by host and client).
 *
 * Initially supported:
 * - `postgresql`: PostgreSQL / PostGIS (reuses the `pg` driver)
 * - `duckdb`: local DuckDB database files (.duckdb / .db, read-only, reuses `@duckdb/node-api`)
 */
import type { PostgisClusterConfig } from './postgis.js'

const DEFAULT_DB_CLUSTER = { askFrom: 50000, autoClusterFrom: 100000, maxLoad: 200000 } as const

export type DbSourceType = 'postgresql' | 'duckdb'

export interface DbDataSource {
  id: string
  name: string
  type: DbSourceType
  // PostgreSQL 字段 / PostgreSQL fields
  host?: string
  port?: number
  database?: string
  user?: string
  /** 凭据库中的密码引用键名（绝不落盘明文密码）。 / Key name of the password reference in the credential store (plaintext passwords are never persisted). */
  passwordRef?: string
  // DuckDB 文件字段 / DuckDB file fields
  filePath?: string
  /** 行数加载阈值（直接加载 / 询问 / 自动聚合 / 拒绝）。 / Row-count thresholds for loading (load directly / ask / auto-aggregate / reject). */
  cluster?: PostgisClusterConfig
  updatedAt?: number
}

export interface DbDataSourceView {
  id: string
  name: string
  type: DbSourceType
  isDefault: boolean
  host?: string
  port?: number
  database?: string
  user?: string
  passwordSet?: boolean
  filePath?: string
  cluster: Required<PostgisClusterConfig>
  summary: string
}

export interface DataSourcesStoreData {
  defaultSourceId: string
  sources: DbDataSource[]
}

export interface DbTableSummary {
  schema: string
  name: string
  fullName: string
  kind: 'table' | 'view'
  estimatedRows: number | null
  hasGeometry: boolean
  geometryColumns: Array<{ column: string; type: string; srid: number; hasSpatialIndex?: boolean }>
  coordColumns?: { lon: string; lat: string }
  columns: Array<{ name: string; type: string }>
}

/** 选择表的默认几何列：优先有空间索引的列，否则取第 1 个几何列。 / Pick the default geometry column for a table: prefer a spatially indexed column, otherwise use the first geometry column. */
export function pickDefaultGeometryColumn(
  geometryColumns: DbTableSummary['geometryColumns'],
): DbTableSummary['geometryColumns'][number] | null {
  if (!geometryColumns || geometryColumns.length === 0) return null
  return geometryColumns.find((g) => g.hasSpatialIndex) ?? geometryColumns[0]!
}

export function nextDataSourceId(type: DbSourceType): string {
  const prefix = type === 'duckdb' ? 'duck' : 'pg'
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
}

export function passwordRefForSource(id: string): string {
  if (id === 'pg_default') return 'WEBGIS_POSTGIS_PASSWORD'
  const safe = id.replace(/[^a-zA-Z0-9_]/g, '_').toUpperCase()
  return `WEBGIS_DS_PWD_${safe}`
}

export function emptyDataSourcesStore(): DataSourcesStoreData {
  return { defaultSourceId: '', sources: [] }
}

export function summarizeDataSource(s: DbDataSource): string {
  if (s.type === 'duckdb') return s.filePath || 'DuckDB'
  const host = s.host || 'localhost'
  const port = s.port ?? 5432
  const db = s.database || ''
  return db ? `${host}:${port}/${db}` : `${host}:${port}`
}

export function normalizeCluster(raw: unknown): PostgisClusterConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const rec = raw as Record<string, unknown>
  const out: PostgisClusterConfig = {}
  for (const key of ['askFrom', 'autoClusterFrom', 'maxLoad'] as const) {
    const n = Number(rec[key])
    if (Number.isInteger(n) && n > 0) out[key] = n
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function validateDataSourceInput(
  input: unknown,
): { ok: true; source: DbDataSource; password?: string } | { ok: false; message: string } {
  const raw = (input ?? {}) as Record<string, unknown>
  const typeRaw = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : 'postgresql'
  if (typeRaw !== 'postgresql' && typeRaw !== 'duckdb') {
    return { ok: false, message: '数据库类型仅支持 postgresql 或 duckdb' }
  }
  const type: DbSourceType = typeRaw
  const rawId = typeof raw.id === 'string' ? raw.id.trim().slice(0, 80) : ''
  const id = rawId || nextDataSourceId(type)

  const nameInput = typeof raw.name === 'string' ? raw.name.trim().slice(0, 100) : ''
  const cluster = normalizeCluster(raw.cluster ?? {
    askFrom: raw.askFrom,
    autoClusterFrom: raw.autoClusterFrom,
    maxLoad: raw.maxLoad,
  })

  if (type === 'duckdb') {
    const filePath = typeof raw.filePath === 'string' ? raw.filePath.trim().slice(0, 1000) : ''
    if (!filePath) return { ok: false, message: '请填写 DuckDB 数据库文件路径' }
    const fallbackName = filePath.split(/[\\/]/).pop() || 'DuckDB'
    return {
      ok: true,
      source: {
        id,
        name: nameInput || fallbackName,
        type: 'duckdb',
        filePath,
        ...(cluster ? { cluster } : {}),
        updatedAt: Date.now(),
      },
    }
  }

  const host = typeof raw.host === 'string' ? raw.host.trim().slice(0, 200) : ''
  const database = typeof raw.database === 'string' ? raw.database.trim().slice(0, 200) : ''
  const user = typeof raw.user === 'string' ? raw.user.trim().slice(0, 200) : ''
  const password = typeof raw.password === 'string' ? raw.password.trim().slice(0, 500) : ''
  const portNum = Number(raw.port)
  const port = Number.isInteger(portNum) && portNum > 0 && portNum <= 65535 ? portNum : 5432
  if (!host || !database) {
    return { ok: false, message: 'PostgreSQL 至少需要填写主机地址与数据库名' }
  }
  return {
    ok: true,
    source: {
      id,
      name: nameInput || `${host}/${database}`,
      type: 'postgresql',
      host,
      port,
      database,
      user,
      passwordRef: typeof raw.passwordRef === 'string' && raw.passwordRef.trim()
        ? raw.passwordRef.trim()
        : passwordRefForSource(id),
      ...(cluster ? { cluster } : {}),
      updatedAt: Date.now(),
    },
    ...(password ? { password } : {}),
  }
}

export function parseDataSourcesStore(raw: string): DataSourcesStoreData {
  try {
    const parsed = JSON.parse(raw) as { defaultSourceId?: unknown; sources?: unknown }
    const list = Array.isArray(parsed?.sources) ? parsed.sources : []
    const sources: DbDataSource[] = []
    const seen = new Set<string>()
    for (const item of list) {
      const v = validateDataSourceInput(item)
      if (!v.ok || seen.has(v.source.id)) continue
      seen.add(v.source.id)
      sources.push(v.source)
    }
    const defRaw = typeof parsed?.defaultSourceId === 'string' ? parsed.defaultSourceId.trim() : ''
    const defaultSourceId = sources.some((s) => s.id === defRaw)
      ? defRaw
      : (sources[0]?.id ?? '')
    return { defaultSourceId, sources }
  } catch {
    return emptyDataSourcesStore()
  }
}

export function upsertDataSource(
  store: DataSourcesStoreData,
  src: DbDataSource,
  setDefault = false,
): DataSourcesStoreData {
  const idx = store.sources.findIndex((s) => s.id === src.id)
  const nextSources = store.sources.slice()
  if (idx < 0) nextSources.push(src)
  else nextSources[idx] = src
  const defaultSourceId = setDefault || !store.defaultSourceId
    ? src.id
    : (nextSources.some((s) => s.id === store.defaultSourceId) ? store.defaultSourceId : src.id)
  return { defaultSourceId, sources: nextSources }
}

export function removeDataSource(store: DataSourcesStoreData, id: string): DataSourcesStoreData {
  const nextSources = store.sources.filter((s) => s.id !== id)
  const defaultSourceId = store.defaultSourceId === id
    ? (nextSources[0]?.id ?? '')
    : store.defaultSourceId
  return { defaultSourceId, sources: nextSources }
}

export function setDefaultDataSource(store: DataSourcesStoreData, id: string): DataSourcesStoreData {
  if (!store.sources.some((s) => s.id === id)) return store
  return { ...store, defaultSourceId: id }
}

export function toDataSourceView(
  src: DbDataSource,
  defaultSourceId: string,
  passwordSet: boolean,
): DbDataSourceView {
  return {
    id: src.id,
    name: src.name,
    type: src.type,
    isDefault: src.id === defaultSourceId,
    ...(src.type === 'postgresql'
      ? {
          host: src.host ?? '',
          port: src.port ?? 5432,
          database: src.database ?? '',
          user: src.user ?? '',
          passwordSet,
        }
      : {
          filePath: src.filePath ?? '',
        }),
    cluster: {
      askFrom: src.cluster?.askFrom ?? DEFAULT_DB_CLUSTER.askFrom,
      autoClusterFrom: src.cluster?.autoClusterFrom ?? DEFAULT_DB_CLUSTER.autoClusterFrom,
      maxLoad: src.cluster?.maxLoad ?? DEFAULT_DB_CLUSTER.maxLoad,
    },
    summary: summarizeDataSource(src),
  }
}
