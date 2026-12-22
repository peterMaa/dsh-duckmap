import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  isNumericSqlType,
  isGeometrySqlType,
  columnIsNumeric,
  formatCell,
  formatDuration,
  formatBytes,
  sortRows,
  filterRows,
  filterRowIndices,
  buildCsv,
  detectSpatialColumns,
  resultToGeoJson,
  featureToCollection,
  collectionBbox,
  computeVirtualWindow,
  buildCategorySeries,
  buildScatterSeries,
  buildPieSeries,
  niceAxis,
  tickValues,
  summarizeRows,
  pickDefaultChartFields,
  catalogColumnsToQueryColumns,
  buildSelectQuery,
  buildTableInfoText,
  formatSql,
} from '../lib/client/sql-studio/sql-utils.js'
import {
  registerSqlStudioUi,
  registerSqlStudioUiComponent,
  getSqlStudioUi,
  listSqlStudioUi,
  sqlStudioUiRegistry,
} from '../lib/client/sql-studio/ui-registry.js'

test('类型判定与单元格式化：数值/几何类型、NULL/对象/时长/字节', () => {
  assert.equal(isNumericSqlType('BIGINT'), true)
  assert.equal(isNumericSqlType('DECIMAL(18,2)'), true)
  assert.equal(isNumericSqlType('DOUBLE'), true)
  assert.equal(isNumericSqlType('VARCHAR'), false)
  assert.equal(isNumericSqlType(''), false)
  assert.equal(isGeometrySqlType('GEOMETRY'), true)
  assert.equal(isGeometrySqlType('GEOMETRY(POINT, 4326)'), true)
  assert.equal(isGeometrySqlType('VARCHAR'), false)
  assert.equal(columnIsNumeric({ type: 'VARCHAR', isNumeric: true }), true)
  assert.equal(columnIsNumeric({ type: 'INTEGER', isNumeric: false }), true)
  assert.equal(columnIsNumeric({ type: 'VARCHAR', isNumeric: false }), false)

  assert.equal(formatCell(null), 'NULL')
  assert.equal(formatCell(undefined), 'NULL')
  assert.equal(formatCell('abc'), 'abc')
  assert.equal(formatCell(0), '0')
  assert.equal(formatCell(false), 'false')
  assert.equal(formatCell([1, 2]), '[1,2]')
  assert.equal(formatCell({ a: 1 }), '{"a":1}')
  assert.equal(formatDuration(0), '0 ms')
  assert.equal(formatDuration(999), '999 ms')
  assert.equal(formatDuration(1500), '1.50 s')
  assert.equal(formatDuration(-5), '0 ms')
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(2048), '2.0 KB')
  assert.equal(formatBytes(3 * 1024 * 1024), '3.0 MB')
})

test('sortRows：数值感知、null 恒排末尾、稳定排序且不修改入参', () => {
  const rows = [
    [3, 'c'],
    [null, 'n1'],
    [1, 'a'],
    [2, 'b'],
    [10, 'j'],
    [null, 'n2'],
  ]
  const asc = sortRows(rows, 0, 'asc', true)
  assert.deepEqual(asc.map((r) => r[0]), [1, 2, 3, 10, null, null])
  assert.deepEqual(asc.slice(4).map((r) => r[1]), ['n1', 'n2'], 'null 行保持原始相对顺序')
  const desc = sortRows(rows, 0, 'desc', true)
  assert.deepEqual(desc.map((r) => r[0]), [10, 3, 2, 1, null, null], 'desc 时 null 仍在末尾')
  // 原始数组未被修改
  assert.deepEqual(rows.map((r) => r[0]), [3, null, 1, 2, 10, null])

  // 字符串自然排序（数值文本按数值比较）
  const srows = [['item10'], ['item2'], ['Item1'], ['item2']]
  const sorted = sortRows(srows, 0, 'asc', false)
  assert.deepEqual(sorted.map((r) => r[0]), ['Item1', 'item2', 'item2', 'item10'])
  // 相等值保持稳定顺序（用第二列标记原始位置）
  const stable = sortRows([[1, 'first'], [0, 'x'], [1, 'second']], 0, 'asc', true)
  assert.deepEqual(stable.map((r) => r[1]), ['x', 'first', 'second'])
  // 数值列含非数值字符串时回退文本比较，不抛错
  const mixed = sortRows([['10'], ['abc'], ['2']], 0, 'asc', true)
  assert.equal(mixed.length, 3)
})

test('filterRows / filterRowIndices：任意列大小写不敏感过滤', () => {
  const rows = [
    [1, '北京', 'Beijing'],
    [2, '上海', null],
    [3, 'Guangzhou', 'gz'],
  ]
  assert.equal(filterRows(rows, '   '), rows, '空关键字返回原数组引用')
  assert.deepEqual(filterRows(rows, 'bei'), [rows[0]])
  assert.deepEqual(filterRows(rows, 'null'), [rows[1]])
  assert.deepEqual(filterRows(rows, 'gz'), [rows[2]])
  assert.deepEqual(filterRowIndices(rows, '北京'), [0])
  assert.deepEqual(filterRowIndices(rows, 'g'), [0, 2])
  assert.deepEqual(filterRowIndices(rows, ''), [0, 1, 2])
})

test('buildCsv：表头、逗号/引号/换行转义、NULL 为空串、对象 JSON 序列化、CRLF', () => {
  const cols = [{ name: 'id' }, { name: 'name,full' }, { name: 'note' }]
  const rows = [
    [1, 'a"b', 'line1\nline2'],
    [2, null, { k: 'v' }],
    [3, 'plain', true],
  ]
  const csv = buildCsv(cols, rows)
  assert.equal(
    csv,
    'id,"name,full",note\r\n' +
      '1,"a""b","line1\nline2"\r\n' +
      '2,,"{""k"":""v""}"\r\n' +
      '3,plain,true\r\n',
  )
  assert.ok(csv.endsWith('\r\n'))
  assert.equal(buildCsv([{ name: 'a' }], []), 'a\r\n')
})

test('空间列识别与结果转 GeoJSON：几何列优先、经纬度兜底、非法行过滤', () => {
  assert.deepEqual(detectSpatialColumns([{ name: 'id', type: 'INTEGER' }, { name: 'geom', type: 'VARCHAR' }]), { geometryIdx: 1, lonIdx: -1, latIdx: -1 })
  assert.deepEqual(detectSpatialColumns([{ name: 'name', type: 'VARCHAR' }, { name: 'geom', type: 'VARCHAR', isGeometry: true }]), { geometryIdx: 1, lonIdx: -1, latIdx: -1 })
  assert.deepEqual(detectSpatialColumns([{ name: 'id', type: 'INTEGER' }, { name: '经度', type: 'DOUBLE' }, { name: '纬度', type: 'DOUBLE' }]), { geometryIdx: -1, lonIdx: 1, latIdx: 2 })
  assert.deepEqual(detectSpatialColumns([{ name: 'longitude', type: 'DOUBLE' }, { name: 'latitude', type: 'DOUBLE' }]), { geometryIdx: -1, lonIdx: 0, latIdx: 1 })

  // GEOMETRY 列（GeoJSON 字符串）
  const gcols = [
    { name: 'name', type: 'VARCHAR' },
    { name: 'geom', type: 'GEOMETRY', isGeometry: true },
  ]
  const grows = [
    ['A', JSON.stringify({ type: 'Point', coordinates: [116.4, 39.9] })],
    ['B', null],
    ['C', 'not-json'],
    ['D', { type: 'LineString', coordinates: [[0, 0], [1, 1]] }],
  ]
  const gfc = resultToGeoJson(gcols, grows)
  assert.equal(gfc.type, 'FeatureCollection')
  assert.deepEqual(gfc.features.map((f) => f.properties.name), ['A', 'D'])
  assert.equal(gfc.features[0].geometry.type, 'Point')
  assert.equal(gfc.features[0].id, 1)
  assert.equal(gfc.features[1].id, 4)
  assert.equal('geom' in gfc.features[0].properties, false, '几何列不进入 properties')

  // 经纬度列：字符串数字可转换；越界/空值行被过滤
  const lcols = [
    { name: 'id', type: 'INTEGER' },
    { name: 'lon', type: 'DOUBLE' },
    { name: 'lat', type: 'DOUBLE' },
  ]
  const lfc = resultToGeoJson(lcols, [
    [1, '116.4', 39.9],
    [2, 200, 39.9],
    [3, null, 39.9],
    [4, 121.5, '31.2'],
    [5, 'abc', 30],
  ])
  assert.deepEqual(lfc.features.map((f) => f.id), [1, 4])
  assert.deepEqual(lfc.features[0].geometry, { type: 'Point', coordinates: [116.4, 39.9] })
  assert.deepEqual(lfc.features[1].geometry, { type: 'Point', coordinates: [121.5, 31.2] })
  assert.equal(lfc.features[0].properties.lon, '116.4')

  // 无空间列 → null
  assert.equal(resultToGeoJson([{ name: 'id', type: 'INTEGER' }], [[1]]), null)

  // featureToCollection
  const empty = featureToCollection(null)
  assert.deepEqual(empty, { type: 'FeatureCollection', features: [] })
  assert.deepEqual(featureToCollection(undefined), { type: 'FeatureCollection', features: [] })
  assert.deepEqual(featureToCollection({ type: 'Feature', properties: {}, geometry: null }), { type: 'FeatureCollection', features: [] })
  const feat = gfc.features[0]
  const fc = featureToCollection(feat)
  assert.equal(fc.features.length, 1)
  assert.equal(fc.features[0], feat)
})

test('collectionBbox：点/线/面/GeometryCollection 与空值', () => {
  assert.equal(collectionBbox(null), null)
  assert.equal(collectionBbox({ type: 'FeatureCollection', features: [] }), null)
  assert.deepEqual(
    collectionBbox({
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [116.4, 39.9] } },
        { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [121.5, 31.2] } },
      ],
    }),
    [116.4, 31.2, 121.5, 39.9],
  )
  assert.deepEqual(
    collectionBbox({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {},
          geometry: { type: 'Polygon', coordinates: [[[10, 20], [12, 18], [14, 25], [10, 20]]] },
        },
        {
          type: 'Feature',
          properties: {},
          geometry: {
            type: 'GeometryCollection',
            geometries: [
              { type: 'Point', coordinates: [5, 30] },
              { type: 'LineString', coordinates: [[8, 1], [9, 2]] },
            ],
          },
        },
        { type: 'Feature', properties: {}, geometry: null },
      ],
    }),
    [5, 1, 14, 30],
  )
})

test('computeVirtualWindow：固定行高虚拟滚动窗口、overscan、边界钳制与 5 万行高度', () => {
  assert.deepEqual(computeVirtualWindow({ scrollTop: 0, viewportHeight: 400, rowHeight: 26, totalRows: 0 }), {
    start: 0,
    end: 0,
    offsetTop: 0,
    totalHeight: 0,
  })
  const w0 = computeVirtualWindow({ scrollTop: 0, viewportHeight: 260, rowHeight: 26, totalRows: 50000, overscan: 10 })
  assert.equal(w0.totalHeight, 50000 * 26)
  assert.equal(w0.start, 0)
  assert.equal(w0.offsetTop, 0)
  assert.equal(w0.end, 21, 'ceil(260/26)+1=11 可见 + 10 overscan')
  const wMid = computeVirtualWindow({ scrollTop: 2600, viewportHeight: 260, rowHeight: 26, totalRows: 50000, overscan: 10 })
  assert.equal(wMid.start, 90)
  assert.equal(wMid.end, 121)
  assert.equal(wMid.offsetTop, 90 * 26)
  // 滚动到最底部：end 不超过 totalRows
  const wEnd = computeVirtualWindow({ scrollTop: 10_000_000, viewportHeight: 260, rowHeight: 26, totalRows: 100, overscan: 10 })
  assert.equal(wEnd.end, 100)
  assert.ok(wEnd.start <= wEnd.end)
  assert.ok(wEnd.end - wEnd.start <= 100)
  // 负 scrollTop / 非法行高兜底
  const wNeg = computeVirtualWindow({ scrollTop: -50, viewportHeight: 100, rowHeight: 0, totalRows: 10, overscan: 0 })
  assert.equal(wNeg.start, 0)
  assert.equal(wNeg.totalHeight, 10)
})

test('图表数据：分类聚合、散点、饼图 Other 合并、niceAxis 与 tickValues', () => {
  const rows = [
    ['A', 10],
    ['B', 5],
    ['A', 15],
    ['C', null],
    ['B', 10],
  ]
  assert.deepEqual(buildCategorySeries(rows, 0, 1), [
    { label: 'A', value: 25 },
    { label: 'B', value: 15 },
  ])
  assert.deepEqual(buildCategorySeries(rows, 0, 1, 1), [{ label: 'A', value: 25 }])
  assert.deepEqual(buildScatterSeries([[1, 2], ['x', 3], [2, 'y'], [3, 4], [4, 5]], 0, 1, 2), [
    { label: '1', value: 2, x: 1 },
    { label: '3', value: 4, x: 3 },
  ])
  assert.deepEqual(
    buildPieSeries([['a', 1], ['b', 4], ['c', 2], ['d', 3], ['e', 0], ['f', -2]], 0, 1, 3),
    [
      { label: 'b', value: 4 },
      { label: 'd', value: 3 },
      { label: '其他', value: 3 },
    ],
  )
  assert.deepEqual(buildPieSeries([['a', 2], ['b', 1]], 0, 1, 5), [{ label: 'a', value: 2 }, { label: 'b', value: 1 }])

  assert.deepEqual(niceAxis(0, 100, 5), { min: 0, max: 100, step: 20 })
  assert.deepEqual(niceAxis(0, 0, 5), { min: 0, max: 1, step: 0.2 })
  assert.deepEqual(niceAxis(-3, 3, 5), { min: -3, max: 3, step: 1 })
  assert.deepEqual(niceAxis(12, 87, 5), { min: 0, max: 100, step: 20 })
  assert.deepEqual(tickValues(0, 100, 20), [0, 20, 40, 60, 80, 100])
  assert.deepEqual(tickValues(0, 1, 0), [])
  assert.deepEqual(tickValues(Number.NaN, 1, 1), [])
  assert.equal(tickValues(0, 1000, 1).length, 50, '刻度数量上限 50')
})

test('summarizeRows：空值率/唯一值/最值/均值/直方图/众数值', () => {
  const columns = [
    { name: 'age', type: 'INTEGER', isNumeric: true },
    { name: 'city', type: 'VARCHAR', isNumeric: false },
  ]
  const rows = [
    [1, '北京'],
    [2, '上海'],
    [null, '北京'],
    [3, null],
    [3, '北京'],
  ]
  const sums = summarizeRows(columns, rows, 2)
  assert.equal(sums.length, 2)
  const age = sums[0]
  assert.equal(age.name, 'age')
  assert.equal(age.numeric, true)
  assert.equal(age.nonNull, 4)
  assert.equal(age.nullCount, 1)
  assert.equal(age.nullPct, 20)
  assert.equal(age.distinct, 3)
  assert.equal(age.min, 1)
  assert.equal(age.max, 3)
  assert.equal(age.avg, 2.25)
  assert.deepEqual(age.histogram, [
    { from: 1, to: 2, count: 1 },
    { from: 2, to: 3, count: 3 },
  ])
  assert.deepEqual(age.topValues[0], { value: '3', count: 2 })

  const city = sums[1]
  assert.equal(city.numeric, false)
  assert.equal(city.nonNull, 4)
  assert.equal(city.nullCount, 1)
  assert.equal(city.min, null)
  assert.equal(city.max, null)
  assert.deepEqual(city.topValues[0], { value: '北京', count: 3 })
  assert.equal(city.histogram.length, 0)

  // 常量数值列：单一桶
  const constSum = summarizeRows([{ name: 'v', type: 'DOUBLE', isNumeric: true }], [[5], [5]], 4)[0]
  assert.deepEqual(constSum.histogram, [{ from: 5, to: 5, count: 2 }])
  // 空行
  const emptySum = summarizeRows([{ name: 'v', type: 'DOUBLE', isNumeric: true }], [])[0]
  assert.equal(emptySum.nullPct, 0)
  assert.equal(emptySum.avg, null)
})

test('图表默认字段、目录列转换、生成 SELECT / 表信息文本', () => {
  const cols = [
    { name: 'name', type: 'VARCHAR', isNumeric: false },
    { name: 'lon', type: 'DOUBLE', isNumeric: true },
    { name: 'lat', type: 'DOUBLE', isNumeric: true },
  ]
  assert.deepEqual(pickDefaultChartFields(cols), { x: 2, y: 1 })
  assert.deepEqual(pickDefaultChartFields([{ name: 'name', type: 'VARCHAR', isNumeric: false }, { name: 'cnt', type: 'BIGINT', isNumeric: true }]), { x: 0, y: 1 })
  assert.deepEqual(pickDefaultChartFields([{ name: 'a', type: 'VARCHAR', isNumeric: false }, { name: 'b', type: 'VARCHAR', isNumeric: false }]), { x: 0, y: 1 })
  assert.deepEqual(pickDefaultChartFields([{ name: 'only', type: 'VARCHAR', isNumeric: false }]), { x: 0, y: 0 })

  const qcols = catalogColumnsToQueryColumns([
    { name: 'geom', type: 'GEOMETRY', role: 'geometry' },
    { name: 'n', type: 'BIGINT', role: 'other' },
    { name: 'label', type: 'VARCHAR', role: 'other' },
  ])
  assert.deepEqual(qcols, [
    { name: 'geom', type: 'GEOMETRY', isGeometry: true, isNumeric: false },
    { name: 'n', type: 'BIGINT', isGeometry: false, isNumeric: true },
    { name: 'label', type: 'VARCHAR', isGeometry: false, isNumeric: false },
  ])

  assert.equal(buildSelectQuery('my_table'), 'SELECT *\nFROM "my_table"\nLIMIT 100;')
  assert.equal(
    buildSelectQuery('a"b', 25, [{ name: 'id' }, { name: 'na"me' }]),
    'SELECT "id", "na""me"\nFROM "a""b"\nLIMIT 25;',
  )

  const info = buildTableInfoText({
    sqlName: 'points',
    kindLabel: 'CSV',
    source: 'points.csv',
    rowCount: 3,
    columns: [{ name: 'id', type: 'BIGINT' }, { name: 'name', type: 'VARCHAR' }],
  })
  assert.match(info, /名称: points/)
  assert.match(info, /类型: CSV/)
  assert.match(info, /来源: points\.csv/)
  assert.match(info, /行数: 3/)
  assert.match(info, /列 \(2\):/)
  assert.match(info, /- id BIGINT/)
  assert.match(info, /- name VARCHAR/)
  assert.equal(buildTableInfoText({ sqlName: 'x' }), '名称: x')
})

test('formatSql：关键字大写、主子句换行、字符串/引号标识符/注释原样保留、无尾随空格', () => {
  assert.equal(formatSql('   \n\t '), '')
  assert.equal(
    formatSql("select a,b from my_table where a=1 and b='x  y' order by a desc limit 10"),
    "SELECT a, b\nFROM my_table\nWHERE a = 1 AND b = 'x  y'\nORDER BY a DESC\nLIMIT 10",
  )
  assert.equal(
    formatSql('select "My Col", \'select from\' -- comment\nfrom t /* block */ where x in (1,2)'),
    "SELECT \"My Col\", 'select from'\n-- comment\nFROM t /* block */\nWHERE x IN (1, 2)",
  )
  assert.equal(
    formatSql('select a.id, count(*) as cnt from a left join b on a.id=b.id group by a.id having count(*)>1'),
    'SELECT a.id, count(*) AS cnt\nFROM a\nLEFT JOIN b ON a.id = b.id\nGROUP BY a.id\nHAVING count(*) > 1',
  )
  assert.equal(
    formatSql('with q as (select * from t where a=1) select * from q'),
    'WITH q AS (SELECT * FROM t WHERE a = 1)\nSELECT *\nFROM q',
  )
  assert.equal(
    formatSql("select * from t where name like '%a%';"),
    "SELECT *\nFROM t\nWHERE name LIKE '%a%';",
  )
  // 幂等性 + 无尾随空格
  const once = formatSql('select id, name from "my table" where id>=1 order by name')
  assert.equal(formatSql(once), once)
  for (const line of once.split('\n')) assert.equal(/[ \t]+$/.test(line), false)
  // 未闭合字符串不崩溃
  assert.ok(formatSql("select 'oops").length > 0)
})

test('前端 UI 扩展槽注册表：注册/查询/能力过滤/注销/非法入口校验', () => {
  const Comp = () => null
  const off1 = registerSqlStudioUiComponent('ext-toolbar', 'editorToolbar', Comp, { title: 'Extension', requiredCapability: 'ext.x' })
  const off2 = registerSqlStudioUi({ id: 'plugin-toolbar', slot: 'editorToolbar', title: 'Plugin', component: Comp })
  const off3 = registerSqlStudioUiComponent('ext-result', 'resultTabs', Comp, { requiredCapability: 'ext.x' })
  try {
    assert.equal(getSqlStudioUi('ext-toolbar').title, 'Extension')
    assert.equal(getSqlStudioUi('missing'), undefined)
    assert.equal(listSqlStudioUi('editorToolbar', ['sql.select']).map((e) => e.id).join(','), 'plugin-toolbar')
    assert.equal(listSqlStudioUi('editorToolbar', ['sql.select', 'ext.x']).map((e) => e.id).sort().join(','), 'ext-toolbar,plugin-toolbar')
    assert.equal(listSqlStudioUi('resultTabs', ['sql.select']).length, 0)
    assert.equal(listSqlStudioUi('resultTabs', ['ext.x']).length, 1)
    assert.ok(sqlStudioUiRegistry().list().length >= 3)
    assert.ok(globalThis.__dshWebgisAsync && globalThis.__dshWebgisAsync.sqlStudioUi === sqlStudioUiRegistry())

    // 非法注册抛错
    assert.throws(() => registerSqlStudioUi({ id: '', slot: 'editorToolbar', component: Comp }))
    assert.throws(() => registerSqlStudioUi({ id: 'bad', slot: 'editorToolbar', component: null }))

    // 重复 id 覆盖；旧注销函数不应移除新条目
    const Comp2 = () => null
    const offNew = registerSqlStudioUi({ id: 'plugin-toolbar', slot: 'editorToolbar', component: Comp2 })
    off2()
    assert.equal(getSqlStudioUi('plugin-toolbar').component, Comp2)
    offNew()
    assert.equal(getSqlStudioUi('plugin-toolbar'), undefined)
  } finally {
    off1()
    off2()
    off3()
  }
  assert.equal(getSqlStudioUi('ext-toolbar'), undefined)
  assert.equal(getSqlStudioUi('ext-result'), undefined)
})
