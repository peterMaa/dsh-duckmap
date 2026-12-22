/**
 * 底图目录 + 切换决策（纯函数，host 侧编译，客户端经 bundle 边界复用）。
 *
 * 矢量底图保留 3 个：高德地图（默认）、天地图、OSM Liberty（标准矢量瓦片，供底图要素提取使用）；
 * 影像底图 3 个：高德影像（含路网注记）、天地图影像、Esri 影像。
 * 高德系列为 GCJ-02，其余为 WGS-84，客户端自动与全栈 WGS-84 双向对齐。
 *
 * Basemap catalog + switching decisions (pure functions compiled host-side and reused by the client across the bundle boundary).
 * Three vector basemaps: Amap (default), Tianditu, OSM Liberty (standard vector tiles, used by basemap feature extraction);
 * three imagery basemaps: Amap imagery (with road/label overlay), Tianditu imagery, Esri imagery.
 * Amap basemaps use GCJ-02 while the others use WGS-84; the client automatically aligns both ways with the WGS-84 stack.
 */

/** 高德标准电子地图瓦片（style=8 标准道路与 POI，scale=2 高分屏清晰）。 / Amap standard road-map tiles (style=8 standard roads and POIs, scale=2 for crisp HiDPI rendering). */
export const AMAP_VEC_TILES = 'https://webrd01.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=2&style=8&x={x}&y={y}&z={z}'
/** 高德卫星影像底图瓦片（style=6 纯影像）与路网地名注记瓦片（style=8 透明注记层）。 / Amap satellite imagery tiles (style=6, pure imagery) and the road/label overlay tiles (style=8, transparent label layer). */
export const AMAP_IMG_TILES = 'https://webst01.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}'
export const AMAP_IMG_LABEL_TILES = 'https://webst01.is.autonavi.com/appmaptile?style=8&x={x}&y={y}&z={z}'

/** 各底图提供商要求的版权/使用标记（MapView 右下角展示）。 / Provider attribution strings required by each basemap provider (shown at bottom-right of MapView). */
export const AMAP_ATTRIBUTION = '© 高德地图'
export const TIANDITU_ATTRIBUTION = '© 天地图'
export const ESRI_IMAGERY_ATTRIBUTION = 'Esri, Maxar, Earthstar Geographics, and the GIS User Community'
export const ESRI_TOPO_ATTRIBUTION = 'Esri, HERE, Garmin, FAO, NOAA, USGS, © OpenStreetMap contributors, and the GIS User Community'
export const ESRI_STREET_ATTRIBUTION = 'Esri, HERE, Garmin, © OpenStreetMap contributors, and the GIS User Community'
export const ESRI_VECTOR_ATTRIBUTION = 'Sources: Esri, TomTom, Garmin, FAO, NOAA, USGS, © OpenStreetMap contributors, and the GIS User Community'
export const OPENFREEMAP_ATTRIBUTION = '© OpenFreeMap · OpenStreetMap contributors'
export const CARTO_ATTRIBUTION = '© OpenStreetMap contributors © CARTO'
export const OPENSTREETMAP_ATTRIBUTION = '© OpenStreetMap contributors'

export type BaseMapCrs = 'WGS84' | 'GCJ02'

export interface BaseMapDef {
  id: string
  name: string
  /** 切换器分组：矢量 = 街道/矢量样式；影像 = 卫星/光栅。 / Switcher group: vector = street/vector styles; imagery = satellite/raster. */
  category: '矢量' | '影像'
  /** raster = 光栅瓦片（换 base 源瓦片 URL，或重载光栅样式）；style = 矢量瓦片样式（setStyle URL）。 / raster = raster tiles (swap the base source tile URL or reload a raster style); style = vector tile style (setStyle with a URL). */
  kind: 'raster' | 'style'
  /** 瓦片模板 URL 或 style.json URL；`default` 条目留空，apply 时用 config.baseTileUrl 填入。 / Tile template URL or style.json URL; the `default` entry is left empty and filled with config.baseTileUrl when applied. */
  url: string
  /**
   * 注记瓦片模板（如高德影像路网注记、天地图 cva_w/cia_w）：存在时光栅底图由 base + base-label 两个源叠成。
   * 仅 kind='raster' 有意义。
   *
   * Label tile template (e.g. Amap imagery road labels, Tianditu cva_w/cia_w): when present, the raster basemap is composed of two sources, base + base-label.
   * Only meaningful when kind='raster'.
   */
  labelUrl?: string
  /** 底图瓦片坐标系：高德系列为 GCJ02，其余国际/天地图底图为 WGS84（默认）。 / Basemap tile CRS: Amap uses GCJ02; all other international/Tianditu basemaps use WGS84 (default). */
  crs?: BaseMapCrs
  tileSize?: number
  attribution?: string
}

/**
 * 天地图公共服务平台 XYZ 瓦片（球面墨卡托 w 系列），需账号密钥 tk（https://console.tianditu.gov.cn 申请）。
 * `{tk}` 占位在 apply 时用 config.tiandituKey 填充；二级域名 t0-t7 等价，固定 t0。
 *
 * Tianditu public service XYZ tiles (spherical Mercator `w` series); requires an account key `tk` (apply at https://console.tianditu.gov.cn).
 * The `{tk}` placeholder is filled with config.tiandituKey on apply; subdomains t0-t7 are equivalent, so t0 is fixed.
 */
export const TIANDITU_VEC_TILES = 'https://t0.tianditu.gov.cn/DataServer?T=vec_w&x={x}&y={y}&l={z}&tk={tk}'
export const TIANDITU_CVA_TILES = 'https://t0.tianditu.gov.cn/DataServer?T=cva_w&x={x}&y={y}&l={z}&tk={tk}'
export const TIANDITU_IMG_TILES = 'https://t0.tianditu.gov.cn/DataServer?T=img_w&x={x}&y={y}&l={z}&tk={tk}'
export const TIANDITU_CIA_TILES = 'https://t0.tianditu.gov.cn/DataServer?T=cia_w&x={x}&y={y}&l={z}&tk={tk}'

export const BASE_MAPS: BaseMapDef[] = [
  // ---- 矢量（街道 / 矢量瓦片样式）：高德地图 → 天地图 → OSM Liberty / Vector (street / vector tile styles): Amap -> Tianditu -> OSM Liberty ----
  { id: 'default', name: '高德地图', category: '矢量', kind: 'raster', url: '', crs: 'GCJ02', tileSize: 256, attribution: AMAP_ATTRIBUTION },
  { id: 'tianditu-vec', name: '天地图', category: '矢量', kind: 'raster', url: TIANDITU_VEC_TILES, labelUrl: TIANDITU_CVA_TILES, crs: 'WGS84', tileSize: 256, attribution: TIANDITU_ATTRIBUTION },
  { id: 'openfreemap-liberty', name: 'OSM Liberty', category: '矢量', kind: 'style', url: 'https://tiles.openfreemap.org/styles/liberty', crs: 'WGS84', attribution: OPENFREEMAP_ATTRIBUTION },
  // ---- 影像（光栅卫星）：高德影像 → 天地图影像 → Esri影像 / Imagery (raster satellite): Amap imagery -> Tianditu imagery -> Esri imagery ----
  { id: 'amap-img', name: '高德影像', category: '影像', kind: 'raster', url: AMAP_IMG_TILES, labelUrl: AMAP_IMG_LABEL_TILES, crs: 'GCJ02', tileSize: 256, attribution: AMAP_ATTRIBUTION },
  { id: 'tianditu-img', name: '天地图影像', category: '影像', kind: 'raster', url: TIANDITU_IMG_TILES, labelUrl: TIANDITU_CIA_TILES, crs: 'WGS84', tileSize: 256, attribution: TIANDITU_ATTRIBUTION },
  { id: 'esri-imagery', name: 'Esri影像', category: '影像', kind: 'raster', url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', crs: 'WGS84', tileSize: 256, attribution: ESRI_IMAGERY_ATTRIBUTION },
]

/** 判断底图是否采用 GCJ-02 坐标系（含用户未自定义覆盖 baseTileUrl 时的 default 高德底图）。 / Whether the basemap uses the GCJ-02 CRS (including the default Amap basemap when the user has not overridden baseTileUrl). */
export function isGcj02Basemap(def: BaseMapDef, effectiveBaseTileUrl?: string): boolean {
  if (def.id === 'default' && effectiveBaseTileUrl) {
    // 若用户在配置文件显式将 baseTileUrl 换成了非高德瓦片（如自建 OSM/天地图），按 URL 特征自适应。 / If the user explicitly replaced baseTileUrl with non-Amap tiles (e.g. self-hosted OSM/Tianditu), adapt based on URL characteristics.
    return /autonavi\.com|amap\.com/i.test(effectiveBaseTileUrl)
  }
  return def.crs === 'GCJ02'
}

/** 该底图的瓦片 URL 是否需要天地图密钥（含 `{tk}` 占位）。 / Whether this basemap's tile URLs require a Tianditu key (contain a `{tk}` placeholder). */
export function needsTiandituKey(def: BaseMapDef): boolean {
  return def.url.includes('{tk}') || (def.labelUrl?.includes('{tk}') ?? false)
}

/** 填充 `{tk}` 占位；无占位时原样返回。 / Fill the `{tk}` placeholder; returns the URL unchanged when there is no placeholder. */
export function fillTiandituKey(url: string, tiandituKey: string): string {
  return url.replaceAll('{tk}', tiandituKey)
}

/** 该底图的 URL 是否需要 CartoDB API Key（含 `{cartoKey}` 占位）。 / Whether this basemap requires a CartoDB API key (URLs contain a `{cartoKey}` placeholder). */
export function needsCartoKey(def: BaseMapDef): boolean {
  return def.url.includes('{cartoKey}') || (def.labelUrl?.includes('{cartoKey}') ?? false)
}

/** 填充 `{cartoKey}` 占位；无占位时原样返回。 / Fill the `{cartoKey}` placeholder; returns the URL unchanged when there is no placeholder. */
export function fillCartoKey(url: string, cartoKey: string): string {
  return url.replaceAll('{cartoKey}', cartoKey)
}

/** 同时填充天地图与 CartoDB 的 URL 占位。 / Fill both Tianditu and CartoDB URL placeholders. */
export function fillBasemapKeys(url: string, tiandituKey: string, cartoKey: string): string {
  return fillCartoKey(fillTiandituKey(url, tiandituKey), cartoKey)
}

export type BaseMapAction =
  | { kind: 'setTiles'; url: string; labelUrl?: string }
  | { kind: 'setStyleRaster'; url: string; labelUrl?: string }
  | { kind: 'setStyleUrl'; url: string }

/**
 * 依据底图定义与当前样式里的源，决定切换动作。
 * 光栅底图带注记（labelUrl）时，当前样式必须也有 base-label 源才能只换瓦片（setTiles）；
 * 注记有无不匹配（esri/高德标准 ↔ 天地图/高德影像 互切）时整样式重建（setStyleRaster），靠 diff:false 全量增删源。
 *
 * Decide the switching action from the basemap definition and the sources in the current style.
 * When a raster basemap has labels (labelUrl), the current style must also have a base-label source to swap tiles only (setTiles);
 * when label presence mismatches (switching between esri/Amap standard <-> Tianditu/Amap imagery), rebuild the whole style (setStyleRaster) using diff:false to add/remove all sources.
 */
export function baseMapAction(def: BaseMapDef, hasBaseSource: boolean, hasLabelSource = false): BaseMapAction {
  if (def.kind === 'style') return { kind: 'setStyleUrl', url: def.url }
  const extra = def.labelUrl ? { labelUrl: def.labelUrl } : {}
  const canSwap = hasBaseSource && hasLabelSource === (def.labelUrl != null)
  return canSwap
    ? { kind: 'setTiles', url: def.url, ...extra }
    : { kind: 'setStyleRaster', url: def.url, ...extra }
}
