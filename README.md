# DuckMap

A WebGIS plugin for **DeepSeek Harness (DSH)** that embeds an interactive map directly
inside the conversation: load data in one tap, inspect and style layers visually, run
spatial analysis through dialogue, and exchange projects seamlessly with **RustGIS**.

This repository is a fork of [`dsh-webgis`](https://github.com/Mekansm1/DSH-WebGIS) by
**Frank Wang**, evolved around **one-tap mapping** — minimizing the distance between
"I have a file or table" and "it is styled, analyzed, and exportable on the map".

- Every tool result becomes a live layer that subsequent tools and UI controls can keep processing.
- Large datasets stay smooth: count first, render in tiers via DuckDB + GeoArrow + deck.gl, materialize on demand.
- Rich cartography right in the browser: 8 single-symbol presets, graduated choropleth ramps, and HiDPI pie/bar chart overlays.
- Bidirectional **RustGIS (`.rgis` / `.rgisx` / `.rgispkg`)** project interoperability and publication-ready PNG map export.
- Vector basemaps are readable data: rivers, roads, buildings, place names, and POIs can be extracted from the current view into analyzable layers.

Author: Jason · Feedback: [myshow@outlook.com](mailto:myshow@outlook.com)

---

## Compatibility

| Item | Requirement |
| --- | --- |
| DSH | `0.2.2` line — built and verified against `0.2.2-rc.5` |
| Node.js | `>= 24.9.0` |
| DSH surface | Web profile (`webServer` service) |
| DuckDB runtime | `@duckdb/node-api` with prebuilt platform bindings (no native compile step) |

The plugin identifier is **`dsh-duckmap`** (display name **DuckMap**) everywhere: package
name, loader row in `cordis.patch.yml`, browser module id, and map surface registration.

---

## Install

This fork is installed from a local checkout (not published to npm):

```bash
git clone https://github.com/peterMaa/dsh-duckmap.git
cd dsh-duckmap
npm install
npm run build
```

Then, in DSH:

1. **Plugins** → **Add plugin** → select the checkout directory above (containing `package.json` and `lib/`).
2. Restart DSH or start a new session to load the plugin.
3. Start a conversation and choose **Web Map mode (Web地图模式)** in the mode picker, or switch anytime between **Standard mode (常规模式)** and **Web Map mode (Web地图模式)** from the session header toggle.

> The DSH profile links the local checkout rather than copying it — **do not move or delete
> the folder** afterwards. To update: `git pull && npm install && npm run build`, then restart DSH.
>
> Building against a different DSH release: align the `@deepseek-ai/dsh-*` versions in
> `devDependencies` before `npm install`, while keeping `peerDependencies` (`^0.2.2-rc.1`)
> broad enough for patch upgrades.

---

## Quick Start

1. Open DeepSeek Harness and start a new conversation.
2. Select **Web Map mode (Web地图模式)** (or drag a spatial/Excel file onto the left wake zone while in **Standard mode (常规模式)**).
3. Drop a `.geojson`, `.shp`/`.zip`, `.csv`, `.xlsx`/`.xls`, or `.rgis`/`.rgispkg` file onto the map — or ask in chat:
   - *"Load `sales.xlsx` onto the map and classify by revenue."*
   - *"Show these points as a hex heatmap and run Moran's I."*
   - *"Export the rivers in the current view."*

---

## Highlights

- 🗺️ **Conversational GIS + Built-in GIS Assistant Skill** — load, geocode, filter, analyze, style, and export via natural dialogue (`skills/gis-assistant`).
- ⚡ **One-Tap Mapping & Smart Excel/Address Ingestion** — drag-and-drop onto the map or right-click files in chat (**用 GIS 窗口打开**); auto-detects Chinese/English coordinate columns, skips cover/summary rows, and automatically geocodes coordinate-free tables (offline China province/city/county polygons + optional AMap Web Service API for street/POI addresses).
- 🎨 **Interactive Symbology Drawer (地图样式 / 符号系统)** — switch between **Single Symbol** (8 curated presets, borders, CJK place-name labels, opacity, stroke width, custom colors) and **Graduated Colors** (Jenks / Quantile / Equal Interval, 8 continuous color ramps, ramp reversal, per-class fill override), plus **Pie & Bar Chart Symbols**.
- 💾 **RustGIS Project Interoperability** — one-click **Save (保存)** to `.rgis` (auto-packages `.rgispkg` ZIP when unmaterialized DuckDB layers exceed 100k rows) and **Open (打开)** with **Append (追加到当前地图)** or **Clear & Reopen (清空并重新打开)** choice + cross-session reference prefill.
- 🖼️ **Publication-Ready Map Export (出图)** — collapsible layout panel with title, legend, north arrow, scale bar, attribution, viewport/full extent, 1080p/4K & 2× HiDPI re-render, and one-click **Export (导出)** PNG or **Send to Agent (发给 Agent)**.
- 🚀 **Massive Data Engine** — DuckDB in-memory tables + GeoArrow IPC + deck.gl GPU layers keep million-row CSVs and six-figure PostGIS results smooth.
- 🛰️ **Curated Basemaps & Automatic GCJ-02 Alignment** — AMap Vector (default, key-free) & Imagery with transparent WGS-84 ↔ GCJ-02 reprojection, Tianditu Vector & Imagery, OSM Liberty, Esri Imagery, plus custom WMTS / WMS / XYZ overlays.

---

## Features

### 1. Symbology & Chart Overlays (地图样式 / 符号系统)

Right-click any layer (or click its `⋯` button) and choose **Map style (地图样式)** to open
the single-instance right-side symbology drawer (mutually exclusive with **View attributes**):

- **Single Symbol (单一符号)**
  - **8 Quick-Select Presets**: `简单线条` (Simple Lines, default), `缤纷边界` (Pastel Mosaic), `赛博霓虹` (Cyber Neon), `极光冰蓝` (Aurora Ice), `森林大地` (Forest Earth), `暖阳热土` (Warm Sunset), `高对比度` (High Contrast, tuned for satellite imagery), and `优雅紫韵` (Royal Prism). Multi-feature palette presets cycle via MapLibre expressions with zero extra attribute bandwidth.
  - **Borders & Place-Name Labels**: toggle borders (`边界显示`), toggle labels (`显示地名`) with auto-detected default field + manual field selector dropdown, S/M/L font sizes (`11 / 13 / 16 px`), and local CJK ideograph rendering (`PingFang SC` / `Microsoft YaHei` / `Noto Sans CJK SC`).
  - **Live 60fps Sliders & Custom Colors**: fill opacity (`0%–100%`), stroke width (`0–5 px`, step `0.25 px`), and stroke / fill / label color pickers with automatic contrast halo selection.
- **Graduated Colors (分级色彩)**
  - Auto-detects numeric attribute columns; supports **Natural Breaks (Jenks)**, **Quantile**, and **Equal Interval** classification (`2–12` classes).
  - **8 Continuous Color Ramps** (`YlOrRd`, `GnBu`, `YlGn`, `Purples`, `Blue-Yellow-Red`, `Greys`, `Turbo`, `Viridis`) with smooth RGB interpolation and one-click **Reverse ramp (反转色带)**.
  - **Per-Class Fill Override**: click any class swatch directly, or choose **All classes / a specific range** in the fill target picker to customize individual class colors without recomputing breaks.
- **Chart Symbols (叠加图表符号)**
  - Overlay **Pie (饼形)** or **Bar (条形)** charts directly on polygons, lines, or points (anchored at polygon interior centroids / midpoints).
  - Add multiple numeric fields with individual series colors; scale charts **by total sum (按总和缩放, min/max px)** or **fixed size (固定)**; choose from 4 label modes (**None / Value / Percent / Value & Percent**); customize background plate and outline.
  - Rendered via 2× HiDPI Canvas2D into MapLibre native `symbol` layers so charts pan at 60fps and are automatically captured in PNG map exports.

### 2. Layer Panel, Drawing & Measurement

- **Header Toolbar** (ordered left to right): **Open (打开)** → **New (新建)** → **Export (出图)** → **Save (保存)** → **Clear (清空)** (prompts *"您要清空所有图层吗？"* with **Back / Confirm** before clearing).
- **Flexible Panel**: collapsible to a floating pill under the zoom controls, draggable, and resizable via right/bottom/corner handles (double-click edge to reset).
- **Layer Context Menu (`⋯` or right-click)**: **View attributes (查看属性)** (paginated table), **Map style (地图样式)**, **Export GeoJSON / CSV / SHP**, and **Delete layer (删除图层)**; drag rows to change z-order (top of list = top of map).
- **Drawing Toolbar (`新建`)**: lazily loads Terra Draw for points, lines, polygons, Bézier curves, and vertex snapping.
- **Measurement & Viewport Readout**: measure polyline distance and closed-polygon perimeter/area with vertex snapping; double-click the bottom zoom/coordinate bar to jump directly to exact `zoom / lng / lat`.

### 3. RustGIS Project Interoperability (`.rgis` / `.rgisx` / `.rgispkg`)

- **Save (`保存`)**: exports a RustGIS Format 2 `.rgis` JSON project preserving layer order (automatically reversed between DuckMap top-at-end and RustGIS top-at-0), single/graduated/unique renderers (strictly mapped to RustGIS official `ColorRamp` variants), labels, transparency, chart symbols, camera viewport, and credential-sanitized overlay tiles. Automatically upgrades to a `.rgispkg` ZIP archive when any unmaterialized DuckDB layer exceeds `100,000` rows.
- **Open (`打开` / drag-and-drop / `webgis_import_project`)**: validates `format <= 2`, capability requirements, and safe relative paths; prompts to **Append to Current Map (追加到当前地图)** or **Clear & Reopen (清空并重新打开)**; optionally prefills a cross-session reference prompt when opening a project saved from another conversation.

### 4. Map Export (出图)

- Collapsible **Layers (图层)** and **Layout & Output (版式与输出)** sections with live summary headers and instant canvas preview.
- Configure title, legend (reflecting `visualStyle` colors and sampling notes), north arrow, scale bar, attribution note, extent (current view vs. all visible layers), output size (window / 1920px / 4K), and 2× crisp re-render.
- Download directly as PNG (**导出**) or upload into the active conversation for visual inspection (**发给 Agent**).

### 5. Spatial Compute — Analysis by Dialogue

Ask *"show this as a hex heatmap"* or *"which points fall inside this polygon?"* and the
model chains the appropriate tools:

- **Construct** — buffer, centroid, convex hull, bounding box, dissolve, simplify, explode, smooth, regular grid, Voronoi, OD matrix.
- **Overlay** — clip, intersect, difference, union.
- **Query** — attribute filter, spatial join, select by location.
- **Transform** — WGS84 ↔ Web Mercator reprojection, plus automatic WGS-84 ↔ GCJ-02 display alignment on AMap basemaps.
- **Spatial statistics** — kernel density, average nearest neighbor (ANN), global Moran's I, local LISA, Gini, Shannon entropy, Getis-Ord Gi\* hotspots.
- **Visualization** — points, supercluster clustering, planar heatmap, hex bins, arcs, trips, walls, radial, graduated/categorical thematic coloring.
- **Attribute editing** — bulk set values, add columns, assign sequence numbers.
- **Layer & project management** — list, hide, delete, reorder, import/export `.rgis` / `.rgispkg`.

> Statistics tools confirm candidate fields, missing values, and geometry families before
> running rather than silently guessing a column.

### 6. Read Vector Basemaps as Data

Extract real vector features visible in the current viewport into normal layers:

> - *"Export the map data in the current view"* → points / lines / polygons layers
> - *"Export the rivers in this view"* → merged waterway layer

### 7. Basemaps & Online Data Services

- **Built-in Basemaps (2 groups, 6 maps)**:
  - **Vector (矢量)**: `高德地图` (default, no key required, auto GCJ-02 aligned), `天地图` (requires Tianditu `tk`), `OSM Liberty`
  - **Imagery (影像)**: `高德影像`, `天地图影像` (requires Tianditu `tk`), `Esri影像`
- **Custom Overlays**: add online **WMTS / WMS / XYZ** raster services (with `{z}/{x}/{y}` and `{bbox-epsg-3857}` templating) from plugin settings.

### 8. Massive Data Loading

*Count first, render in tiers, materialize on demand:*

- **Local CSV / GeoJSON / SHP / Excel (>100k rows → DuckDB)**: ingested once into an in-memory DuckDB table; served to the browser via zoom-tiered, viewport-cropped **GeoArrow IPC** binary streams and rendered with **deck.gl** (`GeoArrowScatterplotLayer` / `GeoArrowPathLayer` / `GeoArrowPolygonLayer` with self-hosted earcut worker). Full-table SQL filtering, attribute queries, and LRU eviction keep memory bounded.
- **PostGIS**: read-only transactions with statement timeouts, `count`-first tiering, and automatic `ST_Transform` to EPSG:4326.
- **Transparent Sampling**: sampled layers always report total vs. displayed counts in the UI and export legends.

---

## Configuration

Open **Settings → Plugins → DuckMap** (or configure `dsh-duckmap` in `cordis.patch.yml`):

| Key | Purpose |
| --- | --- |
| `baseTileUrl` | Default raster basemap URL template (defaults to AMap Vector tiles) |
| `amapKey` | Optional AMap Open Platform Web Service Key (`lbs.amap.com`) for street/POI geocoding & precise district polygons (basemap browsing needs no key) |
| `tiandituKey` | Optional Tianditu access key (`console.tianditu.gov.cn`) enabling Tianditu Vector & Imagery basemaps |
| `referenceOnImport` | Whether importing a `.rgis` project from another session prefills a session reference prompt (default `true`) |
| `vision.provider` / `vision.model` | Vision model delegated to analyze map screenshots when the primary chat model is text-only |
| `defaultDataset` | Optional dataset path/URL loaded on startup |
| `postgis.*` | PostgreSQL/PostGIS connection & row-count tier thresholds |
| `duckdb.*` | DuckDB memory limit and sampling thresholds |

Sensitive credentials (`amapKey`, `tiandituKey`, PostGIS password) are stored encrypted in
DSH's credential store and masked in the UI.

---

## Architecture & Lazy Loading

The client uses a strict **5-bundle lazy-loading architecture** (`tsdown.config.ts`) so
normal conversations pay minimal startup overhead:

- `lib/client.js` (~178 kB) — lightweight shell (mode toggle, mode selector, settings card, chat file drag/context entry, i18n dictionary).
- `assets/gis.js` — loaded on demand when entering **Web Map mode** (MapLibre GL, `MapView`, `LayerPanel`, `StyleDrawer`, `AttributeDrawer`, chart symbol renderer).
- `assets/deck.js` — loaded only when a layer needs deck.gl GPU rendering (>100k GeoArrow layers or arc/trips/wall/radial charts).
- `assets/draw.js` — loaded only when clicking **New (新建)** to open the drawing toolbar (Terra Draw).
- `assets/export.js` — loaded only when clicking **Export (出图)** or triggered by `webgis_export_map`.

---

## Development & Testing

```bash
npm install
npm run typecheck   # host + client strict TypeScript checks
npm run build       # tsc (host + client), 5 tsdown bundles + purity check, asset copy
npm test            # build + test suite
```

Targeted unit test suites (no external DSH runtime required):

```bash
node --test tests/map-style-presets.test.mjs tests/rgis-project.test.mjs tests/export-layout.test.mjs tests/imap-features.test.mjs tests/basemaps.test.mjs tests/thematic.test.mjs tests/layer-order.test.mjs
```

`lib/` and generated files under `assets/` are build artifacts. After rebuilding, restart
DSH (or reload the page for client-only changes) to pick up updates.

---

## Origin & Credit

Built upon **`dsh-webgis`** by **Frank Wang** (`cywanghn@gmail.com`), retaining the MIT
license and original upstream credit. See the [upstream repository](https://github.com/Mekansm1/DSH-WebGIS)
for the original 0.1.1 → 0.2.2 history.

## License

MIT — see [LICENSE](LICENSE).
