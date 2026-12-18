/**
 * 矢量瓦片默认样式种子（host 侧纯函数，可单测）：确定性 10 色板 + 按 id 稳定散列取色，
 * 并把颜色写入 sublayer.color，保证图层面板/图例/重开工程颜色稳定。
 * Host-side vector-tile default style seed (pure functions, unit-testable): a deterministic 10-color palette
 * with stable hash-based color per sublayer id, written into sublayer.color so layer panel / legend / reopened projects stay consistent.
 */
import type { VectorTileGeometryKind, VectorTileSublayer } from './tiles/types.js'

/** 与 RESULT_COLORS 风格协调的 10 色循环色板（固定顺序）。 / Deterministic 10-color palette harmonized with RESULT_COLORS. */
export const TILE_PALETTE = [
  '#3b82f6', '#f97316', '#22c55e', '#eab308', '#8b5cf6',
  '#06b6d4', '#ec4899', '#84cc16', '#ef4444', '#14b8a6',
] as const

/** FNV-1a 32-bit 稳定散列。 / FNV-1a 32-bit stable hash. */
export function hashSublayerId(id: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

/** 按 id 稳定取色（同一 id 永远同色，不受子层顺序变化影响）。 / Stable color for an id (same id always gets the same color regardless of sublayer order). */
export function colorForSublayerId(id: string, palette: readonly string[] = TILE_PALETTE): string {
  if (!id) return palette[0] ?? '#3b82f6'
  return palette[hashSublayerId(id) % palette.length] ?? '#3b82f6'
}

/** 由 MVT 几何类型集合推导 sublayer geometryType。 / Derive a sublayer geometryType from observed MVT geometry kinds. */
export function combineGeometryKinds(kinds: Iterable<VectorTileGeometryKind>): VectorTileGeometryKind {
  const set = new Set<VectorTileGeometryKind>()
  for (const k of kinds) {
    if (k === 'mixed') return 'mixed'
    if (k === 'point' || k === 'line' || k === 'polygon') set.add(k)
  }
  if (set.size === 0) return 'unknown'
  if (set.size === 1) return [...set][0]!
  return 'mixed'
}

/** 把确定性色板颜色写入每个 sublayer（保留调用方已显式指定的颜色）。 / Assign deterministic palette colors to sublayers (preserving explicit colors). */
export function assignSublayerColors(sublayers: VectorTileSublayer[]): VectorTileSublayer[] {
  return sublayers.map((s) => ({
    ...s,
    color: s.color && /^#[0-9a-fA-F]{6}$/.test(s.color) ? s.color : colorForSublayerId(s.id),
  }))
}

/** MVT 数字类型（1/2/3）→ 几何类型名。 / MVT numeric type (1/2/3) -> geometry kind. */
export function mvtTypeToKind(type: number): VectorTileGeometryKind {
  if (type === 1) return 'point'
  if (type === 2) return 'line'
  if (type === 3) return 'polygon'
  return 'unknown'
}
