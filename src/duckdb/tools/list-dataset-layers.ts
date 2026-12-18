/**
 * webgis_list_dataset_layers：只探测不加载，返回格式/图层候选/阈值信息，供选层前查看。
 * webgis_list_dataset_layers: inspect without loading; returns format/layer candidates/threshold info.
 */
import { rm } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { inspectSource } from '../../formats/registry.js'
import { errMessage } from '../../tiles/errors.js'
import { isRemoteUrl, clampToolThreshold, looksLikeNewFormatSource, resolveToolLocalPath, stageRemoteFile } from './format-io.js'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { text, type DuckToolDeps } from '../tools-shared.js'

export function registerListDatasetLayersTool(ctx: Context, deps: DuckToolDeps): void {
  const { engine, multiLayerThreshold } = deps
  ctx.tools.register(defineTool({
    name: 'webgis_list_dataset_layers',
    description: '查看本地或远程空间数据文件包含哪些图层（只探测不加载）：支持 MBTiles/PMTiles 瓦片归档、GeoPackage(.gpkg)、GeoParquet(.parquet)、FlatGeobuf(.fgb)、KML/KMZ/GPX、TopoJSON、GeoJSONL/NDJSON、MapInfo TAB/MIF、FileGDB(.gdb 目录)。'
      + '当图层数超过自动加载阈值时，先用本工具查看图层名，再用 webgis_load_dataset 的 layers 参数指定要加载的图层。远程仅支持 ≤32MB 的文本/小文件。',
    parameters: {
      url: { type: 'string', required: true, description: '文件绝对路径、工作区相对路径、.gdb 目录路径，或公网 http(s) URL' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          format: { type: 'string' }, kind: { type: 'string' }, fileName: { type: 'string' },
          layerCount: { type: 'integer' }, effectiveSpatialLayers: { type: 'integer' },
          exceedsThreshold: { type: 'boolean' }, threshold: { type: 'integer' },
          layers: { type: 'json' }, tile: { type: 'json' }, geoParquet: { type: 'json' },
          warnings: { type: 'json' }, message: { type: 'string' },
        },
      },
      render: (_a, v) => text(JSON.stringify(v)),
    },
    timeoutMs: 60000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      let staged: Awaited<ReturnType<typeof stageRemoteFile>> | null = null
      try {
        const source = typeof args.url === 'string' ? args.url.trim() : ''
        if (!source) throw new Error('url 不能为空')
        const remote = isRemoteUrl(source)
        if (remote && !looksLikeNewFormatSource(source)) {
          throw new Error('不支持的远程格式：仅支持 ≤32MB 的 GeoParquet/KML/KMZ/GPX/TopoJSON/GeoJSONL/FGB/GPKG 等空间数据文件')
        }
        let localPath: string
        let fileName: string
        let displayPath: string
        if (remote) {
          staged = await stageRemoteFile(source, { timeoutMs: 60000 })
          localPath = staged.tempPath
          fileName = staged.fileName
          displayPath = source
        } else {
          localPath = await resolveToolLocalPath(ctx, exec.agent?.id, source)
          fileName = localPath.split(/[\\/]/).pop() || 'dataset'
          displayPath = localPath
        }
        const threshold = clampToolThreshold(multiLayerThreshold)
        const { inspect } = await inspectSource(engine, localPath, {
          threshold,
          persistPlan: false,
          sourceKind: remote ? 'upload' : 'local',
          displayPath,
          fileName,
        })
        const layerNames = inspect.layers.slice(0, 30).map((l) => l.title && l.title !== l.name ? `${l.name}（${l.title}）` : l.name)
        let message = `文件「${fileName}」：格式 ${inspect.format}，共 ${inspect.layerCount} 个图层，有效空间图层 ${inspect.effectiveSpatialLayers} 个（自动加载阈值 ${inspect.threshold}）`
        if (inspect.exceedsThreshold) {
          message += `；图层数超过阈值，请用 layers 参数指定要加载的图层，例如 {"layers":["${inspect.layers.find((l) => l.spatial)?.name ?? 'layer'}"], "url": "..."}。`
        } else {
          message += '；可直接用 webgis_load_dataset 加载。'
        }
        message += `候选图层：${layerNames.join('、')}`
        if (inspect.warnings?.length) message += `；提示：${inspect.warnings.join('；')}`
        return {
          ok: true,
          format: inspect.format,
          kind: inspect.kind,
          fileName: inspect.fileName,
          layerCount: inspect.layerCount,
          effectiveSpatialLayers: inspect.effectiveSpatialLayers,
          exceedsThreshold: inspect.exceedsThreshold,
          threshold: inspect.threshold,
          layers: inspect.layers as unknown as JsonValue,
          ...(inspect.tile ? { tile: inspect.tile as unknown as JsonValue } : {}),
          ...(inspect.geoParquet ? { geoParquet: inspect.geoParquet as unknown as JsonValue } : {}),
          ...(inspect.warnings?.length ? { warnings: inspect.warnings as unknown as JsonValue } : {}),
          message,
        }
      } catch (err) {
        return { ok: false, message: `图层探测失败: ${errMessage(err)}` }
      } finally {
        if (staged) await rm(staged.tempDir, { recursive: true, force: true }).catch(() => {})
      }
    },
  }))
}
