/**
 * 图层注册表 → maplibre/deck 渲染同步（自 MapView.tsx 拆分）： / Layer registry -> MapLibre/deck render sync (split out of MapView.tsx):
 * 移除已消失的图层、按 rev/形态变更拉数据并建 source+layer、纯可见性切换不重拉； / Remove vanished layers, fetch data on rev/shape changes and build source+layer, skip refetch for visibility-only changes;
 * 以及切底图/样式重建后的整轮重建（rebuildAfterStyleLoad）。 / plus full rebuilds after basemap/style rebuilds (rebuildAfterStyleLoad).
 *
 * 组件级绑定全部经 {@link LayerSyncHost} 注入（ref 对象原样传入，语义与拆分前一致）。 / All component bindings are injected via {@link LayerSyncHost} (refs passed as-is, semantics unchanged from before the split).
 */
import { useEffect, useRef, useState, type ComponentType } from 'react'
import maplibregl from 'maplibre-gl'
import type { MutableRefObject } from 'react'
import type { GeoJSONSource, Map as MapLibreMap, Point, RasterTileSource } from 'maplibre-gl'
import styles from './webgis.module.css'
import { LayerPanel } from './LayerPanel.js'
import type { ExportPrefill } from './ExportMapDialog.js'
import type { WebgisT } from './webgis-i18n.js'
import { ensure } from './chunk-loader.js'
import { sessionUrl } from './sessionUrl.js'
import { BASE_MAPS, baseMapAction, AMAP_VEC_TILES, type BaseMapDef } from '../basemaps.js'
import { transformGeoJsonCoords, wgs84ToGcj02 } from '../crs-gcj02.js'
import type { OverlayService } from '../webgis-services.js'
import { BasemapSwitcher } from './BasemapSwitcher.js'
import { hexbinFC } from './hex-bins.js'
import type { DeckController, DeckControllerHost } from './deck/controller.js'
import type { DeckChartMode } from './deck-charts.js'
import { geojsonKindOf, rawLineData, rawPointData, rawPolygonData } from './geoarrow-utils.js'
import type { DisplayMode, FeaturePayload, LayerSummary } from './gis-types.js'
import type { FeatureCollection } from 'geojson'
import { formatArea, formatDistance, haversineM, pathMeters, polygonAreaM2, ringPathMeters, segmentMeters, type Pt } from './measure-utils.js'
import { bringMapSelectionToTop } from './map-highlight.js'
import { EMPTY_COLLECTION, baseStyle, fmtCoord, ensureDataLayers, ensureMeasureLayers, syncOverlays } from './map-style.js'
import { useMapMeasure } from './use-map-measure.js'
import { SEL_SRC, ensureSelLayers, clearMapSelection, setMapSelection } from './map-highlight.js'
import { isScalar, scalarRows, featureTitle, fmtCell, makeAttrTable, buildPopupContent } from './map-popup.js'
import { queryFeatures, collectCoords, captureMapScreenshot, drawPin, fitToGeoJSON, clearPick, recordPick } from './map-pick.js'
import type { ScreenshotPayload } from './map-pick.js'
import { renderKinds, makeRenderLayer, makeOutlineLayer, makeLabelLayer, palettePaint, darkenHex, maxDensityOf, hexHeightFor, makeHeatLayer, makeHexLayer, CLUSTER_BASE_RADIUS, shadeColor, clusterColorFor, clusterRadius, makeClusterLayer, makeClusterCountLayer, makeCoincidentClusterLayer, LAYER_KINDS, ALL_RENDER_SUFFIXES, RENDER_ROW_KEY, RENDER_LAYER_KEY, DECK_MODES, SRC, RID, SRC_HEX, SRC_CHART, layerShapeKey, layerOpacityOf, zoomRangeZoomProps } from './map-render-spec.js'
import { mergeCoincidentPoints } from '../coincident-cluster.js'
import { thematicPaint, type RenderKind, type RenderStyle } from './map-render-spec.js'
import { clearChartOverlay, syncChartOverlay } from './chart-symbols.js'
import { pickDefaultLabelField } from '../map-style-presets.js'
import { showFileEntryToast } from './file-entry.js'
import { buildTileMapSpec, tileRasterLayerId, tileSourceId, vectorTileLayerId } from './tile-layer-style.js'

function isValidWgsBbox(b: unknown): b is [number, number, number, number] {
  if (!Array.isArray(b) || b.length < 4) return false
  const [w, s, e, n] = b
  return (
    typeof w === 'number' && typeof s === 'number' && typeof e === 'number' && typeof n === 'number' &&
    Number.isFinite(w) && Number.isFinite(s) && Number.isFinite(e) && Number.isFinite(n) &&
    Math.abs(w) <= 180 && Math.abs(e) <= 180 && Math.abs(s) <= 90 && Math.abs(n) <= 90 &&
    w <= e && s <= n
  )
}

/** 同步器所需的组件绑定（均为 MapView 里的 ref/回调，保持引用稳定）。 / Component bindings required by the synchronizer (refs/callbacks from MapView, kept referentially stable). */
export interface LayerSyncHost {
  gisSeen: MutableRefObject<Record<string, { rev: number; visible: boolean; mode: DisplayMode; color?: string; params?: string; style?: string; shape?: string; thematicKey?: string }>>
  dataCache: MutableRefObject<Record<string, FeatureCollection>>
  renderCache: MutableRefObject<Record<string, FeatureCollection>>
  clusterLayerIds: MutableRefObject<Set<string>>
  styleRebuildPending: MutableRefObject<boolean>
  datasetSeen: MutableRefObject<string>
  overlaysRef: MutableRefObject<OverlayService[]>
  deckRef: MutableRefObject<DeckController | null>
  mapRef: MutableRefObject<MapLibreMap | null>
  sessionRef: MutableRefObject<string | undefined>
  /** 懒建 deck controller（首个 deck 图层出现时）。 / Lazily create the deck controller (when the first deck layer appears). */
  ensureDeck: (map: MapLibreMap) => Promise<DeckController | null>
  /** 样式重建后还原测量几何（useMapMeasure.restoreIfActive）。 / Restore measure geometry after a style rebuild (useMapMeasure.restoreIfActive). */
  restoreMeasure: () => void
  /** 样式重建后还原跨图层多要素高亮。 / Restore cross-layer multi-feature highlights after a style rebuild. */
  restoreSelection?: () => void
  /** 数据集重载（底图/样式重建后补挂 data 源）。 / Reload datasets (reattach data sources after a basemap/style rebuild). */
  loadDataset: (map: MapLibreMap, fit?: boolean) => Promise<void>
  /** 最近一轮图层摘要（重建时整轮 force 同步用）。 / Latest layer summaries (used for a full force sync during rebuilds). */
  lastLayersRef: MutableRefObject<LayerSummary[]>
  /** 当前底图是否为 GCJ-02（高德火星坐标）：为 true 时渲染侧把 WGS-84 缓存动态转为 GCJ-02，底图切换即实时重对齐。 / Whether the current basemap is GCJ-02 (Amap Mars coordinates): when true, the renderer dynamically converts WGS-84 caches to GCJ-02, so basemap switching realigns immediately. */
  isGcj02Ref?: MutableRefObject<boolean>
}

export interface LayerSync {
  syncLayers: (map: MapLibreMap, summaries: LayerSummary[], force?: boolean, options?: { noFit?: boolean }) => Promise<void>
  rebuildAfterStyleLoad: (map: MapLibreMap) => Promise<void>
}

export function createLayerSync(host: LayerSyncHost): LayerSync {
  const {
    gisSeen, dataCache, renderCache, clusterLayerIds, styleRebuildPending, datasetSeen,
    overlaysRef, deckRef, mapRef, sessionRef, ensureDeck, restoreMeasure, restoreSelection, loadDataset, lastLayersRef,
    isGcj02Ref,
  } = host

      /** 将缓存中的纯净 WGS-84 GeoJSON 转换为当前底图显示坐标系，并确保每个要素携带稳定 __i / __layer 键（便于空间选择回查完整未裁切几何）。 / Convert cached pure WGS-84 GeoJSON to the current basemap display CRS and ensure every feature carries stable __i / __layer keys (so spatial selection can look up the full uncropped geometry). */
      const toDisplayGeoJson = (fc: FeatureCollection, layerId?: string): FeatureCollection => {
        const projected = isGcj02Ref?.current ? transformGeoJsonCoords(fc, wgs84ToGcj02) : fc
        if (!layerId || !Array.isArray(projected.features) || projected.features.length === 0) return projected
        const firstProps = projected.features[0]?.properties as Record<string, unknown> | null | undefined
        if (firstProps && typeof firstProps[RENDER_ROW_KEY] === 'number' && firstProps[RENDER_LAYER_KEY] === layerId) {
          return projected
        }
        return {
          ...projected,
          features: projected.features.map((f, idx) => ({
            ...f,
            properties: {
              ...(f.properties ?? {}),
              [RENDER_ROW_KEY]: idx,
              [RENDER_LAYER_KEY]: layerId,
            },
          })),
        }
      }

      /** 上一次施加的顺序签名（图层 id 序列 + 摘要顺序）。相同则跳过 moveLayer。 / Last applied order signature (layer id sequence + summary order). Skip moveLayer when unchanged. */
      let layerOrderSig = ''
      /** 记录轻量渲染缓存中已投影的属性列集合（开启地名/分级色彩/图表符号时按需增量投影所需列）。 / Tracks the projected attribute columns in the light render cache (project only the columns needed by labels/graduated colors/chart symbols on demand). */
      const renderProjFields: Record<string, Set<string>> = {}
      /** 记录已向用户提示过渲染失败的 (layerId -> rev)，避免每秒轮询重复刷 toast。 / Tracks (layerId -> rev) already reported to the user for render failures, avoiding repeated toasts on every 1s poll. */
      const failedNotifyRev = new Map<string, number>()

      /**
       * 按摘要顺序（数组末尾 = 地图最上层）重排数据层 z-order。 / Reorder data-layer z-order by summary order (end of array = topmost on the map).
       *
       * 为什么每轮都要检查：maplibre 的 addLayer 总是追加到栈顶，所以某层 rev 变化重建后 / Why check every round: MapLibre addLayer always appends to the top, so a layer rebuilt after its rev changes
       * 会跑到最上面，把用户拖好的顺序打乱。这里只在「实际层序列或摘要顺序变化」时才动， / jumps to the top and breaks the user drag order. Act only when the actual layer sequence or summary order changes,
       * 避免每秒无谓 moveLayer 触发重绘。 / avoiding needless moveLayer redraws every second.
       *
       * 组内相对顺序保持不变（按当前 z 序移动），否则 fill/outline/circle 的叠放会翻转。 / Relative order within a group is preserved (moved in current z order), otherwise fill/outline/circle stacking would flip.
       */
      const applyLayerOrderIfNeeded = (map: MapLibreMap, summaries: LayerSummary[]): void => {
        const styleLayers = map.getStyle()?.layers ?? []
        const desiredKey = summaries.map((s) => s.id).join(',')
        const sig = `${styleLayers.map((l) => l.id).join(',')}#${desiredKey}`
        if (sig === layerOrderSig) return
        const pos = new Map<string, number>()
        styleLayers.forEach((l, i) => pos.set(l.id, i))
        try {
          // 从下往上逐组置顶：后处理的组会盖住先处理的组。 / Raise groups from bottom to top: later groups cover earlier ones.
          for (const s of summaries) {
            const ids: string[] = []
            for (const l of styleLayers) {
              if (l.id.startsWith(`gis-${s.id}-`)) ids.push(l.id)
              else if (s.id === 'dataset' && l.id === 'data-points') ids.push(l.id)
            }
            ids.sort((a, b) => (pos.get(a) ?? 0) - (pos.get(b) ?? 0))
            for (const id of ids) map.moveLayer(id)
          }
          layerOrderSig = `${(map.getStyle()?.layers ?? []).map((l) => l.id).join(',')}#${desiredKey}`
        } catch {
          // 样式切换/图层正在销毁：忽略，下一轮再施加 / Style switching / layer being destroyed: ignore and apply next round
          layerOrderSig = ''
        }
      }

      // 同步图层注册表：移除消失的层、按 rev 变更拉全量并 addSource/addLayer、 / Sync the layer registry: remove vanished layers, fetch full data on rev changes and addSource/addLayer,
      // 纯可见性切换走 setLayoutProperty（不重拉数据）。dataset 层由现有 data-points 处理。 / visibility-only changes use setLayoutProperty (no refetch). Dataset layers are handled by the existing data-points.
      const syncLayers = async (map: MapLibreMap, summaries: LayerSummary[], force = false, options?: { noFit?: boolean }): Promise<void> => {
        const seen = gisSeen.current
        const current = new Set(summaries.map((s) => s.id))
        try {
          // 1) 移除已从注册表消失的层（含聚合层 / 热力层 / 蜂窝层 / deck 出图层） / 1) Remove layers gone from the registry (including cluster / heatmap / hex / deck chart layers)
          for (const id of Object.keys(seen)) {
            if (id === 'dataset' || current.has(id)) continue
            for (const suffix of ALL_RENDER_SUFFIXES) {
              const r = RID(id, suffix)
              if (map.getLayer(r)) map.removeLayer(r)
            }
            if (map.getLayer(`gis-${id}-raster`)) map.removeLayer(`gis-${id}-raster`)
            if (map.getSource(`gis-${id}-raster-src`)) map.removeSource(`gis-${id}-raster-src`)
            // 本地离线瓦片层：清理 gis-${id}-tile-src 与全部 gis-${id}-vt-* 渲染层 / Local tile layers: clean gis-${id}-tile-src and every gis-${id}-vt-* render layer
            {
              const tileLayers = ((map.getStyle()?.layers ?? []) as Array<{ id: string }>)
                .map((l) => l.id)
                .filter((lid) => lid === tileRasterLayerId(id) || lid.startsWith(`gis-${id}-vt-`))
              for (const lid of tileLayers) {
                try { if (map.getLayer(lid)) map.removeLayer(lid) } catch { /* ignore */ }
              }
              const tsrc = tileSourceId(id)
              if (map.getSource(tsrc)) {
                try { map.removeSource(tsrc) } catch { /* ignore */ }
              }
            }
            if (map.getSource(SRC(id))) map.removeSource(SRC(id))
            if (map.getSource(SRC_HEX(id))) map.removeSource(SRC_HEX(id))
            clearChartOverlay(map, id)
            clusterLayerIds.current.delete(RID(id, 'cluster'))
            deckRef.current?.removeOut(id)
            delete dataCache.current[id]
            delete renderCache.current[id]
            delete renderProjFields[id]
            failedNotifyRev.delete(id)
            delete seen[id]
          }
          // 2) upsert / 变更 / 可见性 / 2) upsert / change / visibility
          // ⚠️ 每个图层独立 try/catch：切底图（setStyle）后重建期间某个图层失败不应中断其余图层 / ⚠️ Independent try/catch per layer: during rebuild after a basemap switch (setStyle), one layer failing must not abort the rest
          // （此前整体 try/catch 会因一个图层异常静默吞掉整轮，导致 OpenFreeMap 等矢量样式切完后图层全部消失）。 / (previously a single overall try/catch silently swallowed the whole round on one layer error, making all layers disappear after switching to vector styles such as OpenFreeMap).
          for (const s of summaries) {
            // Tile3DLayer 由独立懒 chunk（tile3d.js）渲染，不走 MapLibre 或常规 Deck 图表管线 / Tile3DLayer is rendered by a separate lazy chunk (tile3d.js), bypassing MapLibre and the regular Deck chart pipeline
            if (s.mode === 'tile3d') continue
            // 会话级在线栅格服务图层（WMS / WMTS / XYZ）：直接挂 MapLibre raster 源/层，参与图层排序与显隐 / Session-level online raster service layers (WMS / WMTS / XYZ): attach MapLibre raster sources/layers directly, participating in layer ordering and visibility
            if (s.mode === 'raster' && s.raster?.url) {
              const srcId = `gis-${s.id}-raster-src`
              const layId = `gis-${s.id}-raster`
              const rShape = `raster:${s.raster.url}:${s.raster.tileSize ?? 256}:${s.raster.opacity ?? 0.9}:${JSON.stringify(s.zoomRange ?? null)}`
              const prevR = seen[s.id]
              if (force || !prevR || prevR.shape !== rShape || !map.getLayer(layId)) {
                if (map.getLayer(layId)) map.removeLayer(layId)
                if (map.getSource(srcId)) map.removeSource(srcId)
                map.addSource(srcId, {
                  type: 'raster',
                  tiles: [s.raster.url],
                  tileSize: s.raster.tileSize ?? 256,
                })
                map.addLayer({
                  id: layId,
                  type: 'raster',
                  source: srcId,
                  layout: { visibility: s.visible ? 'visible' : 'none' },
                  paint: { 'raster-opacity': s.raster.opacity ?? 0.9 },
                  ...zoomRangeZoomProps(s.zoomRange),
                })
                seen[s.id] = {
                  rev: s.rev,
                  visible: s.visible,
                  color: s.color,
                  mode: 'raster',
                  shape: rShape,
                }
              } else if (prevR.visible !== s.visible) {
                map.setLayoutProperty(layId, 'visibility', s.visible ? 'visible' : 'none')
                seen[s.id] = { ...prevR, visible: s.visible }
              }
              continue
            }
            // 本地离线瓦片图层（MBTiles / PMTiles，栅格或矢量）：直接挂 MapLibre source/layers，
            // 不拉 /webgis/layer-render；子层透明度/颜色/显隐原地 setPaintProperty/setLayoutProperty 更新，不重建 source。
            // Local offline tile layers (MBTiles / PMTiles, raster or vector): attach MapLibre source/layers directly,
            // never fetch /webgis/layer-render; sublayer opacity/color/visibility update in place without rebuilding the source.
            if (s.mode === 'tile') {
              const t = s.tile
              const srcId = tileSourceId(s.id)
              const rasterId = tileRasterLayerId(s.id)
              const vtPrefix = `gis-${s.id}-vt-`
              const prevT = seen[s.id]
              const styleNow = map.getStyle()
              const removeTileLayers = (): void => {
                const ids = ((styleNow?.layers ?? []) as Array<{ id: string }>)
                  .map((l) => l.id)
                  .filter((lid) => lid === rasterId || lid.startsWith(vtPrefix))
                for (const lid of ids) {
                  try { if (map.getLayer(lid)) map.removeLayer(lid) } catch { /* ignore */ }
                }
              }
              const removeTileSource = (): void => {
                if (map.getSource(srcId)) {
                  try { map.removeSource(srcId) } catch { /* ignore */ }
                }
              }
              // 来源文件缺失/令牌占位：清掉旧渲染层，不创建 source/句柄（也不发瓦片请求）。 / Unavailable placeholder: clean old layers and create no source/handle.
              if (!t || !t.token || !t.urlTemplate) {
                removeTileLayers()
                removeTileSource()
                seen[s.id] = {
                  rev: s.rev,
                  visible: s.visible,
                  mode: 'tile',
                  color: s.color,
                  style: 'unavailable',
                  shape: 'unavailable',
                }
                continue
              }
              const sourceKey = JSON.stringify({
                token: t.token,
                urlTemplate: t.urlTemplate,
                tileKind: t.tileKind,
                tileSize: t.tileSize,
                format: t.format,
                bounds: t.bounds ?? null,
                minzoom: t.minzoom ?? null,
                maxzoom: t.maxzoom ?? null,
              })
              const hasGlyphs = typeof (styleNow as { glyphs?: unknown } | undefined)?.glyphs === 'string'
                && String((styleNow as { glyphs?: unknown }).glyphs).length > 0
              const renderKey = JSON.stringify({
                tileKind: t.tileKind,
                visible: s.visible,
                opacity: s.opacity ?? t.opacity ?? 1,
                zoomRange: s.zoomRange ?? null,
                hasGlyphs,
                attribution: t.attribution ?? '',
                branding: t.title ?? t.sourcePath ?? '',
                sublayers: (t.sublayers ?? []).map((sl) => ({
                  id: sl.id,
                  visible: sl.visible !== false,
                  opacity: sl.opacity ?? 1,
                  color: sl.color ?? '',
                  geometryType: sl.geometryType,
                  fields: sl.fields ?? [],
                })),
              })
              const expectedSpec = buildTileMapSpec(t, {
                layerId: s.id,
                layerOpacity: s.opacity ?? t.opacity ?? 1,
                visible: s.visible,
                ...(s.zoomRange ? { zoomRange: s.zoomRange } : {}),
                hasGlyphs,
              })
              const expectedIds = expectedSpec.layers.map((l) => l.id)
              const sourcePresent = !!map.getSource(srcId)
              const sourceChanged = force || !prevT || prevT.style !== sourceKey || !sourcePresent
              if (sourceChanged) {
                removeTileLayers()
                removeTileSource()
                map.addSource(srcId, expectedSpec.source as never)
                for (const layerSpec of expectedSpec.layers) {
                  map.addLayer(layerSpec as never)
                  const minZ = layerSpec.minzoom ?? 0
                  const maxZ = layerSpec.maxzoom ?? 24
                  if (minZ !== 0 || maxZ !== 24) map.setLayerZoomRange(layerSpec.id, minZ, maxZ)
                }
              } else {
                const layersAllPresent = expectedIds.every((lid) => !!map.getLayer(lid))
                const currentTileLayerIds = ((styleNow?.layers ?? []) as Array<{ id: string }>)
                  .map((l) => l.id)
                  .filter((lid) => lid === rasterId || lid.startsWith(vtPrefix))
                const sameLayerSet = layersAllPresent
                  && currentTileLayerIds.length === expectedIds.length
                  && expectedIds.every((lid) => currentTileLayerIds.includes(lid))
                const renderChanged = force || !prevT || prevT.shape !== renderKey || !sameLayerSet
                if (!sameLayerSet) {
                  // 子层集合/几何类型/字段变化：仅重建渲染层，复用现有 source / Sublayer set/geometry/fields changed: rebuild layers only, reusing the source
                  removeTileLayers()
                  for (const layerSpec of expectedSpec.layers) {
                    map.addLayer(layerSpec as never)
                  }
                }
                if (renderChanged || sameLayerSet) {
                  // 原地更新可见性/透明度/颜色/缩放范围（不重建 source） / Update visibility/opacity/color/zoom range in place (no source rebuild)
                  for (const layerSpec of expectedSpec.layers) {
                    if (!map.getLayer(layerSpec.id)) continue
                    try {
                      map.setLayoutProperty(layerSpec.id, 'visibility', s.visible ? 'visible' : 'none')
                    } catch { /* ignore */ }
                    for (const [prop, value] of Object.entries(layerSpec.paint ?? {})) {
                      try {
                        map.setPaintProperty(layerSpec.id, prop as never, value as never)
                      } catch { /* ignore unsupported paint prop */ }
                    }
                    const minZ = layerSpec.minzoom ?? 0
                    const maxZ = layerSpec.maxzoom ?? 24
                    map.setLayerZoomRange(layerSpec.id, minZ, maxZ)
                  }
                }
              }
              if (!prevT && !force && s.bbox && isValidWgsBbox(s.bbox)) {
                const [w, so, e, n] = s.bbox
                const sw = isGcj02Ref?.current ? wgs84ToGcj02(w, so) : [w, so] as [number, number]
                const ne = isGcj02Ref?.current ? wgs84ToGcj02(e, n) : [e, n] as [number, number]
                try {
                  map.fitBounds([sw, ne], { padding: 60, maxZoom: 16 })
                } catch { /* ignore invalid bounds */ }
              }
              failedNotifyRev.delete(s.id)
              seen[s.id] = {
                rev: s.rev,
                visible: s.visible,
                mode: 'tile',
                color: s.color,
                style: sourceKey,
                shape: renderKey,
              }
              continue
            }
            try {
            const prev = seen[s.id]
            // 内容形态签名：rev 之外还要能感知「同 id 换了数据集/几何/渲染形态」，否则替换 dataset 时常漏变更。 / Content-shape signature: besides rev, detect "same id, different dataset/geometry/render mode", otherwise dataset replacements often miss changes.
            const shape = layerShapeKey(s)
            if (s.id === 'dataset') {
              // 数据集展示方式：points 且点数据集走 data-points 圆点；线/面数据集不走 data-points—— / Dataset display mode: point datasets in points mode use data-points circles; line/polygon datasets do not use data-points —
              // maplibre circle 层会给 LineString/Polygon 的每个顶点画圆（表现为散点），必须按几何渲染。 / a MapLibre circle layer draws a circle at every vertex of a LineString/Polygon (appearing as scattered points), so render by geometry.
              // 注意：切底图 setStyle 后 data-points 层可能尚未重建，所有 setLayout/setPaint 调用先判存在，避免抛错中断整轮。 / Note: after a basemap setStyle, the data-points layer may not be rebuilt yet; check existence before setLayout/setPaint calls to avoid throwing and aborting the round.
              const dmode: DisplayMode = s.mode ?? 'points'
              const dOpacity = layerOpacityOf(s)
              const dstyle = JSON.stringify({ r: s.pointRadius, sw: s.pointStrokeWidth, fc: s.fillColor, th: s.thematic ?? null, vs: s.visualStyle ?? null, cs: s.chartSymbol ?? null, op: dOpacity })
              const dLabelField = s.visualStyle?.labelField || pickDefaultLabelField(s.labelFields)
              const isPointData = (s.geometryTypes ?? []).length > 0
                && (s.geometryTypes ?? []).every((t) => t === 'Point' || t === 'MultiPoint')
              // data-points 圆点只服务「maplibre 渲染的点数据集」；renderer=deck（>10 万，走 arrow 大数据）的点/线/面 / data-points circles only serve "point datasets rendered by MapLibre"; point/line/polygon datasets with renderer=deck (100k+, using Arrow big data)
              // 数据集 → 落到下方普通路径走 raw deck / /webgis/arrow（避免 data-points 只画抽样 + 无法分级）。 / fall through to the regular path using raw deck / /webgis/arrow (avoiding data-points sampling-only rendering and lack of graduation).
              if (dmode === 'points' && isPointData && s.renderer !== 'deck') {
                const vs = s.visualStyle
                if (map.getLayer('data-points')) {
                  // 恒按 visible 设可见性：从线/面数据集切回点数据集时要恢复显示（此前可能被隐藏） / Always set visibility from visible: switching from a line/polygon dataset back to a point dataset must restore visibility (it may have been hidden)
                  map.setLayoutProperty('data-points', 'visibility', s.visible ? 'visible' : 'none')
                  // 数据集点样式跟随图层（颜色 + 点位大小 + 描边 + visualStyle），此前 data-points 写死蓝色、半径 5 / Dataset point styling follows the layer (color + point size + stroke + visualStyle); data-points previously hard-coded blue with radius 5
                  if (prev?.color !== s.color || prev?.style !== dstyle) {
                    const fillExpr = s.thematic
                      ? thematicPaint(s.thematic)
                      : vs?.palette?.length
                        ? palettePaint(vs.palette)
                        : (vs?.fillColor ?? s.fillColor ?? s.color)
                    map.setPaintProperty('data-points', 'circle-color', fillExpr as never)
                    map.setPaintProperty('data-points', 'circle-opacity', (vs ? vs.fillOpacity : 1) * dOpacity)
                    map.setPaintProperty('data-points', 'circle-radius', s.pointRadius ?? 2)
                    map.setPaintProperty('data-points', 'circle-stroke-width', vs ? (vs.showBorder ? vs.strokeWidth : 0) : (s.pointStrokeWidth ?? 1))
                    map.setPaintProperty('data-points', 'circle-stroke-color', vs?.strokeColor ?? s.color)
                  }
                }
                // 清理 plane/hex/deck 模式残留的渲染层（保留 label 与 chart 供地名与图表复用） / Clean up leftover render layers from plane/hex/deck modes (keep label and chart for place labels and charts)
                for (const suffix of ALL_RENDER_SUFFIXES) {
                  if (suffix === 'label' || suffix === 'chart') continue
                  const r = RID('dataset', suffix)
                  if (map.getLayer(r)) map.removeLayer(r)
                }
                if (map.getSource(SRC('dataset'))) map.removeSource(SRC('dataset'))
                if (map.getSource(SRC_HEX('dataset'))) map.removeSource(SRC_HEX('dataset'))
                deckRef.current?.removeOut('dataset')
                // 数据集点层地名标注（直接挂在 'data' source 上） / Place labels for dataset point layers (attached directly to the 'data' source)
                const dLabelId = RID('dataset', 'label')
                if (vs?.showLabels && dLabelField && map.getSource('data')) {
                  if (map.getLayer(dLabelId)) map.removeLayer(dLabelId)
                  map.addLayer(makeLabelLayer(dLabelId, 'data', { color: s.color, visualStyle: vs }, dLabelField, s.visible))
                } else if (map.getLayer(dLabelId)) {
                  map.removeLayer(dLabelId)
                }
                // 数据集点层叠加图表符号 / Overlay chart symbols on dataset point layers
                if (prev?.style !== dstyle || prev?.rev !== s.rev || force) {
                  if (s.chartSymbol?.enabled && s.chartSymbol.fields.length > 0) {
                    let dfc = dataCache.current['dataset']
                    if (!dfc) {
                      const dres = await fetch(sessionUrl(sessionRef.current, '/webgis/dataset'), { cache: 'no-store' })
                      if (dres.ok) {
                        dfc = await dres.json() as FeatureCollection
                        dataCache.current['dataset'] = dfc
                      }
                    }
                    syncChartOverlay(map, 'dataset', dfc ? toDisplayGeoJson(dfc) : null, s.chartSymbol, s.visible)
                  } else {
                    clearChartOverlay(map, 'dataset')
                  }
                } else if (prev?.visible !== s.visible && map.getLayer(RID('dataset', 'chart'))) {
                  map.setLayoutProperty(RID('dataset', 'chart'), 'visibility', s.visible ? 'visible' : 'none')
                }
                // 可见范围：数据集点层及其标注 / 图表符号；未设置时显式复位为 0~24（清除范围后旧值才会失效） / Zoom range: dataset point layer and its labels / chart symbols; when unset, explicitly reset to 0-24 (old values only clear after reset)
                for (const zid of ['data-points', dLabelId, RID('dataset', 'chart')]) {
                  if (map.getLayer(zid)) map.setLayerZoomRange(zid, s.zoomRange?.min ?? 0, s.zoomRange?.max ?? 24)
                }
                seen[s.id] = { rev: s.rev, visible: s.visible, mode: s.mode, color: s.color, style: dstyle, shape }
                continue
              }
              // 线/面数据集 或 plane/hex：隐藏 data-points（避免线/面顶点被画成圆点）， / Line/polygon datasets or plane/hex: hide data-points (avoid drawing line/polygon vertices as circles),
              // 渲染交给下方普通路径按几何/模式处理（线 → gis-dataset-line、面 → gis-dataset-fill、plane/hex 热力照常）。 / and let the regular path below handle geometry/mode (lines -> gis-dataset-line, polygons -> gis-dataset-fill, plane/hex heatmaps as usual).
              if (map.getLayer('data-points')) {
                map.setLayoutProperty('data-points', 'visibility', 'none')
                if (prev?.color !== s.color || prev?.style !== dstyle) {
                  map.setPaintProperty('data-points', 'circle-color', (s.thematic ? thematicPaint(s.thematic) : (s.fillColor ?? s.color)) as never)
                  map.setPaintProperty('data-points', 'circle-radius', s.pointRadius ?? 2)
                  map.setPaintProperty('data-points', 'circle-opacity', dOpacity)
                  map.setPaintProperty('data-points', 'circle-stroke-width', s.pointStrokeWidth ?? 1)
                  map.setPaintProperty('data-points', 'circle-stroke-color', s.color)
                }
              }
            }
            const kinds = renderKinds(s.geometryTypes)
            const isPointLayer = kinds.includes('circle')
            // 展示方式：非点图层也可走 deck 出图（弧线/轨迹需线、围墙需面）；plane/hex 仍仅点图层有意义。 / Display mode: non-point layers can also use deck charts (arc/trips need lines, walls need polygons); plane/hex still only make sense for point layers.
            const mode: DisplayMode = (s.mode && (DECK_MODES.has(s.mode) || isPointLayer)) ? s.mode : 'points'
            const isDeckMode = DECK_MODES.has(mode)
            // 仅点要素、且为原始点模式时走聚合。 / Use clustering only for point features in raw point mode.
            const clustered = isPointLayer && s.cluster && mode === 'points'
            // 聚合显示（重合值归并模式）：带 clusterTolerance 时按地面距离把重合点合并成气泡， / Cluster display (coincident-value merge mode): with clusterTolerance, merge coincident points into bubbles by ground distance;
            // 放大不拆散、点击气泡看明细；未带重合值则是行数阈值开启的 supercluster 视口聚合。 / zooming does not split them and clicking a bubble shows details; without a tolerance, it is row-threshold supercluster viewport clustering.
            const coincident = clustered && typeof s.clusterTolerance === 'number' && s.clusterTolerance > 0
            // force（换底图/样式重建）：全部当作数据+模式变更重建，但跳过镜头 fit / force (basemap/style rebuild): treat everything as data+mode changes and rebuild, but skip camera fit
            const dataChanged = force || !prev || prev.rev !== s.rev || (prev.shape !== undefined && prev.shape !== shape)
            const modeChanged = force || (!!prev && prev.mode !== s.mode)
            const paramsChanged = force || (!!prev && prev.params !== (s.modeParams ? JSON.stringify(s.modeParams) : ''))
            const colorChanged = force || (!!prev && prev.color !== s.color)
            // 样式（点位大小/描边/填充色/地图样式面板/图表符号）及底图坐标系（WGS84 ↔ GCJ02 互切）变更也要触发重建 / Style changes (point size/stroke/fill color/map style panel/chart symbols) and basemap CRS changes (WGS84 <-> GCJ02) also trigger rebuilds
            const thematicKey = JSON.stringify(s.thematic ?? null)
            const thematicChanged = force || (!!prev && prev.thematicKey !== thematicKey)
            const styleKey = JSON.stringify({
              r: s.pointRadius, sw: s.pointStrokeWidth, fc: s.fillColor, th: s.thematic ?? null,
              vs: s.visualStyle ?? null,
              cs: s.chartSymbol ?? null,
              op: s.opacity ?? 1,
              // 可见范围进入样式签名：deck 特效 / raw 大图层的透明度与缩放范围都写在层实例上，变化时需重建。 / Zoom range enters the style signature: deck effects / raw large layers write opacity and zoom range onto layer instances, so changes require a rebuild.
              zr: s.zoomRange ?? null,
              gcj: isGcj02Ref?.current ? 1 : 0,
              // 聚合状态进样式签名：开关/重合值变化触发重建（复用已缓存的渲染数据，不重拉） / Cluster state enters the style signature: toggle/tolerance changes trigger a rebuild (reusing cached render data, no refetch)
              cl: s.cluster ? 1 : 0,
              ct: s.clusterTolerance ?? null,
            })
            const styleChanged = force || (!!prev && prev.style !== styleKey)
            const style: RenderStyle = {
              color: s.color,
              pointRadius: s.pointRadius,
              pointStrokeWidth: s.pointStrokeWidth,
              fillColor: s.fillColor,
              thematic: s.thematic,
              visualStyle: s.visualStyle,
              opacity: s.opacity,
            }
            const resolvedLabelField = s.visualStyle?.showLabels
              ? (s.visualStyle.labelField || pickDefaultLabelField(s.labelFields))
              : undefined
            // >10 万点图层走「deck 原始数据」路径（host renderer=deck；mode 为原始点时适用，plane/hex 仍走 maplibre）。 / >100k point layers use the "deck raw data" path (host renderer=deck; applies in raw point mode; plane/hex still use MapLibre).
            const isRawDeck = s.renderer === 'deck' && mode === 'points'
            // deck 懒加载：首个「需 deck 渲染」的图层（deck 出图 / raw 原始数据路径）出现时才拉 deck.js 建 controller。 / deck lazy load: fetch deck.js and create the controller only when the first deck-rendered layer (deck chart / raw data path) appears.
            // 放单图层 try 内：加载失败只跳本图层、不中断其余图层；记 seen 防每轮 poll 反复尝试，下轮由图层状态变更驱动重试。 / Inside the per-layer try: a load failure skips only this layer without aborting others; record seen to avoid retrying every poll, and the next round retries when layer state changes.
            if ((isDeckMode || isRawDeck) && !deckRef.current) {
              const d = await ensureDeck(map)
              if (!d) {
                seen[s.id] = prev ?? {
                  rev: s.rev,
                  visible: s.visible,
                  mode: s.mode,
                  color: s.color,
                  params: s.modeParams ? JSON.stringify(s.modeParams) : '',
                  style: styleKey,
                  shape,
                }
                continue
              }
            }
            if (dataChanged || modeChanged || paramsChanged || colorChanged || styleChanged) {
              // 数据变更（rev 或内容形态变化；不含换底图重建的 force）：丢弃旧缓存，按图层当前内容重新取数。 / Data change (rev or content-shape change; excluding force rebuilds after basemap switches): drop old caches and refetch based on current layer content.
              // 保存或清除定义查询后服务端会递增 rev，过滤前的渲染数据在这里被丢掉，地图随之按新的查询结果重绘。 / Saving or clearing a definition query increments rev server-side; pre-filter render data is dropped here and the map redraws with the new query results.
              if (prev && (prev.rev !== s.rev || (prev.shape !== undefined && prev.shape !== shape))) {
                delete dataCache.current[s.id]
                delete renderCache.current[s.id]
                delete renderProjFields[s.id]
              }
              // 取数策略（数据优先取客户端缓存；首次出现才拉）： / Fetch strategy (prefer client cache; fetch on first appearance):
              //  - arrow 原始数据路径：不拉 geojson，直接走 /webgis/arrow 二进制（geojson 仅作失败兜底）。 /  - Arrow raw path: no geojson; use the /webgis/arrow binary directly (geojson only as a failure fallback).
              //  - maplibre 直接渲染（点/聚合/线/面；非热力非蜂窝）：只画几何 → 拉「渲染轻量」/webgis/layer-render /  - Direct MapLibre rendering (points/clusters/lines/polygons; not heatmap/hex): geometry only -> fetch "render-light" /webgis/layer-render
              //    （几何+__i/__layer，无属性）进 renderCache——属性极重的大图层不再整层拖到浏览器； /    (geometry + __i/__layer, no attributes) into renderCache — attribute-heavy large layers no longer get pulled whole into the browser;
              //  - 其余（deck 出图 / raw geojson / plane 热力 / hex 蜂窝：渲染要读属性如 density）→ 仍拉 /webgis/gis-result 全量进 dataCache。 /  - Others (deck charts / raw geojson / plane heatmap / hex bins: rendering reads attributes such as density) -> still fetch full /webgis/gis-result into dataCache.
              let geojson: FeatureCollection | null = null
              const useArrow = isRawDeck && s.dataFormat === 'arrow'
              // maplibre 直接渲染（点/聚合/线/面）以及 deck raw geojson 回退路径均走「渲染轻量」 / Direct MapLibre rendering (points/clusters/lines/polygons) and the deck raw geojson fallback both use "render-light"
              // /webgis/layer-render（只带几何+__i/__layer+按需投影列），避免 8 万行 × 60 列把浏览器 JSON 解析/内存打爆； / /webgis/layer-render (geometry + __i/__layer + on-demand projected columns), avoiding 80k rows x 60 columns blowing up browser JSON parsing/memory;
              // 仅热力/蜂窝/deck 特效模式（需读 density/timestamps 等属性）拉全量 /webgis/gis-result。 / only heatmap/hex/deck effect modes (which read density/timestamps etc.) fetch full /webgis/gis-result.
              const useRenderLight = !useArrow && !isDeckMode && mode !== 'plane' && mode !== 'hex'
                && (kinds.includes('circle') || kinds.includes('fill') || kinds.includes('line'))
              if (useArrow) {
                // arrow：无需在此拉 geojson（失败兜底由 controller.upsertRaw 自行处理） / Arrow: no geojson fetch needed here (controller.upsertRaw handles failure fallback itself)
              } else if (useRenderLight) {
                const wantFields = new Set<string>()
                if (resolvedLabelField) wantFields.add(resolvedLabelField)
                if (s.thematic?.field) wantFields.add(s.thematic.field)
                if (s.chartSymbol?.enabled) {
                  for (const cf of s.chartSymbol.fields) {
                    if (cf.field) wantFields.add(cf.field)
                  }
                }
                const cachedSet = renderProjFields[s.id]
                const missingField = [...wantFields].some((f) => !cachedSet?.has(f))
                const rfc = missingField ? undefined : renderCache.current[s.id]
                if (rfc) {
                  geojson = rfc
                } else {
                  if (!dataChanged && !missingField && !modeChanged) {
                    // 展示方式/样式变了但还没渲染数据（理论不发生）→ 等下一轮再拉 / Display mode/style changed but no render data yet (should not happen) -> wait for the next round
                    continue
                  }
                  const mergedFields = new Set<string>([...(cachedSet ?? []), ...wantFields])
                  const fieldList = [...mergedFields]
                  const qs = fieldList.length > 0
                    ? `/webgis/layer-render?id=${encodeURIComponent(s.id)}&fields=${encodeURIComponent(fieldList.join(','))}`
                    : `/webgis/layer-render?id=${encodeURIComponent(s.id)}`
                  const res = await fetch(sessionUrl(sessionRef.current, qs), { cache: 'no-store' })
                  if (!res.ok) throw new Error(`HTTP ${res.status}`)
                  geojson = await res.json() as FeatureCollection
                  renderCache.current[s.id] = geojson
                  renderProjFields[s.id] = mergedFields
                }
              } else {
                const cached = dataCache.current[s.id]
                if (cached) {
                  geojson = cached
                } else {
                  if (!dataChanged && !modeChanged) {
                    // mode 变了但还没缓存过数据（理论上不会发生）→ 等下一轮再拉 / Mode changed but data has never been cached (should not happen) -> wait for the next round
                    continue
                  }
                  const res = await fetch(sessionUrl(sessionRef.current, `/webgis/gis-result?id=${encodeURIComponent(s.id)}`), { cache: 'no-store' })
                  if (!res.ok) throw new Error(`HTTP ${res.status}`)
                  geojson = await res.json()
                  dataCache.current[s.id] = geojson as FeatureCollection
                }
              }
              const displayFc = geojson ? toDisplayGeoJson(geojson, s.id) : null
              // 结构/选项变更（含 cluster 开关 / 展示方式 / 出图参数）→ 整组重建（maplibre 层或 deck 出图层） / Structure/option change (including cluster toggle / display mode / chart params) -> rebuild the whole group (MapLibre layers or deck chart layers)
              if (isDeckMode) {
                // deck 出图：切形态前清掉同 id 的 raw（arrow/geojson）状态，防止 syncRawTiers 把 raw 层画回 deck 出图之上 / deck chart: clear the same id's raw (arrow/geojson) state before switching mode, preventing syncRawTiers from drawing raw layers above the deck chart
                deckRef.current?.clearRaw(s.id)
                // deck 出图：清掉 maplibre 残留层后注册进 deck 注册表 / deck chart: clear leftover MapLibre layers, then register in the deck registry
                for (const suffix of ALL_RENDER_SUFFIXES) {
                  const r = RID(s.id, suffix)
                  if (map.getLayer(r)) map.removeLayer(r)
                }
                if (map.getSource(SRC(s.id))) map.removeSource(SRC(s.id))
                if (map.getSource(SRC_HEX(s.id))) map.removeSource(SRC_HEX(s.id))
                clearChartOverlay(map, s.id)
                clusterLayerIds.current.delete(RID(s.id, 'cluster'))
                deckRef.current?.upsertOut({
                  id: s.id,
                  mode: mode as DeckChartMode,
                  geojson: displayFc as FeatureCollection,
                  bbox: s.bbox,
                  color: s.fillColor ?? s.color,
                  visible: s.visible,
                  params: s.modeParams,
                  opacity: s.opacity,
                  zoomRange: s.zoomRange,
                })
              } else if (isRawDeck) {
                // deck 原始数据路径：清掉 maplibre 残留层后注册进 raw deck（Arrow 或 geojson 原始点）。 / deck raw-data path: clear leftover MapLibre layers, then register in raw deck (Arrow or raw geojson points).
                // 非数据变更（颜色/样式）用缓存重建，避免重新拉 Arrow；数据变更/首次才拉。 / Non-data changes (color/style) rebuild from cache, avoiding an Arrow refetch; fetch only on data changes/first appearance.
                // ⚠️ 不调 removeOut（controller 里会清掉 raw 表缓存，导致 rebuildRaw 拿不到表）。 / ⚠️ Do not call removeOut (it clears the raw table cache in the controller, leaving rebuildRaw without a table).
                // 切形态前清掉同 id 的 deck 出图注册表（trips 动画等不会把旧形态画回去）。 / Clear the same id's deck chart registry before switching modes (so trips animations etc. do not draw the old mode back).
                deckRef.current?.clearOut(s.id)
                for (const suffix of ALL_RENDER_SUFFIXES) {
                  const r = RID(s.id, suffix)
                  if (map.getLayer(r)) map.removeLayer(r)
                }
                if (map.getSource(SRC(s.id))) map.removeSource(SRC(s.id))
                if (map.getSource(SRC_HEX(s.id))) map.removeSource(SRC_HEX(s.id))
                clusterLayerIds.current.delete(RID(s.id, 'cluster'))
                // 仅当该 id 已有 raw 注册表且本轮只是 visualStyle/可见性变化（非数据、非新专题列）时用缓存重建； / Rebuild from cache only when this id already has a raw registry and this round only changes visualStyle/visibility (not data, not a new thematic column);
                // 否则一律 upsert（新增/换数据/换专题字段时需重拉含该列的 Arrow 表）。 / otherwise always upsert (adding/changing data or thematic fields requires refetching the Arrow table with that column).
                if (deckRef.current?.hasRaw(s.id) && !dataChanged && !thematicChanged) {
                  deckRef.current.rebuildRaw(s)
                } else {
                  await deckRef.current?.upsertRaw(s, displayFc)
                }
              } else {
                // maplibre 渲染：清掉 deck 出图层残留后重建 source + layers / MapLibre rendering: clear leftover deck chart layers, then rebuild source + layers
                if (!displayFc) continue // 非 Arrow 路径下 geojson 必然已取到（上面 useArrow=false 分支） / non-Arrow paths always have geojson fetched (the useArrow=false branch above)
                deckRef.current?.removeOut(s.id)
                for (const suffix of ALL_RENDER_SUFFIXES) {
                  const r = RID(s.id, suffix)
                  if (map.getLayer(r)) map.removeLayer(r)
                }
                if (map.getSource(SRC(s.id))) map.removeSource(SRC(s.id))
                if (map.getSource(SRC_HEX(s.id))) map.removeSource(SRC_HEX(s.id))
                clearChartOverlay(map, s.id)
                clusterLayerIds.current.delete(RID(s.id, 'cluster'))
                if (mode === 'points') {
                  if (coincident) {
                    // 聚合显示（重合值归并）：间距 ≤ 重合值的点合并成气泡（带 point_count/__members）， / Cluster display (coincident-value merge): points within <= tolerance merge into bubbles (with point_count/__members),
                    // 气泡层 + 数字层 + 未重合点的普通圆点层；点击气泡弹成员明细（MapView click）。 / bubble layer + number layer + regular circle layer for unmerged points; clicking a bubble shows member details (MapView click).
                    map.addSource(SRC(s.id), { type: 'geojson', data: mergeCoincidentPoints(displayFc, s.clusterTolerance!), generateId: true })
                    map.addLayer(makeCoincidentClusterLayer(RID(s.id, 'cluster'), SRC(s.id), s.color, style.opacity))
                    map.addLayer(makeClusterCountLayer(RID(s.id, 'cluster-count'), SRC(s.id), style.opacity))
                    clusterLayerIds.current.add(RID(s.id, 'cluster'))
                    map.addLayer(makeRenderLayer(RID(s.id, 'circle'), SRC(s.id), 'circle', style, ['!', ['to-boolean', ['get', '__cluster']]]))
                    if (resolvedLabelField) {
                      map.addLayer(makeLabelLayer(RID(s.id, 'label'), SRC(s.id), style, resolvedLabelField, s.visible))
                    }
                  } else if (clustered) {
                    map.addSource(SRC(s.id), { type: 'geojson', data: displayFc, generateId: true, cluster: true, clusterRadius: 50, clusterMaxZoom: 16 })
                    map.addLayer(makeClusterLayer(RID(s.id, 'cluster'), SRC(s.id), s.color, style.opacity))
                    map.addLayer(makeClusterCountLayer(RID(s.id, 'cluster-count'), SRC(s.id), style.opacity))
                    clusterLayerIds.current.add(RID(s.id, 'cluster'))
                    map.addLayer(makeRenderLayer(RID(s.id, 'circle'), SRC(s.id), 'circle', style, ['!', ['has', 'point_count']]))
                    if (resolvedLabelField) {
                      map.addLayer(makeLabelLayer(RID(s.id, 'label'), SRC(s.id), style, resolvedLabelField, s.visible))
                    }
                  } else {
                    map.addSource(SRC(s.id), { type: 'geojson', data: displayFc, generateId: true })
                    for (const kind of kinds) {
                      map.addLayer(makeRenderLayer(RID(s.id, kind), SRC(s.id), kind, style))
                    }
                    // 面图层叠加外轮廓：支持 visualStyle 边界开关/线色/线宽，缺省保持压暗描边。 / Overlay an outline on polygon layers: supports visualStyle border toggle/line color/line width; defaults to a darkened stroke.
                    if (kinds.includes('fill')) {
                      map.addLayer(makeOutlineLayer(RID(s.id, 'outline'), SRC(s.id), style, s.visible))
                    }
                    // 地名标签层（位于几何与轮廓之上） / Place-label layer (above geometry and outlines)
                    if (resolvedLabelField) {
                      map.addLayer(makeLabelLayer(RID(s.id, 'label'), SRC(s.id), style, resolvedLabelField, s.visible))
                    }
                  }
                  // 叠加图表符号（饼形 / 条形；位于几何与地名之上，且原生参与 PNG 截图导出） / Overlay chart symbols (pie / bar; above geometry and labels, and natively included in PNG screenshot export)
                  if (s.chartSymbol?.enabled && s.chartSymbol.fields.length > 0) {
                    syncChartOverlay(map, s.id, displayFc, s.chartSymbol, s.visible)
                  }
                } else if (mode === 'plane') {
                  // 平面热力图：maplibre 原生 heatmap 层（GPU 平滑热色，缩放零重算、流畅） / Flat heatmap: native MapLibre heatmap layer (GPU-smoothed color ramp, zero recompute on zoom, smooth)
                  map.addSource(SRC(s.id), { type: 'geojson', data: displayFc })
                  map.addLayer(makeHeatLayer(RID(s.id, 'heat'), SRC(s.id), maxDensityOf(displayFc), style.opacity))
                  // 立即套用可见性：新层默认可见，若图层处于隐藏态需同步（后续可见性块可能不触发） / Apply visibility immediately: new layers default to visible; sync if the layer is hidden (the later visibility block may not fire)
                  map.setLayoutProperty(RID(s.id, 'heat'), 'visibility', s.visible ? 'visible' : 'none')
                } else {
                  // 蜂窝热力图：客户端把点归并成六边形（hexbinFC），fill-extrusion 柱渲染 / Hex heatmap: client aggregates points into hexagons (hexbinFC), rendered as fill-extrusion columns
                  const hex = hexbinFC(displayFc)
                  map.addSource(SRC_HEX(s.id), { type: 'geojson', data: hex })
                  map.addLayer(makeHexLayer(RID(s.id, 'hex'), SRC_HEX(s.id), maxDensityOf(hex), hexHeightFor(s.bbox), style.opacity))
                  map.setLayoutProperty(RID(s.id, 'hex'), 'visibility', s.visible ? 'visible' : 'none')
                }
              }
              if (!prev && !force && !options?.noFit) {
                // 首次出现 fit 到图层范围：优先使用服务端已算好的 s.bbox（避免扫描 8 万多边形几十万顶点， / First appearance: fit to the layer extent, preferring the server-computed s.bbox (avoids scanning 80k polygons with hundreds of thousands of vertices,
                // 且在投影坐标/SRID=0 越界时能即时给出可见提示，而不是抛 Invalid LngLat 被静默吞掉）。 / and gives an immediate visible hint for projected coordinates/SRID=0 out-of-range instead of throwing Invalid LngLat that gets silently swallowed).
                if (s.bbox) {
                  if (isValidWgsBbox(s.bbox)) {
                    const [w, so, e, n] = s.bbox
                    const sw = isGcj02Ref?.current ? wgs84ToGcj02(w, so) : [w, so] as [number, number]
                    const ne = isGcj02Ref?.current ? wgs84ToGcj02(e, n) : [e, n] as [number, number]
                    map.fitBounds([sw, ne], { padding: 60, maxZoom: 16 })
                  } else {
                    showFileEntryToast(
                      'fail',
                      `图层「${s.name}」坐标超出经纬度范围（疑似投影坐标），请在数据源中指定正确源 SRID`,
                      7500,
                    )
                  }
                } else if (displayFc) {
                  await fitToGeoJSON(map, displayFc)
                }
              }
            }
            if (isDeckMode) {
              // deck 出图可见性：更新注册表里的 spec 可见性（deck 层 visible 由图层实例控制）； / deck chart visibility: update the spec visibility in the registry (deck layer visible is controlled by the layer instance);
              // spec 从当前摘要 + dataCache 重建（与上次 upsert 内容等价，只有变化才重建）。 / the spec is rebuilt from current summaries + dataCache (equivalent to the last upsert; rebuild only on change).
              const ex = deckRef.current?.outVisibleOf(s.id)
              if (ex !== undefined && ex !== s.visible) {
                const rawCached = dataCache.current[s.id] as FeatureCollection
                deckRef.current?.upsertOut({
                  id: s.id,
                  mode: mode as DeckChartMode,
                  geojson: rawCached ? toDisplayGeoJson(rawCached) : rawCached,
                  bbox: s.bbox,
                  color: s.fillColor ?? s.color,
                  visible: s.visible,
                  params: s.modeParams,
                  opacity: s.opacity,
                  zoomRange: s.zoomRange,
                })
              }
            } else if (isRawDeck) {
              // deck 原始数据路径可见性：更新 raw spec + 用缓存数据重建 / deck raw-data path visibility: update the raw spec + rebuild from cached data
              const rv = deckRef.current?.rawVisibleOf(s.id)
              if (rv !== undefined && rv !== s.visible) {
                deckRef.current?.rebuildRaw(s)
              }
            } else {
              const vs = s.visualStyle
              const showBorder = vs ? vs.showBorder : true
              const showLabels = !!vs?.showLabels && !!resolvedLabelField
              const renderIds = mode === 'points'
                ? (clustered ? [RID(s.id, 'cluster'), RID(s.id, 'cluster-count'), RID(s.id, 'circle')] : kinds.map((k) => RID(s.id, k)))
                : mode === 'plane'
                  ? [RID(s.id, 'heat')]
                  : [RID(s.id, 'hex')]
              if (!prev || prev.visible !== s.visible || dataChanged || styleChanged) {
                for (const r of renderIds) {
                  if (!map.getLayer(r)) continue
                  const vis = r === RID(s.id, 'line') ? (s.visible && showBorder) : s.visible
                  map.setLayoutProperty(r, 'visibility', vis ? 'visible' : 'none')
                }
                const outlineId = RID(s.id, 'outline')
                if (map.getLayer(outlineId)) {
                  map.setLayoutProperty(outlineId, 'visibility', s.visible && showBorder ? 'visible' : 'none')
                }
                const labelId = RID(s.id, 'label')
                if (map.getLayer(labelId)) {
                  map.setLayoutProperty(labelId, 'visibility', s.visible && showLabels ? 'visible' : 'none')
                }
                const chartId = RID(s.id, 'chart')
                if (map.getLayer(chartId)) {
                  map.setLayoutProperty(chartId, 'visibility', s.visible && !!s.chartSymbol?.enabled ? 'visible' : 'none')
                }
              }
              // 可见范围（min/max zoom）：对本图层的全部渲染层设置 maplibre zoom 范围。 / Zoom range (min/max zoom): set the MapLibre zoom range on all render layers of this layer.
              // 每轮同步都施加，未设置时取缺省边界 0~24：本轮重建出的新渲染层、以及「清除范围」后的复位都靠这里生效。 / Applied every sync round; when unset, use the default 0-24 bounds: this is how newly rebuilt render layers and the reset after "clear range" take effect.
              // （deck 特效 / raw 大图层不走这里，由 DeckController.applyZoomRange 按缩放级别门控。） / (deck effects / raw large layers bypass this; DeckController.applyZoomRange gates them by zoom level.)
              const minZ = s.zoomRange?.min ?? 0
              const maxZ = s.zoomRange?.max ?? 24
              for (const zid of [...renderIds, RID(s.id, 'outline'), RID(s.id, 'label'), RID(s.id, 'chart')]) {
                if (map.getLayer(zid)) map.setLayerZoomRange(zid, minZ, maxZ)
              }
            }
            failedNotifyRev.delete(s.id)
            seen[s.id] = {
              rev: s.rev,
              visible: s.visible,
              mode: s.mode,
              color: s.color,
              params: s.modeParams ? JSON.stringify(s.modeParams) : '',
              style: styleKey,
              thematicKey,
              shape,
            }
            } catch (err) {
              // 单图层失败不中断其余图层；记录错误并向用户浮出可见提示（按 id+rev 去重，避免轮询刷屏）。 / One layer failing does not abort the rest; record the error and show a visible toast (deduped by id+rev to avoid poll spam).
              console.warn('[MapView] syncLayers 图层处理失败，跳过', s.id, err)
              if (failedNotifyRev.get(s.id) !== s.rev) {
                failedNotifyRev.set(s.id, s.rev)
                const msg = err instanceof Error ? err.message : String(err)
                showFileEntryToast('fail', `图层「${s.name}」渲染失败：${msg}`, 6500)
              }
            }
          }
        } catch (err) {
          // 样式未就绪 / 网络抖动：本轮跳过，下一轮重试 / Style not ready / network jitter: skip this round and retry next round
          console.warn('[MapView] syncLayers 整轮失败', err)
        }
        // 图层叠放顺序（面板拖动 / webgis_move_layer）：必须在新建层之后、高亮层置顶之前施加。 / Layer stacking order (panel drag / webgis_move_layer): must be applied after creating new layers and before raising highlight layers.
        applyLayerOrderIfNeeded(map, summaries)
        deckRef.current?.setOrder(summaries.map((s) => s.id))
        // 本轮可能新建了数据层会盖住点击高亮 → 把 gis-sel 层重新置顶（无高亮时是空操作）。 / This round may have created data layers that cover click highlights -> bring the gis-sel layer back to the top (no-op when there is no highlight).
        bringMapSelectionToTop(map)
      }

      // 复用 dataCache 不重拉数据、跳过 fit 不跳镜头。styleRebuildPending 去重。 / Reuse dataCache without refetching and skip fit without moving the camera. Dedupe with styleRebuildPending.
      const rebuildAfterStyleLoad = async (map: MapLibreMap): Promise<void> => {
        if (styleRebuildPending.current) return
        styleRebuildPending.current = true
        try {
          ensureDataLayers(map)
          // 测距源/层常驻：切底图整重建后补齐；有已提交顶点/进行中则还原几何与预览。 / Persistent measure source/layer: recreate after a full basemap rebuild; restore committed vertices/in-progress geometry and preview.
          ensureMeasureLayers(map)
          restoreMeasure()
          gisSeen.current = {}
          clusterLayerIds.current = new Set()
          syncOverlays(map, overlaysRef.current)
          if (datasetSeen.current) {
            try { await loadDataset(map, false) } catch { /* 数据集加载失败忽略，下一轮 poll 补齐 / dataset load failure is ignored; the next poll fills it in */ }
          }
          await syncLayers(map, lastLayersRef.current, true)
          // setStyle 后 deck 出图需重新注入（deck 在 styledata 自动重注入，但注册表里的图层要主动推回， / After setStyle, deck charts must be re-injected (deck auto-reinjects on styledata, but registry layers must be pushed back proactively,
          // 防止矢量底图切换后弧线/轨迹/围墙/辐射等 deck 出图丢失）。 / otherwise arc/trips/wall/radial deck charts disappear after switching vector basemaps).
          deckRef.current?.syncLayers()
          restoreSelection?.()
        } catch (err) {
          // 样式未就绪等：忽略，下一轮 poll 补齐 / Style not ready etc.: ignore and let the next poll fill in
          console.warn('[MapView] rebuildAfterStyleLoad 失败', err)
        } finally {
          styleRebuildPending.current = false
        }
      }

  return { syncLayers, rebuildAfterStyleLoad }
}
