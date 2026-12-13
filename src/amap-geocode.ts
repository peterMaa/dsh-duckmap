/**
 * 空间位置解析与地理编码统一引擎（离线中国省市区县匹配 + 高德开放平台 Web 服务 API）：
 * - 地址转点（Geocoding）：优先调用高德 `/v3/geocode/geo`（GCJ-02 自动转正为 WGS-84），未配 Key 或离线时降级内置省市区县库；
 * - 政区转面（District Polygon）：优先调用高德 `/v3/config/district?extensions=all` 拉取真实边界多边形并转为 WGS-84，
 *   离线或未配 Key 时降级内置政区近似多边形；
 * - 无坐标业务表（Excel / CSV）自动空间化：识别「详细地址」列 vs「省/市/区县」列，自动决策转点（Point）或转面（Polygon）。
 *
 * Unified spatial-location resolution and geocoding engine (offline China province/city/district matching + Amap open-platform Web Service API):
 * - Address to point (Geocoding): prefers Amap `/v3/geocode/geo` (GCJ-02 automatically corrected to WGS-84); falls back to the built-in province/city/district database when no key is set or offline;
 * - District to polygon: prefers Amap `/v3/config/district?extensions=all` to fetch real boundary polygons and convert them to WGS-84;
 *   falls back to built-in approximate admin polygons when offline or without a key;
 * - Automatic spatialization of coordinate-less business tables (Excel / CSV): distinguishes "detailed address" columns from "province/city/district" columns and decides between points (Point) and polygons (Polygon).
 */
import type { Feature, FeatureCollection, Geometry } from 'geojson'
import { gcj02ToWgs84 } from './crs-gcj02.js'
import {
  adminToPointGeometry,
  adminToPolygonGeometry,
  matchChinaAdmin,
  type ChinaAdminEntry,
} from './china-admin.js'

export type AutoGeometryMode = 'auto' | 'point' | 'polygon'

export interface GeocodeColumns {
  /** 街道/门牌/POI 详细地址列。 / Street / house-number / POI detailed-address column. */
  addressCol: string | null
  /** 省 / 市 / 区县 / 区域列（按粒度从粗到细排列）。 / Province / city / district / region columns (ordered from coarse to fine granularity). */
  regionCols: string[]
  /** 名称/单位/项目名辅助定位列（仅在存在政区上下文但无显式地址列时辅助地理编码）。 / Name / company / project-name columns used as auxiliary locators (only when admin-region context exists but no explicit address column). */
  nameCol: string | null
}

export interface TableGeocodeOptions {
  amapKey?: string
  geometryMode?: AutoGeometryMode
  addressField?: string
  regionField?: string
}

export interface TableGeocodeResult {
  geojson: FeatureCollection
  resolvedMode: 'point' | 'polygon'
  matchedCount: number
  skippedCount: number
  usedAmapApi: boolean
  usedOfflineFallback: boolean
  note: string
}

// ---- 进程级 LRU 缓存：同一地址/政区在同一会话或多轮分析中零重复请求 ---- / ---- Process-level LRU cache: zero duplicate requests for the same address/district within a session or across analysis rounds ----
const GEOCODE_CACHE = new Map<string, { lng: number; lat: number; formatted: string; level: string }>()
const DISTRICT_POLY_CACHE = new Map<string, { geom: Geometry; name: string; adcode: string }>()
const CACHE_LIMIT = 4000

function setBoundedCache<V>(map: Map<string, V>, k: string, v: V): void {
  if (map.size >= CACHE_LIMIT) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(k, v)
}

/** 识别表头中的详细地址列与省市区政区列。 / Detect the detailed-address column and the province/city/district columns from the headers. */
export function detectAddressAndRegionColumns(
  headers: string[],
  explicitAddress?: string,
  explicitRegion?: string,
): GeocodeColumns {
  const clean = headers.filter((h) => typeof h === 'string' && h.trim() !== '')
  if (explicitAddress && clean.includes(explicitAddress)) {
    return {
      addressCol: explicitAddress,
      regionCols: explicitRegion && clean.includes(explicitRegion) ? [explicitRegion] : findRegionCols(clean),
      nameCol: findNameCol(clean),
    }
  }
  if (explicitRegion && clean.includes(explicitRegion)) {
    return {
      addressCol: null,
      regionCols: [explicitRegion],
      nameCol: findNameCol(clean),
    }
  }
  const addrPatterns = [
    /^(详细地址|项目地址|门店地址|单位地址|企业地址|办公地址|建设地点|选址位置|具体位置|地址|位置|address|location|addr)$/i,
    /(详细地址|地址|建设地点|选址|坐落)/i,
  ]
  let addressCol: string | null = null
  for (const pat of addrPatterns) {
    const hit = clean.find((h) => pat.test(h.trim()))
    if (hit) {
      addressCol = hit
      break
    }
  }
  const regionCols = findRegionCols(clean).filter((c) => c !== addressCol)
  return {
    addressCol,
    regionCols,
    nameCol: findNameCol(clean),
  }
}

function findRegionCols(headers: string[]): string[] {
  const tiers: RegExp[] = [
    /^(省份|省|所属省份|省级|province)$/i,
    /^(城市|地市|市|所属市|所在城市|city)$/i,
    /^(区县|县区|所属区县|区|县|市辖区|district|county)$/i,
    /^(行政区划代码|行政代码|区划代码|adcode|行政区|地区|区域|所属区域|地域|region)$/i,
  ]
  const out: string[] = []
  for (const re of tiers) {
    for (const h of headers) {
      if (re.test(h.trim()) && !out.includes(h)) out.push(h)
    }
  }
  return out
}

function findNameCol(headers: string[]): string | null {
  const re = /^(园区名称|项目名称|站点名称|节点名称|门店名称|机构名称|学校名称|医院名称|企业名称|单位名称|景区名称|poi|名称|name)$/i
  return headers.find((h) => re.test(h.trim())) ?? null
}

/** 调用高德 Web 服务地理编码 `/v3/geocode/geo` 并转为 WGS-84 坐标。失败返回 null。 / Call the Amap Web Service geocoding `/v3/geocode/geo` and convert to WGS-84 coordinates. Returns null on failure. */
export async function geocodeAddressWithAmap(
  address: string,
  amapKey: string,
  cityHint?: string,
): Promise<{ lng: number; lat: number; formatted: string; level: string } | null> {
  const key = amapKey.trim()
  const addr = address.trim()
  if (!key || !addr) return null
  const cacheKey = `${cityHint ?? ''}|${addr}`
  const hit = GEOCODE_CACHE.get(cacheKey)
  if (hit) return hit

  const url = new URL('https://restapi.amap.com/v3/geocode/geo')
  url.searchParams.set('key', key)
  url.searchParams.set('address', addr)
  if (cityHint) url.searchParams.set('city', cityHint)
  url.searchParams.set('output', 'JSON')

  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) })
    if (!res.ok) return null
    const data = (await res.json()) as {
      status?: string
      geocodes?: Array<{ location?: string; formatted_address?: string; level?: string }>
    }
    const first = data.status === '1' ? data.geocodes?.[0] : undefined
    if (!first?.location) return null
    const [gLngStr, gLatStr] = first.location.split(',')
    const gLng = Number(gLngStr)
    const gLat = Number(gLatStr)
    if (!Number.isFinite(gLng) || !Number.isFinite(gLat)) return null
    const [lng, lat] = gcj02ToWgs84(gLng, gLat)
    const out = {
      lng: Number(lng.toFixed(6)),
      lat: Number(lat.toFixed(6)),
      formatted: first.formatted_address ?? addr,
      level: first.level ?? '未知',
    }
    setBoundedCache(GEOCODE_CACHE, cacheKey, out)
    return out
  } catch {
    return null
  }
}

/** 解析高德行政区查询返回的 `polyline` 字符串（`|` 分隔多环/飞地，`;` 分隔顶点，GCJ-02 转 WGS-84）。 / Parse the `polyline` string returned by Amap's district query (`|` separates rings/enclaves, `;` separates vertices; GCJ-02 converted to WGS-84). */
export function parseAmapDistrictPolyline(polyline: string): Geometry | null {
  const blocks = polyline.split('|').map((s) => s.trim()).filter(Boolean)
  const rings: Array<Array<[number, number]>> = []
  for (const block of blocks) {
    const pts = block.split(';')
    const ring: Array<[number, number]> = []
    for (const p of pts) {
      const [xs, ys] = p.split(',')
      const gx = Number(xs)
      const gy = Number(ys)
      if (!Number.isFinite(gx) || !Number.isFinite(gy)) continue
      const [wx, wy] = gcj02ToWgs84(gx, gy)
      ring.push([Number(wx.toFixed(6)), Number(wy.toFixed(6))])
    }
    if (ring.length >= 3) {
      const first = ring[0]!
      const last = ring[ring.length - 1]!
      if (first[0] !== last[0] || first[1] !== last[1]) ring.push([first[0], first[1]])
      if (ring.length >= 4) rings.push(ring)
    }
  }
  if (rings.length === 0) return null
  if (rings.length === 1) return { type: 'Polygon', coordinates: [rings[0]!] }
  return {
    type: 'MultiPolygon',
    coordinates: rings.map((r) => [r]),
  }
}

/** 调用高德 `/v3/config/district?extensions=all` 获取政区真实边界（已纠偏为 WGS-84）。失败返回 null。 / Call Amap `/v3/config/district?extensions=all` to fetch real district boundaries (already corrected to WGS-84). Returns null on failure. */
export async function fetchDistrictPolygonWithAmap(
  keyword: string,
  amapKey: string,
): Promise<{ geom: Geometry; name: string; adcode: string } | null> {
  const key = amapKey.trim()
  const kw = keyword.trim()
  if (!key || !kw) return null
  const cached = DISTRICT_POLY_CACHE.get(kw)
  if (cached) return cached

  const url = new URL('https://restapi.amap.com/v3/config/district')
  url.searchParams.set('key', key)
  url.searchParams.set('keywords', kw)
  url.searchParams.set('subdistrict', '0')
  url.searchParams.set('extensions', 'all')
  url.searchParams.set('output', 'JSON')

  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10000) })
    if (!res.ok) return null
    const data = (await res.json()) as {
      status?: string
      districts?: Array<{ name?: string; adcode?: string; polyline?: string }>
    }
    const first = data.status === '1' ? data.districts?.[0] : undefined
    if (!first?.polyline) return null
    const geom = parseAmapDistrictPolyline(first.polyline)
    if (!geom) return null
    const out = { geom, name: first.name ?? kw, adcode: first.adcode ?? '' }
    setBoundedCache(DISTRICT_POLY_CACHE, kw, out)
    return out
  } catch {
    return null
  }
}

/** 轻量并发池：限制对高德 Web API 的并发请求数，避免瞬间触发 QPS 限流。 / Lightweight concurrency pool: caps concurrent requests to the Amap Web API to avoid triggering QPS rate limits in a burst. */
async function mapConcurrent<T, R>(items: T[], concurrency: number, worker: (item: T, idx: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const runners = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (cursor < items.length) {
      const i = cursor++
      results[i] = await worker(items[i]!, i)
    }
  })
  await Promise.all(runners)
  return results
}

/**
 * 将不含经纬度列的业务表格行自动空间化为点图层（Point）或政区面图层（Polygon）。
 *
 * Automatically spatialize business-table rows without lon/lat columns into a point layer (Point) or an administrative-area polygon layer (Polygon).
 */
export async function resolveRowsToGeoFeatures(
  rows: Array<Record<string, unknown>>,
  headers: string[],
  opts: TableGeocodeOptions = {},
): Promise<TableGeocodeResult> {
  const { addressCol, regionCols, nameCol } = detectAddressAndRegionColumns(
    headers,
    opts.addressField,
    opts.regionField,
  )
  if (!addressCol && regionCols.length === 0) {
    // 最后一搏：扫描前 20 行各字符串列，看是否有某列高比例命中中国省市区县库 / Last resort: scan the first 20 rows of each string column to see whether any column has a high hit rate against the China province/city/district database
    let bestCol: string | null = null
    let bestHits = 0
    const probeRows = rows.slice(0, 20)
    for (const h of headers) {
      let hits = 0
      for (const r of probeRows) {
        const v = r[h]
        if (typeof v === 'string' && v.trim() && matchChinaAdmin(v)) hits++
      }
      if (hits > bestHits && hits >= Math.max(1, Math.floor(probeRows.length * 0.4))) {
        bestHits = hits
        bestCol = h
      }
    }
    if (bestCol) regionCols.push(bestCol)
  }

  if (!addressCol && regionCols.length === 0) {
    throw new Error(
      `未检测到经纬度/WKT 列，也未识别出省市区或地址列（当前列：${headers.join(', ')}）。`
      + '请提供经度/纬度列，或包含「省/市/区县/详细地址」列。',
    )
  }

  const amapKey = (opts.amapKey ?? '').trim()
  const reqMode: AutoGeometryMode = opts.geometryMode ?? 'auto'

  // 自动判断转面（Polygon）还是转点（Point）： / Auto-decide between polygon (Polygon) and point (Point):
  // 当表格没有街道级地址列（且无具体门店/项目名称列或各行对应独立行政区统计指标）时，自动转行政区面图层！ / When the table has no street-level address column (and no specific store/project-name column or per-row independent admin-area statistic), automatically convert to an administrative-area polygon layer!
  const leafRegionCol = regionCols[regionCols.length - 1] ?? null
  let resolvedMode: 'point' | 'polygon' = 'point'
  if (reqMode === 'polygon') {
    resolvedMode = 'polygon'
  } else if (reqMode === 'point') {
    resolvedMode = 'point'
  } else if (!addressCol && leafRegionCol) {
    const regionValues = rows
      .map((r) => String(r[leafRegionCol] ?? '').trim())
      .filter(Boolean)
    const uniqueRatio = regionValues.length > 0 ? new Set(regionValues).size / regionValues.length : 0
    // 区域汇总统计表（每行一个省/市/区县，唯一率 ≥ 60% 且无独立 POI 选址语义）→ 自动转面图层！ / Regional aggregate table (one province/city/district per row, unique ratio ≥ 60% and no standalone POI siting semantics) → automatically convert to a polygon layer!
    if (uniqueRatio >= 0.6) resolvedMode = 'polygon'
  }

  let usedAmapApi = false
  let usedOfflineFallback = false

  if (resolvedMode === 'polygon') {
    const features: Feature[] = []
    let skipped = 0
    const built = await mapConcurrent(rows, 4, async (row) => {
      const parts = regionCols.map((c) => String(row[c] ?? '').trim()).filter(Boolean)
      const targetName = parts[parts.length - 1] ?? String(row[addressCol ?? ''] ?? '').trim()
      const parentHint = parts.length > 1 ? parts.slice(0, -1).join('') : ''
      if (!targetName) return null

      const adminHit: ChinaAdminEntry | null = matchChinaAdmin(targetName, parentHint)
      let geom: Geometry | null = null
      let sourceTag = 'offline-admin'
      let matchedLabel = adminHit?.name ?? targetName

      if (amapKey) {
        const queryKw = adminHit?.adcode || targetName
        const poly = await fetchDistrictPolygonWithAmap(queryKw, amapKey)
        if (poly) {
          geom = poly.geom
          matchedLabel = poly.name
          sourceTag = 'amap-district'
          usedAmapApi = true
        }
      }
      if (!geom && adminHit) {
        geom = adminToPolygonGeometry(adminHit)
        usedOfflineFallback = true
      }
      if (!geom) return null
      return {
        type: 'Feature' as const,
        geometry: geom,
        properties: {
          ...row,
          __geo_matched: matchedLabel,
          __geo_source: sourceTag,
        },
      }
    })
    for (const f of built) {
      if (f) features.push(f)
      else skipped++
    }
    if (features.length === 0) {
      throw new Error('未能从政区列匹配出任何有效行政区多边形')
    }
    const srcDesc = usedAmapApi
      ? '高德开放平台精确行政区边界（已转正 WGS-84）'
      : '内置中国省市区县离线库（近似政区面；配置高德 Key 可升级精确边界）'
    return {
      geojson: { type: 'FeatureCollection', features },
      resolvedMode: 'polygon',
      matchedCount: features.length,
      skippedCount: skipped,
      usedAmapApi,
      usedOfflineFallback,
      note: `已按行政区自动转面（${features.length} 个面要素，来源：${srcDesc}${skipped > 0 ? `，跳过 ${skipped} 行空/未识别记录` : ''}）`,
    }
  }

  // ---- 转点模式（Point）：优先高德地理编码精确落点，无 Key / 失败行由内置省市区县库兜底 ---- / ---- Point mode: prefer exact Amap geocoding; rows without a key or that fail fall back to the built-in province/city/district database ----
  const builtPoints = await mapConcurrent(rows, 5, async (row) => {
    const regionParts = regionCols.map((c) => String(row[c] ?? '').trim()).filter(Boolean)
    const regionPrefix = regionParts.join('')
    const cityHint = regionParts[1] ?? regionParts[0] ?? undefined
    const rawAddr = addressCol ? String(row[addressCol] ?? '').trim() : ''
    const auxName = !rawAddr && nameCol ? String(row[nameCol] ?? '').trim() : ''
    const fullQuery = [regionPrefix, rawAddr || auxName].filter(Boolean).join('')
    if (!fullQuery) return null

    if (amapKey && (rawAddr || auxName || !matchChinaAdmin(fullQuery))) {
      const geo = await geocodeAddressWithAmap(fullQuery, amapKey, cityHint)
      if (geo) {
        usedAmapApi = true
        return {
          type: 'Feature' as const,
          geometry: { type: 'Point' as const, coordinates: [geo.lng, geo.lat] },
          properties: {
            ...row,
            __geo_matched: geo.formatted,
            __geo_level: geo.level,
            __geo_source: 'amap-geocode',
          },
        }
      }
    }

    const adminHit =
      matchChinaAdmin(fullQuery, regionPrefix)
      ?? matchChinaAdmin(regionParts[regionParts.length - 1] ?? '', regionPrefix)
      ?? matchChinaAdmin(rawAddr, regionPrefix)
    if (adminHit) {
      usedOfflineFallback = true
      return {
        type: 'Feature' as const,
        geometry: adminToPointGeometry(adminHit),
        properties: {
          ...row,
          __geo_matched: adminHit.name,
          __geo_level: adminHit.level,
          __geo_source: 'offline-admin',
        },
      }
    }
    return null
  })

  const features: Feature[] = []
  let skipped = 0
  for (const f of builtPoints) {
    if (f) features.push(f)
    else skipped++
  }
  if (features.length === 0) {
    throw new Error(
      amapKey
        ? '地址与省市区匹配均未解析出有效位置，请检查地址列内容'
        : '内置离线省市区县库未能匹配该细粒度地址；请在「设置 → 插件 → DuckMap → 高德开放平台」填写 Web 服务 Key 以启用街道/POI 级地理编码',
    )
  }
  const srcDesc = usedAmapApi && usedOfflineFallback
    ? '高德地理编码 + 内置离线省市区库混合匹配'
    : usedAmapApi
      ? '高德地理编码（已转正 WGS-84）'
      : '内置中国省市区县离线中心点（如需门牌/园区级精准落点可在插件设置配置高德 Key）'
  return {
    geojson: { type: 'FeatureCollection', features },
    resolvedMode: 'point',
    matchedCount: features.length,
    skippedCount: skipped,
    usedAmapApi,
    usedOfflineFallback,
    note: `已自动解析位置并转点上图（${features.length} 个点要素，来源：${srcDesc}${skipped > 0 ? `，跳过 ${skipped} 行` : ''}）`,
  }
}
