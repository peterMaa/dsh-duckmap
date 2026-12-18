/**
 * 跨 chunk 共享运行时单例（挂在 window.__dshWebgisAsync.runtime）：
 * 每会话查询队列、全局文档事件总线、MapView 地图桥与停靠面板桥。
 * 不依赖编辑器 / React，可被 gis、sqlstudio、dash 三个 chunk 各自打包一份但共享同一全局对象。
 */
import type { GeoJsonObject } from 'geojson'
import type {
  StudioDocDeletedEvent,
  StudioDocExternalChangedEvent,
  StudioDocRenamedEvent,
  StudioDocSavedEvent,
  StudioEventBus,
  StudioOpenDocRequest,
  StudioViewport,
} from './types.js'
import { createStudioQueryQueue, type StudioQueryQueue } from './query-queue.js'

export interface StudioMapBridge {
  highlight(geojson: GeoJsonObject | Record<string, unknown> | null, opts?: { fit?: boolean; source?: string }): void
  fit(geojson: unknown): void
  openStudioDoc(req: StudioOpenDocRequest): void
  getViewport(): StudioViewport | undefined
}

export interface StudioPaneBridge {
  openDashboardPane(filePath: string, opts?: { title?: string; focus?: boolean }): void
  refreshPaneByPath(filePath: string): void
}

export interface StudioRuntime {
  queryQueue: StudioQueryQueue
  bus: StudioEventBus
  mapBridge: StudioMapBridge | null
  paneBridge: StudioPaneBridge | null
}

export const STUDIO_EVENTS = {
  docSaved: 'doc:saved',
  docRenamed: 'doc:renamed',
  docDeleted: 'doc:deleted',
  docExternalChanged: 'doc:externalChanged',
  docOpenRequest: 'doc:openRequest',
  paneFocus: 'pane:focus',
} as const

export interface StudioRuntimeEventMap {
  'doc:saved': StudioDocSavedEvent
  'doc:renamed': StudioDocRenamedEvent
  'doc:deleted': StudioDocDeletedEvent
  'doc:externalChanged': StudioDocExternalChangedEvent
  'doc:openRequest': StudioOpenDocRequest
  'pane:focus': { id: string }
}

export function createStudioEventBus(): StudioEventBus {
  const handlers = new Map<string, Set<(payload: unknown) => void>>()
  return {
    on<T = unknown>(event: string, handler: (payload: T) => void): () => void {
      let set = handlers.get(event)
      if (!set) {
        set = new Set()
        handlers.set(event, set)
      }
      const h = handler as (payload: unknown) => void
      set.add(h)
      return () => {
        set?.delete(h)
      }
    },
    off(event: string, handler: (payload: unknown) => void): void {
      handlers.get(event)?.delete(handler)
    },
    emit<T = unknown>(event: string, payload: T): void {
      const set = handlers.get(event)
      if (!set) return
      for (const h of [...set]) {
        try {
          h(payload)
        } catch {
          // 事件监听器异常不影响其它监听者
        }
      }
    },
  }
}

interface AsyncRegistrySlot {
  _m?: Record<string, unknown>
  _p?: Record<string, unknown>
  _r?: unknown
  runtime?: StudioRuntime
}

function runtimeRegistry(): AsyncRegistrySlot {
  const g = globalThis as unknown as Record<string, AsyncRegistrySlot | undefined>
  const key = '__dshWebgisAsync'
  let reg = g[key]
  if (!reg) {
    reg = { _m: {}, _p: {}, _r: null }
    g[key] = reg
  }
  return reg
}

/** 惰性获取页面级 Studio 运行时（跨 chunk 唯一实例）。 */
export function getStudioRuntime(): StudioRuntime {
  const reg = runtimeRegistry()
  if (!reg.runtime) {
    reg.runtime = {
      queryQueue: createStudioQueryQueue(),
      bus: createStudioEventBus(),
      mapBridge: null,
      paneBridge: null,
    }
  }
  return reg.runtime
}
