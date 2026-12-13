import { normalizeFC } from '../../geo-processing.js'
import { DECK_FROM } from '../../render-policy.js'
/** 单一文件加载入口，所有 CSV（包括安全下载的远程文件）共用摄取逻辑。 / Single file-loading entry point; all CSVs (including safely downloaded remote files) share this ingestion logic. */
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { FeatureCollection } from 'geojson'
import { loadDataset, resolveSourceLocal } from '../../dataset-load.js'
import { fetchData } from '../../http-fetch.js'
import { ingestBigGeojson, loadCsvSourceData, loadVectorSourceData, VECTOR_SOURCE_EXTS } from '../ingestion.js'
import type { AutoGeometryMode } from '../../amap-geocode.js'
import { text, type DuckToolDeps, type PushExtra } from '../tools-shared.js'

export function registerLoadDatasetTool(ctx: Context, { engine, sess, getAmapKey }: DuckToolDeps): void {
  ctx.tools.register(defineTool({
    name: 'webgis_load_dataset',
    description: '加载文件为新图层，保留已有图层。支持 Excel(.xlsx)、CSV、GeoJSON、shapefile(.zip/.shp)、本地 GDB/GPKG/KML/TAB/MIF/DGN。'
      + 'Excel 自动跳过合并大标题行并优选含空间列的工作表（或用 sheet 指定工作表名/序号）。'
      + 'CSV/Excel 自动识别中英文经纬度（含 经度/纬度、lon/lat、GCJ-02/BD-09 自动纠偏）或 WKT/WKB 几何；'
      + '**若无经纬度列但含「省/市/区县」或「详细地址」列，自动通过内置中国省市区县离线库 + 高德地理编码转点（Point）或行政区转面（Polygon）上图**（可用 geometryMode 强制指定 point 或 polygon）。'
      + 'filter 定义 CSV 图层的等值筛选子集；limit 限制上图预览行数（正整数）。'
      + 'sourceCrs 指定 CSV/本地矢量源坐标系，转为 WGS84。url 用绝对路径或公网 http(s) 地址。无需自行写脚本转换 Excel 文件。',
    parameters: {
      url: { type: 'string', required: true, description: '文件绝对路径或公网 http(s) URL；本地 CSV 支持 *.csv' },
      sheet: { type: 'string', description: 'Excel (.xlsx) 工作表名称（缺省自动优选含空间字段的工作表）' },
      layer: { type: 'string', description: '本地多图层矢量源的图层名' },
      lonField: { type: 'string', description: 'CSV/Excel 经度列，需与 latField 一起指定' },
      latField: { type: 'string', description: 'CSV/Excel 纬度列，需与 lonField 一起指定' },
      geometryColumn: { type: 'string', description: 'CSV/Excel 几何列，优先于坐标列' },
      geometryMode: { type: 'string', description: "无经纬度表格的空间化方式：'auto'（默认：纯政区汇总表自动转面，详细地址自动转点）| 'point' | 'polygon'" },
      addressField: { type: 'string', description: '无经纬度表格显式指定的详细地址列名' },
      regionField: { type: 'string', description: '无经纬度表格显式指定的省/市/区县列名' },
      sourceCrs: { type: 'string', description: 'CSV/本地矢量源 CRS，如 EPSG:3857' },
      filter: { type: 'json', description: 'CSV 初始等值筛选，如 {"city":"广州"}；多字段取交集，后续统计/渲染均限于该子集' },
      limit: { type: 'integer', description: 'CSV 上图预览行数上限（正整数）：小文件取前 N 行，大文件抽样 N 行；不截断后续可分析的全表数据' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true }, status: { type: 'string' },
          layerId: { type: 'string' }, name: { type: 'string' }, featureCount: { type: 'integer' },
          totalCount: { type: 'integer' }, table: { type: 'string' }, bbox: { type: 'json' }, message: { type: 'string' },
        },
      },
      render: (_a, v) => text(JSON.stringify(v)),
    },
    timeoutMs: 300000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      let tempDir: string | undefined
      let ownedTable: string | undefined
      try {
        const source = args.url.trim()
        if (!source) throw new Error('url 不能为空')
        const remote = /^https?:\/\//i.test(source)
        const clean = remote ? new URL(source).pathname : source
        const ext = clean.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() ?? ''
        if (ext === 'rgis' || ext === 'rgisx' || ext === 'rgispkg') {
          throw new Error('这是一个 RustGIS 工程文件（.rgis / .rgispkg），请改用 webgis_import_project 工具加载。')
        }
        const isTabular = ext === 'csv' || ext === 'xlsx' || ext === 'xls'
        const csvOnly = [args.filter, args.limit].some(v => v !== undefined)
        if (ext !== 'csv' && csvOnly) throw new Error('filter/limit 仅适用于 CSV')
        if (!isTabular && [args.lonField, args.latField, args.geometryColumn, args.sheet, args.geometryMode, args.addressField, args.regionField].some(v => v !== undefined)) {
          throw new Error('lonField/latField/geometryColumn/sheet/geometryMode/addressField/regionField 仅适用于 CSV 或 Excel')
        }
        if (args.layer !== undefined && (remote || !VECTOR_SOURCE_EXTS.includes(ext))) throw new Error('layer 仅适用于本地多图层矢量源')
        if (args.sourceCrs !== undefined && ext !== 'csv' && (remote || !VECTOR_SOURCE_EXTS.includes(ext))) throw new Error('sourceCrs 仅适用于 CSV 或本地矢量源')
        let fc: FeatureCollection
        let extra: PushExtra = { source: 'dataset' }
        let note = ''
        let small = true
        let name = clean.split(/[\\/]/).pop() || 'dataset'
        const geometryMode: AutoGeometryMode | undefined =
          args.geometryMode === 'point' || args.geometryMode === 'polygon' || args.geometryMode === 'auto'
            ? args.geometryMode
            : undefined
        if (ext === 'csv' && !args.addressField && !args.regionField && !geometryMode) {
          let path = resolveSourceLocal(source)
          if (remote) {
            const { buffer } = await fetchData(source, { maxBytes: 32 * 1024 * 1024 })
            tempDir = await mkdtemp(join(tmpdir(), 'dsh-duckmap-csv-'))
            path = join(tempDir, 'source.csv')
            await writeFile(path, buffer)
          }
          try {
            const csv = await loadCsvSourceData(engine, path, args)
            ownedTable = csv.duckTable
            fc = csv.geojson
            // 行数阈值命中才显式传 true（supercluster）；小文件不传 → 按重合点检测决定「聚合显示」默认值 / Pass true explicitly only when the row-count threshold is hit (supercluster); for small files leave it unset so coincident-point detection decides the "cluster display" default
            extra = { ...extra, ...csv, ...(csv.duckCoords && !csv.small && csv.totalCount <= DECK_FROM ? { cluster: true } : {}) }
            note = csv.note
            small = csv.small
          } catch (csvErr) {
            // 若 CSV 因缺少经纬度列失败且未设 filter/limit，尝试走省市区离线匹配 + 高德地理编码兜底 / If CSV loading failed due to missing lon/lat columns and no filter/limit was set, fall back to offline province/city/district matching + Amap geocoding
            if (args.filter !== undefined || args.limit !== undefined || args.lonField || args.latField || args.geometryColumn) {
              throw csvErr
            }
            const ds = await loadDataset(source, { amapKey: getAmapKey?.() ?? '' })
            fc = normalizeFC(ds.geojson)
            note = ds.note ?? ''
          }
        } else if (ext === 'xlsx' || ext === 'xls' || ext === 'csv') {
          const ds = await loadDataset(source, {
            amapKey: getAmapKey?.() ?? '',
            sheet: typeof args.sheet === 'string' && args.sheet ? args.sheet : undefined,
            lonField: typeof args.lonField === 'string' ? args.lonField : undefined,
            latField: typeof args.latField === 'string' ? args.latField : undefined,
            geometryColumn: typeof args.geometryColumn === 'string' ? args.geometryColumn : undefined,
            geometryMode,
            addressField: typeof args.addressField === 'string' ? args.addressField : undefined,
            regionField: typeof args.regionField === 'string' ? args.regionField : undefined,
          })
          fc = normalizeFC(ds.geojson)
          name = ds.name
          note = ds.note ?? ''
        } else if (!remote && VECTOR_SOURCE_EXTS.includes(ext)) {
          try {
            const vec = await loadVectorSourceData(engine, resolveSourceLocal(source), { layer: args.layer, sourceCrs: args.sourceCrs })
            ownedTable = vec.duckTable
            fc = vec.geojson
            extra = { ...extra, ...vec }
            note = vec.note
            small = vec.small
          } catch (err) {
            // 不忽略显式 CRS / 图层参数，否则回退可能悄悄加载错误数据。 / Do not ignore explicit CRS / layer arguments, otherwise the fallback could silently load incorrect data.
            if (ext !== 'shp' || args.sourceCrs || args.layer) throw err
            const ds = await loadDataset(source)
            fc = normalizeFC(ds.geojson)
          }
        } else {
          const ds = await loadDataset(source)
          fc = normalizeFC(ds.geojson)
        }
        if (fc.type !== 'FeatureCollection') throw new Error('加载结果不是 FeatureCollection')
        if (!extra.duckTable && ext !== 'csv') {
          const big = await ingestBigGeojson(fc, engine).catch(() => null)
          if (big) {
            ownedTable = big.duckTable
            extra = { ...extra, ...big }
            fc = big.geojson
            small = false
          }
        }
        const session = sess(exec)
        const push = await session.pushResult(name, fc, extra)
        ownedTable = undefined // 图层接管表的生命周期 / The layer takes over the table's lifecycle
        if ('pick' in session.st) session.st.pick = null
        const total = extra.totalCount ?? fc.features.length
        // 措辞必须与实际渲染一致：>DECK_FROM 的大图层走 arrow 按缩放层级拉**完整**表， / Wording must match actual rendering: large layers above DECK_FROM pull the **complete** table via arrow by zoom level,
        // 此时"抽样 N 行"只是属性预览，说成"显示 N 行"就是虚报（实测 limit:1000 时地图上 / so "sample N rows" is only an attribute preview; calling it "display N rows" would be a misstatement (measured: with limit:1000 the map
        // 仍可能画出 5 万个点）。不能让模型拿着这个数字向用户断言图上只有 1000 个。 / can still draw 50,000 points). The model must not assert to the user that only 1000 are on the map based on this number.
        const arrowNote = !small && total > DECK_FROM
          ? `；地图按缩放层级渲染完整 ${total} 行，抽样的 ${fc.features.length} 行仅用于属性预览`
          : ''
        return { ...push, status: small ? 'small' : 'loaded', totalCount: total,
          table: extra.duckTable ?? '', message: `${push.message}；${note || '已有图层保留，可叠加'}${arrowNote}` }
      } catch (err) {
        return { ok: false, message: `数据集加载失败: ${err instanceof Error ? err.message : String(err)}` }
      } finally {
        if (ownedTable) await engine.dropTable(ownedTable).catch(() => {})
        if (tempDir) await rm(tempDir, { recursive: true, force: true })
      }
    },
  }))
}
