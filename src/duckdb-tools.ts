/**
 * DuckDB 工具层入口（薄注册器 + 兼容再导出）。
 * DuckDB tool layer entry point (thin registrar + compatibility re-exports).
 *
 * 实现已拆分到 `src/duckdb/`：
 * Implementation has been split into `src/duckdb/`:
 *  - `./duckdb/types.js`            驱动/连接行类型、引擎配置、列与几何句柄（纯类型）
 *                                   Driver/connection row types, engine config, column & geometry handles (pure types)
 *  - `./duckdb/geometry.js`         几何/坐标列探测、几何表达式、Arrow 视口 WHERE、行→GeoJSON、值归一化
 *                                   Geometry/coordinate column detection, geometry expressions, Arrow viewport WHERE, row-to-GeoJSON, value normalization
 *  - `./duckdb/filters.js`          等值/bbox/半径/围栏筛选子句构造（纯函数）
 *                                   Equality/bbox/radius/polygon fence filter clause builders (pure functions)
 *  - `./duckdb/sampling.js`         几何族判定与多族分层抽样
 *                                   Geometry family detection and multi-family stratified sampling
 *  - `./duckdb/ingestion.js`        CSV/矢量/大 GeoJSON → DuckDB 内存表 + 上图抽样
 *                                   CSV/vector/large GeoJSON -> DuckDB in-memory table + map display sampling
 *  - `./duckdb/engine.js`           DuckDbEngine（连接/建表/查询/Arrow IPC/抽样）
 *                                   DuckDbEngine (connection/table creation/query/Arrow IPC/sampling)
 *  - `./duckdb/tools-shared.js`     工具的会话上下文（sess/pushResult）与公共件
 *                                   Tool session context (sess/pushResult) and shared utilities
 *  - `./duckdb/tools/*.ts`          各 webgis_* 工具的注册（load-dataset / filter / sql / spatial-*）
 *                                   Registration of `webgis_*` tools (load-dataset / filter / sql / spatial-*)
 *
 * 这里只做「建 engine → 建会话解析器 → 调用各工具注册」与对外再导出，
 * 保证既有 `import ... from './duckdb-tools.js'`（index.ts / routes-layers.ts / 单测）无需改动。
 * Only handles "create engine -> create session resolver -> invoke tool registrations" and public re-exports,
 * ensuring existing `import ... from './duckdb-tools.js'` (index.ts / routes-layers.ts / unit tests) require no changes.
 */
import type { Context } from '@deepseek-ai/cordis'
import { getDuckDb } from './duckdb.js'
import {
  makeSessionResolver, type DuckDbToolsOptions, type DuckToolDeps, type DuckToolsState,
} from './duckdb/tools-shared.js'
import { registerLoadDatasetTool } from './duckdb/tools/load-dataset.js'
import { registerListDatasetLayersTool } from './duckdb/tools/list-dataset-layers.js'
import { registerLayerFilterTools } from './duckdb/tools/filter.js'
import { registerSqlTools } from './duckdb/tools/sql.js'
import { registerSpatialFilterTool } from './duckdb/tools/spatial-filter.js'
import { registerSpatialAggregateTool } from './duckdb/tools/spatial-aggregate.js'

export type {
  DuckDbToolsOptions, DuckToolDeps, DuckToolsState,
  PushExtra, PushResult, SessionApi, SessionResolver,
} from './duckdb/tools-shared.js'
export { makeSessionResolver, appendTileLayerToState } from './duckdb/tools-shared.js'
export { geomFamiliesOf, geomFamiliesOfWkb } from './duckdb/sampling.js'
// 加载器与相关类型在 duckdb/ingestion.js；这里再导出，保持 index.ts / routes-layers.ts / 单测的既有导入路径不变。 / Loaders and related types live in duckdb/ingestion.js; re-exported here to preserve existing import paths in index.ts / routes-layers.ts / unit tests.
export { ingestBigGeojson, loadCsvSourceData, loadVectorSourceData, VECTOR_SOURCE_EXTS } from './duckdb/ingestion.js'
export type { CsvLayerData, IngestBigResult, VectorLayerData, VectorSourceDataOpts } from './duckdb/ingestion.js'

/**
 * 注册 DuckDB 工具族（webgis_load_dataset / filter_layer / layer_stats / sql_layer /
 * export_layer / spatial_filter / spatial_aggregate）。
 * Register the DuckDB tool suite (webgis_load_dataset / filter_layer / layer_stats / sql_layer /
 * export_layer / spatial_filter / spatial_aggregate).
 */
export function registerDuckDbTools(
  ctx: Context,
  stateFor: (sessionId: string | undefined) => DuckToolsState,
  opts: DuckDbToolsOptions = {},
): void {
  const engine = opts.engine ?? getDuckDb(opts.duckdb)
  const sess = makeSessionResolver(engine, stateFor, opts.onLayerPushed)
  const deps: DuckToolDeps = { ctx, engine, sess, getAmapKey: opts.getAmapKey, onLayerPushed: opts.onLayerPushed, multiLayerThreshold: opts.multiLayerThreshold }
  registerListDatasetLayersTool(ctx, deps)
  registerLoadDatasetTool(ctx, deps)
  registerLayerFilterTools(ctx, deps)
  registerSqlTools(ctx, deps)
  registerSpatialFilterTool(ctx, deps)
  registerSpatialAggregateTool(ctx, deps)
}
