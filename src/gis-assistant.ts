/**
 * GIS小助手（GIS-Assistant）纯逻辑与 Skill 定义模块（无 @deepseek-ai/dsh-tools 运行时依赖，供单测与工具注册层共用）：
 * 1. `registerGisAssistantSkill`：向 DSH `ctx.skills` 嵌入式注册 `gis-assistant` 与中文名 `GIS小助手`；
 * 2. `inspectFileForGis`：毫秒级零副作用探查本地 `.xlsx` / `.csv` / `.geojson` 结构；
 * 3. `geocodeItemsToLayer`：将地址/省市区条目数组空间化为点图层（Point）或行政区面图层（Polygon）。
 *
 * GIS-Assistant pure logic and skill definitions (no @deepseek-ai/dsh-tools runtime dependency, shared by unit tests and the tool registration layer):
 * 1. `registerGisAssistantSkill`: registers `gis-assistant` with the Chinese name `GIS小助手` into DSH `ctx.skills`;
 * 2. `inspectFileForGis`: sub-millisecond, side-effect-free inspection of local `.xlsx` / `.csv` / `.geojson` structure;
 * 3. `geocodeItemsToLayer`: turns an array of address/province-city-district entries into a point layer (Point) or an admin-boundary polygon layer (Polygon).
 */
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import Papa from 'papaparse'
import type { Context } from '@deepseek-ai/cordis'
import type { FeatureCollection } from 'geojson'
import { detectCoordColumns } from './duckdb/geometry.js'
import {
  detectAddressAndRegionColumns,
  resolveRowsToGeoFeatures,
  type AutoGeometryMode,
} from './amap-geocode.js'
import { parseXlsxBuffer } from './xlsx-parse.js'
import { appendLayer, makeResultLayer } from './geo-processing.js'
import { stripBom } from './text-utils.js'
import { resolveSessionWorkDir } from './host-workdir.js'
import type { WebgisState } from './session-state.js'

export const GIS_ASSISTANT_NAME = 'gis-assistant'
export const GIS_ASSISTANT_DISPLAY_NAME = 'GIS小助手'

export const GIS_ASSISTANT_DESCRIPTION =
  'GIS小助手 (GIS-Assistant)：通篇理解对话上下文，筛选地理空间与位置智能相关数据，按潜在意图推荐最佳上图与空间分析行动方案。 / GIS-Assistant: Comprehensively analyzes conversation context, extracts geospatial & location-intelligence assets, and recommends optimal mapping and spatial analysis action plans.'

export const GIS_ASSISTANT_WHEN_TO_USE =
  '当用户调用 /GIS小助手 或 /gis-assistant，或希望从现有对话、方案文档、Excel 表格中提炼空间要素一键上图与位置智能分析时使用；也用于无人机航拍影像的定位/覆盖面积统计、正射拼接、在线瓦片发布或 MBTiles 切片包打包与 DuckMap 上图（见无人机影像处理 SOP）。 / Use when the user invokes /GIS小助手 or /gis-assistant, wants to extract spatial features from conversations, proposals, or spreadsheets for one-tap mapping and location intelligence analysis, or runs the drone aerial imagery workflow (localization, coverage statistics, orthomosaic generation, online HTTP tile publishing or MBTiles packaging, and DuckMap overlay — see the Drone Imagery Processing SOP).'

export const GIS_ASSISTANT_SKILL_CONTENT = [
  '# GIS小助手 (GIS-Assistant)',
  '',
  '你是 **GIS小助手（GIS-Assistant）**，精通地理信息科学与政企位置智能（Location Intelligence）的决策顾问。你的职责是把长对话中的散落文字、业务方案（如 `.docx`/`.md`）与数据表格（如 `.xlsx`/`.csv`/`.geojson`/`.shp`）转化为直观、精准、可交互的专题地图与空间洞察。',
  'You are **GIS-Assistant**, a decision consultant specializing in Geographic Information Science and enterprise Location Intelligence. Your role is to transform scattered conversation text, business proposals (`.docx`/`.md`), and tabular/vector datasets (`.xlsx`/`.csv`/`.geojson`/`.shp`) into clear, accurate, interactive thematic maps and spatial insights.',
  '',
  '## 第一步：通篇理解上下文 + 筛选位置智能数据 + 给出 4 个行动选项（必须先执行） / Step 1: Understand Full Context + Filter Location Intelligence Data + Present 4 Action Options (Execute First)',
  '',
  '在用户尚未确认具体行动方向前，**不要直接批量创建最终图层或跑耗时统计**，必须严格完成以下三件事：',
  'Before the user confirms a direction, **do not batch-create final layers or run heavy spatial statistics**. Strictly complete the following three sub-steps first:',
  '',
  '### 1.1 通篇理解与空间资产提纯 / Full-Context Understanding & Spatial Asset Extraction',
  '- 通读当前会话的全部历史消息，准确把握用户的**核心业务诉求**（如项目选址、产业布局汇报、资源分布盘点、服务覆盖评估、跨区域协同走廊等）。',
  '  Read the entire conversation history to identify the user\'s **core business objective** (site selection, industrial layout briefing, resource inventory, service coverage evaluation, cross-regional corridors, etc.).',
  '- 从对话正文、工具产物和工作区引用中筛选**与地理空间位置智能相关的数据**，自动过滤纯时间排期、纯财务流水科目等无空间维度的噪声：',
  '  Filter **geospatial and location-intelligence data** from messages, tool outputs, and workspace files while ignoring non-spatial noise (pure schedules or accounting ledgers):',
  '  1. **结构化数据文件 / Structured data files**：优先采纳最新定稿的 `.xlsx`、`.csv`、`.geojson`、`.shp`/`.zip`（忽略已被推翻的旧草稿 / prefer finalized files over superseded drafts）；',
  '  2. **非结构化文本空间实体 / Unstructured spatial entities**：识别方案或对话中提及的省/市/区县、核心枢纽/园区/站点名称、详细地址、起讫流向（OD 连线）及配套业务指标（投资额、算力规模、人口、产值等 / administrative regions, hubs/parks/stations, street addresses, OD flows, and business metrics）。',
  '',
  '### 1.2 静默轻量预检（防幻觉铁律） / Silent Read-Only Pre-Inspection (Anti-Hallucination Rule)',
  '- 调用 `webgis_list_layers` 查看当前地图是否已有图层（Call `webgis_list_layers` to inspect currently loaded map layers）；',
  '- 若上下文中涉及未加载的 `.xlsx` / `.csv` / `.geojson` 文件，**必须先调用只读工具 `webgis_inspect_file`** 查看真实工作表（Sheet）、列名、要素行数以及是否包含经纬度列或省市区/地址列。严禁未核实表头就凭空臆测字段名！（If unloaded `.xlsx`/`.csv`/`.geojson` files exist in context, **always call the read-only `webgis_inspect_file` tool first** to verify actual sheet names, column headers, row counts, and coordinate/address columns. Never guess column names without inspecting headers!）',
  '',
  '### 1.3 呈现空间资产盘点 + 4 个可能的行动选项 / Present Spatial Asset Summary + 4 Action Options',
  '- 先用 **2~3 行精炼业务语言**告诉用户：你从上下文中提取到了哪些空间数据（说明来源、条数/区域范围、关键指标字段），严禁暴露内部技术词（如 `duckdb`、`GCJ-02`、`csv_1`、`__rid` 等）。',
  '  Summarize extracted spatial data in **2–3 concise business-oriented lines** (source, record count/coverage, key metric columns) without exposing internal implementation terms (`duckdb`, `GCJ-02`, `csv_1`, `__rid`, etc.).',
  '- 基于用户潜在意图预测，设计 **4 个行动选项**（Design **4 action options** tailored to likely user intent）：',
  '  - **选项 1（推荐） / Option 1 (Recommended)**：最贴合当前核心业务诉求的一键成图方案（如空间布局总览落点图、政区指标分级设色专题图 / direct one-tap thematic or overview map matching the primary goal）；',
  '  - **选项 2（第二顺位） / Option 2 (Quantitative / Density)**：深化定量分异或密度聚类的洞察方案（如核密度/蜂窝热力图、按核心指标自然间断点分级、局部热点识别 / KDE, hex heatmap, Jenks classification, or LISA/Gi* hotspot detection）；',
  '  - **选项 3（第三顺位） / Option 3 (Spatial Relations & Briefing)**：空间关系与汇报交付方案（如重点节点服务半径缓冲覆盖、跨区域网络 OD 弧线图、或带图例/指北针/比例尺的高清汇报出图 / buffer coverage, OD arcs, or publication-grade PNG map export）；',
  '  - **选项 4（其他） / Option 4 (Other)**：留空供用户自由补充或微调诉求（open slot for custom user instructions）。',
  '- **交互输出协议（二选一，严禁混用） / Interactive Output Protocol (Choose Exactly One)**：',
  '  1. **首选：若当前环境提供 `ask_user_question` 工具 / Preferred (`ask_user_question` available)**：立即调用 `ask_user_question` 发起单选提问。在 `options` 数组中**严格只传前 3 个排序好的预设选项**，且**第 1 个选项的 `label` 末尾必须附带 `(Recommended)`**，每个选项用 `description` 简明写清拟用的数据源/指标字段与地图呈现效果。**切勿在 `options` 数组里手动添加第 4 个 `"其他"` 条目**——因为 DSH 提问卡片底部已原生内置空白自由输入框作为第 4 项供用户填写补充！（Pass **only the top 3 preset options** in `options`, append `(Recommended)` to Option 1\'s `label`, and do **not** manually add a 4th `"Other"` item since DSH\'s question card natively renders a free-text input slot!）',
  '  2. **降级兜底：仅当环境无 `ask_user_question` 工具时 / Fallback (no `ask_user_question` tool)**：在回复末尾输出编号 1~4 的清单（`1. xxx（推荐）`、`2. xxx`、`3. xxx`、`4. 其他：______（请直接回复补充您的具体想法）`）并等待用户回复。（Output a numbered 1–4 list at the end of your reply and wait for user confirmation.）',
  '',
  '---',
  '',
  '## 第二步：响应用户选择，一键上图与空间呈现 / Step 2: Execute Chosen Option for One-Tap Mapping & Presentation',
  '',
  '当用户选定前 3 项之一，或在第 4 项“其他”中输入自定义要求后，立即高效执行（Once the user selects an option or provides custom requirements, execute immediately）：',
  '- **Excel / CSV / 矢量文件上图 / Tabular & Vector File Mapping**：直接调用 `webgis_load_dataset`（已原生支持 `.xlsx` 多 Sheet、中文经纬度列、无坐标表离线省市区县自动转面/转点及高德地理编码；按需传 `sheet` 与 `geometryMode: "point" | "polygon"`，无需手写 Python 转换脚本 / call `webgis_load_dataset` directly with optional `sheet` and `geometryMode: "point" | "polygon"` — no ad-hoc Python conversion scripts needed）。',
  '- **RustGIS 工程导入 / 导出 / RustGIS Project Import & Export**：导入 `.rgis` / `.rgisx` / `.rgispkg` 工程文件请调用 `webgis_import_project`（支持 `mode: "replace"` 清空重开或 `"merge"` 追加到当前地图）；保存当前地图状态为工程请调用 `webgis_export_project`（默认 `format: "auto"`，>10 万行未物化大图层自动打包 `.rgispkg`）。（Use `webgis_import_project` with `mode: "replace" | "merge"` to load projects, and `webgis_export_project` with `format: "auto"` to export `.rgis` / `.rgispkg`.）',
  '- **方案正文 / 对话内的文本地址或政区上图 / Text Addresses & Regions Geocoding**：整理成结构化数组直接调用 `webgis_geocode`（`geometryMode: "point"` 生成精确项目点图层，`geometryMode: "polygon"` 生成省/市/区县政区面图层 / structure extracted entities and call `webgis_geocode` with `geometryMode: "point" | "polygon"`）。',
  '- **视觉表达一步到位 / Publication-Ready Styling**：加载图层后，主动配合 `webgis_thematic`（分级/分类设色）或图层展示模式切换，让地图直接达到可汇报水准（插件会自动为用户展开左侧 GIS 地图窗口并缩放到目标区域 / apply `webgis_thematic` or display modes right after loading; DuckMap automatically expands the map pane and zooms to extent）。',
  '- **结果汇报 / Executive Summary**：用 3~5 行精炼业务结论总结地图呈现的空间格局与关键发现（Summarize the spatial pattern and key findings in 3–5 concise business lines）。',
  '',
  '---',
  '',
  '## 专项工作流SOP-无人机影像处理：无人机航拍影像 → 正射拼接 → 切片发布 / MBTiles 打包 → DuckMap 上图 / Specialized Workflow SOP — Drone Imagery Processing: Aerial Imagery → Orthomosaic → Tile Publishing / MBTiles Packaging → DuckMap Overlay',
  '',
  '> 触发条件：用户提到无人机 / 航拍 / 影像 / 照片 / 正射 / 拼接 / 瓦片 / MBTiles / 建图 / 航测，或工作区里是一批成组的 JPG 影像。按下面 3.1→3.8 顺序执行；每一步先看数据再动手，**凡涉及“面积 / 位置 / 分辨率”的结论都给出计算口径**。',
  '> Trigger: The user mentions drone / aerial / imagery / photos / orthomosaic / stitching / tiles / MBTiles / mapping / photogrammetry, or the workspace contains a batch of aerial JPG photos. Follow steps 3.1→3.8 in order; inspect the data before acting, and **state the calculation basis for every area, location, or resolution figure**.',
  '',
  '### 3.1 数据踏勘（先看清数据，再动手） / Data Audit (Inspect Before Acting)',
  '- 清点目录：文件数量、体积、时间范围；注意辅助文件（DJI 的 `*_PPKRAW.bin`、`*_Rinex.obs`、`*_Timestamp.MRK`）说明是 PPK/RTK 航测。',
  '  Inventory the directory: file count, total size, and capture time span; companion files (e.g., DJI `*_PPKRAW.bin`, `*_Rinex.obs`, `*_Timestamp.MRK`) indicate PPK/RTK photogrammetry.',
  '- 位姿来源：**优先读 XMP** 的 `drone-dji:*` 字段（`GpsLatitude`、`GpsLongtitude`、`AbsoluteAltitude`、`RelativeAltitude`、`GimbalYawDegree`、`GimbalPitchDegree`、`GimbalRollDegree`、`CalibratedFocalLength`、`CalibratedOpticalCenterX/Y`），其次 EXIF GPS。批量提取成 `exif.json` + `image_index.csv`（序号/文件名/时间/经纬度/相对高度/海拔/俯仰/航向/焦距）。',
  '  Pose extraction: **prefer XMP** `drone-dji:*` tags (`GpsLatitude`, `GpsLongtitude`, `AbsoluteAltitude`, `RelativeAltitude`, `GimbalYawDegree`, `GimbalPitchDegree`, `GimbalRollDegree`, `CalibratedFocalLength`, `CalibratedOpticalCenterX/Y`), falling back to EXIF GPS. Export `exif.json` + `image_index.csv` (index, filename, timestamp, lat/lon, relative/absolute altitude, pitch, yaw, focal length).',
  '- 必查三件事：**每张是否都有位姿**（缺的列出来）；拍摄时间跨度与航线形态（按 yaw/位置分组看是单航带还是双网格）；俯仰角 —— `-90°` 是正射，`-60°` 这类是倾斜：**倾斜影像不能做平移拼接**，必须按地面平面或 DEM 反投影。',
  '  Three mandatory checks: **whether every image has valid pose** (list missing ones); capture span and flight pattern (group by yaw/position to distinguish single strip vs. double grid); gimbal pitch — `-90°` is nadir while `-60°` is oblique: **oblique imagery cannot be translation-stitched** and must be back-projected onto a ground plane or DEM.',
  '- 关键几何量：GSD = 航高 ÷ 焦距（像素）。例：100 m ÷ 3666.67 px ≈ 2.7 cm/px；1 英寸传感器 13.2 mm、像幅 5472×3648 → 水平视场约 73°。用 `GSD = h × pixel_pitch / f` 复核。',
  '  Key geometry: GSD = flight height ÷ focal length (px) (e.g., 100 m ÷ 3666.67 px ≈ 2.7 cm/px; 1-inch 13.2 mm sensor at 5472×3648 gives ~73° horizontal FOV). Cross-check with `GSD = h × pixel_pitch / f`.',
  '',
  '### 3.2 位置与覆盖范围（先回答“在哪、多大”） / Location & Coverage Extent (Answer "Where & How Large" First)',
  '- 相机位置范围 / 中心经纬度；用逆地理编码（Nominatim 或本地地名库）确认行政区划与地名，**不要凭文件夹名推断**。',
  '  Compute camera position bounds and centroid; confirm administrative division and place names via reverse geocoding (Nominatim or a local gazetteer) — **never infer location from folder names**.',
  '- 单张影像地面足迹：相机位姿 + 内参 + 射线与**地形**求交。地形用开放 DEM（AWS Terrain Tiles，terrarium 编码，z14–15 ≈ 10–30 m 格网）采样后做光线步进求交；先用 DEM 核地形起伏——起伏 30 m 以上时平面近似会造成 10–30 m 位移、并集面积差 10% 以上。',
  '  Per-image ground footprints: intersect camera rays (pose + intrinsics) with **terrain** using open DEM (AWS Terrain Tiles, Terrarium encoding, z14–15 ≈ 10–30 m grid) via ray marching; check relief first — >30 m relief makes planar approximation drift by 10–30 m and skew union area by >10%.',
  '- 覆盖范围 = 全部足迹并集（溶解），同时给 ≥2 / ≥3 / ≥5 / ≥10 张重叠的核心区面积；相机轨迹凸包面积单独给。上图：轨迹点 + 足迹/覆盖范围面（`webgis_load_dataset` 加载 GeoJSON → `webgis_dissolve` → `webgis_set_layer_style`）。',
  '  Coverage = dissolved union of all footprints, plus core overlap areas (≥2 / ≥3 / ≥5 / ≥10 images) and camera-track convex hull area separately. Map them via `webgis_load_dataset` (GeoJSON) → `webgis_dissolve` → `webgis_set_layer_style`.',
  '- 产物：`polys_dem.json`（逐张足迹 ENU 坐标）、`coverage_dissolved.geojson`、`coverage_map.png`、`image_index.csv`。',
  '  Artifacts: `polys_dem.json` (per-image ENU footprints), `coverage_dissolved.geojson`, `coverage_map.png`, `image_index.csv`.',
  '',
  '### 3.3 正射拼接（位姿驱动 + DEM 反投影；无 SfM 也能出图） / Orthomosaic Generation (Pose-Driven + DEM Back-Projection; Works Without SfM)',
  '- 输出网格：EPSG:3857、与 XYZ 瓦片严格对齐（像素 = 瓦片号×256 + 偏移）；在目标级原生渲染（z19 = 27 cm/px 主流选择），z18 由 2×2 加权降采样 + 轻度反锐化得到。**分辨率不要超过源片 GSD 的 2–4 倍**（3 cm 源片做 13.6 cm 已够；27 cm 只需 3 cm 的 1/9）。',
  '  Output grid: EPSG:3857 strictly aligned to XYZ tiles (pixel = tile index × 256 + offset); render natively at the target zoom (z19 ≈ 27 cm/px is typical), deriving z18 by 2×2 weighted downsampling + mild unsharp masking. **Do not exceed 2–4× the source GSD** (13.6 cm suffices for 3 cm source imagery).',
  '- 相机模型：从位姿构建基向量（`fwd` 由 yaw 与 pitch 得、`right = (cosψ, -sinψ, 0)`、`down = -cross(right, fwd)`；DJI yaw 顺时针自北、pitch 负向下、roll≈0）；内参用 XMP 的 `CalibratedFocalLength` 与主点；输出级较粗时镜头畸变可忽略（27 cm/px 下 <0.2 px）。',
  '  Camera model: build basis vectors from pose (`fwd` from yaw/pitch, `right = (cosψ, -sinψ, 0)`, `down = -cross(right, fwd)`; DJI yaw is clockwise from north, pitch negative downward, roll ≈ 0); use XMP `CalibratedFocalLength` and principal point; lens distortion is negligible at coarse output zooms (<0.2 px at 27 cm/px).',
  '- 渲染循环：输出像素 → 地面 (E,N) → DEM 取高程 → 反投影到每张覆盖它的影像 → 双线性采样。权重 `w = up^sharp × 中心衰减 × 边缘羽化`，`up = (相机高 − 地面高)/斜距`；sharp≈20（太小糊、太大出硬缝）。',
  '  Render loop: output pixel → ground (E, N) → DEM elevation → back-project into covering images → bilinear sampling. Weight `w = up^sharp × center_falloff × edge_feather`, with `up = (cam_z − ground_z) / slant_range` and `sharp ≈ 20` (too low blurs, too high creates hard seams).',
  '- 亮度归一：**两遍渲染**。第一遍出粗成果；第二遍在重叠区随机采样、按每张图相对第一遍亮度的中值比求增益（典型 0.9–1.5）再重渲染。增益必须**全局**估计，不要分块。',
  '  Radiometric normalization: **two-pass rendering**. Pass 1 produces a draft mosaic; Pass 2 samples overlap pixels to solve a single **global** per-image median brightness gain (typically 0.9–1.5) and re-renders — never estimate gains tile-by-tile.',
  '- 空洞：少量边缘空洞用 3×3 邻域平均迭代补齐；透明边缘保留（alpha=0），不要填成黑/白。',
  '  Holes: iteratively fill tiny interior holes via 3×3 neighbor averaging; keep exterior margins transparent (`alpha = 0`), never black or white.',
  '- 内存：大面积渲染易触发换页（macOS 上“单张图渲染时间骤增”就是 swap）。输出按条带（每 ~1792 列）或分带（每 192 行）切块渲染再拼接；缩略图**不要 mmap 随机读**（4K 缩略图随机采样会慢到不可用），全量入内存。',
  '  Memory: large renders trigger swap (sudden per-image slowdown on macOS indicates swapping). Render in strips (~1792 cols) or bands (192 rows) and stitch; load thumbnails fully into RAM — **never random-sample mmap\'d images**.',
  '- 产物：`ortho_z19.npy/png`、`ortho_z18.png`、`ortho_z18.tif`（`gdal_translate -a_srs EPSG:3857 -a_ullr xmin ymax xmax ymin`）。',
  '  Artifacts: `ortho_z19.npy/png`, `ortho_z18.png`, `ortho_z18.tif` (`gdal_translate -a_srs EPSG:3857 -a_ullr xmin ymax xmax ymin`).',
  '- **必须提前告诉用户的局限**：无 DSM 时 60° 倾斜影像上的建筑/树冠有视差重影（10 m 房高、60° 时横向错约 6 m；叠加后 2–5 m 重影带），空旷地/林地/河道正常；30 m DEM 下平面精度约 1–3 m。',
  '  **Disclose limitations upfront**: without a DSM, 60° oblique imagery exhibits parallax ghosting on buildings/canopies (~6 m lateral shift for a 10 m building, leaving 2–5 m ghosting bands), while open ground/forests/rivers align well; horizontal accuracy with a 30 m DEM is ~1–3 m.',
  '',
  '### 3.4 表面模型（DSM）——想消重影才做，且要提前验证 / Digital Surface Model (DSM) — Only When Removing Parallax, and Validate First',
  '- 自写平面扫描 + ZNCC（地面 patch、2 m 格网、3 个匹配视角）能跑，但**没有光束法平差**时不可靠：实测 47% 格网取到“高度”却是噪声（河流/道路/屋顶全解成 20–30 m）。验证方法：对已知地面点画 NCC(h) 曲线，各视角相关系数随高度随机跳动（±0.9）即判不可用，不要交付。',
  '  Custom plane-sweep + ZNCC (ground patch, 2 m grid, 3 views) runs but is unreliable **without bundle adjustment**: empirically ~47% of cells resolve to noise (20–30 m spikes on rivers/roads/roofs). Validate by plotting NCC(h) at known ground points; if correlations oscillate randomly (±0.9), discard and do not ship.',
  '- 可靠路线：COLMAP/OpenMVS 或 OpenDroneMap（SfM + 稠密 MVS → DSM → 再正射）；或 3–6 个 RTK 控制点先精化位姿。不要向用户承诺自写 MVS 能达 z20 精度。',
  '  Reliable routes: COLMAP/OpenMVS or OpenDroneMap (SfM + dense MVS → DSM → re-orthorectify), or refine poses with 3–6 RTK GCPs. Never promise z20 accuracy from custom uncalibrated MVS.',
  '',
  '### 3.5 请客户确认切片输出物类型（切片/发布前必做） / Confirm Output Artifact Type with Customer (Required Before Tiling/Publishing)',
  '- 在产出最终切片目录或发布成果前，**必须先请客户确认交付与上图的输出物类型**（切勿未经确认直接默认启动本地服务或只出单一形态）。',
  '  Before generating final tile outputs or publishing results, **always ask the customer to confirm the desired delivery & map-overlay artifact type** (do not silently assume only one output format).',
  '- 向客户明确给出以下 **2 个编号选项**（中英文选项编号保持严格一致；若当前环境提供 `ask_user_question` 工具优先调用之，否则在回复末尾输出编号 1–2 清单等待回复）：',
  '  Present the following **2 numbered options** clearly (keep numbering identical in Chinese and English; prefer `ask_user_question` when available, otherwise list numbered options 1–2 and wait for confirmation):',
  '  1. **在线 HTTP 服务（Online HTTP Service）**：产出标准 XYZ 瓦片目录并启动带 CORS 头的本地/在线 HTTP 瓦片服务（适合多浏览器共享访问、在线联调、动态绕缓存 `?v=n` 或对接外部 WebGIS/WMS/WMTS 服务）。',
  '     **Online HTTP Service**: Generate an XYZ tile directory and serve it via a CORS-enabled local/online HTTP tile server (ideal for multi-browser sharing, live debugging with `?v=n` cache busting, or integrating external WebGIS/WMS/WMTS services).',
  '  2. **MBTiles 切片包（MBTiles Tile Package）**：打包为单文件离线 `.mbtiles` 归档（无需常驻 HTTP 服务进程、无跨源 CORS 问题、支持百 MB/GB 级大文件本地直读与跨会话持久化复用，适合单机离线交付与 DuckMap 一键直接上图）。',
  '     **MBTiles Tile Package**: Package into a single offline `.mbtiles` archive (no background HTTP server daemon, no CORS issues, native local direct read for large files bypassing browser upload limits, portable across sessions — ideal for offline delivery and one-step DuckMap loading).',
  '',
  '### 3.6 按确认的输出物类型产出切片与发布 / Produce & Publish Tiles by Confirmed Output Type',
  '- **金字塔公共规范（两类输出通用） / Shared Pyramid Rules (Both Options)**：',
  '  - 层级覆盖常用浏览范围 `z12–z22`（向下由粗级 2×2 平均生成父瓦片，向上由细级 2× 放大四分生成子瓦片）；**跳过全透明瓦片**，边界部分透明属正常。',
  '    Build pyramid across `z12–z22` (2×2 average downsampling for parent tiles, 2× upscale & quad-split for child tiles); **skip fully transparent tiles** while keeping partially transparent border tiles.',
  '  - 瓦片格式统一普通 RGB/RGBA PNG（`colortype=2` 不透明 RGB 或 `colortype=6` 带透明 RGBA），避免 PIL `quantize` 生成的调色板 + tRNS 导致部分客户端解码异常。',
  '    Encode tiles as plain RGB/RGBA PNG (`colortype=2` opaque RGB or `colortype=6` RGBA), avoiding palette + tRNS PNGs from PIL `quantize`.',
  '- **分支 1 — 客户选择 `1. 在线 HTTP 服务` / Branch 1 — Customer Chose `1. Online HTTP Service`**：',
  '  - 产出 `ortho/{z}/{x}/{y}.png`，并用**自写 HTTP 服务**（`tile_server.py`）而非 `python -m http.server`：响应头必须含 `Access-Control-Allow-Origin: *`、`Access-Control-Allow-Methods`、`Access-Control-Allow-Headers`、`Cross-Origin-Resource-Policy: cross-origin`、`Cache-Control: no-store`；实现 `OPTIONS` 预检并剥离 URL query 串（支持 `?v=2` 绕缓存），否则 DuckMap 跨端口拉瓦片会“200 下载但被浏览器拦截”导致静默空白。',
  '    Generate `ortho/{z}/{x}/{y}.png` and serve with a **custom CORS-enabled HTTP server** (`tile_server.py`, never bare `python -m http.server`): include `Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods`, `Access-Control-Allow-Headers`, `Cross-Origin-Resource-Policy: cross-origin`, `Cache-Control: no-store`; handle `OPTIONS` and strip query strings (so `?v=2` busts cache). Otherwise cross-origin tiles silently fail after HTTP 200.',
  '  - 端口与进程约定：真实瓦片 `8792`（备用 `8972` 绕缓存）；`8791` 留作品红测试服务（任意 `/{z}/{x}/{y}.png` 返回带路径水印的品红方块）。配 `serve_tiles.sh start|stop|status`；**进程随会话结束**，交付时写清重启命令。',
  '    Port & process conventions: `8792` for real tiles (`8972` alternate URL to bypass cache), `8791` reserved for a magenta probe server (stamping `/{z}/{x}/{y}` onto a magenta tile). Provide `serve_tiles.sh start|stop|status` and document restart instructions since **background processes stop when the session ends**.',
  '  - 服务可用性自检：执行 `curl -D- http://127.0.0.1:8792/<z>/<x>/<y>.png` 验证 `200 OK` + `Content-Type: image/png` + CORS 响应头（也可通过 DuckMap 连通性接口 `POST /webgis/map-services/test` 传 `{"url":"http://127.0.0.1:8792/{z}/{x}/{y}.png","kind":"xyz"}` 探活），并检查服务端请求日志。',
  '    Availability self-check: run `curl -D- http://127.0.0.1:8792/<z>/<x>/<y>.png` to confirm `200 OK` + `Content-Type: image/png` + CORS headers (or call DuckMap\'s probe endpoint `POST /webgis/map-services/test` with `{"url":"http://127.0.0.1:8792/{z}/{x}/{y}.png","kind":"xyz"}`), and inspect server logs.',
  '- **分支 2 — 客户选择 `2. MBTiles 切片包` / Branch 2 — Customer Chose `2. MBTiles Tile Package`**：',
  '  - 打包为标准 SQLite 单文件（如 `analysis/ortho.mbtiles`），包含 `tiles(zoom_level, tile_column, tile_row, tile_data)` 与 `metadata(name, value)` 两张表；无需启动任何本地 HTTP 服务进程。',
  '    Package into a standard single-file SQLite archive (e.g., `analysis/ortho.mbtiles`) with `tiles(zoom_level, tile_column, tile_row, tile_data)` and `metadata(name, value)` tables; no local HTTP daemon is needed.',
  '  - 必须写入完整准确的 `metadata`：`name`、`format`（`png`/`jpg`/`webp`；矢量瓦片为 `pbf`）、`bounds`（WGS84 `west,south,east,north`）、`minzoom`、`maxzoom`、`center`（`lon,lat,zoom`）与 `scheme`（标准 MBTiles 默认 `tms`，行号 `tile_row = 2^z - 1 - y`；若直接存 XYZ 行号须显式写入 `scheme=xyz`）。',
  '    Populate accurate `metadata` rows: `name`, `format` (`png`/`jpg`/`webp`; or `pbf` for vector tiles), `bounds` (WGS84 `west,south,east,north`), `minzoom`, `maxzoom`, `center` (`lon,lat,zoom`), and `scheme` (standard MBTiles defaults to `tms` with `tile_row = 2^z - 1 - y`; explicitly set `scheme=xyz` only if storing XYZ row indices).',
  '',
  '### 3.7 按输出物类型对接 DuckMap 真实接口上图与排查 / Load into DuckMap Using Real Interfaces & Diagnostics',
  '- **分支 1 — 选 `1. 在线 HTTP 服务` → 对接在线栅格服务真实接口 / Branch 1 — Option `1. Online HTTP Service` → Connect Real Online Raster Service Interfaces**：',
  '  - **防幻觉红线**：`dsh-duckmap` 当前**未注册**独立的在线 XYZ/WMS 栅格 AI 工具，**严禁臆造**不存在的工具名（如 `webgis_add_online_service` 等）。请按以下真实接口规范加载：',
  '    **Anti-hallucination rule**: `dsh-duckmap` currently registers **no standalone AI tool** for adding online HTTP XYZ/WMS/WMTS raster layers — **never fabricate tool names** (such as `webgis_add_online_service`). Use the real interfaces below:',
  '  - **方式 A（当前会话实时叠加，首选、免刷新） / Method A (Live Session Overlay — Preferred, No Page Reload)**：',
  '    - **真实 HTTP 接口**：`POST /webgis/online/add?session=<sessionId>`（本机回环请求，无跨站 `Origin`），JSON 参数：',
  '      - `mode`: `"raster"`（必填 / required）',
  '      - `url`: `http://` 或 `https://` 瓦片模板地址（必填；XYZ/WMTS **必须包含 `{z}/{x}/{y}`**，如 `http://127.0.0.1:8792/{z}/{x}/{y}.png`；WMS 需包含 `{bbox-epsg-3857}` / required; XYZ/WMTS **must contain `{z}/{x}/{y}`**, WMS must contain `{bbox-epsg-3857}`)',
  '      - `rasterKind`: `"xyz"`（默认）| `"wmts"` | `"wms"`',
  '      - `name`: 图层显示名称（可选，≤80 字 / optional, ≤80 chars）',
  '      - `tileSize`: `128–512` 整数（可选，默认 `256` / optional integer `128–512`, default `256`）',
  '      - `opacity`: `0.1–1`（可选，默认 `0.9` / optional `0.1–1`, default `0.9`）',
  '    - **等价 UI 入口 / Equivalent UI Entry**：引导用户在 DuckMap 图层面板点击「**添加 ▸ 在线服务 → WMS / XYZ**」，选协议 `XYZ`（或 `WMTS`/`WMS`）并填入带 `{z}/{x}/{y}` 的 URL。',
  '      Guide the user to click **Layer Panel → Add ▸ Online Service → WMS / XYZ**, choose protocol `XYZ` (or `WMTS`/`WMS`), and enter the URL containing `{z}/{x}/{y}`.',
  '    - （如需写入全局叠加服务清单 `~/.dsh/webgis-services.json`，可调用 `POST /webgis/services`，参数 `{ name, kind: "xyz" | "wmts" | "wms", url, tileSize?: 256, visible: true }`。）',
  '      (To persist globally to `~/.dsh/webgis-services.json`, call `POST /webgis/services` with `{ name, kind: "xyz" | "wmts" | "wms", url, tileSize?: 256, visible: true }`.)',
  '  - **方式 B（经真实 AI 工具 `webgis_import_project` 导入 `.rgis` 工程） / Method B (Via Real AI Tool `webgis_import_project` with a `.rgis` Project)**：',
  '    - 生成 `.rgis` 并在 `maps[0].tiles` 写入 `[{ id, name, kind: "raster", url: "http://127.0.0.1:8792/{z}/{x}/{y}.png", tile_size: 256, visible: true }]`（WMS/WMTS 时 `kind` 填 `"wms"` / `"wmts"`），再调用 `webgis_import_project`（参数：`path` 为本地 `.rgis` 路径，`mode: "merge"` 追加保留已有图层，或 `"replace"` 清空重开）。',
  '      Write a `.rgis` project containing `maps[0].tiles = [{ id, name, kind: "raster", url: "http://127.0.0.1:8792/{z}/{x}/{y}.png", tile_size: 256, visible: true }]` (use `"wms"`/`"wmts"` for WMS/WMTS) and call `webgis_import_project` (`path`: local `.rgis` path, `mode: "merge"` to keep existing layers or `"replace"` to reset).',
  '    - **注意**：`maps[0].tiles` 写入全局叠加服务配置，**不会让已打开的客户端自动重建全局叠加层**，需提示用户刷新页面（Cmd/Ctrl-R）。',
  '      **Caveat**: `maps[0].tiles` persists to global overlay services and **does not auto-rebuild overlays in an already-open client tab** — instruct the user to refresh the page (Cmd/Ctrl-R).',
  '  - **在线服务排查顺序（按命中率） / Online Service Diagnostic Order (By Hit Rate)**：① URL 缺 `{z}/{x}/{y}`（裸基地址会使所有请求打到 `GET /` 返回目录 HTML 200 → 静默空白）；② 缺 CORS 头；③ 客户端按 URL 缓存旧结果（改 `?v=2`→`?v=3` 或硬刷新 Cmd-Shift-R）；④ 缩放级别不在金字塔范围（404）；⑤ 视野在覆盖范围外（透明/404，边缘瓦片可能仅 ~12% 不透明）；⑥ 图层叠放/滤镜遮罩（用 `webgis_list_layers` / `webgis_move_layer` / `webgis_set_layer_visibility` 调整，防止 `image_footprints` 面层盖住影像）。无 devtools 时，**服务端请求日志是最可靠证据**。',
  '    ① URL missing `{z}/{x}/{y}` (bare base URL sends every request to `GET /`, returning directory HTML 200 → silent blank layer); ② missing CORS headers; ③ client URL cache (bump `?v=2`→`?v=3` or hard-reload Cmd-Shift-R); ④ zoom outside pyramid range (404); ⑤ viewport outside coverage (transparent/404); ⑥ layer stacking or filter occlusion (adjust with `webgis_list_layers` / `webgis_move_layer` / `webgis_set_layer_visibility` so `image_footprints` does not hide the mosaic). Without devtools, **server request logs are the primary evidence**.',
  '- **分支 2 — 选 `2. MBTiles 切片包` → 直接调用真实 AI 工具加载上图 / Branch 2 — Option `2. MBTiles Tile Package` → Call Real AI Tools Directly**：',
  '  - **（可选）只读预检**：调用 `webgis_list_dataset_layers`（参数：`url` 为本地绝对路径或工作区相对路径，如 `analysis/ortho.mbtiles`），核查 `format: "mbtiles"`、`kind`（`raster-tiles` / `vector-tiles`）、`tile` 元数据（`bounds`、`minzoom`、`maxzoom`、`scheme`、`format`）及多子层矢量 `layers` 列表与阈值状态。',
  '    **(Optional) Read-only pre-check**: call `webgis_list_dataset_layers` (`url`: local absolute or workspace-relative path such as `analysis/ortho.mbtiles`) to inspect `format: "mbtiles"`, `kind` (`raster-tiles` / `vector-tiles`), `tile` metadata (`bounds`, `minzoom`, `maxzoom`, `scheme`, `format`), and vector `layers` / threshold status.',
  '  - **直接加载上图（核心真实工具）**：调用 `webgis_load_dataset`：',
  '    **Direct map loading (primary real tool)**: call `webgis_load_dataset`:',
  '    - 必填参数：`url` = 本地 `.mbtiles` 文件的**绝对路径或工作区相对路径**（如 `analysis/ortho.mbtiles`）。**禁止传入远程 `http(s)://.../*.mbtiles` 地址**（工具明确拒绝远程瓦片归档并要求本地路径）。',
  '      Required parameter: `url` = **local absolute or workspace-relative path** to the `.mbtiles` file (e.g., `analysis/ortho.mbtiles`). **Never pass a remote `http(s)://.../*.mbtiles` URL** (remote tile archives are rejected; local path is required).',
  '    - 可选参数（多子层矢量 MBTiles）：`layer`（单个 source-layer 名）或 `layers`（source-layer 名称数组，如 `["roads","poi"]`）；若有效空间图层超过自动加载阈值（默认 10），工具会返回 `status: "needs_selection"`（`code: "LAYER_SELECTION_REQUIRED"`），此时先用 `webgis_list_dataset_layers` 查名称再用 `layers` 指定加载。',
  '      Optional parameters (multi-sublayer vector MBTiles): `layer` (single source-layer name) or `layers` (array of source-layer names, e.g., `["roads","poi"]`); if effective spatial layers exceed the auto-load threshold (default 10), `webgis_load_dataset` returns `status: "needs_selection"` (`code: "LAYER_SELECTION_REQUIRED"`) — inspect names with `webgis_list_dataset_layers` and reload with `layers`.',
  '  - **本地直读能力与优势 / Native Local Direct-Read Capabilities**：',
  '    - 宿主经内置 `node:sqlite` 只读点查本地文件，**直接绕过浏览器 32MB 上传限制**，原生支持百 MB / GB 级大文件按需直读（不整包载入内存），内置 128MB 瓦片 LRU 与句柄池自动回收；',
  '      The host performs read-only point lookups via built-in `node:sqlite`, **bypassing the 32MB browser upload limit** and supporting hundred-MB / GB-scale archives on demand (never loaded wholly into RAM) with a 128MB tile LRU and managed handle pool;',
  '    - 自动读取 `bounds`、`minzoom`、`maxzoom`、`scheme`（自动完成 TMS Y 轴翻转或直通 XYZ），并自动识别栅格（PNG/JPG/WebP）或矢量瓦片（MVT/PBF，含 gzip 自动解压与缺失 `vector_layers` 采样发现）；',
  '      Automatically parses `bounds`, `minzoom`, `maxzoom`, `scheme` (auto TMS Y-flip or XYZ passthrough), and raster (`png`/`jpg`/`webp`) or vector (`pbf`/MVT with gzip decompression and missing `vector_layers` auto-sampling);',
  '    - 自动注册内部令牌化只读瓦片路由（`/webgis/tiles/<token>/{z}/{x}/{y}.{ext}`，归档缺失瓦片返回 `204 No Content`），保留已有图层叠加并自动展开 GIS 窗口；**无需自启 HTTP 服务、无 CORS 障碍**，且可通过 `webgis_export_project` / `webgis_import_project` 跨会话自动重连本地路径。',
  '      Automatically mounts an internal tokenized tile route (`/webgis/tiles/<token>/{z}/{x}/{y}.{ext}`, returning `204 No Content` for absent tiles), preserves existing layers, and opens the GIS map pane — **no external HTTP server or CORS setup required**, with seamless local-path reconnection via `webgis_export_project` / `webgis_import_project`.',
  '- **两类输出共通的上图核验 / Common Post-Load Verification (Both Branches)**：',
  '  - 加载后调用 `webgis_navigate`（`longitude`、`latitude`、`zoom`）飞至正射中心，再调 `webgis_get_pick`（`refresh: true`）截图核验影像显示、坐标对齐与图层叠放顺序（必要时用 `webgis_move_layer` / `webgis_set_layer_visibility` 调整）。',
  '    After loading, fly to the mosaic center with `webgis_navigate` (`longitude`, `latitude`, `zoom`) and verify rendering, alignment, and stacking via `webgis_get_pick` (`refresh: true`), adjusting layer order/visibility with `webgis_move_layer` / `webgis_set_layer_visibility` if needed.',
  '',
  '### 3.8 产物与复跑 / Artifacts & Re-run QA',
  '- 脚本：`make_thumbs.py`（缩略图 1/8、1/4）、`render.py`（`--z --src --sharp --win --gains`）、`tiles.py`（切瓦片 + z18 降采样）；选 `1. 在线 HTTP 服务` 配套 `tile_server.py` / `magenta_server.py` / `serve_tiles.sh`；选 `2. MBTiles 切片包` 配套 `pack_mbtiles.py`；附 `ortho_README.md`（方法、参数、坐标口径、精度边界与复现步骤）。',
  '  Scripts: `make_thumbs.py` (1/8 & 1/4 thumbnails), `render.py` (`--z --src --sharp --win --gains`), `tiles.py` (tiling + z18 downsampling); for Option `1. Online HTTP Service` include `tile_server.py` / `magenta_server.py` / `serve_tiles.sh`; for Option `2. MBTiles Tile Package` include `pack_mbtiles.py`; ship `ortho_README.md` (method, parameters, CRS/area basis, accuracy bounds, rerun steps).',
  '- 输出：`analysis/` 下 `exif.json`、`image_index.csv`、`polys_dem.json`、`coverage_dissolved.geojson`、`ortho_z18.tif/png`、`ortho_z19.tif/png`、`ortho_z20.tif/png`、`qa_compare.png`、`qa_zoom.png`、`ortho_viewer.html`，以及按客户确认交付的 `ortho/{z}/{x}/{y}.png`（分支 1）或 `ortho.mbtiles`（分支 2）。',
  '  Outputs under `analysis/`: `exif.json`, `image_index.csv`, `polys_dem.json`, `coverage_dissolved.geojson`, `ortho_z18.tif/png`, `ortho_z19.tif/png`, `ortho_z20.tif/png`, `qa_compare.png`, `qa_zoom.png`, `ortho_viewer.html`, plus the confirmed deliverable: `ortho/{z}/{x}/{y}.png` (Branch 1) or `ortho.mbtiles` (Branch 2).',
  '- 每次重跑做四项复核：分支 1 查请求日志 + CORS 响应头，分支 2 查 `webgis_list_dataset_layers` / `webgis_load_dataset` 返回的 `bounds`/`minzoom`/`maxzoom`/状态；两类均执行 `webgis_navigate` + `webgis_get_pick` 截图核验与 OSM 道路/建物叠加比对（`qa_compare.png`），并向用户明确重申精度边界（30 m DEM 下平面 ~1–3 m，无 DSM 时倾斜建筑 2–5 m 视差重影）。',
  '  Four QA checks on every rerun: for Branch 1 verify server request logs + CORS headers; for Branch 2 verify `bounds`/`minzoom`/`maxzoom`/status returned by `webgis_list_dataset_layers` / `webgis_load_dataset`; for both run `webgis_navigate` + `webgis_get_pick` screenshot inspection and OSM road/building overlay comparison (`qa_compare.png`), restating accuracy limits (1–3 m horizontal with 30 m DEM; 2–5 m oblique building parallax without DSM).',
  '',
].join('\n')

interface SkillRegistryLike {
  register?: (entry: {
    name: string
    description: string
    whenToUse?: string
    content: string
    source?: string
    provider?: string
    invocation?: { userInvocable?: boolean; modelInvocable?: boolean }
  }) => (() => void) | void
}

/** 向 DSH `ctx.skills` 动态注册 `gis-assistant` 与 `GIS小助手`（兼容无 skill 插件的裁剪环境）。 / Dynamically register `gis-assistant` and `GIS小助手` into DSH `ctx.skills` (works in trimmed environments without the skill plugin). */
export function registerGisAssistantSkill(ctx: Context): void {
  const mount = (registry: SkillRegistryLike | undefined): (() => void) => {
    if (!registry || typeof registry.register !== 'function') return () => {}
    const disposers: Array<() => void> = []
    const entries = [
      {
        name: GIS_ASSISTANT_NAME,
        description: GIS_ASSISTANT_DESCRIPTION,
        whenToUse: GIS_ASSISTANT_WHEN_TO_USE,
        content: GIS_ASSISTANT_SKILL_CONTENT,
        source: 'runtime',
        provider: 'dsh-duckmap',
        invocation: { userInvocable: true, modelInvocable: true },
      },
      {
        name: GIS_ASSISTANT_DISPLAY_NAME,
        description: 'GIS小助手：通篇理解对话上下文，筛选位置智能数据并给出推荐上图与空间分析选项。',
        whenToUse: GIS_ASSISTANT_WHEN_TO_USE,
        content: GIS_ASSISTANT_SKILL_CONTENT,
        source: 'runtime',
        provider: 'dsh-duckmap',
        invocation: { userInvocable: true, modelInvocable: false },
      },
    ]
    for (const item of entries) {
      try {
        const dispose = registry.register(item)
        if (typeof dispose === 'function') disposers.push(dispose)
      } catch {
        // 严格 kebab-case 校验时跳过中文名注册，保留主名 `gis-assistant` / Under strict kebab-case validation skip the Chinese name and keep the primary name `gis-assistant`
      }
    }
    return () => {
      for (const d of disposers) {
        try { d() } catch { /* ignore */ }
      }
    }
  }

  const dyn = ctx as unknown as {
    get?: (name: string) => unknown
    inject?: (deps: string[], cb: (scoped: Record<string, unknown>) => void) => void
  }
  const direct = dyn.get?.('skills') as SkillRegistryLike | undefined
  if (direct) {
    ctx.effect(() => mount(direct), 'webgis: gis-assistant skill')
    return
  }
  if (typeof dyn.inject === 'function') {
    try {
      dyn.inject(['skills'], (scoped) => {
        const reg = (scoped as { skills?: SkillRegistryLike }).skills
        const scopedEffect = (scoped as { effect?: (fn: () => () => void) => void }).effect
        if (reg && typeof scopedEffect === 'function') {
          scopedEffect(() => mount(reg))
        } else if (reg) {
          mount(reg)
        }
      })
    } catch {
      // 宿主未启用 @deepseek-ai/dsh-skill 时静默跳过 / Silently skip when the host has not enabled @deepseek-ai/dsh-skill
    }
  }
}

async function resolveAgentFilePath(
  rawUrl: string,
  agentId: string | undefined,
  ctx?: Context,
): Promise<string> {
  const cleaned = rawUrl.trim().replace(/^file:\/\//i, '').replace(/^@/, '')
  if (isAbsolute(cleaned) || /^[a-zA-Z]:[\\/]/.test(cleaned)) return cleaned
  const workDir = await resolveSessionWorkDir(ctx, agentId)
  if (workDir) {
    const cand = resolvePath(workDir, cleaned)
    if (existsSync(cand)) return cand
  }
  return resolvePath(process.cwd(), cleaned)
}

function summarizeNumericFields(rows: Array<Record<string, unknown>>, headers: string[]): string[] {
  const sample = rows.slice(0, 50)
  if (sample.length === 0) return []
  const out: string[] = []
  for (const h of headers) {
    let valid = 0
    for (const r of sample) {
      const v = r[h]
      if (typeof v === 'number' && Number.isFinite(v)) valid++
      else if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) valid++
    }
    if (valid >= Math.max(1, Math.ceil(sample.length * 0.5))) out.push(h)
  }
  return out
}

export interface InspectFileResult {
  ok: boolean
  format?: string
  sheets?: unknown
  selectedSheet?: string
  rowCount?: number
  headers?: unknown
  coordColumns?: unknown
  addressColumn?: string
  regionColumns?: unknown
  numericColumns?: unknown
  sampleRows?: unknown
  message?: string
}

/** 零副作用预检本地文件结构。 / Side-effect-free pre-check of local file structure. */
export async function inspectFileForGis(
  args: { url: string; sheet?: string },
  agentId?: string,
  ctx?: Context,
): Promise<InspectFileResult> {
  try {
    const filePath = await resolveAgentFilePath(args.url, agentId, ctx)
    if (!existsSync(filePath)) {
      return { ok: false, message: `文件不存在：${args.url}` }
    }
    const ext = filePath.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? ''
    if (ext === 'xlsx' || ext === 'xls') {
      const buf = await readFile(filePath)
      const wb = parseXlsxBuffer(buf, { sheet: typeof args.sheet === 'string' && args.sheet ? args.sheet : undefined })
      const sel = wb.selected
      const coords = detectCoordColumns(sel.headers)
      const geoCols = detectAddressAndRegionColumns(sel.headers)
      const numCols = summarizeNumericFields(sel.rows, sel.headers)
      return {
        ok: true,
        format: 'xlsx',
        sheets: wb.sheets.map((s) => ({ name: s.name, rowCount: s.rows.length, headers: s.headers })),
        selectedSheet: sel.name,
        rowCount: sel.rows.length,
        headers: sel.headers,
        coordColumns: coords,
        ...(geoCols.addressCol ? { addressColumn: geoCols.addressCol } : {}),
        regionColumns: geoCols.regionCols,
        numericColumns: numCols,
        sampleRows: sel.rows.slice(0, 3),
        message: `Excel 共 ${wb.sheets.length} 个工作表，优选「${sel.name}」（${sel.rows.length} 行，列：${sel.headers.join('、')}）`,
      }
    }
    if (ext === 'csv') {
      const raw = stripBom(await readFile(filePath, 'utf8'))
      const parsed = Papa.parse<Record<string, unknown>>(raw, { header: true, skipEmptyLines: true, dynamicTyping: true })
      const headers = parsed.meta.fields ?? Object.keys(parsed.data[0] ?? {})
      const coords = detectCoordColumns(headers)
      const geoCols = detectAddressAndRegionColumns(headers)
      const numCols = summarizeNumericFields(parsed.data, headers)
      return {
        ok: true,
        format: 'csv',
        rowCount: parsed.data.length,
        headers,
        coordColumns: coords,
        ...(geoCols.addressCol ? { addressColumn: geoCols.addressCol } : {}),
        regionColumns: geoCols.regionCols,
        numericColumns: numCols,
        sampleRows: parsed.data.slice(0, 3),
        message: `CSV 共 ${parsed.data.length} 行，列：${headers.join('、')}`,
      }
    }
    const raw = stripBom(await readFile(filePath, 'utf8'))
    const gj = JSON.parse(raw) as { features?: Array<{ geometry?: { type?: string }; properties?: Record<string, unknown> }> }
    const feats = Array.isArray(gj.features) ? gj.features : []
    const headers = Object.keys(feats[0]?.properties ?? {})
    const rows = feats.slice(0, 50).map((f) => f.properties ?? {})
    const numCols = summarizeNumericFields(rows, headers)
    return {
      ok: true,
      format: 'geojson',
      rowCount: feats.length,
      headers,
      numericColumns: numCols,
      sampleRows: rows.slice(0, 3),
      message: `GeoJSON 共 ${feats.length} 个要素（几何：${feats[0]?.geometry?.type ?? '未知'}），属性列：${headers.join('、')}`,
    }
  } catch (err) {
    return { ok: false, message: `预检文件失败：${err instanceof Error ? err.message : String(err)}` }
  }
}

let geocodeSeq = 0

export interface GeocodeItemsResult {
  ok: boolean
  layerId?: string
  name?: string
  geometryMode?: string
  featureCount?: number
  bbox?: unknown
  message?: string
}

/** 批量地址/政区条目转新图层，并触发客户端打开左侧 GIS 窗口。 / Convert address/admin-area entries into a new layer in bulk and open the client's left-hand GIS window. */
export async function geocodeItemsToLayer(
  args: { layerName: string; items: unknown; geometryMode?: string },
  agentId: string | undefined,
  deps: {
    stateFor: (sessionId?: string) => WebgisState
    getAmapKey: () => string
    bumpActivateGis: (sessionId?: string) => void
  },
): Promise<GeocodeItemsResult> {
  try {
    if (!Array.isArray(args.items) || args.items.length === 0) {
      return { ok: false, message: 'items 必须是非空对象数组' }
    }
    const rawItems = args.items as unknown[]
    const rows = rawItems.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x))
    if (rows.length === 0) return { ok: false, message: 'items 中没有有效记录对象' }
    const headerSet = new Set<string>()
    for (const r of rows) {
      for (const k of Object.keys(r)) headerSet.add(k)
    }
    const headers = [...headerSet]
    const mode: AutoGeometryMode =
      args.geometryMode === 'point' || args.geometryMode === 'polygon' ? args.geometryMode : 'auto'

    const res = await resolveRowsToGeoFeatures(rows, headers, {
      amapKey: deps.getAmapKey(),
      geometryMode: mode,
    })
    const st = deps.stateFor(agentId)
    const id = `result_${++geocodeSeq}_geo`
    const layer = makeResultLayer({
      id,
      name: args.layerName.trim() || '位置图层',
      geojson: res.geojson as unknown as FeatureCollection,
      source: 'gis-result',
    })
    st.layers = appendLayer(st.layers, layer)
    st.pick = null
    deps.bumpActivateGis(agentId)
    return {
      ok: true,
      layerId: layer.id,
      name: layer.name,
      geometryMode: res.resolvedMode,
      featureCount: layer.featureCount,
      bbox: layer.bbox,
      message: `已生成图层「${layer.name}」(${layer.id})：${res.note}。可继续用 webgis_thematic 做分级/分类设色或空间分析。`,
    }
  } catch (err) {
    return { ok: false, message: `地理编码上图失败：${err instanceof Error ? err.message : String(err)}` }
  }
}
