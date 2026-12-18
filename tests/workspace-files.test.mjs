// 工作区文档文件服务（workspace-files）：原子写、乐观锁、安全边界、列表发现、重命名/删除/stat。 / Workspace doc file service tests.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  readWorkspaceDoc,
  writeWorkspaceDoc,
  listWorkspaceDocs,
  renameWorkspaceDoc,
  deleteWorkspaceDoc,
  statWorkspaceDocs,
  validateDocContent,
  MAX_SQL_FILE_BYTES,
  MAX_NB_FILE_BYTES,
  MAX_DASH_FILE_BYTES,
} from '../lib/sql-studio/workspace-files.js'
import {
  createBlankNotebook,
  createBlankDashboard,
  createAnalysisNotebook,
  serializeNotebook,
  serializeDashboard,
} from '../lib/studio-docs/index.js'

const NOW = '2026-03-04T05:06:07.000Z'

function withWorkspace(fn) {
  return async () => {
    const base = mkdtempSync(join(tmpdir(), 'duckmap-wsfiles-'))
    const root = join(base, 'ws')
    const outside = join(base, 'outside')
    mkdirSync(root, { recursive: true })
    mkdirSync(outside, { recursive: true })
    try {
      await fn({ base, root, outside })
    } finally {
      // 清理临时工作区
      const { rmSync } = await import('node:fs')
      rmSync(base, { recursive: true, force: true })
    }
  }
}

async function expectCode(promise, code, status) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, code, `实际错误：${err.code} ${err.message}`)
    if (status !== undefined) assert.equal(err.status, status)
    return true
  })
}

test('读写 .sql/.nb/.dash：原子写、mtime/hash、validation 与类型强制', withWorkspace(async ({ root }) => {
  const sql = await writeWorkspaceDoc(root, { path: 'queries/q1.sql', content: 'SELECT 1;\n', createDirs: true })
  assert.equal(sql.path, 'queries/q1.sql')
  assert.equal(sql.kind, 'sql')
  assert.equal(sql.created, true)
  assert.equal(sql.size, 10)
  assert.match(sql.hash, /^[a-f0-9]{64}$/)

  const nbDoc = createAnalysisNotebook(NOW, '分析')
  const nbText = serializeNotebook(nbDoc)
  const nb = await writeWorkspaceDoc(root, { path: 'notes/analysis.nb', content: nbText, createDirs: true })
  assert.equal(nb.kind, 'nb')
  const dashDoc = createBlankDashboard(NOW, '看板')
  const dashText = serializeDashboard(dashDoc)
  const dash = await writeWorkspaceDoc(root, { path: 'dash/board.dash', content: dashText, createDirs: true })
  assert.equal(dash.kind, 'dash')

  const readSql = await readWorkspaceDoc(root, 'queries/q1.sql')
  assert.equal(readSql.content, 'SELECT 1;\n')
  assert.equal(readSql.validation.ok, true)
  assert.equal(readSql.hash, sql.hash)
  const readNb = await readWorkspaceDoc(root, 'notes/analysis.nb')
  assert.equal(readNb.validation.ok, true)
  assert.equal(readNb.hash, nb.hash)
  const readDash = await readWorkspaceDoc(root, 'dash/board.dash')
  assert.equal(readDash.validation.ok, true)

  // 二次写入 created=false，且 hash 变化
  const sql2 = await writeWorkspaceDoc(root, { path: 'queries/q1.sql', content: 'SELECT 2;\n' })
  assert.equal(sql2.created, false)
  assert.notEqual(sql2.hash, sql.hash)

  // 扩展名与 kind 不一致
  await expectCode(writeWorkspaceDoc(root, { path: 'a.sql', content: 'SELECT 1', kind: 'nb' }), 'EXT_KIND_MISMATCH', 400)
  // 不支持扩展名
  await expectCode(writeWorkspaceDoc(root, { path: 'a.txt', content: 'x' }), 'EXT_NOT_ALLOWED', 400)
  // 非法内容拒绝写盘且不留临时文件
  await expectCode(writeWorkspaceDoc(root, { path: 'bad.nb', content: '{broken' }), 'DOC_INVALID', 400)
  await expectCode(writeWorkspaceDoc(root, { path: 'bad.dash', content: '[]' }), 'DOC_INVALID', 400)
  assert.equal(existsSync(join(root, 'bad.nb')), false)
  assert.equal(readdirSync(root).some((f) => f.startsWith('.')), false, '不应残留临时文件')
  await expectCode(writeWorkspaceDoc(root, { path: 'bad.sql', content: 'SELECT 1\u0000' }), 'DOC_INVALID', 400)
  // schemaVersion 不支持
  const unsupported = JSON.stringify({ ...nbDoc, schemaVersion: 99 })
  await expectCode(writeWorkspaceDoc(root, { path: 'v99.nb', content: unsupported }), 'UNSUPPORTED_SCHEMA_VERSION', 422)
  // 超大文件
  await expectCode(writeWorkspaceDoc(root, { path: 'big.sql', content: 'x'.repeat(MAX_SQL_FILE_BYTES + 1) }), 'FILE_TOO_LARGE', 413)
  // kind 非法
  await expectCode(writeWorkspaceDoc(root, { path: 'x.sql', content: 'SELECT 1', kind: 'jpg' }), 'BAD_REQUEST', 400)
}))

test('读取无效文档返回 validation.ok=false（供源码修复）而非抛错', withWorkspace(async ({ root }) => {
  mkdirSync(join(root, 'bad'), { recursive: true })
  writeFileSync(join(root, 'bad', 'broken.nb'), '{not-json', 'utf8')
  writeFileSync(join(root, 'bad', 'broken.dash'), JSON.stringify({ format: 'duckmap-dashboard', schemaVersion: 1, meta: {}, cards: 'oops' }), 'utf8')
  const nb = await readWorkspaceDoc(root, 'bad/broken.nb')
  assert.equal(nb.content, '{not-json')
  assert.equal(nb.validation.ok, false)
  assert.ok(nb.validation.errors.some((e) => e.code === 'JSON_PARSE'))
  const dash = await readWorkspaceDoc(root, 'bad/broken.dash')
  assert.equal(dash.validation.ok, false)
  assert.ok(dash.validation.errors.length > 0)
  // 读取不存在的文件
  await expectCode(readWorkspaceDoc(root, 'missing.sql'), 'FILE_NOT_FOUND', 404)
  assert.equal(validateDocContent('sql', 'SELECT 1').ok, true)
  assert.equal(validateDocContent('nb', '{bad').ok, false)
  assert.equal(validateDocContent('dash', '{}').ok, false)
}))

test('乐观锁：expectedMtimeMs null 拒绝覆盖、mtime/hash 冲突、强制覆盖与 FILE_GONE', withWorkspace(async ({ root }) => {
  const w = await writeWorkspaceDoc(root, { path: 'lock.sql', content: 'SELECT 1', expectedMtimeMs: null })
  await expectCode(writeWorkspaceDoc(root, { path: 'lock.sql', content: 'SELECT 2', expectedMtimeMs: null }), 'FILE_EXISTS', 409)
  // mtime 不匹配
  await expectCode(writeWorkspaceDoc(root, { path: 'lock.sql', content: 'SELECT 2', expectedMtimeMs: w.mtimeMs - 10_000 }), 'FILE_CONFLICT', 409)
  // mtime 匹配但 hash 不匹配
  await expectCode(writeWorkspaceDoc(root, { path: 'lock.sql', content: 'SELECT 2', expectedMtimeMs: w.mtimeMs, expectedHash: 'a'.repeat(64) }), 'FILE_CONFLICT', 409)
  // mtime + hash 匹配成功
  const w2 = await writeWorkspaceDoc(root, { path: 'lock.sql', content: 'SELECT 2', expectedMtimeMs: w.mtimeMs, expectedHash: w.hash })
  assert.equal(w2.created, false)
  // 只有 hash 也能检测冲突
  await expectCode(writeWorkspaceDoc(root, { path: 'lock.sql', content: 'SELECT 3', expectedHash: w.hash }), 'FILE_CONFLICT', 409)
  // 不传 expected 强制覆盖
  const forced = await writeWorkspaceDoc(root, { path: 'lock.sql', content: 'SELECT 3' })
  assert.notEqual(forced.hash, w2.hash)
  // 期望存在但文件已被删除
  await deleteWorkspaceDoc(root, { path: 'lock.sql' })
  await expectCode(writeWorkspaceDoc(root, { path: 'lock.sql', content: 'SELECT 4', expectedMtimeMs: w2.mtimeMs }), 'FILE_GONE', 409)
  // expectedMtimeMs 类型非法
  await expectCode(writeWorkspaceDoc(root, { path: 'lock.sql', content: 'SELECT 1', expectedMtimeMs: 'abc' }), 'BAD_REQUEST', 400)
  await expectCode(writeWorkspaceDoc(root, { path: 'lock.sql', content: 'SELECT 1', expectedHash: 'zz' }), 'BAD_REQUEST', 400)
}))

test('重命名：同类型约束、目标存在/覆盖、createDirs、mtime 冲突与源缺失', withWorkspace(async ({ root }) => {
  const created = await writeWorkspaceDoc(root, { path: 'a.sql', content: 'SELECT 1' })
  const other = await writeWorkspaceDoc(root, { path: 'b.sql', content: 'SELECT 2' })
  const rn = await renameWorkspaceDoc(root, { from: 'a.sql', to: 'sub/c.sql', createDirs: true })
  assert.equal(rn.from, 'a.sql')
  assert.equal(rn.to, 'sub/c.sql')
  assert.equal(rn.meta.path, 'sub/c.sql')
  assert.ok(rn.meta.mtimeMs > 0)
  assert.equal(existsSync(join(root, 'a.sql')), false)
  assert.equal((await readWorkspaceDoc(root, 'sub/c.sql')).content, 'SELECT 1')

  // 改变类型拒绝
  await expectCode(renameWorkspaceDoc(root, { from: 'sub/c.sql', to: 'sub/c.nb' }), 'EXT_KIND_MISMATCH', 400)
  // 目标存在拒绝，overwrite 允许
  await expectCode(renameWorkspaceDoc(root, { from: 'sub/c.sql', to: 'b.sql' }), 'FILE_EXISTS', 409)
  const rnOver = await renameWorkspaceDoc(root, { from: 'sub/c.sql', to: 'b.sql', overwrite: true })
  assert.equal(rnOver.to, 'b.sql')
  assert.equal((await readWorkspaceDoc(root, 'b.sql')).content, 'SELECT 1')
  // mtime 冲突
  await expectCode(renameWorkspaceDoc(root, { from: 'b.sql', to: 'd.sql', expectedMtimeMs: other.mtimeMs - 10_000 }), 'FILE_CONFLICT', 409)
  // 源不存在
  await expectCode(renameWorkspaceDoc(root, { from: 'ghost.sql', to: 'x.sql' }), 'FILE_NOT_FOUND', 404)
  // 缺少父目录
  await expectCode(renameWorkspaceDoc(root, { from: 'b.sql', to: 'no/dir/x.sql' }), 'FILE_NOT_FOUND', 404)
  // 同路径为 no-op
  const same = await renameWorkspaceDoc(root, { from: 'b.sql', to: 'b.sql' })
  assert.equal(same.meta.path, 'b.sql')
}))

test('删除与 stat：mtime 冲突、FILE_GONE、存在/缺失/非法路径', withWorkspace(async ({ root }) => {
  const w = await writeWorkspaceDoc(root, { path: 'del.sql', content: 'SELECT 1' })
  await expectCode(deleteWorkspaceDoc(root, { path: 'del.sql', expectedMtimeMs: w.mtimeMs - 10_000 }), 'FILE_CONFLICT', 409)
  const del = await deleteWorkspaceDoc(root, { path: 'del.sql', expectedMtimeMs: w.mtimeMs })
  assert.deepEqual(del, { ok: true, path: 'del.sql' })
  assert.equal(existsSync(join(root, 'del.sql')), false)
  await expectCode(deleteWorkspaceDoc(root, { path: 'del.sql', expectedMtimeMs: w.mtimeMs }), 'FILE_GONE', 409)
  await expectCode(deleteWorkspaceDoc(root, { path: 'never.sql' }), 'FILE_NOT_FOUND', 404)

  const w2 = await writeWorkspaceDoc(root, { path: 'sub/stat.nb', content: serializeNotebook(createBlankNotebook(NOW)), createDirs: true })
  const st = await statWorkspaceDocs(root, ['sub/stat.nb', 'sub/missing.dash', '../escape.sql', 42])
  assert.equal(st.stats.length, 4)
  assert.equal(st.stats[0].exists, true)
  assert.equal(st.stats[0].kind, 'nb')
  assert.equal(st.stats[0].mtimeMs, w2.mtimeMs)
  assert.equal(st.stats[1].exists, false)
  assert.equal(st.stats[1].kind, 'dash')
  assert.equal(st.stats[2].exists, false)
  assert.match(st.stats[2].error, /PATH_INVALID/)
  assert.equal(st.stats[3].exists, false)
  assert.equal(typeof st.checkedAt, 'number')
  await expectCode(statWorkspaceDocs(root, 'not-array'), 'BAD_REQUEST', 400)
}))

test('工作区安全边界：路径穿越/隐藏目录/node_modules/符号链接逃逸/绝对路径', withWorkspace(async ({ root, outside }) => {
  writeFileSync(join(outside, 'secret.sql'), 'SELECT secret', 'utf8')
  mkdirSync(join(root, '.hidden'), { recursive: true })
  mkdirSync(join(root, 'node_modules'), { recursive: true })
  mkdirSync(join(root, 'sub'), { recursive: true })
  symlinkSync(join(outside, 'secret.sql'), join(root, 'sub', 'link.sql'))
  symlinkSync(outside, join(root, 'linkdir'))

  for (const p of ['../outside/secret.sql', 'sub/../../outside/secret.sql', '/etc/passwd.sql', 'C:\\x\\a.sql']) {
    await assert.rejects(readWorkspaceDoc(root, p), (err) => ['PATH_INVALID', 'PATH_OUTSIDE_WORKSPACE', 'PATH_FORBIDDEN'].includes(err.code))
  }
  await expectCode(readWorkspaceDoc(root, '.hidden/x.sql'), 'PATH_FORBIDDEN', 403)
  await expectCode(writeWorkspaceDoc(root, { path: '.hidden/x.sql', content: 'SELECT 1', createDirs: true }), 'PATH_FORBIDDEN', 403)
  await expectCode(readWorkspaceDoc(root, 'node_modules/x.sql'), 'PATH_FORBIDDEN', 403)
  await expectCode(readWorkspaceDoc(root, 'sub/link.sql'), 'SYMLINK_REJECTED', 403)
  await expectCode(writeWorkspaceDoc(root, { path: 'sub/link.sql', content: 'SELECT 2' }), 'SYMLINK_REJECTED', 403)
  await expectCode(readWorkspaceDoc(root, 'linkdir/secret.sql'), 'SYMLINK_REJECTED', 403)
  // 绝不写到外部
  await expectCode(writeWorkspaceDoc(root, { path: 'linkdir/new.sql', content: 'SELECT 1' }), 'SYMLINK_REJECTED', 403)
}))

test('列表发现：仅 .sql/.nb/.dash、跳过隐藏/node_modules/临时目录与符号链接、前缀过滤/深度/limit', withWorkspace(async ({ root, outside }) => {
  await writeWorkspaceDoc(root, { path: 'root.sql', content: 'SELECT 1' })
  await writeWorkspaceDoc(root, { path: 'a/b/c/deep.nb', content: serializeNotebook(createBlankNotebook(NOW)), createDirs: true })
  await writeWorkspaceDoc(root, { path: 'a/top.dash', content: serializeDashboard(createBlankDashboard(NOW)), createDirs: true })
  await writeWorkspaceDoc(root, { path: 'a/deeper/level.dash', content: serializeDashboard(createBlankDashboard(NOW)), createDirs: true })
  await writeWorkspaceDoc(root, { path: 'a/w2/x/far.sql', content: 'SELECT 1', createDirs: true })
  mkdirSync(join(root, 'a'), { recursive: true })
  mkdirSync(join(root, '.git'), { recursive: true })
  writeFileSync(join(root, '.git', 'secret.sql'), 'SELECT 1')
  mkdirSync(join(root, 'node_modules'), { recursive: true })
  writeFileSync(join(root, 'node_modules', 'bad.sql'), 'SELECT 1')
  mkdirSync(join(root, 'temp'), { recursive: true })
  writeFileSync(join(root, 'temp', 'skip.nb'), '{}')
  mkdirSync(join(root, 'proj_duckmap', 'data'), { recursive: true })
  writeFileSync(join(root, 'proj_duckmap', 'data', 'skip.sql'), 'SELECT 1')
  writeFileSync(join(root, 'a', 'notes.md'), '# skip')
  writeFileSync(join(root, 'a', 'data.csv'), 'a,b\n1,2')
  writeFileSync(join(outside, 'ext.sql'), 'SELECT 1')
  symlinkSync(join(outside, 'ext.sql'), join(root, 'a', 'ext.sql'))

  const list = await listWorkspaceDocs(root, { maxDepth: 4, limit: 200 })
  const paths = list.entries.map((e) => e.path)
  assert.ok(paths.includes('root.sql'))
  assert.ok(paths.includes('a/top.dash'))
  assert.ok(paths.includes('a/b/c/deep.nb'))
  assert.ok(paths.includes('a/w2/x/far.sql'))
  assert.ok(!paths.some((p) => p.includes('.git')))
  assert.ok(!paths.some((p) => p.includes('node_modules')))
  assert.ok(!paths.some((p) => p.includes('temp/')))
  assert.ok(!paths.some((p) => p.includes('proj_duckmap/data')))
  assert.ok(!paths.some((p) => p.endsWith('.md') || p.endsWith('.csv')))
  assert.ok(!paths.includes('a/ext.sql'), '符号链接文件应跳过')
  assert.deepEqual(paths, [...paths].sort())

  // 深度限制
  const shallow = await listWorkspaceDocs(root, { maxDepth: 2 })
  assert.ok(shallow.entries.some((e) => e.path === 'a/top.dash'))
  assert.ok(!shallow.entries.some((e) => e.path === 'a/b/c/deep.nb'))
  assert.ok(!shallow.entries.some((e) => e.path === 'a/w2/x/far.sql'))

  // limit 截断
  const limited = await listWorkspaceDocs(root, { limit: 2 })
  assert.equal(limited.entries.length, 2)
  assert.equal(limited.truncated, true)

  // dir 前缀过滤
  const inA = await listWorkspaceDocs(root, { dir: 'a' })
  assert.ok(inA.entries.length > 0)
  assert.ok(inA.entries.every((e) => e.path.startsWith('a/')))
  await expectCode(listWorkspaceDocs(root, { dir: 'missing' }), 'FILE_NOT_FOUND', 404)
  await expectCode(listWorkspaceDocs(root, { dir: '.git' }), 'PATH_FORBIDDEN', 403)
  await expectCode(listWorkspaceDocs(root, { dir: '../outside' }), 'PATH_INVALID', 400)
}))

test('限制常量与路径校验细节', () => {
  assert.equal(MAX_SQL_FILE_BYTES, 512 * 1024)
  assert.equal(MAX_NB_FILE_BYTES, 4 * 1024 * 1024)
  assert.equal(MAX_DASH_FILE_BYTES, 1024 * 1024)
})
