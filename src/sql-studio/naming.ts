/**
 * SQL Console 标识符命名与列元数据辅助。
 * Identifier naming and column metadata helpers for SQL Console.
 */
import { detectCoordColumns } from '../duckdb/geometry.js'
import type { ColumnMeta } from './types.js'

/** 名称 → 小写 ASCII 蛇形 slug（非 ASCII 字符移除）。 / Name -> lowercase ASCII snake slug (non-ASCII stripped). */
export function slugifySqlName(name: string): string {
  const base = String(name ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x00-\x7f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_{2,}/g, '_')
  if (!base) return ''
  const prefixed = /^[0-9]/.test(base) ? `t_${base}` : base
  return prefixed.slice(0, 48).replace(/_+$/g, '')
}

/**
 * 在已占用集合内分配唯一 sqlName：优先 slug(base)，否则 fallbackPrefix；冲突追加 _2, _3…
 * 分配成功后写入 used（小写）。
 */
export function allocateSqlName(used: Set<string>, base: string, fallbackPrefix: string): string {
  let candidate = slugifySqlName(base)
  if (!candidate) {
    let n = 1
    while (used.has(`${fallbackPrefix}_${n}`)) n++
    used.add(`${fallbackPrefix}_${n}`)
    return `${fallbackPrefix}_${n}`
  }
  if (!used.has(candidate)) {
    used.add(candidate)
    return candidate
  }
  let n = 2
  while (used.has(`${candidate}_${n}`)) n++
  const finalName = `${candidate}_${n}`.slice(0, 64)
  used.add(finalName)
  return finalName
}

/** 释放名称（移除失败时回滚）。 / Release a name (rollback on failure). */
export function releaseSqlName(used: Set<string>, name: string): void {
  used.delete(name.toLowerCase())
}

export interface ColumnMetaResult {
  columns: ColumnMeta[]
  geometryColumn?: string
  coordColumns?: { lon: string; lat: string }
  spatial: boolean
}

/** 从 DESCRIBE 结果构造 ColumnMeta 列表并识别几何列 / 经纬度列。 */
export function buildColumnMeta(
  desc: Array<{ name: string; type: string }>,
  opts: { geometryColumn?: string | null; coordColumns?: { lon: string | null; lat: string | null } | null } = {},
): ColumnMetaResult {
  const names = desc.map((c) => c.name)
  let geomCol: string | undefined
  if (opts.geometryColumn && names.includes(opts.geometryColumn)) {
    geomCol = opts.geometryColumn
  } else {
    const byType = desc.find((c) => /^GEOMETRY/i.test(c.type.trim()))
    if (byType) geomCol = byType.name
  }
  let coord = opts.coordColumns && opts.coordColumns.lon && opts.coordColumns.lat
    ? { lon: opts.coordColumns.lon, lat: opts.coordColumns.lat }
    : null
  if (!coord) {
    const detected = detectCoordColumns(names)
    if (detected.lon && detected.lat) coord = { lon: detected.lon, lat: detected.lat }
  }
  const columns: ColumnMeta[] = desc.map((c) => {
    let role: ColumnMeta['role'] = 'other'
    if (geomCol && c.name === geomCol) role = 'geometry'
    else if (/^GEOMETRY/i.test(c.type.trim())) role = 'geometry'
    else if (coord && c.name === coord.lon) role = 'lon'
    else if (coord && c.name === coord.lat) role = 'lat'
    return { name: c.name, type: c.type, role }
  })
  const effectiveGeom = geomCol ?? columns.find((c) => c.role === 'geometry')?.name
  return {
    columns,
    ...(effectiveGeom ? { geometryColumn: effectiveGeom } : {}),
    ...(coord ? { coordColumns: coord } : {}),
    spatial: !!effectiveGeom || !!coord,
  }
}

/** 将任意查询结果列定义映射为带 role 的 ColumnMeta。 */
export function columnMetaFromQueryColumns(cols: Array<{ name: string; type: string }>): ColumnMeta[] {
  return buildColumnMeta(cols).columns
}

/** 类型是否数值类型（客户端镜像逻辑 / 服务端判定）。 */
export function isNumericSqlType(type: string): boolean {
  return /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|FLOAT|DOUBLE|REAL|DECIMAL|NUMERIC)/i.test(type.trim())
}

/** 类型是否几何类型。 */
export function isGeometrySqlType(type: string): boolean {
  return /^GEOMETRY/i.test(type.trim())
}
