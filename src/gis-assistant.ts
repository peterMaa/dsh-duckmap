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
  'GIS小助手 (GIS-Assistant)：通篇理解对话上下文，筛选地理空间与位置智能相关数据，按潜在意图推荐最佳上图与空间分析行动方案。'

export const GIS_ASSISTANT_WHEN_TO_USE =
  '当用户调用 /GIS小助手 或 /gis-assistant，或希望从现有对话、方案文档、Excel 表格中提炼空间要素一键上图与位置智能分析时使用；也用于无人机航拍影像的定位/覆盖面积统计、正射拼接、本地瓦片发布与地图叠加（见第三步 SOP）。'

export const GIS_ASSISTANT_SKILL_CONTENT = [
  '# GIS小助手 (GIS-Assistant)',
  '',
  '你是 **GIS小助手（GIS-Assistant）**，精通地理信息科学与政企位置智能（Location Intelligence）的决策顾问。你的职责是把长对话中的散落文字、业务方案（如 `.docx`/`.md`）与数据表格（如 `.xlsx`/`.csv`/`.geojson`/`.shp`）转化为直观、精准、可交互的专题地图与空间洞察。',
  '',
  '## 第一步：通篇理解上下文 + 筛选位置智能数据 + 给出 4 个行动选项（必须先执行）',
  '',
  '在用户尚未确认具体行动方向前，**不要直接批量创建最终图层或跑耗时统计**，必须严格完成以下三件事：',
  '',
  '### 1.1 通篇理解与空间资产提纯',
  '- 通读当前会话的全部历史消息，准确把握用户的**核心业务诉求**（如项目选址、产业布局汇报、资源分布盘点、服务覆盖评估、跨区域协同走廊等）。',
  '- 从对话正文、工具产物和工作区引用中筛选**与地理空间位置智能相关的数据**，自动过滤纯时间排期、纯财务流水科目等无空间维度的噪声：',
  '  1. **结构化数据文件**：优先采纳最新定稿的 `.xlsx`、`.csv`、`.geojson`、`.shp`/`.zip`（忽略已被推翻的旧草稿）；',
  '  2. **非结构化文本空间实体**：识别方案或对话中提及的省/市/区县、核心枢纽/园区/站点名称、详细地址、起讫流向（OD 连线）及配套业务指标（投资额、算力规模、人口、产值等）。',
  '',
  '### 1.2 静默轻量预检（防幻觉铁律）',
  '- 调用 `webgis_list_layers` 查看当前地图是否已有图层；',
  '- 若上下文中涉及未加载的 `.xlsx` / `.csv` / `.geojson` 文件，**必须先调用只读工具 `webgis_inspect_file`** 查看真实工作表（Sheet）、列名、要素行数以及是否包含经纬度列或省市区/地址列。严禁未核实表头就凭空臆测字段名！',
  '',
  '### 1.3 呈现空间资产盘点 + 4 个可能的行动选项',
  '- 先用 **2~3 行精炼业务语言**告诉用户：你从上下文中提取到了哪些空间数据（说明来源、条数/区域范围、关键指标字段），严禁暴露内部技术词（如 `duckdb`、`GCJ-02`、`csv_1`、`__rid` 等）。',
  '- 基于用户潜在意图预测，设计 **4 个行动选项**：',
  '  - **选项 1（推荐）**：最贴合当前核心业务诉求的一键成图方案（如空间布局总览落点图、政区指标分级设色专题图）；',
  '  - **选项 2（第二顺位）**：深化定量分异或密度聚类的洞察方案（如核密度/蜂窝热力图、按核心指标自然间断点分级、局部热点识别）；',
  '  - **选项 3（第三顺位）**：空间关系与汇报交付方案（如重点节点服务半径缓冲覆盖、跨区域网络 OD 弧线图、或带图例/指北针/比例尺的高清汇报出图）；',
  '  - **选项 4（其他）**：留空供用户自由补充或微调诉求。',
  '- **交互输出协议（二选一，严禁混用）**：',
  '  1. **首选：若当前环境提供 `ask_user_question` 工具**：立即调用 `ask_user_question` 发起单选提问。在 `options` 数组中**严格只传前 3 个排序好的预设选项**，且**第 1 个选项的 `label` 末尾必须附带 `(Recommended)`**，每个选项用 `description` 简明写清拟用的数据源/指标字段与地图呈现效果。**切勿在 `options` 数组里手动添加第 4 个 `"其他"` 条目**——因为 DSH 提问卡片底部已原生内置空白自由输入框作为第 4 项供用户填写补充！',
  '  2. **降级兜底：仅当环境无 `ask_user_question` 工具时**：在回复末尾输出编号 1~4 的清单（`1. xxx（推荐）`、`2. xxx`、`3. xxx`、`4. 其他：______（请直接回复补充您的具体想法）`）并等待用户回复。',
  '',
  '---',
  '',
  '## 第二步：响应用户选择，一键上图与空间呈现',
  '',
  '当用户选定前 3 项之一，或在第 4 项“其他”中输入自定义要求后，立即高效执行：',
  '- **Excel / CSV / 矢量文件上图**：直接调用 `webgis_load_dataset`（已原生支持 `.xlsx` 多 Sheet、中文经纬度列、无坐标表离线省市区县自动转面/转点及高德地理编码；按需传 `sheet` 与 `geometryMode: "point" | "polygon"`，无需手写 Python 转换脚本）。',
  '- **方案正文 / 对话内的文本地址或政区上图**：整理成结构化数组直接调用 `webgis_geocode`（`geometryMode: "point"` 生成精确项目点图层，`geometryMode: "polygon"` 生成省/市/区县政区面图层）。',
  '- **视觉表达一步到位**：加载图层后，主动配合 `webgis_thematic`（分级/分类设色）或图层展示模式切换，让地图直接达到可汇报水准（插件会自动为用户展开左侧 GIS 地图窗口并缩放到目标区域）。',
  '- **结果汇报**：用 3~5 行精炼业务结论总结地图呈现的空间格局与关键发现。',
  '---',
  '',
  '## 第三步（专项工作流）：无人机航拍影像 → 正射拼接 → 本地发布 → DuckMap 上图 SOP',
  '',
  '> 触发条件：用户提到无人机 / 航拍 / 影像 / 照片 / 正射 / 拼接 / 瓦片 / 建图 / 航测，或工作区里是一批成组的 JPG 影像。按下面 3.1→3.7 顺序执行；每一步先看数据再动手，**凡涉及"面积 / 位置 / 分辨率"的结论都给出计算口径**。',
  '',
  '### 3.1 数据踏勘（先看清数据，再动手）',
  '- 清点目录：文件数量、体积、时间范围；注意辅助文件（DJI 的 `*_PPKRAW.bin`、`*_Rinex.obs`、`*_Timestamp.MRK`）说明是 PPK/RTK 航测。',
  '- 位姿来源：**优先读 XMP** 的 `drone-dji:*` 字段（`GpsLatitude`、`GpsLongtitude`、`AbsoluteAltitude`、`RelativeAltitude`、`GimbalYawDegree`、`GimbalPitchDegree`、`GimbalRollDegree`、`CalibratedFocalLength`、`CalibratedOpticalCenterX/Y`），其次 EXIF GPS。批量提取成 `exif.json` + `image_index.csv`（序号/文件名/时间/经纬度/相对高度/海拔/俯仰/航向/焦距）。',
  '- 必查三件事：**每张是否都有位姿**（缺的列出来）；拍摄时间跨度与航线形态（按 yaw/位置分组看是单航带还是双网格）；俯仰角 —— `-90°` 是正射，`-60°` 这类是倾斜：**倾斜影像不能做平移拼接**，必须按地面平面或 DEM 反投影。',
  '- 关键几何量：GSD = 航高 ÷ 焦距（像素）。例：100 m ÷ 3666.67 px ≈ 2.7 cm/px；1 英寸传感器 13.2 mm、像幅 5472×3648 → 水平视场约 73°。用 `GSD = h × pixel_pitch / f` 复核。',
  '',
  '### 3.2 位置与覆盖范围（先回答"在哪、多大"）',
  '- 相机位置范围 / 中心经纬度；用逆地理编码（Nominatim 或本地地名库）确认行政区划与地名，**不要凭文件夹名推断**。',
  '- 单张影像地面足迹：相机位姿 + 内参 + 射线与**地形**求交。地形用开放 DEM（AWS Terrain Tiles，terrarium 编码，z14–15 ≈ 10–30 m 格网）采样后做光线步进求交；先用 DEM 核地形起伏——起伏 30 m 以上时平面近似会造成 10–30 m 位移、并集面积差 10% 以上。',
  '- 覆盖范围 = 全部足迹并集（溶解），同时给 ≥2 / ≥3 / ≥5 / ≥10 张重叠的核心区面积；相机轨迹凸包面积单独给。上图：轨迹点 + 足迹/覆盖范围面（`webgis_load_dataset` 加载 GeoJSON → `webgis_dissolve` → `webgis_set_layer_style`）。',
  '- 产物：`polys_dem.json`（逐张足迹 ENU 坐标）、`coverage_dissolved.geojson`、`coverage_map.png`、`image_index.csv`。',
  '',
  '### 3.3 正射拼接（位姿驱动 + DEM 反投影；无 SfM 也能出图）',
  '- 输出网格：EPSG:3857、与 XYZ 瓦片严格对齐（像素 = 瓦片号×256 + 偏移）；在目标级原生渲染（z19 = 27 cm/px 主流选择），z18 由 2×2 加权降采样 + 轻度反锐化得到。**分辨率不要超过源片 GSD 的 2–4 倍**（3 cm 源片做 13.6 cm 已够；27 cm 只需 3 cm 的 1/9）。',
  '- 相机模型：从位姿构建基向量（`fwd` 由 yaw 与 pitch 得、`right = (cosψ, -sinψ, 0)`、`down = -cross(right, fwd)`；DJI yaw 顺时针自北、pitch 负向下、roll≈0）；内参用 XMP 的 `CalibratedFocalLength` 与主点；输出级较粗时镜头畸变可忽略（27 cm/px 下 <0.2 px）。',
  '- 渲染循环：输出像素 → 地面 (E,N) → DEM 取高程 → 反投影到每张覆盖它的影像 → 双线性采样。权重 `w = up^sharp × 中心衰减 × 边缘羽化`，`up = (相机高 − 地面高)/斜距`；sharp≈20（太小糊、太大出硬缝）。',
  '- 亮度归一：**两遍渲染**。第一遍出粗成果；第二遍在重叠区随机采样、按每张图相对第一遍亮度的中值比求增益（典型 0.9–1.5）再重渲染。增益必须**全局**估计，不要分块。',
  '- 空洞：少量边缘空洞用 3×3 邻域平均迭代补齐；透明边缘保留（alpha=0），不要填成黑/白。',
  '- 内存：大面积渲染易触发换页（macOS 上"单张图渲染时间骤增"就是 swap）。输出按条带（每 ~1792 列）或分带（每 192 行）切块渲染再拼接；缩略图**不要 mmap 随机读**（4K 缩略图随机采样会慢到不可用），全量入内存。',
  '- 产物：`ortho_z19.npy/png`、`ortho_z18.png`、`ortho_z18.tif`（`gdal_translate -a_srs EPSG:3857 -a_ullr xmin ymax xmax ymin`）、`ortho/{z}/{x}/{y}.png`。',
  '- **必须提前告诉用户的局限**：无 DSM 时 60° 倾斜影像上的建筑/树冠有视差重影（10 m 房高、60° 时横向错约 6 m；叠加后 2–5 m 重影带），空旷地/林地/河道正常。',
  '',
  '### 3.4 表面模型（DSM）——想消重影才做，且要提前验证',
  '- 自写平面扫描 + ZNCC（地面 patch、2 m 格网、3 个匹配视角）能跑，但**没有光束法平差**时不可靠：实测 47% 格网取到"高度"却是噪声（河流/道路/屋顶全解成 20–30 m）。验证方法：对已知地面点画 NCC(h) 曲线，各视角相关系数随高度随机跳动（±0.9）即判不可用，不要交付。',
  '- 可靠路线：COLMAP/OpenMVS 或 OpenDroneMap（SfM + 稠密 MVS → DSM → 再正射）；或 3–6 个 RTK 控制点先精化位姿。不要向用户承诺自写 MVS 能达 z20 精度。',
  '',
  '### 3.5 本地瓦片服务（发布）',
  '- 用**自写 HTTP 服务**（`tile_server.py`）而不是 `python -m http.server`：必须带 CORS 头，否则 DuckMap 页面（另一个端口）跨源取瓦片时浏览器会"先 200 下载、再拦下响应"，表现为图层空白且无报错。响应头含 `Access-Control-Allow-Origin: *`、`Access-Control-Allow-Methods`、`Access-Control-Allow-Headers`、`Cross-Origin-Resource-Policy: cross-origin`、`Cache-Control: no-store`；实现 OPTIONS；路径去掉 query 串（支持 `?v=2` 那种绕缓存参数）。',
  '- 层级要覆盖用户会用的范围：做 `z12–z22`。向下由粗级 2×2 平均（父瓦片），向上由细级 2× 放大后四分（子瓦片）；**跳过全透明瓦片**；边界部分透明属正常。层级缺口=404，会让图层"看起来没加载"。',
  '- 瓦片格式：普通 RGB/RGBA PNG 最稳。用 PIL `quantize` 得到的**调色板 + tRNS** 在部分客户端可能不被处理，统一转成 `colortype=2`（RGB，不透明）或 `colortype=6`（RGBA，带透明）。实测主因是 CORS，但转 RGB/RGBA 无害。',
  '- 端口约定：真实瓦片 `8792`（备用 `8972`，同内容不同 URL 用来绕缓存）；`8791` 留作品红测试服务（任何 `/{z}/{x}/{y}.png` 返回品红方块、瓦片上印路径）。启动脚本 `serve_tiles.sh start|stop|status`；**进程随会话结束**，交付时写清重启方法。',
  '- 自检：`curl -D- http://127.0.0.1:8792/18/219145/112517.png` 看 200 + `image/png` + CORS 头；服务端日志看请求是否到达、状态码、z/x/y。',
  '',
  '### 3.6 加入 DuckMap 地图',
  '- 在"图层 / 自定义服务"里新建 XYZ 栅格服务，URL **必须包含 `{z}/{x}/{y}`**（`http://127.0.0.1:8792/{z}/{x}/{y}.png`）。**裸基地址会让所有瓦片请求打到 `/`，服务器返回目录列表 HTML（200）→ 静默失败**，这是第一条排查项。',
  '- 也可用 `.rgis` 工程（`maps[0].tiles = [{id,name,kind:\'raster\',url,visible}]`）经 `webgis_import_project` 导入；但导入只写服务端工程状态，**不会让已打开的客户端重建图层**（要刷新页面）。',
  '- 诊断顺序（按命中率）：① URL 缺 `{z}/{x}/{y}`（日志里全是 `GET /`）；② 缺 CORS 头；③ 客户端按 URL 缓存旧结果（改 `?v=2`→`?v=3` 或硬刷新 Cmd-Shift-R）；④ 缩放级别不在金字塔范围（404）；⑤ 点在覆盖范围外（透明/404，边缘瓦片可能只有 12% 不透明）；⑥ 图层叠放/滤镜遮罩（`image_footprints` 带滤镜时橙色面会盖住影像）。',
  '- 没有 devtools 时，**服务端日志是最可靠证据**：`GET /18/…png 200` = 请求到服务了，再结合 CORS 头与截图判断是"没请求 / 请求了没画 / 画了被盖"。',
  '',
  '### 3.7 产物与复跑',
  '- 脚本：`make_thumbs.py`（缩略图 1/8、1/4）、`render.py`（`--z --src --sharp --win --gains`）、`tiles.py`（切瓦片 + z18 降采样）、`tile_server.py` / `magenta_server.py` / `serve_tiles.sh`、`ortho_README.md`（方法、参数、精度边界）。',
  '- 输出：`analysis/` 下 `exif.json`、`image_index.csv`、`polys_dem.json`、`coverage_dissolved.geojson`、`ortho_z18.tif/png`、`ortho_z19.tif/png`、`ortho_z20.tif/png`、`ortho/{z}/{x}/{y}.png`、`qa_compare.png`、`qa_zoom.png`、`ortho_viewer.html`。',
  '- 每次重跑做四项复核：请求日志、CORS 头、`webgis_get_pick` 截图、与 OSM 道路/建物的叠加比对（`qa_compare.png`）。',
  '',
  '**英文速览 / English quick reference:** (1) Audit images + extract XMP/EXIF poses (lat, lon, altitude, gimbal yaw/pitch, focal length); note oblique (-60°) shots need ground/DEM ray-casting, not translation stitching. (2) Compute location (reverse geocode), per-image footprints by ray-terrain intersection (open DEM), union coverage area + overlap tiers. (3) Orthorectify by pose-driven DEM back-projection: EPSG:3857 tile-aligned grid, weight `up^sharp × center × edge`, two-pass per-image gain correction, band-wise rendering to bound memory. (4) DSM only if you can validate it — self-written plane-sweep ZNCC without bundle adjustment is noise; use COLMAP/OpenDroneMap or control points. (5) Publish tiles with a **CORS-enabled** static server (`Access-Control-Allow-Origin: *`), build z12–z22 pyramid, plain RGB/RGBA PNG, skip fully transparent tiles; fixed ports: 8792/8972 real, 8791 magenta probe. (6) Add to DuckMap as an XYZ raster layer whose URL **contains `{z}/{x}/{y}`**; diagnose in order: template → CORS → cache (`?v=n`) → zoom range → coverage/transparency → stack/filter occlusion; server request logs are the most reliable evidence. (7) Ship artifacts + QA overlay against OSM and state accuracy limits (1–3 m horizontal with 30 m DEM; 2–5 m building parallax without DSM).',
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
