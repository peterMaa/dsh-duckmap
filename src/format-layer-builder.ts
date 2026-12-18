/**
 * 统一格式加载结果 → GisLayer 构造器（routes / AI 工具 / 工程重连共用）。
 * Builds a GisLayer from a unified-format load result (shared by routes, AI tools and project reconnect).
 */
import { makeResultLayer, makeTileLayer, type GisLayer } from './geo-processing.js'
import { attachTileLayerRef } from './tiles/archive-manager.js'
import type { LoadedLayerResult } from './formats/registry.js'

export interface BuildFormatLayerOptions {
  id: string
  result: LoadedLayerResult
  /** 图层来源（'import' / 'dataset' 等）。 / Layer source ('import' / 'dataset' etc.). */
  source: string
  /** 本地来源路径（仅本地文件；上传临时文件不传）。 / Local source path (local files only; omit for uploads). */
  sourcePath?: string
  color?: string
  rev?: number
  visible?: boolean
}

export function buildLayerFromLoadResult(opts: BuildFormatLayerOptions): GisLayer {
  const r = opts.result
  if (r.kind === 'tile') {
    const tile = opts.sourcePath ? { ...r.tile, sourcePath: opts.sourcePath } : r.tile
    const layer = makeTileLayer({
      id: opts.id,
      name: r.displayName,
      tile,
      ...(r.sourceGroup ? { sourceGroup: r.sourceGroup } : {}),
      ...(opts.rev !== undefined ? { rev: opts.rev } : {}),
      ...(opts.visible !== undefined ? { visible: opts.visible } : {}),
    })
    // 引用计数：同归档多图层共享令牌时防止单层删除吊销仍在使用的令牌 / Refcount: prevent releasing a token still used by another layer
    attachTileLayerRef(tile.token, layer.id)
    return layer
  }
  const d = r.data
  const layer = makeResultLayer({
    id: opts.id,
    name: r.displayName,
    geojson: d.geojson,
    source: opts.source,
    ...(opts.color ? { color: opts.color } : {}),
    ...(opts.rev !== undefined ? { rev: opts.rev } : {}),
    ...(d.duckTable ? { duckTable: d.duckTable } : {}),
    ...(d.duckGeom ? { duckGeom: d.duckGeom } : {}),
    totalCount: d.totalCount,
    ...(d.families ? { families: d.families } : {}),
    ...(d.fullBbox ? { fullBbox: d.fullBbox } : {}),
    materialized: d.materialized,
  })
  if (opts.sourcePath) layer.sourcePath = opts.sourcePath
  if (r.sourceGroup) layer.sourceGroup = r.sourceGroup
  return layer
}
