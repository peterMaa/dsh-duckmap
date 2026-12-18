/**
 * MBTiles / PMTiles 元数据归一化小工具（无副作用、可单测）。
 * Small normalization helpers for MBTiles / PMTiles metadata (side-effect free, unit-testable).
 */
import type { TileFormat, TileVectorLayerMeta } from './types.js'

export function parseBounds(raw: string | undefined): [number, number, number, number] | undefined {
  if (!raw) return undefined
  const parts = raw.split(',').map((s) => Number(s.trim()))
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return undefined
  const [w, s, e, n] = parts as [number, number, number, number]
  if (w >= e || s >= n) return undefined
  return [w, s, e, n]
}

export function parseInt0(raw: string | undefined): number | undefined {
  if (raw == null) return undefined
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

export function normalizeFormatName(raw: string | undefined): TileFormat | null {
  if (!raw) return null
  const v = raw.trim().toLowerCase()
  if (v === 'png') return 'png'
  if (v === 'jpg' || v === 'jpeg') return 'jpg'
  if (v === 'webp') return 'webp'
  if (v === 'pbf' || v === 'mvt') return 'pbf'
  return null
}

export function normalizeVectorLayersMeta(raw: unknown): TileVectorLayerMeta[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: TileVectorLayerMeta[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    if (typeof o.id !== 'string' || !o.id) continue
    const fields = Array.isArray(o.fields)
      ? o.fields.map((f) => String(f)).slice(0, 40)
      : undefined
    const minzoom = typeof o.minzoom === 'number' && Number.isFinite(o.minzoom) ? o.minzoom : undefined
    const maxzoom = typeof o.maxzoom === 'number' && Number.isFinite(o.maxzoom) ? o.maxzoom : undefined
    const description = typeof o.description === 'string' && o.description ? o.description : undefined
    const featureCount = typeof o.featureCount === 'number' && Number.isFinite(o.featureCount) ? o.featureCount : undefined
    out.push({
      id: o.id,
      ...(description ? { description } : {}),
      ...(minzoom !== undefined ? { minzoom } : {}),
      ...(maxzoom !== undefined ? { maxzoom } : {}),
      ...(featureCount !== undefined ? { featureCount } : {}),
      ...(fields ? { fields } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

export function mergeFields(a: string[] | undefined, b: string[] | undefined, max = 40): string[] | undefined {
  const set = new Set<string>()
  for (const f of a ?? []) set.add(f)
  for (const f of b ?? []) set.add(f)
  const out = [...set].slice(0, max)
  return out.length > 0 ? out : undefined
}

/** 瓦片格式 → 响应 content-type。 / Tile format -> response content-type. */
export function contentTypeForFormat(format: TileFormat): string {
  switch (format) {
    case 'png': return 'image/png'
    case 'jpg': return 'image/jpeg'
    case 'webp': return 'image/webp'
    case 'pbf': return 'application/x-protobuf'
  }
}

/** 路由扩展名归一为内部格式（jpeg→jpg，mvt→pbf）。 / Normalize route extension to internal format (jpeg->jpg, mvt->pbf). */
export function formatFromExt(ext: string): TileFormat | null {
  const e = ext.toLowerCase()
  if (e === 'png') return 'png'
  if (e === 'jpg' || e === 'jpeg') return 'jpg'
  if (e === 'webp') return 'webp'
  if (e === 'pbf' || e === 'mvt') return 'pbf'
  return null
}
