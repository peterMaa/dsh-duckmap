import { normalizeFC, type GisLayer, type LayerSummary } from '../../geo-processing.js'
import { DECK_FROM } from '../../render-policy.js'
/** 单一文件加载入口，所有 CSV（包括安全下载的远程文件）共用摄取逻辑。 / Single file-loading entry point; all CSVs (including safely downloaded remote files) share this ingestion logic. */
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { FeatureCollection } from 'geojson'
import { loadDataset, resolveSourceLocal } from '../../dataset-load.js'
import { fetchData } from '../../http-fetch.js'
import { ingestBigGeojson, loadCsvSourceData, loadVectorSourceData, VECTOR_SOURCE_EXTS } from '../ingestion.js'
import type { AutoGeometryMode } from '../../amap-geocode.js'
import { inspectSource, isRegistryExt, isRegistryFormat, loadSelectedLayers } from '../../formats/registry.js'
import { sniffFile } from '../../formats/sniff.js'
import { errMessage } from '../../tiles/errors.js'
import type { LoadedVectorLayerResult } from '../../formats/registry.js'
import {
  clampToolThreshold, extOfSource, isRemoteUrl, looksLikeNewFormatSource, resolveToolLocalPath, stageRemoteFile,
} from './format-io.js'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { text, type DuckToolDeps, type PushExtra, type PushResult } from '../tools-shared.js'

export function registerLoadDatasetTool(ctx: Context, deps: DuckToolDeps): void {
  const { engine, sess, getAmapKey, multiLayerThreshold } = deps
  ctx.tools.register(defineTool({
    name: 'webgis_load_dataset',
    description: '加载文件为新图层，保留已有图层。支持 Excel(.xlsx)、CSV、GeoJSON、shapefile(.zip/.shp)、DGN，以及 MBTiles/PMTiles 瓦片归档、GeoPackage(.gpkg)、GeoParquet(.parquet)、FlatGeobuf(.fgb)、KML/KMZ/GPX、TopoJSON、GeoJSONL/NDJSON、MapInfo TAB/MIF、FileGDB(.gdb 目录)。'
      + 'Excel 自动跳过合并大标题行并优选含空间列的工作表（或用 sheet 指定工作表名/序号）。'
      + 'CSV/Excel 自动识别中英文经纬度（含 经度/纬度、lon/lat、GCJ-02/BD-09 自动纠偏）或 WKT/WKB 几何；'
      + '**若无经纬度列但含「省/市/区县」或「详细地址」列，自动通过内置中国省市区县离线库 + 高德地理编码转点（Point）或行政区转面（Polygon）上图**（可用 geometryMode 强制指定 point 或 polygon）。'
      + 'filter 定义 CSV 图层的等值筛选子集；limit 限制上图预览行数（正整数）。'
      + 'sourceCrs 指定 CSV/本地矢量源坐标系，转为 WGS84。url 用绝对路径、工作区相对路径或公网 http(s) 地址（远程仅支持 ≤32MB 的文本/小文件，瓦片归档请用本地路径）。'
      + '多图层文件（如 GPKG/TopoJSON/GPX 或含多个矢量层的 MBTiles）若有效空间图层超过自动加载阈值（默认 10），会返回 status=needs_selection 与图层候选列表而不加载；此时请先用 webgis_list_dataset_layers 查看图层名，再用 layers 参数指定要加载的图层。无需自行写脚本转换 Excel 文件。',
    parameters: {
      url: { type: 'string', required: true, description: '文件绝对路径、工作区相对路径、.gdb 目录路径或公网 http(s) URL；远程仅支持 ≤32MB 文本/小文件' },
      sheet: { type: 'string', description: 'Excel (.xlsx) 工作表名称（缺省自动优选含空间字段的工作表）' },
      layer: { type: 'string', description: '本地多图层矢量源/瓦片归档的单个图层名' },
      layers: { type: 'json', description: '要加载的图层名数组（如 ["roads","poi"]）；多图层文件超过阈值时必需；也可用于只加载部分图层' },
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
          code: { type: 'string' }, format: { type: 'string' }, kind: { type: 'string' }, fileName: { type: 'string' },
          layerCount: { type: 'integer' }, effectiveSpatialLayers: { type: 'integer' },
          exceedsThreshold: { type: 'boolean' }, threshold: { type: 'integer' },
          layers: { type: 'json' }, skipped: { type: 'json' }, failed: { type: 'json' }, warnings: { type: 'json' }, tile: { type: 'json' },
        },
      },
      render: (_a, v) => text(JSON.stringify(v)),
    },
    timeoutMs: 300000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      let tempDir: string | undefined
      let ownedTable: string | undefined
      let stagedTempDir: string | undefined
      try {
        const source = args.url.trim()
        if (!source) throw new Error('url 不能为空')
        const remote = isRemoteUrl(source)
        const clean = remote ? new URL(source).pathname : source
        const ext = extOfSource(source)
        if (ext === 'rgis' || ext === 'rgisx' || ext === 'rgispkg') {
          throw new Error('这是一个 RustGIS 工程文件（.rgis / .rgispkg），请改用 webgis_import_project 工具加载。')
        }
        const isTabular = ext === 'csv' || ext === 'xlsx' || ext === 'xls'
        const csvOnly = [args.filter, args.limit].some(v => v !== undefined)
        if (ext !== 'csv' && csvOnly) throw new Error('filter/limit 仅适用于 CSV')
        if (!isTabular && [args.lonField, args.latField, args.geometryColumn, args.sheet, args.geometryMode, args.addressField, args.regionField].some(v => v !== undefined)) {
          throw new Error('lonField/latField/geometryColumn/sheet/geometryMode/addressField/regionField 仅适用于 CSV 或 Excel')
        }
        const newFormatExt = isRegistryExt(ext)
        const allowVectorArgs = (!remote && (VECTOR_SOURCE_EXTS.includes(ext) || newFormatExt)) || (remote && newFormatExt)
        if (args.layer !== undefined && !allowVectorArgs) throw new Error('layer 仅适用于本地多图层矢量源或瓦片归档')
        if (args.layers !== undefined) {
          if (!Array.isArray(args.layers) || args.layers.some((v) => typeof v !== 'string')) {
            throw new Error('layers 必须是图层名字符串数组')
          }
          if (!allowVectorArgs) throw new Error('layers 仅适用于本地多图层矢量源或瓦片归档')
        }
        if (args.sourceCrs !== undefined && ext !== 'csv' && !allowVectorArgs) throw new Error('sourceCrs 仅适用于 CSV 或本地矢量源')

        // ── 统一 formats 管道（新格式：瓦片归档 / GPKG / GeoParquet / FGB / KML / KMZ / GPX / TopoJSON / GeoJSONL / TAB / MIF / GDB）
        let unifiedLocal: string | null = null
        let unifiedRemoteName: string | undefined
        let unifiedRemoteBytes: number | undefined
        if (!isTabular && !remote) {
          const candidate = await resolveToolLocalPath(ctx, exec.agent?.id, source)
          if (newFormatExt) {
            unifiedLocal = candidate
          } else {
            try {
              const sn = await sniffFile(candidate)
              if (sn.format !== 'unknown' && isRegistryFormat(sn.format)) unifiedLocal = candidate
            } catch {
              // 文件不存在/不可读：交由既有 legacy 分支给出原有提示 / Missing/unreadable: let the legacy branch report as before
            }
          }
        } else if (remote && looksLikeNewFormatSource(source)) {
          const staged = await stageRemoteFile(source, { timeoutMs: 60000 })
          stagedTempDir = staged.tempDir
          unifiedLocal = staged.tempPath
          unifiedRemoteName = staged.fileName
          unifiedRemoteBytes = staged.bytes
          const sn = await sniffFile(staged.tempPath, staged.fileName)
          if (sn.format === 'unknown' || !isRegistryFormat(sn.format)) {
            await rm(staged.tempDir, { recursive: true, force: true }).catch(() => {})
            stagedTempDir = undefined
            unifiedLocal = null
          }
        }
        if (unifiedLocal) {
          const threshold = clampToolThreshold(multiLayerThreshold)
          const fileName = remote ? (unifiedRemoteName ?? 'download') : (basename(unifiedLocal) || 'dataset')
          const displayPath = remote ? source : unifiedLocal
          const { inspect } = await inspectSource(engine, unifiedLocal, {
            threshold,
            persistPlan: false,
            sourceKind: remote ? 'upload' : 'local',
            displayPath,
            fileName,
            ...(unifiedRemoteBytes !== undefined ? { sizeBytes: unifiedRemoteBytes } : {}),
          })
          const layersArg = args.layers as string[] | undefined
          const layerArg = typeof args.layer === 'string' && args.layer.trim() ? args.layer.trim() : undefined
          const hasSelection = !!layerArg || (!!layersArg && layersArg.length > 0)
          if (inspect.exceedsThreshold && !hasSelection) {
            return {
              ok: true, status: 'needs_selection', code: 'LAYER_SELECTION_REQUIRED',
              format: inspect.format, kind: inspect.kind, fileName: inspect.fileName,
              layerCount: inspect.layerCount, effectiveSpatialLayers: inspect.effectiveSpatialLayers,
              exceedsThreshold: true, threshold: inspect.threshold,
              layers: inspect.layers as unknown as JsonValue,
              ...(inspect.tile ? { tile: inspect.tile as unknown as JsonValue } : {}),
              ...(inspect.warnings?.length ? { warnings: inspect.warnings as unknown as JsonValue } : {}),
              message: `文件「${inspect.fileName}」含 ${inspect.effectiveSpatialLayers} 个有效空间图层，超过自动加载阈值 ${inspect.threshold}，未加载任何图层；请先用 webgis_list_dataset_layers 查看图层名，再用 layers 参数指定要加载的图层（如 ["roads","poi"]）`,
            }
          }
          const loaded = await loadSelectedLayers(engine, {
            inspect,
            realPath: inspect.sourcePath,
            fileName: inspect.fileName,
            displayPath,
            ...(remote ? { ownsSource: true } : {}),
          }, {
            ...(layerArg ? { layer: layerArg } : {}),
            ...(layersArg && layersArg.length ? { layers: layersArg } : {}),
            ...(typeof args.sourceCrs === 'string' && args.sourceCrs.trim() ? { sourceCrs: args.sourceCrs.trim() } : {}),
          })
          const session = sess(exec)
          const pushed: Array<{ push: PushResult; layer: GisLayer; summary: LayerSummary }> = []
          for (const lr of loaded.layers) {
            pushed.push(await session.pushFormatLayer(lr, { sourcePath: remote ? source : unifiedLocal }))
          }
          if ('pick' in session.st) session.st.pick = null
          const first = pushed[0]!
          const firstLayer = first.layer
          const warnings = loaded.warnings ?? []
          let message: string
          if (pushed.length === 1) {
            if (firstLayer.mode === 'tile') {
              message = loaded.message
            } else {
              const lr = loaded.layers[0] as LoadedVectorLayerResult
              message = `${first.push.message}；${lr.data.note || '已有图层保留，可叠加'}`
            }
            if (warnings.length) message += `（提示：${warnings.join('；')}）`
          } else {
            message = `${loaded.message}；已有图层保留，可叠加`
            if (warnings.length) message += `（提示：${warnings.join('；')}）`
          }
          const tileSummary = first.summary.tile
          return {
            ok: true, status: 'loaded',
            format: loaded.format, kind: inspect.kind, fileName: loaded.fileName,
            layerId: firstLayer.id, name: firstLayer.name,
            featureCount: firstLayer.featureCount, totalCount: firstLayer.totalCount ?? firstLayer.featureCount,
            table: firstLayer.duckTable ?? '', bbox: firstLayer.bbox,
            layers: pushed.map((p) => p.summary) as unknown as JsonValue,
            ...(loaded.skipped.length ? { skipped: loaded.skipped as unknown as JsonValue } : {}),
            ...(loaded.failed.length ? { failed: loaded.failed as unknown as JsonValue } : {}),
            ...(warnings.length ? { warnings: warnings as unknown as JsonValue } : {}),
            ...(tileSummary ? { tile: tileSummary as unknown as JsonValue } : {}),
            message,
          }
        }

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
        return { ok: false, message: `数据集加载失败: ${errMessage(err)}` }
      } finally {
        if (ownedTable) await engine.dropTable(ownedTable).catch(() => {})
        if (tempDir) await rm(tempDir, { recursive: true, force: true })
        if (stagedTempDir) await rm(stagedTempDir, { recursive: true, force: true })
      }
    },
  }))
}
