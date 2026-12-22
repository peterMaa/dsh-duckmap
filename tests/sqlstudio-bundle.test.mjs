import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { serveAsset } from '../lib/http-utils.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(resolve(ROOT, rel), 'utf8')
const pkg = JSON.parse(read('package.json'))

/** 最小 req/res 桩（只喂 serveAsset 用到的字段）。 / Minimal req/res stubs for serveAsset. */
function fakeReq(headers = {}) {
  return { headers }
}
function fakeRes() {
  return {
    status: 0,
    headers: {},
    body: null,
    writeHead(status, headers) { this.status = status; this.headers = headers ?? {} },
    end(body) { this.body = body ?? null },
  }
}

/** 提取 bundle 中运行期 require 的模块 id（跨 bundle 共享 loader 的外部依赖）。 / Extract runtime require ids from a bundle. */
function runtimeRequires(text) {
  const ids = new Set()
  for (const m of text.matchAll(/require\(["']([^"']+)["']\)/g)) ids.add(m[1])
  return [...ids].sort()
}

const CODEMIRROR_RUNTIME_MARKERS = [
  'node_modules/@codemirror/',
  'node_modules/@lezer/',
  'cm-editor',
  'cm-content',
  'cm-scroller',
  'EditorView',
]

test('CodeMirror 6 全量内联在懒 chunk assets/sqlstudio.js，且仅此一个 chunk 含编辑器', () => {
  const chunkPath = resolve(ROOT, 'assets/sqlstudio.js')
  assert.ok(existsSync(chunkPath), 'assets/sqlstudio.js 必须存在')
  const chunk = read('assets/sqlstudio.js')
  assert.ok(statSync(chunkPath).size > 300_000, 'sqlstudio chunk 应完整内联 CodeMirror 6（>300KB）')

  // 绑定覆盖 1 指定的 7 个包全部打进 chunk / All 7 CodeMirror/Lezer packages from override 1 are bundled
  for (const p of [
    '@codemirror/state',
    '@codemirror/view',
    '@codemirror/language',
    '@codemirror/commands',
    '@codemirror/autocomplete',
    '@codemirror/lang-sql',
    '@lezer/highlight',
  ]) {
    assert.ok(
      chunk.includes(`node_modules/${p}/`),
      `assets/sqlstudio.js 应内联 ${p}`,
    )
  }
  assert.ok(chunk.includes('cm-editor'), '应包含 CodeMirror 编辑器 DOM 类名')
  assert.ok(chunk.includes('sql-studio'), '应包含 SQL Console 样式/组件标记')
  assert.ok(chunk.includes('SQL Console'), '应包含 SQL Console UI 文案')

  // 只允许平台共享外部依赖 react/react-dom / platform shared externals only
  assert.deepEqual(runtimeRequires(chunk), ['react', 'react-dom', 'react/jsx-runtime'])
  assert.ok(!chunk.includes('@deepseek-ai/'), 'sqlstudio 懒 chunk 不得值依赖 @deepseek-ai/*（purity gate）')

  // chunk 入口协议 / chunk entry protocol
  assert.ok(chunk.includes('window.__ModuleLoader__.load'), '懒 chunk 顶层必须走 DSH ModuleLoader')
  assert.ok(chunk.includes('id: "dsh-duckmap/sqlstudio"'), 'chunk id 必须是 dsh-duckmap/sqlstudio')
  assert.ok(chunk.includes('registerChunk("sqlstudio"'), 'chunk 应自注册 sqlstudio')
  assert.ok(chunk.includes('exports.SqlStudio = SqlStudio'), 'chunk 暴露 SqlStudio 具名导出')
  assert.ok(chunk.includes('exports.default = sqlStudioApi'), 'chunk 暴露 default API')

  // 所有其它产物（尤其 shell 与 gis chunk）不得含 CodeMirror/Lezer 运行时代码
  const assets = readdirSync(resolve(ROOT, 'assets')).filter((f) => f.endsWith('.js'))
  for (const f of assets) {
    if (f === 'sqlstudio.js') continue
    const text = read(`assets/${f}`)
    for (const marker of CODEMIRROR_RUNTIME_MARKERS) {
      assert.ok(!text.includes(marker), `assets/${f} 不应包含 CodeMirror/Lezer 标记 ${marker}`)
    }
  }
})

test('看板懒 chunk assets/dash.js：入口协议、无 CodeMirror/Lezer 标记、仅 React 运行时', () => {
  const chunkPath = resolve(ROOT, 'assets/dash.js')
  assert.ok(existsSync(chunkPath), 'assets/dash.js 必须存在（停靠看板懒 chunk）')
  const chunk = read('assets/dash.js')
  assert.ok(statSync(chunkPath).size > 30_000, 'dash chunk 应包含看板渲染与纯文档内核（>30KB）')
  assert.ok(statSync(chunkPath).size < 400_000, 'dash chunk 不应吞入编辑器/大依赖')

  // 不得含任何 CM/Lezer 运行时代码、标签或选择器（含大小写不敏感词）
  for (const marker of [...CODEMIRROR_RUNTIME_MARKERS, '@codemirror', '@lezer']) {
    assert.ok(!chunk.includes(marker), `assets/dash.js 不应包含 ${marker}`)
  }
  assert.ok(!/codemirror|lezer/i.test(chunk), 'dash chunk 不应包含 CodeMirror/Lezer 文案或代码')
  assert.ok(!chunk.includes('.cm-'), 'dash chunk CSS 不应包含 CM 选择器')

  // 运行期依赖仅 react / react/jsx-runtime（不共享其他平台模块）
  assert.deepEqual(runtimeRequires(chunk), ['react', 'react/jsx-runtime'])
  assert.ok(!chunk.includes('@deepseek-ai/'), 'dash chunk 不得值依赖 @deepseek-ai/*')

  // chunk 入口协议与导出
  assert.ok(chunk.includes('window.__ModuleLoader__.load'), 'dash chunk 顶层必须走 DSH ModuleLoader')
  assert.ok(chunk.includes('id: "dsh-duckmap/dash"'), 'chunk id 必须是 dsh-duckmap/dash')
  assert.ok(chunk.includes('registerChunk("dash"'), 'chunk 应自注册 dash')
  assert.ok(chunk.includes('exports.DashPane = DashPane'), 'chunk 暴露 DashPane')
  assert.ok(chunk.includes('exports.DashCardsView = DashCardsView'), 'chunk 暴露 DashCardsView')
  assert.ok(chunk.includes('exports.renderDashboardHtml = renderDashboardHtml'), 'chunk 暴露 renderDashboardHtml')
  assert.ok(chunk.includes('exports.ChartFigure = ChartFigure'), 'chunk 暴露 ChartFigure')
  assert.ok(chunk.includes('exports.default = dashApi'), 'chunk 暴露 default API')

  // 源码模式按需加载 sqlstudio（dash 初始加载不触发）
  assert.ok(chunk.includes('ensure("sqlstudio")'), 'dash 源码模式应通过 ensure("sqlstudio") 按需复用 JsonDocEditor')
  assert.ok(!chunk.includes('ensure("dash")'), 'dash chunk 自身不应再 ensure("dash")')
  assert.ok(chunk.includes('dashPaneRoot'), 'dash 样式/组件标记应内联')
  assert.ok(chunk.includes('dashGrid'), 'dash 网格布局样式应内联')
  assert.ok(chunk.includes('mdTable'), 'Markdown 样式应随 dash chunk 内联')
  assert.ok(chunk.includes('dashExportHtml'), 'dash 停靠面板导出 HTML 动作应存在')
})

test('shell lib/client.js 保持纯净：无 CodeMirror/Lezer，外部依赖仅平台白名单', () => {
  const shell = read('lib/client.js')
  for (const marker of [...CODEMIRROR_RUNTIME_MARKERS, '@codemirror', '@lezer']) {
    assert.ok(!shell.includes(marker), `shell lib/client.js 不应包含 ${marker}`)
  }
  assert.ok(shell.length < statSync(resolve(ROOT, 'assets/sqlstudio.js')).size, 'shell 体积应小于 sqlstudio 懒 chunk')
  assert.ok(statSync(resolve(ROOT, 'lib/client.js')).size <= 520 * 1024, `shell 体积应 ≤ ~520KB（实际 ${statSync(resolve(ROOT, 'lib/client.js')).size}）`)
  for (const parserMarker of ['parseMarkdown', 'renderMarkdownSourceToHtml', 'exportDashboardHtml', 'exportNotebookHtml', 'DashCardsView']) {
    assert.ok(!shell.includes(parserMarker), `shell lib/client.js 不应包含 Markdown/看板解析与渲染实现 ${parserMarker}`)
  }

  // client bundle purity gate：运行期 require 只允许共享 React / 平台宿主基础组件白名单
  const allowed = new Set([
    'react',
    'react/jsx-runtime',
    '@deepseek-ai/dsh-client-ui-primitives',
    '@deepseek-ai/dsh-client-ui-primitives/client',
  ])
  for (const id of runtimeRequires(shell)) {
    assert.ok(allowed.has(id), `shell 外部依赖 ${id} 不在平台白名单内（purity gate）`)
  }

  // shell 侧通过 ensure('sqlstudio') 按需拉取工作台（位于 gis chunk 的 MapView）
  const gis = read('assets/gis.js')
  assert.ok(gis.includes('ensure("sqlstudio")'), 'gis chunk 应按需加载 sqlstudio')
  assert.ok(gis.includes('ensure("dash")'), 'gis chunk 应按需加载 dash（停靠看板/导出一侧）')
  assert.ok(gis.includes('DashPaneLoader'), 'gis chunk 应包含停靠面板 dash 懒加载分支')
  for (const marker of CODEMIRROR_RUNTIME_MARKERS) {
    assert.ok(!gis.includes(marker), `gis chunk 不应包含 ${marker}`)
  }
})

test('静态导入边界：仅 sql-studio/SqlEditor 与 sql-language 可引入 @codemirror / @lezer', () => {
  const walk = (dir) => {
    const out = []
    for (const ent of readdirSync(resolve(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${ent.name}`
      if (ent.isDirectory()) out.push(...walk(rel))
      else if (/\.(ts|tsx)$/.test(ent.name)) out.push(rel)
    }
    return out
  }
  const allowedFiles = new Set([
    'src/client/sql-studio/SqlEditor.tsx',
    'src/client/sql-studio/sql-language.ts',
  ])
  for (const rel of walk('src/client')) {
    const text = read(rel)
    if (allowedFiles.has(rel)) continue
    assert.ok(!/from\s+['"]@(codemirror|lezer)\//.test(text), `${rel} 不得静态导入 @codemirror/@lezer`)
  }

  // 懒 chunk 入口源码注册 + 不直接值导入 shell i18n（i18n 只能由 shell index.tsx 值导入）
  const entry = read('src/client/chunks/sqlstudio.ts')
  assert.match(entry, /registerChunk\('sqlstudio'/)
  assert.ok(!/from\s+['"][^'"]*webgis-i18n/.test(entry), 'chunk 入口不得值导入 webgis-i18n')
  assert.ok(read('src/client/chunk-loader.ts').includes("sqlstudio: 'sqlstudio.js'"), 'CHUNK_FILES 应映射 sqlstudio')
  assert.ok(read('src/client/chunk-loader.ts').includes("dash: 'dash.js'"), 'CHUNK_FILES 应映射 dash')
  const dashEntry = read('src/client/chunks/dash.ts')
  assert.match(dashEntry, /registerChunk\('dash'/)
  assert.ok(!/from\s+['"][^'"]*sqlstudio/.test(dashEntry), 'dash 入口不得静态导入 sqlstudio 编辑器')
  for (const rel of walk('src/client/dash')) {
    const text = read(rel)
    assert.ok(!/from\s+['"]@(codemirror|lezer)\//.test(text), `${rel} 不得静态导入 @codemirror/@lezer`)
    assert.ok(!/from\s+['"][^'"]*SqlEditor/.test(text), `${rel} 不得静态导入 SqlEditor`)
  }

  // 仅 shell index.tsx 可值导入 webgis-i18n；其余（含懒 chunk / sql-studio）一律 import type
  const clientFiles = walk('src/client')
  for (const rel of clientFiles) {
    if (rel === 'src/client/index.tsx') continue
    const text = read(rel)
    const importLines = text.split('\n').filter((l) => /^\s*import\s/.test(l) && /webgis-i18n/.test(l))
    for (const line of importLines) {
      assert.match(line, /^\s*import\s+type\b/, `${rel} 只能 import type 引用 webgis-i18n`)
    }
  }
})

test('依赖边界：7 个 CodeMirror/Lezer 包仅在 devDependencies；无 .xls 解析依赖与 react-virtual', () => {
  const dev = pkg.devDependencies ?? {}
  const deps = pkg.dependencies ?? {}
  const expected = {
    '@codemirror/state': /^\^?6\./,
    '@codemirror/view': /^\^?6\./,
    '@codemirror/language': /^\^?6\./,
    '@codemirror/commands': /^\^?6\./,
    '@codemirror/autocomplete': /^\^?6\./,
    '@codemirror/lang-sql': /^\^?6\./,
    '@lezer/highlight': /^\^?1\./,
  }
  for (const [name, range] of Object.entries(expected)) {
    assert.ok(dev[name], `${name} 应在 devDependencies（仅构建期打包进懒 chunk）`)
    assert.match(dev[name], range, `${name} 版本应在 6.x/1.x（纯 JS 零原生依赖）`)
    assert.equal(deps[name], undefined, `${name} 不应出现在后端 dependencies`)
  }

  const allDeps = [...Object.keys(dev), ...Object.keys(deps)]
  const forbidden = allDeps.filter((n) =>
    /(@tanstack\/react-virtual|react-virtualized|react-window|^xlsx$|sheetjs|node-xlsx|exceljs|read-excel|^xls|^xlsjs$|xls-reader|@deepseek-ai\/.*virtual)/i.test(n))
  assert.deepEqual(forbidden, [], '绑定覆盖 2：不得新增 .xls 解析依赖或 react-virtual')

  // 零新增解析依赖：Markdown/JSON 使用自研精简实现与既有 CodeMirror StreamLanguage
  const forbiddenNewDeps = allDeps.filter((n) =>
    /^(marked|markdown-it|remark|rehype|dompurify|sanitize-html|isomorphic-dompurify|micromark|mdast|unified|highlight\.js|prismjs|js-yaml|yaml|json5|ajv|zod-to-json-schema)$/i.test(n))
  assert.deepEqual(forbiddenNewDeps, [], '不得新增 Markdown/HTML 净化/YAML/JSON schema 等运行时解析依赖')

  // .xls OLE2 拒绝逻辑存在于 mounts.ts（只做魔数识别并引导另存，不自研/引入解析器）
  const mounts = read('src/sql-studio/mounts.ts')
  assert.ok(mounts.includes('XLS_LEGACY_MESSAGE'), '应保留旧版 .xls 引导错误信息')
  assert.ok(mounts.includes('parseXlsxBuffer'), '.xlsx 复用既有 parseXlsxBuffer')
})

test('serveAsset 允许 sqlstudio.js：no-cache + ETag + 304，路径穿越全部 404', async () => {
  const disk = readFileSync(resolve(ROOT, 'assets/sqlstudio.js'))
  const res = fakeRes()
  await serveAsset(fakeReq(), res, 'sqlstudio.js')
  assert.equal(res.status, 200)
  assert.match(String(res.headers['content-type']), /application\/javascript/)
  assert.match(String(res.headers['cache-control']), /no-cache/)
  assert.doesNotMatch(String(res.headers['cache-control']), /max-age/)
  assert.ok(res.headers.etag, '应带 ETag')
  assert.equal(res.body.byteLength, disk.byteLength, '下发内容与 assets/sqlstudio.js 一致')

  const cached = fakeRes()
  await serveAsset(fakeReq({ 'if-none-match': res.headers.etag }), cached, 'sqlstudio.js')
  assert.equal(cached.status, 304)
  assert.equal(cached.body, null)

  for (const bad of ['../sqlstudio.js', 'assets/sqlstudio.js', '../lib/client.js', 'sqlstudio.js.map', '']) {
    const denied = fakeRes()
    await serveAsset(fakeReq(), denied, bad)
    assert.equal(denied.status, 404, `${JSON.stringify(bad)} 必须被白名单拒绝`)
  }
})

test('serveAsset 允许 dash.js：no-cache + ETag + 304，路径穿越全部 404', async () => {
  const disk = readFileSync(resolve(ROOT, 'assets/dash.js'))
  const res = fakeRes()
  await serveAsset(fakeReq(), res, 'dash.js')
  assert.equal(res.status, 200)
  assert.match(String(res.headers['content-type']), /application\/javascript/)
  assert.match(String(res.headers['cache-control']), /no-cache/)
  assert.ok(res.headers.etag, '应带 ETag')
  assert.equal(res.body.byteLength, disk.byteLength, '下发内容与 assets/dash.js 一致')

  const cached = fakeRes()
  await serveAsset(fakeReq({ 'if-none-match': res.headers.etag }), cached, 'dash.js')
  assert.equal(cached.status, 304)
  assert.equal(cached.body, null)

  for (const bad of ['../dash.js', 'assets/dash.js', '../lib/client.js', 'dash.js.map', '']) {
    const denied = fakeRes()
    await serveAsset(fakeReq(), denied, bad)
    assert.equal(denied.status, 404, `${JSON.stringify(bad)} 必须被白名单拒绝`)
  }
})
