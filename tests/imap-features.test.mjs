import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { gcj02ToWgs84, transformGeoJsonCoords, wgs84ToGcj02 } from '../lib/crs-gcj02.js'
import { loadDataset } from '../lib/dataset-load.js'
import { matchChinaAdmin } from '../lib/china-admin.js'
import { parseAmapDistrictPolyline } from '../lib/amap-geocode.js'
import { buildXlsxBuffer, parseXlsxBuffer } from '../lib/xlsx-parse.js'
import { amapView, maskAmapKey } from '../lib/amap-config.js'
import {
  GIS_ASSISTANT_DESCRIPTION,
  GIS_ASSISTANT_DISPLAY_NAME,
  GIS_ASSISTANT_NAME,
  GIS_ASSISTANT_SKILL_CONTENT,
  GIS_ASSISTANT_WHEN_TO_USE,
  geocodeItemsToLayer,
  inspectFileForGis,
  registerGisAssistantSkill,
} from '../lib/gis-assistant.js'
import { emptyWebgisState } from '../lib/session-state.js'

test('GCJ-02 ↔ WGS-84 双向转换：国内偏移合理且往返误差 < 1e-6°，境外保持原样 / GCJ-02 <-> WGS-84 two-way conversion: domestic offset is reasonable, round-trip error < 1e-6 degrees, foreign coordinates stay unchanged', () => {
  // 银川坐标测试
  const [wLng, wLat] = [106.2309, 38.4872]
  const [gLng, gLat] = wgs84ToGcj02(wLng, wLat)
  assert.ok(Math.abs(gLng - wLng) > 0.001, '国内经度存在火星坐标偏移')
  const [backLng, backLat] = gcj02ToWgs84(gLng, gLat)
  assert.ok(Math.abs(backLng - wLng) < 1e-6, `经度往返精度: ${backLng} vs ${wLng}`)
  assert.ok(Math.abs(backLat - wLat) < 1e-6, `纬度往返精度: ${backLat} vs ${wLat}`)

  // 境外（伦敦）不做偏移
  assert.deepEqual(wgs84ToGcj02(-0.1276, 51.5072), [-0.1276, 51.5072])

  // GeoJSON 深层非原地转换
  const fc = {
    type: 'FeatureCollection',
    features: [{ type: 'Feature', properties: { name: '节点A' }, geometry: { type: 'Point', coordinates: [wLng, wLat] } }],
  }
  const shifted = transformGeoJsonCoords(fc, wgs84ToGcj02)
  assert.deepEqual(fc.features[0].geometry.coordinates, [wLng, wLat], '不污染原对象')
  const restored = transformGeoJsonCoords(shifted, gcj02ToWgs84)
  assert.ok(Math.abs(restored.features[0].geometry.coordinates[0] - wLng) < 1e-6)
  assert.equal(restored.features[0].properties.name, '节点A')
})

test('高德开放平台 Key 脱敏视图：掩码正确且不泄露明文 / AMap open-platform Key masked view: the mask is correct and never leaks the plaintext', () => {
  assert.equal(maskAmapKey(''), '')
  assert.equal(maskAmapKey('short123'), '****')
  assert.equal(maskAmapKey('a1b2c3d4e5f6g7h8'), 'a1b2****g7h8')
  assert.deepEqual(amapView({ key: 'a1b2c3d4e5f6g7h8' }), { keyMask: 'a1b2****g7h8', keySet: true })
})

test('内置中国省市区县离线匹配与高德政区 polyline 解析 / built-in offline China province/city/district/county matching and AMap district polyline parsing', () => {
  const hit1 = matchChinaAdmin('宁夏回族自治区银川市金凤区宁安大街490号')
  assert.ok(hit1)
  assert.equal(hit1.name, '金凤区')
  assert.equal(hit1.level, 'district')

  const hit2 = matchChinaAdmin('沙坡头', '宁夏中卫')
  assert.ok(hit2)
  assert.equal(hit2.name, '沙坡头区')

  const hit3 = matchChinaAdmin('640500')
  assert.ok(hit3)
  assert.equal(hit3.name, '中卫市')

  // 高德 polyline 多环解析并转正闭合
  const geom = parseAmapDistrictPolyline('106.20,38.45;106.30,38.45;106.30,38.52;106.20,38.52')
  assert.ok(geom)
  assert.equal(geom.type, 'Polygon')
  assert.equal(geom.coordinates[0].length, 5, '自动闭合首尾顶点')
})

test('Excel (.xlsx) 解析：自动跳过说明页与合并大标题行、识别中文经纬度列并过滤合计行 / Excel (.xlsx) parsing: automatically skips instruction sheets and merged title rows, recognizes Chinese lon/lat columns and filters total rows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-xlsx-'))
  const xlsxPath = join(dir, '宁夏重点项目经纬度表.xlsx')
  const buf = buildXlsxBuffer([
    {
      name: '填表说明',
      rows: [['本工作簿用于汇报宁夏项目空间落位']],
    },
    {
      name: '重点项目清单',
      merges: ['A1:D1'],
      rows: [
        ['2026年国家数据集团-宁夏合作重点项目表', null, null, null],
        ['项目名称', '经度', '纬度', '投资额_亿元'],
        ['银川算力调度中心', 106.2427, 38.4727, 18.5],
        ['中卫绿电智算基地', 105.1896, 37.5104, 42.0],
        ['合计', null, null, 60.5],
      ],
    },
  ])
  writeFileSync(xlsxPath, buf)

  const parsed = parseXlsxBuffer(buf)
  assert.equal(parsed.selected.name, '重点项目清单')
  assert.deepEqual(parsed.selected.headers, ['项目名称', '经度', '纬度', '投资额_亿元'])
  assert.equal(parsed.selected.rows.length, 2, '自动过滤底部合计行')

  const ds = await loadDataset(xlsxPath)
  assert.equal(ds.featureCount, 2)
  assert.equal(ds.geojson.features[0].geometry.type, 'Point')
  assert.deepEqual(ds.geojson.features[0].geometry.coordinates, [106.2427, 38.4727])
  assert.equal(ds.geojson.features[0].properties.投资额_亿元, 18.5)
})

test('无经纬度业务 Excel：纯省市区统计表自动转面（Polygon），详细地址表自动转点（Point） / business Excel without coordinates: a pure province/city/district stats sheet becomes polygons, a detailed address sheet becomes points', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-nocrd-'))

  // 1) 政区统计表 → 自动转 Polygon 面图层
  const regionXlsx = join(dir, '宁夏各地市算力规模.xlsx')
  writeFileSync(
    regionXlsx,
    buildXlsxBuffer([
      {
        name: '地市汇总',
        rows: [
          ['省份', '地市', '算力规模_PFlops'],
          ['宁夏', '银川市', 1200],
          ['宁夏', '中卫市', 6800],
          ['宁夏', '石嘴山市', 450],
          ['宁夏', '吴忠市', 380],
        ],
      },
    ]),
  )
  const regionDs = await loadDataset(regionXlsx)
  assert.equal(regionDs.featureCount, 4)
  assert.equal(regionDs.geojson.features[0].geometry.type, 'Polygon', '区域统计表自动转面要素')
  assert.equal(regionDs.geojson.features[1].properties.算力规模_PFlops, 6800)

  // 2) 含详细地址列的项目选址表 → 自动转 Point 点图层（离线省市区兜底）
  const addrXlsx = join(dir, '园区选址表.xlsx')
  writeFileSync(
    addrXlsx,
    buildXlsxBuffer([
      {
        name: '选址点',
        rows: [
          ['项目名称', '所属区县', '详细地址', '机柜数'],
          ['中卫云基地一期', '中卫市沙坡头区', '美利工业园区东扩区', 5000],
          ['银川政务云节点', '银川市金凤区', '阅海湾中央商务区', 2000],
        ],
      },
    ]),
  )
  const addrDs = await loadDataset(addrXlsx)
  assert.equal(addrDs.featureCount, 2)
  assert.equal(addrDs.geojson.features[0].geometry.type, 'Point', '详细地址表自动转点要素')
  assert.equal(addrDs.geojson.features[0].properties.__geo_matched, '沙坡头区')
})

test('GIS小助手 (GIS-Assistant) Skill 注册与配套预检/地理编码工具闭环验证 / GIS Assistant (GIS-Assistant) Skill registration with end-to-end verification of its precheck and geocoding tools', async () => {
  const registeredSkills = []
  const mockCtx = {
    get(name) {
      if (name === 'skills') {
        return {
          register(entry) {
            registeredSkills.push(entry)
            return () => {}
          },
        }
      }
      return undefined
    },
    effect(fn) {
      fn()
    },
  }

  const st = emptyWebgisState()
  let activatedSession = null
  registerGisAssistantSkill(mockCtx)

  // 验证 Skill 注册：包含 gis-assistant 与 GIS小助手，且规范包含 (Recommended) 与第 4 项规则
  assert.ok(registeredSkills.some((s) => s.name === GIS_ASSISTANT_NAME))
  assert.ok(registeredSkills.some((s) => s.name === GIS_ASSISTANT_DISPLAY_NAME))
  assert.ok(GIS_ASSISTANT_SKILL_CONTENT.includes('(Recommended)'))
  assert.ok(GIS_ASSISTANT_SKILL_CONTENT.includes('ask_user_question'))

  // 验证 skills/gis-assistant/SKILL.md 与 src/gis-assistant.ts 双源完全同步，且中英文无人机 SOP 均覆盖输出物确认与真实上图接口
  const skillMdPath = join(dirname(fileURLToPath(import.meta.url)), '../skills/gis-assistant/SKILL.md')
  const skillMdRaw = readFileSync(skillMdPath, 'utf8')
  const fmMatch = /^---\n([\s\S]*?)\n---\n+([\s\S]*)$/.exec(skillMdRaw)
  assert.ok(fmMatch, 'SKILL.md 必须包含合法的 YAML frontmatter 与正文')
  const [, frontmatter, skillMdBody] = fmMatch
  assert.equal(skillMdBody.trim(), GIS_ASSISTANT_SKILL_CONTENT.trim(), 'SKILL.md 正文与 GIS_ASSISTANT_SKILL_CONTENT 必须严格一致')
  assert.ok(frontmatter.includes(GIS_ASSISTANT_DESCRIPTION), 'SKILL.md frontmatter description 应与 GIS_ASSISTANT_DESCRIPTION 一致')
  assert.ok(frontmatter.includes(GIS_ASSISTANT_WHEN_TO_USE), 'SKILL.md frontmatter whenToUse 应与 GIS_ASSISTANT_WHEN_TO_USE 一致')

  for (const requiredToken of [
    // 中文：输出物类型确认与编号选项
    '请客户确认切片输出物类型',
    '1. **在线 HTTP 服务（Online HTTP Service）**',
    '2. **MBTiles 切片包（MBTiles Tile Package）**',
    // 英文：输出物类型确认与编号选项
    'Confirm Output Artifact Type with Customer',
    '**Online HTTP Service**:',
    '**MBTiles Tile Package**:',
    // 在线 HTTP 服务真实接口与防幻觉规则
    'POST /webgis/online/add',
    'rasterKind',
    '{z}/{x}/{y}',
    'POST /webgis/map-services/test',
    'POST /webgis/services',
    'webgis_import_project',
    'maps[0].tiles',
    'Add ▸ Online Service → WMS / XYZ',
    '添加 ▸ 在线服务 → WMS / XYZ',
    // MBTiles 切片包真实工具与本地直读特性（中英文）
    'webgis_load_dataset',
    'webgis_list_dataset_layers',
    'LAYER_SELECTION_REQUIRED',
    '32MB',
    'bounds',
    'minzoom',
    'maxzoom',
    'node:sqlite',
    'bypassing the 32MB browser upload limit',
    // 上图后通用核验工具
    'webgis_navigate',
    'webgis_get_pick',
  ]) {
    assert.ok(
      GIS_ASSISTANT_SKILL_CONTENT.includes(requiredToken),
      `GIS小助手 SKILL 无人机 SOP 缺少关键内容: ${requiredToken}`,
    )
  }

  // 验证 inspectFileForGis 零副作用预检
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-inspect-'))
  const file = join(dir, 'test.xlsx')
  writeFileSync(
    file,
    buildXlsxBuffer([
      {
        name: 'SheetA',
        rows: [
          ['城市', '产值'],
          ['银川市', 100],
          ['中卫市', 200],
        ],
      },
    ]),
  )
  const inspected = await inspectFileForGis({ url: file }, 'sess-1')
  assert.equal(inspected.ok, true)
  assert.equal(inspected.rowCount, 2)
  assert.deepEqual(inspected.regionColumns, ['城市'])
  assert.deepEqual(inspected.numericColumns, ['产值'])
  assert.equal(st.layers.length, 0, '预检不产生任何副作用图层')

  // 验证 geocodeItemsToLayer 一键成图并触发 GIS 窗口自动展开信号
  const geoRes = await geocodeItemsToLayer(
    {
      layerName: '宁夏双核节点',
      geometryMode: 'point',
      items: [
        { name: '银川枢纽', region: '宁夏银川市金凤区', power: 120 },
        { name: '中卫集群', region: '宁夏中卫市沙坡头区', power: 580 },
      ],
    },
    'sess-1',
    {
      stateFor: () => st,
      getAmapKey: () => '',
      bumpActivateGis: (sid) => {
        activatedSession = sid
      },
    },
  )
  assert.equal(geoRes.ok, true)
  assert.equal(geoRes.featureCount, 2)
  assert.equal(st.layers.length, 1)
  assert.equal(activatedSession, 'sess-1', '生成图层后触发客户端自动打开左侧 GIS 窗口信号')
})
