/**
 * dsh-duckmap GIS 工具层 · 信息类域：layer_info / feature_summary。注册逻辑与工具行为
 * 与拆分前 geo-tools.ts 完全一致，仅把 sess/schema/文案等共享件来源从大闭包改为 runtime 参数 rt。
 *
 * dsh-duckmap GIS tool layer · metadata & summary domain: layer_info / feature_summary.
 * Registration logic and behavior match pre-split geo-tools.ts, using shared runtime parameter rt.
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { requireField } from './geo-processing.js'
import { minMax } from './geo-stats.js'
import { DEFAULT_LAYER_WHERE, parseWhereExpr, evaluateWhereExpr } from './where-expr.js'
import type { GeoToolRuntime } from './geo-tools-runtime.js'

export function registerInfoTools(ctx: Context, rt: GeoToolRuntime): void {
  const { sess, MODE_LABEL, LAYER_PARAM, text } = rt

  ctx.tools.register(defineTool({
    name: 'webgis_layer_info',
    description: '返回图层的完整元信息：id、名称、要素数、bbox、几何类型、可见性、来源、属性字段列表、定义查询、可选性、图例与可见范围。 / English: Return full metadata of a layer: id, name, feature count, bbox, geometry types, visibility, source, attribute fields, definition query (where), selectability, legend visibility, and zoom range.',
    parameters: { layer: LAYER_PARAM },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          layer: { type: 'json' },
          message: { type: 'string' },
        },
      },
      render: (_a, v) => text(JSON.stringify(v)),
    },
    execute(args, exec) {
      const { resolve } = sess(exec)
      const layer = resolve(args.layer)
      if (typeof layer === 'string') return Promise.resolve({ ok: false, message: layer })
      const fields = layer.mode === 'tile'
        ? [...new Set((layer.tile?.sublayers ?? []).flatMap((sl) => sl.fields ?? []))]
        : [...new Set(layer.geojson.features.flatMap((f) => Object.keys(f?.properties ?? {})))]
      const tile = layer.mode === 'tile' ? layer.tile : undefined
      const tileDesc = tile
        ? `${tile.provider === 'mbtiles' ? 'MBTiles' : 'PMTiles'} 离线${tile.tileKind === 'vector' ? '矢量' : '栅格'}瓦片`
          + `（z${tile.minzoom ?? 0}–z${tile.maxzoom ?? 22}，${tile.sublayers?.length ?? 0} 个子图层）`
        : ''
      return Promise.resolve({
        ok: true,
        layer: {
          id: layer.id,
          name: layer.name,
          // ⚠ 大图层上 featureCount 只是**上图抽样行数**，真数据行数在 totalCount；
          // 两个都给出，避免模型把 featureCount 当成"这层只有这么多要素"。
          // English: On large unmaterialized layers, featureCount is only the displayed sample count while totalCount is the true row count; return both so the model does not mistake sample size for total count.
          featureCount: layer.featureCount,
          totalCount: layer.totalCount ?? layer.featureCount,
          materialized: layer.materialized,
          bbox: layer.bbox,
          geometryTypes: layer.geometryTypes,
          visible: layer.visible,
          source: layer.source,
          mode: layer.mode,
          fields,
          ...(tile ? { tile } : {}),
          ...(layer.sourceGroup ? { sourceGroup: layer.sourceGroup } : {}),
          // 查询条件：图层元数据，缺省值 1=1 表示全选 / Definition query metadata; defaults to 1=1 (select all)
          where: layer.where ?? DEFAULT_LAYER_WHERE,
          ...(layer.selectable === false ? { selectable: false } : {}),
          ...(layer.showLegend === false ? { showLegend: false } : {}),
          ...(layer.zoomRange ? { zoomRange: layer.zoomRange } : {}),
          ...(layer.opacity != null ? { opacity: layer.opacity } : {}),
        } as unknown as JsonValue,
        message: tile
          ? `${layer.id}：瓦片图层（${tileDesc}），字段 ${fields.join(', ') || '无'}`
          : `${layer.id}：${layer.featureCount} 个要素，展示方式「${MODE_LABEL[layer.mode]}」，字段 ${fields.join(', ') || '无'}`
            + (layer.materialized === false
              ? `\n⚠ 本层共 ${layer.totalCount ?? '?'} 行，地图上只显示其中 ${layer.featureCount} 行的抽样；筛选和字段统计工具会自动使用完整数据，返回的显示数可能仍是抽样。`
              : '')
            + (layer.where ? `\n🔒 定义查询已启用：${layer.where}（渲染、属性表、导出与统计均仅含匹配要素）` : ''),
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'webgis_feature_summary',
    description: '对任意图层完整数据做单字段统计：count 非空数；sum/avg/min/max 数值统计；distinct 去重数；values 前 20 个去重值。自动选择全表或已物化数据，返回统计口径。无需统计体检。 / English: Compute single-field statistics on full layer data (count, sum, avg, min, max, distinct, or top 20 distinct values), automatically using the backing full table or materialized features without requiring webgis_stat_inspect.',
    parameters: {
      layer: LAYER_PARAM,
      field: { type: 'string', required: true, description: '属性字段名 / English: Attribute field name' },
      stat: {
        type: 'string',
        required: true,
        enum: ['count', 'sum', 'avg', 'min', 'max', 'distinct', 'values'],
        description: '统计方式 / English: Aggregation statistic type',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          layer: { type: 'string' },
          field: { type: 'string' },
          stat: { type: 'string' },
          value: { type: 'json' },
          scope: { type: 'string' },
          message: { type: 'string' },
        },
      },
      render: (_a, v) => text(JSON.stringify(v)),
    },
    timeoutMs: 60000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const { resolve } = sess(exec)
      const layer = resolve(args.layer)
      if (typeof layer === 'string') return Promise.resolve({ ok: false, message: layer })
      if (layer.materialized === false) {
        if (!rt.summarizeFullField) return { ok: false, message: '完整数据统计不可用，请重新加载；不能用抽样代替全量' }
        try {
          const value = await rt.summarizeFullField(layer, args.field, args.stat)
          return { ok: true, layer: layer.id, field: args.field, stat: args.stat, value, scope: 'full_table',
            message: `${layer.id}.${args.field} ${args.stat} = ${JSON.stringify(value)}（完整图层统计）` }
        } catch (err) { return { ok: false, message: err instanceof Error ? err.message : String(err) } }
      }
      const fieldErr = requireField(layer, args.field)
      if (fieldErr) return Promise.resolve({ ok: false, message: fieldErr })
      // 定义查询过滤：仅统计匹配 where 表达式的要素 / Definition query filter: only aggregate features matching the `where` expression
      let features = layer.geojson.features
      let scopeLabel = 'materialized'
      if (layer.where && layer.where.trim()) {
        try {
          const whereAst = parseWhereExpr(layer.where)
          features = features.filter((f) => evaluateWhereExpr(whereAst, f.properties as Record<string, unknown> | null | undefined))
          scopeLabel = 'materialized (定义查询已过滤)'
        } catch {
          // WHERE 解析失败：统计全集（与渲染路径一致的降级策略） / WHERE parse failure: fall back to full feature set (consistent with rendering fallback)
        }
      }
      const values = features.map((f) => f?.properties?.[args.field])
      const present = values.filter((v) => v != null && v !== '')
      let value: unknown
      switch (args.stat) {
        case 'count':
          value = present.length
          break
        case 'sum': {
          const nums = present.map(Number).filter((n) => Number.isFinite(n))
          value = nums.reduce((a, b) => a + b, 0)
          break
        }
        case 'avg': {
          const nums = present.map(Number).filter((n) => Number.isFinite(n))
          value = nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null
          break
        }
        case 'min': {
          const nums = present.map(Number).filter((n) => Number.isFinite(n))
          value = nums.length ? minMax(nums).min : null
          break
        }
        case 'max': {
          const nums = present.map(Number).filter((n) => Number.isFinite(n))
          value = nums.length ? minMax(nums).max : null
          break
        }
        case 'distinct':
          value = new Set(present.map((v) => String(v))).size
          break
        case 'values':
          value = [...new Set(present.map((v) => String(v)))].slice(0, 20)
          break
        default:
          return Promise.resolve({ ok: false, message: `未知统计方式 ${args.stat}` })
      }
      return Promise.resolve({
        ok: true,
        layer: layer.id,
        field: args.field,
        stat: args.stat,
        value: value as unknown as JsonValue,
        scope: scopeLabel,
        message: `${layer.id}.${args.field} ${args.stat} = ${JSON.stringify(value)}（${scopeLabel === 'materialized' ? '完整图层统计' : '定义查询过滤后统计'}）`,
      })
    },
  }))
}
