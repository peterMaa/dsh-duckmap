/**
 * dash 懒 chunk 入口（停靠面板渲染看板 / 看板卡片网格 / 离线 HTML 导出）。
 * 只依赖 react / react/jsx-runtime 与纯 studio-docs 模块，不携带编辑器运行时。
 * Lazy `dash` chunk entry (dock dashboard pane / dashboard cards / offline HTML export).
 * Only requires react + pure studio-docs modules; carries no editor runtime.
 */
import { registerChunk } from '../chunk-loader.js'
import { DashPane } from '../dash/DashPane.js'
import { DashCardsView } from '../dash/DashCardsView.js'
import { renderDashboardHtml } from '../dash/dashboard-html.js'
import { ChartFigure } from '../dash/ChartFigure.js'

const dashApi = { DashPane, DashCardsView, renderDashboardHtml, ChartFigure }
registerChunk('dash', dashApi)
export { DashPane, DashCardsView, renderDashboardHtml, ChartFigure }
export default dashApi
