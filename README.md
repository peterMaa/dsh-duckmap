# DuckMap for DeepSeek Harness (dsh-duckmap)

**English** | [简体中文](./README.zh-CN.md)

**DuckMap (`dsh-duckmap`) is an open-source (MIT) DuckDB + WebGIS plugin for DeepSeek Harness (DSH) that embeds an interactive spatial analysis workbench directly inside the conversation** — load data in one tap, inspect and style layers visually, run spatial analysis through natural dialogue, and exchange projects with RustGIS.

## Why DuckMap

- **Conversation-to-map workflow** — every tool result becomes a live map layer that subsequent tools and UI controls can keep refining, so AI-driven spatial analysis stays directly verifiable on the map.
- **Local-first large-data engine** — DuckDB + GeoArrow + deck.gl render 100k+ row layers in tiers; local files and PostGIS / DuckDB sources are read directly on your machine, with no DuckMap cloud service.
- **Desktop-grade cartography in the browser** — single-symbol presets, graduated choropleth ramps, HiDPI pie/bar chart overlays, 3D Tiles, animated trajectories, swipe compare, and publication-ready multi-layout PNG export.
- **SQL Console, notebooks & dashboards** — edit `.sql`, `.nb`, and `.dash` documents inside the map, mount workspace files as read-only tables, and send SQL results straight onto the map.

## Quick Install

**From npm (recommended):**

```bash
npm install dsh-duckmap
```

The package is published to the public npm registry as **`dsh-duckmap`** — no authentication is required to install.

**From source (local development build):**

```bash
git clone https://github.com/peterMaa/dsh-duckmap.git
cd dsh-duckmap
npm install
npm run build
```

Then register the plugin in DeepSeek Harness: open **Plugins → Add plugin** and select the checkout directory (containing `package.json` and the built `lib/`), then restart DSH or open a new session.

> DSH links the local checkout directory directly rather than copying it — **do not move or delete the folder** after adding it. To update: run `git pull && npm install && npm run build`, then restart DSH.
>
> For local development: `npm run typecheck`, `npm run build`, and `npm test` (full build + unit and integration tests) run without an external DSH runtime.

## Quick Start

1. Open DeepSeek Harness, start a new conversation, and switch to **Web Map mode** from the mode picker (or drag a spatial/tabular file onto the left wake zone while in **Standard mode**).
2. Drop data onto the map — `.geojson`, `.shp`/`.zip`, `.csv`, `.xlsx`/`.xls`, `.rgis`/`.rgispkg`, `.html`, images/MP4, or `tileset.json` — or just ask in chat:
   - *"Load `sales.xlsx` onto the map and classify by revenue."*
   - *"Show these points as a hex heatmap and run Global Moran's I."*
   - *"Extract the rivers in the current map view as a layer."*
3. Refine layers in the **Layer Panel** (symbology, filters, definition queries), run spatial analysis in dialogue, then save the project or export a publication-ready map.

## Feature Highlights

- **Mapping & symbology** — single-symbol presets, graduated colors (Jenks / Quantile / Equal Interval, 8 ramps, reversal, per-class overrides), pie/bar chart overlays, labels, coincident-point clustering, `TripsLayer` trajectory playback, and OGC 3D Tiles rendering with a self-hosted Draco WASM decoder.
- **Data sources & formats** — drag-and-drop files (CSV/TSV, Excel, GeoJSON/GeoJSONL, Shapefile, FlatGeobuf, GeoPackage, GPX, KML/KMZ, TopoJSON, GeoParquet, Trips JSON), online services (WMS/WMTS/OGC/ArcGIS, public S3/GeoParquet, 3D Tiles), read-only PostGIS and DuckDB files, local MBTiles/PMTiles tiles, and DSH workspace-tree drag with host-path loading.
- **Spatial analysis by dialogue** — construct (buffer, centroid, convex hull, dissolve, simplify, Voronoi, OD matrix), overlay (clip, intersect, difference, union), query (attribute filter, spatial join, select by location, basemap feature extraction), reprojection with AMap GCJ-02 alignment, and spatial statistics (kernel density, ANN, Global Moran's I, LISA, Gini, Shannon entropy, Getis-Ord Gi*).
- **SQL Console, notebooks & dashboards** — `.sql` query files, `.nb` notebooks (SQL + Markdown cells, result snapshots, charts, export), and `.dash` dashboards; mount workspace CSV/TSV/Parquet/GeoParquet/JSON/NDJSON/XLSX/DuckDB files as read-only tables; probe online services; send query results to the map as live layers.
- **Selection, query & layer governance** — collapsible tool strip with point/box/lasso spatial selection, SQL `WHERE` attribute selection, distance/area measurement, attribute table drawer, layer groups, `0–24` zoom visibility ranges, selectability locks, and persistent SQL `WHERE` definition queries shared across rendering, tables, exports, statistics, and AI tools.
- **Compare, export & settings** — multi-layer swipe compare with synchronized dual maps; publication-ready multi-layout PNG export; `.rgis` / `.rgispkg` project save and load with basemaps, groups, styles, and filters; global settings center for basemap schemes, online services, DB sources, 3D Tiles keys, and vision model, with credentials stored encrypted in DSH.
- **Lazy-loaded client** — 8 on-demand bundles keep standard chat sessions light; the map, deck.gl, 3D Tiles, drawing, export, SQL Console, and dashboard code load only when used.

## Compatibility

| Item | Requirement |
| --- | --- |
| Plugin version | `0.3.3` |
| DSH | `0.3.0` line — built and verified against `0.3.0-rc.1` |
| Node.js | `^24.22.3 \|\| >=26.13.1` |
| DSH surface | Web profile (`webServer` service) |
| DuckDB runtime | `@duckdb/node-api` with prebuilt platform bindings (no native compile step) |

The npm package name, plugin row id, browser module ids, and display name **DuckMap** all use the same identity.

## FAQ

### What is `dsh-duckmap`?
`dsh-duckmap` (DuckMap) is an open-source (MIT) DuckDB + WebGIS plugin for DeepSeek Harness. It adds **Web Map mode** to DSH: an interactive MapLibre GL + DuckDB workbench with layer styling, spatial selection and measurement, SQL Console / notebooks / dashboards, built-in spatial analysis tools callable in dialogue, and publication map export.

### Does my data get uploaded anywhere?
No. Local files are read on the DSH host and processed by the local DuckDB engine; PostGIS / DuckDB connections are read-only and direct. The plugin has no DuckMap cloud backend. Network requests occur only for services you use or configure — basemap tiles, online map services, geocoding, 3D Tiles — and for anonymous telemetry (see below). Chat content follows your DSH / LLM provider's data policy.

### Is telemetry on by default, and how do I turn it off?
Yes. Since `0.3.1`, minimal anonymous metrics (such as tool-call success rates) are collected by default (opt-out). A one-time notice appears on first entry to Web Map mode, and you can disable telemetry instantly in **Settings → Plugins → DuckMap → Help Improve** (`telemetry`), where privacy data deletion is also available.

### Which formats and DSH / Node versions are supported?
- **Files**: CSV/TSV, Excel (`.xlsx`/`.xls`), GeoJSON/GeoJSONL, Shapefile (`.shp`/`.zip`), FlatGeobuf, GeoPackage (`.gpkg`), GPX, KML/KMZ, TopoJSON, GeoParquet, Trips JSON, DuckDB files, local MBTiles/PMTiles tiles, `.rgis`/`.rgisx`/`.rgispkg` projects, HTML/image/MP4 panes, and 3D Tilesets (`tileset.json`).
- **Versions**: plugin `0.3.3`; DSH `0.3.0` line (built and verified against `0.3.0-rc.1`); Node.js `^24.22.3 || >=26.13.1`.

## Configuration

Open **Settings → Plugins → DuckMap** (or configure `dsh-duckmap` in `cordis.patch.yml`):

| Key | Purpose |
| --- | --- |
| `baseTileUrl` | Default raster basemap URL template (defaults to AMap vector tiles) |
| `amapKey` | Optional AMap Web Service Key (`lbs.amap.com`) for street/POI geocoding and administrative polygons |
| `tiandituKey` | Optional Tianditu browser key (`console.tianditu.gov.cn`) for Tianditu vector and imagery services |
| `cesiumIonToken` / `googleMapsApiKey` | Optional 3D Tiles credentials managed centrally in the plugin settings center |
| `referenceOnImport` | Prefill a cross-session reference prompt when importing a `.rgis` project from another session (default `true`) |
| `vision.provider` / `vision.model` | Vision model delegated to inspect map screenshots when the primary chat model is text-only |
| `defaultDataset` | Optional dataset path or URL loaded on startup |
| `postgis.*` / `datasources` | PostgreSQL/PostGIS and DuckDB data source profiles and row-count clustering thresholds |
| `duckdb.*` | DuckDB memory limit and sampling thresholds |
| `telemetry` | On by default (opt-out); minimally collects anonymous metrics, shows a one-time notice on first Web Map entry, and supports instant opt-out and privacy deletion in settings |

Sensitive credentials (`amapKey`, `tiandituKey`, 3D Tiles tokens, database passwords) are stored encrypted in DSH's credential store and masked in the UI.

## Changelog

### 0.3.3

- **SQL Console database connections** — attach local DuckDB/SQLite databases and save query results as database files; SQLite extension loads on demand; read-only SQL guard covers attached databases.
- **Basemaps & UI refinements** — add Esri/CartoDB vector basemaps with Carto key configuration; refresh attribute-table and SQL Console styling and unify Chinese copy.
- **Packaging & bundle reliability** — include `icon.png` and `README.zh-CN.md` in the npm package; build `assets/deck.js` and `assets/tile3d.js` as single-file bundles with no hashed `.cjs` sub-chunks.

### 0.3.2

- **SQL Console workbench** — in-map `.sql` query files, `.nb` notebooks (SQL + Markdown cells, result snapshots, charts, export), and `.dash` dashboards; mount workspace CSV/TSV/Parquet/GeoParquet/JSON/NDJSON/XLSX/DuckDB files as read-only tables; probe and add WMS/WMTS/OGC/ArcGIS services; send SQL results to the map as live result layers.
- **Layer Swipe Compare** — multi-layer left/right split with a draggable divider, optional basemap, automatic `raster → polygon → line → point` stacking, synchronized pan/zoom/rotate/pitch, and attribute picking on both sides.
- **Workspace file drag-to-map** — drag CSV, GeoJSON, Shapefile, and project files from the DSH right-sidebar workspace tree onto the map; host-path loading keeps Shapefile sidecars (`.dbf`/`.prj`) and enforces workspace-only path validation.
- **More formats & local tiles** — FlatGeobuf, GeoPackage (`.gpkg`), GPX, KML/KMZ, TopoJSON, GeoJSONL, and GeoParquet input plus local MBTiles/PMTiles raster and vector tile layers, with multi-layer selection dialogs.
- **Refined panel & toolbar menus** — layer-panel header exposes Open / Add / Analysis / Save; the map toolbar adds Selected Features (Clear Selection / Export Features) and Swipe Compare; workspace paths preserve literal `%` and decode only `file://` URIs.
- **Fixes** — Finder external file drags no longer leave DSH's drop overlay stuck; swipe-compare dual maps keep independent positioning; right-side workspace drag and mask feedback were stabilized.

### 0.3.1

- **Telemetry defaults to on (opt-out)** — minimal anonymous metrics collected by default, with a one-time notice on first entry to Web Map mode and an instant opt-out in Settings.
- **GIS Assistant workflow upgrade** — adds the drone aerial imagery → orthomosaic → local tile publishing → DuckMap overlay SOP.
- **Assets cleanup** — sample data moved to `assets/sample/citys-cn.geojson`; redundant screenshots removed from the package.

### 0.3.0

- **DSH 0.3 compatibility** — harness dependencies target `0.3.0-rc.1`, `@deepseek-ai/cordis` `~4.2.0`, `@deepseek-ai/schemastery` `~3.20.0`, React `^19.0.0`, and TypeScript `^6.0.3`.
- **Settings page migration** — the plugin configuration UI moved from the removed `settings.plugins.tab` slot to `settings.section`, so it appears both in Settings and on the Plugins page.
- **Dynamic client platform modules** — client bundle externals and `/client` imports now match DSH 0.3's dynamic client module table.

## Feedback & License

- **Feedback & issues**: [GitHub Issues](https://github.com/peterMaa/dsh-duckmap/issues)
- **License**: [MIT](./LICENSE)
- **Upstream credit**: built upon `dsh-webgis` by Frank Wang — see the [upstream repository](https://github.com/Mekansm1/DSH-WebGIS) for the original `0.1.1 → 0.3.0` history. The MIT license is retained.
