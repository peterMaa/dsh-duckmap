/**
 * Deck.gl 原生 Tile3DLayer 独立懒加载控制器（打包进独立 assets/tile3d.js，按需加载）。
 * Standalone lazy-loaded controller for Deck.gl native `Tile3DLayer` (bundled into `assets/tile3d.js`).
 *
 * 特性：
 * Features:
 * - 独立 `MapboxOverlay({ interleaved: false, effects: [lightingEffect] })`，与 MapLibre 相机同步，
 *   避免 MapLibre v4 interleaved 深度缓冲裁剪，同时获得三维环境光 + 主方向光质感；
 *   Separate non-interleaved `MapboxOverlay` with ambient + directional lighting synced to MapLibre's camera (avoids MapLibre v4 depth-buffer clipping);
 * - 自托管 Draco WASM 解码器（`/webgis/draco_wasm_wrapper.js` + `/webgis/draco_decoder.wasm`），离线/受限网零外网依赖；
 *   Self-hosted Draco WASM decoder (`/webgis/draco_*`) for offline/restricted networks;
 * - 支持公开 HTTP(S) `tileset.json`、宿主机令牌化本地目录、Cesium Ion（`CesiumIonLoader`）与 Google Photorealistic 3D Tiles；
 *   Supports public HTTP(S) `tileset.json`, tokenized host local dirs, Cesium Ion, and Google Photorealistic 3D Tiles;
 * - `onTilesetLoad` 自动回调中心经纬度与缩放，供 MapView 首次加载时平滑飞往并切入三维俯仰视角（pitch ~52°）。
 *   `onTilesetLoad` reports center lng/lat & zoom so MapView can smoothly fly to a 3D pitched view (~52°).
 */
import type { Map as MapLibreMap } from 'maplibre-gl'
import { AmbientLight, DirectionalLight, LightingEffect } from '@deck.gl/core'
import { MapboxOverlay } from '@deck.gl/mapbox'
import { Tile3DLayer } from '@deck.gl/geo-layers'
import { CesiumIonLoader, Tiles3DLoader } from '@loaders.gl/3d-tiles'
import type { LayerSummary } from '../gis-types.js'

export interface Tile3DKeys {
  cesiumIonToken: string
  googleMapsApiKey: string
}

export interface Tile3DLoadedInfo {
  layerId: string
  name: string
  lng: number
  lat: number
  zoom: number
}

export interface Tile3DController {
  attach(map: MapLibreMap): void
  setKeys(keys: Tile3DKeys): void
  sync(layers: LayerSummary[]): void
  setOnTilesetLoad(cb: ((info: Tile3DLoadedInfo) => void) | null): void
  setOnTileError(cb: ((layerId: string, name: string, message: string) => void) | null): void
  /** 获取已加载 tileset 的中心位置（供图层面板「缩放至」按钮定位）。 / Get loaded tileset center target (for the layer panel's "Zoom to" action). */
  getViewTarget(layerId: string): Tile3DLoadedInfo | null
  destroy(): void
}

function makeLightingEffect(): LightingEffect {
  const ambient = new AmbientLight({
    color: [255, 255, 255],
    intensity: 1.35,
  })
  const sun = new DirectionalLight({
    color: [255, 248, 236],
    intensity: 2.1,
    direction: [-1, -2, -3],
  })
  return new LightingEffect({ ambient, sun })
}

/** 构造自托管 Draco 解码器选项（避免运行时请求 gstatic CDN）。 / Build self-hosted Draco decoder options (avoids runtime fetches to gstatic CDN). */
function dracoLocalOptions(): Record<string, unknown> {
  const origin = typeof location !== 'undefined' && location.origin ? location.origin : ''
  return {
    useLocalLibraries: true,
    modules: {
      'draco_wasm_wrapper.js': `${origin}/webgis/draco_wasm_wrapper.js`,
      'draco_decoder.wasm': `${origin}/webgis/draco_decoder.wasm`,
    },
  }
}

/** 从 Tileset3D 对象的 cartographicCenter / zoom 算出合法飞行目标。 / Compute a valid fly-to target from `Tileset3D.cartographicCenter` and `zoom`. */
function extractTilesetView(layerId: string, name: string, tileset: unknown): Tile3DLoadedInfo | null {
  const ts = tileset as {
    cartographicCenter?: [number, number, number]
    zoom?: number
  } | null
  if (!ts?.cartographicCenter || ts.cartographicCenter.length < 2) return null
  const [lng, lat] = ts.cartographicCenter
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null
  if (Math.abs(lng) > 180 || Math.abs(lat) > 90) return null
  const rawZoom = typeof ts.zoom === 'number' && Number.isFinite(ts.zoom) ? ts.zoom : 15.5
  const zoom = Math.max(3, Math.min(18.5, rawZoom))
  return { layerId, name, lng, lat, zoom }
}

export function createTile3DController(): Tile3DController {
  let map: MapLibreMap | null = null
  let overlay: MapboxOverlay | null = null
  let keys: Tile3DKeys = { cesiumIonToken: '', googleMapsApiKey: '' }
  let currentLayers: LayerSummary[] = []
  let onLoadCb: ((info: Tile3DLoadedInfo) => void) | null = null
  let onErrorCb: ((layerId: string, name: string, message: string) => void) | null = null
  const loadedTargets = new Map<string, Tile3DLoadedInfo>()
  const reportedErrorLayers = new Set<string>()

  const ensureOverlay = (): MapboxOverlay | null => {
    if (!map) return null
    if (!overlay) {
      overlay = new MapboxOverlay({
        interleaved: false,
        effects: [makeLightingEffect()],
      })
      map.addControl(overlay as unknown as Parameters<MapLibreMap['addControl']>[0])
    }
    return overlay
  }

  const rebuild = (): void => {
    const t3Layers = currentLayers.filter((l) => l.mode === 'tile3d' && l.visible && l.tile3d)
    if (t3Layers.length === 0) {
      if (overlay) {
        try { overlay.setProps({ layers: [] }) } catch { /* ignore */ }
      }
      return
    }
    const ov = ensureOverlay()
    if (!ov) return

    const draco = dracoLocalOptions()
    const deckLayers = t3Layers.map((layer) => {
      const spec = layer.tile3d!
      const isIon = spec.provider === 'cesium-ion'
      const isGoogle = spec.provider === 'google'

      let dataUrl = spec.url
      if (isGoogle && keys.googleMapsApiKey && !dataUrl.includes('key=')) {
        const sep = dataUrl.includes('?') ? '&' : '?'
        dataUrl = `${dataUrl}${sep}key=${encodeURIComponent(keys.googleMapsApiKey)}`
      }

      const loadOptions: Record<string, unknown> = {
        ...draco,
        '3d-tiles': {
          isTileset: 'auto',
          loadGLTF: true,
        },
        tileset: {
          maximumScreenSpaceError: 16,
          throttleRequests: true,
        },
      }
      if (isIon) {
        loadOptions['cesium-ion'] = {
          accessToken: keys.cesiumIonToken,
          ...(spec.ionAssetId ? { assetId: spec.ionAssetId } : {}),
        }
      }
      if (isGoogle && keys.googleMapsApiKey) {
        loadOptions.fetch = {
          headers: { 'X-GOOG-API-KEY': keys.googleMapsApiKey },
        }
      }

      const zOffset = typeof spec.zOffset === 'number' && Number.isFinite(spec.zOffset) ? spec.zOffset : 0

      return new Tile3DLayer({
        id: `tile3d-${layer.id}`,
        data: dataUrl,
        loader: (isIon ? CesiumIonLoader : Tiles3DLoader) as typeof Tiles3DLoader,
        loadOptions: loadOptions as never,
        pointSize: spec.pointSize ?? 2,
        opacity: spec.opacity ?? 1,
        pickable: true,
        onTilesetLoad: (tileset) => {
          if (zOffset !== 0) {
            try {
              const ts = tileset as { modelMatrix?: number[] }
              // 列主序 4x4 矩阵索引 14 = Z 轴平移（米） / Index 14 of column-major 4x4 matrix = Z-axis translation in meters
              if (Array.isArray(ts.modelMatrix) && ts.modelMatrix.length === 16) {
                ts.modelMatrix[14] = (ts.modelMatrix[14] ?? 0) + zOffset
              }
            } catch { /* ignore */ }
          }
          const info = extractTilesetView(layer.id, layer.name, tileset)
          if (info) {
            const firstTime = !loadedTargets.has(layer.id)
            loadedTargets.set(layer.id, info)
            if (firstTime) onLoadCb?.(info)
          }
        },
        onTileError: (_tile, _url, message) => {
          if (reportedErrorLayers.has(layer.id)) return
          reportedErrorLayers.add(layer.id)
          onErrorCb?.(layer.id, layer.name, String(message || '3D 瓦片加载失败'))
        },
      })
    })

    try {
      ov.setProps({ layers: deckLayers })
    } catch (err) {
      console.warn('[webgis] Tile3DLayer 渲染更新失败', err)
    }
  }

  return {
    attach(m) {
      if (map === m) return
      if (overlay && map) {
        try { map.removeControl(overlay as unknown as Parameters<MapLibreMap['removeControl']>[0]) } catch { /* ignore */ }
        try { overlay.finalize() } catch { /* ignore */ }
        overlay = null
      }
      map = m
      rebuild()
    },
    setKeys(nextKeys) {
      const changed =
        nextKeys.cesiumIonToken !== keys.cesiumIonToken
        || nextKeys.googleMapsApiKey !== keys.googleMapsApiKey
      keys = { ...nextKeys }
      if (changed) rebuild()
    },
    sync(layers) {
      currentLayers = layers
      const activeIds = new Set(layers.filter((l) => l.mode === 'tile3d').map((l) => l.id))
      for (const id of [...loadedTargets.keys()]) {
        if (!activeIds.has(id)) {
          loadedTargets.delete(id)
          reportedErrorLayers.delete(id)
        }
      }
      rebuild()
    },
    setOnTilesetLoad(cb) {
      onLoadCb = cb
    },
    setOnTileError(cb) {
      onErrorCb = cb
    },
    getViewTarget(layerId) {
      return loadedTargets.get(layerId) ?? null
    },
    destroy() {
      if (overlay && map) {
        try { map.removeControl(overlay as unknown as Parameters<MapLibreMap['removeControl']>[0]) } catch { /* ignore */ }
      }
      if (overlay) {
        try { overlay.finalize() } catch { /* ignore */ }
      }
      overlay = null
      map = null
      loadedTargets.clear()
      reportedErrorLayers.clear()
    },
  }
}
