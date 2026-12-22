/**
 * sqlstudio 懒 chunk 入口（打开 SQL Console 才加载）：CodeMirror 6 编辑器与工作台全部内联于此，不进入 shell。
 * Lazy `sqlstudio` chunk entry (loaded on opening SQL Console): CodeMirror 6 and the workbench are inlined here, never in the shell.
 * registerChunk 与具名导出双通道（loader require 取回具名导出模块；自注册兜底）。
 */
import { registerChunk } from '../chunk-loader.js'
import { SqlStudio } from '../sql-studio/SqlStudio.js'
import { JsonDocEditor } from '../sql-studio/JsonDocEditor.js'
import { getStudioRuntime } from '../sql-studio/runtime.js'
import {
  getSqlStudioUi,
  listSqlStudioUi,
  registerSqlStudioUi,
  registerSqlStudioUiComponent,
  sqlStudioUiRegistry,
} from '../sql-studio/ui-registry.js'

const sqlStudioApi = {
  SqlStudio,
  JsonDocEditor,
  getStudioRuntime,
  registerSqlStudioUi,
  registerSqlStudioUiComponent,
  getSqlStudioUi,
  listSqlStudioUi,
  sqlStudioUiRegistry,
}
registerChunk('sqlstudio', sqlStudioApi)
export { SqlStudio, JsonDocEditor, getStudioRuntime, registerSqlStudioUi, registerSqlStudioUiComponent, getSqlStudioUi, listSqlStudioUi, sqlStudioUiRegistry }
export default sqlStudioApi
