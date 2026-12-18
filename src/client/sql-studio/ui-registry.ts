/**
 * SQL Studio Open Core 前端 UI 扩展槽注册表：`window.__dshWebgisAsync.sqlStudioUi`。
 * Pro 插件 chunk 可注册 `{ id, slot, component }` 组件，由 SQL Studio 在对应槽位渲染；
 * OSS 内核不依赖任何 Pro 实现。
 * SQL Studio Open Core front-end UI extension registry. Pro plugin chunks can register
 * `{ id, slot, component }` entries rendered in matching slots; OSS never depends on Pro code.
 */
import type { ComponentType } from 'react'

export interface SqlStudioUiComponentProps {
  sessionId?: string
  capabilities: string[]
}

export interface SqlStudioUiEntry {
  id: string
  slot: 'editorToolbar' | 'resultTabs' | 'catalogSections' | 'statusBar' | (string & {})
  title?: string
  requiredCapability?: string
  component: ComponentType<SqlStudioUiComponentProps>
}

interface StudioUiRegistry {
  _m: Map<string, SqlStudioUiEntry>
  register: (entry: SqlStudioUiEntry) => () => void
  get: (id: string) => SqlStudioUiEntry | undefined
  list: (slot?: string) => SqlStudioUiEntry[]
}

const GLOBAL_KEY = '__dshWebgisAsync'

function registry(): StudioUiRegistry {
  const g = globalThis as unknown as Record<string, { sqlStudioUi?: StudioUiRegistry } | undefined>
  const root = g[GLOBAL_KEY] ?? (g[GLOBAL_KEY] = {})
  if (root.sqlStudioUi) return root.sqlStudioUi
  const entries = new Map<string, SqlStudioUiEntry>()
  const reg: StudioUiRegistry = {
    _m: entries,
    register(entry) {
      if (!entry || typeof entry.id !== 'string' || !entry.id.trim()) throw new Error('SQL Studio UI 扩展需要非空 id')
      if (!entry.component || (typeof entry.component !== 'function' && typeof entry.component !== 'object')) {
        throw new Error('SQL Studio UI 扩展需要 React 组件')
      }
      entries.set(entry.id, entry)
      return () => {
        if (entries.get(entry.id) === entry) entries.delete(entry.id)
      }
    },
    get: (id) => entries.get(id),
    list: (slot) => [...entries.values()].filter((e) => !slot || e.slot === slot),
  }
  root.sqlStudioUi = reg
  return reg
}

export function registerSqlStudioUi(entry: SqlStudioUiEntry): () => void {
  return registry().register(entry)
}

export function registerSqlStudioUiComponent(
  id: string,
  slot: SqlStudioUiEntry['slot'],
  component: ComponentType<SqlStudioUiComponentProps>,
  opts: { title?: string; requiredCapability?: string } = {},
): () => void {
  return registry().register({ id, slot, component, ...opts })
}

export function getSqlStudioUi(id: string): SqlStudioUiEntry | undefined {
  return registry().get(id)
}

export function listSqlStudioUi(slot: string, capabilities: string[]): SqlStudioUiEntry[] {
  const caps = new Set(capabilities)
  return registry().list(slot).filter((e) => !e.requiredCapability || caps.has(e.requiredCapability))
}

export function sqlStudioUiRegistry(): StudioUiRegistry {
  return registry()
}
