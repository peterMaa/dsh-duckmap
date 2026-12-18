/**
 * 图层卷帘对比纯逻辑：可对比图层过滤、左右分组与「点 > 线 > 面」叠加排序、滑块比例钳制。
 * Pure compare logic: eligibility filter, left/right grouping, point > line > polygon stacking order, slider clamping.
 */
import { DECK_MODES } from './map-render-spec.js'
import type { LayerSummary } from './gis-types.js'

export type CompareSide = 'left' | 'right'

/** 是否可作为 P0 普通矢量/栅格对比图层（排除 deck 特效/大数据与 3D Tiles）。 / Whether a layer can join P0 vector/raster comparison. */
export function isCompareEligibleLayer(layer: LayerSummary): boolean {
  const mode: string = layer.mode
  if (mode === 'tile3d' || mode === 'tile') return false
  if (DECK_MODES.has(layer.mode)) return false
  if (layer.renderer === 'deck') return false
  if (mode === 'raster') return Boolean(layer.raster?.url)
  return true
}

/**
 * 同侧叠加顺序 rank（数值越大越靠上）：栅格 0 < 面 1 < 线 2 < 点 3。
 * 蜂窝按面渲染归入面；混合几何按最高优先级几何类型归类。
 * Stacking rank (higher = on top): raster 0 < polygon 1 < line 2 < point 3.
 */
export function compareLayerRank(layer: LayerSummary): number {
  if (layer.mode === 'raster') return 0
  if (layer.mode === 'hex') return 1
  const types = layer.geometryTypes ?? []
  if (types.some((t) => t.includes('Point'))) return 3
  if (types.some((t) => t.includes('LineString'))) return 2
  return 1
}

/** 按 id 列表取出某侧摘要并按「栅格→面→线→点」自下而上排序（同 rank 保持原图层列表顺序）。 / Filter side layers and sort bottom-to-top. */
export function compareSummaries(layers: readonly LayerSummary[], ids: readonly string[]): LayerSummary[] {
  const idSet = new Set(ids)
  const eligible = layers
    .map((layer, index) => ({ layer, index }))
    .filter(({ layer }) => idSet.has(layer.id) && isCompareEligibleLayer(layer))
  eligible.sort((a, b) => {
    const rankDiff = compareLayerRank(a.layer) - compareLayerRank(b.layer)
    return rankDiff !== 0 ? rankDiff : a.index - b.index
  })
  return eligible.map(({ layer }) => layer)
}

/** 钳制拉动条百分比到 0–100；非有限值回退 50。 / Clamp slider percentage to 0-100 (invalid -> 50). */
export function clampComparePct(pct: number): number {
  if (!Number.isFinite(pct)) return 50
  return Math.max(0, Math.min(100, pct))
}

/** 清理已删除/不再支持/不存在的对比图层 id。 / Remove ids that no longer exist or are no longer eligible. */
export function pruneCompareIds(layers: readonly LayerSummary[], ids: readonly string[]): string[] {
  const eligible = new Set(layers.filter(isCompareEligibleLayer).map((l) => l.id))
  return ids.filter((id) => eligible.has(id))
}
