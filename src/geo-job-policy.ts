/**
 * 隔离执行的**策略层**:超时预算、是否值得隔离、worker 资源上限。
 *
 * 纯函数,不碰 worker / Cordis / DuckDB —— 所以可以脱离执行器单测,也是 14 个调用点
 * 唯一该读策略的地方(调用点只负责把 `scale` 报上来)。
 *
 * ## 为什么需要"该不该隔离"这一层
 * worker 隔离换来"不冻结事件循环",但要付固定成本:**冷启动往返 ≈ 169ms**(实测中位,
 * 含新建 worker + 重载整棵 @turf 依赖树 + 冷 isolate 无 JIT 预热),外加跨线程搬运数据。
 *
 * 实测 20 万面 simplify(修复编解码的 O(n²) 之后):
 * ```
 * 主线程直算 706ms  |  走 worker 2.26s(encode 249 + decode 184 + 计算 769 + encode 211 + decode 160 + 冷启动 169)
 * ```
 * 即 worker 慢约 3×,但**不冻结事件循环**。而在中小规模上同步耗时远低于 169ms,
 * 隔离纯属凭空加延迟 —— 这才是"该不该隔离"这一层存在的理由。
 *
 * ## 阈值的性质(已实测标定)
 * `GEO_JOB_GATE` 的数字由 `bench-geo-jobs.mjs` / `bench-gate-calibrate.mjs` 量出,
 * 判据是"主线程耗时首次越过 169ms 的规模"。它们决定**快慢**,不决定**对错** ——
 * 调错了只会亏性能,不会算错。换机器/换数据形态后需要重新标定。
 *
 * Policy layer for isolated (worker) execution: timeout budgets, whether isolation is worth it, and worker
 * resource caps. Pure functions that never touch worker / Cordis / DuckDB, so they are unit-testable without an
 * executor and are the only place the 14 call sites should read policy from (call sites just report `scale`).
 *
 * ## Why a "should we isolate?" layer is needed
 * Worker isolation buys "no event-loop freeze" but costs a fixed **cold-start round trip of ~169ms** (measured
 * median: spawning a worker, reloading the whole @turf dependency tree, plus a cold isolate with no JIT warm-up),
 * on top of cross-thread data transfer.
 *
 * Measured for simplify on 200k polygons (after fixing the O(n^2) codec):
 * ```
 * main thread 706ms  |  via worker 2.26s (encode 249 + decode 184 + compute 769 + encode 211 + decode 160 + cold start 169)
 * ```
 * The worker is ~3x slower but **does not freeze the event loop**. At small/medium sizes the synchronous cost is
 * far below 169ms, where isolation only adds latency — that is exactly why this layer exists.
 *
 * ## Nature of the thresholds (empirically calibrated)
 * The `GEO_JOB_GATE` numbers come from `bench-geo-jobs.mjs` / `bench-gate-calibrate.mjs`; the criterion is "the
 * scale at which main-thread time first crosses 169ms". They affect **speed, not correctness** — a wrong value
 * costs performance, never a wrong answer. Recalibrate after changing machines or data shapes.
 */
import { cpus } from 'node:os'
import type { GeoJobKind, GeoWorkerJob } from './geo-job-ops.js'
import { regularGridCellCount } from './geo-processing.js'

// ---------------------------------------------------------------------------
// 超时预算:工具声明 与 worker 预算必须同源 / Timeout budget: the tool declaration and the worker budget must share one source
// ---------------------------------------------------------------------------

/**
 * 工具声明的超时预算(`defineTool({ timeoutMs })` 唯一该取的值)。
 *
 * 原先 14 个调用点直接写 `28_000` / `58_000` / `118_000`,恰好等于各自 `timeoutMs − 2000`,
 * 但**没有任何机制维系这个关系** —— 改大 timeoutMs 却忘了改字面量,内层就会先超时并报
 * "计算超过 28 秒",而宿主其实批了更大的预算。现在两者同源,关系由构造保证。
 *
 * Timeout budget declared to the tool (the only value `defineTool({ timeoutMs })` should use).
 * The 14 call sites used to hard-code `28_000` / `58_000` / `118_000`, exactly `timeoutMs - 2000` each, with
 * **nothing enforcing the relation**: raising timeoutMs but forgetting the literal made the inner layer time
 * out first and report "computation exceeded 28s" even though the host had granted a bigger budget. Both values
 * now come from one source, so the relation holds by construction.
 */
export const GEO_TOOL_TIMEOUTS = {
  /** 几何变换类(buffer/simplify/dissolve/overlay/join)。 / Geometry transforms (buffer/simplify/dissolve/overlay/join). */
  op: 30_000,
  /** 空间统计类(核密度/最近邻/全局莫兰/Getis-Ord)。 / Spatial statistics (kernel density / nearest neighbor / global Moran / Getis-Ord). */
  stat: 60_000,
  /** 带置换检验的局部莫兰(最贵)。 / Local Moran with permutation test (the most expensive). */
  local: 120_000,
} as const

/** 工具预算与 worker 预算之间留的余量(ms)。 / Headroom (ms) between the tool budget and the worker budget. */
export const GEO_JOB_HEADROOM_MS = 2000

/**
 * worker 预算 = 工具预算 − 余量。
 * 让 **worker 先超时、工具层后超时**:前者能给出可读的中文归因,后者是框架兜底。
 *
 * Worker budget = tool budget - headroom.
 * This makes the **worker time out first and the tool layer after it**: the former can give a readable
 * explanation, the latter is the framework's last resort.
 */
export function workerBudget(toolTimeoutMs: number): number {
  return Math.max(1, toolTimeoutMs - GEO_JOB_HEADROOM_MS)
}

/** 超时原因的错误码(传给 `dsh-timeout` 的 `deadline`/`timeoutOf`,用于区分"我们的超时"与"上游取消")。 / Error code for timeout reasons (passed to `dsh-timeout`'s `deadline`/`timeoutOf` to tell our timeouts apart from upstream cancellation). */
export const GEO_JOB_TIMEOUT_CODE = 'WEBGIS_GEO_JOB'

// ---------------------------------------------------------------------------
// worker 资源上限 / Worker resource caps
// ---------------------------------------------------------------------------

/**
 * worker 的 V8 老生代上限(MB)。
 *
 * ⚠️ **这是被实测证伪过一次的值**:曾经设 1024,而宿主约 4288MB —— 于是 worker 侧的实际
 * 可用堆只有 1120MB,20 万面(插件自己 PostGIS 上限量级)在**任何 turf 代码跑起来之前**
 * 就 `ERR_WORKER_OUT_OF_MEMORY`,而改动前主线程是能算完的。这是回归,不是新边界。
 *
 * 现在取接近宿主默认。**但这只是止血**:若那 602MB 是图层本身而非克隆副本,提高上限只是
 * 把 OOM 推远。真正的解法是扁平转移(去掉"两侧各存一份"的 2× 峰值),待实测确认。
 *
 * V8 old-generation heap cap for a worker (MB).
 *
 * WARNING, this value was **falsified by measurement once**: it used to be 1024 while the host had ~4288MB,
 * leaving only 1120MB of usable worker heap, so 200k polygons (the plugin's own PostGIS-scale limit) hit
 * `ERR_WORKER_OUT_OF_MEMORY` **before any turf code ran**, even though the main thread had finished it before
 * the change. That was a regression, not a new boundary.
 *
 * It now sits near the host default. **This only stops the bleeding**: if those 602MB are the layer itself
 * rather than a cloned copy, raising the cap merely pushes the OOM further out. The real fix is flat transfer
 * (removing the 2x peak of keeping a copy on each side) and awaits measurement.
 */
export const GEO_WORKER_HEAP_MB = Number(process.env.WEBGIS_GEO_WORKER_HEAP_MB) || 4096

/** worker 的新生代上限(MB)。扁平解码是分配密集型的,64 会让 scavenge 过于频繁。 / V8 young-generation cap for a worker (MB); flat decoding is allocation-heavy, and 64 makes scavenges too frequent. */
export const GEO_WORKER_YOUNG_MB = 128

/** 同时运行的 worker 上限。原先无限制:N 个会话同时跑 20 万面 = N × 数 GB。 / Cap on concurrently running workers. Previously unlimited: N sessions each running 200k polygons = N x several GB. */
export const GEO_JOB_MAX_CONCURRENCY = Math.max(1, Math.min(4, (cpus().length || 2) - 1))

// ---------------------------------------------------------------------------
// 规模门控 / Scale gating
// ---------------------------------------------------------------------------

/**
 * 门控判据的含义(阈值数字都指这个量):
 * - `features`:单图层的要素数。二次方/超线性算子(统计类、拓扑类)按它判。
 * - `pairs`:`a 的要素数 × b 的要素数`。双图层算子按它判 —— 它们的成本随两个输入一起涨,
 *   只看其中一层会严重低估。⚠️ 注意 `opODMatrix` 的 `maxPairs` **只钳输出对数、不钳内层
 *   打分循环**,所以那里也不能看 maxPairs。
 * - `cells`:规则格网的格子数。它**与图层无关**,由 bbox + cellSize 直接决定。
 *
 * Meaning of each gating metric (all threshold numbers refer to it):
 * - `features`: feature count of a single layer; used for quadratic/superlinear operators (statistics, topology).
 * - `pairs`: `features of a x features of b`; used for two-layer operators, whose cost grows with both inputs,
 *   so looking at one layer alone badly underestimates. Note that `opODMatrix`'s `maxPairs` **only clamps the
 *   output pair count, not the inner scoring loop**, so maxPairs must not be used as the metric there.
 * - `cells`: cell count of a regular grid; **independent of layers**, determined by bbox + cellSize.
 */
export type GateMetric = 'features' | 'pairs' | 'cells'

export interface GateRule {
  metric: GateMetric
  /** 达到或超过此值就走 worker(隔离)。低于它主线程直算更快。 / At or above this value the job goes to a worker (isolation); below it the main thread is faster. */
  min: number
}

/**
 * 每个 job kind 的门控阈值。
 *
 * ## 这些数字是**实测**标定的,不是估的
 * 判据:隔离一次的固定成本 = worker 冷启动往返 ≈ **169ms**(实测中位)。
 * 主线程耗时越过它,冻结就比隔离更贵,该隔离;低于它,隔离纯粹是加延迟。
 * 各 op 的耗时由 `bench-gate-calibrate.mjs` / `bench-geo-jobs.mjs` 在合成数据上量出。
 *
 * ## ⚠️ 首版全猜错了,两个方向都有(记录在此以免重蹈)
 * | kind | 实测越线 | 首版设定 | 错向 |
 * |---|---|---|---|
 * | buffer | ~600 面 | 20,000 | **高 33×** |
 * | dissolve | ~160,000 面 | 2,000 | **低 80×** |
 * | simplify | ~65,000 面 | 20,000 | 低 3× |
 * | spatialJoin | 900 万 pairs 仅 67ms | 200,000 | **低 45×** |
 * | selectByLocation | ~300 万 pairs | 200,000 | 低 15× |
 * | voronoi | >20,000 点仅 55ms | 2,000 | 低 10× |
 * | regularGrid | 20,000 格仅 2ms | 2,000 | **低 500×** |
 * | localMoran | 500 点就要 3.51s | 2,000 | 低 ≥4× |
 * 根因:**同一"规模"下各算子的成本能差 3 个数量级** —— `buffer` 1000 面 272ms,
 * 而 `dissolve` 20000 面只要 9.9ms、`regularGrid` 20000 格只要 2ms。
 * 凭"线性/二次方"的印象分档必然错。
 *
 * ## 仍未标定的
 * `clip` 借用 union 的量级(同族实现);`getisOrd` 按 moran(knn) 同档。
 * 换机器/换数据形态后这些数会变 —— 阈值调错只影响快慢,不影响对错。
 *
 * Gating thresholds per job kind.
 *
 * ## These numbers are **measured**, not estimated
 * Criterion: the fixed cost of isolating once = worker cold-start round trip ~ **169ms** (measured median).
 * Above it, freezing costs more than isolating, so isolate; below it, isolation only adds latency.
 * Per-op timings were measured on synthetic data by `bench-gate-calibrate.mjs` / `bench-geo-jobs.mjs`.
 *
 * ## WARNING: the first version guessed every number wrong, in both directions (recorded here to avoid repeating it)
 * | kind | measured crossover | first version | error direction |
 * |---|---|---|---|
 * | buffer | ~600 polygons | 20,000 | **33x too high** |
 * | dissolve | ~160,000 polygons | 2,000 | **80x too low** |
 * | simplify | ~65,000 polygons | 20,000 | 3x too low |
 * | spatialJoin | 9M pairs in only 67ms | 200,000 | **45x too low** |
 * | selectByLocation | ~3M pairs | 200,000 | 15x too low |
 * | voronoi | >20,000 points in only 55ms | 2,000 | 10x too low |
 * | regularGrid | 20,000 cells in only 2ms | 2,000 | **500x too low** |
 * | localMoran | 3.51s for 500 points | 2,000 | >=4x too low |
 * Root cause: **at the same "scale" operator costs differ by 3 orders of magnitude** — `buffer` on 1000
 * polygons takes 272ms, while `dissolve` on 20000 polygons takes 9.9ms and `regularGrid` on 20000 cells 2ms.
 * Bucketing by a "linear/quadratic" impression is bound to be wrong.
 *
 * ## Not yet calibrated
 * `clip` borrows union's magnitude (same-family implementation); `getisOrd` reuses moran(knn)'s tier.
 * These numbers shift with machine and data shape — a wrong threshold affects speed only, not correctness.
 */
export const GEO_JOB_GATE: Record<GeoJobKind, GateRule> = {
  // turf buffer 极贵:1000 面就 272ms、20k 面 3.05s。这是最该隔离的一个。 / turf buffer is very expensive: 272ms for 1000 polygons, 3.05s for 20k — the prime candidate for isolation.
  buffer: { metric: 'features', min: 500 },
  // dissolve 出乎意料地便宜:20k 面 9.9ms、100k 面 104ms → 到十几万才值得隔离 / dissolve is unexpectedly cheap: 9.9ms for 20k polygons, 104ms for 100k — isolation only pays off past ~150k
  dissolve: { metric: 'features', min: 100_000 },
  simplify: { metric: 'features', min: 50_000 },
  // 双图层拓扑实测交叉点 9 万~12 万 pairs(union 90k=150ms / 1M=363ms) / Two-layer topology measured crossover: 90k-120k pairs (union 90k=150ms / 1M=363ms)
  union: { metric: 'pairs', min: 100_000 },
  intersect: { metric: 'pairs', min: 80_000 },
  difference: { metric: 'pairs', min: 100_000 },
  clip: { metric: 'pairs', min: 100_000 }, // 同族实现，借 union 的量级 / Same-family implementation, borrows union's magnitude
  // spatialJoin 有 bbox 预过滤:900 万 pairs 也只要 67ms → 现实数据下几乎不该隔离。 / spatialJoin pre-filters by bbox: 9M pairs still take only 67ms, so with real data it almost never needs isolation.
  // 设成很大是**有意**的:让它实际处于关闭状态,而不是凭空制造延迟。 / The huge value is **intentional**: it keeps isolation effectively disabled instead of inventing latency.
  spatialJoin: { metric: 'pairs', min: 20_000_000 },
  selectByLocation: { metric: 'pairs', min: 2_000_000 },
  // 输出型:voronoi 20k 点 55ms;规则格网生成近乎免费(20k 格 2ms)， / Output-type ops: voronoi on 20k points takes 55ms; regular grid generation is nearly free (2ms for 20k cells).
  // 它的硬上限(MAX_REGULAR_GRID_CELLS)才是防线，门控几乎不需要介入。 / Its hard cap (MAX_REGULAR_GRID_CELLS) is the real defense; gating hardly needs to get involved.
  voronoi: { metric: 'features', min: 20_000 },
  regularGrid: { metric: 'cells', min: 1_000_000 },
  // 核密度:点数 × 格数,格数上限 40000,所以点数阈值要压低(2000 点 109ms) / Kernel density: points x cells with a 40000-cell cap, so the point threshold must be low (2000 points = 109ms)
  kernelDensity: { metric: 'features', min: 3_000 },
  // 二次方统计(权重矩阵 O(n²)):ann 500=32ms / 2000=496ms;moran(knn) 500=45ms / 1500=429ms / Quadratic statistics (weight matrix O(n^2)): ann 500=32ms / 2000=496ms; moran(knn) 500=45ms / 1500=429ms
  ann: { metric: 'features', min: 1_000 },
  moran: { metric: 'features', min: 1_000 },
  getisOrd: { metric: 'features', min: 1_000 },
  // ⚠️ localMoran 异常昂贵:500 点就要 3.51 秒(同规模 moran 只要 45ms,差 78×)。 / localMoran is extremely expensive: 3.51s for just 500 points (moran at the same scale takes 45ms, a 78x gap).
  // 这个量级不是门控能解决的,而是该算子自身的性能问题(见待办)。门控只能尽量把它推走。 / This magnitude is not something gating can fix — it is a performance problem in the operator itself (see TODO); gating can only push it away.
  localMoran: { metric: 'features', min: 200 },
}

/**
 * 图层的**真实**规模。
 *
 * ⚠️ 必须用 `totalCount ?? featureCount`,**不能用 featureCount**:抽样层(大 DuckDB 图层)
 * 的 `featureCount` 只是上图子集(≤5 万),`totalCount` 才是真实行数。用错会把最大的图层
 * 判成小的、**恰好跳过隔离** —— 与意图正好相反。
 *
 * (统计类工具对抽样层是"警告而非拒绝",所以抽样层确实会走到这里。)
 *
 * The layer's **true** scale.
 *
 * WARNING: always use `totalCount ?? featureCount`, **never featureCount alone**: for sampled layers (large
 * DuckDB layers) `featureCount` is only the mapped subset (<=50k) while `totalCount` is the real row count.
 * Using the wrong one classifies the largest layer as small and **exactly skips isolation** — the opposite of
 * the intent. (Statistics tools warn rather than reject on sampled layers, so sampled layers do reach here.)
 */
export function layerScale(layer: { featureCount: number; totalCount?: number }): number {
  return layer.totalCount ?? layer.featureCount
}

/**
 * 兜底估算:job 自身能看到的规模。
 *
 * ⚠️ **只用于没有图层元数据的场合**(单测、`geojson` 型 job)。图层型 job 请由调用点传
 * 真实规模(`layerScale`),否则抽样层会被低估 —— 这就是本函数不能单独承担门控的原因。
 *
 * Fallback estimate: the scale visible from the job itself.
 *
 * WARNING: **only for cases without layer metadata** (unit tests, `geojson`-type jobs). Layer-based jobs must
 * receive the true scale (`layerScale`) from the call site, otherwise sampled layers are underestimated —
 * which is why this function cannot gate on its own.
 */
export function estimateScale(job: GeoWorkerJob): number {
  const n = (g: { geojson: GeoJSON.FeatureCollection }): number => g.geojson.features.length
  const fc = (g: GeoJSON.FeatureCollection): number => g.features.length
  switch (job.kind) {
    case 'clip':
    case 'intersect':
    case 'difference':
    case 'union':
      return n(job.a) * n(job.b)
    case 'spatialJoin':
      return n(job.target) * n(job.join)
    case 'selectByLocation':
      return job.overlay ? n(job.layer) * n(job.overlay) : n(job.layer)
    case 'buffer':
    case 'dissolve':
    case 'simplify':
    case 'voronoi':
      return n(job.layer)
    case 'regularGrid':
      // 与算子用**同一条公式**（同一个 `regularGridCellCount`），不可能分叉 / Uses the **same formula** as the operator (`regularGridCellCount`), so the two can never diverge
      return regularGridCellCount(job.bbox, job.cellSize, job.unit)
    default:
      return fc(job.geojson)
  }
}

/** 门控决策结果(带理由,便于测试与排障时看清"为什么走了这条路")。 / Gating decision (with a reason, so tests and debugging can see why this path was taken). */
export interface IsolationDecision {
  isolate: boolean
  /** 实际用于比较的规模值。 / The scale value actually compared against the threshold. */
  scale: number
  /** 该 kind 的门控规则。 / Gating rule for this kind. */
  rule: GateRule
  reason: string
}

/**
 * 判断一个 job 该不该丢进 worker。
 *
 * @param job 任务
 * @param scale 调用点报上来的**真实**规模(见 `layerScale`)。缺省时退回 `estimateScale(job)`,
 *   那在抽样层上会低估 —— 所以生产路径必须传。
 * @param overrideMin 测试用:覆盖该 kind 的阈值(避免为了覆盖隔离路径去造几十万要素的真数据)。
 *
 * Decide whether a job should be pushed into a worker.
 * @param job The job.
 * @param scale The **true** scale reported by the call site (see `layerScale`). Defaults to `estimateScale(job)`,
 *   which underestimates sampled layers — so production paths must pass it.
 * @param overrideMin Test-only override of the kind's threshold (avoids building hundreds of thousands of
 *   features just to cover the isolation path).
 */
export function shouldIsolate(job: GeoWorkerJob, scale?: number, overrideMin?: number): IsolationDecision {
  const rule = GEO_JOB_GATE[job.kind]
  const min = overrideMin ?? rule.min
  const effective = scale ?? estimateScale(job)
  const isolate = effective >= min
  return {
    isolate,
    scale: effective,
    rule,
    reason: isolate
      ? `${job.kind} 规模 ${effective} ≥ 阈值 ${min}(${rule.metric})→ 隔离执行`
      : `${job.kind} 规模 ${effective} < 阈值 ${min}(${rule.metric})→ 主线程直算`,
  }
}
