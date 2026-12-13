/**
 * 图层模块「添加 ▸ 在线服务」路由：POST /webgis/online/add
 * Layer module "Add > Online Service" route: POST /webgis/online/add
 *
 * 支持 3 类在线数据源（3D Tiles 仍走 /webgis/tile3d/add）：
 * 1. `raster`（WMS / WMTS / XYZ）：作为当前会话内的栅格图层（mode='raster'）加入地图，支持排序/显隐/透明度；
 * 2. `url`：拉取公开 HTTP(S) 的 GeoJSON / Trips JSON / CSV 地址，解析为矢量图层（若识别出 tileset.json 自动转 Tile3DLayer）；
 * 3. `s3`：公开 S3 桶或预签名 URL（`https://...` 或 `s3://...`），支持 GeoJSON / CSV / GeoParquet（GeoParquet 与 s3:// 经 DuckDB httpfs 读取）。
 * Supports 3 types of online data sources (3D Tiles still use /webgis/tile3d/add):
 * 1. `raster` (WMS / WMTS / XYZ): added as a session-scoped raster layer (mode='raster') supporting ordering, visibility, and opacity;
 * 2. `url`: fetches public HTTP(S) GeoJSON / Trips JSON / CSV URLs into vector layers (auto-converts to Tile3DLayer if tileset.json is detected);
 * 3. `s3`: public S3 buckets or presigned URLs (`https://...` or `s3://...`), supporting GeoJSON / CSV / GeoParquet (GeoParquet and s3:// read via DuckDB httpfs).
 */
import type { Feature, FeatureCollection, Geometry } from 'geojson'
import { DuckDBInstance } from '@duckdb/node-api'
import wkx from 'wkx'
import { json, jsonError, readBody } from './http-utils.js'
import { loadCsvText, tryParseDeckTripsJson } from './dataset-load.js'
import { appendLayer, RESULT_COLORS, makeResultLayer, normalizeFC, summarize, type GisLayer, type RasterLayerSpec } from './geo-processing.js'
import { addTile3DLayerToState, isTileset3DJson } from './tile3d.js'
import { parseEwkbGeometry, sanitizeValue } from './postgis.js'
import type { RouteHandler } from './route-shared.js'

let onlineLayerSeq = 0

function deriveNameFromUrl(url: string, fallback: string): string {
  try {
    const u = new URL(url.replace(/^s3:\/\//i, 'https://'))
    const seg = u.pathname.split('/').filter(Boolean).pop()
    if (seg) return decodeURIComponent(seg).replace(/\.(geojson|json|csv|parquet|fgb)$/i, '').slice(0, 60) || fallback
  } catch { /* ignore */ }
  return fallback
}

function parseGeomValue(val: unknown): Geometry | null {
  if (val == null) return null
  if (val instanceof Uint8Array || Buffer.isBuffer(val)) {
    try {
      return wkx.Geometry.parse(Buffer.isBuffer(val) ? val : Buffer.from(val)).toGeoJSON() as Geometry
    } catch {
      return null
    }
  }
  if (typeof val === 'string') {
    const s = val.trim()
    if (!s) return null
    if (s.startsWith('{')) {
      try {
        const g = JSON.parse(s) as Geometry
        if (g && typeof g === 'object' && typeof (g as { type?: unknown }).type === 'string') return g
      } catch { /* ignore */ }
    }
    const ewkb = parseEwkbGeometry(s)
    if (ewkb) return ewkb.geometry
    try {
      return wkx.Geometry.parse(s).toGeoJSON() as Geometry
    } catch {
      return null
    }
  }
  return null
}

async function loadPublicS3ViaDuckDb(url: string, maxRows = 50_000): Promise<FeatureCollection> {
  const db = await DuckDBInstance.create(':memory:')
  const conn = await db.connect()
  try {
    try {
      await conn.run('INSTALL httpfs')
      await conn.run('LOAD httpfs')
    } catch {
      try {
        await conn.run('LOAD httpfs')
      } catch {
        throw new Error('读取 S3 / GeoParquet 需要 DuckDB httpfs 扩展（首次需联网自动安装）')
      }
    }
    let spatialLoaded = false
    try {
      await conn.run('LOAD spatial')
      spatialLoaded = true
    } catch {
      try {
        await conn.run('INSTALL spatial')
        await conn.run('LOAD spatial')
        spatialLoaded = true
      } catch { /* fallback without spatial */ }
    }

    const escaped = url.replace(/'/g, "''")
    const isParquet = /\.parquet(\?|$)/i.test(url)
    const isCsv = /\.csv(\?|$)/i.test(url)
    const readExpr = isParquet
      ? `read_parquet('${escaped}')`
      : isCsv
        ? `read_csv_auto('${escaped}')`
        : spatialLoaded
          ? `ST_Read('${escaped}')`
          : `read_json_auto('${escaped}')`

    const reader = await conn.runAndReadAll(`SELECT * FROM ${readExpr} LIMIT ${maxRows}`)
    const rows = reader.getRowObjectsJS() as Array<Record<string, unknown>>
    if (rows.length === 0) throw new Error('S3 数据源为空或未读取到任何记录')

    const sampleKeys = Object.keys(rows[0]!)
    const geomCol = sampleKeys.find((k) => /^(geom|geometry|wkb_geometry|the_geom|shape)$/i.test(k))
    const lonCol = sampleKeys.find((k) => /^(lon|lng|longitude|x)$/i.test(k))
    const latCol = sampleKeys.find((k) => /^(lat|latitude|y)$/i.test(k))

    const features: Feature[] = []
    for (const row of rows) {
      let geometry: Geometry | null = null
      if (geomCol) {
        geometry = parseGeomValue(row[geomCol])
      } else if (lonCol && latCol) {
        const x = Number(row[lonCol])
        const y = Number(row[latCol])
        if (Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) <= 180 && Math.abs(y) <= 90) {
          geometry = { type: 'Point', coordinates: [x, y] }
        }
      }
      if (!geometry) continue
      const properties: Record<string, unknown> = {}
      for (const k of sampleKeys) {
        if (k === geomCol) continue
        properties[k] = sanitizeValue(row[k])
      }
      features.push({ type: 'Feature', geometry, properties })
    }
    if (features.length === 0) {
      throw new Error('未能从 S3 数据中识别有效几何列（geometry/geom）或经纬度列（lon/lat）')
    }
    return { type: 'FeatureCollection', features }
  } finally {
    try { conn.closeSync() } catch { /* ignore */ }
    try { db.closeSync() } catch { /* ignore */ }
  }
}

export const handleOnlineAdd: RouteHandler = (req, res, _url, _pathname, sessionId, state, api) => {
  return void (async () => {
    try {
      const raw = await readBody(req, 32 * 1024)
      const data = JSON.parse(raw) as Record<string, unknown>
      const mode = typeof data.mode === 'string' ? data.mode.trim().toLowerCase() : 'url'
      const url = typeof data.url === 'string' ? data.url.trim() : ''
      const customName = typeof data.name === 'string' ? data.name.trim().slice(0, 80) : ''

      if (!url) return void jsonError(res, 400, '请输入服务或数据 URL')

      // 1) 会话级在线栅格服务图层（WMS / WMTS / XYZ） / 1) Session-scoped online raster service layer (WMS / WMTS / XYZ)
      if (mode === 'raster') {
        if (!/^https?:\/\/\S+/i.test(url)) {
          return void jsonError(res, 400, '栅格服务 URL 必须以 http:// 或 https:// 开头')
        }
        const rkRaw = typeof data.rasterKind === 'string' ? data.rasterKind.trim().toLowerCase() : 'xyz'
        const rasterKind: RasterLayerSpec['kind'] =
          rkRaw === 'wms' || rkRaw === 'wmts' ? rkRaw : 'xyz'
        const tsNum = Number(data.tileSize)
        const tileSize = Number.isInteger(tsNum) && tsNum >= 128 && tsNum <= 512 ? tsNum : 256
        const opNum = Number(data.opacity)
        const opacity = Number.isFinite(opNum) ? Math.max(0.1, Math.min(1, opNum)) : 0.9
        const id = `raster_${++onlineLayerSeq}`
        const layer: GisLayer = {
          id,
          name: customName || `${rasterKind.toUpperCase()} 栅格服务`,
          geojson: { type: 'FeatureCollection', features: [] },
          featureCount: 0,
          bbox: null,
          visible: true,
          color: '#3b82f6',
          rev: 1,
          source: 'online-raster',
          geometryTypes: ['Raster'],
          cluster: false,
          mode: 'raster',
          materialized: true,
          renderer: 'maplibre',
          dataFormat: 'geojson',
          raster: {
            kind: rasterKind,
            url,
            tileSize,
            opacity,
          },
        }
        state.layers = appendLayer(state.layers, layer)
        api.bumpActivateGis(sessionId)
        return void json(res, {
          ok: true,
          layer: summarize(layer),
          message: `已添加在线栅格图层「${layer.name}」`,
        })
      }

      // 2) S3 公开桶 / 预签名对象 / 2) Public S3 bucket or presigned object URL
      if (mode === 's3') {
        if (!/^(s3|https?):\/\/\S+/i.test(url)) {
          return void jsonError(res, 400, 'S3 地址必须以 s3:// 或 https:// 开头')
        }
        let fc: FeatureCollection
        let suggestedTrips = false
        if (/^https?:\/\//i.test(url) && !/\.parquet(\?|$)/i.test(url) && !/\.fgb(\?|$)/i.test(url)) {
          const ac = new AbortController()
          const timer = setTimeout(() => ac.abort(), 15_000)
          try {
            const resp = await fetch(url, { signal: ac.signal })
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
            const text = await resp.text()
            if (/\.csv(\?|$)/i.test(url) || (!text.trim().startsWith('{') && !text.trim().startsWith('['))) {
              fc = normalizeFC(loadCsvText(text))
            } else {
              const parsed = JSON.parse(text) as unknown
              const trips = tryParseDeckTripsJson(parsed)
              if (trips) {
                fc = normalizeFC(trips)
                suggestedTrips = true
              } else {
                fc = normalizeFC(parsed)
              }
            }
          } finally {
            clearTimeout(timer)
          }
        } else {
          fc = await loadPublicS3ViaDuckDb(url)
        }
        const id = `online_${++onlineLayerSeq}`
        const layer = makeResultLayer({
          id,
          name: customName || deriveNameFromUrl(url, 'S3 数据'),
          geojson: fc,
          source: 's3',
          color: RESULT_COLORS[onlineLayerSeq % RESULT_COLORS.length] ?? '#f97316',
          ...(suggestedTrips ? { mode: 'trips' as const } : {}),
        })
        state.layers = appendLayer(state.layers, layer)
        api.bumpActivateGis(sessionId)
        return void json(res, {
          ok: true,
          layer: summarize(layer),
          message: `已加载 S3 图层「${layer.name}」（${layer.featureCount} 个要素）`,
        })
      }

      // 3) 公开 HTTP(S) URL（GeoJSON / Trips JSON / CSV / tileset.json） / 3) Public HTTP(S) URL (GeoJSON / Trips JSON / CSV / tileset.json)
      if (!/^https?:\/\/\S+/i.test(url)) {
        return void jsonError(res, 400, '请输入以 http:// 或 https:// 开头的有效 URL')
      }
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), 15_000)
      let bodyText = ''
      try {
        const resp = await fetch(url, { signal: ac.signal })
        if (!resp.ok) throw new Error(`拉取 URL 失败：HTTP ${resp.status}`)
        bodyText = await resp.text()
      } finally {
        clearTimeout(timer)
      }

      const trimmed = bodyText.trim()
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        const parsed = JSON.parse(trimmed) as unknown
        if (isTileset3DJson(parsed)) {
          const t3Layer = await addTile3DLayerToState(
            api.ctx,
            state,
            sessionId,
            {
              provider: 'url',
              url,
              name: customName || deriveNameFromUrl(url, '3D Tiles'),
              pointSize: 2,
              opacity: 1,
              zOffset: 0,
            },
            api.effectiveTile3D(),
          )
          api.bumpActivateGis(sessionId)
          return void json(res, {
            ok: true,
            layer: summarize(t3Layer),
            message: `已识别为 3D Tiles 并加载「${t3Layer.name}」`,
          })
        }
        const trips = tryParseDeckTripsJson(parsed)
        const fc = normalizeFC(trips ?? parsed)
        const id = `online_${++onlineLayerSeq}`
        const layer = makeResultLayer({
          id,
          name: customName || deriveNameFromUrl(url, 'URL 图层'),
          geojson: fc,
          source: 'online-url',
          color: RESULT_COLORS[onlineLayerSeq % RESULT_COLORS.length] ?? '#f97316',
          ...(trips ? { mode: 'trips' as const } : {}),
        })
        state.layers = appendLayer(state.layers, layer)
        api.bumpActivateGis(sessionId)
        return void json(res, {
          ok: true,
          layer: summarize(layer),
          message: `已加载在线图层「${layer.name}」（${layer.featureCount} 个要素）`,
        })
      }

      // 兜底按 CSV 解析 / Fallback: parse as CSV
      const fc = normalizeFC(loadCsvText(bodyText))
      const id = `online_${++onlineLayerSeq}`
      const layer = makeResultLayer({
        id,
        name: customName || deriveNameFromUrl(url, 'URL CSV'),
        geojson: fc,
        source: 'online-url',
        color: RESULT_COLORS[onlineLayerSeq % RESULT_COLORS.length] ?? '#f97316',
      })
      state.layers = appendLayer(state.layers, layer)
      api.bumpActivateGis(sessionId)
      json(res, {
        ok: true,
        layer: summarize(layer),
        message: `已加载在线图层「${layer.name}」（${layer.featureCount} 个要素）`,
      })
    } catch (err) {
      jsonError(res, 400, err instanceof Error ? err.message : '添加在线服务失败')
    }
  })()
}
