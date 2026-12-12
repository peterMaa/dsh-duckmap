/**
 * 图层面板与文件路由：layer-action（显隐/移除）/ import（导入文件为新图层）/ export（图层导出下载）。
 * 拆分自 src/index.ts 的 HTTP 路由大 handler；行为零变化。
 */
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve as resolvePath } from 'node:path'
import {
  download, exportName, headerString, json, jsonError, MAX_IMPORT_BODY, MAX_IMPORT_BYTES,
  MAX_LAYER_ACTION_BODY, notFound, readBody,
} from './http-utils.js'
import { toCsv, toGeoJSON, toShpZip } from './geo-export.js'
import { stripBom } from './text-utils.js'
import { loadCsvTextAsync, loadDataset, loadXlsxBuffer, parseShapefileBuffer, tryParseDeckTripsJson } from './dataset-load.js'
import { makeResultLayer, normalizeFC } from './geo-processing.js'
import { moveLayerTo } from './layer-order.js'
import { normalizeHexColor, sanitizeChartSymbol, sanitizeVisualStyle } from './map-style-presets.js'
import { buildThematic, type ClassifyMethod } from './thematic.js'
import { parseWhereExpr, evaluateWhereExpr } from './where-expr.js'
import { ingestBigGeojson, type IngestBigResult } from './duckdb-tools.js'
import {
  applyRgisProjectToState,
  buildRgisBasemapMeta, buildSessionReferencePrompt, isRgisFileName, isRgisZipBuffer, parseRgisProject,
  saveRgisProjectToWorkspace, serializeRgisProject,
  type RgisBasemapMeta, type RgisImportMode,
} from './rgis-project.js'
import { readServices } from './webgis-services-io.js'
import { addTile3DLayerToState, isTileset3DJson } from './tile3d.js'
import { readSessionTitleSafe, resolveSessionWorkDir, resolveSessionWorkDirDetailed } from './host-workdir.js'
import {
  copyLayerToClipboard,
  getLayerClipboardSummary,
  inspectLayerMetadata,
  pasteLayerFromClipboard,
} from './layer-clipboard.js'
import type { AutoGeometryMode } from './amap-geocode.js'
import type { Feature, FeatureCollection } from 'geojson'
import type { GeoJson } from './session-state.js'
import type { RouteApi, RouteHandler } from './route-shared.js'

let layerGroupSeq = 0

function sanitizeExportFileBase(raw: string, fallback: string): string {
  const cleaned = raw.trim().replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\.(geojson|json|csv|zip|shp)$/i, '')
  return (cleaned || fallback).slice(0, 80)
}

export const handleLayerAction: RouteHandler = (req, res, _url, _pathname, _sessionId, state, api) => {
  // 图层面板操作（toggle/set-visible/remove）：语义与 webgis_* 工具一致，visible 原地改不 bump rev。
  return void (async () => {
    try {
      const raw = await readBody(req, MAX_LAYER_ACTION_BODY)
      const data = JSON.parse(raw) as {
        id?: unknown
        action?: unknown
        visible?: unknown
        toIndex?: unknown
        visualStyle?: unknown
        clearThematic?: unknown
        thematic?: unknown
        field?: unknown
        method?: unknown
        classes?: unknown
        ramp?: unknown
        reversed?: unknown
        colors?: unknown
        chartSymbol?: unknown
        name?: unknown
        afterLayerId?: unknown
        groupId?: unknown
        collapsed?: unknown
        opacity?: unknown
        zOffset?: unknown
        pointSize?: unknown
        direction?: unknown
        selectable?: unknown
        showLegend?: unknown
        zoomRange?: unknown
        where?: unknown
      }
      const id = typeof data.id === 'string' ? data.id : ''
      const action = typeof data.action === 'string' ? data.action : ''

      // ---- 无需目标单图层 ID 的动作（全局粘贴 & 分组管理） ----
      if (action === 'paste') {
        const afterId = typeof data.afterLayerId === 'string' && data.afterLayerId ? data.afterLayerId : (id || undefined)
        const pasted = pasteLayerFromClipboard(state, afterId)
        if (!pasted) return void jsonError(res, 400, '剪贴板为空，请先复制图层')
        return void json(res, {
          ok: true,
          layerId: pasted.id,
          name: pasted.name,
          message: `已粘贴图层「${pasted.name}」`,
        })
      }
      if (action === 'group-create') {
        const gName = typeof data.name === 'string' ? data.name.trim().slice(0, 60) : ''
        if (!gName) return void jsonError(res, 400, '分组名称不能为空')
        const groupId = `grp_${Date.now().toString(36)}_${++layerGroupSeq}`
        state.layerGroups = [...state.layerGroups, { id: groupId, name: gName, collapsed: false }]
        if (id) {
          const target = state.layers.find((l) => l.id === id)
          if (target) target.groupId = groupId
        }
        return void json(res, { ok: true, groupId, name: gName, message: `已创建分组「${gName}」` })
      }
      if (action === 'group-rename') {
        const gid = typeof data.groupId === 'string' ? data.groupId : ''
        const gName = typeof data.name === 'string' ? data.name.trim().slice(0, 60) : ''
        const grp = state.layerGroups.find((g) => g.id === gid)
        if (!grp) return void jsonError(res, 404, '未找到指定分组')
        if (!gName) return void jsonError(res, 400, '分组名称不能为空')
        grp.name = gName
        return void json(res, { ok: true, groupId: gid, name: gName, message: `分组已重命名为「${gName}」` })
      }
      if (action === 'group-toggle-collapse') {
        const gid = typeof data.groupId === 'string' ? data.groupId : ''
        const grp = state.layerGroups.find((g) => g.id === gid)
        if (!grp) return void jsonError(res, 404, '未找到指定分组')
        grp.collapsed = typeof data.collapsed === 'boolean' ? data.collapsed : !grp.collapsed
        return void json(res, { ok: true, groupId: gid, collapsed: grp.collapsed })
      }
      if (action === 'group-set-visible') {
        const gid = typeof data.groupId === 'string' ? data.groupId : ''
        const grp = state.layerGroups.find((g) => g.id === gid)
        if (!grp) return void jsonError(res, 404, '未找到指定分组')
        const visible = data.visible === true
        for (const l of state.layers) {
          if (l.groupId === gid) l.visible = visible
        }
        return void json(res, { ok: true, groupId: gid, visible })
      }
      if (action === 'group-ungroup') {
        const gid = typeof data.groupId === 'string' ? data.groupId : ''
        state.layerGroups = state.layerGroups.filter((g) => g.id !== gid)
        for (const l of state.layers) {
          if (l.groupId === gid) delete l.groupId
        }
        return void json(res, { ok: true, groupId: gid, message: '已解散分组' })
      }
      if (action === 'group-remove') {
        const gid = typeof data.groupId === 'string' ? data.groupId : ''
        state.layerGroups = state.layerGroups.filter((g) => g.id !== gid)
        const removed = state.layers.filter((l) => l.groupId === gid)
        for (const l of removed) {
          api.dropLayerResources(l)
          if (l.id === 'dataset') state.dataset = null
        }
        state.layers = state.layers.filter((l) => l.groupId !== gid)
        return void json(res, { ok: true, groupId: gid, removedCount: removed.length, message: `已移除分组及 ${removed.length} 个图层` })
      }
      if (action === 'group-move') {
        const gid = typeof data.groupId === 'string' ? data.groupId : ''
        const dir = data.direction === 'up' ? -1 : data.direction === 'down' ? 1 : 0
        if (dir === 0) return void jsonError(res, 400, 'group-move 需要 direction: up | down')
        const idx = state.layerGroups.findIndex((g) => g.id === gid)
        if (idx < 0) return void jsonError(res, 404, '未找到指定分组')
        const target = idx + dir
        if (target < 0 || target >= state.layerGroups.length) {
          return void json(res, { ok: true, groupId: gid, moved: false, message: '已在边界，无需移动' })
        }
        // 交换分组顺序
        const groups = state.layerGroups
        const grpA = groups[idx]!
        const grpB = groups[target]!
        groups[idx] = grpB; groups[target] = grpA
        // 图层数组里两组成员整体互换位置，保持组内相对顺序
        const layersA = state.layers.filter((l) => l.groupId === gid)
        const layersB = state.layers.filter((l) => l.groupId === grpB.id)
        const rest = state.layers.filter((l) => l.groupId !== gid && l.groupId !== grpB.id)
        const anchorIdx = state.layers.findIndex((l) => l.groupId === gid || l.groupId === grpB.id)
        const insertBlock = target < idx ? [...layersB, ...layersA] : [...layersA, ...layersB]
        state.layers = [...rest.slice(0, Math.max(0, anchorIdx)), ...insertBlock, ...rest.slice(Math.max(0, anchorIdx))]
        return void json(res, { ok: true, groupId: gid, moved: true, message: `分组已${dir < 0 ? '上移' : '下移'}` })
      }

      const layer = state.layers.find((l) => l.id === id)
      if (!layer) return void jsonError(res, 404, `图层 ${id} 不存在`)
      if (action === 'rename') {
        const nextName = typeof data.name === 'string' ? data.name.trim().slice(0, 120) : ''
        if (!nextName) return void jsonError(res, 400, '图层名称不能为空')
        layer.name = nextName
        if (id === 'dataset' && state.dataset) state.dataset.name = nextName
        return void json(res, { ok: true, layerId: id, name: nextName, message: `已重命名为「${nextName}」` })
      }
      if (action === 'copy') {
        const clip = copyLayerToClipboard(layer)
        return void json(res, { ok: true, layerId: id, clipboard: clip, message: `已复制图层「${layer.name}」` })
      }
      if (action === 'set-group') {
        const gid = typeof data.groupId === 'string' && data.groupId.trim() ? data.groupId.trim() : null
        if (gid && !state.layerGroups.some((g) => g.id === gid)) {
          return void jsonError(res, 404, '目标分组不存在')
        }
        if (gid) layer.groupId = gid
        else delete layer.groupId
        return void json(res, { ok: true, layerId: id, groupId: gid })
      }
      if (action === 'update-props') {
        // selectable / showLegend / zoomRange 适用于所有图层类型（矢量/栅格/3D Tiles）
        let changed = false
        if (typeof data.selectable === 'boolean') {
          layer.selectable = data.selectable
          changed = true
        }
        if (typeof data.showLegend === 'boolean') {
          layer.showLegend = data.showLegend
          changed = true
        }
        // zoomRange：null 清除，{ min?, max? } 设置（clamp 0..24）
        if (data.zoomRange === null) {
          if (layer.zoomRange) { delete layer.zoomRange; changed = true }
        } else if (data.zoomRange && typeof data.zoomRange === 'object') {
          const zrRaw = data.zoomRange as { min?: unknown; max?: unknown }
          const minVal = zrRaw.min
          const maxVal = zrRaw.max
          const minNum = typeof minVal === 'number' && Number.isFinite(minVal) ? Math.max(0, Math.min(24, Math.round(minVal))) : undefined
          const maxNum = typeof maxVal === 'number' && Number.isFinite(maxVal) ? Math.max(0, Math.min(24, Math.round(maxVal))) : undefined
          if (minNum !== undefined || maxNum !== undefined) {
            const zr: { min?: number; max?: number } = {}
            if (minNum !== undefined) zr.min = minNum
            if (maxNum !== undefined) zr.max = maxNum
            // 校验 min < max
            if (zr.min !== undefined && zr.max !== undefined && zr.min >= zr.max) {
              return void jsonError(res, 400, '可见范围最小值必须小于最大值')
            }
            layer.zoomRange = zr
            changed = true
          }
        }
        // where：null 或空串清除，字符串设置（校验可解析性）
        if (data.where === null || (typeof data.where === 'string' && data.where.trim() === '')) {
          if (layer.where) { delete layer.where; changed = true }
        } else if (typeof data.where === 'string') {
          const trimmed = data.where.trim().slice(0, 4096)
          if (trimmed) {
            // 校验 WHERE 表达式可解析（不校验字段名，因为字段可能在 DuckDB 表中）
            try {
              parseWhereExpr(trimmed)
              layer.where = trimmed
              changed = true
            } catch (e) {
              return void jsonError(res, 400, `定义查询语法错误: ${e instanceof Error ? e.message : String(e)}`)
            }
          }
        }
        const extraProps = {
          ...(layer.selectable !== undefined ? { selectable: layer.selectable } : {}),
          ...(layer.showLegend !== undefined ? { showLegend: layer.showLegend } : {}),
          ...(layer.zoomRange ? { zoomRange: layer.zoomRange } : {}),
          ...(layer.where ? { where: layer.where } : {}),
          ...(layer.opacity !== undefined ? { opacity: layer.opacity } : {}),
        }
        // 矢量层整体不透明度：0.05~1（clamp）
        if (layer.mode !== 'raster' && layer.mode !== 'tile3d' && typeof data.opacity === 'number' && Number.isFinite(data.opacity)) {
          layer.opacity = Math.max(0.05, Math.min(1, data.opacity))
          changed = true
        }
        if (layer.mode === 'raster' && layer.raster) {
          const op = Number(data.opacity)
          if (Number.isFinite(op)) {
            layer.raster = { ...layer.raster, opacity: Math.max(0.05, Math.min(1, op)) }
            changed = true
          }
          if (changed) return void json(res, { ok: true, layerId: id, raster: layer.raster, ...extraProps })
          return void json(res, { ok: true, layerId: id })
        }
        if (layer.mode === 'tile3d' && layer.tile3d) {
          const zOff = Number(data.zOffset)
          const ptSz = Number(data.pointSize)
          const op = Number(data.opacity)
          layer.tile3d = {
            ...layer.tile3d,
            ...(Number.isFinite(zOff) ? { zOffset: Math.max(-5000, Math.min(5000, zOff)) } : {}),
            ...(Number.isFinite(ptSz) ? { pointSize: Math.max(0.5, Math.min(24, ptSz)) } : {}),
            ...(Number.isFinite(op) ? { opacity: Math.max(0.05, Math.min(1, op)) } : {}),
          }
          if (changed) return void json(res, { ok: true, layerId: id, tile3d: layer.tile3d, ...extraProps })
          return void json(res, { ok: true, layerId: id, tile3d: layer.tile3d })
        }
        // 矢量层：selectable / showLegend / zoomRange / where / opacity 可更新
        if (changed) return void json(res, { ok: true, layerId: id, ...extraProps })
        return void jsonError(res, 400, '当前图层不支持该属性更新')
      }
      if (action === 'remove') {
        // 联动释放被移除图层引用的外部资源（DuckDB 内存表 DROP，否则右键删除会漏内存）。
        api.dropLayerResources(layer)
        if (id === 'dataset') {
          // 移除基础数据集层 = 清除当前数据集（含地图上的点/要素），result 层保留。
          state.dataset = null
          state.layers = state.layers.filter((l) => l.id !== 'dataset')
        } else {
          state.layers = state.layers.filter((l) => l.id !== id)
        }
        return void json(res, { ok: true, layerId: id, message: `已移除图层 ${id}` })
      }
      if (action === 'toggle' || action === 'set-visible') {
        const visible = action === 'toggle' ? !layer.visible : data.visible === true
        layer.visible = visible
        return void json(res, { ok: true, layerId: id, visible, message: `图层 ${id} ${visible ? '已显示' : '已隐藏'}` })
      }
      if (action === 'move') {
        // 调整叠放顺序：数组末尾 = 地图最上层。纯展示变更，不 bump rev、不重拉数据。
        const toIndex = typeof data.toIndex === 'number' ? data.toIndex : Number.NaN
        if (!Number.isFinite(toIndex)) return void jsonError(res, 400, 'move 需要 toIndex（数字）')
        state.layers = moveLayerTo(state.layers, id, toIndex)
        return void json(res, {
          ok: true,
          layerId: id,
          order: state.layers.map((l) => l.id),
          message: `图层 ${id} 已移动到从下往上第 ${state.layers.findIndex((l) => l.id === id) + 1} 层`,
        })
      }
      if (action === 'set-style') {
        // 地图样式纯展示变更：原地更新 visualStyle 与兼容字段（color/fillColor/pointStrokeWidth），不 bump rev。
        if (data.visualStyle === null) {
          delete layer.visualStyle
          return void json(res, { ok: true, layerId: id, visualStyle: null, message: `图层 ${id} 已重置为默认样式` })
        }
        const style = sanitizeVisualStyle(data.visualStyle, {
          strokeColor: layer.color,
          fillColor: layer.fillColor ?? layer.color,
          strokeWidth: layer.pointStrokeWidth,
          labelField: layer.visualStyle?.labelField,
        })
        if (!style) return void jsonError(res, 400, 'set-style 需要合法的 visualStyle 对象')
        layer.visualStyle = style
        layer.color = style.strokeColor
        layer.fillColor = style.fillColor
        layer.pointStrokeWidth = style.strokeWidth
        if (data.clearThematic === true && layer.thematic) {
          delete layer.thematic
        }
        return void json(res, { ok: true, layerId: id, visualStyle: style, message: `图层 ${id} 样式已更新` })
      }
      if (action === 'set-thematic') {
        // 分级色彩（单一符号 ↔ 分级色彩切换、切字段/方法/分类数/色带/反转色带/单级改色），纯展示变更，不 bump rev。
        if (data.thematic === null) {
          delete layer.thematic
          return void json(res, { ok: true, layerId: id, thematic: null, message: `图层 ${id} 已切换回单一符号` })
        }
        const field = typeof data.field === 'string' ? data.field.trim() : ''
        if (!field) return void jsonError(res, 400, '分级色彩需要指定数值字段 field')
        const rawMethod = typeof data.method === 'string' ? data.method : 'jenks'
        const method: ClassifyMethod =
          rawMethod === 'quantile' || rawMethod === 'equal' || rawMethod === 'jenks'
            ? rawMethod
            : 'jenks'
        const rawClasses = typeof data.classes === 'number' && Number.isFinite(data.classes)
          ? Math.max(2, Math.min(12, Math.round(data.classes)))
          : 5
        const ramp = typeof data.ramp === 'string' && data.ramp.trim() ? data.ramp.trim() : 'ylorrd'
        const reversed = data.reversed === true
        const customColors = Array.isArray(data.colors)
          ? data.colors.map((c) => normalizeHexColor(c, '')).filter((c) => c.length === 7)
          : undefined

        // 快捷路径：仅对当前已分好的某一级/所有级重改填充颜色，保留既有断点免重算 Jenks
        if (
          customColors
          && layer.thematic
          && layer.thematic.field === field
          && layer.thematic.method === method
          && layer.thematic.colors.length === customColors.length
        ) {
          layer.thematic = {
            ...layer.thematic,
            colors: customColors,
            ramp,
            ...(reversed ? { reversed: true } : { reversed: undefined }),
          }
          return void json(res, { ok: true, layerId: id, thematic: layer.thematic, message: `图层 ${id} 分级颜色已更新` })
        }

        const built = buildThematic(layer.geojson, {
          field,
          method,
          classes: rawClasses,
          ramp,
          reversed,
          ...(customColors && customColors.length > 0 ? { colors: customColors } : {}),
        })
        if (!built.ok) return void jsonError(res, 400, built.message)
        // 保留用户选中的连续色带 ID（即使传了 customColors，仍记录基线 ramp 以便 UI 回显）
        layer.thematic = { ...built.spec, ramp, ...(reversed ? { reversed: true } : {}) }
        return void json(res, {
          ok: true,
          layerId: id,
          thematic: layer.thematic,
          counts: built.counts,
          labels: built.labels,
          message: `图层 ${id} 已启用分级色彩`,
        })
      }
      if (action === 'set-chart') {
        // 叠加图表符号（饼形 / 条形），纯展示变更，不 bump rev。
        if (data.chartSymbol === null) {
          delete layer.chartSymbol
          return void json(res, { ok: true, layerId: id, chartSymbol: null, message: `图层 ${id} 已移除图表符号` })
        }
        const chart = sanitizeChartSymbol(data.chartSymbol)
        if (!chart) return void jsonError(res, 400, 'set-chart 需要合法的 chartSymbol 对象')
        layer.chartSymbol = chart
        return void json(res, { ok: true, layerId: id, chartSymbol: chart, message: `图层 ${id} 图表符号已更新` })
      }
      return void jsonError(res, 400, `未知操作 ${action}`)
    } catch (err) {
      return void jsonError(res, 400, err instanceof Error ? err.message : '请求体无效')
    }
  })()
}

export const handleImport: RouteHandler = (req, res, _url, _pathname, sessionId, state, api) => {
  // 导入文件为新图层（xlsx/xls/shp/zip/csv/geojson，base64 上报）：作为 import_<n> 加入，基础数据集保留。
  return void (async () => {
    try {
      const raw = await readBody(req, MAX_IMPORT_BODY)
      const data = JSON.parse(raw) as {
        name?: unknown; data?: unknown; sheet?: unknown; geometryMode?: unknown; mode?: unknown
      }
      const name = typeof data.name === 'string' && data.name ? data.name : 'import'
      const b64 = typeof data.data === 'string' ? data.data : ''
      if (!b64) return void jsonError(res, 400, '缺少文件内容 data')
      const buf = Buffer.from(b64, 'base64')
      if (buf.byteLength > MAX_IMPORT_BYTES) return void jsonError(res, 400, '文件超过 32MB 上限')
      const cleanName = name.replace(/[\\/:*?"<>|]/g, '_')
      const amapKey = api.effectiveAmap().key

      // RustGIS 工程文件（.rgis / .rgisx / .rgispkg）或内含 .rgis 的工程压缩包（.zip）：还原多图层、样式与叠加服务
      if (isRgisFileName(cleanName) || (/\.zip$/i.test(cleanName) && isRgisZipBuffer(buf))) {
        const importMode: RgisImportMode = data.mode === 'merge' ? 'merge' : 'replace'
        const parsed = await parseRgisProject(buf, { amapKey })
        // 若工程来自其它会话，准备好「引用原会话」文本，由客户端填入输入框（不自动发送）。
        state.referencePrompt = buildSessionReferencePrompt(
          parsed.dsh,
          sessionId,
          api.seqs.referenceSeq + 1,
        )
        if (state.referencePrompt) api.seqs.referenceSeq += 1
        const applied = await applyRgisProjectToState(parsed, state, sessionId, importMode, {
          seqs: api.seqs,
          dropLayerResources: api.dropLayerResources,
          servicesFile: api.servicesFile,
          bumpActivateGis: api.bumpActivateGis,
          ingestBig: ingestBigGeojson,
        })
        return void json(res, { ok: true, kind: 'project', ...applied, referencePrompt: state.referencePrompt })
      }

      const ext = cleanName.toLowerCase().match(/\.(zip|shp|csv|xlsx|xls|geojson|json)$/)?.[1] ?? null
      const geometryMode: AutoGeometryMode =
        data.geometryMode === 'point' || data.geometryMode === 'polygon' ? data.geometryMode : 'auto'
      const sheetOpt = typeof data.sheet === 'string' || typeof data.sheet === 'number' ? data.sheet : undefined

      let geojson: GeoJson
      let note = ''
      let sheetSuffix = ''
      let suggestedMode: 'trips' | undefined
      if (ext === 'zip' || ext === 'shp') {
        geojson = await parseShapefileBuffer(buf, ext)
      } else if (ext === 'xlsx' || ext === 'xls') {
        const xl = await loadXlsxBuffer(buf, { amapKey, sheet: sheetOpt, geometryMode })
        geojson = xl.geojson
        note = xl.note
        if (xl.sheets.length > 1) sheetSuffix = `-${xl.sheetName}`
      } else if (ext === 'csv') {
        const csvRes = await loadCsvTextAsync(buf.toString('utf8'), { amapKey, geometryMode })
        geojson = csvRes.geojson
        note = csvRes.note
      } else {
        const parsedJson = JSON.parse(stripBom(buf.toString('utf8'))) as unknown
        const tripsFc = tryParseDeckTripsJson(parsedJson)
        if (tripsFc) {
          geojson = tripsFc
          suggestedMode = 'trips'
          note = 'Deck.gl Trips 轨迹数据'
        } else {
          geojson = normalizeFC(parsedJson as never) as unknown as GeoJson
        }
      }
      const baseName = (cleanName.replace(/\.(zip|shp|csv|xlsx|xls|geojson|json)$/i, '') || 'import') + sheetSuffix
      // >10 万（任何格式：xlsx/zip/shp/csv/geojson）统一灌 DuckDB → arrow + zoom 分级；失败回退纯 geojson。
      let big: IngestBigResult | null = null
      try { big = await ingestBigGeojson(geojson as unknown as FeatureCollection) } catch { big = null }
      const layer = makeResultLayer({
        id: `import_${++api.seqs.importSeq}`,
        name: baseName,
        geojson: big?.geojson ?? geojson,
        source: 'import',
        ...(suggestedMode ? { mode: suggestedMode } : {}),
        ...(big
          ? {
              duckTable: big.duckTable,
              duckGeom: big.duckGeom,
              totalCount: big.totalCount,
              families: big.families,
              fullBbox: big.fullBbox,
            }
          : {}),
      })
      state.layers = [...state.layers, layer]
      api.bumpActivateGis(sessionId)
      json(res, {
        ok: true,
        layerId: layer.id,
        name: layer.name,
        featureCount: layer.featureCount,
        bbox: layer.bbox,
        note,
        message: `导入 ${baseName} 完成：${layer.featureCount} 个要素${note ? `（${note}）` : ''}${big ? `（共 ${big.totalCount}，走 DuckDB arrow）` : ''}`,
      })
    } catch (err) {
      return void jsonError(res, 400, err instanceof Error ? err.message : '导入失败')
    }
  })()
}

/** 解析会话工作区下的相对/绝对文件路径（供对话内文件右键「用 GIS 窗口打开」或路径拖拽直读）。 */
async function resolveSessionFilePath(
  rawPath: string,
  sessionId: string | undefined,
  api: RouteApi,
): Promise<string> {
  const cleaned = decodeURIComponent(rawPath.trim().replace(/^file:\/\//i, '').replace(/^@/, ''))
  if (!cleaned) throw new Error('文件路径为空')
  if (isAbsolute(cleaned) || /^[a-zA-Z]:[\\/]/.test(cleaned)) {
    if (!existsSync(cleaned)) throw new Error(`文件不存在：${cleaned}`)
    return cleaned
  }
  // 尝试从 DSH 会话工作目录解析相对路径
  const workDir = await resolveSessionWorkDir(api.ctx, sessionId)
  if (workDir) {
    const candidate = resolvePath(workDir, cleaned)
    if (existsSync(candidate)) return candidate
  }
  const fromCwd = resolvePath(process.cwd(), cleaned)
  if (existsSync(fromCwd)) return fromCwd
  throw new Error(`找不到本地文件：${cleaned}`)
}

export const handleLoadLocal: RouteHandler = (req, res, _url, _pathname, sessionId, state, api) => {
  // 对话内文件直接按宿主机路径加载上图（免浏览器往返上传，支持 xlsx/csv/geojson/shp/zip/gpkg/kml/rgis/rgispkg）。
  return void (async () => {
    try {
      const raw = await readBody(req, 64 * 1024)
      const data = JSON.parse(raw) as { path?: unknown; sheet?: unknown; geometryMode?: unknown; mode?: unknown }
      const inputPath = typeof data.path === 'string' ? data.path.trim() : ''
      if (!inputPath) return void jsonError(res, 400, '缺少文件路径 path')
      const resolved = await resolveSessionFilePath(inputPath, sessionId, api)

      // RustGIS 工程文件（.rgis / .rgisx / .rgispkg）或内含 .rgis 的工程压缩包（.zip）：支持宿主机目录内相对路径流式图层
      const isZipProject = /\.zip$/i.test(resolved) && isRgisZipBuffer(await readFile(resolved))
      if (isRgisFileName(resolved) || isZipProject) {
        const importMode: RgisImportMode = data.mode === 'merge' ? 'merge' : 'replace'
        const buf = await readFile(resolved)
        const parsed = await parseRgisProject(buf, {
          baseDir: dirname(resolved),
          amapKey: api.effectiveAmap().key,
        })
        state.referencePrompt = buildSessionReferencePrompt(
          parsed.dsh,
          sessionId,
          api.seqs.referenceSeq + 1,
        )
        if (state.referencePrompt) api.seqs.referenceSeq += 1
        const applied = await applyRgisProjectToState(parsed, state, sessionId, importMode, {
          seqs: api.seqs,
          dropLayerResources: api.dropLayerResources,
          servicesFile: api.servicesFile,
          bumpActivateGis: api.bumpActivateGis,
          ingestBig: ingestBigGeojson,
        })
        return void json(res, { ok: true, kind: 'project', ...applied, referencePrompt: state.referencePrompt })
      }

      // 3D Tiles tileset.json：自动签发本地令牌静态目录并作为 Tile3DLayer 加载
      if (/\.json$/i.test(resolved)) {
        try {
          const headText = stripBom(await readFile(resolved, 'utf8'))
          const parsedJson = JSON.parse(headText) as unknown
          if (isTileset3DJson(parsedJson)) {
            const layer = await addTile3DLayerToState(
              api.ctx,
              state,
              sessionId,
              { provider: 'local', path: resolved },
              api.effectiveTile3D(),
            )
            api.bumpActivateGis(sessionId)
            return void json(res, {
              ok: true,
              layerId: layer.id,
              name: layer.name,
              featureCount: 0,
              bbox: null,
              message: `已加载 3D Tiles 图层：${layer.name}`,
            })
          }
        } catch {
          // 非 3D Tiles JSON，交由常规矢量解析
        }
      }

      const geometryMode: AutoGeometryMode =
        data.geometryMode === 'point' || data.geometryMode === 'polygon' ? data.geometryMode : 'auto'
      const sheetOpt = typeof data.sheet === 'string' || typeof data.sheet === 'number' ? data.sheet : undefined
      const ds = await loadDataset(resolved, {
        amapKey: api.effectiveAmap().key,
        sheet: sheetOpt,
        geometryMode,
      })
      const fc = normalizeFC(ds.geojson as never)
      let big: IngestBigResult | null = null
      try { big = await ingestBigGeojson(fc) } catch { big = null }
      const baseName = ds.name.replace(/\.(zip|shp|csv|xlsx|xls|geojson|json)$/i, '') || 'dataset'
      const layer = makeResultLayer({
        id: `import_${++api.seqs.importSeq}`,
        name: baseName,
        geojson: (big?.geojson ?? fc) as unknown as GeoJson,
        source: 'import',
        ...(ds.suggestedMode ? { mode: ds.suggestedMode } : {}),
        ...(big
          ? {
              duckTable: big.duckTable,
              duckGeom: big.duckGeom,
              totalCount: big.totalCount,
              families: big.families,
              fullBbox: big.fullBbox,
            }
          : {}),
      })
      state.layers = [...state.layers, layer]
      api.bumpActivateGis(sessionId)
      json(res, {
        ok: true,
        layerId: layer.id,
        name: layer.name,
        featureCount: layer.featureCount,
        bbox: layer.bbox,
        note: ds.note ?? '',
        message: `已上图 ${baseName}：${layer.featureCount} 个要素${ds.note ? `（${ds.note}）` : ''}`,
      })
    } catch (err) {
      return void jsonError(res, 400, err instanceof Error ? err.message : '加载本地文件失败')
    }
  })()
}

export const handleLayerMeta: RouteHandler = (_req, res, url, _pathname, _sessionId, state) => {
  const id = url.searchParams.get('id') ?? ''
  const layer = state.layers.find((l) => l.id === id)
  if (!layer) return void notFound(res, 'unknown gis layer')
  json(res, { ok: true, meta: inspectLayerMetadata(layer), clipboard: getLayerClipboardSummary() })
}

/**
 * POST /webgis/export-layer：单图层导出对话框后端（右键「导出要素...」）。
 * 支持 GeoJSON / CSV / Shapefile ZIP，可选仅导出选中要素，支持「导出到工作区」或「返回下载内容」。
 */
export const handleExportLayer: RouteHandler = (req, res, _url, _pathname, sessionId, state, api) => {
  return void (async () => {
    try {
      const raw = await readBody(req, 2 * 1024 * 1024)
      const data = JSON.parse(raw) as {
        id?: unknown
        format?: unknown
        fileName?: unknown
        onlySelected?: unknown
        rowIndices?: unknown
        destination?: unknown
        clientCwd?: unknown
      }
      const id = typeof data.id === 'string' ? data.id : ''
      const layer = state.layers.find((l) => l.id === id)
      if (!layer) return void jsonError(res, 404, `图层 ${id} 不存在`)
      if (layer.mode === 'tile3d' || layer.mode === 'raster') {
        return void jsonError(res, 400, '当前图层不支持要素导出')
      }

      const format = data.format === 'csv' || data.format === 'shp' ? data.format : 'geojson'
      const destination = data.destination === 'workspace' ? 'workspace' : 'download'
      const onlySelected = data.onlySelected === true
      const rawIndices = Array.isArray(data.rowIndices) ? data.rowIndices : []

      let fc: FeatureCollection = layer.geojson

      // 定义查询过滤：仅导出匹配 where 表达式的要素
      if (layer.where && layer.where.trim()) {
        try {
          const whereAst = parseWhereExpr(layer.where)
          const allFeats = layer.geojson.features ?? []
          fc = { type: 'FeatureCollection', features: allFeats.filter((f) => evaluateWhereExpr(whereAst, f.properties as Record<string, unknown> | null | undefined)) }
        } catch {
          // WHERE 解析失败：导出全集（与渲染路径一致的降级策略）
        }
      }

      if (onlySelected) {
        const idxSet = new Set<number>()
        for (const n of rawIndices) {
          const i = Number(n)
          if (Number.isInteger(i) && i >= 0) idxSet.add(i)
        }
        const filtered: Feature[] = []
        const allFeats = fc.features ?? []
        // onlySelected 的 rowIndices 指向原始 layer.geojson.features 数组下标；
        // 若定义查询已过滤，需要从原始数组按下标取出并二次校验是否仍在过滤集中。
        const origFeats = layer.geojson.features ?? []
        const inFiltered = new Set(fc.features)
        for (let i = 0; i < origFeats.length; i++) {
          if (idxSet.has(i) && inFiltered.has(origFeats[i]!)) {
            filtered.push(origFeats[i]!)
          }
        }
        if (filtered.length === 0) {
          return void jsonError(res, 400, '该图层当前没有可导出的选中要素')
        }
        fc = { type: 'FeatureCollection', features: filtered }
      }

      const ext = format === 'shp' ? 'zip' : format
      const baseName = sanitizeExportFileBase(
        typeof data.fileName === 'string' ? data.fileName : '',
        layer.name || 'layer',
      )
      const finalFileName = `${baseName}.${ext}`
      const payloadBuf: Buffer = format === 'geojson'
        ? Buffer.from(toGeoJSON(fc), 'utf8')
        : format === 'csv'
          ? Buffer.from(toCsv(fc), 'utf8')
          : Buffer.from(toShpZip(fc, baseName.replace(/[^\x20-\x7e]/g, '_') || 'layer'))

      if (destination === 'workspace') {
        const clientCwd = typeof data.clientCwd === 'string' ? data.clientCwd.trim() : undefined
        const workDir = await resolveSessionWorkDir(api.ctx, sessionId, clientCwd)
        if (!workDir) return void jsonError(res, 400, '未检测到当前会话工作区目录，请改用「下载到本地」')
        await mkdir(workDir, { recursive: true })
        const absPath = join(workDir, finalFileName)
        await writeFile(absPath, payloadBuf)
        return void json(res, {
          ok: true,
          destination: 'workspace',
          fileName: finalFileName,
          filePath: absPath,
          featureCount: fc.features.length,
          message: `已导出 ${fc.features.length} 个要素至 ${finalFileName}`,
        })
      }

      const mime = format === 'geojson'
        ? 'application/geo+json; charset=utf-8'
        : format === 'csv'
          ? 'text/csv; charset=utf-8'
          : 'application/zip'
      json(res, {
        ok: true,
        destination: 'download',
        fileName: finalFileName,
        mime,
        base64: payloadBuf.toString('base64'),
        featureCount: fc.features.length,
      })
    } catch (err) {
      jsonError(res, 400, err instanceof Error ? err.message : '导出图层失败')
    }
  })()
}

export const handleExport: RouteHandler = (_req, res, url, _pathname, _sessionId, state) => {
  // 导出图层：format=geojson|csv|shp，附件下载；shp 为 zip 包。
  const id = url.searchParams.get('id') ?? ''
  const format = url.searchParams.get('format') ?? 'geojson'
  const layer = state.layers.find((l) => l.id === id)
  if (!layer) return void notFound(res, 'unknown gis layer')
  if (format === 'geojson') {
    const fn = exportName(layer.name, 'geojson')
    download(res, toGeoJSON(layer.geojson), fn.ascii, fn.utf8enc, 'application/geo+json; charset=utf-8')
  } else if (format === 'csv') {
    const fn = exportName(layer.name, 'csv')
    download(res, toCsv(layer.geojson), fn.ascii, fn.utf8enc, 'text/csv; charset=utf-8')
  } else if (format === 'shp') {
    const fn = exportName(layer.name, 'zip')
    download(res, toShpZip(layer.geojson, fn.asciiBase), fn.ascii, fn.utf8enc, 'application/zip')
  } else {
    return void jsonError(res, 400, `未知导出格式 ${format}（geojson/csv/shp）`)
  }
}

/** 从请求体/查询参数解析可选的底图规格（经 buildRgisBasemapMeta 规范化并脱敏）。 */
function parseRequestBasemap(
  rawBasemap: unknown,
  rawBasemapId: unknown,
  baseTileUrl: string | undefined,
): RgisBasemapMeta | undefined {
  if (rawBasemap && typeof rawBasemap === 'object' && !Array.isArray(rawBasemap)) {
    const o = rawBasemap as Record<string, unknown>
    const id = typeof o.id === 'string' ? o.id.trim() : ''
    if (id) {
      const tileSizeRaw = Number(o.tileSize)
      return buildRgisBasemapMeta({
        id,
        ...(typeof o.name === 'string' && o.name.trim() ? { name: o.name.trim() } : {}),
        ...(o.kind === 'raster' || o.kind === 'style' ? { kind: o.kind } : {}),
        ...(typeof o.url === 'string' && o.url.trim() ? { url: o.url.trim() } : {}),
        ...(typeof o.labelUrl === 'string' && o.labelUrl.trim() ? { labelUrl: o.labelUrl.trim() } : {}),
        ...(o.crs === 'GCJ02' || o.crs === 'WGS84' ? { crs: o.crs } : {}),
        ...(Number.isInteger(tileSizeRaw) && tileSizeRaw >= 64 && tileSizeRaw <= 1024 ? { tileSize: tileSizeRaw } : {}),
      }, baseTileUrl)
    }
  }
  if (typeof rawBasemapId === 'string' && rawBasemapId.trim()) {
    return buildRgisBasemapMeta({ id: rawBasemapId.trim() }, baseTileUrl)
  }
  return undefined
}

export const handleProjectExport: RouteHandler = (req, res, url, _pathname, sessionId, state, api) => {
  // 导出工程：format=auto（默认，>10 万行未物化 DuckDB 大图层自动打包 .rgispkg，否则 .rgis）| rgis | rgispkg | zip（含 data/ 全图层数据与 .rgis 的便携压缩包）。
  return void (async () => {
    try {
      const rawFmt = url.searchParams.get('format') ?? 'auto'
      const format: 'auto' | 'rgis' | 'rgispkg' | 'zip' =
        rawFmt === 'rgis' || rawFmt === 'rgispkg' || rawFmt === 'zip' ? rawFmt : 'auto'
      const rawName = (url.searchParams.get('name') ?? '').trim() || 'DuckMap-Project'
      const lng = Number(url.searchParams.get('lng'))
      const lat = Number(url.searchParams.get('lat'))
      const zoom = Number(url.searchParams.get('zoom'))
      const viewport = Number.isFinite(lng) && Number.isFinite(lat)
        ? { lng, lat, ...(Number.isFinite(zoom) ? { zoom } : {}) }
        : null
      const baseTileUrl = api.baseTileUrl ?? api.config.baseTileUrl
      const basemapId = url.searchParams.get('basemapId')?.trim()
      const reqBasemap = parseRequestBasemap(undefined, basemapId, baseTileUrl)
      const clientCwd = url.searchParams.get('clientCwd')?.trim() || headerString(req, 'x-webgis-cwd')?.trim()
      const services = await readServices(api.servicesFile).catch(() => [])
      const workDir = format === 'zip' ? await resolveSessionWorkDir(api.ctx, sessionId, clientCwd) : undefined
      // 会话标题（用于工程元数据/导入时的引用提示）；取不到就留空，回退 session id。
      const sessionName = await readSessionTitleSafe(api.ctx, sessionId)
      const out = await serializeRgisProject(state, {
        session: sessionId ? { id: sessionId, name: sessionName } : undefined,
        projectName: rawName,
        format,
        workDir,
        viewport,
        overlayServices: services,
        basemap: reqBasemap ?? state.basemap,
        baseTileUrl,
      })
      if ((out.format === 'rgispkg' || out.format === 'zip') && out.pkgBytes) {
        const fn = exportName(out.projectName, out.format)
        download(res, out.pkgBytes, fn.ascii, fn.utf8enc, 'application/zip')
      } else {
        const fn = exportName(out.projectName, 'rgis')
        download(res, out.rgisJson, fn.ascii, fn.utf8enc, 'application/json; charset=utf-8')
      }
    } catch (err) {
      jsonError(res, 500, err instanceof Error ? err.message : '导出工程失败')
    }
  })()
}

export const handleProjectSave: RouteHandler = (req, res, _url, _pathname, sessionId, state, api) => {
  // 一键保存工程到当前会话用户工作区目录：在工作区下生成 <项目名>_duckmap/{<项目名>.rgis, data/*.geojson}。
  return void (async () => {
    try {
      const raw = await readBody(req, 64 * 1024)
      const data = JSON.parse(raw || '{}') as {
        name?: unknown
        lng?: unknown
        lat?: unknown
        zoom?: unknown
        basemap?: unknown
        basemapId?: unknown
        clientCwd?: unknown
      }
      const rawName = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : 'DuckMap项目'
      const lng = typeof data.lng === 'number' ? data.lng : Number.NaN
      const lat = typeof data.lat === 'number' ? data.lat : Number.NaN
      const zoom = typeof data.zoom === 'number' ? data.zoom : Number.NaN
      const viewport = Number.isFinite(lng) && Number.isFinite(lat)
        ? { lng, lat, ...(Number.isFinite(zoom) ? { zoom } : {}) }
        : null
      const clientCwd = (typeof data.clientCwd === 'string' && data.clientCwd.trim() ? data.clientCwd.trim() : undefined)
        ?? headerString(req, 'x-webgis-cwd')?.trim()
      const resolved = await resolveSessionWorkDirDetailed(api.ctx, sessionId, clientCwd)
      if (!resolved) {
        return void jsonError(
          res,
          400,
          '未检测到当前会话绑定的本地工作区目录，请先在 DSH 左侧点击「添加工作区」后再保存',
        )
      }
      const baseTileUrl = api.baseTileUrl ?? api.config.baseTileUrl
      const reqBasemap = parseRequestBasemap(data.basemap, data.basemapId, baseTileUrl)
      const services = await readServices(api.servicesFile).catch(() => [])
      const sessionName = await readSessionTitleSafe(api.ctx, sessionId)
      const saved = await saveRgisProjectToWorkspace(state, resolved.dir, {
        session: sessionId ? { id: sessionId, name: sessionName } : undefined,
        projectName: rawName,
        viewport,
        overlayServices: services,
        basemap: reqBasemap ?? state.basemap,
        baseTileUrl,
      })
      api.ctx.logger?.info?.(
        `[webgis] project-save: session=${sessionId ?? 'anon'} workDir=${resolved.dir} workDirSource=${resolved.source} projectDir=${saved.projectDir} rgis=${saved.rgisPath} dataDir=${saved.dataDir} layers=${saved.layerCount}`,
      )
      json(res, { ok: true, workDir: resolved.dir, workDirSource: resolved.source, ...saved })
    } catch (err) {
      const msg = err instanceof Error ? err.message : '保存到工作目录失败'
      api.ctx.logger?.warn?.(`[webgis] project-save failed: session=${sessionId ?? 'anon'} error=${msg}`)
      jsonError(res, 500, msg)
    }
  })()
}
