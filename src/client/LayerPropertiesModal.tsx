import type { JSX } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { LayerSummary } from './gis-types.js'
import { sessionUrl } from './sessionUrl.js'
import { showFileEntryToast } from './file-entry.js'
import { SqlWhereBuilder } from './SqlWhereBuilder.js'
import type { WebgisT } from './webgis-i18n.js'
import styles from './webgis.module.css'

/** 图层「查询条件」的缺省值：全选（与服务端 DEFAULT_LAYER_WHERE 一致）。 / Default layer query condition: match all (aligned with server DEFAULT_LAYER_WHERE). */
const DEFAULT_QUERY = '1=1'

interface FieldMeta {
  name: string
  type: string
  sample: string
}

export interface TileSublayerMeta {
  id: string
  label?: string
  geometryType?: string
  fields?: string[]
  visible?: boolean
  color?: string
  opacity?: number
  minzoom?: number
  maxzoom?: number
}

export interface TileMetaPayload {
  provider: string
  tileKind: 'raster' | 'vector' | string
  format: string
  tileSize?: number
  bounds?: [number, number, number, number]
  minzoom?: number
  maxzoom?: number
  title?: string
  attribution?: string
  description?: string
  opacity?: number
  sourcePath?: string
  urlTemplate?: string
  token?: string
  sublayers?: TileSublayerMeta[]
  sourceGroup?: { id: string; fileName: string; format: string }
}

interface LayerMetaPayload {
  id: string
  name: string
  source: string
  mode: LayerSummary['mode']
  geometryTypes: string[]
  featureCount: number
  totalCount: number
  materialized: boolean
  crs: string
  bbox: [number, number, number, number] | null
  raster?: { kind: string; url: string; tileSize?: number; opacity?: number }
  tile3d?: { provider: string; url: string; ionAssetId?: number; sourcePath?: string; pointSize?: number; opacity?: number; zOffset?: number }
  tile?: TileMetaPayload
  symbologySummary: string
  origin: string
  selectable: boolean
  showLegend: boolean
  zoomRange?: { min?: number; max?: number }
  /** 查询条件（SQL WHERE 表达式）；未设置时为全选条件 1=1。 / Query condition (SQL WHERE expression); defaults to '1=1' when unset. */
  where: string
  /** 是否可从数据源重新加载（数据库源图层）：应用查询条件时按新条件重新查询数据源。 / Whether reloadable from upstream data source (database layers re-query source on WHERE apply). */
  reloadable: boolean
  /** 数据来自的文件名或表名（数据库源图层为表名，本地文件图层为文件名）。 / Upstream file name or table name. */
  sourceName?: string
  /** 本地文件的加载路径（按宿主机路径加载的图层才有）。 / Local host file path (present only for layers loaded from host filesystem). */
  sourcePath?: string
  filteredCount?: number
  /** 矢量层整体不透明度（0.05~1，缺省 1）。 / Overall vector layer opacity (0.05~1, default 1). */
  opacity?: number
  fields: FieldMeta[]
}

export interface LayerPropertiesModalProps {
  layer: LayerSummary | null
  sessionId?: string
  /** 各图层的选中要素信息（rowIndices + totalCount），由 LayerPanel 传入。 / Per-layer selected feature info (rowIndices + totalCount) passed from LayerPanel. */
  selectionByLayer?: Record<string, { rowIndices?: number[]; totalCount: number }>
  t: WebgisT
  onClose: () => void
  onUpdated: () => void
}

type PropsTab = 'general' | 'data' | 'query'

/**
 * 右键「属性...」3 页签 macOS 弹窗（对齐 RustGIS 最佳实践）：
 * ① 常规：图层名称（可编辑）、可见（可编辑）、几何类型、渲染模式；
 * ② 源：数据来源、保存位置、要素数、坐标系、空间范围、已选择、符号系统摘要、字段表（字段名/类型/样例）；
 * ③ 显示：栅格层透明度滑块、3D Tiles 高程偏移与点大小。
 *
 * 矢量层显示「常规 + 源」两个页签；栅格/3D Tiles 显示「常规 + 显示」两个页签。
 *
 * Context menu "Properties..." 3-tab macOS modal (aligned with RustGIS best practices):
 * 1) General: Display settings (opacity, zoom range, 3D Tiles params) + visibility, selectability, legend toggle, geometry type, mode;
 * 2) Data: Source metadata, path, feature counts, CRS, BBox, symbology summary, and field table (name/type/sample);
 * 3) Query: SQL WHERE filter builder for vector layers.
 */
export function LayerPropertiesModal({
  layer,
  sessionId,
  selectionByLayer,
  t,
  onClose,
  onUpdated,
}: LayerPropertiesModalProps): JSX.Element | null {
  const [tab, setTab] = useState<PropsTab>('general')
  const [meta, setMeta] = useState<LayerMetaPayload | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState('')

  // 常规页可编辑：可见 + 可选 + 显示图例（图层名称在图层面板的重命名里修改） / Editable on General tab: visible + selectable + showLegend (layer name is edited via Rename in LayerPanel)
  const [editVisible, setEditVisible] = useState(true)
  const [editSelectable, setEditSelectable] = useState(true)
  const [editShowLegend, setEditShowLegend] = useState(true)

  // 显示区可编辑参数（栅格透明度 / 3D Tiles 高程偏移 & 点大小 / 可见范围） / Editable Display parameters (opacity / 3D Tiles zOffset & pointSize / zoom range)
  const [opacity, setOpacity] = useState(0.9)
  const [zOffset, setZOffset] = useState('0')
  const [pointSize, setPointSize] = useState('2')
  const [zoomMin, setZoomMin] = useState('')
  const [zoomMax, setZoomMax] = useState('')
  /** 矢量瓦片子层本地编辑态（显隐/透明度/颜色）；变更经 150ms 防抖 POST update-props。 / Local editable vector-tile sublayers; edits are POSTed via 150ms debounce. */
  const [tileSublayers, setTileSublayers] = useState<Array<{
    id: string
    label?: string
    geometryType?: string
    visible: boolean
    color?: string
    opacity: number
  }>>([])
  const tilePatchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const tilePatchAbort = useRef(false)
  /** 查询页输入框里的查询条件。 / Draft WHERE condition in Query tab input. */
  const [whereExpr, setWhereExpr] = useState(DEFAULT_QUERY)
  /** 已保存的查询条件：输入内容与它不同时，「应用」才可点击，「保存」会提示先应用。 / Last saved WHERE condition: enables "Apply" when dirty and prompts to apply before closing. */
  const [savedWhere, setSavedWhere] = useState(DEFAULT_QUERY)
  const [applying, setApplying] = useState(false)

  /** 重新读取图层元数据（打开弹窗、应用查询条件之后调用）；返回读到的元数据。 / Reload layer metadata (called on open and after applying WHERE query). */
  const fetchMeta = useCallback(async (layerId: string): Promise<LayerMetaPayload | undefined> => {
    const r = await fetch(sessionUrl(sessionId, `/webgis/layer-meta?id=${encodeURIComponent(layerId)}`), { cache: 'no-store' })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const body = (await r.json()) as { ok?: boolean; meta?: LayerMetaPayload }
    if (body.meta) setMeta(body.meta)
    return body.meta
  }, [sessionId])

  useEffect(() => () => {
    if (tilePatchTimer.current) {
      clearTimeout(tilePatchTimer.current)
      tilePatchTimer.current = null
    }
  }, [])

  useEffect(() => {
    if (!layer) return
    let cancelled = false
    setTab('general')
    setLoading(true)
    setErr('')
    setApplying(false)
    fetchMeta(layer.id)
      .then((meta) => {
        if (cancelled || !meta) return
        setEditVisible(layer.visible)
        setEditSelectable(meta.selectable !== false)
        setEditShowLegend(meta.showLegend !== false)
        if (meta.raster) {
          setOpacity(meta.raster.opacity ?? 0.9)
        } else if (meta.tile3d) {
          setOpacity(meta.tile3d.opacity ?? 1)
          setZOffset(String(meta.tile3d.zOffset ?? 0))
          setPointSize(String(meta.tile3d.pointSize ?? 2))
        } else if (meta.tile) {
          setOpacity(meta.tile.opacity ?? meta.opacity ?? 1)
        } else {
          setOpacity(meta.opacity ?? 1)
        }
        setTileSublayers((meta.tile?.sublayers ?? []).map((sl) => ({
          id: sl.id,
          ...(sl.label ? { label: sl.label } : {}),
          ...(sl.geometryType ? { geometryType: sl.geometryType } : {}),
          visible: sl.visible !== false,
          ...(sl.color ? { color: sl.color } : {}),
          opacity: typeof sl.opacity === 'number' ? sl.opacity : 1,
        })))
        setZoomMin(meta.zoomRange?.min != null ? String(meta.zoomRange.min) : '')
        setZoomMax(meta.zoomRange?.max != null ? String(meta.zoomRange.max) : '')
        setWhereExpr(meta.where || DEFAULT_QUERY)
        setSavedWhere(meta.where || DEFAULT_QUERY)
      })
      .catch((e: unknown) => {
        if (!cancelled) setErr(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [layer, fetchMeta])

  if (!layer) return null

  const isRaster = layer.mode === 'raster'
  const isTile3d = layer.mode === 'tile3d'
  const isTile = layer.mode === 'tile'
  const isVector = !isRaster && !isTile3d && !isTile

  /**
   * 页签：「常规」里是显示（置顶）和常规项；「数据」里是数据来源信息和字段表（只读）；矢量层另有「查询」页。
   * Tabs: "General" (display + general toggles), "Data" (read-only source metadata & fields), plus "Query" for vector layers.
   */
  const tabs: PropsTab[] = ['general', 'data', ...(isVector ? ['query' as const] : [])]

  const selectedCount = selectionByLayer?.[layer.id]?.totalCount ?? 0

  /** 矢量层透明度的说明文案：聚合圈、热力 / 蜂窝、deck 特效各有独立透明度，按图层展示方式给出对应说明。 / Vector opacity hint key tailored to current display mode (heat/hex, deck effects, cluster, or plain). */
  const opacityHintKey =
    layer.mode === 'plane' || layer.mode === 'hex'
      ? 'layerProps.opacityHintHeat'
      : layer.mode === 'arc' || layer.mode === 'trips' || layer.mode === 'wall' || layer.mode === 'radial'
        ? 'layerProps.opacityHintEffect'
        : layer.cluster
          ? 'layerProps.opacityHintCluster'
          : 'layerProps.opacityHintPlain'

  /** 保存常规页（可见、可选、显示图例），有改动才提交；出错时停止，不继续保存显示参数。 / Save General toggles (visible, selectable, showLegend) when changed; abort display save on error. */
  const saveGeneral = async (): Promise<boolean> => {
    if (!meta) return true
    setSaving(true)
    setErr('')
    try {
      const visibleChanged = editVisible !== layer.visible
      const selectableChanged = editSelectable !== meta.selectable
      const showLegendChanged = editShowLegend !== meta.showLegend

      if (visibleChanged) {
        const res = await fetch(sessionUrl(sessionId, '/webgis/layer-action'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: layer.id, action: 'set-visible', visible: editVisible }),
        })
        const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string }
        if (!res.ok || body.ok === false) throw new Error(body.message ?? `HTTP ${res.status}`)
      }

      // selectable / showLegend 通过 update-props 批量提交 / Submit selectable & showLegend changes via update-props
      if (selectableChanged || showLegendChanged) {
        const props: Record<string, unknown> = { id: layer.id, action: 'update-props' }
        if (selectableChanged) props.selectable = editSelectable
        if (showLegendChanged) props.showLegend = editShowLegend
        const res = await fetch(sessionUrl(sessionId, '/webgis/layer-action'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(props),
        })
        const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string }
        if (!res.ok || body.ok === false) throw new Error(body.message ?? `HTTP ${res.status}`)
      }

      if (visibleChanged || selectableChanged || showLegendChanged) onUpdated()
      return true
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
      return false
    } finally {
      setSaving(false)
    }
  }

  const toColorInput = (c?: string): string => {
    if (!c) return '#3b82f6'
    const short = /^#([0-9a-fA-F]{3})$/.exec(c)
    if (short) return `#${short[1]!.split('').map((ch) => ch + ch).join('')}`
    return /^#[0-9a-fA-F]{6}$/.test(c) ? c : '#3b82f6'
  }

  /** 防抖 150ms 提交瓦片子层/整体透明度变更（纯展示变更，不 bump rev，服务端经 SSE 回显）。 / Debounced 150ms POST for tile sublayer/opacity display updates. */
  const scheduleTilePatch = (tilePatch: Record<string, unknown>): void => {
    if (!layer) return
    if (tilePatchTimer.current) clearTimeout(tilePatchTimer.current)
    tilePatchTimer.current = setTimeout(() => {
      tilePatchTimer.current = null
      if (tilePatchAbort.current) return
      void fetch(sessionUrl(sessionId, '/webgis/layer-action'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: layer.id, action: 'update-props', tile: tilePatch }),
      })
        .then(async (res) => {
          const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string }
          if (!res.ok || body.ok === false) throw new Error(body.message ?? `HTTP ${res.status}`)
          onUpdated()
        })
        .catch((e: unknown) => {
          const msg = e instanceof Error ? e.message : String(e)
          setErr(t('tile.loadFailed', { msg }))
        })
    }, 150)
  }

  const patchTileSublayer = (sid: string, patch: Partial<{ visible: boolean; opacity: number; color: string }>): void => {
    const next = tileSublayers.map((sl) => (sl.id === sid ? { ...sl, ...patch } : sl))
    setTileSublayers(next)
    scheduleTilePatch({
      sublayers: next.map((sl) => ({
        id: sl.id,
        visible: sl.visible,
        opacity: sl.opacity,
        ...(sl.color && /^#[0-9a-fA-F]{6}$/.test(sl.color) ? { color: sl.color } : {}),
      })),
    })
  }

  const changeTileOpacity = (value: number): void => {
    setOpacity(value)
    scheduleTilePatch({ opacity: value })
  }

  /** 保存显示页参数（栅格透明度 / 3D Tiles 高程偏移 & 点大小 / 瓦片透明度子层 / 可见范围）。 / Save Display parameters (opacity / 3D Tiles zOffset & pointSize / tile opacity+sublayers / zoom range). */
  const saveDisplay = async (): Promise<void> => {
    setSaving(true)
    setErr('')
    try {
      // 构造 zoomRange payload：空值=清除，有值=设置 / Build zoomRange payload: null clears, object sets min/max
      const minNum = zoomMin.trim() === '' ? undefined : Number(zoomMin)
      const maxNum = zoomMax.trim() === '' ? undefined : Number(zoomMax)
      let zoomRangePayload: unknown
      if (minNum === undefined && maxNum === undefined) {
        zoomRangePayload = null // 清除 / Clear
      } else {
        const zr: Record<string, number> = {}
        if (minNum !== undefined && Number.isFinite(minNum)) zr.min = Math.max(0, Math.min(24, Math.round(minNum)))
        if (maxNum !== undefined && Number.isFinite(maxNum)) zr.max = Math.max(0, Math.min(24, Math.round(maxNum)))
        if (zr.min !== undefined && zr.max !== undefined && zr.min >= zr.max) {
          throw new Error(t('layerProps.zoomRangeError'))
        }
        zoomRangePayload = zr
      }

      const payload: Record<string, unknown> = {
        id: layer.id,
        action: 'update-props',
        // 3D Tiles 不支持可见范围：不下发该字段（避免把其它属性的保存误当成「清除范围」）。 / 3D Tiles does not support zoomRange: omit field to avoid clearing unintentionally.
        ...(isTile3d ? {} : { zoomRange: zoomRangePayload }),
      }
      // 矢量层 / 栅格 / 3D Tiles 各自的透明度与专用参数 / Layer opacity and mode-specific parameters for vector / raster / 3D Tiles
      if (isVector || isRaster || isTile) payload.opacity = opacity
      if (isTile) {
        if (tilePatchTimer.current) {
          clearTimeout(tilePatchTimer.current)
          tilePatchTimer.current = null
        }
        payload.tile = {
          opacity,
          ...(tileSublayers.length > 0
            ? {
                sublayers: tileSublayers.map((sl) => ({
                  id: sl.id,
                  visible: sl.visible,
                  opacity: sl.opacity,
                  ...(sl.color && /^#[0-9a-fA-F]{6}$/.test(sl.color) ? { color: sl.color } : {}),
                })),
              }
            : {}),
        }
      }
      if (isTile3d) {
        payload.opacity = opacity
        payload.zOffset = Number(zOffset) || 0
        payload.pointSize = Number(pointSize) || 2
      }
      const res = await fetch(sessionUrl(sessionId, '/webgis/layer-action'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string }
      if (!res.ok || body.ok === false) throw new Error(body.message ?? `HTTP ${res.status}`)
      showFileEntryToast('ok', t('settings.saved'), 2500)
      onUpdated()
      onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  /** 常规页的「保存」：常规项和显示参数在同一页，依次保存；常规项保存出错时不保存显示参数。 / "Save" on General tab: saves general toggles then display params; aborts if general save fails. */
  const saveGeneralPage = async (): Promise<void> => {
    if (!(await saveGeneral())) return
    await saveDisplay()
  }

  /** 输入的查询条件与已保存的是否不同。 / Whether the draft query condition differs from the saved one. */
  const whereDirty = whereExpr.trim() !== savedWhere.trim()

  /**
   * 应用查询条件：条件正确才会保存，弹窗保持打开，地图随即按新条件更新。
   * 数据库源图层按新条件重新查询数据源（能取回加载时被截断的要素）；其余图层只在已加载的数据上过滤。
   * Apply WHERE query: saves valid condition while keeping modal open and refreshing map immediately.
   * Reloadable DB layers re-query upstream data source; other layers filter in-memory loaded data.
   */
  const applyQuery = async (): Promise<void> => {
    if (!whereDirty || applying) return
    setApplying(true)
    setErr('')
    try {
      const res = await fetch(sessionUrl(sessionId, '/webgis/layer-action'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(meta?.reloadable
          ? { id: layer.id, action: 'reload', where: whereExpr.trim() || null }
          : { id: layer.id, action: 'update-props', where: whereExpr.trim() || null }),
      })
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string; where?: string }
      if (!res.ok || body.ok === false) throw new Error(body.message ?? `HTTP ${res.status}`)
      setSavedWhere(body.where || DEFAULT_QUERY)
      setWhereExpr(body.where || DEFAULT_QUERY)
      // 重新读取元数据，让「源」页的要素数和过滤后数量跟着更新（读失败不影响已应用的结果） / Refresh metadata so feature & filtered counts on Data tab update immediately
      const latest = await fetchMeta(layer.id).catch(() => undefined)
      if (latest) {
        setSavedWhere(latest.where || DEFAULT_QUERY)
        setWhereExpr(latest.where || DEFAULT_QUERY)
      }
      showFileEntryToast('ok', body.message ?? t('layerProps.whereApplied'), 3000)
      onUpdated()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setApplying(false)
    }
  }

  /** 关闭查询页：查询条件只能通过「应用」保存；改了条件还没应用时，提示先应用。 / Close from Query tab: prompts user to click "Apply" first if draft query has unapplied edits. */
  const saveQuery = (): void => {
    if (whereDirty) {
      setErr(t('layerProps.whereApplyFirst'))
      return
    }
    onClose()
  }

  return (
    <div
      className={styles.projectModalBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={t('layerProps.title')}
      onPointerDown={onClose}
    >
      <div
        className={`${styles.projectModalCard} ${styles.layerPropsModal}`}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div className={styles.saveModalHead}>
          <div className={styles.projectModalTitle}>{t('layerProps.title')} · {layer.name}</div>
          <button type="button" className={styles.attrDrawerClose} onClick={onClose} aria-label={t('attr.close')}>
            ×
          </button>
        </div>

        {tabs.length > 1 && (
          <div className={styles.tile3dSeg} style={{ gridTemplateColumns: `repeat(${tabs.length}, minmax(0, 1fr))` }} role="tablist">
            {tabs.map((tb) => (
              <button
                key={tb}
                type="button"
                role="tab"
                aria-selected={tab === tb}
                className={`${styles.tile3dSegBtn}${tab === tb ? ` ${styles.tile3dSegBtnActive}` : ''}`}
                onClick={() => setTab(tb)}
              >
                {tb === 'general'
                  ? t('layerProps.tabGeneral')
                  : tb === 'data'
                    ? t('layerProps.sectionData')
                    : t('layerProps.tabQuery')}
              </button>
            ))}
          </div>
        )}

        {loading && <div className={styles.tile3dHint}>{t('attr.loading')}</div>}

        {/* ---- 常规页：显示（置顶）→ 常规项 / General tab: Display (top) -> General toggles ---- */}
        {!loading && meta && tab === 'general' && (
          <div className={styles.layerPropsGrid}>
            <div className={styles.layerPropsSubCard}>
              <div className={styles.layerPropsSubTitle}>{t('layerProps.tabDisplay')}</div>
              {/* 矢量层整体不透明度：名称与调节条同一行；说明文字解释它与样式里的填充透明度叠加 / Vector layer overall opacity: single-row label + slider; hint explains how it multiplies with fill opacity */}
              {isVector && (
                <>
                  <label className={styles.layerPropsSliderRow}>
                    <span className={styles.layerPropsSliderLabel}>{t('addOnline.opacityLabel')}: {Math.round(opacity * 100)}%</span>
                    <input
                      type="range"
                      min={0.05}
                      max={1}
                      step={0.05}
                      value={opacity}
                      onChange={(e) => setOpacity(Number(e.target.value))}
                    />
                  </label>
                  <div className={styles.tile3dHint}>{t(opacityHintKey)}</div>
                </>
              )}
              {isRaster && (
                <label className={styles.layerPropsSliderRow}>
                  <span className={styles.layerPropsSliderLabel}>{t('addOnline.opacityLabel')}: {Math.round(opacity * 100)}%</span>
                  <input
                    type="range"
                    min={0.05}
                    max={1}
                    step={0.05}
                    value={opacity}
                    onChange={(e) => setOpacity(Number(e.target.value))}
                  />
                </label>
              )}
              {isTile && (
                <>
                  <label className={styles.layerPropsSliderRow}>
                    <span className={styles.layerPropsSliderLabel}>{t('addOnline.opacityLabel')}: {Math.round(opacity * 100)}%</span>
                    <input
                      type="range"
                      min={0.05}
                      max={1}
                      step={0.05}
                      value={opacity}
                      onChange={(e) => changeTileOpacity(Number(e.target.value))}
                    />
                  </label>
                  <div className={styles.tile3dHint}>{t('layerProps.tileOpacityHint')}</div>
                  {meta.tile?.tileKind === 'vector' && tileSublayers.length > 0 && (
                    <div className={styles.tileSublayerList}>
                      <div className={styles.layerPropsSubTitle}>{t('layerProps.tileSublayers')} ({tileSublayers.length})</div>
                      {tileSublayers.map((sl) => (
                        <div key={sl.id} className={styles.tileSublayerRow} title={sl.id}>
                          <label className={styles.tileSublayerVisible} title={t('layerProps.tileSublayerVisible')}>
                            <input
                              type="checkbox"
                              checked={sl.visible}
                              onChange={(e) => patchTileSublayer(sl.id, { visible: e.target.checked })}
                            />
                          </label>
                          <span className={styles.tileSublayerName}>
                            {sl.label || sl.id}
                            {sl.geometryType ? ` · ${sl.geometryType}` : ''}
                          </span>
                          <label className={styles.tileSublayerColor} title={t('layerProps.tileSublayerColor')}>
                            <input
                              type="color"
                              value={toColorInput(sl.color)}
                              onChange={(e) => patchTileSublayer(sl.id, { color: e.target.value })}
                            />
                          </label>
                          <label className={styles.tileSublayerOpacity} title={t('layerProps.tileSublayerOpacity')}>
                            <input
                              type="range"
                              min={0.05}
                              max={1}
                              step={0.05}
                              value={sl.opacity}
                              onChange={(e) => patchTileSublayer(sl.id, { opacity: Number(e.target.value) })}
                            />
                            <span>{Math.round(sl.opacity * 100)}%</span>
                          </label>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
              {isTile3d && (
                <>
                  <label className={styles.layerPropsSliderRow}>
                    <span className={styles.layerPropsSliderLabel}>{t('addOnline.opacityLabel')}: {Math.round(opacity * 100)}%</span>
                    <input type="range" min={0.05} max={1} step={0.05} value={opacity} onChange={(e) => setOpacity(Number(e.target.value))} />
                  </label>
                  <div className={styles.layerPropsPair}>
                    <label className={styles.saveNameField}>
                      <span className={styles.saveNameLabel}>{t('tile3d.zOffsetLabel')}</span>
                      <input type="number" className={styles.saveNameInput} value={zOffset} onChange={(e) => setZOffset(e.target.value)} />
                    </label>
                    <label className={styles.saveNameField}>
                      <span className={styles.saveNameLabel}>{t('tile3d.pointSizeLabel')}</span>
                      <input type="number" min={0.5} max={24} step={0.5} className={styles.saveNameInput} value={pointSize} onChange={(e) => setPointSize(e.target.value)} />
                    </label>
                  </div>
                </>
              )}
              {/* 可见范围（min/max zoom）—— 矢量层与栅格层；最小与最大同一行、等宽。3D Tiles 不支持，不显示 / Zoom visibility range (min/max zoom) for vector & raster layers; hidden for 3D Tiles */}
              {!isTile3d && (
                <>
                  <div className={styles.layerPropsPair}>
                    <label className={styles.saveNameField}>
                      <span className={styles.saveNameLabel}>{t('layerProps.zoomMin')}</span>
                      <input
                        type="number"
                        min={0}
                        max={24}
                        step={1}
                        className={styles.saveNameInput}
                        value={zoomMin}
                        placeholder="0"
                        onChange={(e) => setZoomMin(e.target.value)}
                      />
                    </label>
                    <label className={styles.saveNameField}>
                      <span className={styles.saveNameLabel}>{t('layerProps.zoomMax')}</span>
                      <input
                        type="number"
                        min={0}
                        max={24}
                        step={1}
                        className={styles.saveNameInput}
                        value={zoomMax}
                        placeholder="24"
                        onChange={(e) => setZoomMax(e.target.value)}
                      />
                    </label>
                  </div>
                  <div className={styles.tile3dHint}>{t('layerProps.zoomRangeHint')}</div>
                </>
              )}
            </div>

            <div className={styles.layerPropsRow}>
              <span>{t('layerProps.visible')}</span>
              <label className={styles.saveNameField} style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <input
                  type="checkbox"
                  checked={editVisible}
                  onChange={(e) => setEditVisible(e.target.checked)}
                />
                <span style={{ fontSize: 13 }}>{editVisible ? '✓' : '×'}</span>
              </label>
            </div>
            <div className={styles.layerPropsRow}>
              <span>{t('layerProps.selectable')}</span>
              <label className={styles.saveNameField} style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <input
                  type="checkbox"
                  checked={editSelectable}
                  onChange={(e) => setEditSelectable(e.target.checked)}
                />
                <span style={{ fontSize: 13 }}>{editSelectable ? '✓' : '×'}</span>
              </label>
            </div>
            <div className={styles.layerPropsRow}>
              <span>{t('layerProps.showLegend')}</span>
              <label className={styles.saveNameField} style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <input
                  type="checkbox"
                  checked={editShowLegend}
                  onChange={(e) => setEditShowLegend(e.target.checked)}
                />
                <span style={{ fontSize: 13 }}>{editShowLegend ? '✓' : '×'}</span>
              </label>
            </div>
            <div className={styles.layerPropsRow}><span>{t('layerProps.geomType')}</span><span>{meta.geometryTypes.join(' / ') || '—'}</span></div>
            <div className={styles.layerPropsRow}><span>{t('layerProps.mode')}</span><span>{meta.mode}</span></div>
          </div>
        )}

        {/* ---- 数据页：数据 + 字段（只读） / Data tab: Source metadata + Fields (read-only) ---- */}
        {!loading && meta && tab === 'data' && (
          <div className={styles.layerPropsGrid}>
            {meta.tile && (
              <div className={styles.layerPropsSubCard}>
                <div className={styles.layerPropsSubTitle}>{t('layerProps.tileInfo')}</div>
                {(!meta.tile.token || !meta.tile.urlTemplate) && (
                  <div className={styles.tile3dHint} style={{ color: 'var(--dm-amber)' }}>{t('layerProps.tileUnavailable')}</div>
                )}
                <div className={styles.layerPropsRow}>
                  <span>{t('layerProps.tileProvider')}</span>
                  <span>{meta.tile.provider === 'mbtiles' ? 'MBTiles' : 'PMTiles'}</span>
                </div>
                <div className={styles.layerPropsRow}>
                  <span>{t('layerProps.tileKind')}</span>
                  <span>{meta.tile.tileKind === 'vector' ? t('tile.badgeVector') : t('tile.badgeRaster')}</span>
                </div>
                <div className={styles.layerPropsRow}>
                  <span>{t('layerProps.tileFormat')}</span>
                  <code>{String(meta.tile.format ?? '').toUpperCase()}{meta.tile.tileSize ? ` · ${meta.tile.tileSize}px` : ''}</code>
                </div>
                <div className={styles.layerPropsRow}>
                  <span>{t('layerProps.tileZoom')}</span>
                  <span>{t('tile.zoomRange', { min: String(meta.tile.minzoom ?? 0), max: String(meta.tile.maxzoom ?? 24) })}</span>
                </div>
                {meta.tile.bounds && (
                  <div className={styles.layerPropsRow}>
                    <span>{t('layerProps.tileBounds')}</span>
                    <code className={styles.layerPropsBreak}>{meta.tile.bounds.map((v) => Number(v).toFixed(5)).join(', ')}</code>
                  </div>
                )}
                {meta.tile.attribution && (
                  <div className={styles.layerPropsRow}>
                    <span>{t('layerProps.tileAttribution')}</span>
                    <span className={styles.layerPropsBreak}>{meta.tile.attribution}</span>
                  </div>
                )}
                {meta.tile.description && (
                  <div className={styles.layerPropsRow}>
                    <span>{t('layerProps.tileDescription')}</span>
                    <span className={styles.layerPropsBreak}>{meta.tile.description}</span>
                  </div>
                )}
                {(meta.tile.sourcePath || meta.sourcePath) && (
                  <div className={styles.layerPropsRow}>
                    <span>{t('layerProps.tileSourcePath')}</span>
                    <code className={styles.layerPropsBreak} title={meta.tile.sourcePath ?? meta.sourcePath}>
                      {meta.tile.sourcePath ?? meta.sourcePath}
                    </code>
                  </div>
                )}
                {meta.tile.sourceGroup && (
                  <div className={styles.layerPropsRow}>
                    <span>{t('tile.sourceGroup', { name: '' }).replace(/[：:]\s*$/, '')}</span>
                    <span className={styles.layerPropsBreak}>{meta.tile.sourceGroup.fileName}</span>
                  </div>
                )}
              </div>
            )}
            {/* 数据 / Source data */}
            <div className={styles.layerPropsSubCard}>
              <div className={styles.layerPropsSubTitle}>{t('layerProps.sectionData')}</div>
              <div className={styles.layerPropsRow}>
                <span>{t('layerProps.sourceName')}</span>
                <code className={styles.layerPropsBreak}>{meta.sourceName ?? '—'}</code>
              </div>
            {(meta.raster?.url || meta.tile3d) && (
              <div className={styles.layerPropsRow}>
                <span>{t('layerProps.source')}</span>
                <code className={styles.layerPropsBreak}>{meta.raster?.url ?? meta.tile3d?.sourcePath ?? meta.tile3d?.url}</code>
              </div>
            )}
            {(meta.sourcePath || meta.tile3d?.sourcePath) && (
              <div className={styles.layerPropsRow}>
                <span>{t('layerProps.sourcePath')}</span>
                <code className={styles.layerPropsBreak} title={meta.sourcePath ?? meta.tile3d?.sourcePath}>
                  {meta.sourcePath ?? meta.tile3d?.sourcePath}
                </code>
              </div>
            )}
            <div className={styles.layerPropsRow}><span>{t('layerProps.source')}</span><code>{meta.source}</code></div>
            <div className={styles.layerPropsRow}><span>{t('layerProps.origin')}</span><span>{meta.origin}</span></div>
            <div className={styles.layerPropsRow}>
              <span>{t('layerProps.featureCount')}</span>
              <span>
                {meta.totalCount}{!meta.materialized ? ` (${t('layerProps.sampled')} ${meta.featureCount})` : ''}
                {meta.filteredCount != null && (
                  <span style={{ color: 'var(--dm-amber)' }}> → {meta.filteredCount}</span>
                )}
              </span>
            </div>
            {selectedCount > 0 && (
              <div className={styles.layerPropsRow}>
                <span>{t('layerProps.selected')}</span>
                <span>{selectedCount}</span>
              </div>
            )}
            <div className={styles.layerPropsRow}><span>{t('layerProps.crs')}</span><span>{meta.crs}</span></div>
            {meta.bbox && (
              <div className={styles.layerPropsRow}>
                <span>{t('layerProps.bbox')}</span>
                <code className={styles.layerPropsBreak}>
                  {meta.bbox.map((v) => v.toFixed(5)).join(', ')}
                </code>
              </div>
            )}
            <div className={styles.layerPropsRow}><span>{t('layerProps.symbology')}</span><span>{meta.symbologySummary}</span></div>
            {meta.where && (
              <div className={styles.layerPropsRow}>
                <span>{t('layerProps.whereLabel')}</span>
                <code className={styles.layerPropsBreak} style={{ color: 'var(--dm-amber)' }}>{meta.where}</code>
              </div>
            )}

            </div>

            {/* 字段 / Fields */}
            <div className={styles.layerPropsSubCard}>
              <div className={styles.layerPropsSubTitle}>{t('layerProps.sectionFields')} ({meta.fields.length})</div>
            <div className={styles.layerPropsTableWrap}>
              {meta.fields.length === 0 ? (
                <div className={styles.tile3dHint}>{t('attr.empty')}</div>
              ) : (
                <table className={styles.layerPropsTable}>
                  <thead>
                    <tr>
                      <th>{t('layerProps.colName')}</th>
                      <th>{t('layerProps.colType')}</th>
                      <th>{t('layerProps.colSample')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {meta.fields.map((f) => (
                      <tr key={f.name}>
                        <td>{f.name}</td>
                        <td><span className={styles.settingsListRowKind}>{f.type}</span></td>
                        <td title={f.sample}>{f.sample || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
            </div>
          </div>
        )}

        {/* ---- 查询页（查询条件，与「添加数据库源」的可选设置共用构造器） / Query tab (SQL WHERE builder shared with "Add Database Source") ---- */}
        {!loading && meta && tab === 'query' && (
          <div className={styles.layerPropsGrid}>
            <SqlWhereBuilder
              value={whereExpr}
              onChange={setWhereExpr}
              fields={meta.fields}
              t={t}
              placeholder={t('layerProps.wherePlaceholder')}
              hint={t('layerProps.whereHint')}
              maxLength={4096}
              maxFieldChips={60}
              clearTo={DEFAULT_QUERY}
              onSubmit={() => void applyQuery()}
              onApply={() => void applyQuery()}
              applyDisabled={!whereDirty}
              applyBusy={applying}
            />
          </div>
        )}

        {err && <div className={styles.tile3dErr}>{err}</div>}

        <div className={styles.projectModalActions}>
          <button type="button" className={styles.projectModalBtn} onClick={onClose}>
            {t('attr.close')}
          </button>
          {tab === 'general' && (
            <button
              type="button"
              className={`${styles.projectModalBtn} ${styles.projectModalBtnPrimary}`}
              disabled={saving}
              onClick={() => void saveGeneralPage()}
            >
              {saving ? t('settings.saving') : t('settings.save')}
            </button>
          )}
          {tab === 'query' && (
            <button
              type="button"
              className={`${styles.projectModalBtn} ${styles.projectModalBtnPrimary}`}
              disabled={saving || applying}
              onClick={saveQuery}
            >
              {saving ? t('settings.saving') : t('settings.save')}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
