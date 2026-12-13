/**
 * RustGIS (.rgis / .rgisx / .rgispkg) 工程导入/导出工具与会话态挂载逻辑。
 * RustGIS (.rgis / .rgisx / .rgispkg) project import/export tools and session state mounting logic.
 *
 * 供 HTTP 路由（routes-layers.ts）与 AI 工具（webgis_import_project / webgis_export_project）共用，
 * 保证 GUI 拖拽/右键打开、面板导入导出与 AI 对话指令行为完全一致。
 * Shared by HTTP routes (routes-layers.ts) and AI tools (webgis_import_project / webgis_export_project)
 * to ensure identical behavior across GUI drag-and-drop, panel import/export, and AI chat commands.
 */
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, resolve as resolvePath } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  applyRgisProjectToState,
  isRgisFileName,
  isRgisZipBuffer,
  parseRgisProject,
  RGIS_MAX_BYTES,
  serializeRgisProject,
  buildSessionReferencePrompt,
  type RgisImportMode,
} from './rgis-project.js'
import { ingestBigGeojson } from './duckdb-tools.js'
import { fetchData } from './http-fetch.js'
import { readServices } from './webgis-services-io.js'
import { readSessionTitleSafe, resolveSessionWorkDir } from './host-workdir.js'
import type { GisLayer } from './geo-processing.js'
import type { WebgisState } from './session-state.js'
import { text } from './wait-utils.js'

export { applyRgisProjectToState, type ApplyRgisDeps, type ApplyRgisResult, type RgisImportMode } from './rgis-project.js'

export interface RgisToolDeps {
  stateFor: (sessionId?: string) => WebgisState
  seqs: { importSeq: number; navigateSeq: number; referenceSeq: number; basemapSeq?: number }
  dropLayerResources: (layer: GisLayer) => void
  servicesFile: string
  getAmapKey: () => string
  /** 是否把「引用原会话」文本预填到输入框（默认开）。 / Whether to pre-fill the origin session reference prompt into the chat input (enabled by default). */
  referenceOnImport?: () => boolean
  bumpActivateGis: (sessionId?: string) => void
}

async function resolveWorkspacePath(
  ctx: Context,
  sessionId: string | undefined,
  rawPath: string,
  mustExist: boolean,
): Promise<string> {
  const cleaned = decodeURIComponent(rawPath.trim().replace(/^file:\/\//i, '').replace(/^@/, ''))
  if (!cleaned) throw new Error('文件路径不能为空')
  if (isAbsolute(cleaned) || /^[a-zA-Z]:[\\/]/.test(cleaned)) {
    if (mustExist && !existsSync(cleaned)) throw new Error(`文件不存在：${cleaned}`)
    return cleaned
  }
  const workDir = await resolveSessionWorkDir(ctx, sessionId)
  if (workDir) {
    const candidate = resolvePath(workDir, cleaned)
    if (!mustExist || existsSync(candidate)) return candidate
  }
  const fromCwd = resolvePath(process.cwd(), cleaned)
  if (mustExist && !existsSync(fromCwd)) throw new Error(`找不到本地文件：${cleaned}`)
  return fromCwd
}

export function registerRgisProjectTools(ctx: Context, deps: RgisToolDeps): void {
  ctx.tools.register(defineTool({
    name: 'webgis_import_project',
    description:
      '【打开 RustGIS 工程文件】导入 .rgis / .rgisx 工程 JSON 或 .rgispkg 离线压缩包到当前 GIS 会话。'
      + '还原图层几何、属性、单色/分类/分级专题符号、图层显隐与叠放顺序、叠加瓦片服务及地图视野。'
      + 'mode="replace"（清空当前图层并重新打开）或 mode="merge"（保留当前图层并追加）。'
      + ' / English: Open a RustGIS project (.rgis / .rgisx JSON or .rgispkg offline archive) into the current GIS session, restoring layers, attributes, thematic symbology, visibility, z-order, overlay tile services, and map viewport (mode="replace" or "merge").',
    parameters: {
      path: { type: 'string', required: true, description: '本地 .rgis / .rgisx / .rgispkg 路径或公网 http(s) URL / English: Local .rgis/.rgisx/.rgispkg file path or public http(s) URL' },
      mode: { type: 'string', description: "加载方式：'replace'（清空并重新打开，默认）或 'merge'（追加到当前地图） / English: Import mode: 'replace' (clear & open, default) or 'merge' (append to current map)" },
      mapIndex: { type: 'integer', description: '多地图工程中指定加载第几张地图（从 0 开始，默认取 active_map） / English: Zero-based map index to load in multi-map projects (defaults to active_map)' },
      mapName: { type: 'string', description: '多地图工程中按地图名称选择要加载的地图 / English: Select which map to load by name in multi-map projects' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          projectName: { type: 'string' },
          mapName: { type: 'string' },
          mode: { type: 'string' },
          layerIds: { type: 'json' },
          layerCount: { type: 'integer' },
          totalFeatures: { type: 'integer' },
          notices: { type: 'json' },
          message: { type: 'string' },
        },
      },
      render: (_a, v) => text(JSON.stringify(v)),
    },
    timeoutMs: 120_000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      try {
        const rawPath = args.path.trim()
        if (!rawPath) throw new Error('缺少工程文件路径 path')
        const remote = /^https?:\/\//i.test(rawPath)
        const mode: RgisImportMode = args.mode === 'merge' ? 'merge' : 'replace'
        let bytes: Uint8Array
        let baseDir: string | undefined
        if (remote) {
          const fetched = await fetchData(rawPath, { maxBytes: Math.min(RGIS_MAX_BYTES, 64 * 1024 * 1024) })
          bytes = new Uint8Array(fetched.buffer.buffer, fetched.buffer.byteOffset, fetched.buffer.byteLength)
        } else {
          const resolved = await resolveWorkspacePath(ctx, exec.agent?.id, rawPath, true)
          const buf = await readFile(resolved)
          if (!isRgisFileName(resolved) && !(/\.zip$/i.test(resolved) && isRgisZipBuffer(buf))) {
            throw new Error(`不支持的工程扩展名（仅支持 .rgis / .rgisx / .rgispkg 或工程 .zip）：${resolved}`)
          }
          bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
          baseDir = dirname(resolved)
        }

        const parsed = await parseRgisProject(bytes, {
          baseDir,
          mapIndex: typeof args.mapIndex === 'number' ? args.mapIndex : undefined,
          mapName: typeof args.mapName === 'string' ? args.mapName : undefined,
          amapKey: deps.getAmapKey(),
        })
        const st = deps.stateFor(exec.agent?.id)
        const applied = await applyRgisProjectToState(parsed, st, exec.agent?.id, mode, {
          ...deps,
          ingestBig: ingestBigGeojson,
          fileName: rawPath,
        })
        if (deps.referenceOnImport?.() !== false) {
          st.referencePrompt = buildSessionReferencePrompt(parsed.dsh, exec.agent?.id, deps.seqs.referenceSeq + 1)
          if (st.referencePrompt) deps.seqs.referenceSeq += 1
        } else {
          st.referencePrompt = null
        }
        return {
          ok: true,
          projectName: applied.projectName,
          mapName: applied.mapName,
          mode: applied.mode,
          layerIds: applied.layerIds as unknown as JsonValue,
          layerCount: applied.layerCount,
          totalFeatures: applied.totalFeatures,
          notices: applied.notices as unknown as JsonValue,
          message: applied.message,
        }
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : '导入工程失败' }
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'webgis_export_project',
    description:
      '【导出当前地图为 RustGIS 工程】将当前会话的所有图层、样式/专题配色、叠放顺序、视野和叠加服务保存为标准 RustGIS (.rgis / .rgispkg) 工程文件，'
      + '可直接用 RustGIS Desktop 或 web.rustgis.app 打开。'
      + 'format="auto"（默认）输出单文件 .rgis，仅当存在超过 10 万行的未物化 DuckDB 大图层时自动打包为 .rgispkg。'
      + ' / English: Export all layers, styles/thematic symbology, z-order, viewport, and overlay services of the current session to a standard RustGIS (.rgis / .rgispkg / .zip) project file compatible with RustGIS Desktop and web.rustgis.app.',
    parameters: {
      path: { type: 'string', description: '目标保存路径（可省略，默认保存到当前工作目录下 <name>.rgis 或 .rgispkg） / English: Destination file path (optional; defaults to <name>.rgis or .rgispkg in workspace)' },
      name: { type: 'string', description: '工程名称（缺省用 "DuckMap Project"） / English: Project name (defaults to "DuckMap Project")' },
      format: { type: 'string', description: "导出格式：'auto'（默认，大图层自动 .rgispkg）| 'rgis' | 'rgispkg' | 'zip'（含 data/ 全图层数据与 .rgis 的便携压缩包） / English: Export format: 'auto' (default) | 'rgis' | 'rgispkg' | 'zip' (portable archive with data/ and .rgis)" },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          path: { type: 'string' },
          format: { type: 'string' },
          layerCount: { type: 'integer' },
          tableCount: { type: 'integer' },
          bytes: { type: 'integer' },
          notices: { type: 'json' },
          message: { type: 'string' },
        },
      },
      render: (_a, v) => text(JSON.stringify(v)),
    },
    timeoutMs: 120_000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      try {
        const st = deps.stateFor(exec.agent?.id)
        const services = await readServices(deps.servicesFile).catch(() => [])
        const reqFmt: 'auto' | 'rgis' | 'rgispkg' | 'zip' =
          args.format === 'rgis' || args.format === 'rgispkg' || args.format === 'zip' ? args.format : 'auto'
        const name = (typeof args.name === 'string' && args.name.trim()) ? args.name.trim() : 'DuckMap Project'
        // 写入来源会话元数据（保存时间由 serialize 生成；标题取不到则回退 session id）。 / Record origin session metadata (save timestamp is generated by serialize; falls back to session id if title unavailable).
        const sessionId = exec.agent?.id
        const sessionName = await readSessionTitleSafe(ctx, sessionId)
        const workDir = reqFmt === 'zip' ? await resolveSessionWorkDir(ctx, sessionId) : undefined
        const serialized = await serializeRgisProject(st, {
          projectName: name,
          format: reqFmt,
          workDir,
          overlayServices: services,
          ...(st.basemap ? { basemap: st.basemap } : {}),
          session: sessionId ? { id: sessionId, name: sessionName } : undefined,
        })

        const ext = serialized.format
        const rawOut = typeof args.path === 'string' && args.path.trim()
          ? args.path.trim()
          : `${name.replace(/[\\/:*?"<>|]/g, '_')}.${ext}`
        let outPath = await resolveWorkspacePath(ctx, exec.agent?.id, rawOut, false)
        if (!new RegExp(`\\.${ext}$`, 'i').test(outPath)) {
          outPath = outPath.replace(/\.(rgis|rgisx|rgispkg|zip)$/i, '') + `.${ext}`
        }
        await mkdir(dirname(outPath), { recursive: true })
        const payload = (serialized.format === 'rgispkg' || serialized.format === 'zip') && serialized.pkgBytes
          ? serialized.pkgBytes
          : Buffer.from(serialized.rgisJson, 'utf8')
        await writeFile(outPath, payload)

        const noteText = serialized.notices.length > 0 ? `（${serialized.notices.join('；')}）` : ''
        return {
          ok: true,
          path: outPath,
          format: serialized.format,
          layerCount: serialized.layerCount,
          tableCount: serialized.tableCount,
          bytes: payload.byteLength,
          notices: serialized.notices as unknown as JsonValue,
          message: `已导出 ${serialized.format.toUpperCase()} 工程至 ${outPath}（${serialized.layerCount} 个图层，${Math.round(payload.byteLength / 1024)} KB）${noteText}`,
        }
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : '导出工程失败' }
      }
    },
  }))
}
