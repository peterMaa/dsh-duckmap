/**
 * 本地离线瓦片图层的 MapLibre 样式纯函数（无 DOM 依赖，可单测）：
 * 栅格源/层 + 矢量瓦片按子图层几何类型生成 fill/line/circle/symbol 层；
 * 颜色确定性、透明度相乘、显隐与 zoomRange 叠加、特殊字符子层 id 唯一 slug。
 *
 * Pure MapLibre style builders for local offline tile layers (no DOM; unit-testable):
 * raster source/layer plus per-sublayer fill/line/circle/symbol layers for vector tiles,
 * deterministic colors, multiplied opacity, visibility + zoomRange, and unique slugs for arbitrary sublayer ids.
 */
import type { TileLayerSpec, VectorTileGeometryKind, VectorTileSublayer } from './gis-types.js'
import { colorForSublayerId } from '../tile-style.js'

export interface TileLayerRenderOptions {
  layerId: string
  /** 图层整体透明度（summary.opacity，缺省回退 tile.opacity ?? 1）。 / Overall layer opacity (summary.opacity; falls back to tile.opacity ?? 1). */
  layerOpacity?: number
  /** 图层显隐（false -> layout.visibility = 'none'）。 / Layer visibility (false -> layout.visibility = 'none'). */
  visible?: boolean
  /** 图层可见范围。 / Layer zoom range. */
  zoomRange?: { min?: number; max?: number }
  /** 底图 style 是否配置了 glyphs（无 glyphs 时不生成 symbol 层）。 / Whether the basemap style has glyphs (symbol layers are only generated when true). */
  hasGlyphs?: boolean
}

export interface TileSourceSpec {
  type: 'raster' | 'vector'
  tiles: string[]
  tileSize?: number
  minzoom: number
  maxzoom: number
  bounds?: [number, number, number, number]
  scheme: 'xyz'
}

export interface TileMapLayerSpec {
  id: string
  type: 'raster' | 'fill' | 'line' | 'circle' | 'symbol'
  source: string
  'source-layer'?: string
  layout?: Record<string, unknown>
  paint?: Record<string, unknown>
  minzoom?: number
  maxzoom?: number
}

function clampOpacity(v: number | undefined): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 1
  return Math.max(0.05, Math.min(1, v))
}

function fnv1a(str: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

/** 子层 id 的安全 slug：仅 [a-z0-9_]+ 并拼接短哈希，保证特殊字符/大小写折叠碰撞时仍唯一。 / Safe slug for a sublayer id: [a-z0-9_]+ plus short hash, unique even for special chars/case collisions. */
export function safeSublayerSlug(id: string): string {
  const cleaned = String(id ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32) || 'layer'
  return `${cleaned}_${fnv1a(String(id ?? '')).toString(36).slice(0, 6)}`
}

export function tileSourceId(layerId: string): string {
  return `gis-${layerId}-tile-src`
}

export function tileRasterLayerId(layerId: string): string {
  return `gis-${layerId}-tile-raster`
}

export function vectorTileLayerId(layerId: string, sublayerId: string, kind: 'fill' | 'line' | 'circle' | 'symbol'): string {
  return `gis-${layerId}-vt-${safeSublayerSlug(sublayerId)}-${kind}`
}

/** 解析 MapLibre 渲染层 id 中的图层 id 与子层标识（点击拾取用）。 / Parse layer id from a MapLibre vector-tile layer id (for picking). */
export function parseVectorTileLayerId(renderLayerId: string): { layerId: string; slug: string; kind: string } | null {
  const m = /^gis-(.+)-vt-([^-]+(?:-[^-]+)*)-(fill|line|circle|symbol)$/.exec(renderLayerId)
  if (!m) return null
  const slug = m[2]!
  const kind = m[3]!
  // slug 本身可能含连字符（清洗后的 id 或哈希），故从末尾切掉 kind 与 slug 不能唯一还原；仅需 layerId。 / slug may contain hyphens; only layerId is reliable here.
  return { layerId: m[1]!, slug, kind }
}

/** 颜色压暗（#rgb/#rrggbb）。 / Darken a hex color. */
export function darkenColor(hex: string, amount = 0.25): string {
  const raw = String(hex ?? '').trim()
  const m = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(raw)
  if (!m) return raw || '#1d4ed8'
  let h = m[1]!
  if (h.length === 3) h = h.split('').map((c) => c + c).join('')
  const a = Math.max(0, Math.min(1, amount))
  const ch = (i: number): string => {
    const v = parseInt(h.slice(i, i + 2), 16)
    return Math.round(v * (1 - a)).toString(16).padStart(2, '0')
  }
  return `#${ch(0)}${ch(2)}${ch(4)}`
}

function boundsOf(spec: TileLayerSpec): [number, number, number, number] | undefined {
  const b = spec.bounds
  if (!Array.isArray(b) || b.length !== 4 || !b.every((n) => typeof n === 'number' && Number.isFinite(n))) return undefined
  return [b[0]!, b[1]!, b[2]!, b[3]!]
}

export function buildTileSource(spec: TileLayerSpec): TileSourceSpec {
  const bounds = boundsOf(spec)
  if (spec.tileKind === 'vector') {
    return {
      type: 'vector',
      tiles: [spec.urlTemplate],
      minzoom: spec.minzoom ?? 0,
      maxzoom: spec.maxzoom ?? 22,
      ...(bounds ? { bounds } : {}),
      scheme: 'xyz',
    }
  }
  return {
    type: 'raster',
    tiles: [spec.urlTemplate],
    tileSize: spec.tileSize || 256,
    minzoom: spec.minzoom ?? 0,
    maxzoom: spec.maxzoom ?? 22,
    ...(bounds ? { bounds } : {}),
    scheme: 'xyz',
  }
}

export function buildRasterTileLayer(spec: TileLayerSpec, opts: TileLayerRenderOptions): TileMapLayerSpec {
  const opacity = clampOpacity((opts.layerOpacity ?? spec.opacity ?? 1))
  return {
    id: tileRasterLayerId(opts.layerId),
    type: 'raster',
    source: tileSourceId(opts.layerId),
    layout: { visibility: opts.visible === false ? 'none' : 'visible' },
    paint: {
      'raster-opacity': opacity,
      'raster-fade-duration': 0,
    },
    ...(opts.zoomRange?.min !== undefined ? { minzoom: opts.zoomRange.min } : {}),
    ...(opts.zoomRange?.max !== undefined ? { maxzoom: opts.zoomRange.max } : {}),
  }
}

const LABEL_FIELDS = ['name', 'name:zh', 'title'] as const

function sublayerHasLabelField(sl: VectorTileSublayer): boolean {
  if (!Array.isArray(sl.fields)) return false
  return LABEL_FIELDS.some((f) => sl.fields!.includes(f))
}

function kindsForGeometry(geometry: VectorTileGeometryKind | undefined): Array<'fill' | 'line' | 'circle'> {
  switch (geometry) {
    case 'polygon': return ['fill', 'line']
    case 'line': return ['line']
    case 'point': return ['circle']
    default: return ['circle', 'line', 'fill']
  }
}

/**
 * 为矢量瓦片生成全部可见子层的 MapLibre 层规格。
 * 同一 sublayer 顺序稳定；颜色取 sublayer.color 或确定性色板；透明度 = layerOpacity × sublayer.opacity。
 */
export function buildVectorTileLayers(spec: TileLayerSpec, opts: TileLayerRenderOptions): TileMapLayerSpec[] {
  const out: TileMapLayerSpec[] = []
  const baseOpacity = clampOpacity(opts.layerOpacity ?? spec.opacity ?? 1)
  const visibility = opts.visible === false ? 'none' : 'visible'
  const zoomRange = opts.zoomRange
  const srcId = tileSourceId(opts.layerId)
  const zoomProps = (sl?: VectorTileSublayer): { minzoom?: number; maxzoom?: number } => {
    const min = zoomRange?.min ?? sl?.minzoom
    const max = zoomRange?.max ?? sl?.maxzoom
    return {
      ...(min !== undefined && min !== null ? { minzoom: min } : {}),
      ...(max !== undefined && max !== null ? { maxzoom: max } : {}),
    }
  }
  for (const sl of spec.sublayers ?? []) {
    if (sl.visible === false) continue
    const color = sl.color && /^#[0-9a-fA-F]{3,8}$/.test(sl.color) ? sl.color : colorForSublayerId(sl.id)
    const opacity = baseOpacity * clampOpacity(sl.opacity ?? 1)
    const kinds = kindsForGeometry(sl.geometryType)
    for (const kind of kinds) {
      const id = vectorTileLayerId(opts.layerId, sl.id, kind)
      const base = {
        id,
        source: srcId,
        'source-layer': sl.id,
        layout: { visibility },
        ...zoomProps(sl),
      }
      if (kind === 'fill') {
        out.push({
          ...base,
          type: 'fill',
          paint: {
            'fill-color': color,
            'fill-opacity': 0.35 * opacity,
            'fill-outline-color': darkenColor(color, 0.25),
          },
        })
      } else if (kind === 'line') {
        const isPolygonOutline = sl.geometryType === 'polygon'
        out.push({
          ...base,
          type: 'line',
          paint: {
            'line-color': isPolygonOutline ? darkenColor(color, 0.25) : color,
            'line-opacity': opacity,
            'line-width': ['interpolate', ['linear'], ['zoom'], 8, isPolygonOutline ? 0.4 : 0.8, 14, isPolygonOutline ? 1.2 : 2.2],
          },
        })
      } else {
        out.push({
          ...base,
          type: 'circle',
          paint: {
            'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 2, 14, 5],
            'circle-color': color,
            'circle-stroke-width': 1,
            'circle-stroke-color': '#ffffff',
            'circle-opacity': opacity,
            'circle-stroke-opacity': opacity,
          },
        })
      }
    }
    if (opts.hasGlyphs && sublayerHasLabelField(sl)) {
      out.push({
        id: vectorTileLayerId(opts.layerId, sl.id, 'symbol'),
        type: 'symbol',
        source: srcId,
        'source-layer': sl.id,
        layout: {
          visibility,
          'text-field': ['coalesce', ['get', 'name'], ['get', 'name:zh'], ['get', 'title'], ''],
          'text-size': 11,
          'text-offset': [0, 0.6],
          'text-anchor': 'top',
        },
        paint: {
          'text-color': darkenColor(color, 0.35),
          'text-halo-color': '#ffffff',
          'text-halo-width': 1,
        },
        ...zoomProps(sl),
      })
    }
  }
  return out
}

/** 一次性生成瓦片图层的 source 与全部 MapLibre 层规格。 / Build the tile source + all MapLibre layer specs at once. */
export function buildTileMapSpec(
  spec: TileLayerSpec,
  opts: TileLayerRenderOptions,
): { sourceId: string; source: TileSourceSpec; layers: TileMapLayerSpec[] } {
  const sourceId = tileSourceId(opts.layerId)
  const source = buildTileSource(spec)
  if (spec.tileKind === 'vector') {
    return { sourceId, source, layers: buildVectorTileLayers(spec, opts) }
  }
  return { sourceId, source, layers: [buildRasterTileLayer(spec, opts)] }
}
