/**
 * 属性筛选下推（SQL）：把 geo-processing 的 matchSelect 语义翻译成 DuckDB WHERE 子句，并执行全表筛选。
 * Attribute filter pushdown (SQL): translates geo-processing `matchSelect` semantics into a DuckDB WHERE clause and executes full-table filtering.
 *
 * ## 为什么需要 / Why This Is Needed
 * 大图层（`materialized === false`）的 `layer.geojson` **只是上图抽样**（≤ engine.threshold 行，
 * 默认 5 万），真数据在 DuckDB 内存表里。Turf 路线（opSelectByValue）只遍历 geojson，
 * 在 60 万行的 shp 上会**静默**给出"基于 5 万抽样"的结果——命中集看起来完全正常，实际是错的。
 * 下推后由 DuckDB 在全表上执行，`webgis_select_by_value` 命中大图层时自动改道到这里。
 * For large layers (`materialized === false`), `layer.geojson` is **only a display sample** (<= engine.threshold rows,
 * default 50k); the authoritative data lives in the DuckDB in-memory table. The Turf path (`opSelectByValue`) only traverses `geojson`,
 * which on a 600k-row Shapefile would **silently** produce results based on the 50k sample—looking plausible while actually wrong.
 * With pushdown, DuckDB runs against the full table, and `webgis_select_by_value` automatically routes large layers here.
 *
 * ## 语义保真 / Semantic Fidelity
 * `selectWhereSql` 逐条对齐 matchSelect/matchSelect 依赖的 normEq，**包括它们的怪癖**：
 * `selectWhereSql` aligns clause-by-clause with `matchSelect` and its underlying `normEq`, **including their quirks**:
 * - `isNull = (值 == null || 值 === '')`：空字符串在 matchSelect 里也算缺失；
 *   Empty strings are treated as missing in `matchSelect`;
 * - 「数值比较」的前置是**两边都能解析为有限数**：JS `Number()` 不认 `'0x10'`，
 *   且 `Infinity`/`NaN` 不算有限数 → 用 `try_cast` + `isfinite`，不用裸 `CAST`；
 *   Numeric comparison requires **both sides to parse as finite numbers**: `Infinity`/`NaN` are not finite -> use `try_cast` + `isfinite` instead of bare `CAST`;
 * - `gt/gte/lt/lte` 在任一侧非数值时，落到字符串分支的 `default` → **恒 false**；
 *   `gt/gte/lt/lte` fall through to the string branch `default` when either side is non-numeric -> **always false**;
 * - `in` 逐候选走 normEq（先字面量比、再数值比）。normEq 有 `Number(null) === 0` 的强转，
 *   所以候选里出现 `'0'`/`''` 时，NULL 与空字符串也算命中——**这是 JS 行为，如实翻译，不擅自"修正"**，
 *   否则大图层与小图层会给出不同的命中集（那比"口径怪"更糟）。
 *   `in` evaluates each candidate via `normEq` (literal comparison first, then numeric). Because `normEq` coerces `Number(null) === 0`,
 *   NULL and empty string also match when `'0'`/`''` is among candidates—**this JS behavior is faithfully preserved without "fixing" it**,
 *   otherwise large and small layers would return inconsistent result sets.
 *
 * 已知的刻意分歧（见 tests/attr-filter.test.mjs 的 KNOWN_DIVERGENCE）：**进制前缀字符串**
 * ——`'0x10'`/`'0b101'`/`'0o17'` 在 JS 里 `Number()` 能解析成整数，DuckDB 的 `try_cast` 给 NULL，
 * 于是这类值在比较类运算符下 JS 走数值路径、SQL 走文本路径。GIS 属性数据里不出现，不为此加 SQL 分支。
 * 改本文件必须同步跑那个测试。
 * Known intentional divergence (see `KNOWN_DIVERGENCE` in `tests/attr-filter.test.mjs`): **radix-prefixed strings**
 * (`'0x10'`/`'0b101'`/`'0o17'`) parse as integers in JS `Number()` while DuckDB `try_cast` returns NULL,
 * taking the numeric path in JS vs. text path in SQL. Not present in GIS attribute data, so no extra SQL branch is added.
 * Any change to this file must run that test in sync.
 */
import type { FeatureCollection } from 'geojson'
import type { GisLayer, SelectOperator } from '../geo-processing.js'
import type { FullTableAttrFilter } from '../geo-tools-runtime.js'
import type { DuckDbEngine } from './engine.js'
import {
  buildGeomSelect, DUCK_RID, friendlyDuckError, geometryRowsToGeoJSON, quoteIdent, rowsToGeoJSON,
} from './geometry.js'
import type { DuckGeomSpec } from './types.js'
import { escIdent, inlineValue } from './filters.js'
import { geomFamiliesOf, geomFamiliesOfWkb, geometrySampleRows, type GeomFamily } from './sampling.js'

/** 与 matchSelect 的 isNull 对齐：NULL 或空字符串都算缺失。 / Aligns with `matchSelect` `isNull`: both NULL and empty string count as missing. */
function isNullSql(c: string): string {
  return `(${c} IS NULL OR CAST(${c} AS VARCHAR) = '')`
}

/**
 * 与 matchSelect 的「可解析为有限数」对齐：try_cast 成功、非 inf/nan、且不是空字符串。
 * `try_cast('Infinity' AS DOUBLE)` 会成功但 JS 的 Number.isFinite 为 false → 必须加 isfinite。
 * Aligns with `matchSelect` "parsable as finite number": `try_cast` succeeds, not inf/nan, and not empty string.
 * `try_cast('Infinity' AS DOUBLE)` succeeds in DuckDB while JS `Number.isFinite` is false -> `isfinite` is required.
 */
function isNumSql(c: string): string {
  return `(try_cast(${c} AS DOUBLE) IS NOT NULL AND isfinite(try_cast(${c} AS DOUBLE)) AND CAST(${c} AS VARCHAR) <> '')`
}

/** 数值列取值（仅在 isNumSql 为真时有意义）。 / Extract numeric value of column (meaningful only when `isNumSql` holds). */
function numOf(c: string): string {
  return `try_cast(${c} AS DOUBLE)`
}

/**
 * 文本类分支下「值 → 文本」的渲染，对齐 JS 的 `String(x)`。
 * Value-to-text rendering for text branches, aligned with JS `String(x)`.
 *
 * 关键：**取决于列的声明类型，不能用 try_cast 猜**。JS 侧的值来自 Arrow——数值列给 number
 * （`String(12)` = `'12'`），文本列给 string（`String('012')` = `'012'`，前导零保留）。
 * 用 try_cast 去猜会把 VARCHAR 的 `'012'` 也"重渲染"成 `'12'`，静默改掉用户数据的语义。
 * Key rule: **depends on the declared column type; never guess with `try_cast`**. JS values come from Arrow—numeric columns yield numbers
 * (`String(12)` = `'12'`), while text columns yield strings (`String('012')` = `'012'`, preserving leading zeros).
 * Guessing via `try_cast` would re-render VARCHAR `'012'` into `'12'`, silently altering user data semantics.
 *
 * - 数值列：DuckDB `CAST(12.0 AS VARCHAR)` 多出小数尾巴 `'12.0'`，会让 `contains '0'` /
 *   `ends_with '0'` 把整数型 DOUBLE 全算命中 → 整数先转 BIGINT 再转文本。
 *   Numeric columns: DuckDB `CAST(12.0 AS VARCHAR)` adds trailing `'.0'`, causing `contains '0'` / `ends_with '0'`
 *   to falsely match integer-valued DOUBLEs -> cast integers to BIGINT before VARCHAR.
 * - 文本列：原样 CAST，一个字符都不动。
 *   Text columns: CAST as-is without touching any character.
 *
 * 已知残余分歧：`1e-7` 这类极小值 JS 给 `'1e-7'`、DuckDB 给 `'1e-07'`（指数补零）。
 * 属文本类运算符 + 极端浮点的角落，不再特殊处理。
 * Known minor residual difference: tiny numbers like `1e-7` format as `'1e-7'` in JS vs `'1e-07'` in DuckDB (zero-padded exponent).
 * This only affects text operators on extreme floats and is left without special handling.
 */
export function jsTextOf(c: string, kind: ColumnKind): string {
  if (kind === 'text') return `CAST(${c} AS VARCHAR)`
  const n = numOf(c)
  return `(CASE WHEN ${n} = trunc(${n}) AND abs(${n}) < 1e15`
    + ` THEN CAST(CAST(${n} AS BIGINT) AS VARCHAR) ELSE CAST(${c} AS VARCHAR) END)`
}

/** DuckDB 列类型 → 该列的值在 JS 侧是什么（决定文本渲染与数值路径的走向）。 / Map DuckDB column type to its JS-side value kind (controls text rendering and numeric path). */
export function columnKindOf(duckType: string): ColumnKind {
  return /^(U?(TINY|SMALL|BIG|HUGE)?INT|FLOAT|DOUBLE|REAL|DECIMAL|NUMERIC)/i.test(duckType.trim())
    ? 'number'
    : 'text'
}

/** LIKE 元字符转义，配 ESCAPE '\'（否则用户搜 "50%" 会变成通配）。 / Escape LIKE metacharacters for `ESCAPE '\'` (otherwise searching "50%" acts as a wildcard). */
function likeEscape(s: string): string {
  return s.replace(/[\\%_]/g, (m) => `\\${m}`)
}

/**
 * matchSelect 的 in 分支：`value.split(',').map(trim).some(v => normEq(actual, v))`。
 * `!value` 直接 false（空串也是 falsy），与 JS 一致。
 * `in` branch of `matchSelect`: `value.split(',').map(trim).some(v => normEq(actual, v))`.
 * `!value` returns FALSE directly (empty string is falsy), matching JS.
 */
function inSql(c: string, value: string | undefined, kind: ColumnKind): string {
  if (!value) return 'FALSE'
  const parts: string[] = []
  const text = jsTextOf(c, kind)
  for (const cand of value.split(',').map((s) => s.trim())) {
    // normEq 第一步：String(actual) === cand / normEq step 1: String(actual) === cand
    parts.push(`${text} = ${inlineValue(cand)}`)
    // normEq 第二步：两边都能解析为有限数时按数值比 / normEq step 2: compare numerically when both sides parse as finite numbers
    const n = Number(cand)
    if (Number.isFinite(n)) {
      parts.push(`(${isNumSql(c)} AND ${numOf(c)} = ${inlineValue(n)})`)
      // normEq 的强转：Number(null) === Number('') === 0 → 候选为 0 时，NULL/空串也算命中 / normEq coercion: Number(null) === Number('') === 0 -> NULL/empty string also match when candidate is 0
      if (n === 0) parts.push(isNullSql(c))
    }
    // String(null) === 'null'
    if (cand === 'null') parts.push(`${c} IS NULL`)
  }
  return `(${parts.join(' OR ')})`
}

/** 列在 JS 侧的取值形态（由 DuckDB 列类型决定，见 columnKindOf）。 / JS-side value kind of a column (determined by DuckDB column type; see `columnKindOf`). */
export type ColumnKind = 'text' | 'number'

/**
 * 把 matchSelect(field, operator, value) 翻译为 DuckDB WHERE 子句正文（**不带前导 WHERE**）。
 * 返回的子句在任意行上的真值 === matchSelect(该行该列值, operator, value)。
 * Translate `matchSelect(field, operator, value)` into a DuckDB WHERE clause body (**without leading WHERE**).
 * The truth value of the returned clause on any row equals `matchSelect(row[field], operator, value)`.
 *
 * `kind` 必须传实际列类型（用 columnKindOf(duckType) 得到）——它决定文本渲染方式，
 * 猜错会静默改掉数据语义（见 jsTextOf）。
 * `kind` must reflect the actual column type (via `columnKindOf(duckType)`)—it governs text rendering,
 * and guessing wrong silently alters data semantics (see `jsTextOf`).
 */
export function selectWhereSql(
  field: string,
  operator: SelectOperator,
  value: string | undefined,
  kind: ColumnKind,
): string {
  const c = escIdent(field)
  // is_null / not_null / in 在 matchSelect 里先于 isNull 短路返回，单独处理。 / is_null / not_null / in short-circuit before the isNull check in matchSelect, handled first.
  if (operator === 'is_null') return isNullSql(c)
  if (operator === 'not_null') return `(NOT ${isNullSql(c)})`
  if (operator === 'in') return inSql(c, value, kind)

  // 比较类运算符：null/'' 一律不命中（matchSelect 的 `if (isNull) return false`）。 / Comparison operators: null/'' never match (`if (isNull) return false` in matchSelect).
  const notNull = `(NOT ${isNullSql(c)})`
  const v = value
  // vn：JS 侧 `value === undefined || value === '' ? NaN : Number(value)` / vn: JS-side `value === undefined || value === '' ? NaN : Number(value)`
  const vn = v === undefined || v === '' ? NaN : Number(v)
  const vnFinite = Number.isFinite(vn)
  const textOf = (): string => jsTextOf(c, kind)

  switch (operator) {
    case 'eq':
      // an===vn（数值路径）或 s===value（文本路径）；`an` 非有限时只走文本路径。 / an===vn (numeric path) or s===value (text path); text path only when `an` is non-finite.
      return vnFinite
        ? `(${notNull} AND ((${isNumSql(c)} AND ${numOf(c)} = ${inlineValue(vn)}) OR ((NOT ${isNumSql(c)}) AND ${textOf()} = ${inlineValue(v)})))`
        : `(${notNull} AND ${textOf()} = ${inlineValue(v ?? '')})`
    case 'neq':
      // an!==vn（数值路径）或 s!==value（文本路径） / an!==vn (numeric path) or s!==value (text path)
      return vnFinite
        ? `(${notNull} AND ((${isNumSql(c)} AND ${numOf(c)} <> ${inlineValue(vn)}) OR ((NOT ${isNumSql(c)}) AND ${textOf()} <> ${inlineValue(v)})))`
        : `(${notNull} AND ${textOf()} <> ${inlineValue(v ?? '')})`
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      // 任一侧非数值 → JS 落到字符串分支的 default → 恒 false / If either side is non-numeric -> JS falls through to string branch default -> always false
      if (!vnFinite) return 'FALSE'
      const op = operator === 'gt' ? '>' : operator === 'gte' ? '>=' : operator === 'lt' ? '<' : '<='
      return `(${notNull} AND ${isNumSql(c)} AND ${numOf(c)} ${op} ${inlineValue(vn)})`
    }
    case 'contains':
    case 'starts_with':
    case 'ends_with': {
      // matchSelect：`value !== undefined && String(actual).op(value)` / matchSelect: `value !== undefined && String(actual).op(value)`
      if (v === undefined) return 'FALSE'
      const esc = likeEscape(v)
      const pattern = operator === 'contains' ? `%${esc}%` : operator === 'starts_with' ? `${esc}%` : `%${esc}`
      return `(${notNull} AND ${textOf()} LIKE ${inlineValue(pattern)} ESCAPE '\\')`
    }
    default:
      return 'FALSE'
  }
}

/** 属性筛选全表执行结果（成功）。 / Successful result of full-table attribute filtering. */
export interface AttrFilterOk {
  ok: true
  /** 全表命中行数。 / Total number of matched rows across the full table. */
  count: number
  /** 结果 DuckDB 表名（新图层持有，可继续链式筛选）。 / Result DuckDB table name (owned by the new layer for chained filtering). */
  table: string
  /** 上图用 geojson（仍可能只是抽样——与 webgis_filter_layer 同口径）。 / Display GeoJSON (may still be a sample—consistent with `webgis_filter_layer`). */
  geojson: FeatureCollection
  duckGeom?: DuckGeomSpec
  duckCoords?: { lon: string; lat: string }
  message: string
}

export type AttrFilterResult = AttrFilterOk | { ok: false; message: string }

/**
 * 在图层所持 DuckDB 内存表的**全表**上按属性筛选，物化结果表 + 产出上图 geojson。
 * Filter by attribute across the **full** DuckDB in-memory table of a layer, materializing a result table and producing display GeoJSON.
 *
 * 与 webgis_filter_layer 共用同一套「结果表 + 抽样上图」口径：命中的行全部留在结果表里
 * （可继续链式筛选 / 全量统计），上图只取 ≤ engine.threshold 行（多几何族按族分层抽样）。
 * 调用方负责把返回的 table/geojson 挂到新图层上。
 * Shares the same "result table + sampled display" contract as `webgis_filter_layer`: all matched rows stay in the result table
 * (for chained filtering / full statistics), while map display takes <= `engine.threshold` rows (stratified by geometry family).
 * The caller attaches the returned `table`/`geojson` onto the new layer.
 */
export async function duckAttrFilter(
  engine: DuckDbEngine,
  layer: GisLayer,
  field: string,
  operator: SelectOperator,
  value: string | undefined,
): Promise<AttrFilterResult> {
  if (!layer.duckTable) return { ok: false, message: '图层没有完整数据表' }
  try {
    const cols = await engine.describe(layer.duckTable)
    const col = cols.find(c => c.name === field)
    if (!col) return { ok: false, message: `字段 ${field} 不存在` }
    return filterDuckLayer(engine, layer, `WHERE ${selectWhereSql(field, operator, value, columnKindOf(col.type))}`)
  } catch (err) { return { ok: false, message: `筛选失败: ${friendlyDuckError(err)}` } }
}

/** 全表谓词筛选共用的结果表构造与抽样，调用方接管返回表。 / Shared result-table creation and sampling for full-table predicate filters; caller takes ownership of the returned table. */
export async function filterDuckLayer(engine: DuckDbEngine, layer: GisLayer, whereClause: string): Promise<AttrFilterResult> {
  const base = layer.duckTable
  if (!base) return { ok: false, message: `图层 ${layer.id} 没有 DuckDB 内存表` }
  const geom = layer.duckGeom
  const coords = layer.duckCoords
  if (!geom && !coords) return { ok: false, message: `图层 ${layer.id} 缺经纬度/几何列信息` }

  const resTable = engine.nextTableName()
  try {
    const count = await engine.createFilterTable(resTable, base, whereClause)
    const cap = Math.min(count, engine.threshold)
    let fc: FeatureCollection
    if (geom) {
      // 几何列图层：结果表的几何列沿用原格式（geometry / wkb / wkt），重新投影成 geojson。 / Geometry-column layer: result table preserves original geometry format (geometry / wkb / wkt) and reprojects to GeoJSON.
      const attrs = (await engine.describe(resTable))
        .filter((col) => col.name !== geom.column && col.name !== DUCK_RID)
        .map((col) => col.name)
      const selList = [...attrs.map((a) => quoteIdent(a)), buildGeomSelect(geom.column, geom.format, geom.sourceCrs)].join(', ')
      // 多几何族按族分层抽样：每族都上图，避免只画主族（与 loadVectorSourceData 同口径）。 / Stratified sampling across geometry families: ensure every family appears on the map rather than only the dominant one (same as loadVectorSourceData).
      const families: GeomFamily[] = geom.format === 'geometry'
        ? await geomFamiliesOf(engine, resTable, geom.column)
        : geom.format === 'wkb'
          ? await geomFamiliesOfWkb(engine, resTable, geom.column)
          : []
      const colToGeom = geom.format === 'wkb' ? (col: string) => `ST_GeomFromWKB(${quoteIdent(col)})` : undefined
      const rows = await geometrySampleRows(engine, resTable, selList, geom.column, families, cap, colToGeom)
      fc = geometryRowsToGeoJSON(rows, attrs)
    } else {
      const rows = await engine.query(resTable, cap > 0 ? `LIMIT ${cap}` : '')
      fc = rowsToGeoJSON(rows, coords!.lon, coords!.lat)
    }
    return {
      ok: true,
      count,
      table: resTable,
      geojson: fc,
      ...(geom ? { duckGeom: geom } : {}),
      ...(coords ? { duckCoords: coords } : {}),
      message: `命中 ${count} 行，上图 ${fc.features.length} 行`,
    }
  } catch (err) {
    // 失败要 DROP 掉半成品结果表，否则内存表泄漏（引擎 LRU 只按上限驱逐）。 / Drop partial result table on failure to avoid leaking in-memory tables (engine LRU only evicts on row cap).
    await engine.dropTable(resTable).catch(() => {})
    return { ok: false, message: `筛选失败: ${friendlyDuckError(err)}` }
  }
}

/**
 * 组装 turf 域要用的 `FullTableAttrFilter`（host 在 registerGeoTools 的 deps 里注入）。
 * Assemble `FullTableAttrFilter` for the Turf tool domain (injected by host via `registerGeoTools` deps).
 *
 * `getEngine` 是**惰性取值**——注册工具时 DuckDB 引擎可能还没建（首次用到才 getDuckDb()），
 * 传值会在插件启动期就把引擎拉起来。测试与 index.ts 共用这一份，避免两边各写一份接线。
 * `getEngine` is **lazily evaluated**—DuckDB engine may not exist at tool registration time (`getDuckDb()` initializes on first use),
 * and passing an eager instance would spin up the engine at plugin startup. Shared by tests and `index.ts` to avoid duplicate wiring.
 */
export function createFullTableAttrFilter(getEngine: () => DuckDbEngine): FullTableAttrFilter {
  return async (layer, field, operator, value) => {
    const res = await duckAttrFilter(getEngine(), layer, field, operator as SelectOperator, value)
    if (!res.ok) return res
    return {
      ok: true,
      count: res.count,
      table: res.table,
      geojson: res.geojson,
      message: res.message,
      extra: {
        duckTable: res.table,
        ...(res.duckGeom ? { duckGeom: res.duckGeom } : {}),
        ...(res.duckCoords ? { duckCoords: res.duckCoords } : {}),
        totalCount: res.count,
      },
    }
  }
}
