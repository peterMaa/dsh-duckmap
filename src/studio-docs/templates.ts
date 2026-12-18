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

export interface QueryTemplate {
  id: 'blank' | 'basic' | 'aggregate' | 'spatial' | 'layerPreview'
  sql: string
}

export const QUERY_TEMPLATES: QueryTemplate[] = [
  { id: 'blank', sql: '' },
  { id: 'basic', sql: 'SELECT *\nFROM "table_name"\nLIMIT 100;\n' },
  {
    id: 'aggregate',
    sql: 'SELECT category AS 类别,\n       count(*) AS 数量,\n       round(avg(value), 2) AS 平均值\nFROM "table_name"\nGROUP BY category\nORDER BY 数量 DESC;\n',
  },
  {
    id: 'spatial',
    sql: 'SELECT name,\n       ST_AsText(geom) AS geom\nFROM "table_name"\nWHERE ST_Intersects(geom, ST_GeomFromText(\'POLYGON((0 0, 0 1, 1 1, 1 0, 0 0))\'))\nLIMIT 500;\n',
  },
  {
    id: 'layerPreview',
    sql: 'SELECT *\nFROM "layer_name"\nLIMIT 100;\n',
  },
]

export function queryTemplateSql(id: QueryTemplate['id']): string {
  return QUERY_TEMPLATES.find((t) => t.id === id)?.sql ?? ''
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
        markdown: '> 提示：在 SQL Studio 中把 `facilities` 替换为当前会话已加载的图层或挂载表名。',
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
