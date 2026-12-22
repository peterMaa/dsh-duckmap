// SQL Console 纯文档内核（studio-docs）：schema 校验、序列化、模板、导出与安全边界。 / Studio docs kernel tests: schema validation, serialization, templates, exporters and safety boundaries.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  NB_FORMAT,
  DASH_FORMAT,
  DOC_SCHEMA_VERSION,
  DOC_KIND_LIMITS,
  MAX_NB_CELLS,
  MAX_DASH_CARDS,
  MAX_NB_SNAPSHOT_BYTES,
  validateNotebookDoc,
  validateDashboardDoc,
  validateSqlText,
  parseNotebookText,
  parseDashboardText,
  parseDocText,
  formatJsonText,
  serializeNotebook,
  serializeDashboard,
  createBlankNotebook,
  createAnalysisNotebook,
  createBlankDashboard,
  createCityFacilitiesDashboard,
  createDataDistributionDashboard,
  createNotebookTemplate,
  createDashboardTemplate,
  assertTemplatesValid,
  QUERY_TEMPLATES,
  queryTemplateSql,
  docKindFromExt,
  docExtForKind,
  sanitizeDocFileName,
  fileBaseNameForDoc,
  docTitleFromPath,
  toCachedResult,
  stripOversizedSnapshot,
  generateDocId,
  isDashboardFileName,
  exportNotebookHtml,
  exportNotebookIpynb,
  exportNotebookMarkdown,
  exportDashboardHtml,
  exportFileNameFor,
  ExportError,
  EXPORT_MAX_BYTES,
  EXPORT_CSP,
  formatKpiValue,
  chartSvgString,
} from '../lib/studio-docs/index.js'
import {
  parseMarkdown,
  renderMarkdownSourceToHtml,
  sanitizeUrl,
  markdownToPlainText,
} from '../lib/studio-docs/markdown.js'

const NOW = '2026-01-02T03:04:05.000Z'

function nb(overrides = {}) {
  return {
    format: NB_FORMAT,
    schemaVersion: DOC_SCHEMA_VERSION,
    meta: { title: '测试笔记本', createdAt: NOW, updatedAt: NOW },
    cells: [{ id: 'c_sql1', type: 'sql', source: 'SELECT 1' }],
    ...overrides,
  }
}

function dash(overrides = {}) {
  return {
    format: DASH_FORMAT,
    schemaVersion: DOC_SCHEMA_VERSION,
    meta: { title: '测试看板', createdAt: NOW, updatedAt: NOW, refreshOnOpen: true },
    cards: [],
    ...overrides,
  }
}

function cached(overrides = {}) {
  return {
    columns: [
      { name: 'name', type: 'VARCHAR' },
      { name: 'n', type: 'BIGINT' },
    ],
    rows: [['北京', 3]],
    rowCount: 1,
    elapsedMs: 5,
    ranAt: NOW,
    ...overrides,
  }
}

test('schema：笔记本/看板合法文档通过校验并保持字段', () => {
  const nbRes = validateNotebookDoc(nb())
  assert.equal(nbRes.ok, true)
  assert.equal(nbRes.doc.format, 'duckmap-notebook')
  assert.equal(nbRes.doc.cells.length, 1)

  const dashDoc = dash({
    cards: [
      { id: 'k1', type: 'kpi', layout: { w: 3 }, sql: 'SELECT count(*) AS n', valueField: 'n', format: { decimals: 1, prefix: '约', suffix: '个', compact: true } },
      { id: 'c1', type: 'chart', layout: { w: 9, h: 2 }, sql: 'SELECT a, b FROM t', chart: { kind: 'bar', xField: 'a', yField: 'b' }, maxRows: 50 },
      { id: 't1', type: 'table', layout: { w: 12 }, sql: 'SELECT a FROM t', columns: ['a'], pageSize: 20, geometry: { highlight: true, fit: false } },
      { id: 'm1', type: 'markdown', layout: { w: 12 }, markdown: '# 标题', variant: 'callout' },
    ],
  })
  const dashRes = validateDashboardDoc(dashDoc)
  assert.equal(dashRes.ok, true, JSON.stringify(dashRes.errors))
  assert.equal(dashRes.doc.cards.length, 4)
  assert.deepEqual(dashRes.doc.cards[0].format, { decimals: 1, prefix: '约', suffix: '个', compact: true })
})

test('schema：拒绝错误格式/版本/字段类型/非法 id/越界布局/超限集合', () => {
  const cases = [
    [validateNotebookDoc, { ...nb(), format: 'wrong' }],
    [validateNotebookDoc, { ...nb(), schemaVersion: 99 }],
    [validateNotebookDoc, { ...nb(), cells: 'not-array' }],
    [validateNotebookDoc, { ...nb(), cells: [{ id: 'bad id!', type: 'sql', source: 'x' }] }],
    [validateNotebookDoc, { ...nb(), cells: [{ id: 'c1', type: 'unknown', source: 'x' }] }],
    [validateNotebookDoc, { ...nb(), cells: [{ id: 'c1', type: 'sql', source: 123 }] }],
    [validateNotebookDoc, { ...nb(), cells: Array.from({ length: MAX_NB_CELLS + 1 }, (_, i) => ({ id: `c${i}`, type: 'sql', source: '' })) }],
    [validateNotebookDoc, { ...nb(), cells: [{ id: 'c1', type: 'sql', source: 'SELECT 1', maxRows: 0 }] }],
    [validateDashboardDoc, { ...dash(), cards: [{ id: 'k1', type: 'kpi', layout: { w: 13 }, sql: 'SELECT 1' }] }],
    [validateDashboardDoc, { ...dash(), cards: [{ id: 'c1', type: 'chart', layout: { w: 4 }, sql: 'SELECT 1', chart: { kind: 'radar', xField: 'a', yField: 'b' } }] }],
    [validateDashboardDoc, { ...dash(), cards: [{ id: 'm1', type: 'markdown', layout: { w: 4 }, markdown: 5 }] }],
    [validateDashboardDoc, { ...dash(), cards: Array.from({ length: MAX_DASH_CARDS + 1 }, (_, i) => ({ id: `m${i}`, type: 'markdown', layout: { w: 1 }, markdown: 'x' })) }],
    [validateDashboardDoc, { ...dash(), cards: [{ id: 'dup', type: 'markdown', layout: { w: 1 }, markdown: 'a' }, { id: 'dup', type: 'markdown', layout: { w: 1 }, markdown: 'b' }] }],
  ]
  for (const [fn, input] of cases) {
    const res = fn(input)
    assert.equal(res.ok, false, `应拒绝：${JSON.stringify(input).slice(0, 120)}`)
    assert.ok(res.errors.length > 0)
    for (const e of res.errors) {
      assert.equal(typeof e.path, 'string')
      assert.equal(typeof e.code, 'string')
      assert.equal(typeof e.message, 'string')
    }
  }
})

test('schema：SQL 文本校验（类型/NUL/孤立代理/字节上限）', () => {
  assert.equal(validateSqlText('SELECT 1').ok, true)
  assert.equal(validateSqlText(42).ok, false)
  assert.equal(validateSqlText('SELECT 1\u0000').ok, false)
  assert.equal(validateSqlText('SELECT 1', { maxBytes: 4 }).ok, false)
  assert.equal(validateSqlText('a\uD800b').ok, false)
  assert.equal(validateSqlText('', { maxBytes: 1 }).ok, true)
  assert.equal(DOC_KIND_LIMITS.sql, 512 * 1024)
  assert.equal(DOC_KIND_LIMITS.nb, 4 * 1024 * 1024)
  assert.equal(DOC_KIND_LIMITS.dash, 1024 * 1024)
})

test('schema：文件名净化/扩展名/标题/ID/看板文件名', () => {
  assert.equal(docKindFromExt('a.sql'), 'sql')
  assert.equal(docKindFromExt('A.NB'), 'nb')
  assert.equal(docKindFromExt('dir/x.dash'), 'dash')
  assert.equal(docKindFromExt('x.txt'), null)
  assert.equal(docExtForKind('sql'), '.sql')
  assert.equal(docExtForKind('nb'), '.nb')
  assert.equal(docExtForKind('dash'), '.dash')
  assert.equal(sanitizeDocFileName('dir/我的 看板.DASH', 'dash'), '我的 看板.dash')
  assert.equal(sanitizeDocFileName('a:b<c>.nb', 'nb'), 'abc.nb')
  assert.equal(sanitizeDocFileName('...', 'sql'), null)
  assert.equal(sanitizeDocFileName('noext', undefined), null)
  assert.equal(sanitizeDocFileName('x.txt', 'sql'), 'x.txt.sql')
  assert.equal(fileBaseNameForDoc('???', 'dash'), 'untitled.dash')
  assert.equal(docTitleFromPath('dir/城市 概览.dash'), '城市 概览')
  assert.equal(isDashboardFileName('a.dash'), true)
  assert.equal(isDashboardFileName('a.DASH'), true)
  assert.equal(isDashboardFileName('a.nb'), false)
  const id = generateDocId('k')
  assert.match(id, /^k_[A-Za-z0-9_-]+$/)
})

test('serialize：往返解析、输出稳定、JSON 语法错误回报与格式化', () => {
  const notebook = createAnalysisNotebook(NOW, '分析')
  const text = serializeNotebook(notebook)
  assert.ok(text.endsWith('\n'))
  const parsedNb = parseNotebookText(text)
  assert.equal(parsedNb.ok, true)
  assert.equal(serializeNotebook(parsedNb.doc), text, '序列化应稳定')
  assert.equal(parsedNb.doc.cells.length, notebook.cells.length)

  const dashboard = createCityFacilitiesDashboard(NOW, '城市')
  const dtext = serializeDashboard(dashboard)
  const parsedDash = parseDashboardText(dtext)
  assert.equal(parsedDash.ok, true)
  assert.equal(serializeDashboard(parsedDash.doc), dtext)

  const bad = parseNotebookText('{not json')
  assert.equal(bad.ok, false)
  assert.equal(bad.errors[0].code, 'JSON_PARSE')
  assert.equal(bad.errors[0].path, '$')
  const badDash = parseDashboardText('{bad')
  assert.equal(badDash.ok, false)
  assert.ok(badDash.errors.some((e) => e.code === 'JSON_PARSE'))
  const notObj = parseDashboardText('[]')
  assert.equal(notObj.ok, false)
  assert.ok(notObj.errors.length > 0)
  assert.equal(parseDocText('sql', 'SELECT 1').ok, true)
  assert.equal(parseDocText('nb', text).ok, true)
  assert.equal(parseDocText('dash', dtext).ok, true)

  const fmt = formatJsonText('{"b":1,"a":[2,3]}')
  assert.equal(fmt.ok, true)
  assert.equal(fmt.text, '{\n  "b": 1,\n  "a": [\n    2,\n    3\n  ]\n}\n')
  assert.equal(formatJsonText('{bad').ok, false)
})

test('templates：查询/笔记本/看板模板全部合法且可重复创建', () => {
  assert.ok(QUERY_TEMPLATES.length >= 4)
  for (const tpl of QUERY_TEMPLATES) {
    assert.equal(queryTemplateSql(tpl.id), tpl.sql)
  }
  assert.equal(queryTemplateSql('unknown'), '')
  const { notebooks, dashboards } = assertTemplatesValid()
  assert.equal(notebooks.length, 2)
  assert.equal(dashboards.length, 3)
  assert.equal(createNotebookTemplate('blue').meta.title, '未命名笔记本')
  assert.ok(createDashboardTemplate('cityFacilities').cards.length > 0)
  assert.ok(createDataDistributionDashboard(NOW).cards.length > 0)
  assert.equal(createBlankDashboard(NOW).cards.length, 0)
  assert.equal(createBlankNotebook(NOW).cells.length, 1)
})

test('snapshot：toCachedResult 裁剪行/列/总字节，stripOversizedSnapshot 超限降级', () => {
  const bigRows = Array.from({ length: 800 }, (_, i) => [i, `row-${i}`, 'x'.repeat(50)])
  const cachedRes = toCachedResult({
    columns: [
      { name: 'id', type: 'BIGINT' },
      { name: 'label', type: 'VARCHAR' },
      { name: 'note', type: 'VARCHAR' },
    ],
    rows: bigRows,
    rowCount: 800,
    truncated: false,
    elapsedMs: 12,
    ranAt: NOW,
  })
  assert.ok(cachedRes.rows.length <= 500, '行数应裁剪到 ≤500')
  assert.equal(cachedRes.rowCount, 800)
  assert.equal(cachedRes.ranAt, NOW)
  assert.equal(cachedRes.truncated, true)

  const hugeCached = toCachedResult({
    columns: [{ name: 'name', type: 'VARCHAR' }, { name: 'blob', type: 'VARCHAR' }],
    rows: Array.from({ length: 500 }, (_, i) => [`name-${i}`, 'x'.repeat(2000)]),
    rowCount: 500,
    elapsedMs: 1,
    ranAt: NOW,
  })
  assert.ok(JSON.stringify(hugeCached).length > MAX_NB_SNAPSHOT_BYTES)
  const doc = nb({
    cells: [{ id: 'c1', type: 'sql', source: 'SELECT 1', cacheResult: true }],
    snapshot: { capturedAt: NOW, cells: { c1: hugeCached } },
  })
  const stripped = stripOversizedSnapshot(doc)
  assert.ok(stripped.warnings.length > 0)
  assert.equal(stripped.doc.snapshot, undefined, '单个快照超 512KB 应全部裁剪并移除')
  const small = nb({
    cells: [{ id: 'c1', type: 'sql', source: 'SELECT 1', cacheResult: true }],
    snapshot: { capturedAt: NOW, cells: { c1: cached() } },
  })
  const kept = stripOversizedSnapshot(small)
  assert.equal(kept.stripped, false)
  assert.deepEqual(kept.warnings, [])
  assert.ok(kept.doc.snapshot)
})

test('Schema：文本非法/空标题/描述超长等字段约束', () => {
  assert.equal(validateNotebookDoc({ ...nb(), meta: { ...nb().meta, title: '' } }).ok, false)
  assert.equal(validateNotebookDoc({ ...nb(), meta: { ...nb().meta, title: 'x'.repeat(201) } }).ok, false)
  assert.equal(validateNotebookDoc({ ...nb(), meta: { ...nb().meta, description: 'x'.repeat(4001) } }).ok, false)
  assert.equal(validateNotebookDoc({ ...nb(), meta: { ...nb().meta, extensions: { x: { nested: 1 } } } }).ok, false)
  assert.equal(validateDashboardDoc({ ...dash(), snapshot: { capturedAt: NOW, cards: { z: cached() } } }).ok, false)
  assert.equal(
    validateDashboardDoc({
      ...dash({ cards: [{ id: 't1', type: 'table', layout: { w: 12 }, sql: 'SELECT 1' }] }),
      snapshot: { capturedAt: NOW, cards: { t1: cached() } },
    }).ok,
    true,
  )
  assert.equal(validateDashboardDoc({ ...dash(), meta: { ...dash().meta, refreshOnOpen: 'yes' } }).ok, false)
})

test('Markdown：解析标题/列表/表格/代码，净化危险 URL，原始 HTML 与脚本按文本显示', () => {
  const md = [
    '# 标题',
    '',
    '段落 **粗体** *斜体* ~~删除~~ `code` [ok](https://example.com/a) [bad](javascript:alert(1)) [ent](java&#115;cript:alert(2))',
    '',
    '- 项一',
    '- 项二',
    '',
    '| A | B |',
    '| :- | -: |',
    '| 1 | 2 |',
    '',
    '```sql',
    'SELECT 1 < 2',
    '```',
    '',
    '> 引用',
    '',
    '[img](https://example.com/a.png) ![x](https://example.com/b.png) ![bad](data:image/png;base64,AAAA)',
    '',
    '<script>alert(1)</script>',
  ].join('\n')
  const blocks = parseMarkdown(md)
  assert.ok(blocks.some((b) => b.t === 'heading'))
  assert.ok(blocks.some((b) => b.t === 'table'))
  assert.ok(blocks.some((b) => b.t === 'code'))
  assert.ok(blocks.some((b) => b.t === 'blockquote'))
  const html = renderMarkdownSourceToHtml(md, { stripImages: false })
  assert.ok(!html.includes('<script>'), '不应输出 script 标签')
  assert.ok(html.includes('&lt;script&gt;'))
  assert.ok(!html.includes('javascript:'))
  assert.ok(!html.includes('data:image/png'), 'data:image 不得进入 img src')
  assert.ok(html.includes('href="https://example.com/a"'))
  assert.ok(html.includes('rel="noopener noreferrer nofollow"'))
  assert.equal(sanitizeUrl('javascript:alert(1)', 'link'), null)
  assert.equal(sanitizeUrl('java&#115;cript:alert(1)', 'link'), null)
  assert.equal(sanitizeUrl('data:text/html,x', 'link'), null)
  assert.equal(sanitizeUrl('//evil.example/x', 'link'), null)
  assert.equal(sanitizeUrl('https://example.com/a.png', 'image'), 'https://example.com/a.png')
  assert.equal(sanitizeUrl('http://example.com/a.png', 'image'), null)
  assert.equal(sanitizeUrl('/relative/path', 'link'), '/relative/path')
  assert.equal(sanitizeUrl('/relative/path', 'link', { allowRelative: false }), null)
  assert.equal(sanitizeUrl('#section-1', 'link'), '#section-1')
  assert.equal(markdownToPlainText(blocks).includes('标题'), true)
})

test('Markdown：超限输入截断并提示，不死循环', () => {
  const huge = 'a'.repeat(250_000)
  const blocks = parseMarkdown(huge, { maxBytes: 1000 })
  assert.ok(blocks.length > 0)
  assert.ok(JSON.stringify(blocks).includes('截断'))
  const deep = '> '.repeat(40) + 'deep'
  const parsed = parseMarkdown(deep)
  assert.ok(parsed.length > 0)
})

test('exporters：笔记本 HTML（full/report）、ipynb、Markdown 输出正确且转义/XSS 安全', () => {
  const doc = nb({
    meta: { title: '导出 <b>测试</b>', description: 'desc <script>', createdAt: NOW, updatedAt: NOW },
    cells: [
      { id: 'c_md', type: 'markdown', source: '# 标题\n\n<script>alert(1)</script> [x](javascript:alert(2))' },
      { id: 'c_sql1', type: 'sql', title: '查询 <一>', source: 'SELECT name, n FROM t', chart: { kind: 'bar', xField: 'name', yField: 'n' } },
      { id: 'c_sql2', type: 'sql', source: 'SELECT 2' },
    ],
    snapshot: {
      capturedAt: NOW,
      cells: { c_sql1: cached() },
    },
  })
  const lookup = { c_sql1: cached() }
  const full = exportNotebookHtml(doc, lookup, { mode: 'full' })
  assert.ok(full.includes('<!DOCTYPE html>'))
  assert.ok(full.includes(EXPORT_CSP) || full.includes("script-src 'none'"))
  assert.ok(full.includes('SELECT name, n FROM t'))
  assert.ok(full.includes('北京'))
  assert.ok(full.includes('导出 &lt;b&gt;测试&lt;/b&gt;'))
  assert.ok(!full.includes('<script>alert'))
  assert.ok(!full.includes('javascript:alert'))
  assert.ok(full.includes('<svg'), '图表应输出 SVG')

  const report = exportNotebookHtml(doc, lookup, { mode: 'report' })
  assert.ok(!report.includes('SELECT name, n FROM t'), 'report 模式不应包含 SQL 代码')
  assert.ok(report.includes('北京'))

  const snapOnly = exportNotebookHtml(doc, {}, { mode: 'full' })
  assert.ok(snapOnly.includes('北京'), '无 live 结果时回退 snapshot')
  assert.ok(snapOnly.includes('快照'))

  const ipynbRaw = exportNotebookIpynb(doc, lookup, NOW)
  const ipynb = JSON.parse(ipynbRaw)
  assert.equal(ipynb.nbformat, 4)
  assert.equal(ipynb.cells.length, 3)
  assert.equal(ipynb.cells[0].cell_type, 'markdown')
  assert.equal(ipynb.cells[1].cell_type, 'code')
  assert.ok(ipynb.cells[1].outputs[0].data['application/vnd.duckmap.table+json'])
  assert.equal(ipynb.metadata.duckmap.format, 'duckmap-notebook')
  // 重复/非法 id 去重并合法化
  const dupDoc = nb({ cells: [{ id: 'same', type: 'sql', source: '' }, { id: 'same', type: 'sql', source: '' }, { id: 'bad id', type: 'sql', source: '' }] })
  const dup = JSON.parse(exportNotebookIpynb(dupDoc, {}, NOW))
  assert.equal(new Set(dup.cells.map((c) => c.id)).size, 3)

  const md = exportNotebookMarkdown(doc, lookup)
  assert.ok(md.includes('### 查询 <一>'.replace('<一>', '<一>')))
  assert.ok(md.includes('| name | n |'))
  assert.ok(md.includes('北京'))
  assert.ok(md.includes('_未运行_'))
  assert.ok(md.includes('```sql'))
})

test('exporters：看板离线 HTML 零脚本、CSP、KPI/图表/表格/Markdown 与恶意内容转义', () => {
  const doc = dash({
    meta: { title: '看板 <x>', description: '说明 & "引号"', createdAt: NOW, updatedAt: NOW },
    cards: [
      { id: 'k1', type: 'kpi', title: '总计', layout: { w: 3 }, sql: 'SELECT count(*) AS n', valueField: 'n', format: { prefix: '约 ', suffix: ' 条', compact: true } },
      { id: 'c1', type: 'chart', title: '分布', layout: { w: 9 }, sql: 'SELECT name, n FROM t', chart: { kind: 'pie', xField: 'name', yField: 'n' } },
      { id: 't1', type: 'table', title: '明细', layout: { w: 12 }, sql: 'SELECT name, n FROM t', geometry: { highlight: true, fit: true } },
      { id: 'm1', type: 'markdown', layout: { w: 12 }, markdown: '<img src=x onerror=alert(1)> [a](javascript:alert(1)) **ok**' },
    ],
  })
  const results = {
    k1: cached({ columns: [{ name: 'n', type: 'BIGINT' }], rows: [[123456]], rowCount: 1 }),
    c1: cached({ columns: [{ name: 'name', type: 'VARCHAR' }, { name: 'n', type: 'BIGINT' }], rows: [['<b>北京</b>', 3], ['上海', 1]], rowCount: 2 }),
    t1: cached({ columns: [{ name: 'name', type: 'VARCHAR' }, { name: 'geom', type: 'GEOMETRY', isGeometry: true }], rows: [['<script>x</script>', '{"type":"Point","coordinates":[0,0]}']], rowCount: 1 }),
  }
  const html = exportDashboardHtml(doc, results)
  assert.ok(html.includes('<!DOCTYPE html>'))
  assert.ok(html.includes(EXPORT_CSP))
  assert.ok(!html.includes('<script>x</script>'))
  assert.ok(!html.includes('<img src=x'))
  assert.ok(!html.includes('javascript:alert'))
  assert.ok(html.includes('约 12.35万 条'), 'KPI compact 格式化')
  assert.ok(html.includes('<svg'), '图表 SVG')
  assert.ok(html.includes('&lt;b&gt;北京&lt;/b&gt;'))
  assert.ok(html.includes('<strong>ok</strong>'))
  const withSql = exportDashboardHtml(doc, results, { includeSql: true })
  assert.ok(withSql.includes('SELECT count(*) AS n'))
  assert.ok(!html.includes('SELECT count(*) AS n'), '默认不内嵌 SQL')
  const empty = exportDashboardHtml(createBlankDashboard(NOW), {})
  assert.ok(empty.includes('空白看板'))
  const noResults = exportDashboardHtml(doc, {})
  assert.ok(noResults.includes('未刷新'))
})

test('exporters：KPI 格式化、文件名净化与超限错误', () => {
  assert.equal(formatKpiValue(1234.5, { decimals: 1 }), '1,234.5')
  assert.equal(formatKpiValue(1234.5, { decimals: 1, prefix: '$', suffix: 'K' }), '$1,234.5K')
  assert.equal(formatKpiValue(150000000, { compact: true }, 'zh'), '1.5亿')
  assert.equal(formatKpiValue(25000, { compact: true }, 'en'), '25K')
  assert.equal(formatKpiValue(null, { prefix: 'x' }), '—')
  assert.equal(formatKpiValue('abc', { suffix: '%' }), 'abc%')
  assert.equal(exportFileNameFor('a/b:c*d', 'html'), 'abcd.html')
  assert.equal(exportFileNameFor('   ', 'md'), 'export.md')
  assert.equal(exportFileNameFor('', 'ipynb'), 'export.ipynb')
  assert.equal(typeof chartSvgString, 'function')

  const bigNb = nb({
    cells: Array.from({ length: 60 }, (_, i) => ({
      id: `c${i}`,
      type: 'sql',
      source: `SELECT '${'x'.repeat(180_000)}'`,
    })),
  })
  assert.throws(() => exportNotebookHtml(bigNb, {}, { mode: 'full' }), (err) => err instanceof ExportError && err.code === 'EXPORT_TOO_LARGE')
  assert.ok(EXPORT_MAX_BYTES === 8 * 1024 * 1024)
})
