/**
 * 统一图层资源释放入口：DuckDB 内存表 DROP + Arrow 缓存清理 + 瓦片令牌/句柄释放 + 3D Tiles 令牌吊销。
 * 全仓所有删除/清空/分组删除/工程替换/会话销毁路径统一调用，避免 SQLite 句柄、令牌或临时目录泄漏。
 *
 * Unified layer-resource release: DROP DuckDB table + clear Arrow cache + release tile token/handle + revoke 3D Tiles token.
 * Every removal/clear/group-delete/project-replace/session-dispose path calls this to avoid leaking handles, tokens or temp dirs.
 */
import type { GisLayer } from './geo-processing.js'
import { arrowCacheDropLayer } from './arrow-cache.js'
import { getDuckDb } from './duckdb.js'
import { releaseTileLayer } from './tiles/archive-manager.js'
import { revokeTile3dTokenForLayer } from './tile3d.js'

/** 释放单个图层的全部外部资源（幂等，可安全重复调用）。 / Release all external resources of a layer (idempotent). */
export function releaseLayerResources(layer: GisLayer | null | undefined): void {
  if (!layer) return
  if (layer.duckTable) void getDuckDb().dropTable(layer.duckTable).catch(() => {})
  if (layer.id) arrowCacheDropLayer(layer.id)
  try { releaseTileLayer(layer) } catch { /* 令牌已失效等：忽略 / ignore stale token */ }
  try { revokeTile3dTokenForLayer(layer) } catch { /* 忽略 / ignore */ }
}

/** 兼容旧名称（dropLayerResources 与统一入口语义一致）。 / Legacy alias matching the unified entry point. */
export const dropLayerResources = releaseLayerResources
