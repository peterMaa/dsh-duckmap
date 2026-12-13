/**
 * 重合点聚合（「聚合显示」）核心：按地面距离（米）判定重合，网格 + 并查集归并。
 * host 与客户端共用（纯函数、仅依赖 geojson 类型）：
 * - 图层创建时检测重合点决定默认聚合（geo-processing.makeResultLayer）；
 * - 服务端重合统计（符号系统提示文案、update-props 重算）；
 * - 客户端把渲染轻量 GeoJSON 合并成气泡要素（layer-sync 聚合显示渲染）。
 *
 * Coincident-point clustering ("cluster display") core: detects coincidence by ground distance (meters) and merges via a grid + union-find.
 * Shared by host and client (pure functions depending only on geojson types):
 * - Detects coincident points when creating a layer to choose the default clustering (geo-processing.makeResultLayer);
 * - Server-side coincident statistics (symbology hint text, update-props recomputation);
 * - Client-side merge of render-light GeoJSON into bubble features (layer-sync cluster display rendering).
 */
import type { Feature, FeatureCollection } from 'geojson'

/** 重合值缺省（米）。 / Default coincidence tolerance (meters). */
export const DEFAULT_CLUSTER_TOLERANCE_M = 100

/** 自动检测重合点的规模上限（要素数）：超过则跳过——大图层走行数阈值聚合路径，不该被创建路径拖慢。 / Upper bound on features for automatic coincidence detection: above it detection is skipped — large layers use the row-count-threshold clustering path and must not slow down layer creation. */
export const AUTO_DETECT_MAX_FEATURES = 200_000

/** 气泡要素上的标记属性名（true = 该要素是重合气泡）。 / Marker property name on bubble features (true = this feature is a coincidence bubble). */
export const CLUSTER_PROP = '__cluster'

/** 气泡要素携带的成员行号（指向 layer.geojson.features 下标）属性名。 / Property name holding the member row indices carried by a bubble feature (indices into layer.geojson.features). */
export const CLUSTER_MEMBERS_PROP = '__members'

/** 气泡 __members 的数量上限（防一次重合爆炸时把行号列表也撑爆；弹窗按需分页取行）。 / Cap on the number of `__members` entries in a bubble (prevents one huge coincidence group from exploding the index list; popups page rows on demand). */
export const CLUSTER_MEMBERS_CAP = 500

export interface CoincidentStats {
  /** 参与判定的点要素总数。 / Total number of point features participating in the check. */
  total: number
  /** 与至少一个其它点重合的要素数。 / Number of features coincident with at least one other point. */
  coincident: number
  /** 重合组数（每组 ≥ 2 个点）。 / Number of coincidence groups (each group has ≥ 2 points). */
  groups: number
}

/** 单个要素的代表坐标（Point 取坐标；MultiPoint 取首个坐标；其余返回 null）。 / Representative coordinate of a single feature (Point uses its coordinate; MultiPoint uses the first one; anything else returns null). */
function pointOf(f: Feature): { lon: number; lat: number } | null {
  const g = f?.geometry
  if (!g) return null
  let lon: number | undefined
  let lat: number | undefined
  if (g.type === 'Point') {
    const c = g.coordinates as number[]
    lon = c?.[0]
    lat = c?.[1]
  } else if (g.type === 'MultiPoint') {
    const c = (g.coordinates as number[][])[0]
    lon = c?.[0]
    lat = c?.[1]
  }
  if (typeof lon !== 'number' || typeof lat !== 'number' || !Number.isFinite(lon) || !Number.isFinite(lat)) return null
  return { lon, lat }
}

/** 是否全部要素都是点（Point / MultiPoint）：只有纯点图层支持「聚合显示」。 / Whether every feature is a point (Point / MultiPoint): only pure point layers support "cluster display". */
export function isPurePointCollection(fc: FeatureCollection): boolean {
  const feats = fc.features ?? []
  return feats.length > 0 && feats.every((f) => {
    const t = f?.geometry?.type
    return t === 'Point' || t === 'MultiPoint'
  })
}

/**
 * 并查集归并：间距 ≤ toleranceMeters 的点要素并入同组。
 * 返回每个要素的组根下标（非点要素 / 无几何为 -1；单点组根即自身）。
 *
 * 网格单元 ≈ 重合值折算的经纬度度数（经度按数据平均纬度折算），扫描 3×3 邻域做
 * 等距圆柱近似距离校验；单点邻域候选超过 64 个时直接整组并查（候选全部落在 ~3×重合值
 * 邻域内，与按精确距离归并在气泡尺度上不可分辨，同时把最坏 O(n²) 压成 O(64n)）。
 *
 * Union-find merge: point features within toleranceMeters of each other join the same group.
 * Returns the group-root index for each feature (non-point / no geometry = -1; a singleton group roots at itself).
 *
 * Grid cells are roughly the tolerance converted to lon/lat degrees (longitude scaled by the data's mean latitude);
 * each point scans its 3×3 neighborhood and validates with an equidistant-cylindrical approximate distance. When a
 * single point's neighborhood has more than 64 candidates, the whole group is unioned directly (all candidates fall
 * within ~3×tolerance, indistinguishable from exact-distance grouping at bubble scale, and it reduces worst-case
 * O(n²) to O(64n)).
 */
export function unionCoincident(fc: FeatureCollection, toleranceMeters: number): Int32Array {
  const feats = fc.features ?? []
  const n = feats.length
  const parent = new Int32Array(n).fill(-1)
  const tol = Number.isFinite(toleranceMeters) && toleranceMeters > 0 ? toleranceMeters : DEFAULT_CLUSTER_TOLERANCE_M
  const lons = new Float64Array(n)
  const lats = new Float64Array(n)
  let pointCount = 0
  let latSum = 0
  for (let i = 0; i < n; i++) {
    const p = pointOf(feats[i]!)
    if (!p) continue
    parent[i] = i
    lons[i] = p.lon
    lats[i] = p.lat
    latSum += p.lat
    pointCount++
  }
  if (pointCount < 2) return parent

  const meanLat = latSum / pointCount
  const cosLat = Math.max(0.05, Math.min(1, Math.cos((meanLat * Math.PI) / 180)))
  const cellLat = tol / 111_320
  const cellLon = tol / (111_320 * cosLat)

  const cells = new Map<string, number[]>()
  for (let i = 0; i < n; i++) {
    if (parent[i]! < 0) continue
    const key = `${Math.floor(lons[i]! / cellLon)}|${Math.floor(lats[i]! / cellLat)}`
    const list = cells.get(key)
    if (list) list.push(i)
    else cells.set(key, [i])
  }

  const find = (x: number): number => {
    let r = x
    while (parent[r]! !== r) r = parent[r]!
    while (parent[x]! !== r) {
      const next = parent[x]!
      parent[x] = r
      x = next
    }
    return r
  }
  const union = (a: number, b: number): void => {
    const ra = find(a)
    const rb = find(b)
    if (ra === rb) return
    if (ra < rb) parent[rb] = ra
    else parent[ra] = rb
  }

  const tolSq = tol * tol
  for (let i = 0; i < n; i++) {
    if (parent[i]! < 0) continue
    const gx = Math.floor(lons[i]! / cellLon)
    const gy = Math.floor(lats[i]! / cellLat)
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const list = cells.get(`${gx + dx}|${gy + dy}`)
        if (!list) continue
        // 候选过多（大群重合点）：全部直接并入，避免 O(n²) 两两校验 / Too many candidates (a large coincidence cluster): union them all directly to avoid O(n²) pairwise checks
        if (list.length > 64) {
          for (const j of list) union(i, j)
          continue
        }
        for (const j of list) {
          if (j === i) continue
          const dLon = (lons[j]! - lons[i]!) * 111_320 * cosLat
          const dLat = (lats[j]! - lats[i]!) * 111_320
          if (dLon * dLon + dLat * dLat <= tolSq) union(i, j)
        }
      }
    }
  }
  // 统一压缩到根，方便调用方直接比较 / Path-compress everything to the root so callers can compare directly
  for (let i = 0; i < n; i++) {
    if (parent[i]! >= 0) parent[i] = find(i)
  }
  return parent
}

/** 重合统计：按重合值计算 total / coincident / groups；非纯点集合返回 null。 / Coincidence statistics: computes total / coincident / groups for the given tolerance; returns null for non-pure-point collections. */
export function coincidentStatsOf(fc: FeatureCollection, toleranceMeters: number): CoincidentStats | null {
  if (!isPurePointCollection(fc)) return null
  const feats = fc.features ?? []
  const roots = unionCoincident(fc, toleranceMeters)
  const sizes = new Map<number, number>()
  let total = 0
  for (let i = 0; i < feats.length; i++) {
    const r = roots[i]!
    if (r < 0) continue
    total++
    sizes.set(r, (sizes.get(r) ?? 0) + 1)
  }
  let coincident = 0
  let groups = 0
  for (const sz of sizes.values()) {
    if (sz >= 2) {
      coincident += sz
      groups++
    }
  }
  return { total, coincident, groups }
}

/** 数量缩写：与 supercluster 的 point_count_abbreviated 风格一致（168 → 168，1200 → 1.2k，3400000 → 3.4M）。 / Abbreviate a count in the same style as supercluster's point_count_abbreviated (168 → 168, 1200 → 1.2k, 3400000 → 3.4M). */
export function abbreviateCount(n: number): string {
  if (!Number.isFinite(n) || n < 1000) return String(Math.max(0, Math.round(n)))
  if (n < 10_000) {
    const v = n / 1000
    return `${v >= 10 ? Math.round(v) : Math.round(v * 10) / 10}k`
  }
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`
  const v = n / 1_000_000
  return `${v >= 10 ? Math.round(v) : Math.round(v * 10) / 10}M`
}

/**
 * 合并重合点（客户端渲染用）：间距 ≤ 重合值的 ≥ 2 个点合并为一个气泡要素
 * （Point 质心 + __cluster / point_count / point_count_abbreviated / __members 行号），
 * 其余要素原样保留。不修改输入；无重合时原样返回同一引用。
 *
 * Merge coincident points (for client-side rendering): groups of ≥ 2 points within the tolerance collapse
 * into one bubble feature (Point centroid + __cluster / point_count / point_count_abbreviated / __members row indices),
 * while other features are kept as-is. Does not mutate the input; returns the same reference when nothing coincides.
 */
export function mergeCoincidentPoints(fc: FeatureCollection, toleranceMeters: number): FeatureCollection {
  const feats = fc.features ?? []
  if (feats.length < 2 || !isPurePointCollection(fc)) return fc
  const roots = unionCoincident(fc, toleranceMeters)
  const groups = new Map<number, number[]>()
  for (let i = 0; i < feats.length; i++) {
    const r = roots[i]!
    if (r < 0) continue
    const arr = groups.get(r)
    if (arr) arr.push(i)
    else groups.set(r, [i])
  }
  const out: Feature[] = []
  let merged = false
  for (let i = 0; i < feats.length; i++) {
    const r = roots[i]!
    if (r < 0) {
      out.push(feats[i]!)
      continue
    }
    const members = groups.get(r)!
    if (r !== i) continue // 组内非根成员：由根位置出气泡 / Non-root member of a group: the bubble is emitted at the root position
    if (members.length < 2) {
      out.push(feats[i]!)
      continue
    }
    merged = true
    let lon = 0
    let lat = 0
    for (const m of members) {
      const p = pointOf(feats[m]!)
      if (p) {
        lon += p.lon
        lat += p.lat
      }
    }
    out.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [lon / members.length, lat / members.length] },
      properties: {
        [CLUSTER_PROP]: true,
        point_count: members.length,
        point_count_abbreviated: abbreviateCount(members.length),
        [CLUSTER_MEMBERS_PROP]: members.slice(0, CLUSTER_MEMBERS_CAP),
      },
    })
  }
  return merged ? { ...fc, features: out } : fc
}
