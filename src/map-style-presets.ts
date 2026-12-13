/**
 * DuckMap「地图样式」预设模板与样式纯逻辑（Host / Client / Node 单测共享）。
 *
 * 严格约束：零 Node 内置依赖、零 DOM 依赖、零 `@deepseek-ai/dsh-*` 运行时导入，
 * 以便直接被 Host 路由、`.rgis` 编解码、Client 渲染管线及独立 `node --test` 导入。
 *
 * DuckMap map-style preset templates and pure style logic (shared by Host / Client / Node tests).
 *
 * Hard constraints: no Node built-in dependencies, no DOM dependencies, no `@deepseek-ai/dsh-*` runtime imports,
 * so this module can be imported directly by Host routes, `.rgis` codecs, the client render pipeline, and standalone `node --test` runs.
 */

export type StylePresetId =
  | 'simple-line'
  | 'colorful-border'
  | 'cyber-neon'
  | 'aurora-ice'
  | 'forest-earth'
  | 'warm-sunset'
  | 'high-contrast'
  | 'royal-prism'

export type LabelSize = 'sm' | 'md' | 'lg'

export interface LayerVisualStyle {
  /** 当前应用的预设模板 id（用户自定义修改填充色/循环色板后置为 'custom'）。 / Active preset template id (set to 'custom' after the user manually edits fill colors or the cycling palette). */
  presetId: StylePresetId | 'custom'
  /** 多要素循环色板（仅 palette 类模板存在；切换为单色填充后为 undefined）。 / Cycling palette for multiple features (present only for palette-based templates; undefined after switching to single-color fill). */
  palette?: string[]
  /** 是否显示边界/外轮廓（默认 true）。 / Whether to draw borders/outlines (default true). */
  showBorder: boolean
  /** 是否显示地名/要素标签（默认 false）。 / Whether to show place/feature labels (default false). */
  showLabels: boolean
  /** 标签字号档位：sm=11px / md=13px / lg=16px（默认 'sm'）。 / Label font size: sm=11px / md=13px / lg=16px (default 'sm'). */
  labelSize: LabelSize
  /** 地名标签字段名（缺省自动探测 name / 名称 / title / 首个文本列）。 / Place-label field name (auto-detects name / 名称 / title / first text column when omitted). */
  labelField?: string
  /** 填充透明度 0..1（默认 0.15）。 / Fill opacity, 0..1 (default 0.15). */
  fillOpacity: number
  /** 描边宽度 px，范围 0..6（默认 1.5）。 / Stroke width in px, range 0..6 (default 1.5). */
  strokeWidth: number
  /** 线条/边界颜色（#rrggbb）。 / Line/border color (#rrggbb). */
  strokeColor: string
  /** 填充颜色（#rrggbb；单色模式生效，修改后覆盖 palette）。 / Fill color (#rrggbb; applies in single-color mode and overrides the palette once changed). */
  fillColor: string
  /** 地名标签颜色（#rrggbb）。 / Place-label color (#rrggbb). */
  labelColor: string
  /** 地名标签光晕颜色（#rrggbb；提升深浅底图可读性）。 / Place-label halo color (#rrggbb; improves readability on light and dark basemaps). */
  labelHaloColor?: string
}

export interface MapStylePreset {
  id: StylePresetId
  nameZh: string
  nameEn: string
  /** 4 个色块预览圆点（用于 2×4 预设卡片）。 / Four swatch preview dots (used by the 2×4 preset cards). */
  swatches: [string, string, string, string]
  fillMode: 'single' | 'palette'
  palette?: string[]
  fillColor: string
  strokeColor: string
  fillOpacity: number
  strokeWidth: number
  labelColor: string
  labelHaloColor: string
}

export const DEFAULT_STYLE_PRESET_ID: StylePresetId = 'simple-line'

/**
 * 八套精选地图样式预设：默认「简单线条」，其余 7 套融合 Mapbox / CARTO 最佳实践，
 * 覆盖浅色底图、深色底图、卫星影像、政区面、生态自然与商业汇报场景。
 *
 * Eight curated map-style presets: "Simple Line" by default, with the other seven combining Mapbox / CARTO best practices
 * for light basemaps, dark basemaps, satellite imagery, administrative polygons, ecology/nature, and business presentations.
 */
export const MAP_STYLE_PRESETS: readonly MapStylePreset[] = [
  {
    id: 'simple-line',
    nameZh: '简单线条',
    nameEn: 'Simple Lines',
    swatches: ['#60a5fa', '#93c5fd', '#bfdbfe', '#3b82f6'],
    fillMode: 'single',
    fillColor: '#60a5fa',
    strokeColor: '#3b82f6',
    fillOpacity: 0.15,
    strokeWidth: 1.5,
    labelColor: '#1e293b',
    labelHaloColor: '#ffffff',
  },
  {
    id: 'colorful-border',
    nameZh: '缤纷边界',
    nameEn: 'Pastel Mosaic',
    swatches: ['#93c5fd', '#86efac', '#fde68a', '#f9a8d4'],
    fillMode: 'palette',
    palette: ['#93c5fd', '#86efac', '#fde68a', '#f9a8d4', '#c4b5fd', '#fdba74'],
    fillColor: '#93c5fd',
    strokeColor: '#3b82f6',
    fillOpacity: 0.28,
    strokeWidth: 1.75,
    labelColor: '#1e293b',
    labelHaloColor: '#ffffff',
  },
  {
    id: 'cyber-neon',
    nameZh: '赛博霓虹',
    nameEn: 'Cyber Neon',
    swatches: ['#f472b6', '#38bdf8', '#fde047', '#c084fc'],
    fillMode: 'palette',
    palette: ['#f472b6', '#38bdf8', '#fde047', '#c084fc', '#34d399'],
    fillColor: '#f472b6',
    strokeColor: '#ec4899',
    fillOpacity: 0.26,
    strokeWidth: 1.75,
    labelColor: '#f8fafc',
    labelHaloColor: '#0f172a',
  },
  {
    id: 'aurora-ice',
    nameZh: '极光冰蓝',
    nameEn: 'Aurora Ice',
    swatches: ['#e0f2fe', '#7dd3fc', '#38bdf8', '#0284c7'],
    fillMode: 'palette',
    palette: ['#e0f2fe', '#bae6fd', '#7dd3fc', '#38bdf8', '#0ea5e9'],
    fillColor: '#38bdf8',
    strokeColor: '#0284c7',
    fillOpacity: 0.32,
    strokeWidth: 1.5,
    labelColor: '#0f172a',
    labelHaloColor: '#ffffff',
  },
  {
    id: 'forest-earth',
    nameZh: '森林大地',
    nameEn: 'Forest Earth',
    swatches: ['#bbf7d0', '#4ade80', '#d9f99d', '#a3a380'],
    fillMode: 'palette',
    palette: ['#bbf7d0', '#86efac', '#4ade80', '#d9f99d', '#a3a380'],
    fillColor: '#4ade80',
    strokeColor: '#15803d',
    fillOpacity: 0.35,
    strokeWidth: 1.5,
    labelColor: '#14532d',
    labelHaloColor: '#ffffff',
  },
  {
    id: 'warm-sunset',
    nameZh: '暖阳热土',
    nameEn: 'Warm Sunset',
    swatches: ['#fef3c7', '#fbbf24', '#f97316', '#dc2626'],
    fillMode: 'palette',
    palette: ['#fef3c7', '#fde68a', '#fbbf24', '#fb923c', '#f97316'],
    fillColor: '#fb923c',
    strokeColor: '#ea580c',
    fillOpacity: 0.32,
    strokeWidth: 1.5,
    labelColor: '#431407',
    labelHaloColor: '#ffffff',
  },
  {
    id: 'high-contrast',
    nameZh: '高对比度',
    nameEn: 'High Contrast',
    swatches: ['#facc15', '#ef4444', '#06b6d4', '#111827'],
    fillMode: 'palette',
    palette: ['#facc15', '#ef4444', '#06b6d4', '#22c55e', '#f97316'],
    fillColor: '#facc15',
    strokeColor: '#facc15',
    fillOpacity: 0.2,
    strokeWidth: 2.25,
    labelColor: '#ffffff',
    labelHaloColor: '#090d16',
  },
  {
    id: 'royal-prism',
    nameZh: '优雅紫韵',
    nameEn: 'Royal Prism',
    swatches: ['#ede9fe', '#c4b5fd', '#8b5cf6', '#6d28d9'],
    fillMode: 'palette',
    palette: ['#ede9fe', '#ddd6fe', '#c4b5fd', '#a78bfa', '#8b5cf6'],
    fillColor: '#8b5cf6',
    strokeColor: '#7c3aed',
    fillOpacity: 0.3,
    strokeWidth: 1.5,
    labelColor: '#2e1065',
    labelHaloColor: '#ffffff',
  },
] as const

const PRESET_MAP = new Map<string, MapStylePreset>(MAP_STYLE_PRESETS.map((p) => [p.id, p]))

export function getStylePreset(id: string | undefined): MapStylePreset | undefined {
  return id ? PRESET_MAP.get(id) : undefined
}

export function isStylePresetId(id: unknown): id is StylePresetId {
  return typeof id === 'string' && PRESET_MAP.has(id)
}

export function labelSizePx(size: LabelSize | undefined): number {
  if (size === 'lg') return 16
  if (size === 'md') return 13
  return 11
}

export function labelSizeFromPx(px: number | undefined): LabelSize {
  if (typeof px !== 'number' || !Number.isFinite(px)) return 'sm'
  if (px >= 15) return 'lg'
  if (px >= 12) return 'md'
  return 'sm'
}

export function normalizeHexColor(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  const m6 = /^#([0-9a-fA-F]{6})/.exec(trimmed)
  if (m6) return `#${m6[1]!.toLowerCase()}`
  const m3 = /^#([0-9a-fA-F]{3})$/.exec(trimmed)
  if (m3) {
    const [r, g, b] = m3[1]!.toLowerCase().split('')
    return `#${r}${r}${g}${g}${b}${b}`
  }
  return fallback
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n))
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

/** 构造默认的「简单线条」视觉样式（可选继承图层既有描边色/填充色/线宽）。 / Build the default "Simple Line" visual style (optionally inheriting the layer's existing stroke color/fill color/width). */
export function defaultVisualStyle(opts?: {
  strokeColor?: string
  fillColor?: string
  strokeWidth?: number
  labelField?: string
}): LayerVisualStyle {
  const base = PRESET_MAP.get(DEFAULT_STYLE_PRESET_ID)!
  const strokeColor = normalizeHexColor(opts?.strokeColor, base.strokeColor)
  const fillColor = normalizeHexColor(opts?.fillColor, opts?.strokeColor ? strokeColor : base.fillColor)
  const strokeWidth = typeof opts?.strokeWidth === 'number' && Number.isFinite(opts.strokeWidth)
    ? round2(clamp(opts.strokeWidth, 0, 6))
    : base.strokeWidth
  return {
    presetId: DEFAULT_STYLE_PRESET_ID,
    showBorder: true,
    showLabels: false,
    labelSize: 'sm',
    ...(opts?.labelField ? { labelField: opts.labelField } : {}),
    fillOpacity: base.fillOpacity,
    strokeWidth,
    strokeColor,
    fillColor,
    labelColor: base.labelColor,
    labelHaloColor: base.labelHaloColor,
  }
}

/** 套用 8 套预设之一，保留当前边界/地名开关及标签字号/字段偏好。 / Apply one of the eight presets while preserving current border/label toggles and label size/field preferences. */
export function applyPresetToStyle(
  presetId: StylePresetId,
  current?: Partial<LayerVisualStyle>,
): LayerVisualStyle {
  const preset = PRESET_MAP.get(presetId) ?? PRESET_MAP.get(DEFAULT_STYLE_PRESET_ID)!
  return {
    presetId: preset.id,
    ...(preset.fillMode === 'palette' && preset.palette ? { palette: [...preset.palette] } : {}),
    showBorder: current?.showBorder ?? true,
    showLabels: current?.showLabels ?? false,
    labelSize: current?.labelSize === 'md' || current?.labelSize === 'lg' ? current.labelSize : 'sm',
    ...(current?.labelField ? { labelField: current.labelField } : {}),
    fillOpacity: preset.fillOpacity,
    strokeWidth: preset.strokeWidth,
    strokeColor: preset.strokeColor,
    fillColor: preset.fillColor,
    labelColor: preset.labelColor,
    labelHaloColor: preset.labelHaloColor,
  }
}

/** 校验并归一化外部输入的 LayerVisualStyle（Host 路由 / `.rgis` 导入共用）。 / Validate and normalize an externally supplied LayerVisualStyle (shared by Host routes and `.rgis` imports). */
export function sanitizeVisualStyle(
  raw: unknown,
  fallback?: Partial<LayerVisualStyle>,
): LayerVisualStyle | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const base = defaultVisualStyle({
    strokeColor: fallback?.strokeColor,
    fillColor: fallback?.fillColor,
    strokeWidth: fallback?.strokeWidth,
    labelField: fallback?.labelField,
  })
  const presetId: StylePresetId | 'custom' = isStylePresetId(r.presetId)
    ? r.presetId
    : r.presetId === 'custom'
      ? 'custom'
      : base.presetId

  let palette: string[] | undefined
  if (Array.isArray(r.palette)) {
    const cleaned = r.palette
      .map((c) => normalizeHexColor(c, ''))
      .filter((c) => c.length === 7)
      .slice(0, 16)
    if (cleaned.length > 0) palette = cleaned
  }

  const labelSize: LabelSize = r.labelSize === 'lg' || r.labelSize === 'md' || r.labelSize === 'sm'
    ? r.labelSize
    : base.labelSize

  const rawOpacity = typeof r.fillOpacity === 'number' && Number.isFinite(r.fillOpacity)
    ? r.fillOpacity
    : base.fillOpacity
  const rawWidth = typeof r.strokeWidth === 'number' && Number.isFinite(r.strokeWidth)
    ? r.strokeWidth
    : base.strokeWidth

  const rawField = typeof r.labelField === 'string' ? r.labelField.trim() : ''
  const labelField = rawField && rawField.length <= 128 && !rawField.startsWith('__')
    ? rawField
    : fallback?.labelField

  const strokeColor = normalizeHexColor(r.strokeColor, base.strokeColor)
  const fillColor = normalizeHexColor(r.fillColor, base.fillColor)
  const labelColor = normalizeHexColor(r.labelColor, base.labelColor)
  const labelHaloColor = normalizeHexColor(
    r.labelHaloColor,
    r.labelHaloColor === undefined ? (getStylePreset(presetId)?.labelHaloColor ?? base.labelHaloColor ?? '#ffffff') : '#ffffff',
  )

  return {
    presetId,
    ...(palette ? { palette } : {}),
    showBorder: typeof r.showBorder === 'boolean' ? r.showBorder : base.showBorder,
    showLabels: typeof r.showLabels === 'boolean' ? r.showLabels : base.showLabels,
    labelSize,
    ...(labelField ? { labelField } : {}),
    fillOpacity: round2(clamp(rawOpacity, 0, 1)),
    strokeWidth: round2(clamp(rawWidth, 0, 6)),
    strokeColor,
    fillColor,
    labelColor,
    labelHaloColor,
  }
}

/** 地名字段优先匹配序（按常见 GIS/行政区划/POI 属性命名排序）。 / Place-name field priority order (sorted by common GIS/administrative-division/POI attribute names). */
const LABEL_FIELD_PRIORITY: readonly RegExp[] = [
  /^(name|名称|地名)$/i,
  /^(name_zh|name_cn|cn_name|中文名|区划名称|行政区名称|政区名称|县名|市名|省名|村名|社区名)$/i,
  /^(title|标题|label|标签|mc|mingcheng|fullname|full_name|short_name|display_name)$/i,
  /(name|名称|地名|标题|label)/i,
  /^(省|市|县|区|镇|乡|街道|province|city|county|district|town)$/i,
]

/** 从候选字段名列表选出最适合作为地名标注的默认字段。 / Pick the default field best suited for place labels from the candidate field names. */
export function pickDefaultLabelField(fields: readonly string[] | undefined): string | undefined {
  if (!fields || fields.length === 0) return undefined
  for (const re of LABEL_FIELD_PRIORITY) {
    const hit = fields.find((f) => re.test(f))
    if (hit) return hit
  }
  return fields[0]
}

/**
 * 从若干要素属性对象中探测可用作地名标注的字段列表（字符串字段排前，其余非空标量字段兜底）。
 * 仅扫描前 `maxSample` 条，忽略内部 `__*` 系统键。
 *
 * Detect fields usable for place labels from feature property objects (string fields first, other non-empty scalar fields as fallback).
 * Only the first `maxSample` features are scanned; internal `__*` system keys are ignored.
 */
export function detectLabelFieldsFromProps(
  propsList: Iterable<Record<string, unknown> | null | undefined>,
  maxSample = 60,
): { fields: string[]; defaultField?: string } {
  const stringKeys = new Set<string>()
  const otherKeys = new Set<string>()
  let count = 0
  for (const props of propsList) {
    if (count >= maxSample) break
    count++
    if (!props || typeof props !== 'object') continue
    for (const [k, v] of Object.entries(props)) {
      if (!k || k.startsWith('__') || v == null) continue
      if (typeof v === 'string') {
        if (v.trim() !== '') stringKeys.add(k)
      } else if (typeof v === 'number' && Number.isFinite(v)) {
        otherKeys.add(k)
      }
    }
  }
  const fields = [...stringKeys, ...[...otherKeys].filter((k) => !stringKeys.has(k))]
  const defaultField = pickDefaultLabelField(fields)
  return defaultField ? { fields, defaultField } : { fields }
}

/** 判断当前样式是否与系统默认（简单线条）一致（用于禁用/启用「恢复默认」按钮）。 / Check whether the current style matches the system default (Simple Line) to enable/disable the "Reset to Default" button. */
export function isDefaultVisualStyle(style: LayerVisualStyle): boolean {
  const def = defaultVisualStyle()
  return (
    style.presetId === def.presetId
    && !style.palette?.length
    && style.showBorder === def.showBorder
    && style.showLabels === def.showLabels
    && style.labelSize === def.labelSize
    && Math.abs(style.fillOpacity - def.fillOpacity) < 0.005
    && Math.abs(style.strokeWidth - def.strokeWidth) < 0.01
    && style.strokeColor.toLowerCase() === def.strokeColor.toLowerCase()
    && style.fillColor.toLowerCase() === def.fillColor.toLowerCase()
    && style.labelColor.toLowerCase() === def.labelColor.toLowerCase()
  )
}

// ---- 分级色彩：8 套连续色带（对齐图 1「连续」区块，支持反转与任意级数平滑插值） / Graduated colors: 8 continuous ramps (matching the "Continuous" section in Figure 1; supports reversal and smooth interpolation at any class count) ----

export type ContinuousRampId =
  | 'ylorrd'
  | 'gnbu'
  | 'ylgn'
  | 'purples'
  | 'bluered'
  | 'greys'
  | 'turbo'
  | 'viridis'

export interface ContinuousColorRamp {
  id: ContinuousRampId
  nameZh: string
  nameEn: string
  /** 从低值到高值的连续色标停靠点（#rrggbb）。 / Continuous color stops from low to high values (#rrggbb). */
  stops: readonly string[]
}

export const DEFAULT_CONTINUOUS_RAMP_ID: ContinuousRampId = 'ylorrd'

export const CONTINUOUS_COLOR_RAMPS: readonly ContinuousColorRamp[] = [
  {
    id: 'ylorrd',
    nameZh: '暖黄橙红',
    nameEn: 'YlOrRd',
    stops: ['#fef0d9', '#fdcc8a', '#fc8d59', '#e34a33', '#b30000', '#7f0000'],
  },
  {
    id: 'gnbu',
    nameZh: '青蓝渐变',
    nameEn: 'GnBu',
    stops: ['#e0f3db', '#a8ddb5', '#7bccc4', '#4eb3d3', '#2b8cbe', '#084081'],
  },
  {
    id: 'ylgn',
    nameZh: '黄绿生态',
    nameEn: 'YlGn',
    stops: ['#f7fcb9', '#d9f0a3', '#addd8e', '#78c679', '#31a354', '#006837'],
  },
  {
    id: 'purples',
    nameZh: '典雅紫韵',
    nameEn: 'Purples',
    stops: ['#f2f0f7', '#dadaeb', '#bcbddc', '#9e9ac8', '#756bb1', '#54278f'],
  },
  {
    id: 'bluered',
    nameZh: '蓝黄红阶',
    nameEn: 'Blue-Yellow-Red',
    stops: ['#313695', '#4575b4', '#74add1', '#fee090', '#f46d43', '#d73027'],
  },
  {
    id: 'greys',
    nameZh: '经典灰度',
    nameEn: 'Greys',
    stops: ['#f7f7f7', '#d9d9d9', '#bdbdbd', '#969696', '#636363', '#252525'],
  },
  {
    id: 'turbo',
    nameZh: 'Turbo 彩虹',
    nameEn: 'Turbo (rainbow)',
    stops: ['#30123b', '#466be3', '#28bbec', '#32f298', '#a4fc3c', '#fb8022', '#7a0403'],
  },
  {
    id: 'viridis',
    nameZh: '蓝绿黄阶',
    nameEn: 'Viridis',
    stops: ['#440154', '#3b528b', '#21918c', '#5ec962', '#fde725'],
  },
] as const

const CONTINUOUS_RAMP_MAP = new Map<string, ContinuousColorRamp>(
  CONTINUOUS_COLOR_RAMPS.map((r) => [r.id, r]),
)

export function getContinuousRamp(id: string | undefined): ContinuousColorRamp | undefined {
  return id ? CONTINUOUS_RAMP_MAP.get(id.toLowerCase()) : undefined
}

function hexToRgbTuple(hex: string): [number, number, number] {
  const clean = normalizeHexColor(hex, '#3b82f6').slice(1)
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ]
}

function rgbTupleToHex(r: number, g: number, b: number): string {
  const to = (v: number): string => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')
  return `#${to(r)}${to(g)}${to(b)}`
}

/** 按指定级数平滑插值采样连续色带，支持 reversed 反转色带。 / Sample a continuous color ramp with smooth interpolation at the given class count; supports a reversed ramp. */
export function sampleContinuousRamp(rampId: string, count: number, reversed = false): string[] {
  const ramp = getContinuousRamp(rampId) ?? CONTINUOUS_RAMP_MAP.get(DEFAULT_CONTINUOUS_RAMP_ID)!
  const stops = reversed ? [...ramp.stops].reverse() : [...ramp.stops]
  if (count <= 0) return []
  if (count === 1) return [stops[Math.floor(stops.length / 2)]!]
  const rgbStops = stops.map(hexToRgbTuple)
  const lastIdx = rgbStops.length - 1
  const out: string[] = []
  for (let i = 0; i < count; i++) {
    const pos = (i / (count - 1)) * lastIdx
    const lo = Math.floor(pos)
    const hi = Math.min(lastIdx, Math.ceil(pos))
    const frac = pos - lo
    const a = rgbStops[lo]!
    const b = rgbStops[hi]!
    out.push(rgbTupleToHex(a[0] + (b[0] - a[0]) * frac, a[1] + (b[1] - a[1]) * frac, a[2] + (b[2] - a[2]) * frac))
  }
  return out
}

/** 构造用于 CSS `linear-gradient(90deg, ...)` 展示的渐变字符串（支持反转）。 / Build the gradient string used for CSS `linear-gradient(90deg, ...)` previews (supports reversal). */
export function continuousRampGradient(ramp: ContinuousColorRamp, reversed = false): string {
  const stops = reversed ? [...ramp.stops].reverse() : ramp.stops
  return `linear-gradient(90deg, ${stops.join(', ')})`
}

/** 格式化分级区间文案（如 `2 – 2.56`），用于分级色彩列表与下拉选择。 / Format a class interval label (e.g. `2 – 2.56`) for the graduated-color list and dropdown. */
export function formatGraduatedRange(lo: number | null, hi: number | null): string {
  const f = (v: number): string => {
    if (!Number.isFinite(v)) return '—'
    if (Math.abs(v) >= 1000) return Math.round(v).toString()
    if (Number.isInteger(v)) return String(v)
    return Number(v.toFixed(2)).toString()
  }
  if (lo === null && hi === null) return '—'
  if (lo === null) return `≤ ${f(hi!)}`
  if (hi === null) return `> ${f(lo)}`
  return `${f(lo)} – ${f(hi)}`
}

/**
 * 探测适合分级色彩与统计图表的数值属性列（忽略 `__*` 系统键与布尔/空值）。
 * 支持纯 number 与可解析的数值字符串（如 CSV 导入未转型的数字列）。
 *
 * Detect numeric attribute columns suitable for graduated colors and statistical charts (ignoring `__*` system keys, booleans, and empty values).
 * Supports plain numbers and parseable numeric strings (e.g. untyped numeric columns from CSV imports).
 */
export function detectNumericFieldsFromProps(
  propsList: Iterable<Record<string, unknown> | null | undefined>,
  maxSample = 120,
): string[] {
  const numCounts = new Map<string, number>()
  const totalCounts = new Map<string, number>()
  const order: string[] = []
  let scanned = 0
  for (const props of propsList) {
    if (scanned >= maxSample) break
    scanned++
    if (!props || typeof props !== 'object') continue
    for (const [k, v] of Object.entries(props)) {
      if (!k || k.startsWith('__') || v == null || v === '' || typeof v === 'boolean') continue
      if (!totalCounts.has(k)) order.push(k)
      totalCounts.set(k, (totalCounts.get(k) ?? 0) + 1)
      const n = typeof v === 'number' ? v : Number(String(v).trim())
      if (Number.isFinite(n)) {
        numCounts.set(k, (numCounts.get(k) ?? 0) + 1)
      }
    }
  }
  return order.filter((k) => {
    const num = numCounts.get(k) ?? 0
    const tot = totalCounts.get(k) ?? 0
    return num > 0 && num / Math.max(1, tot) >= 0.5
  })
}

// ---- 叠加图表符号（饼形 / 条形；按总和缩放或固定大小；4 种标注模式） ---- / // ---- Overlay chart symbols (pie / bar; scaled by sum or fixed size; 4 label modes) ----

export type ChartSymbolType = 'pie' | 'bar'
export type ChartSizeMode = 'sum' | 'fixed'
export type ChartLabelMode = 'none' | 'value' | 'percent' | 'value_percent'

export interface ChartFieldSeries {
  field: string
  color: string
}

export interface ChartSymbolSpec {
  enabled: boolean
  type: ChartSymbolType
  /** 参与绘图的数值字段列表（支持添加多个系列，每列配独立颜色）。 / Numeric fields plotted in the chart (supports multiple series, each with its own color). */
  fields: ChartFieldSeries[]
  /** 大小缩放方式：sum=按字段值总和缩放；fixed=固定大小。 / Size scaling mode: sum = scale by total field value; fixed = fixed size. */
  sizeMode: ChartSizeMode
  /** 按总和缩放的最小尺寸（px，范围 8..96，默认 18）。 / Minimum size in px when scaling by sum (range 8..96, default 18). */
  minSize: number
  /** 按总和缩放的最大尺寸（px，范围 12..120，默认 48）。 / Maximum size in px when scaling by sum (range 12..120, default 48). */
  maxSize: number
  /** 固定大小尺寸（px，范围 12..120，默认 32）。 / Fixed size in px (range 12..120, default 32). */
  fixedSize: number
  /** 数值标注：无 / Value / 百分比 / Value 和百分比。 / Label mode: none / value / percentage / value and percentage. */
  labelMode: ChartLabelMode
  /** 是否显示图表背景底板（默认 true）。 / Whether to draw the chart background plate (default true). */
  showBackground: boolean
  /** 背景色（#rrggbb，默认 #ffffff）。 / Background color (#rrggbb, default #ffffff). */
  backgroundColor: string
  /** 轮廓线颜色（#rrggbb，默认 #475569）。 / Outline color (#rrggbb, default #475569). */
  outlineColor: string
  /** 轮廓线宽度（px，范围 0..4，默认 0.75）。 / Outline width in px (range 0..4, default 0.75). */
  outlineWidth: number
}

/** 图表系列默认高辨识度配色（前两色对齐图 3 蓝 + 暖橙）。 / Default high-contrast palette for chart series (first two colors match Figure 3's blue + warm orange). */
export const CHART_SERIES_COLORS: readonly string[] = [
  '#5b84d7',
  '#d97724',
  '#38a169',
  '#e53e3e',
  '#805ad5',
  '#00b5d8',
  '#eab308',
  '#ec4899',
]

export function defaultChartSymbol(numericFields: readonly string[] = []): ChartSymbolSpec {
  const picked = numericFields.slice(0, 2)
  const fields: ChartFieldSeries[] = picked.map((field, idx) => ({
    field,
    color: CHART_SERIES_COLORS[idx % CHART_SERIES_COLORS.length]!,
  }))
  return {
    enabled: true,
    type: 'bar',
    fields,
    sizeMode: 'sum',
    minSize: 18,
    maxSize: 48,
    fixedSize: 32,
    labelMode: 'value',
    showBackground: true,
    backgroundColor: '#ffffff',
    outlineColor: '#475569',
    outlineWidth: 0.75,
  }
}

export function sanitizeChartSymbol(raw: unknown): ChartSymbolSpec | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const type: ChartSymbolType = r.type === 'pie' ? 'pie' : 'bar'
  const sizeMode: ChartSizeMode = r.sizeMode === 'fixed' ? 'fixed' : 'sum'
  const labelMode: ChartLabelMode =
    r.labelMode === 'none' || r.labelMode === 'value' || r.labelMode === 'percent' || r.labelMode === 'value_percent'
      ? r.labelMode
      : 'value'

  const rawFields = Array.isArray(r.fields) ? r.fields : []
  const fields: ChartFieldSeries[] = []
  for (let i = 0; i < rawFields.length && fields.length < 12; i++) {
    const item = rawFields[i]
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const f = typeof rec.field === 'string' ? rec.field.trim() : ''
    if (!f || f.length > 128 || f.startsWith('__')) continue
    const fallbackColor = CHART_SERIES_COLORS[fields.length % CHART_SERIES_COLORS.length]!
    fields.push({ field: f, color: normalizeHexColor(rec.color, fallbackColor) })
  }

  const rawMin = typeof r.minSize === 'number' && Number.isFinite(r.minSize) ? r.minSize : 18
  const rawMax = typeof r.maxSize === 'number' && Number.isFinite(r.maxSize) ? r.maxSize : 48
  const minSize = Math.round(clamp(rawMin, 8, 96))
  const maxSize = Math.round(clamp(Math.max(minSize, rawMax), 12, 120))
  const rawFixed = typeof r.fixedSize === 'number' && Number.isFinite(r.fixedSize) ? r.fixedSize : 32
  const fixedSize = Math.round(clamp(rawFixed, 12, 120))
  const rawOutlineW = typeof r.outlineWidth === 'number' && Number.isFinite(r.outlineWidth) ? r.outlineWidth : 0.75

  return {
    enabled: r.enabled !== false,
    type,
    fields,
    sizeMode,
    minSize,
    maxSize,
    fixedSize,
    labelMode,
    showBackground: r.showBackground !== false,
    backgroundColor: normalizeHexColor(r.backgroundColor, '#ffffff'),
    outlineColor: normalizeHexColor(r.outlineColor, '#475569'),
    outlineWidth: round2(clamp(rawOutlineW, 0, 4)),
  }
}

/**
 * 零依赖快速探测 ZIP 字节流是否包含 `.rgis` / `.rgisx` 工程文件：
 * 直接扫描 ZIP Central Directory（未压缩的明文文件名表），不解压正文，
 * 供客户端（区分工程 .zip 与 Shapefile .zip）及服务端共用。
 *
 * Zero-dependency fast check for whether a ZIP byte stream contains a `.rgis` / `.rgisx` project:
 * scans the ZIP Central Directory (uncompressed plaintext filename table) without extracting the archive,
 * shared by the client (to distinguish project .zip from Shapefile .zip) and the server.
 */
export function isRgisZipBytes(u8: Uint8Array): boolean {
  if (!u8 || u8.byteLength < 22) return false
  // Local file header magic PK\x03\x04
  if (u8[0] !== 0x50 || u8[1] !== 0x4b || u8[2] !== 0x03 || u8[3] !== 0x04) return false
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength)
  // 从末尾向前查找 End of Central Directory (PK\x05\x06) / Scan backwards from the end for the End of Central Directory signature (PK\x05\x06)
  const minPos = Math.max(0, u8.byteLength - 65557)
  let eocd = -1
  for (let i = u8.byteLength - 22; i >= minPos; i--) {
    if (u8[i] === 0x50 && u8[i + 1] === 0x4b && u8[i + 2] === 0x05 && u8[i + 3] === 0x06) {
      eocd = i
      break
    }
  }
  if (eocd < 0) return false
  const cdSize = dv.getUint32(eocd + 12, true)
  const cdOffset = dv.getUint32(eocd + 16, true)
  if (cdOffset + cdSize > u8.byteLength) return false
  const decoder = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8') : null
  let pos = cdOffset
  const end = cdOffset + cdSize
  while (pos + 46 <= end) {
    if (u8[pos] !== 0x50 || u8[pos + 1] !== 0x4b || u8[pos + 2] !== 0x01 || u8[pos + 3] !== 0x02) break
    const nameLen = dv.getUint16(pos + 28, true)
    const extraLen = dv.getUint16(pos + 30, true)
    const commentLen = dv.getUint16(pos + 32, true)
    const nameStart = pos + 46
    const nameEnd = nameStart + nameLen
    if (nameEnd > end) break
    let name = ''
    if (decoder) {
      name = decoder.decode(u8.subarray(nameStart, nameEnd))
    } else {
      for (let k = nameStart; k < nameEnd; k++) name += String.fromCharCode(u8[k]!)
    }
    if (!name.startsWith('__MACOSX/') && /\.(rgis|rgisx)$/i.test(name)) {
      return true
    }
    pos = nameEnd + extraLen + commentLen
  }
  return false
}
