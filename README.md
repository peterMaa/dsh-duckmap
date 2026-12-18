# DuckMap

A DuckDB + WebGIS plugin for **DeepSeek Harness (DSH)** that embeds an interactive spatial analysis workspace directly inside the conversation: load data in one tap, inspect and style layers visually, run spatial compute through natural dialogue, and exchange projects seamlessly with **RustGIS**.

DuckMap is built around **one-tap mapping** — minimizing the distance between *"I have files, tables, or spatial databases"* and *"They are styled, filtered, analyzed, and publication-ready on an interactive map"*. Through **Interactive Analysis**, humans and AI agents collaborate to explore spatiotemporal patterns while making model outputs directly verifiable on the map.

- **Live layer pipeline**: every tool output becomes an interactive map layer that subsequent tools and UI controls can keep refining.
- **Smooth massive-data engine**: count first, render in tiers via DuckDB + GeoArrow + deck.gl, and materialize on demand.
- **Desktop-grade cartography in the browser**: 8 single-symbol presets, graduated choropleth ramps, HiDPI pie/bar chart overlays, coincident-point clustering, animated `TripsLayer` trajectories, and `Tile3DLayer` 3D scenes.
- **Full layer & query governance**: layer groups, cross-session copy/paste, per-layer `0–24` zoom visibility ranges, selectability locks, and persistent SQL `WHERE` definition queries shared across rendering, tables, exports, statistics, and AI tools.
- **Bidirectional RustGIS interoperability**: save one-click workspace bundles or `.rgis` / `.rgispkg` projects (preserving basemaps, groups, styles, and filters) and produce publication-ready multi-layout PNG map exports.

Author: Jason · Feedback: [myshow@outlook.com](mailto:myshow@outlook.com)

---

## Compatibility

| Item | Requirement |
| --- | --- |
| Plugin Version | `0.3.2` |
| DSH | `0.3.0` line — built and verified against `0.3.0-rc.1` |
| Node.js | `^24.22.3 || >=26.13.1` |
| DSH Surface | Web profile (`webServer` service) |
| DuckDB Runtime | `@duckdb/node-api` with prebuilt platform bindings (no native compile step) |

The npm package is published to the public npm registry as **`dsh-duckmap`**; the plugin row id, browser module ids, and display name **DuckMap** all use the same identity.

## What's New in 0.3.1

- **Telemetry defaults to on (opt-out).** Minimal anonymous metrics are collected by default, with a one-time notice on first entry to Web Map mode and an instant opt-out in Settings.
- **GIS Assistant workflow upgrade.** Adds the drone aerial imagery → orthomosaic → local tile publishing → DuckMap overlay SOP.
- **Assets cleanup.** Sample data moved to `assets/sample/citys-cn.geojson`; redundant screenshots removed from the package.

## What's New in 0.3.2

- **SQL Studio workbench.** A full in-map SQL workspace with `.sql` query files, `.nb` notebooks (SQL + Markdown cells, result grids/charts, snapshot & export), and `.dash` dashboards; mount workspace CSV / TSV / Parquet / GeoParquet / JSON / NDJSON / XLSX / DuckDB files as read-only external tables; add online WMS/WMTS/OGC/ArcGIS services; and send SQL results to the map as live result layers.
- **Layer Swipe Compare.** Pick any number of vector/raster layers for the left and right sides of a vertical swipe divider; configurable basemap visibility, automatic `raster → polygon → line → point` stacking, synchronized pan/zoom/rotate/pitch, and attribute picking on either side.
- **Workspace file drag-to-map.** Drag CSV, GeoJSON, Shapefile and project files directly from the DSH right-sidebar workspace tree onto the map; host-path loading keeps Shapefile sidecars (`.dbf` / `.prj`) and enforces workspace-only path validation.
- **More vector/tile formats & limits.** Added FlatGeobuf, GeoPackage (`.gpkg`), GPX, KML/KMZ, TopoJSON, GeoJSONL, GeoParquet input plus local MBTiles / PMTiles raster & vector tile layers, with multi-layer selection dialogs for multi-layer sources.
- **Refined panel & toolbar menus.** Layer-panel header now exposes **Open / Add / Analysis / Save** (Analysis: Spatial Analysis, SQL Studio; Save: Save Project, Export Map); the map toolbar gained a **Selected Features** tool (Clear Selection / Export Features) and **Swipe Compare**; workspace paths preserve literal `%` and decode only `file://` URIs.
- **Fixes.** Finder external file drags no longer leave DSH's drop overlay stuck after dropping onto the map; swipe-compare dual maps keep independent absolute positioning; right-side workspace tree drag and mask feedback were stabilized.

## What's New in 0.3.0

- **DSH 0.3 compatibility.** Harness dependencies now target `0.3.0-rc.1`, `@deepseek-ai/cordis` `~4.2.0`, `@deepseek-ai/schemastery` `~3.20.0`, React `^19.0.0`, and TypeScript `^6.0.3`.
- **Settings page migration.** The plugin configuration UI moved from the removed `settings.plugins.tab` slot to `settings.section`, so it appears both in Settings and on the Plugins page.
- **Dynamic client platform modules.** Client bundle externals and `/client` imports now match DSH 0.3's dynamic client module table.

---

## Installation

Install from a local checkout:

```bash
git clone https://github.com/peterMaa/dsh-duckmap.git
cd dsh-duckmap
npm install
npm run build
```

Then register it in DeepSeek Harness:

1. Open **Plugins** → **Add plugin** → select the checkout directory above (containing `package.json` and `lib/`).
2. Restart DSH or open a new session to load the plugin.
3. Start a conversation and choose **Web Map mode** in the mode picker, or toggle anytime between **Standard mode** and **Web Map mode** from the session header.

> DSH links the local checkout directory directly rather than copying it — **do not move or delete the folder** after adding it. To update: run `git pull && npm install && npm run build`, then restart DSH.
>
> When building against a different DSH release, align the `@deepseek-ai/dsh-*` versions in `devDependencies` before running `npm install`, while keeping `peerDependencies` (`^0.3.0-rc.1`) compatible with patch releases.

### Install from npm

```bash
npm install dsh-duckmap
```

> Releases are published to the public npm registry by the **Publish npm package** GitHub Actions workflow in this repository (manual dispatch via npm Trusted Publishing / GitHub OIDC; no `NPM_TOKEN` secret required). No authentication is needed to install.

---

## Quick Start

1. Open DeepSeek Harness and start a new conversation.
2. Switch to **Web Map mode** (or drag a spatial/tabular file onto the left wake zone while in **Standard mode**).
3. Drop `.geojson`, `.shp`/`.zip`, `.csv`, `.xlsx`/`.xls`, `.rgis`/`.rgispkg`, `.html`, image/MP4 media, or `tileset.json` onto the map — or ask in chat:
   - *"Load `sales.xlsx` onto the map and classify by revenue."*
   - *"Show these points as a hex heatmap and run Global Moran's I."*
   - *"Extract the rivers in the current map view as a layer."*

---

## Highlights

- **Conversational GIS + Built-in GIS Assistant Skill** — inspect, geocode, filter, analyze, style, and export spatial data via natural dialogue (`skills/gis-assistant`).
- **Global Resource Configuration Center** — manage **Basemap Schemes** (drag-and-drop combinations of 1–10 services), **Online Map Services** (AMap, Tianditu, Esri, Custom XYZ/WMS/WMTS), **Database Sources** (PostgreSQL/PostGIS & read-only DuckDB files with test-before-save validation), **3D Tiles Keys** (Cesium Ion & Google 3D Tiles), and **Vision Models** in one place.
- **One-Tap File, Service & Database Ingestion** — drag files from chat, Finder, or the DSH right-sidebar workspace file tree onto the map, or right-click files in chat (**Open in GIS Window**); connect directly to PostGIS/DuckDB geometry tables, public S3/GeoParquet URLs, WMS/WMTS/XYZ services, Deck.gl `TripsLayer` JSON, and 3D Tilesets; load local MBTiles/PMTiles and multi-format vector sources (`FGB`, `GPKG`, `GPX`, `KML/KMZ`, `TopoJSON`, `GeoJSONL`); auto-geocodes coordinate-free tables via offline administrative boundaries or optional AMap Web Service API.
- **SQL Studio Workbench** — built-in `.sql` / `.nb` notebook / `.dash` dashboard editors, workspace document tree, external table mounts (CSV / Parquet / GeoParquet / JSON / NDJSON / XLSX / DuckDB), online service probing, result grids/charts, and one-click result-to-map layers.
- **Layer Swipe Compare** — multi-layer left/right split comparison with a draggable divider, optional basemap, geometry-type stacking, synchronized camera, and attribute picking on both sides.
- **Interactive Symbology & Chart Overlays** — switch between **Single Symbol** (8 presets, borders, CJK/Latin labels, opacity, stroke width, custom colors), **Graduated Colors** (Jenks / Quantile / Equal Interval, 8 continuous ramps, reversal, per-class color overrides), and **HiDPI Pie / Bar Chart Overlays**.
- **Collapsible Selection, Attribute Query & Measurement Suite** — persistent left toolbar for pan, point/rectangle/lasso spatial selection, SQL `WHERE` attribute selection (new / add / remove / subset), distance & area measurement with vertex snapping, and a unified bottom attribute table drawer.
- **Split-Screen HTML & Multimedia Panes** — dock `.html` visual reports, images, or `.mp4` videos alongside the map (right or bottom dock, 1–3 visible sub-panes per page with instant pagination).
- **Publication-Ready Multi-Layout Map Export** — paper sizes, portrait/landscape orientation, DPI presets, Classic + 3 modern cartographic layouts, title & subtitle, locator inset map, legend, north arrow, scale bar, PNG download, or one-click **Send to Agent**.
- **Adaptive macOS-Inspired Theme & Layout** — follows DSH light/dark appearance and English/Chinese locale automatically, with pixel-aligned controls, fullscreen toggle, and responsive auto-collapse when panels narrow.

---

## Features

### 1. Layer Panel, Context Menu & Definition Queries

- **Top Action Bar**:
  - **Open**: **Map File** (`.rgis` / `.rgisx` / `.rgispkg`), **Web / Media** (HTML dashboards, images, MP4 videos), and **Clear Map** (with confirmation).
  - **Add**: **Data File** (`CSV`, `SHP/ZIP`, `GeoJSON`, `Excel`, `Trips JSON` and more), **Online Service** (`URL`, `WMS/WMTS/XYZ`, public `S3/GeoParquet`, `3D Tiles`), **Database Source** (browse schemas/tables and load geometry tables with optional SQL `WHERE` filter), **Graphic Layer** (interactive drawing via Terra Draw), and—separated at the end—**Load from Local Path**.
  - **Analysis**: **Spatial Analysis** (prefills a spatial-analysis prompt for the DuckMap agent) and **SQL Studio** (opens the DuckDB SQL workbench). A standalone SQL Studio header button is no longer shown.
  - **Save**: **Save Project** (one-click save to `<project>_duckmap/` in the active session workspace with `.rgis` + copied layer data, or Save As `.rgis` / `.rgispkg`) and **Export Map** (publication layout dialog).
- **Layer Groups & Smart Status Badges**: organize layers into collapsible single-level groups (move up/down, toggle visibility, rename, ungroup), auto-number duplicate layer names, display filtered feature counts, and show status indicators for **Unselectable**, **Filtered**, and **Out of Zoom Range**.
- **Layer Right-Click Context Menu**: **Zoom to Layer**, **Attribute Table** (opens the unified bottom drawer), **Symbology**, **Labels**, **Copy Layer** / **Paste Layer** (cross-session global clipboard), **Rename**, **Group**, **Export Features**, **Remove**, and **Properties**.
- **Layer Properties Dialog (`General` / `Data` / `Query`)**:
  - Edit layer name, visibility, **selectable** lock, **show in legend** toggle, vector opacity, and **`0–24` zoom visibility range**.
  - Inspect local file or database connection metadata, CRS, extent, and field schema.
  - Build persistent **SQL `WHERE` Definition Queries** with the visual `SqlWhereBuilder` — dynamically filtering map rendering, attribute tables, spatial/attribute selections, feature exports, spatial statistics, and AI tool operations (with on-demand database reload for PostGIS/DuckDB sources).

### 2. Symbology, 3D Tiles & Trajectory Visualization

- **Single Symbol**: 8 curated presets (*Simple Lines*, *Pastel Mosaic*, *Cyber Neon*, *Aurora Ice*, *Forest Earth*, *Warm Sunset*, *High Contrast*, *Royal Prism*), border & label toggles, S/M/L label sizing, live 60fps opacity/width sliders, and custom fill/stroke/label pickers.
- **Graduated Colors**: *Natural Breaks (Jenks)*, *Quantile*, and *Equal Interval* (`2–12` classes), 8 continuous color ramps (`YlOrRd`, `GnBu`, `YlGn`, `Purples`, `Blue-Yellow-Red`, `Greys`, `Turbo`, `Viridis`), ramp reversal, and per-class fill overrides.
- **Pie & Bar Chart Overlays**: multi-field series scaled by sum or fixed size, 4 label modes, rendered via 2× HiDPI Canvas2D into native MapLibre symbol layers.
- **Coincident Point Clustering**: automatic spider/badge handling and aggregation for overlapping point features.
- **Animated `TripsLayer` & `Tile3DLayer`**: native playback bar (play/pause, timeline scrubber, speed control, optional translucent full-path base trails) for timestamped trajectories, plus OGC 3D Tileset rendering with self-hosted Draco WASM decoding.

### 3. Selection, Attribute Table & Measurement Toolbar

- Collapsible left-side tool strip (defaults to collapsed icon; expands smoothly on click):
  - **Pan** (default navigation state).
  - **Spatial Selection**: single-click point pick, drag rectangle box selection, and freehand press-and-drag polygon lasso selection (`Shift` to add, `Ctrl/Cmd` to remove).
  - **Select by Attributes**: SQL `WHERE` builder with field pills, operators, whitelisted functions (`LOWER`, `UPPER`, `LENGTH`, `ABS`, `ROUND`, `TRIM`, `COALESCE`), unique sample values, and 4 set modes (*New*, *Add*, *Remove*, *Subset*).
  - **Measure**: interactive polyline distance and polygon perimeter/area measurement with vertex snapping.
  - **Selected Features**: submenu with **Clear Selection** (clears all highlighted selections and resets cursor mode to pan) and **Export Features** (batch export selected features across layers to workspace `.geojson` and auto-load onto the map).
  - **Swipe Compare**: opens the left/right multi-layer compare view with synchronized dual maps and draggable divider.
  - **Bottom Attribute Drawer**: unified tabbed table inspecting selected features or full layer attributes with row-click zoom/highlight.

### 4. Spatial Compute — Analysis by Dialogue

Ask natural questions in chat and the agent chains the built-in spatial toolset:

- **Construct** — buffer, centroid, convex hull, bounding box, dissolve, simplify, explode, smooth, regular grid, Voronoi polygons, OD matrix.
- **Overlay** — clip, intersect, difference, union.
- **Query** — attribute filter, spatial join, select by location, basemap vector extraction (rivers, roads, buildings, POIs from the active view).
- **Transform** — WGS-84 ↔ Web Mercator reprojection and automatic WGS-84 ↔ GCJ-02 alignment on AMap basemaps.
- **Spatial Statistics** — kernel density, average nearest neighbor (ANN), global Moran's I, local LISA clusters, Gini coefficient, Shannon entropy, Getis-Ord Gi\* hotspots.
- **Thematic & Deck Visualizations** — supercluster points, planar heatmap, hex bins, OD arcs, animated trips, 3D walls, radial lines, choropleth maps.
- **Attribute & Project Management** — bulk field calculation, add columns, sequence numbering, layer ordering, `.rgis` / `.rgispkg` import/export, and multi-layout PNG map composition (`webgis_export_map`).

### 5. Massive Data Engine

*Count first, render in tiers, materialize on demand:*

- **Local CSV / GeoJSON / SHP / Excel (>100k rows → DuckDB)**: ingested once into an in-memory DuckDB table; served via zoom-tiered, viewport-cropped **GeoArrow IPC** streams and rendered on the GPU with **deck.gl** (`GeoArrowScatterplotLayer` / `GeoArrowPathLayer` / `GeoArrowPolygonLayer` + self-hosted earcut worker).
- **PostgreSQL / PostGIS & Local DuckDB Files**: read-only connections with 30s statement timeouts, row-count tiering, spatial index detection, and automatic `ST_Transform` to `EPSG:4326`.

### 6. SQL Studio, Notebooks & Dashboards

- **Workspace documents** — `.sql` query files, `.nb` notebooks (SQL + Markdown cells, result snapshots, charts, run-all/stop, export to HTML/Markdown/IPynb), and `.dash` dashboards persisted in the session workspace with optimistic conflict checks and external-change notices.
- **External table mounts** — mount workspace CSV / TSV / Parquet / GeoParquet / JSON / NDJSON / JSONL / XLSX / DuckDB files as read-only tables/views; browse workspace files in a built-in picker with strict workspace/realpath bounds.
- **Catalog & online services** — layer tables + DuckDB tables/views catalog, plus WMS / WMTS / OGC Features / ArcGIS service probing, adding, removal and geometry loading.
- **SQL to map** — send query results or notebook cell results onto the map as live result layers, with SQL guardrails for file paths/functions.

### 7. Layer Swipe Compare & Workspace Drag

- **Swipe Compare** — select one or more vector/raster layers per side (deck/3D/offline tile layers are excluded in the P0 scope); render only selected layers with `raster → polygon → line → point` stacking, optional basemap, draggable vertical divider (keyboard `←/→/Home/End`), synchronized camera, attribute picking by side, and real-time sync of style/visibility/deletion changes.
- **Workspace tree drag** — drag supported spatial/tabular files from the DSH right-sidebar workspace tree onto the map or wake zone; host-path load avoids browser uploads and keeps Shapefile sidecars, with workspace-only realpath validation.
- **More formats & local tiles** — FlatGeobuf, GeoPackage, GPX, KML/KMZ, TopoJSON, GeoJSONL, GeoParquet, local MBTiles/PMTiles raster and vector tiles, with multi-layer selection for multi-layer sources.

---

## Configuration

Open **Settings → Plugins → DuckMap** (or configure `dsh-duckmap` in `cordis.patch.yml`):

| Key | Purpose |
| --- | --- |
| `baseTileUrl` | Default raster basemap URL template (defaults to AMap Vector tiles) |
| `amapKey` | Optional AMap Web Service Key (`lbs.amap.com`) for street/POI geocoding & administrative polygons |
| `tiandituKey` | Optional Tianditu browser key (`console.tianditu.gov.cn`) for Tianditu Vector & Imagery services |
| `cesiumIonToken` / `googleMapsApiKey` | Optional 3D Tiles credentials managed centrally in the plugin settings center |
| `referenceOnImport` | Prefill a cross-session reference prompt when importing a `.rgis` project from another session (default `true`) |
| `vision.provider` / `vision.model` | Vision model delegated to inspect map screenshots when the primary chat model is text-only |
| `defaultDataset` | Optional dataset path or URL loaded on startup |
| `postgis.*` / `datasources` | PostgreSQL/PostGIS and DuckDB data source profiles & row-count clustering thresholds |
| `duckdb.*` | DuckDB memory limit and sampling thresholds |
| `telemetry` | On by default (opt-out); minimally collects anonymous metrics such as tool-call success rates, shows a one-time notice on first Web Map entry, and supports instant opt-out and privacy deletion in settings |

Sensitive credentials (`amapKey`, `tiandituKey`, 3D Tiles tokens, database passwords) are stored encrypted in DSH's credential store and masked in the UI.

---

## Architecture & Lazy Loading

DuckMap uses a strict **8-bundle lazy-loading architecture** (`tsdown.config.ts`) so standard chat sessions incur minimal startup cost:

- `lib/client.js` — lightweight shell (mode toggle/selector, global resource settings card, chat file drag/context entry, i18n dictionary, telemetry bridge).
- `assets/gis.js` — loaded on demand when entering **Web Map mode** (MapLibre GL, `MapView`, `LayerPanel`, `StyleDrawer`, selection/query modals, bottom attribute drawer, chart symbol renderer).
- `assets/deck.js` — loaded only when a layer requires deck.gl GPU rendering (>100k GeoArrow layers or arc/trips/wall/radial layers).
- `assets/tile3d.js` — loaded only when rendering OGC 3D Tilesets (`Tile3DLayer` + self-hosted Draco WASM decoder).
- `assets/draw.js` — loaded only when opening the graphic drawing toolbar (Terra Draw).
- `assets/export.js` — loaded only when opening the map/feature export dialogs or triggered by `webgis_export_map`.
- `assets/sqlstudio.js` — loaded only when opening SQL Studio / notebook / SQL file editor (CodeMirror SQL, catalog, result grid, services, mounts).
- `assets/dash.js` — loaded only when opening the dashboard pane/editor (dashboard rendering and export).

---

## Development & Testing

```bash
npm install
npm run typecheck   # host + client strict TypeScript checks
npm run build       # tsc (host + client), 8 tsdown bundles, Draco/MapLibre/earcut asset copy
npm test            # full build + 850+ unit & integration tests
```

Run targeted test suites directly without an external DSH runtime:

```bash
node --test tests/where-expr.test.mjs tests/v031-refactor.test.mjs tests/layer-context-menu.test.mjs tests/coincident-cluster.test.mjs tests/rgis-project.test.mjs tests/export-layout.test.mjs
```

`lib/` and generated files under `assets/` are build artifacts. After rebuilding, restart DSH (or reload the window for client-only changes) to apply updates.

---

## Origin & Credit

Built upon **`dsh-webgis`** by **Frank Wang** (`cywanghn@gmail.com`), retaining the MIT license and upstream credit. See the [upstream repository](https://github.com/Mekansm1/DSH-WebGIS) for the original `0.1.1 → 0.3.0` history.

## License

MIT — see [LICENSE](LICENSE).

---

# DuckMap 中文版

面向 **DeepSeek Harness (DSH)** 的 DuckDB + WebGIS 空间智能插件，将交互式地图工作台直接嵌入对话界面：一键加载多源空间数据、可视化配图与查询过滤、通过自然对话执行空间计算，并与 **RustGIS** 桌面端无缝互操作。

本项目围绕 **一键成图** 持续演进——缩短从“手头有一批文件、表格或空间数据库”到“在地图上完成配图、筛选、空间分析与出版级导出”的距离；并通过 **人机协同交互分析**，让智能体与用户共同探索时空关联规律，同时让大模型的空间推理结果直观可见、可验证。

- **活图层流水线**：每次工具调用的产物都会成为可继续被后续工具和界面控件加工的实时图层。
- **大规模数据流畅渲染**：先计数、再按档位通过 DuckDB + GeoArrow + deck.gl 分级渲染，按需物化。
- **桌面级浏览器制图**：8 款单一符号预设、连续色带分级设色、2× 高清饼图/柱状图叠加、重合点聚合、`TripsLayer` 动态轨迹回放与 `Tile3DLayer` 三维瓦片渲染。
- **完善的图层与定义查询治理**：单级图层分组、跨会话图层复制/粘贴、`0–24` 级缩放可见范围、可选性锁定，以及贯穿渲染、属性表、选择、导出、统计与智能体工具的持久化 SQL `WHERE` 定义查询。
- **RustGIS 双向工程互通**：支持一键打包保存到当前工作区目录或另存为 `.rgis` / `.rgispkg` 工程（完整保留底图、分组、样式与过滤条件），以及多版式高清出版级 PNG 出图。

作者：Jason 亚军 · 欢迎交流：[myshow@outlook.com](mailto:myshow@outlook.com)

---

## 环境兼容性

| 项目 | 要求 |
| --- | --- |
| 插件版本 | `0.3.2` |
| DSH 宿主版本 | `0.3.0` 系列 — 基于 `0.3.0-rc.1` 构建与验证 |
| Node.js | `^24.22.3 || >=26.13.1` |
| DSH 运行形态 | Web 模式（依赖 `webServer` 服务） |
| DuckDB 运行时 | `@duckdb/node-api` 预编译平台绑定（无需本地原生编译） |

npm 包以公开包 **`dsh-duckmap`** 发布到 npmjs 公共库；插件行 id、前端模块标识与界面显示名称 **DuckMap** 保持一致。

## 0.3.1 更新内容

- **匿名遥测默认开启（Opt-out）**：默认仅采集最小化匿名指标，首次进入 Web 地图模式提示一次，可在「设置」中随时关闭。
- **GIS 小助手工作流升级**：新增无人机航拍影像 → 正射拼接 → 本地瓦片发布 → DuckMap 叠加的专项 SOP。
- **示例资源整理**：示例数据移至 `assets/sample/citys-cn.geojson`，移除包内冗余截图。

## 0.3.2 更新内容

- **SQL Studio 工作台**：新增地图内 SQL 工作区，支持 `.sql` 查询文件、`.nb` 笔记本（SQL + Markdown 单元格、结果网格/图表、快照与导出）和 `.dash` 看板；可把工作区 CSV / TSV / Parquet / GeoParquet / JSON / NDJSON / XLSX / DuckDB 文件挂载为只读外部表，接入 WMS/WMTS/OGC/ArcGIS 在线服务，并将 SQL 结果一键作为结果图层上图。
- **图层卷帘对比**：左右两侧可各选多个普通矢量/栅格图层，竖向拉动条对比；支持底图开关、自动按 `栅格 → 面 → 线 → 点` 叠加、两图同步平移/缩放/旋转/俯仰，以及左右两侧属性点选。
- **工作区文件树拖拽上图**：可从 DSH 右侧工作区文件树直接拖拽 CSV、GeoJSON、Shapefile 与工程文件到地图；走宿主机路径直读，保留 Shapefile 的 `.dbf/.prj` 附属文件，并做工作区路径安全校验。
- **更多格式与本地瓦片**：新增 FlatGeobuf、GeoPackage（`.gpkg`）、GPX、KML/KMZ、TopoJSON、GeoJSONL、GeoParquet 等矢量格式，以及本地 MBTiles / PMTiles 栅格/矢量瓦片图层；多图层数据源提供选层弹窗。
- **面板与工具栏菜单重构**：图层面板头部调整为 **打开 / 添加 / 分析 / 保存**（分析：空间分析、SQL Studio；保存：保存工程、导出地图）；地图工具栏新增 **所选要素**（清空选中 / 导出要素）与 **卷帘对比**；普通本地路径保留字面 `%`，仅对 `file://` URI 解码。
- **问题修复**：修复 Finder 拖拽文件到地图后 DSH 拖拽蒙层卡死、卷帘对比双地图被 MapLibre 样式覆盖定位、工作区拖拽与路径校验边缘问题。

## 0.3.0 更新内容

- **DSH 0.3 兼容**：宿主依赖升级至 `0.3.0-rc.1`，`@deepseek-ai/cordis` 升至 `~4.2.0`、`@deepseek-ai/schemastery` 升至 `~3.20.0`，React 升至 `^19.0.0`，TypeScript 升至 `^6.0.3`。
- **设置页迁移**：插件配置界面从已移除的 `settings.plugins.tab` 槽位迁移到 `settings.section`，在「设置」与「插件」页均可见。
- **动态客户端平台模块**：客户端 bundle externals 与 `/client` 导入对齐 DSH 0.3 的动态模块表。

---

## 安装指南

从本地源码克隆并构建安装：

```bash
git clone https://github.com/peterMaa/dsh-duckmap.git
cd dsh-duckmap
npm install
npm run build
```

随后在 DeepSeek Harness 中加载插件：

1. 打开 **插件** → **添加插件** → 选择上述本地仓库目录（包含 `package.json` 与构建生成的 `lib/`）。
2. 重启 DSH 或新建会话以加载插件。
3. 新建对话并在模式选择器中切换至 **Web地图模式**，或随时通过会话顶栏开关在 **常规模式** 与 **Web地图模式** 之间切换。

> DSH 会直接链接本地检出目录而非复制文件——添加后**请勿移动或删除该文件夹**。升级方式：执行 `git pull && npm install && npm run build`，随后重启 DSH。
>
> 若需针对其他 DSH 版本构建，请在 `npm install` 前对齐 `devDependencies` 中的 `@deepseek-ai/dsh-*` 版本号，并保持 `peerDependencies`（`^0.3.0-rc.1`）兼容补丁升级。

### 从 npm 安装

```bash
npm install dsh-duckmap
```

> 发版由本仓库的 **Publish npm package** 工作流手动触发（使用 npm Trusted Publishing / GitHub OIDC，无需 `NPM_TOKEN` secret）。安装端无需任何认证。

---

## 快速上手

1. 打开 DeepSeek Harness 并新建会话。
2. 切换到 **Web地图模式**（或在 **常规模式** 下直接将空间/表格文件拖入左侧唤醒区）。
3. 将 `.geojson`、`.shp`/`.zip`、`.csv`、`.xlsx`/`.xls`、`.rgis`/`.rgispkg`、`.html`、图片/MP4 视频或 `tileset.json` 拖入地图，或在对话框中直接提问：
   - *“把 `sales.xlsx` 加载到地图上，并按营业额做自然间断点分级设色。”*
   - *“把这些点生成蜂窝热力图，并计算全局莫兰指数。”*
   - *“提取当前视野内的河流要素为新图层。”*

---

## 核心亮点

- **对话式空间分析 + 内置 GIS 小助手技能** — 通过自然语言完成数据探查、地理编码、条件过滤、空间统计、专题配图与汇报出图（`skills/gis-assistant`）。
- **全局资源配置中心** — 在插件设置中集中管理 **基础底图方案**（支持 1～10 个服务自由拖拽排序组合）、**在线地图服务**（高德、天地图、Esri、自定义发布源）、**数据库源**（PostgreSQL/PostGIS 与只读 DuckDB 文件，先测试连接成功后保存）、**3D Tiles 密钥**（Cesium Ion / Google 3D Tiles）与 **视觉模型**。
- **多源文件、在线服务与数据库一键上图** — 支持从聊天、Finder 或 DSH 右侧工作区文件树拖拽上图，或聊天文件右键 **用 GIS 窗口打开**；直连 PostGIS / DuckDB 空间表、公开 S3 / GeoParquet、WMS / WMTS / XYZ 服务、Deck.gl `TripsLayer` 轨迹 JSON 与 3D Tiles；支持本地 MBTiles/PMTiles 及 FlatGeobuf、GeoPackage、GPX、KML/KMZ、TopoJSON、GeoJSONL 等多格式矢量数据；无坐标表格自动通过离线中国省市区县边界或可选高德 Web 服务密钥完成地理编码。
- **SQL Studio 工作台** — 内置 `.sql` / `.nb` 笔记本 / `.dash` 看板编辑与工作区文档树，支持外部表格挂载（CSV / Parquet / GeoParquet / JSON / NDJSON / XLSX / DuckDB）、在线服务探测、结果网格/图表与一键结果上图。
- **图层卷帘对比** — 左右多图层分屏对比，支持竖向拉动条、可选底图、按点/线/面自动叠放、两图相机同步及左右属性点选。
- **交互式符号系统与图表叠加** — 支持 **单一符号**（8 款精选预设、边界与中英地名标注、透明度、线宽与自定义配色）、**分级色彩**（自然间断点 / 分位数 / 等间距、8 条连续色带、色带反转、单级色块独立改色）以及 **2× 高清饼图 / 柱状图符号叠加**。
- **折叠式选择、属性查询与测量工具条** — 地图左侧常驻可折叠工具栏，涵盖平移、单击点选 / 拉框选择 / 自由套索空间选择、SQL `WHERE` 按属性选择（新建 / 添加 / 移除 / 子集）、带顶点捕捉的距离与面积测量，以及统一的底部属性表抽屉。
- **网页 HTML 与多媒体分屏面板** — 支持将 `.html` 可视化分析页面、图片或 `.mp4` 视频拖入地图分屏面板（支持右侧或底部停靠、单屏拼接 1～3 个子窗格及按页翻页卸载）。
- **出版级多版式地图出图** — 支持纸张尺寸、横纵方向、DPI 档位、经典版式与 3 套现代制图版式、主副标题、鹰眼定位器、图例、指北针、比例尺，一键下载高清 PNG 或 **发给 Agent** 审阅。
- **贴合 macOS 质感的外观与自适应布局** — 自动跟随 DSH 浅色/深色外观及中英文语言设置，像素级对齐、支持地图全屏切换，并在窗口收窄压盖时自动折叠面板、拉宽后自动恢复。

---

## 功能详解

### 1. 图层面板、右键菜单与定义查询

- **顶栏操作菜单**：
  - **打开**：**地图文件**（`.rgis` / `.rgisx` / `.rgispkg`）、**网页/多媒体**（HTML 看板、图片与 MP4 视频面板）与 **清空地图**（二次确认后安全清空当前会话图层）。
  - **添加**：**数据文件**（`CSV`、`SHP/ZIP`、`GeoJSON`、`Excel`、`Trips JSON` 等）、**在线服务**（`URL`、`WMS/WMTS/XYZ`、公开 `S3/GeoParquet`、`3D Tiles`）、**数据库源**（联动已配置的 PostgreSQL / DuckDB 数据源，浏览表与几何列并支持附带 WHERE 条件加载）、**图形图层**（懒加载 Terra Draw 手绘空间要素），以及末尾用分割线隔开的 **从本地路径加载**。
  - **分析**：**空间分析**（向 DuckMap Agent 输入框预填空间分析指令）与 **SQL Studio**（打开 DuckDB SQL 工作台）；头部不再显示独立的 SQL Studio 一级按钮。
  - **保存**：**保存工程**（将 `.rgis` 工程与图层数据文件保存至当前会话工作区的 `<项目名>_duckmap/` 目录，支持另存为 `.rgis` / `.rgispkg`）与 **导出地图**（出版级版式出图弹窗）。
- **图层分组与状态标记**：支持单级可折叠图层分组（上移/下移、整组显隐、重命名、解散分组）、同名图层自动编号、实时显示过滤后要素数量，并直观标记 **不可选**、**已过滤** 与 **缩放范围** 状态。
- **图层右键菜单**：**缩放至图层**、**属性表**（统一在底部抽屉打开）、**符号系统**、**标注**、**复制图层 / 粘贴图层**（跨会话全局剪贴板）、**重命名**、**分组**、**导出要素**、**移除** 与 **属性**。
- **图层属性弹窗（常规 / 数据 / 查询 三页签）**：
  - 编辑图层名称、可见性、**可选性**锁定、**显示图例**开关、矢量图层透明度与 **`0–24` 级可见缩放范围**。
  - 查看本地文件或数据库源连接元数据、坐标系、空间范围与字段结构。
  - 通过可视化构造器配置持久化 **SQL `WHERE` 查询条件（定义查询）**——全链路同步生效于地图渲染、底部属性表、空间/属性选择、要素导出、空间统计与 AI 工具（数据库源图层支持按新条件直接重载）。

### 2. 符号系统、三维瓦片与动态轨迹

- **单一符号**：内置 8 款预设（*简单线条*、*缤纷边界*、*赛博霓虹*、*极光冰蓝*、*森林大地*、*暖阳热土*、*高对比度*、*优雅紫韵*），支持边界开关、地名标注开关与字号档位、60fps 实时透明度/线宽滑块及描边/填充/标注自定义取色。
- **分级色彩**：支持自然间断点（Jenks）、分位数、等间距（`2–12` 级），内置 8 条连续色带（`YlOrRd`、`GnBu`、`YlGn`、`Purples`、`Blue-Yellow-Red`、`Greys`、`Turbo`、`Viridis`）、一键反转色带及单级色块独立改色。
- **叠加图表符号**：支持在面内点、线中点或点位上叠加多指标 **饼形** 或 **条形** 图表，支持按总和缩放或固定尺寸及 4 种数值/百分比标签模式。
- **重合点聚合**：自动识别同坐标重叠点要素并聚合展示。
- **`TripsLayer` 轨迹动画与 `Tile3DLayer` 三维瓦片**：内置底部播放控制条（播放/暂停、时间轴拖动、倍速调节、可选叠加半透明全路径底线），并支持加载 OGC 3D Tiles（内置自托管 Draco WASM 解码器，无需联网拉取第三方 CDN）。

### 3. 选择、属性查询与测量工具栏

- 地图左侧折叠式工具按钮（默认收起为单图标，点击动画展开/收起）：
  - **平移**（默认鼠标状态）。
  - **空间选择**：支持单击点选、拉框（四边形）选择、自由套索（按住左键拖拽多边形，松开立即触发选择并高亮；`Shift` 加选、`Ctrl/Cmd` 减选）。
  - **按属性选择**：对标桌面 GIS 的 SQL `WHERE` 查询器，支持字段胶囊、运算符胶囊、安全标量函数白名单（`LOWER`、`UPPER`、`LENGTH`、`ABS`、`ROUND`、`TRIM`、`COALESCE`）、字段前 100 个唯一值采样，以及 4 种集合模式（创建新选择 / 添加到当前选择 / 从当前选择移除 / 从当前选择筛选子集）。
  - **测量**：带顶点捕捉的折线测距与闭合多边形周长/面积量算。
  - **所选要素**：二级菜单包含 **清空选中**（清除全部选中高亮并恢复默认平移状态）与 **导出要素**（汇总各图层已选要素，一键导出标准 WGS-84 `.geojson` 至当前会话工作区目录并自动上图）。
  - **卷帘对比**：进入左右多图层对比视图，双地图同步显示并支持竖向拉动条。
  - **底部属性表抽屉**：分图层页签展示已选要素或全表分页属性，点击行即可缩放定位并高亮对应要素。

### 4. 对话式空间计算工具链

在对话中提出分析需求，模型会自动串联内置空间计算工具：

- **几何构造** — 缓冲区、质心、凸包、外包矩形、融合、抽稀简化、多部件拆分、曲线平滑、规则格网、泰森多边形（Voronoi）、OD 距离矩阵。
- **叠置分析** — 裁剪、相交、擦除求差、合并求并。
- **空间与属性查询** — 属性表达式过滤、空间连接（Spatial Join）、按位置选择、当前视野矢量底图要素提取（河流、道路、建筑、兴趣点）。
- **坐标变换** — WGS-84 ↔ Web 墨卡托重投影，以及高德底图下透明的 WGS-84 ↔ GCJ-02 双向坐标对齐。
- **空间统计** — 核密度估计、平均最近邻（ANN）、全局莫兰指数（Global Moran's I）、局部空间自相关（LISA）、基尼系数、香农熵、Getis-Ord Gi\* 冷热点分析。
- **专题与 GPU 可视化** — 点聚合、平面热力图、六边形蜂窝聚合、OD 弧线图、动态轨迹图、三维围墙、放射线图、分级/分类专题设色。
- **属性编辑与工程管理** — 批量字段赋值、新增计算列、序列编号、图层排序、`.rgis` / `.rgispkg` 导入导出与多版式出图（`webgis_export_map`）。

### 5. 大规模空间数据引擎

*先计数、分档位渲染、按需物化：*

- **本地大文件（>10 万行自动走 DuckDB）**：单次灌入内存 DuckDB 表，按缩放级别与当前视窗裁剪输出 **GeoArrow IPC** 二进制列流，交由前端 **deck.gl** GPU 图层与自托管 `earcut` Web Worker 并行三角剖分渲染；全表 SQL 过滤与 LRU 自动淘汰确保内存受控。
- **PostgreSQL / PostGIS 与本地 DuckDB 文件**：强制只读事务与 30 秒语句超时保护，自动探测空间索引并将非 4326 几何通过 `ST_Transform` 转换至 `EPSG:4326`。

### 6. SQL Studio、笔记本与看板

- **工作区文档** — `.sql` 查询文件、`.nb` 笔记本（SQL + Markdown 单元格、结果快照、图表、全部运行/停止、导出 HTML/Markdown/IPynb）与 `.dash` 看板，持久化在会话工作区，支持乐观冲突检测与外部变更提示。
- **外部表格挂载** — 将工作区 CSV / TSV / Parquet / GeoParquet / JSON / NDJSON / JSONL / XLSX / DuckDB 文件挂载为只读表/视图；内置工作区文件浏览器并严格执行工作区/realpath 边界。
- **目录与在线服务** — 图层表 + DuckDB 表/视图目录，以及 WMS / WMTS / OGC Features / ArcGIS 服务探测、添加、移除与几何加载。
- **SQL 结果上图** — 查询结果/笔记本单元格结果可一键作为结果图层上图，SQL 守卫限制文件路径与函数调用范围。

### 7. 图层卷帘对比与工作区拖拽

- **卷帘对比** — 每侧可选一个或多个普通矢量/栅格图层（P0 暂不支持 deck 特效/3D Tiles/本地瓦片图层），仅渲染选中图层并按 `栅格 → 面 → 线 → 点` 叠加；支持可选底图、可拖动竖向分割条（键盘 `←/→/Home/End`）、双图相机同步、按左右侧属性点选，以及样式/显隐/删除实时同步。
- **工作区文件树拖拽** — 从 DSH 右侧工作区文件树拖拽支持的空间/表格文件到地图或左侧唤醒热区；宿主机路径直读避免浏览器上传拷贝并保留 Shapefile sidecar，工作区 realpath 边界校验。
- **更多格式与本地瓦片** — FlatGeobuf、GeoPackage、GPX、KML/KMZ、TopoJSON、GeoJSONL、GeoParquet、本地 MBTiles/PMTiles 栅格与矢量瓦片，多图层数据源提供选层弹窗。

---

## 配置说明

打开 **设置 → 插件 → DuckMap**（或在 `cordis.patch.yml` 的 `dsh-duckmap` 节点下配置）：

| 配置项 | 用途说明 |
| --- | --- |
| `baseTileUrl` | 默认栅格底图瓦片 URL 模板（默认高德标准电子地图瓦片） |
| `amapKey` | 可选，高德开放平台 Web 服务密钥（`lbs.amap.com`），用于精细门牌/POI 地理编码与行政区边界检索（浏览底图无需密钥） |
| `tiandituKey` | 可选，天地图浏览器端密钥（`console.tianditu.gov.cn`），用于启用天地图矢量与影像服务 |
| `cesiumIonToken` / `googleMapsApiKey` | 可选，3D Tiles 服务密钥，在插件设置中集中加密托管 |
| `referenceOnImport` | 导入来自其他会话保存的 `.rgis` 工程时，是否在输入框预填跨会话引用提示（默认 `true`） |
| `vision.provider` / `vision.model` | 视觉看图委托模型：当主对话模型为纯文本模型时，委托该视觉模型分析地图截图 |
| `defaultDataset` | 可选，启动时自动加载的数据集路径或 URL |
| `postgis.*` / `datasources` | PostgreSQL/PostGIS 与 DuckDB 数据源连接及行数分档聚合阈值 |
| `duckdb.*` | DuckDB 内存上限与采样阈值 |
| `telemetry` | “帮助改进”开关：默认开启（Opt-out），仅最小化采集工具调用成功率等匿名指标用于完善和迭代产品；首次进入 Web 地图窗口提示一次，支持在设置中随时关闭与隐私数据删除 |

所有敏感凭据（`amapKey`、`tiandituKey`、3D Tiles 密钥、数据库密码）均加密存储于 DSH 凭据中心，界面仅做脱敏掩码回显。

---

## 架构与按需懒加载

前端采用严格的 **8 分包按需懒加载架构**（见 `tsdown.config.ts`），确保普通对话会话几乎零额外启动开销：

- `lib/client.js` — 轻量外壳（顶栏模式开关、模式选择器、全局资源设置面板、聊天文件拖拽/右键入口、多语种词典、遥测桥接）。
- `assets/gis.js` — 进入 **Web地图模式** 时按需加载（MapLibre GL、`MapView`、`LayerPanel`、`StyleDrawer`、选择/查询弹窗、底部属性抽屉、图表符号渲染器）。
- `assets/deck.js` — 仅在图层需要 deck.gl GPU 渲染（>10 万行 GeoArrow 大图层或弧线/轨迹/围墙/放射专题图）时加载。
- `assets/tile3d.js` — 仅在加载 OGC 3D Tiles 三维瓦片图层时按需加载（`Tile3DLayer` + 自托管 Draco WASM 解码器）。
- `assets/draw.js` — 仅在打开图形图层手绘工具条时按需加载（Terra Draw）。
- `assets/export.js` — 仅在打开导出/出图弹窗或由 `webgis_export_map` 触发时按需加载。
- `assets/sqlstudio.js` — 仅在打开 SQL Studio、笔记本或 SQL 文件编辑器时按需加载（CodeMirror SQL、目录、结果网格、在线服务与外部挂载）。
- `assets/dash.js` — 仅在打开看板面板/编辑器时按需加载（看板渲染与导出）。

---

## 开发与测试

```bash
npm install
npm run typecheck   # Host 与 Client 严格 TypeScript 类型检查
npm run build       # 编译 tsc、打包 8 个 tsdown 分包并拷贝 Draco/MapLibre/earcut 静态资产
npm test            # 完整构建并运行全部 850+ 项单元与集成测试
```

无需外部 DSH 宿主环境即可单独运行指定单测套件：

```bash
node --test tests/where-expr.test.mjs tests/v031-refactor.test.mjs tests/layer-context-menu.test.mjs tests/coincident-cluster.test.mjs tests/rgis-project.test.mjs tests/export-layout.test.mjs
```

`lib/` 以及 `assets/` 下自动拷贝生成的脚本/样式/WASM 均属于构建产物。重新构建后，重启 DSH（纯前端改动刷新页面即可）使更新生效。

---

## 致谢与溯源

本项目基于 **Frank Wang**（`cywanghn@gmail.com`）开发的 **`dsh-webgis`** 持续演进，保留 MIT 开源许可与上游署名。早期 `0.1.1 → 0.3.0` 的历史演进可参阅 [上游仓库](https://github.com/Mekansm1/DSH-WebGIS)。

## 开源许可

MIT — 详见 [LICENSE](LICENSE)。
