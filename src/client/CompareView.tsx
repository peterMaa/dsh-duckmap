import type { JSX, KeyboardEvent as ReactKeyboardEvent, MutableRefObject, PointerEvent as ReactPointerEvent } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import maplibregl from 'maplibre-gl'
import type { GeoJSONSource, Map as MapLibreMap, MapGeoJSONFeature, MapMouseEvent, StyleSpecification } from 'maplibre-gl'
import type { FeatureCollection } from 'geojson'
import { AMAP_VEC_TILES, fillBasemapKeys, isGcj02Basemap, type BaseMapDef } from '../basemaps.js'
import { transformGeoJsonCoords, wgs84ToGcj02, gcj02ToWgs84 } from '../crs-gcj02.js'
import { applyBaseMap, baseStyle, ensureDataLayers, EMPTY_COLLECTION, resolveRuntimeStyleUrl } from './map-style.js'
import { createLayerSync, type LayerSync } from './layer-sync.js'
import type { DeckController } from './deck/controller.js'
import type { OverlayService } from '../webgis-services.js'
import { compareSummaries, clampComparePct } from './compare-logic.js'
import { RENDER_LAYER_KEY, RENDER_ROW_KEY } from './map-render-spec.js'
import { buildClusterPopupContent, buildPopupContent } from './map-popup.js'
import { isSelectionLayerId } from './map-highlight.js'
import { sessionUrl } from './sessionUrl.js'
import type { DisplayMode, FeaturePayload, LayerSummary } from './gis-types.js'
import type { WebgisT } from './webgis-i18n.js'
import styles from './webgis.module.css'

export interface CompareInitialView {
  center: [number, number]
  zoom: number
  bearing: number
  pitch: number
}

export interface CompareViewProps {
  sessionId?: string
  layers: LayerSummary[]
  leftIds: string[]
  rightIds: string[]
  showBasemap: boolean
  baseMap: BaseMapDef
  baseTileUrl: string
  tiandituKey: string
  cartoKey?: string
  initialView: CompareInitialView
  t: WebgisT
  onEditSelection: () => void
  onExit: () => void
  onToggleBasemap: (show: boolean) => void
  onCameraSync?: (view: CompareInitialView) => void
}

type GisSeenMap = Record<string, {
  rev: number
  visible: boolean
  mode: DisplayMode
  color?: string
  params?: string
  style?: string
  shape?: string
  thematicKey?: string
}>

interface CompareSideRuntime {
  map: MapLibreMap
  sync: LayerSync
  gisSeen: MutableRefObject<GisSeenMap>
  dataCache: MutableRefObject<Record<string, FeatureCollection>>
  renderCache: MutableRefObject<Record<string, FeatureCollection>>
  clusterLayerIds: MutableRefObject<Set<string>>
  styleRebuildPending: MutableRefObject<boolean>
  datasetSeen: MutableRefObject<string>
  datasetRev: number | null
  datasetActive: boolean
  styleReady: boolean
  disposed: boolean
  syncing: boolean
  dirty: boolean
  forcePending: boolean
}

interface ComparePopupState {
  x: number
  y: number
  content: HTMLElement
  key: number
}

/** 解析当前底图定义（填充默认瓦片与天地图 tk / CartoDB key）。 / Resolve current basemap definition with default tiles and Tianditu/CartoDB keys filled. */
function effectiveBaseMapOf(def: BaseMapDef, baseTileUrl: string, tiandituKey: string, cartoKey = ''): BaseMapDef {
  const rawUrl = def.kind === 'raster' && !def.url ? (baseTileUrl || AMAP_VEC_TILES) : def.url
  const url = fillBasemapKeys(rawUrl, tiandituKey, cartoKey)
  const labelUrl = def.labelUrl ? fillBasemapKeys(def.labelUrl, tiandituKey, cartoKey) : undefined
  return { ...def, url, ...(labelUrl ? { labelUrl } : {}) }
}

/** 无底图对比样式：不透明主题底色（右侧地图必须遮住左侧地图，避免无底图时两侧图层透出叠加）。 / Basemap-off compare style: opaque theme background so the clipped right map covers the left map's layer bleed. */
function emptyCompareStyle(): StyleSpecification {
  const theme = typeof document !== 'undefined' ? document.documentElement.getAttribute('data-duckmap-theme') : 'dark'
  const bg = theme === 'light' ? '#f8fafc' : '#181c26'
  return {
    version: 8,
    glyphs: 'https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf',
    sources: {},
    layers: [{ id: 'compare-bg', type: 'background', paint: { 'background-color': bg } }],
  }
}

function compareMapStyle(def: BaseMapDef, showBasemap: boolean): StyleSpecification | string {
  if (!showBasemap) return emptyCompareStyle()
  return def.kind === 'style' ? resolveRuntimeStyleUrl(def.url) : baseStyle([def.url], def.labelUrl ? [def.labelUrl] : undefined)
}

/**
 * 图层卷帘对比视图：两张叠放的 MapLibre 地图（左交互、右展示裁剪），
 * 仅渲染各自选中的普通矢量/栅格图层，相机同步，中间竖向拉动条，属性点选。
 */
export function CompareView({
  sessionId,
  layers,
  leftIds,
  rightIds,
  showBasemap,
  baseMap,
  baseTileUrl,
  tiandituKey,
  cartoKey = '',
  initialView,
  t,
  onEditSelection,
  onExit,
  onToggleBasemap,
  onCameraSync,
}: CompareViewProps): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null)
  const leftElRef = useRef<HTMLDivElement>(null)
  const rightElRef = useRef<HTMLDivElement>(null)
  const leftMapRef = useRef<MapLibreMap | null>(null)
  const rightMapRef = useRef<MapLibreMap | null>(null)
  const leftRtRef = useRef<CompareSideRuntime | null>(null)
  const rightRtRef = useRef<CompareSideRuntime | null>(null)
  const [ready, setReady] = useState(0)
  const [splitPct, setSplitPct] = useState(50)
  const splitPctRef = useRef(50)
  splitPctRef.current = splitPct
  const [popup, setPopup] = useState<ComparePopupState | null>(null)
  const popupContentRef = useRef<HTMLDivElement>(null)
  const [draggingSlider, setDraggingSlider] = useState(false)
  const sliderDraggingRef = useRef(false)

  const leftSummaries = useMemo(() => compareSummaries(layers, leftIds), [layers, leftIds])
  const rightSummaries = useMemo(() => compareSummaries(layers, rightIds), [layers, rightIds])
  const summariesRef = useRef<{ left: LayerSummary[]; right: LayerSummary[] }>({ left: leftSummaries, right: rightSummaries })
  summariesRef.current = { left: leftSummaries, right: rightSummaries }
  const tRef = useRef(t)
  tRef.current = t
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId
  const onCameraSyncRef = useRef(onCameraSync)
  onCameraSyncRef.current = onCameraSync
  const isGcj02Ref = useRef<boolean>(false)
  const styleSigRef = useRef('')
  const datasetCacheRef = useRef<{ rev: number | null; data: FeatureCollection | null }>({ rev: null, data: null })
  const datasetPromiseRef = useRef<Promise<FeatureCollection | null> | null>(null)
  const runSideRef = useRef<(side: 'left' | 'right', force?: boolean) => Promise<void>>(async () => {})
  const handleMapClickRef = useRef<(e: MapMouseEvent) => void>(() => {})

  const effectiveBaseMap = useMemo(
    () => effectiveBaseMapOf(baseMap, baseTileUrl, tiandituKey, cartoKey),
    [baseMap, baseTileUrl, tiandituKey, cartoKey],
  )
  const styleSig = `${showBasemap ? '1' : '0'}|${effectiveBaseMap.id}|${effectiveBaseMap.kind}|${effectiveBaseMap.url}|${effectiveBaseMap.labelUrl ?? ''}|${baseTileUrl}|${tiandituKey}|${cartoKey}`

  const closePopup = (): void => { setPopup(null) }

  const updateSplitFromClientX = (clientX: number): void => {
    const root = rootRef.current
    if (!root) return
    const rect = root.getBoundingClientRect()
    setSplitPct(clampComparePct(((clientX - rect.left) / Math.max(1, rect.width)) * 100))
  }

  // 装载两张地图与两套 LayerSync / Mount two maps and their layer sync controllers
  useEffect(() => {
    const leftEl = leftElRef.current
    const rightEl = rightElRef.current
    if (!leftEl || !rightEl) return
    const def = effectiveBaseMapOf(baseMap, baseTileUrl, tiandituKey, cartoKey)
    const gcj = isGcj02Basemap(def, baseTileUrl)
    isGcj02Ref.current = gcj
    styleSigRef.current = styleSig
    const common = {
      center: initialView.center,
      zoom: initialView.zoom,
      bearing: initialView.bearing,
      pitch: initialView.pitch,
      attributionControl: false as const,
      localIdeographFontFamily: "'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif",
      preserveDrawingBuffer: true,
    }
    const left = new maplibregl.Map({ ...common, style: compareMapStyle(def, showBasemap), container: leftEl })
    const right = new maplibregl.Map({ ...common, style: compareMapStyle(def, showBasemap), container: rightEl, interactive: false })
    leftMapRef.current = left
    rightMapRef.current = right

    const createRuntime = (map: MapLibreMap): CompareSideRuntime => {
      const gisSeen = { current: {} as GisSeenMap }
      const dataCache = { current: {} as Record<string, FeatureCollection> }
      const renderCache = { current: {} as Record<string, FeatureCollection> }
      const clusterLayerIds = { current: new Set<string>() }
      const styleRebuildPending = { current: false }
      const datasetSeen = { current: '' }
      const overlaysRef = { current: [] as OverlayService[] }
      const deckRef = { current: null as DeckController | null }
      const mapRef = { current: map }
      const sessionRefForMap = { current: sessionRef.current }
      const lastLayersRef = { current: [] as LayerSummary[] }
      const sync = createLayerSync({
        gisSeen,
        dataCache,
        renderCache,
        clusterLayerIds,
        styleRebuildPending,
        datasetSeen,
        overlaysRef,
        deckRef,
        mapRef,
        sessionRef: sessionRefForMap,
        ensureDeck: async () => null,
        restoreMeasure: () => {},
        restoreSelection: () => {},
        loadDataset: async () => {},
        lastLayersRef,
        isGcj02Ref,
      })
      return {
        map,
        sync,
        gisSeen,
        dataCache,
        renderCache,
        clusterLayerIds,
        styleRebuildPending,
        datasetSeen,
        datasetRev: null,
        datasetActive: false,
        styleReady: false,
        disposed: false,
        syncing: false,
        dirty: false,
        forcePending: false,
      }
    }
    leftRtRef.current = createRuntime(left)
    rightRtRef.current = createRuntime(right)

    const loadCompareDataset = async (rt: CompareSideRuntime, rev: number | null): Promise<void> => {
      const cached = datasetCacheRef.current
      if (cached.data == null || cached.rev !== rev) {
        if (!datasetPromiseRef.current) {
          datasetPromiseRef.current = fetch(sessionUrl(sessionRef.current, '/webgis/dataset'), { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() as Promise<FeatureCollection> : null))
            .catch(() => null)
            .finally(() => { datasetPromiseRef.current = null })
        }
        const data = await datasetPromiseRef.current
        if (!data) return
        datasetCacheRef.current = { rev, data }
      }
      const raw = datasetCacheRef.current.data
      if (!raw) return
      rt.dataCache.current.dataset = raw
      const projected = isGcj02Ref.current ? transformGeoJsonCoords(raw, wgs84ToGcj02) : raw
      const displayed: FeatureCollection = {
        ...projected,
        features: projected.features.map((f, idx) => ({
          ...f,
          properties: { ...(f.properties ?? {}), [RENDER_ROW_KEY]: idx, [RENDER_LAYER_KEY]: 'dataset' },
        })),
      }
      let source = rt.map.getSource('data') as GeoJSONSource | undefined
      if (!source) {
        rt.map.addSource('data', { type: 'geojson', data: displayed, generateId: true })
      } else {
        source.setData(displayed)
      }
      rt.datasetRev = rev
      rt.datasetActive = true
    }

    const clearCompareDataset = (rt: CompareSideRuntime): void => {
      try {
        for (const layer of [...(rt.map.getStyle()?.layers ?? [])]) {
          if (layer.id.startsWith('gis-dataset-')) rt.map.removeLayer(layer.id)
        }
        for (const sourceId of Object.keys(rt.map.getStyle()?.sources ?? {})) {
          if (sourceId === 'gis-dataset' || sourceId.startsWith('gis-dataset-')) {
            try { rt.map.removeSource(sourceId) } catch { /* ignore */ }
          }
        }
        const dataSrc = rt.map.getSource('data') as GeoJSONSource | undefined
        if (dataSrc) dataSrc.setData(EMPTY_COLLECTION as never)
        if (rt.map.getLayer('data-points')) rt.map.setLayoutProperty('data-points', 'visibility', 'none')
      } catch { /* ignore */ }
      delete rt.gisSeen.current.dataset
      rt.clusterLayerIds.current.delete('gis-dataset-cluster')
      delete rt.dataCache.current.dataset
      rt.datasetRev = null
      rt.datasetActive = false
    }

    const runSide = async (side: 'left' | 'right', force = false): Promise<void> => {
      const rt = side === 'left' ? leftRtRef.current : rightRtRef.current
      if (!rt || rt.disposed) return
      const summaries = summariesRef.current[side]
      // 注意：不能用 map.isStyleLoaded() 作为门禁——它要求全部底图 source 瓦片/字体加载完成，
      // 往往晚于 style.load，导致首次同步被跳过后再无重试（面图层不显示）。style.load 后即可安全 addSource/addLayer。
      // Do not gate on isStyleLoaded(): it stays false while basemap tiles/sprites load, skipping the only sync pass.
      if (!rt.styleReady) {
        rt.dirty = true
        rt.forcePending = rt.forcePending || force
        return
      }
      if (rt.syncing) {
        rt.dirty = true
        rt.forcePending = rt.forcePending || force
        return
      }
      rt.syncing = true
      try {
        const dataset = summaries.find((s) => s.id === 'dataset')
        if (!dataset && rt.datasetActive) clearCompareDataset(rt)
        if (force) {
          // 样式整体重建后清空地图侧 seen 状态，再按强制模式重挂全部对比图层（缓存数据不丢） / Reset per-map seen after a style rebuild, then force reattach layers from caches
          rt.gisSeen.current = {}
          rt.clusterLayerIds.current = new Set()
          ensureDataLayers(rt.map)
          if (dataset) await loadCompareDataset(rt, dataset.rev)
        } else if (dataset && rt.datasetRev !== (dataset.rev ?? null)) {
          await loadCompareDataset(rt, dataset.rev ?? null)
        }
        await rt.sync.syncLayers(rt.map, summaries, force, { noFit: true })
      } catch (err) {
        console.warn('[CompareView] 图层同步失败', side, err)
      } finally {
        rt.syncing = false
        if (rt.dirty) {
          rt.dirty = false
          const pendingForce = rt.forcePending
          rt.forcePending = false
          void runSide(side, pendingForce)
        }
      }
    }
    runSideRef.current = runSide

    const handleStyleLoad = (side: 'left' | 'right'): void => {
      const rt = side === 'left' ? leftRtRef.current : rightRtRef.current
      if (!rt) return
      rt.styleReady = true
      rt.dirty = false
      rt.forcePending = false
      rt.gisSeen.current = {}
      rt.clusterLayerIds.current = new Set()
      ensureDataLayers(rt.map)
      void runSide(side, true)
    }
    left.on('style.load', () => handleStyleLoad('left'))
    right.on('style.load', () => handleStyleLoad('right'))

    // 相机同步：左侧交互地图 → 右侧展示地图 / Camera sync: interactive left map -> display right map
    let syncing = false
    const syncRightCamera = (): void => {
      if (syncing) return
      syncing = true
      try {
        const c = left.getCenter()
        right.jumpTo({
          center: [c.lng, c.lat],
          zoom: left.getZoom(),
          bearing: left.getBearing(),
          pitch: left.getPitch(),
        })
      } catch {
        // 地图销毁期忽略 / Ignore during teardown
      }
      syncing = false
    }
    left.on('move', syncRightCamera)
    const notifyCamera = (): void => {
      const c = left.getCenter()
      onCameraSyncRef.current?.({
        center: [c.lng, c.lat],
        zoom: left.getZoom(),
        bearing: left.getBearing(),
        pitch: left.getPitch(),
      })
    }
    left.on('moveend', notifyCamera)
    left.on('movestart', () => { setPopup(null) })
    left.on('zoomstart', () => { setPopup(null) })

    left.on('click', (e) => { handleMapClickRef.current(e) })

    let ro: ResizeObserver | null = null
    const resizeBoth = (): void => {
      try { left.resize(); right.resize() } catch { /* ignore */ }
    }
    if (typeof ResizeObserver !== 'undefined' && rootRef.current) {
      ro = new ResizeObserver(() => { resizeBoth() })
      ro.observe(rootRef.current)
    }
    resizeBoth()
    setReady((n) => n + 1)

    return () => {
      ro?.disconnect()
      runSideRef.current = async () => {}
      if (leftRtRef.current) leftRtRef.current.disposed = true
      if (rightRtRef.current) rightRtRef.current.disposed = true
      leftRtRef.current = null
      rightRtRef.current = null
      leftMapRef.current = null
      rightMapRef.current = null
      try { left.remove() } catch { /* ignore */ }
      try { right.remove() } catch { /* ignore */ }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 底图/显示底图变化：两张对比地图同步应用样式 / Basemap or basemap-visibility change applied to both maps
  useEffect(() => {
    const left = leftMapRef.current
    const right = rightMapRef.current
    if (!left || !right) return
    if (styleSigRef.current === styleSig) return
    styleSigRef.current = styleSig
    const nextDef = effectiveBaseMapOf(baseMap, baseTileUrl, tiandituKey, cartoKey)
    const nextGcj = isGcj02Basemap(nextDef, baseTileUrl)
    const prevGcj = isGcj02Ref.current
    isGcj02Ref.current = nextGcj
    if (prevGcj !== nextGcj) {
      for (const map of [left, right]) {
        try {
          const c = map.getCenter()
          const [lng, lat] = nextGcj ? wgs84ToGcj02(c.lng, c.lat) : gcj02ToWgs84(c.lng, c.lat)
          map.jumpTo({ center: [lng, lat] })
        } catch { /* ignore */ }
      }
    }
    if (showBasemap) {
      void applyCompareBaseMap(left, nextDef, baseTileUrl, tiandituKey, cartoKey)
      void applyCompareBaseMap(right, nextDef, baseTileUrl, tiandituKey, cartoKey)
    } else {
      try {
        left.setStyle(emptyCompareStyle(), { diff: false })
        right.setStyle(emptyCompareStyle(), { diff: false })
      } catch { /* ignore */ }
    }
    if (prevGcj !== nextGcj) {
      void runSideRef.current('left', true)
      void runSideRef.current('right', true)
    }
  }, [styleSig, baseMap, baseTileUrl, tiandituKey, cartoKey, showBasemap])

  // 图层摘要/选择变化：各自按侧增量同步 / Summary or selection changes sync incrementally per side
  useEffect(() => {
    if (!ready) return
    void runSideRef.current('left', false)
    void runSideRef.current('right', false)
  }, [leftSummaries, rightSummaries, ready])

  // 弹窗内容 DOM 更新 / Popup content update
  useEffect(() => {
    const host = popupContentRef.current
    if (!host || !popup) return
    host.replaceChildren(popup.content)
  }, [popup])

  // 属性点选：按鼠标在拉动条左/右决定查询哪张地图的图层 / Attribute pick routes to left or right map by slider side
  handleMapClickRef.current = (e: MapMouseEvent): void => {
    const left = leftMapRef.current
    const right = rightMapRef.current
    if (!left || !right) return
    const width = left.getContainer().clientWidth || 1
    const onRight = (e.point.x / width) * 100 >= splitPctRef.current
    const side: 'left' | 'right' = onRight ? 'right' : 'left'
    const map = onRight ? right : left
    const summaries = summariesRef.current[side]
    if (summaries.length === 0) {
      setPopup(null)
      return
    }
    const datasetSelected = summaries.some((s) => s.id === 'dataset')
    const usable = (f: MapGeoJSONFeature): boolean => {
      const id = f.layer.id
      if (isSelectionLayerId(id)) return false
      if (id.startsWith('gis-')) return true
      return id === 'data-points' && datasetSelected
    }
    let hits = map.queryRenderedFeatures(e.point).filter(usable)
    if (hits.length === 0) {
      const tol = 8
      hits = map.queryRenderedFeatures([
        [e.point.x - tol, e.point.y - tol],
        [e.point.x + tol, e.point.y + tol],
      ]).filter(usable)
    }
    if (hits.length === 0) {
      setPopup(null)
      return
    }

    // 聚合圈：点击放大展开（与主地图行为一致，但用左侧交互地图飞入以保持两图同步） / Cluster bubble: zoom to expand on the interactive left map
    const clusterHit = hits.find((f) => f.properties?.cluster_id != null)
    if (clusterHit) {
      setPopup(null)
      const coords = (clusterHit.geometry as { coordinates?: unknown })?.coordinates
      const src = map.getSource(clusterHit.source) as GeoJSONSource | undefined
      const clusterId = clusterHit.properties?.cluster_id
      if (Array.isArray(coords) && coords.length >= 2 && typeof src?.getClusterExpansionZoom === 'function' && clusterId != null) {
        src.getClusterExpansionZoom(clusterId as number)
          .then((z) => {
            const zoom = typeof z === 'number' ? z : undefined
            left.easeTo({
              center: [Number(coords[0]), Number(coords[1])],
              ...(zoom != null ? { zoom: Math.max(left.getZoom() + 1, zoom) } : {}),
            })
          })
          .catch(() => {})
      }
      return
    }

    const coincidentHit = hits.find((f) => f.properties?.__cluster === true)
    if (coincidentHit) {
      const lid = /^gis-(.+)-cluster(?:-count)?$/.exec(coincidentHit.layer.id)?.[1] ?? null
      const count = Number(coincidentHit.properties?.point_count ?? 0)
      const membersRaw = coincidentHit.properties?.__members
      const members = Array.isArray(membersRaw)
        ? membersRaw.map(Number).filter((n) => Number.isInteger(n) && n >= 0)
        : []
      const key = Date.now()
      if (lid && members.length > 0) {
        const loading = document.createElement('div')
        loading.className = styles.popupRoot ?? ''
        loading.textContent = tRef.current('attr.loading')
        setPopup({ x: e.point.x, y: e.point.y, content: loading, key })
        void fetch(sessionUrl(sessionRef.current, `/webgis/layer-attrs?id=${encodeURIComponent(lid)}&rows=${encodeURIComponent(members.slice(0, 100).join(','))}`), { cache: 'no-store' })
          .then((r) => (r.ok ? r.json() as Promise<{ keys?: string[]; rows?: Array<Record<string, unknown>>; total?: number }> : null))
          .then((d) => {
            if (!d) { setPopup((prev) => (prev?.key === key ? null : prev)); return }
            const el = buildClusterPopupContent({ count: d.total ?? count, rows: d.rows ?? [] }, tRef.current)
            setPopup((prev) => (prev?.key === key ? { ...prev, content: el } : prev))
          })
          .catch(() => { setPopup((prev) => (prev?.key === key ? null : prev)) })
      } else {
        setPopup({ x: e.point.x, y: e.point.y, content: buildClusterPopupContent({ count, rows: [] }, tRef.current), key })
      }
      return
    }

    const hit = hits.find((f) => f.properties?.cluster_id == null) ?? hits[0]!
    const key = Date.now()
    const lightId = hit.properties?.[RENDER_LAYER_KEY]
    const lightRow = hit.properties?.[RENDER_ROW_KEY]
    if (typeof lightId === 'string' && typeof lightRow === 'number') {
      const loading = document.createElement('div')
      loading.className = styles.popupRoot ?? ''
      loading.textContent = tRef.current('attr.loading')
      setPopup({ x: e.point.x, y: e.point.y, content: loading, key })
      void fetch(sessionUrl(sessionRef.current, `/webgis/layer-row?id=${encodeURIComponent(lightId)}&row=${lightRow}`), { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() as Promise<{ ok?: boolean; name?: string; attrs?: Record<string, unknown> }> : null))
        .then((d) => {
          if (!d?.ok || !d.attrs) { setPopup((prev) => (prev?.key === key ? null : prev)); return }
          const feat: FeaturePayload = {
            id: null,
            layer: d.name ?? lightId,
            source: 'layer',
            geometryType: hit.geometry?.type ?? null,
            properties: d.attrs,
          }
          const el = buildPopupContent(feat, tRef.current, () => {})
          setPopup((prev) => (prev?.key === key ? { ...prev, content: el } : prev))
        })
        .catch(() => { setPopup((prev) => (prev?.key === key ? null : prev)) })
      return
    }

    const feature: FeaturePayload = {
      id: hit.id ?? null,
      layer: hit.layer.id,
      source: hit.source ?? '',
      geometryType: hit.geometry?.type ?? null,
      properties: hit.properties ?? {},
    }
    setPopup({ x: e.point.x, y: e.point.y, content: buildPopupContent(feature, tRef.current, () => {}), key })
  }

  const leftNames = leftSummaries.map((l) => l.name).join('、')
  const rightNames = rightSummaries.map((l) => l.name).join('、')

  const onDividerPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    e.preventDefault()
    e.stopPropagation()
    sliderDraggingRef.current = true
    setDraggingSlider(true)
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* ignore */ }
    updateSplitFromClientX(e.clientX)
  }
  const onDividerPointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (!sliderDraggingRef.current) return
    e.preventDefault()
    updateSplitFromClientX(e.clientX)
  }
  const endSliderDrag = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (!sliderDraggingRef.current) return
    sliderDraggingRef.current = false
    setDraggingSlider(false)
    try { e.currentTarget.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
  }
  const onDividerKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault()
      setSplitPct((v) => clampComparePct(v - 2))
    } else if (e.key === 'ArrowRight') {
      e.preventDefault()
      setSplitPct((v) => clampComparePct(v + 2))
    } else if (e.key === 'Home') {
      e.preventDefault()
      setSplitPct(0)
    } else if (e.key === 'End') {
      e.preventDefault()
      setSplitPct(100)
    }
  }

  return (
    <div ref={rootRef} className={`${styles.compareRoot}${draggingSlider ? ` ${styles.compareDragging}` : ''}`}>
      <div ref={leftElRef} className={styles.compareMapLeft} style={{ position: 'absolute', inset: 0 }} />
      <div
        ref={rightElRef}
        className={styles.compareMapRight}
        style={{ position: 'absolute', inset: 0, clipPath: `inset(0 0 0 ${splitPct}%)` }}
      />

      {showBasemap && effectiveBaseMap.attribution && (
        <div className={styles.mapAttribution} data-map-attribution="" title={effectiveBaseMap.attribution}>
          {effectiveBaseMap.attribution}
        </div>
      )}

      <div className={styles.compareTopBar}>
        <div className={styles.compareSideTag} title={leftNames || t('compare.leftEmpty')}>
          <b>{t('compare.leftLabel')}</b>
          <span>{leftNames || t('compare.leftEmpty')}</span>
        </div>
        <div className={styles.compareActions}>
          <label className={styles.compareBasemapToggle}>
            <input
              type="checkbox"
              checked={showBasemap}
              onChange={(e) => onToggleBasemap(e.target.checked)}
            />
            <span>{t('compare.showBasemap')}</span>
          </label>
          <button type="button" className={styles.compareBarBtn} onClick={onEditSelection}>
            {t('compare.adjust')}
          </button>
          <button type="button" className={`${styles.compareBarBtn} ${styles.compareBarBtnPrimary}`} onClick={onExit}>
            {t('compare.exit')}
          </button>
        </div>
        <div className={styles.compareSideTag} title={rightNames || t('compare.rightEmpty')}>
          <span>{rightNames || t('compare.rightEmpty')}</span>
          <b>{t('compare.rightLabel')}</b>
        </div>
      </div>

      {leftSummaries.length === 0 && (
        <div className={`${styles.compareEmptyHint} ${styles.compareEmptyLeft}`}>{t('compare.leftEmpty')}</div>
      )}
      {rightSummaries.length === 0 && (
        <div className={`${styles.compareEmptyHint} ${styles.compareEmptyRight}`}>{t('compare.rightEmpty')}</div>
      )}

      <div
        className={styles.compareDivider}
        style={{ left: `${splitPct}%` }}
        role="separator"
        aria-orientation="vertical"
        aria-label={t('compare.dividerAria')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(splitPct)}
        tabIndex={0}
        onPointerDown={onDividerPointerDown}
        onPointerMove={onDividerPointerMove}
        onPointerUp={endSliderDrag}
        onPointerCancel={endSliderDrag}
        onKeyDown={onDividerKeyDown}
      >
        <div className={styles.compareDividerLine} />
        <div className={styles.compareHandle} aria-hidden="true">
          <span />
          <span />
        </div>
      </div>

      {popup && (
        <div
          className={styles.comparePopup}
          style={{ left: `${popup.x}px`, top: `${popup.y}px` }}
          role="dialog"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          <button type="button" className={styles.comparePopupClose} aria-label={t('compare.cancel')} onClick={closePopup}>
            ×
          </button>
          <div ref={popupContentRef} className={styles.comparePopupBody} />
        </div>
      )}
    </div>
  )
}

/** 把底图应用到对比地图（复用 applyBaseMap 的整重建策略）。 / Apply a basemap to a compare map using the existing full-rebuild strategy. */
async function applyCompareBaseMap(
  map: MapLibreMap,
  def: BaseMapDef,
  baseTileUrl: string,
  tiandituKey: string,
  cartoKey = '',
): Promise<void> {
  await applyBaseMap(map, def, [baseTileUrl || AMAP_VEC_TILES], tiandituKey, cartoKey)
}
