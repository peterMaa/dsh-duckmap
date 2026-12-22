/**
 * 新建文档模板（查询 / 笔记本 / 看板）与默认文件名生成。
 * New-document templates (query / notebook / dashboard) and default file-name helpers.
 */
import {
  NB_FORMAT,
  DASH_FORMAT,
  DOC_SCHEMA_VERSION,
  validateNotebookDoc,
  validateDashboardDoc,
  type DashboardFile,
  type NotebookFile,
} from './schema.js'

/* ---------------------------- Queries ---------------------------- */

export type QueryTemplateLocale = 'zh' | 'en'

export interface QueryTemplate {
  id:
    | 'blank'
    | 'countByColumn'
    | 'summaryStats'
    | 'calculateArea'
    | 'distanceBetweenPoints'
    | 'joinTables'
    | 'windowRank'
    | 'spatial'
  /** 中文注释版本 SQL 模板文本（默认，向后兼容）。 */
  sql: string
  /** 英文注释版本 SQL 模板文本。 */
  sqlEn: string
}

const SPATIAL_QUERY_TEMPLATE_SQL_ZH = `-- 方法名称-空间相交 (ST_Intersects) --
-- 方法描述：筛选与指定多边形相交的要素 --
SELECT name,
       ST_AsText(geom) AS geom
FROM "table_name"
WHERE ST_Intersects(geom, ST_GeomFromText('POLYGON((0 0, 0 1, 1 1, 1 0, 0 0))'))
LIMIT 500;

-- 方法名称-缓冲区 (ST_Buffer) --
-- 方法描述：投影到米制坐标系 (EPSG:3857) 生成 500 米缓冲区，再转回 WGS84 (EPSG:4326) --
SELECT *,
       ST_Transform(
         ST_Buffer(ST_Transform(geom, 'EPSG:4326', 'EPSG:3857'), 500),
         'EPSG:3857', 'EPSG:4326'
       ) AS buffer_geom
FROM "table_name"
LIMIT 500;

-- 方法名称-空间包含/点面连接 (ST_Contains / ST_Within) --
-- 方法描述：判断面图层是否包含点图层，实现空间关联 (Spatial Join) --
SELECT p.*,
       a.name AS area_name
FROM "points_table" p
JOIN "polygons_table" a
  ON ST_Contains(a.geom, p.geom)
LIMIT 500;

-- 方法名称-邻近范围查询 (ST_DWithin) --
-- 方法描述：检索距离目标点 1000 米范围内的周边要素 --
SELECT *
FROM "table_name"
WHERE ST_DWithin(
  ST_Transform(geom, 'EPSG:4326', 'EPSG:3857'),
  ST_Transform(ST_Point(116.397, 39.908), 'EPSG:4326', 'EPSG:3857'),
  1000
)
LIMIT 500;

-- 方法名称-空间相交裁剪 (ST_Intersection) --
-- 方法描述：计算两个图层相交重叠区域的几何交集 --
SELECT a.id,
       b.name AS clip_name,
       ST_Intersection(a.geom, b.geom) AS clipped_geom
FROM "table_a" a
JOIN "table_b" b
  ON ST_Intersects(a.geom, b.geom)
LIMIT 500;

-- 方法名称-空间差集擦除 (ST_Difference) --
-- 方法描述：从图层 A 几何中擦除与图层 B 重叠的部分 --
SELECT a.id,
       ST_Difference(a.geom, b.geom) AS diff_geom
FROM "table_a" a
JOIN "table_b" b
  ON ST_Intersects(a.geom, b.geom)
LIMIT 500;

-- 方法名称-空间融合 (ST_Union_Agg) --
-- 方法描述：按分类字段将多个几何合并融合为单个几何 (Dissolve) --
SELECT category,
       COUNT(*) AS feature_count,
       ST_Union_Agg(geom) AS merged_geom
FROM "table_name"
GROUP BY category;

-- 方法名称-质心与坐标提取 (ST_Centroid / ST_X / ST_Y) --
-- 方法描述：提取面/线要素的质心点，并获取其经度 (X) 与纬度 (Y) --
SELECT *,
       ST_Centroid(geom) AS centroid_geom,
       ST_X(ST_Centroid(geom)) AS lng,
       ST_Y(ST_Centroid(geom)) AS lat
FROM "table_name"
LIMIT 500;

-- 方法名称-几何简化抽稀 (ST_SimplifyPreserveTopology) --
-- 方法描述：按指定容差简化复杂线/面顶点，同时保持拓扑有效 --
SELECT *,
       ST_SimplifyPreserveTopology(geom, 0.0005) AS simplified_geom
FROM "table_name"
LIMIT 500;

-- 方法名称-凸包与外包矩形 (ST_ConvexHull / ST_Envelope) --
-- 方法描述：分别计算聚合几何的最小凸包与外接边界框 (BBox) --
SELECT ST_ConvexHull(ST_Collect(list(geom))) AS hull_geom,
       ST_Envelope(ST_Collect(list(geom))) AS bbox_geom
FROM "table_name";

-- 方法名称-长度与周长计算 (ST_Length / ST_Perimeter) --
-- 方法描述：投影到米制坐标系 (EPSG:3857) 计算线长度或面周长（单位：米） --
SELECT *,
       ST_Length(ST_Transform(geom, 'EPSG:4326', 'EPSG:3857')) AS length_m,
       ST_Perimeter(ST_Transform(geom, 'EPSG:4326', 'EPSG:3857')) AS perimeter_m
FROM "table_name"
LIMIT 500;

-- 方法名称-点几何构造与格式转换 (ST_Point / ST_AsGeoJSON / ST_AsText) --
-- 方法描述：由经纬度列构造点几何，或导出为 GeoJSON / WKT 文本 --
SELECT *,
       ST_Point(lng, lat) AS geom,
       ST_AsGeoJSON(geom) AS geojson_str,
       ST_AsText(geom) AS wkt_str
FROM "table_name"
LIMIT 100;

-- 方法名称-几何质检 (ST_GeometryType / ST_IsValid / ST_NPoints) --
-- 方法描述：检查要素的几何类型、拓扑合法性及顶点数量 --
SELECT ST_GeometryType(geom) AS geom_type,
       ST_IsValid(geom) AS is_valid,
       COUNT(*) AS cnt,
       SUM(ST_NPoints(geom)) AS total_vertices
FROM "table_name"
GROUP BY geom_type, is_valid;
`

const SPATIAL_QUERY_TEMPLATE_SQL_EN = `-- Method Name: Spatial Intersection (ST_Intersects) --
-- Method Description: Filter features that intersect with a specified polygon --
SELECT name,
       ST_AsText(geom) AS geom
FROM "table_name"
WHERE ST_Intersects(geom, ST_GeomFromText('POLYGON((0 0, 0 1, 1 1, 1 0, 0 0))'))
LIMIT 500;

-- Method Name: Buffer (ST_Buffer) --
-- Method Description: Project to metric CRS (EPSG:3857) to create a 500m buffer, then transform back to WGS84 (EPSG:4326) --
SELECT *,
       ST_Transform(
         ST_Buffer(ST_Transform(geom, 'EPSG:4326', 'EPSG:3857'), 500),
         'EPSG:3857', 'EPSG:4326'
       ) AS buffer_geom
FROM "table_name"
LIMIT 500;

-- Method Name: Spatial Containment / Point-in-Polygon Join (ST_Contains / ST_Within) --
-- Method Description: Join point features with the polygon features that contain them (Spatial Join) --
SELECT p.*,
       a.name AS area_name
FROM "points_table" p
JOIN "polygons_table" a
  ON ST_Contains(a.geom, p.geom)
LIMIT 500;

-- Method Name: Nearby Radius Search (ST_DWithin) --
-- Method Description: Find features within 1,000 meters of a target point --
SELECT *
FROM "table_name"
WHERE ST_DWithin(
  ST_Transform(geom, 'EPSG:4326', 'EPSG:3857'),
  ST_Transform(ST_Point(116.397, 39.908), 'EPSG:4326', 'EPSG:3857'),
  1000
)
LIMIT 500;

-- Method Name: Spatial Clip / Intersection Geometry (ST_Intersection) --
-- Method Description: Compute the overlapping intersection geometry between two layers --
SELECT a.id,
       b.name AS clip_name,
       ST_Intersection(a.geom, b.geom) AS clipped_geom
FROM "table_a" a
JOIN "table_b" b
  ON ST_Intersects(a.geom, b.geom)
LIMIT 500;

-- Method Name: Spatial Difference / Erase (ST_Difference) --
-- Method Description: Subtract the overlapping portion of layer B from layer A geometries --
SELECT a.id,
       ST_Difference(a.geom, b.geom) AS diff_geom
FROM "table_a" a
JOIN "table_b" b
  ON ST_Intersects(a.geom, b.geom)
LIMIT 500;

-- Method Name: Spatial Dissolve / Union Aggregation (ST_Union_Agg) --
-- Method Description: Merge multiple geometries into a single geometry per category (Dissolve) --
SELECT category,
       COUNT(*) AS feature_count,
       ST_Union_Agg(geom) AS merged_geom
FROM "table_name"
GROUP BY category;

-- Method Name: Centroid & Coordinates Extraction (ST_Centroid / ST_X / ST_Y) --
-- Method Description: Extract the centroid geometry and its longitude (X) / latitude (Y) coordinates --
SELECT *,
       ST_Centroid(geom) AS centroid_geom,
       ST_X(ST_Centroid(geom)) AS lng,
       ST_Y(ST_Centroid(geom)) AS lat
FROM "table_name"
LIMIT 500;

-- Method Name: Topology-Preserving Simplification (ST_SimplifyPreserveTopology) --
-- Method Description: Simplify complex lines or polygons by tolerance while preserving valid topology --
SELECT *,
       ST_SimplifyPreserveTopology(geom, 0.0005) AS simplified_geom
FROM "table_name"
LIMIT 500;

-- Method Name: Convex Hull & Bounding Box (ST_ConvexHull / ST_Envelope) --
-- Method Description: Compute the minimum convex hull and bounding box (BBox) of all geometries --
SELECT ST_ConvexHull(ST_Collect(list(geom))) AS hull_geom,
       ST_Envelope(ST_Collect(list(geom))) AS bbox_geom
FROM "table_name";

-- Method Name: Length & Perimeter Calculation (ST_Length / ST_Perimeter) --
-- Method Description: Project to metric CRS (EPSG:3857) to calculate line length or polygon perimeter in meters --
SELECT *,
       ST_Length(ST_Transform(geom, 'EPSG:4326', 'EPSG:3857')) AS length_m,
       ST_Perimeter(ST_Transform(geom, 'EPSG:4326', 'EPSG:3857')) AS perimeter_m
FROM "table_name"
LIMIT 500;

-- Method Name: Point Construction & Format Conversion (ST_Point / ST_AsGeoJSON / ST_AsText) --
-- Method Description: Construct point geometries from lng/lat columns or export as GeoJSON / WKT text --
SELECT *,
       ST_Point(lng, lat) AS geom,
       ST_AsGeoJSON(geom) AS geojson_str,
       ST_AsText(geom) AS wkt_str
FROM "table_name"
LIMIT 100;

-- Method Name: Geometry Quality Check (ST_GeometryType / ST_IsValid / ST_NPoints) --
-- Method Description: Inspect geometry types, topological validity, and total vertex count --
SELECT ST_GeometryType(geom) AS geom_type,
       ST_IsValid(geom) AS is_valid,
       COUNT(*) AS cnt,
       SUM(ST_NPoints(geom)) AS total_vertices
FROM "table_name"
GROUP BY geom_type, is_valid;
`

export const QUERY_TEMPLATES: QueryTemplate[] = [
  { id: 'blank', sql: '', sqlEn: '' },
  {
    id: 'countByColumn',
    sql: "-- 将 'your_table' 和 'column_name' 替换为实际表名与列名\nSELECT column_name, COUNT(*) as count\nFROM your_table\nGROUP BY column_name\nORDER BY count DESC;\n",
    sqlEn: "-- Replace 'your_table' and 'column_name'\nSELECT column_name, COUNT(*) as count\nFROM your_table\nGROUP BY column_name\nORDER BY count DESC;\n",
  },
  {
    id: 'summaryStats',
    sql: "-- 将 'your_table' 和 'numeric_column' 替换为实际表名与数值列名\nSELECT\n  COUNT(*) as total,\n  MIN(numeric_column) as min_val,\n  MAX(numeric_column) as max_val,\n  AVG(numeric_column) as avg_val,\n  STDDEV(numeric_column) as std_dev\nFROM your_table;\n",
    sqlEn: "-- Replace 'your_table' and 'numeric_column'\nSELECT\n  COUNT(*) as total,\n  MIN(numeric_column) as min_val,\n  MAX(numeric_column) as max_val,\n  AVG(numeric_column) as avg_val,\n  STDDEV(numeric_column) as std_dev\nFROM your_table;\n",
  },
  {
    id: 'calculateArea',
    sql: "-- 将 'your_table' 替换为包含面几何 (Polygon) 的表名\nSELECT\n  *,\n  ST_Area(ST_Transform(geom, 'EPSG:4326', 'EPSG:3857')) as area_sqm\nFROM your_table;\n",
    sqlEn: "-- Replace 'your_table' with table containing polygon geometry\nSELECT\n  *,\n  ST_Area(ST_Transform(geom, 'EPSG:4326', 'EPSG:3857')) as area_sqm\nFROM your_table;\n",
  },
  {
    id: 'distanceBetweenPoints',
    sql: "-- 将 'your_table' 替换为包含点几何 (Point) 的表名\nSELECT\n  a.name as from_point,\n  b.name as to_point,\n  ST_Distance(ST_Transform(a.geom, 'EPSG:4326', 'EPSG:3857'),\n              ST_Transform(b.geom, 'EPSG:4326', 'EPSG:3857')) as distance_m\nFROM your_table a, your_table b\nWHERE a.id < b.id\nORDER BY distance_m;\n",
    sqlEn: "-- Replace 'your_table' with table containing point geometry\nSELECT\n  a.name as from_point,\n  b.name as to_point,\n  ST_Distance(ST_Transform(a.geom, 'EPSG:4326', 'EPSG:3857'),\n              ST_Transform(b.geom, 'EPSG:4326', 'EPSG:3857')) as distance_m\nFROM your_table a, your_table b\nWHERE a.id < b.id\nORDER BY distance_m;\n",
  },
  {
    id: 'joinTables',
    sql: '-- 将表名与列名替换为实际值\nSELECT a.*, b.column_name\nFROM table_a a\nLEFT JOIN table_b b\n  ON a.id = b.id;\n',
    sqlEn: '-- Replace table and column names\nSELECT a.*, b.column_name\nFROM table_a a\nLEFT JOIN table_b b\n  ON a.id = b.id;\n',
  },
  {
    id: 'windowRank',
    sql: "-- 将 'your_table'、'value_column' 和 'category_column' 替换为实际表名与列名\nSELECT\n  *,\n  RANK() OVER (PARTITION BY category_column ORDER BY value_column DESC) as rank\nFROM your_table;\n",
    sqlEn: "-- Replace 'your_table', 'value_column', and 'category_column'\nSELECT\n  *,\n  RANK() OVER (PARTITION BY category_column ORDER BY value_column DESC) as rank\nFROM your_table;\n",
  },
  {
    id: 'spatial',
    sql: SPATIAL_QUERY_TEMPLATE_SQL_ZH,
    sqlEn: SPATIAL_QUERY_TEMPLATE_SQL_EN,
  },
]

export function queryTemplateSql(id: QueryTemplate['id'], locale: QueryTemplateLocale = 'zh'): string {
  const tpl = QUERY_TEMPLATES.find((t) => t.id === id)
  if (!tpl) return ''
  return locale === 'en' ? tpl.sqlEn : tpl.sql
}

/** 若某段 SQL 恰好匹配任一内置查询模板的某语言版本，返回目标语言版本（否则返回 null，不覆盖用户修改）。 */
export function translateUnmodifiedQueryTemplateSql(sql: string, targetLocale: QueryTemplateLocale): string | null {
  if (!sql) return null
  for (const tpl of QUERY_TEMPLATES) {
    if (tpl.id === 'blank') continue
    if (sql === tpl.sql || sql === tpl.sqlEn) {
      const next = targetLocale === 'en' ? tpl.sqlEn : tpl.sql
      return next === sql ? null : next
    }
  }
  return null
}

/* ---------------------------- Notebooks ---------------------------- */

export function createBlankNotebook(now: string = new Date().toISOString(), title = '未命名笔记本'): NotebookFile {
  return {
    format: NB_FORMAT,
    schemaVersion: DOC_SCHEMA_VERSION,
    meta: { title, createdAt: now, updatedAt: now },
    cells: [{ id: 'c_sql1', type: 'sql', source: '' }],
  }
}

export function createAnalysisNotebook(now: string = new Date().toISOString(), title = '分析笔记本'): NotebookFile {
  const doc: NotebookFile = {
    format: NB_FORMAT,
    schemaVersion: DOC_SCHEMA_VERSION,
    meta: { title, description: '交互式空间数据分析', createdAt: now, updatedAt: now, defaultMaxRows: 1000 },
    cells: [
      {
        id: 'c_intro',
        type: 'markdown',
        source: '# 分析笔记本\n\n在此记录分析思路：\n\n- 数据来源与范围\n- 关键指标\n- 空间分布与结论\n\n> 单元格彼此独立、按顺序执行；可在每个单元格中直接使用 CTE。',
      },
      {
        id: 'c_sql1',
        type: 'sql',
        title: '数据预览',
        source: 'SELECT *\nFROM "table_name"\nLIMIT 100;',
        chart: null,
      },
      {
        id: 'c_sql2',
        type: 'sql',
        title: '分组统计',
        source: 'SELECT category AS 类别, count(*) AS 数量\nFROM "table_name"\nGROUP BY category\nORDER BY 数量 DESC;',
        chart: { kind: 'bar', xField: '类别', yField: '数量' },
      },
    ],
  }
  return doc
}

/* ---------------------------- Dashboards ---------------------------- */

export function createBlankDashboard(now: string = new Date().toISOString(), title = '未命名看板'): DashboardFile {
  return {
    format: DASH_FORMAT,
    schemaVersion: DOC_SCHEMA_VERSION,
    meta: { title, createdAt: now, updatedAt: now, refreshOnOpen: true },
    cards: [],
  }
}

export function createCityFacilitiesDashboard(now: string = new Date().toISOString(), title = '城市设施概览'): DashboardFile {
  const doc: DashboardFile = {
    format: DASH_FORMAT,
    schemaVersion: DOC_SCHEMA_VERSION,
    meta: { title, description: '城市设施数量与类型分布概览', createdAt: now, updatedAt: now, refreshOnOpen: true },
    cards: [
      {
        id: 'k_total',
        type: 'kpi',
        title: '设施总数',
        layout: { w: 3 },
        sql: 'SELECT count(*) AS total\nFROM "facilities"',
        valueField: 'total',
        format: { decimals: 0, compact: true },
        maxRows: 1,
      },
      {
        id: 'c_by_type',
        type: 'chart',
        title: '类型分布',
        layout: { w: 9, h: 2 },
        sql: 'SELECT type AS 类型, count(*) AS n\nFROM "facilities"\nGROUP BY type\nORDER BY n DESC',
        chart: { kind: 'bar', xField: '类型', yField: 'n' },
        maxRows: 50,
      },
      {
        id: 't_list',
        type: 'table',
        title: '设施明细',
        layout: { w: 12, h: 2 },
        sql: 'SELECT name, type, ST_AsText(geom) AS geom\nFROM "facilities"\nLIMIT 500',
        pageSize: 50,
        geometry: { highlight: true, fit: true },
      },
      {
        id: 'm_note',
        type: 'markdown',
        layout: { w: 12 },
        markdown: '> 提示：在 SQL Console 中把 `facilities` 替换为当前会话已加载的图层或挂载表名。',
      },
    ],
  }
  return doc
}

export function createDataDistributionDashboard(now: string = new Date().toISOString(), title = '数据分布'): DashboardFile {
  const doc: DashboardFile = {
    format: DASH_FORMAT,
    schemaVersion: DOC_SCHEMA_VERSION,
    meta: { title, createdAt: now, updatedAt: now, refreshOnOpen: true },
    cards: [
      {
        id: 'c_hist',
        type: 'chart',
        title: '数值分布',
        layout: { w: 6, h: 2 },
        sql: 'SELECT category AS 类别, count(*) AS n\nFROM "table_name"\nGROUP BY category\nORDER BY n DESC',
        chart: { kind: 'bar', xField: '类别', yField: 'n' },
        maxRows: 50,
      },
      {
        id: 'c_share',
        type: 'chart',
        title: '占比结构',
        layout: { w: 6, h: 2 },
        sql: 'SELECT category AS 类别, count(*) AS n\nFROM "table_name"\nGROUP BY category\nORDER BY n DESC',
        chart: { kind: 'pie', xField: '类别', yField: 'n' },
        maxRows: 50,
      },
      {
        id: 't_rows',
        type: 'table',
        title: '明细数据',
        layout: { w: 12, h: 2 },
        sql: 'SELECT *\nFROM "table_name"\nLIMIT 500',
        pageSize: 50,
      },
    ],
  }
  return doc
}

export const DASHBOARD_TEMPLATE_IDS = ['blank', 'cityFacilities', 'dataDistribution'] as const
export type DashboardTemplateId = (typeof DASHBOARD_TEMPLATE_IDS)[number]

export function createDashboardTemplate(
  id: DashboardTemplateId,
  now: string = new Date().toISOString(),
  title?: string,
): DashboardFile {
  if (id === 'cityFacilities') return createCityFacilitiesDashboard(now, title ?? '城市设施概览')
  if (id === 'dataDistribution') return createDataDistributionDashboard(now, title ?? '数据分布')
  return createBlankDashboard(now, title ?? '未命名看板')
}

export function createNotebookTemplate(
  id: 'blank' | 'analysis',
  now: string = new Date().toISOString(),
  title?: string,
): NotebookFile {
  if (id === 'analysis') return createAnalysisNotebook(now, title ?? '分析笔记本')
  return createBlankNotebook(now, title ?? '未命名笔记本')
}

/** 校验模板始终合法（供测试断言使用）。 */
export function assertTemplatesValid(): { notebooks: NotebookFile[]; dashboards: DashboardFile[] } {
  const notebooks = [createNotebookTemplate('blank'), createNotebookTemplate('analysis')]
  const dashboards = [
    createDashboardTemplate('blank'),
    createDashboardTemplate('cityFacilities'),
    createDashboardTemplate('dataDistribution'),
  ]
  for (const nb of notebooks) {
    const res = validateNotebookDoc(nb)
    if (!res.ok) throw new Error(`notebook template invalid: ${JSON.stringify(res.errors)}`)
  }
  for (const d of dashboards) {
    const res = validateDashboardDoc(d)
    if (!res.ok) throw new Error(`dashboard template invalid: ${JSON.stringify(res.errors)}`)
  }
  return { notebooks, dashboards }
}
