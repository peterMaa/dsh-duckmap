// 受限 Markdown 解析/渲染与看板 HTML 生成安全测试。 / Restricted Markdown rendering & dashboard HTML safety tests.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  parseMarkdown,
  renderMarkdownToHtml,
  renderMarkdownSourceToHtml,
  markdownToPlainText,
  escHtml,
  sanitizeUrl,
  decodeHtmlEntitiesOnce,
} from '../lib/studio-docs/markdown.js'
import {
  createBlankDashboard,
  createCityFacilitiesDashboard,
  serializeDashboard,
} from '../lib/studio-docs/index.js'
import {
  renderDashboardHtml,
  dashboardExportFileName,
} from '../lib/client/dash/dashboard-html.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('Markdown 块级：标题/代码围栏/引用/嵌套列表/表格对齐/分割线', () => {
  const src = [
    '# H1',
    '## H2',
    '###### H6',
    '',
    '```python',
    'print("<hi>")',
    '```',
    '',
    '> 引用第一层',
    '> > 引用第二层',
    '',
    '1. 第一',
    '2. 第二',
    '   - 子项 A',
    '   - 子项 B',
    '',
    '---',
    '',
    '| 左 | 中 | 右 |',
    '| :--- | :---: | ---: |',
    '| a | b | c |',
  ].join('\n')
  const blocks = parseMarkdown(src)
  const types = blocks.map((b) => b.t)
  assert.ok(types.includes('heading'))
  assert.ok(types.includes('code'))
  assert.ok(types.includes('blockquote'))
  assert.ok(types.includes('list'))
  assert.ok(types.includes('hr'))
  assert.ok(types.includes('table'))
  const h = blocks.find((b) => b.t === 'heading')
  assert.equal(h.level, 1)
  const code = blocks.find((b) => b.t === 'code')
  assert.equal(code.lang, 'python')
  assert.ok(code.v.includes('print("<hi>")'))
  const list = blocks.find((b) => b.t === 'list')
  assert.equal(list.ordered, true)
  assert.equal(list.start ?? 1, 1)
  assert.ok(list.items[1].some((b) => b.t === 'list'))
  const table = blocks.find((b) => b.t === 'table')
  assert.deepEqual(table.align, ['left', 'center', 'right'])
  assert.equal(table.rows.length, 1)

  const html = renderMarkdownToHtml(blocks)
  assert.ok(html.includes('<h1>H1</h1>'))
  assert.ok(html.includes('<h6>H6</h6>'))
  assert.ok(html.includes('<pre><code class="language-python">print(&quot;&lt;hi&gt;&quot;)</code></pre>'))
  assert.ok(html.includes('<blockquote>'))
  assert.ok(html.includes('<ol>'))
  assert.ok(html.includes('<th align="center">中</th>'))
  assert.ok(html.includes('<td align="right">c</td>'))
  assert.ok(html.includes('<hr>'))
})

test('Markdown 行内：强调/删除线/行内代码/链接/图片/换行与 HTML 转义', () => {
  const src = '**粗体** *斜体* ~~删~~ `a < b` [链接](https://example.com "标题") ![图](https://example.com/a.png) ![](javascript:alert(1))  \n换行 & <tag>'
  const blocks = parseMarkdown(src)
  const html = renderMarkdownToHtml(blocks)
  assert.ok(html.includes('<strong>粗体</strong>'))
  assert.ok(html.includes('<em>斜体</em>'))
  assert.ok(html.includes('<del>删</del>'))
  assert.ok(html.includes('<code>a &lt; b</code>'))
  assert.ok(html.includes('href="https://example.com"'))
  assert.ok(html.includes('title="标题"'))
  assert.ok(html.includes('rel="noopener noreferrer nofollow"'))
  assert.ok(html.includes('<img src="https://example.com/a.png" alt="图"'))
  assert.ok(!html.includes('javascript:'))
  assert.ok(html.includes('&amp;'))
  assert.ok(html.includes('&lt;tag&gt;'))
  assert.ok(html.includes('<br>'))
  // 默认 renderMarkdownSourceToHtml 剥离图片
  const stripped = renderMarkdownSourceToHtml('![图](https://example.com/a.png)')
  assert.ok(!stripped.includes('<img'))
  assert.ok(stripped.includes('图'))
})

test('Markdown 链接协议净化：编码绕过/控制字符/协议相对/畸形 scheme 均拒绝', () => {
  const bad = [
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'java&#115;cript:alert(1)',
    'java&#x09;script:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    '//evil.example/x',
    '\\\\evil.example\\x',
    '  javascript:alert(1)',
    'https://example.com/' + 'a'.repeat(2100),
    'foo:bar',
  ]
  for (const raw of bad) {
    assert.equal(sanitizeUrl(raw, 'link'), null, raw)
  }
  assert.equal(sanitizeUrl('https://example.com/a?q=1&x=2', 'link'), 'https://example.com/a?q=1&x=2')
  assert.equal(sanitizeUrl('http://example.com/a', 'link'), 'http://example.com/a')
  assert.equal(sanitizeUrl('mailto:a@b.example', 'link'), 'mailto:a@b.example')
  assert.equal(sanitizeUrl('docs/readme.md', 'link'), 'docs/readme.md')
  assert.equal(sanitizeUrl('docs/readme.md', 'link', { allowRelative: false }), null)
  assert.equal(sanitizeUrl('#anchor', 'link'), '#anchor')
  assert.equal(sanitizeUrl('javascript:alert(1)', 'image'), null)
  assert.equal(sanitizeUrl('http://example.com/a.png', 'image'), null)
  assert.equal(sanitizeUrl('https://example.com/a.png', 'image'), 'https://example.com/a.png')
  assert.equal(sanitizeUrl('data:image/png;base64,AAAA', 'image'), null)

  const md = '[a](javascript:alert(1)) [b](java&#115;cript:alert(2)) [ok](https://ok.example)'
  const html = renderMarkdownSourceToHtml(md)
  assert.ok(!html.includes('javascript:'))
  assert.ok(!html.includes('href="java'))
  assert.ok(html.includes('href="https://ok.example"'))
  assert.ok(html.includes('>ok</a>'))
  assert.equal(escHtml('<a href="x">&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;')
  assert.equal(decodeHtmlEntitiesOnce('&#106;avascript:'), 'javascript:')
  assert.equal(decodeHtmlEntitiesOnce('&#x6A;'), 'j')
})

test('Markdown 原始 HTML 按文本显示，不产生可执行标签或事件属性', () => {
  const src = [
    '<script>alert(1)</script>',
    '<img src=x onerror="alert(2)">',
    '<iframe src="javascript:alert(3)"></iframe>',
    '<svg onload=alert(4)>',
    '<div style="background:url(javascript:alert(5))">hi</div>',
  ].join('\n\n')
  const html = renderMarkdownSourceToHtml(src)
  assert.ok(!/<script/i.test(html))
  assert.ok(!/<iframe/i.test(html))
  assert.ok(!/<svg/i.test(html))
  assert.ok(!/<img/i.test(html))
  assert.ok(!/<div/i.test(html))
  assert.ok(!html.includes('onerror=') || html.includes('&lt;img'))
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
  assert.ok(html.includes('&lt;img src=x onerror=&quot;alert(2)&quot;&gt;'))
})

test('Markdown 资源限制：maxBytes / maxNodes / maxDepth 截断并提示', () => {
  const trunc = parseMarkdown('x'.repeat(5000), { maxBytes: 100 })
  assert.ok(JSON.stringify(trunc).includes('截断'))
  const many = parseMarkdown(Array.from({ length: 2000 }, (_, i) => `- item ${i}`).join('\n'), { maxNodes: 100 })
  assert.ok(JSON.stringify(many).includes('截断'))
  const deep = parseMarkdown('> '.repeat(60) + 'deep', { maxDepth: 3 })
  assert.ok(deep.length > 0)
  assert.equal(parseMarkdown('').length, 0)
})

test('Markdown 纯文本提取（标题/列表/链接/图片/代码）', () => {
  const blocks = parseMarkdown('# 标题\n\n- **项** [link](https://example.com)\n\n![alt](https://example.com/x.png)\n\n`code`')
  const plain = markdownToPlainText(blocks)
  assert.ok(plain.includes('标题'))
  assert.ok(plain.includes('项'))
  assert.ok(plain.includes('link'))
  assert.ok(plain.includes('alt'))
  assert.ok(plain.includes('code'))
  assert.ok(!plain.includes('https://'))
})

test('Markdown React 渲染器零 innerHTML / dangerouslySetInnerHTML，且不引入额外依赖', () => {
  const src = readFileSync(resolve(ROOT, 'src/client/sql-studio/markdown-react.tsx'), 'utf8')
  assert.ok(!/dangerouslySetInnerHTML\s*=/.test(src))
  assert.ok(!/\.innerHTML\s*=/.test(src))
  assert.ok(!/dangerouslySetInnerHTML\s*:/.test(src))
  assert.ok(!src.includes('eval('))
  assert.ok(src.includes('sanitizeUrl'))
  assert.ok(src.includes('parseMarkdown'))
})

test('看板离线 HTML 包装：标题转义、文件名、空看板与快照回退', () => {
  const doc = createCityFacilitiesDashboard('2026-01-02T03:04:05.000Z', '城市 <概览>')
  const html = renderDashboardHtml(doc, {})
  assert.ok(html.includes('<!DOCTYPE html>'))
  assert.ok(html.includes('城市 &lt;概览&gt;'))
  assert.ok(html.includes('script-src \'none\''))
  assert.ok(!html.includes('<script'))
  assert.equal(dashboardExportFileName(doc, 'html'), '城市 概览.html')
  assert.equal(dashboardExportFileName(doc), '城市 概览.html')
  assert.equal(dashboardExportFileName(doc, 'md'), '城市 概览.md')

  const blank = createBlankDashboard('2026-01-02T03:04:05.000Z', '空')
  assert.ok(renderDashboardHtml(blank, {}).includes('空白看板'))

  // 快照回退：无 live 结果时使用 snapshot 并标注
  const withSnap = JSON.parse(serializeDashboard(doc))
  withSnap.cards = [withSnap.cards[0]]
  withSnap.snapshot = {
    capturedAt: '2026-01-02T03:04:05.000Z',
    cards: {
      k_total: {
        columns: [{ name: 'total', type: 'BIGINT' }],
        rows: [[42]],
        rowCount: 1,
        elapsedMs: 3,
        ranAt: '2026-01-02T03:04:05.000Z',
      },
    },
  }
  const snapHtml = renderDashboardHtml(withSnap, {})
  assert.ok(snapHtml.includes('42'))
  assert.ok(snapHtml.includes('快照'))
  // live 结果优先于快照
  const liveHtml = renderDashboardHtml(withSnap, {
    k_total: {
      columns: [{ name: 'total', type: 'BIGINT' }],
      rows: [[99]],
      rowCount: 1,
      elapsedMs: 3,
      ranAt: '2026-01-02T03:04:05.000Z',
    },
  })
  assert.ok(liveHtml.includes('99'))
  assert.ok(!liveHtml.includes('>42<'))
  assert.ok(!liveHtml.includes('上次快照'))
})
