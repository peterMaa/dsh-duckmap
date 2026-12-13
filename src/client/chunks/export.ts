/**
 * export 懒 chunk 入口（打开出图 / 导出要素弹窗才 load）：ExportMapDialog + ExportFeaturesDialog。
 * registerChunk 与具名导出双通道（loader require 取回的是具名导出模块；自注册兜底）。
 * Lazy `export` chunk entry (loaded when opening map/feature export dialogs): ExportMapDialog + ExportFeaturesDialog.
 * Dual-channel via named export (for loader require) and registerChunk (self-registration fallback).
 */
import { registerChunk } from '../chunk-loader.js'
import { ExportMapDialog } from '../ExportMapDialog.js'
import { ExportFeaturesDialog } from '../ExportFeaturesDialog.js'

const exportApi = { ExportMapDialog, ExportFeaturesDialog }
registerChunk('export', exportApi)
export { ExportMapDialog, ExportFeaturesDialog }
export default exportApi
