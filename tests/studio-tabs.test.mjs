// SQL Console 多类型标签模型（tabs.ts）与会话标签缓存（session-store）：纯 reducer、脏标记、保存/冲突/重载与源码修复。 / Studio tabs reducer & session store tests.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createTab,
  createTabFromFile,
  serializeTab,
  recomputeDirty,
  updateTabSql,
  updateNotebookDoc,
  updateNotebookCell,
  addNotebookCell,
  removeNotebookCell,
  moveNotebookCell,
  updateDashboardDoc,
  setDashboardSourceText,
  applyDashboardSourceValidation,
  validateDashboardSource,
  setNotebookSourceText,
  applyNotebookSourceValidation,
  validateNotebookSource,
  upsertDashboardCard,
  removeDashboardCard,
  applySaveSuccess,
  applySaveAsSuccess,
  applyRenameSuccess,
  markExternalChanged,
  markMissing,
  applyReloadSuccess,
  buildNotebookForSave,
  buildDashboardForSave,
  snapshotRuntimeFromNotebook,
  snapshotRuntimeFromDashboard,
  notebookResultLookup,
  dashboardResultLookup,
  validateNotebookTabDoc,
  normalizeRelPath,
  sameRelPath,
  kindFromPath,
  tabKindForDocKind,
  docKindForTab,
  defaultExtForTab,
  maxBytesForTab,
} from '../lib/client/sql-studio/tabs.js'
import {
  createAnalysisNotebook,
  createBlankNotebook,
  createBlankDashboard,
  createCityFacilitiesDashboard,
  serializeDashboard,
  serializeNotebook,
} from '../lib/studio-docs/index.js'
import {
  studioSessionStore,
  sessionStoreKey,
} from '../lib/client/sql-studio/session-store.js'

const NOW = '2026-04-05T06:07:08.000Z'

function makeNb() {
  return createTab('notebook', { id: 2, title: '未命名笔记本', now: NOW })
}

function makeDash(template = 'blank') {
  return createTab('dashboard', { id: 3, title: '未命名看板', template, now: NOW })
}

test('路径与类型工具：normalizeRelPath / sameRelPath / kindFromPath / 扩展名映射 / 限制', () => {
  assert.equal(normalizeRelPath('./a//b/../c.sql'), 'a/c.sql')
  assert.equal(normalizeRelPath('a\\b\\x.nb'), 'a/b/x.nb')
  assert.equal(normalizeRelPath('  '), '')
  assert.equal(sameRelPath('a/b.sql', './a/b.sql'), true)
  assert.equal(sameRelPath('a/b.sql', 'a/c.sql'), false)
  assert.equal(sameRelPath('', ''), false)
  assert.equal(sameRelPath(undefined, 'a.sql'), false)
  assert.equal(kindFromPath('x.SQL'), 'query')
  assert.equal(kindFromPath('dir/a.NB'), 'notebook')
  assert.equal(kindFromPath('a.dash'), 'dashboard')
  assert.equal(kindFromPath('a.txt'), null)
  assert.equal(docKindForTab('query'), 'sql')
  assert.equal(docKindForTab('notebook'), 'nb')
  assert.equal(docKindForTab('dashboard'), 'dash')
  assert.equal(tabKindForDocKind('sql'), 'query')
  assert.equal(tabKindForDocKind('nb'), 'notebook')
  assert.equal(tabKindForDocKind('dash'), 'dashboard')
  assert.equal(defaultExtForTab('query'), '.sql')
  assert.equal(defaultExtForTab('notebook'), '.nb')
  assert.equal(defaultExtForTab('dashboard'), '.dash')
  assert.equal(maxBytesForTab('query'), 512 * 1024)
  assert.equal(maxBytesForTab('notebook'), 4 * 1024 * 1024)
  assert.equal(maxBytesForTab('dashboard'), 1024 * 1024)
})

test('createTab：三类默认标签、模板与初始状态', () => {
  const q = createTab('query', { id: 1, title: '未命名查询', sql: 'SELECT 1' })
  assert.equal(q.kind, 'query')
  assert.equal(q.id, 1)
  assert.equal(q.sql, 'SELECT 1')
  assert.equal(q.savedText, 'SELECT 1')
  assert.equal(q.dirty, false)
  assert.equal(q.filePath, undefined)
  assert.equal(serializeTab(q), 'SELECT 1')

  const nb = makeNb()
  assert.equal(nb.kind, 'notebook')
  assert.equal(nb.viewMode, 'preview')
  assert.equal(nb.dirty, false)
  assert.equal(nb.doc.format, 'duckmap-notebook')
  assert.equal(nb.doc.cells.length, 1)
  assert.equal(nb.sourceText, serializeNotebook(nb.doc))
  assert.deepEqual(nb.validationErrors, [])
  assert.equal(nb.activeCellId, nb.doc.cells[0].id)
  assert.equal(nb.runMode, null)
  assert.equal(nb.onError, 'stop')
  assert.equal(nb.runOwner, null)

  const nbTpl = createTab('notebook', { id: 4, template: 'analysis', now: NOW })
  assert.equal(nbTpl.doc.cells.length, 3)
  assert.equal(nbTpl.doc.meta.description, '交互式空间数据分析')

  const dash = makeDash()
  assert.equal(dash.kind, 'dashboard')
  assert.equal(dash.viewMode, 'preview')
  assert.equal(dash.doc.format, 'duckmap-dashboard')
  assert.equal(dash.doc.cards.length, 0)
  assert.equal(dash.dirty, false)
  assert.deepEqual(dash.validationErrors, [])
  assert.equal(dash.refreshing, false)
  assert.equal(dash.refreshOwner, null)
  assert.equal(dash.sourceText, serializeDashboard(dash.doc))

  const city = makeDash('cityFacilities')
  assert.equal(city.doc.cards.length, 4)
  assert.equal(city.doc.meta.title, '未命名看板')
  assert.equal(dash.results && Object.keys(dash.results).length, 0)
  // 带快照的文档创建标签时初始化快照结果
  const snapDashDoc = createCityFacilitiesDashboard(NOW)
  snapDashDoc.snapshot = {
    capturedAt: NOW,
    cards: {
      k_total: { columns: [{ name: 'total', type: 'BIGINT' }], rows: [[7]], rowCount: 1, elapsedMs: 1, ranAt: NOW },
    },
  }
  const snapDash = createTab('dashboard', { id: 9, doc: snapDashDoc })
  assert.equal(snapDash.results.k_total?.status, 'success')
  assert.equal(snapDash.results.k_total?.fromSnapshot, true)
  assert.equal(snapDash.dirty, false)
})

test('createTabFromFile：有效文件规范化 savedText；无效 JSON 以 source 模式打开且初始不脏', () => {
  // 查询
  const q = createTabFromFile('query', './q/a.sql', 'SELECT 1;\n', { id: 1, mtimeMs: 100, hash: 'a'.repeat(64) })
  assert.equal(q.filePath, 'q/a.sql')
  assert.equal(q.title, 'a')
  assert.equal(q.savedText, 'SELECT 1;\n')
  assert.equal(q.dirty, false)
  assert.equal(q.mtimeMs, 100)
  assert.equal(q.hash, 'a'.repeat(64))

  // 有效笔记本（带尾随换行/空白 → 规范化后 savedText 仍不脏）
  const nbText = serializeNotebook(createBlankNotebook(NOW, '测试'))
  const validNb = createTabFromFile('notebook', 'notes/test.nb', `${nbText}\n`)
  assert.equal(validNb.dirty, false)
  assert.equal(validNb.viewMode, 'preview')
  assert.equal(validNb.savedText, nbText)
  assert.equal(validNb.filePath, 'notes/test.nb')
  assert.equal(validNb.title, 'test')
  assert.deepEqual(validNb.loadErrors ?? [], [])

  // 有效看板
  const dText = serializeDashboard(createBlankDashboard(NOW, '看板'))
  const validDash = createTabFromFile('dashboard', 'boards/b.dash', `${dText}\n`)
  assert.equal(validDash.dirty, false)
  assert.equal(validDash.viewMode, 'preview')
  assert.equal(validDash.savedText, dText)
  assert.deepEqual(validDash.validationErrors, [])

  // 无效 .nb → source 模式，savedText=原文 → dirty false
  const badNbText = '{"format":"duckmap-notebook", broken'
  const badNb = createTabFromFile('notebook', 'bad.nb', badNbText)
  assert.equal(badNb.viewMode, 'source')
  assert.equal(badNb.sourceText, badNbText)
  assert.equal(badNb.savedText, badNbText)
  assert.equal(badNb.dirty, false)
  assert.equal(serializeTab(badNb), badNbText)
  assert.ok(badNb.validationErrors.length > 0)
  assert.equal(badNb.validationErrors[0].code, 'JSON_PARSE')
  assert.equal(badNb.loadErrors.length, 1)
  assert.deepEqual(badNb.results, {})

  // 无效 .dash → source 模式
  const badDashText = '{ "format": "duckmap-dashboard", "schemaVersion": 1, "meta": {}, "cards": "x" }'
  const badDash = createTabFromFile('dashboard', 'bad.dash', badDashText)
  assert.equal(badDash.viewMode, 'source')
  assert.equal(badDash.sourceText, badDashText)
  assert.equal(badDash.savedText, badDashText)
  assert.equal(badDash.dirty, false)
  assert.ok(badDash.validationErrors.length > 0)
  assert.ok(badDash.loadErrors.length > 0)
  assert.equal(serializeTab(badDash), badDashText)
  // 在无效源码上编辑即变脏并阻止保存（由上层校验）
  const edited = setDashboardSourceText(badDash, badDashText + ' ')
  assert.equal(edited.dirty, true)
  assert.equal(serializeTab(edited), badDashText + ' ')
})

test('Query reducer：编辑变脏、改回原样自动清除脏标记', () => {
  const q = createTab('query', { id: 1, sql: 'SELECT 1' })
  const q2 = updateTabSql(q, 'SELECT 2')
  assert.equal(q2.dirty, true)
  assert.equal(q.sql, 'SELECT 1', '纯函数不修改入参')
  assert.equal(serializeTab(q2), 'SELECT 2')
  const q3 = updateTabSql(q2, 'SELECT 1')
  assert.equal(q3.dirty, false)
  assert.equal(updateTabSql(q, 'SELECT 1'), q, '无变化应返回同一引用')
})

test('Notebook reducer：单元格增删改移、stale 标记、至少一格与 source 同步', () => {
  let tab = makeNb()
  const firstId = tab.doc.cells[0].id
  // 修改 SQL 并带结果 → 结果标 stale
  tab = updateNotebookDoc(tab, {
    ...tab.doc,
    cells: [{ id: firstId, type: 'sql', source: 'SELECT 1' }],
  })
  tab = { ...tab, results: { [firstId]: { status: 'success', ranAt: 1 } } }
  tab = updateNotebookCell(tab, firstId, { source: 'SELECT 2' })
  assert.equal(tab.results[firstId].stale, true)
  assert.equal(tab.results[firstId].status, 'success')
  assert.equal(tab.dirty, true)
  assert.equal(tab.sourceText, serializeNotebook(tab.doc))

  // 标题/图表/maxRows/cacheResult
  tab = updateNotebookCell(tab, firstId, { title: '查询', chart: { kind: 'bar', xField: 'a', yField: 'b' }, maxRows: 10, cacheResult: true })
  const cell = tab.doc.cells[0]
  assert.equal(cell.type, 'sql')
  assert.equal(cell.title, '查询')
  assert.equal(cell.maxRows, 10)
  assert.equal(cell.cacheResult, true)

  // 添加 markdown / sql
  const addedMd = addNotebookCell(tab, 'markdown', firstId)
  tab = addedMd.tab
  assert.equal(addedMd.tab.activeCellId, addedMd.cellId)
  assert.equal(tab.doc.cells.length, 2)
  assert.equal(tab.doc.cells[1].type, 'markdown')
  const addedSql = addNotebookCell(tab, 'sql')
  tab = addedSql.tab
  assert.equal(tab.doc.cells.length, 3)
  assert.equal(tab.doc.cells[2].id, addedSql.cellId)

  // 移动
  const moved = moveNotebookCell(tab, addedSql.cellId, 'up')
  assert.equal(moved.doc.cells[1].id, addedSql.cellId)
  assert.equal(moveNotebookCell(tab, tab.doc.cells[0].id, 'up'), tab, '越界移动无变化')
  // 删除：清理结果与 activeCellId 回退
  tab = { ...moved, results: { ...moved.results, [addedSql.cellId]: { status: 'success' } } }
  const removed = removeNotebookCell({ ...tab, activeCellId: addedSql.cellId }, addedSql.cellId)
  assert.equal(removed.doc.cells.length, 2)
  assert.equal(addedSql.cellId in removed.results, false)
  assert.ok(removed.doc.cells.some((c) => c.id === removed.activeCellId))

  // 删除最后一个单元格：自动保留一个空白 SQL 格
  const onlyOne = createTab('notebook', { id: 7, now: NOW })
  const kept = removeNotebookCell(onlyOne, onlyOne.doc.cells[0].id)
  assert.equal(kept.doc.cells.length, 1)
  assert.equal(kept.doc.cells[0].type, 'sql')
  assert.equal(kept.doc.cells[0].source, '')
})

test('Notebook 源码模式：编辑/校验/有效同步 doc/无效保留上版；源码修复后可保存', () => {
  const badText = '{broken'
  const bad = createTabFromFile('notebook', 'broken.nb', badText)
  assert.equal(validateNotebookSource(badText).ok, false)
  assert.equal(validateNotebookSource('[]').ok, false)
  const valid = validateNotebookSource(serializeNotebook(createBlankNotebook(NOW, '修复后')))
  assert.equal(valid.ok, true)

  const edited = setNotebookSourceText(bad, `  ${badText}`)
  assert.equal(edited.dirty, true)
  const stillBad = validateNotebookSource(edited.sourceText)
  const invalid = applyNotebookSourceValidation(edited, edited.sourceText, stillBad)
  assert.equal(invalid.doc.meta.title, bad.doc.meta.title, '无效源码保留上次 doc')
  assert.ok(invalid.validationErrors.length > 0)
  assert.equal(invalid.dirty, true)

  const fixedText = serializeNotebook(createBlankNotebook(NOW, '修好的笔记本'))
  const fixed = applyNotebookSourceValidation(invalid, fixedText, validateNotebookSource(fixedText))
  assert.equal(fixed.validationErrors.length, 0)
  assert.equal(fixed.doc.meta.title, '修好的笔记本')
  assert.equal(fixed.sourceText, fixedText)
  assert.equal(fixed.activeCellId, fixed.doc.cells[0].id)
  assert.equal(fixed.dirty, true)
  assert.equal(serializeTab(fixed), fixedText, 'source 模式序列化源码文本')

  // 源码模式编辑标记脏（预览模式以 doc 序列化为准）
  const nb = makeNb()
  const nbSource = { ...nb, viewMode: 'source', sourceText: serializeNotebook(nb.doc) }
  const nb2 = setNotebookSourceText(nbSource, nbSource.sourceText + ' ')
  assert.equal(nb2.dirty, true)
  assert.equal(setNotebookSourceText(nbSource, nbSource.sourceText), nbSource)
  const previewEdit = setNotebookSourceText(nb, serializeNotebook(nb.doc) + ' ')
  assert.equal(previewEdit.dirty, false, '预览模式不以 sourceText 计算脏标记')
})

test('Dashboard reducer：卡片增删、源码校验、无效保留上次有效预览与脏标记', () => {
  let tab = makeDash()
  const card = {
    id: 'k_1',
    type: 'kpi',
    title: '总数',
    layout: { w: 3 },
    sql: 'SELECT count(*) AS n',
    valueField: 'n',
  }
  tab = upsertDashboardCard(tab, card)
  assert.equal(tab.doc.cards.length, 1)
  assert.equal(tab.dirty, true)
  assert.equal(tab.sourceText, serializeDashboard(tab.doc))
  tab = upsertDashboardCard(tab, { ...card, title: '更新后' })
  assert.equal(tab.doc.cards.length, 1)
  assert.equal(tab.doc.cards[0].title, '更新后')

  // 切到源码模式（模拟编辑器行为）
  const sourceTab = { ...tab, viewMode: 'source', sourceText: serializeDashboard(tab.doc), validationErrors: [] }
  assert.equal(sourceTab.dirty, true, '已有改动保持脏')
  const sourceText = serializeDashboard(tab.doc)
  const badSource = sourceText.replace('"title": "更新后"', '"title": 123')
  const badRes = validateDashboardSource(badSource)
  assert.equal(badRes.ok, false)
  const invalid = applyDashboardSourceValidation(sourceTab, badSource, badRes)
  assert.equal(invalid.doc.cards[0].title, '更新后', '无效源码保留上次有效 doc')
  assert.ok(invalid.validationErrors.length > 0)
  assert.equal(invalid.dirty, true)
  assert.equal(serializeTab(invalid), badSource)
  const badJson = validateDashboardSource('{nope')
  assert.equal(badJson.ok, false)
  assert.equal(badJson.errors[0].code, 'JSON_PARSE')
  assert.equal(applyDashboardSourceValidation(invalid, invalid.sourceText, badRes), invalid, '同输入同错误数返回同引用')

  // 有效源码同步 doc 并清错误
  const newDoc = createBlankDashboard(NOW, '新标题')
  const goodText = serializeDashboard(newDoc)
  const validRes = validateDashboardSource(goodText)
  assert.equal(validRes.ok, true)
  const fixed = applyDashboardSourceValidation(invalid, goodText, validRes)
  assert.equal(fixed.validationErrors.length, 0)
  assert.equal(fixed.doc.meta.title, '新标题')
  assert.equal(fixed.sourceText, goodText)
  assert.equal(fixed.dirty, true)
  assert.equal(serializeTab(fixed), goodText)

  // 未更改内容在源码模式不脏
  const clean = makeDash()
  const cleanSource = { ...clean, viewMode: 'source', sourceText: serializeDashboard(clean.doc) }
  assert.equal(recomputeDirty(cleanSource).dirty, false)
  const cleanedInvalid = setDashboardSourceText(cleanSource, serializeDashboard(clean.doc) + ' ')
  assert.equal(cleanedInvalid.dirty, true)

  // 删除卡片清理结果
  const withResult = { ...fixed, doc: { ...fixed.doc, cards: [card] }, results: { k_1: { status: 'success' } } }
  const removed = removeDashboardCard(withResult, 'k_1')
  assert.equal(removed.doc.cards.length, 0)
  assert.equal('k_1' in removed.results, false)
  assert.equal(removeDashboardCard(removed, 'nope'), removed)
})

test('applySaveSuccess / applySaveAsSuccess / applyRenameSuccess：绑定路径、清理脏与外部状态', () => {
  const q = createTab('query', { id: 1, sql: 'SELECT 1' })
  const q2 = updateTabSql(q, 'SELECT 2')
  const savedQ = applySaveSuccess(q2, { path: './dir/q1.sql', mtimeMs: 555, hash: 'h1' }, 'SELECT 2', undefined, undefined)
  assert.equal(savedQ.filePath, 'dir/q1.sql')
  assert.equal(savedQ.title, 'q1')
  assert.equal(savedQ.mtimeMs, 555)
  assert.equal(savedQ.hash, 'h1')
  assert.equal(savedQ.savedText, 'SELECT 2')
  assert.equal(savedQ.dirty, false)
  assert.equal(q2.dirty, true, '纯函数不修改入参')

  // 笔记本：保存成功清 loadErrors/validationErrors，保留实时 results
  const badNb = createTabFromFile('notebook', 'x.nb', '{bad')
  const fixedText = serializeNotebook(createBlankNotebook(NOW, '保存后'))
  const fixedTab = applyNotebookSourceValidation(badNb, fixedText, validateNotebookSource(fixedText))
  const liveTab = { ...fixedTab, results: { [fixedTab.doc.cells[0].id]: { status: 'success', ranAt: 123 } } }
  const builtNb = buildNotebookForSave(liveTab, NOW)
  assert.equal(builtNb.doc.meta.updatedAt, NOW)
  const savedNb = applySaveSuccess(liveTab, { path: 'notes/fixed.nb', mtimeMs: 10, hash: 'h2' }, builtNb.text, builtNb.doc, liveTab.doc)
  assert.equal(savedNb.filePath, 'notes/fixed.nb')
  assert.equal(savedNb.title, 'fixed')
  assert.equal(savedNb.dirty, false)
  assert.equal(savedNb.validationErrors.length, 0)
  assert.equal(savedNb.loadErrors, undefined)
  assert.ok(savedNb.results[liveTab.doc.cells[0].id], '保存后保留实时结果')

  // 保存期间继续编辑（keepCurrentDoc）：保留新 doc 与脏状态
  const baseDoc = liveTab.doc
  const editedTab = updateNotebookCell(liveTab, baseDoc.cells[0].id, { source: 'SELECT 999' })
  const savedDuringEdit = applySaveSuccess(editedTab, { path: 'notes/fixed.nb', mtimeMs: 11 }, builtNb.text, builtNb.doc, baseDoc)
  assert.equal(savedDuringEdit.doc, editedTab.doc)
  assert.equal(savedDuringEdit.dirty, true)
  assert.equal(savedDuringEdit.savedText, builtNb.text)
  assert.equal(savedDuringEdit.sourceText, serializeNotebook(editedTab.doc))

  // 看板：源码模式保存后清错误、保留源码模式、保留结果
  const badDash = createTabFromFile('dashboard', 'b.dash', '{bad')
  const goodDashDoc = createCityFacilitiesDashboard(NOW, '保存看板')
  goodDashDoc.cards = [goodDashDoc.cards[0]]
  const goodText = serializeDashboard(goodDashDoc)
  const dashTab = applyDashboardSourceValidation(badDash, goodText, validateDashboardSource(goodText))
  const liveDash = { ...dashTab, results: { k_total: { status: 'success', ranAt: 1 } } }
  const builtDash = buildDashboardForSave(liveDash, NOW)
  assert.equal(builtDash.doc.meta.updatedAt, NOW)
  const savedDash = applySaveSuccess(liveDash, { path: 'boards/good.dash', mtimeMs: 20, hash: 'h3' }, builtDash.text, builtDash.doc, liveDash.doc)
  assert.equal(savedDash.filePath, 'boards/good.dash')
  assert.equal(savedDash.title, 'good')
  assert.equal(savedDash.dirty, false)
  assert.equal(savedDash.viewMode, 'source')
  assert.deepEqual(savedDash.validationErrors, [])
  assert.equal(savedDash.loadErrors, undefined)
  assert.equal(savedDash.sourceText, builtDash.text)
  assert.ok(savedDash.results.k_total, '保存后保留看板实时结果')

  // 另存为：同保存但路径切新
  const saveAs = applySaveAsSuccess(q2, { path: 'copy/q1.sql', mtimeMs: 1 }, 'SELECT 2')
  assert.equal(saveAs.filePath, 'copy/q1.sql')
  assert.equal(saveAs.dirty, false)

  // 重命名：改路径/标题/mtime/hash，内容不变
  const renamed = applyRenameSuccess(savedQ, { from: 'dir/q1.sql', to: 'moved/q2.sql', meta: { path: 'moved/q2.sql', mtimeMs: 777, hash: 'h4' } })
  assert.equal(renamed.filePath, 'moved/q2.sql')
  assert.equal(renamed.title, 'q2')
  assert.equal(renamed.mtimeMs, 777)
  assert.equal(renamed.hash, 'h4')
  assert.equal(renamed.dirty, false)
  assert.equal(renamed.savedText, savedQ.savedText)
})

test('外部变更/缺失与重载：无效重载回到源码模式，有效重载重置为不脏', () => {
  const q = createTab('query', { id: 1, sql: 'SELECT 1' })
  const ext = markExternalChanged(q, true)
  assert.equal(ext.externalChanged, true)
  assert.equal(markExternalChanged(ext, true), ext)
  const missing = markMissing(ext, true)
  assert.equal(missing.missing, true)
  const back = markMissing(missing, false)
  assert.equal(back.missing, false)
  assert.equal(back.externalChanged, false)

  const reloaded = applyReloadSuccess(ext, 'a.sql', 'SELECT 9', { mtimeMs: 5, hash: 'x' })
  assert.equal(reloaded.sql, 'SELECT 9')
  assert.equal(reloaded.dirty, false)
  assert.equal(reloaded.filePath, 'a.sql')
  assert.equal(reloaded.externalChanged, undefined)
  assert.equal(reloaded.id, 1, '重载保留标签 id')

  const nb = makeNb()
  const reloadedNbBad = applyReloadSuccess(nb, 'broken.nb', '{bad', { mtimeMs: 6 })
  assert.equal(reloadedNbBad.viewMode, 'source')
  assert.equal(reloadedNbBad.sourceText, '{bad')
  assert.equal(reloadedNbBad.dirty, false)
  assert.ok(reloadedNbBad.validationErrors.length > 0)
  assert.equal(reloadedNbBad.id, nb.id)
  const reloadedDashBad = applyReloadSuccess(makeDash(), 'broken.dash', '{bad', { mtimeMs: 7 })
  assert.equal(reloadedDashBad.viewMode, 'source')
  assert.ok(reloadedDashBad.validationErrors.length > 0)
  assert.equal(reloadedDashBad.dirty, false)
  assert.equal(reloadedDashBad.id, 3)
})

test('保存构建器：buildNotebookForSave / buildDashboardForSave 快照仅缓存标记卡/单元并裁剪', () => {
  let nb = makeNb()
  const cellId = nb.doc.cells[0].id
  nb = updateNotebookCell(nb, cellId, { source: 'SELECT 1', cacheResult: true })
  nb = {
    ...nb,
    results: {
      [cellId]: {
        status: 'success',
        ranAt: Date.parse(NOW),
        result: {
          apiVersion: 1,
          queryId: 'q',
          statementKind: 'select',
          columns: [{ name: 'n', type: 'BIGINT' }],
          rows: [[42]],
          rowCount: 1,
          truncated: false,
          elapsedMs: 4,
          referencedRelations: [],
        },
      },
      other: { status: 'success', result: { apiVersion: 1, queryId: 'x', statementKind: 'select', columns: [{ name: 'x', type: 'TEXT' }], rows: [['y']], rowCount: 1, truncated: false, elapsedMs: 1, referencedRelations: [] } },
    },
  }
  const builtNb = buildNotebookForSave(nb, NOW)
  assert.equal(builtNb.doc.meta.updatedAt, NOW)
  assert.equal(builtNb.doc.snapshot.capturedAt, NOW)
  assert.ok(builtNb.doc.snapshot.cells[cellId])
  assert.equal(builtNb.doc.snapshot.cells[cellId].rows[0][0], 42)
  assert.equal('other' in builtNb.doc.snapshot.cells, false)
  assert.equal(builtNb.text, serializeNotebook(builtNb.doc))
  assert.ok(builtNb.text.endsWith('\n'))
  // 无缓存标记 → 无 snapshot
  const noCache = updateNotebookCell(nb, cellId, { cacheResult: false })
  const builtNoCache = buildNotebookForSave(noCache, NOW)
  assert.equal(builtNoCache.doc.snapshot, undefined)
  assert.equal('snapshot' in JSON.parse(builtNoCache.text), false)

  // 看板：非 markdown 卡片均尝试取结果（优先 live；snapshot 兜底）
  const dash = makeDash('cityFacilities')
  const liveOnly = {
    ...dash,
    results: {
      k_total: {
        status: 'success',
        ranAt: Date.parse(NOW),
        result: {
          apiVersion: 1,
          queryId: 'q',
          statementKind: 'select',
          columns: [{ name: 'total', type: 'BIGINT' }],
          rows: [[99]],
          rowCount: 1,
          truncated: false,
          elapsedMs: 2,
          referencedRelations: [],
        },
      },
      c_by_type: {
        status: 'success',
        ranAt: Date.parse(NOW),
        snapshot: { columns: [{ name: '类型', type: 'VARCHAR' }, { name: 'n', type: 'BIGINT' }], rows: [['公园', 5]], rowCount: 1, elapsedMs: 1, ranAt: NOW },
      },
    },
  }
  const builtDash = buildDashboardForSave(liveOnly, NOW)
  assert.equal(builtDash.doc.meta.updatedAt, NOW)
  assert.ok(builtDash.doc.snapshot.cards.k_total)
  assert.equal(builtDash.doc.snapshot.cards.k_total.rows[0][0], 99)
  assert.ok(builtDash.doc.snapshot.cards.c_by_type)
  assert.equal('m_note' in builtDash.doc.snapshot.cards, false, 'markdown 卡片不进入快照')
  assert.equal('t_list' in builtDash.doc.snapshot.cards, false, '无结果卡片不进入快照')
  assert.equal(builtDash.text, serializeDashboard(builtDash.doc))
})

test('snapshotRuntime 与结果查找表：快照占位、live 优先、仅 cacheResult 单元格/数据卡', () => {
  const nbDoc = createAnalysisNotebook(NOW)
  nbDoc.snapshot = {
    capturedAt: NOW,
    cells: {
      c_sql1: { columns: [{ name: 'a', type: 'BIGINT' }], rows: [[1]], rowCount: 1, elapsedMs: 1, ranAt: NOW },
      ghost: { columns: [], rows: [], rowCount: 0, elapsedMs: 0, ranAt: NOW },
    },
  }
  const rt = snapshotRuntimeFromNotebook(nbDoc)
  assert.deepEqual(Object.keys(rt), ['c_sql1'])
  assert.equal(rt.c_sql1.fromSnapshot, true)
  assert.equal(rt.c_sql1.status, 'success')

  const dashDoc = createCityFacilitiesDashboard(NOW)
  dashDoc.snapshot = {
    capturedAt: NOW,
    cards: {
      k_total: { columns: [{ name: 'total', type: 'BIGINT' }], rows: [[3]], rowCount: 1, elapsedMs: 1, ranAt: NOW },
      m_note: { columns: [], rows: [], rowCount: 0, elapsedMs: 0, ranAt: NOW },
    },
  }
  const drt = snapshotRuntimeFromDashboard(dashDoc)
  assert.deepEqual(Object.keys(drt), ['k_total'])

  let nb = makeNb()
  const cid = nb.doc.cells[0].id
  nb = {
    ...nb,
    results: {
      [cid]: {
        status: 'success',
        ranAt: 1,
        result: { apiVersion: 1, queryId: 'q', statementKind: 'select', columns: [{ name: 'x', type: 'BIGINT' }], rows: [[7]], rowCount: 1, truncated: false, elapsedMs: 1, referencedRelations: [] },
      },
    },
  }
  const lookup = notebookResultLookup(nb)
  assert.equal(lookup[cid].rows[0][0], 7)
  assert.equal(lookup[cid].ranAt, new Date(1).toISOString())

  const dash = makeDash('cityFacilities')
  const dlookup = dashboardResultLookup({
    ...dash,
    results: {
      k_total: { status: 'success', snapshot: { columns: [{ name: 'total', type: 'BIGINT' }], rows: [[5]], rowCount: 1, elapsedMs: 1, ranAt: NOW } },
      c_by_type: { status: 'error', result: undefined },
    },
  })
  assert.equal(dlookup.k_total.rows[0][0], 5)
  assert.equal(dlookup.c_by_type, undefined)
  assert.equal(validateNotebookTabDoc(nb.doc).ok, true)
  assert.equal(validateNotebookTabDoc({}).ok, false)
})

test('session-store：按 sessionId 隔离、默认 key、删除与清空（I10 标签缓存）', () => {
  studioSessionStore.clear()
  assert.equal(studioSessionStore.size(), 0)
  assert.equal(sessionStoreKey(undefined), 'default')
  assert.equal(sessionStoreKey(''), 'default')
  assert.equal(sessionStoreKey('s1'), 's1')
  const q = createTab('query', { id: 1, sql: 'SELECT 1' })
  const slice = { tabs: [q], activeTabId: 1, nextTabId: 2 }
  studioSessionStore.set('s1', slice)
  assert.equal(studioSessionStore.has('s1'), true)
  assert.equal(studioSessionStore.has('s2'), false)
  assert.equal(studioSessionStore.get('s1'), slice)
  assert.equal(studioSessionStore.get('s2'), undefined)
  studioSessionStore.set('s2', { tabs: [], activeTabId: 1, nextTabId: 1 })
  assert.equal(studioSessionStore.size(), 2)
  studioSessionStore.delete('s1')
  assert.equal(studioSessionStore.has('s1'), false)
  assert.equal(studioSessionStore.get('s2').nextTabId, 1)
  studioSessionStore.clear()
  assert.equal(studioSessionStore.size(), 0)
})
