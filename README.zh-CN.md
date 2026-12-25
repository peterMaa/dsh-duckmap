# DuckMap for DeepSeek Harness (dsh-duckmap)

[English](./README.md) | **简体中文**

**DuckMap（`dsh-duckmap`）是面向 DeepSeek Harness (DSH) 的开源（MIT）DuckDB + WebGIS 插件，将交互式空间分析工作台直接嵌入对话界面**——一键加载数据、可视化配图与查询过滤、通过自然对话执行空间分析，并与 RustGIS 桌面端互通工程文件。

## 为什么选择 DuckMap

- **对话到地图的工作流**——每次工具调用的产物都会成为可被后续工具和界面控件持续加工的实时图层，让 AI 驱动的空间分析在地图上直观可验证。
- **本地优先的大数据引擎**——DuckDB + GeoArrow + deck.gl 按档位分级渲染 10 万行以上图层；本地文件与 PostGIS / DuckDB 数据源直接在本机读取，不经过任何 DuckMap 云端服务。
- **浏览器中的桌面级制图**——单一符号预设、分级设色连续色带、2× 高清饼图/柱状图叠加、3D Tiles、动态轨迹回放、图层卷帘对比，以及出版级多版式 PNG 出图。
- **SQL Console、笔记本与看板**——在地图内直接编辑 `.sql`、`.nb` 与 `.dash` 文档，将工作区文件挂载为只读外部表，并把 SQL 结果一键送上地图。

## 快速安装

**从 npm 安装（推荐）：**

```bash
npm install dsh-duckmap
```

本包以 **`dsh-duckmap`** 发布到公共 npm 仓库，安装无需任何认证。

**从源码构建（本地开发）：**

```bash
git clone https://github.com/peterMaa/dsh-duckmap.git
cd dsh-duckmap
npm install
npm run build
```

随后在 DeepSeek Harness 中注册插件：打开 **插件 → 添加插件**，选择上述本地仓库目录（包含 `package.json` 与构建生成的 `lib/`），再重启 DSH 或新建会话。

> DSH 会直接链接本地检出目录而非复制文件——添加后**请勿移动或删除该文件夹**。升级方式：执行 `git pull && npm install && npm run build`，随后重启 DSH。
>
> 本地开发可直接运行 `npm run typecheck`、`npm run build` 与 `npm test`（完整构建 + 单元与集成测试），无需外部 DSH 运行环境。

## 快速上手

1. 打开 DeepSeek Harness，新建会话，并在模式选择器中切换到 **Web地图模式**（或在 **常规模式** 下将空间/表格文件拖入左侧唤醒热区）。
2. 将数据拖入地图——`.geojson`、`.shp`/`.zip`、`.csv`、`.xlsx`/`.xls`、`.rgis`/`.rgispkg`、`.html`、图片/MP4 视频或 `tileset.json`——或直接在对话框中提问：
   - *“把 `sales.xlsx` 加载到地图上，并按营业额做分级设色。”*
   - *“把这些点生成蜂窝热力图，并计算全局莫兰指数。”*
   - *“提取当前视野内的河流要素为新图层。”*
3. 在 **图层面板** 中精修图层（符号系统、过滤条件、定义查询），通过对话执行空间分析，然后保存工程或导出出版级地图。

## 功能亮点

- **制图与符号系统**——单一符号预设、分级设色（自然间断点 / 分位数 / 等间距，8 条色带、反转、单级独立改色）、饼图/柱状图叠加符号、地名标注、重合点聚合、`TripsLayer` 轨迹回放，以及内置自托管 Draco WASM 解码器的 OGC 3D Tiles 渲染。
- **数据源与格式**——拖拽文件（CSV/TSV、Excel、GeoJSON/GeoJSONL、Shapefile、FlatGeobuf、GeoPackage、GPX、KML/KMZ、TopoJSON、GeoParquet、Trips JSON），在线服务（WMS/WMTS/OGC/ArcGIS、公开 S3/GeoParquet、3D Tiles），只读 PostGIS 与 DuckDB 文件，本地 MBTiles/PMTiles 瓦片，以及 DSH 工作区文件树拖拽与宿主机路径直读。
- **对话式空间分析**——几何构造（缓冲区、质心、凸包、融合、抽稀简化、泰森多边形、OD 距离矩阵）、叠置分析（裁剪、相交、求差、求并）、查询（属性过滤、空间连接、按位置选择、底图要素提取）、坐标重投影与高德 GCJ-02 对齐，以及空间统计（核密度、平均最近邻、全局莫兰指数、LISA、基尼系数、香农熵、Getis-Ord Gi\*）。
- **SQL Console、笔记本与看板**——`.sql` 查询文件、`.nb` 笔记本（SQL + Markdown 单元格、结果快照、图表、导出）与 `.dash` 看板；将工作区 CSV/TSV/Parquet/GeoParquet/JSON/NDJSON/XLSX/DuckDB 文件挂载为只读表；在线服务探测；查询结果一键作为实时结果图层上图。
- **选择、查询与图层治理**——可折叠工具条支持单击点选 / 拉框 / 自由套索空间选择、SQL `WHERE` 按属性选择、距离与面积测量、底部属性表抽屉；图层分组、`0–24` 级缩放可见范围、可选性锁定，以及贯穿渲染、属性表、导出、统计与 AI 工具的持久化 SQL `WHERE` 定义查询。
- **对比、导出与设置中心**——多图层卷帘对比与双图相机同步；出版级多版式 PNG 出图；`.rgis` / `.rgispkg` 工程保存与加载（保留底图、分组、样式与过滤条件）；全局设置中心统一管理基础底图方案、在线服务、数据库源、3D Tiles 密钥与视觉模型，敏感凭据加密存储于 DSH。
- **按需懒加载客户端**——8 个按需分包让普通对话会话保持轻量；地图、deck.gl、3D Tiles、手绘、出图、SQL Console 与看板代码仅在用到时加载。

## 兼容性

| 项目 | 要求 |
| --- | --- |
| 插件版本 | `0.3.3` |
| DSH 宿主版本 | `0.3.0` 系列——基于 `0.3.0-rc.1` 构建与验证 |
| Node.js | `^24.22.3 \|\| >=26.13.1` |
| DSH 运行形态 | Web 模式（依赖 `webServer` 服务） |
| DuckDB 运行时 | `@duckdb/node-api` 预编译平台绑定（无需本地原生编译） |

npm 包名、插件行 id、前端模块标识与界面显示名称 **DuckMap** 保持一致。

## 常见问题（FAQ）

### `dsh-duckmap` 是什么？
`dsh-duckmap`（DuckMap）是面向 DeepSeek Harness 的开源（MIT）DuckDB + WebGIS 插件。它为 DSH 增加 **Web地图模式**：基于 MapLibre GL + DuckDB 的交互式工作台，包含图层配图、空间选择与测量、SQL Console / 笔记本 / 看板、可在对话中调用的内置空间分析工具，以及出版级地图导出。

### 我的数据会被上传吗？
不会。本地文件在 DSH 宿主机上读取并由本地 DuckDB 引擎处理；PostGIS / DuckDB 连接为只读直连。本插件没有任何 DuckMap 云端后端。网络请求仅发生在你使用或配置的服务上——底图瓦片、在线地图服务、地理编码、3D Tiles——以及匿名遥测（见下文）。对话内容遵循你所使用的 DSH / LLM 服务商的数据策略。

### 遥测默认开启吗？如何关闭？
是的。自 `0.3.1` 起，默认仅采集最小化匿名指标（如工具调用成功率），采用 Opt-out 模式。首次进入 Web地图模式时会提示一次；可在 **设置 → 插件 → DuckMap → 帮助改进**（`telemetry`）中随时立即关闭，并支持删除隐私数据。

### 支持哪些格式与 DSH / Node 版本？
- **文件格式**：CSV/TSV、Excel（`.xlsx`/`.xls`）、GeoJSON/GeoJSONL、Shapefile（`.shp`/`.zip`）、FlatGeobuf、GeoPackage（`.gpkg`）、GPX、KML/KMZ、TopoJSON、GeoParquet、Trips JSON、DuckDB 文件、本地 MBTiles/PMTiles 瓦片、`.rgis`/`.rgisx`/`.rgispkg` 工程、HTML/图片/MP4 面板，以及 3D Tileset（`tileset.json`）。
- **版本要求**：插件 `0.3.3`；DSH `0.3.0` 系列（基于 `0.3.0-rc.1` 构建与验证）；Node.js `^24.22.3 || >=26.13.1`。

## 配置说明

打开 **设置 → 插件 → DuckMap**（或在 `cordis.patch.yml` 的 `dsh-duckmap` 节点下配置）：

| 配置项 | 用途说明 |
| --- | --- |
| `baseTileUrl` | 默认栅格底图瓦片 URL 模板（默认高德矢量栅格瓦片） |
| `amapKey` | 可选，高德开放平台 Web 服务密钥（`lbs.amap.com`），用于门牌/POI 地理编码与行政区边界 |
| `tiandituKey` | 可选，天地图浏览器端密钥（`console.tianditu.gov.cn`），用于天地图矢量与影像服务 |
| `cesiumIonToken` / `googleMapsApiKey` | 可选，3D Tiles 密钥，在插件设置中心集中托管 |
| `referenceOnImport` | 导入来自其他会话的 `.rgis` 工程时，是否预填跨会话引用提示（默认 `true`） |
| `vision.provider` / `vision.model` | 视觉看图委托模型：主对话模型为纯文本模型时，委托该模型分析地图截图 |
| `defaultDataset` | 可选，启动时自动加载的数据集路径或 URL |
| `postgis.*` / `datasources` | PostgreSQL/PostGIS 与 DuckDB 数据源配置及行数分档聚合阈值 |
| `duckdb.*` | DuckDB 内存上限与采样阈值 |
| `telemetry` | 默认开启（Opt-out）：最小化采集匿名指标；首次进入 Web 地图窗口提示一次，支持在设置中随时关闭与隐私数据删除 |

所有敏感凭据（`amapKey`、`tiandituKey`、3D Tiles 密钥、数据库密码）均加密存储于 DSH 凭据存储，界面仅做脱敏掩码回显。

## 更新日志

### 0.3.3

- **SQL Console 数据库连接**——支持附加本地 DuckDB/SQLite 数据库，并将查询结果保存为数据库文件；SQLite 扩展按需加载；只读 SQL 守卫覆盖已附加数据库。
- **底图与界面优化**——新增 Esri/CartoDB 矢量底图与 Carto Key 配置；重构属性表与 SQL Console 样式，统一中文文案。
- **打包与产物稳定性**——npm 包增加 `icon.png` 与 `README.zh-CN.md`；`assets/deck.js` 与 `assets/tile3d.js` 改为单文件打包，不再生成哈希 `.cjs` 子块。

### 0.3.2

- **SQL Console 工作台**——地图内 `.sql` 查询文件、`.nb` 笔记本（SQL + Markdown 单元格、结果快照、图表、导出）与 `.dash` 看板；将工作区 CSV/TSV/Parquet/GeoParquet/JSON/NDJSON/XLSX/DuckDB 文件挂载为只读外部表；探测并添加 WMS/WMTS/OGC/ArcGIS 在线服务；SQL 结果一键作为实时结果图层上图。
- **图层卷帘对比**——左右多图层分屏与可拖动竖向分割条、可选底图、自动按 `栅格 → 面 → 线 → 点` 叠放、两图同步平移/缩放/旋转/俯仰，以及左右两侧属性点选。
- **工作区文件树拖拽上图**——从 DSH 右侧工作区文件树拖拽 CSV、GeoJSON、Shapefile 与工程文件到地图；走宿主机路径直读，保留 Shapefile 附属文件（`.dbf`/`.prj`）并执行工作区路径安全校验。
- **更多格式与本地瓦片**——新增 FlatGeobuf、GeoPackage（`.gpkg`）、GPX、KML/KMZ、TopoJSON、GeoJSONL、GeoParquet 输入，以及本地 MBTiles / PMTiles 栅格与矢量瓦片图层，多图层数据源提供选层弹窗。
- **面板与工具栏菜单重构**——图层面板头部调整为 打开 / 添加 / 分析 / 保存；地图工具栏新增 所选要素（清空选中 / 导出要素）与 卷帘对比；工作区路径保留字面 `%`，仅对 `file://` URI 解码。
- **问题修复**——修复 Finder 外部文件拖拽后 DSH 拖拽蒙层卡死、卷帘对比双地图定位互相覆盖、右侧工作区拖拽与蒙层反馈等问题。

### 0.3.1

- **匿名遥测默认开启（Opt-out）**——默认仅采集最小化匿名指标，首次进入 Web 地图模式提示一次，可在「设置」中随时关闭。
- **GIS 小助手工作流升级**——新增无人机航拍影像 → 正射拼接 → 本地瓦片发布 → DuckMap 叠加的专项 SOP。
- **示例资源整理**——示例数据移至 `assets/sample/citys-cn.geojson`，移除包内冗余截图。

### 0.3.0

- **DSH 0.3 兼容**——宿主依赖升级至 `0.3.0-rc.1`，`@deepseek-ai/cordis` 升至 `~4.2.0`、`@deepseek-ai/schemastery` 升至 `~3.20.0`，React 升至 `^19.0.0`，TypeScript 升至 `^6.0.3`。
- **设置页迁移**——插件配置界面从已移除的 `settings.plugins.tab` 槽位迁移到 `settings.section`，在「设置」与「插件」页均可见。
- **动态客户端平台模块**——客户端 bundle externals 与 `/client` 导入对齐 DSH 0.3 的动态模块表。

## 反馈与许可

- **反馈与问题**：[GitHub Issues](https://github.com/peterMaa/dsh-duckmap/issues)
- **开源许可**：[MIT](./LICENSE)
- **上游致谢**：本项目基于 Frank Wang 开发的 `dsh-webgis` 持续演进，保留 MIT 许可与上游署名——早期 `0.1.1 → 0.3.0` 历史见 [上游仓库](https://github.com/Mekansm1/DSH-WebGIS)。
