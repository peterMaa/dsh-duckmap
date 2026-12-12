import { useEffect, useState } from 'react'
import type { LayerSummary } from './gis-types.js'
import { sessionUrl } from './sessionUrl.js'
import { showFileEntryToast } from './file-entry.js'
import type { WebgisT } from './webgis-i18n.js'
import styles from './webgis.module.css'

interface FieldMeta {
  name: string
  type: string
  sample: string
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
  symbologySummary: string
  origin: string
  selectable: boolean
  showLegend: boolean
  zoomRange?: { min?: number; max?: number }
  where?: string
  filteredCount?: number
  /** 矢量层整体不透明度（0.05~1，缺省 1）。 */
  opacity?: number
  fields: FieldMeta[]
}

export interface LayerPropertiesModalProps {
  layer: LayerSummary | null
  sessionId?: string
  /** 各图层的选中要素信息（rowIndices + totalCount），由 LayerPanel 传入。 */
  selectionByLayer?: Record<string, { rowIndices?: number[]; totalCount: number }>
  t: WebgisT
  onClose: () => void
  onUpdated: () => void
}

type PropsTab = 'general' | 'source' | 'display' | 'query'

/**
 * 右键「属性...」3 页签 macOS 弹窗（对齐 RustGIS 最佳实践）：
 * ① 常规：图层名称（可编辑）、可见（可编辑）、几何类型、渲染模式；
 * ② 源：数据来源、保存位置、要素数、坐标系、空间范围、已选择、符号系统摘要、字段表（字段名/类型/样例）；
 * ③ 显示：栅格层透明度滑块、3D Tiles 高程偏移与点大小。
 *
 * 矢量层显示「常规 + 源」两个页签；栅格/3D Tiles 显示「常规 + 显示」两个页签。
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

  // 常规页可编辑：名称 + 可见 + 可选 + 显示图例
  const [editName, setEditName] = useState('')
  const [editVisible, setEditVisible] = useState(true)
  const [editSelectable, setEditSelectable] = useState(true)
  const [editShowLegend, setEditShowLegend] = useState(true)
  /** 标记名称是否被用户修改过（未改不触发保存）。 */
  const [nameDirty, setNameDirty] = useState(false)

  // 显示页可编辑参数（栅格透明度 / 3D Tiles 高程偏移 & 点大小 / 可见范围）
  const [opacity, setOpacity] = useState(0.9)
  const [zOffset, setZOffset] = useState('0')
  const [pointSize, setPointSize] = useState('2')
  const [zoomMin, setZoomMin] = useState('')
  const [zoomMax, setZoomMax] = useState('')
  const [whereExpr, setWhereExpr] = useState('')

  useEffect(() => {
    if (!layer) return
    let cancelled = false
    setTab('general')
    setNameDirty(false)
    setLoading(true)
    setErr('')
    fetch(sessionUrl(sessionId, `/webgis/layer-meta?id=${encodeURIComponent(layer.id)}`), { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((body: { ok?: boolean; meta?: LayerMetaPayload }) => {
        if (cancelled || !body.meta) return
        setMeta(body.meta)
        setEditName(body.meta.name)
        setEditVisible(layer.visible)
        setEditSelectable(body.meta.selectable !== false)
        setEditShowLegend(body.meta.showLegend !== false)
        if (body.meta.raster) {
          setOpacity(body.meta.raster.opacity ?? 0.9)
        } else if (body.meta.tile3d) {
          setOpacity(body.meta.tile3d.opacity ?? 1)
          setZOffset(String(body.meta.tile3d.zOffset ?? 0))
          setPointSize(String(body.meta.tile3d.pointSize ?? 2))
        } else {
          setOpacity(body.meta.opacity ?? 1)
        }
        setZoomMin(body.meta.zoomRange?.min != null ? String(body.meta.zoomRange.min) : '')
        setZoomMax(body.meta.zoomRange?.max != null ? String(body.meta.zoomRange.max) : '')
        setWhereExpr(body.meta.where ?? '')
      })
      .catch((e: unknown) => {
        if (!cancelled) setErr(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [layer, sessionId])

  if (!layer) return null

  const isRaster = layer.mode === 'raster'
  const isTile3d = layer.mode === 'tile3d'
  const isVector = !isRaster && !isTile3d

  /** 矢量层显示「常规 + 源 + 显示 + 查询」；栅格/3D Tiles 显示「常规 + 显示」。 */
  const tabs: PropsTab[] = isVector ? ['general', 'source', 'display', 'query'] : ['general', 'display']

  const selectedCount = selectionByLayer?.[layer.id]?.totalCount ?? 0

  /** 矢量层透明度的说明文案：聚合圈、热力 / 蜂窝、deck 特效各有独立透明度，按图层展示方式给出对应说明。 */
  const opacityHintKey =
    layer.mode === 'plane' || layer.mode === 'hex'
      ? 'layerProps.opacityHintHeat'
      : layer.mode === 'arc' || layer.mode === 'trips' || layer.mode === 'wall' || layer.mode === 'radial'
        ? 'layerProps.opacityHintEffect'
        : layer.cluster
          ? 'layerProps.opacityHintCluster'
          : 'layerProps.opacityHintPlain'

  /** 保存常规页编辑（名称 + 可见 + 可选 + 显示图例），复用已有 layer-action。 */
  const saveGeneral = async (): Promise<void> => {
    if (!meta) return
    setSaving(true)
    setErr('')
    try {
      const trimmed = editName.trim()
      const nameChanged = nameDirty && trimmed && trimmed !== meta.name
      const visibleChanged = editVisible !== layer.visible
      const selectableChanged = editSelectable !== meta.selectable
      const showLegendChanged = editShowLegend !== meta.showLegend

      if (nameChanged) {
        const res = await fetch(sessionUrl(sessionId, '/webgis/layer-action'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: layer.id, action: 'rename', name: trimmed }),
        })
        const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string }
        if (!res.ok || body.ok === false) throw new Error(body.message ?? `HTTP ${res.status}`)
      }

      if (visibleChanged) {
        const res = await fetch(sessionUrl(sessionId, '/webgis/layer-action'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: layer.id, action: 'set-visible', visible: editVisible }),
        })
        const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string }
        if (!res.ok || body.ok === false) throw new Error(body.message ?? `HTTP ${res.status}`)
      }

      // selectable / showLegend 通过 update-props 批量提交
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

      if (nameChanged || visibleChanged || selectableChanged || showLegendChanged) {
        showFileEntryToast('ok', t('settings.saved'), 2500)
        onUpdated()
      }
      setNameDirty(false)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  /** 保存显示页参数（栅格透明度 / 3D Tiles 高程偏移 & 点大小 / 可见范围）。 */
  const saveDisplay = async (): Promise<void> => {
    setSaving(true)
    setErr('')
    try {
      // 构造 zoomRange payload：空值=清除，有值=设置
      const minNum = zoomMin.trim() === '' ? undefined : Number(zoomMin)
      const maxNum = zoomMax.trim() === '' ? undefined : Number(zoomMax)
      let zoomRangePayload: unknown
      if (minNum === undefined && maxNum === undefined) {
        zoomRangePayload = null // 清除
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
        // 3D Tiles 不支持可见范围：不下发该字段（避免把其它属性的保存误当成「清除范围」）。
        ...(isTile3d ? {} : { zoomRange: zoomRangePayload }),
      }
      // 矢量层 / 栅格 / 3D Tiles 各自的透明度与专用参数
      if (isVector || isRaster) payload.opacity = opacity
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

  /** 保存查询页定义查询表达式（where）。 */
  const saveQuery = async (): Promise<void> => {
    setSaving(true)
    setErr('')
    try {
      const trimmed = whereExpr.trim()
      const res = await fetch(sessionUrl(sessionId, '/webgis/layer-action'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: layer.id,
          action: 'update-props',
          where: trimmed || null,
        }),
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

  const hasGeneralChanges = (nameDirty && editName.trim() && editName.trim() !== (meta?.name ?? ''))
    || (editVisible !== layer.visible)
    || (meta != null && editSelectable !== meta.selectable)
    || (meta != null && editShowLegend !== meta.showLegend)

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
                : tb === 'source'
                  ? `${t('layerProps.tabSource')} (${meta?.fields.length ?? 0})`
                  : tb === 'display'
                    ? t('layerProps.tabDisplay')
                    : t('layerProps.tabQuery')}
            </button>
          ))}
        </div>

        {loading && <div className={styles.tile3dHint}>{t('attr.loading')}</div>}

        {/* ---- 常规页 ---- */}
        {!loading && meta && tab === 'general' && (
          <div className={styles.layerPropsGrid}>
            <div className={styles.layerPropsRow}>
              <span>{t('layerProps.name')}</span>
              <input
                type="text"
                className={styles.saveNameInput}
                value={editName}
                maxLength={120}
                onChange={(e) => { setEditName(e.target.value); setNameDirty(true) }}
              />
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

        {/* ---- 源页（矢量层） ---- */}
        {!loading && meta && tab === 'source' && (
          <div className={styles.layerPropsGrid}>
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

            {/* 字段表（合并自原独立页签） */}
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
        )}

        {/* ---- 显示页（栅格 / 3D Tiles / 矢量可见范围） ---- */}
        {!loading && meta && tab === 'display' && (
          <div className={styles.layerPropsGrid}>
            {(meta.raster?.url || meta.tile3d) && (
              <div className={styles.layerPropsRow}>
                <span>{t('layerProps.source')}</span>
                <code className={styles.layerPropsBreak}>{meta.raster?.url ?? meta.tile3d?.sourcePath ?? meta.tile3d?.url}</code>
              </div>
            )}
            {/* 矢量层整体不透明度：按图层类型给出文案，说明它与样式里的填充透明度叠加 */}
            {isVector && (
              <>
                <label className={styles.saveNameField} style={{ marginTop: 6 }}>
                  <span className={styles.saveNameLabel}>{t('addOnline.opacityLabel')}: {Math.round(opacity * 100)}%</span>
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
              <label className={styles.saveNameField} style={{ marginTop: 6 }}>
                <span className={styles.saveNameLabel}>{t('addOnline.opacityLabel')}: {Math.round(opacity * 100)}%</span>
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
            {isTile3d && (
              <div className={styles.tile3dRow2} style={{ marginTop: 6 }}>
                <label className={styles.saveNameField}>
                  <span className={styles.saveNameLabel}>{t('tile3d.zOffsetLabel')}</span>
                  <input type="number" className={styles.saveNameInput} value={zOffset} onChange={(e) => setZOffset(e.target.value)} />
                </label>
                <label className={styles.saveNameField}>
                  <span className={styles.saveNameLabel}>{t('tile3d.pointSizeLabel')}</span>
                  <input type="number" min={0.5} max={24} step={0.5} className={styles.saveNameInput} value={pointSize} onChange={(e) => setPointSize(e.target.value)} />
                </label>
                <label className={styles.saveNameField}>
                  <span className={styles.saveNameLabel}>{t('addOnline.opacityLabel')}: {Math.round(opacity * 100)}%</span>
                  <input type="range" min={0.05} max={1} step={0.05} value={opacity} onChange={(e) => setOpacity(Number(e.target.value))} />
                </label>
              </div>
            )}
            {/* 可见范围（min/max zoom）—— 矢量层与栅格层；3D Tiles 不支持，不显示 */}
            {!isTile3d && (
              <>
                <div className={styles.tile3dRow2} style={{ marginTop: isVector ? 8 : 12 }}>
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
        )}

        {/* ---- 查询页（定义查询表达式） ---- */}
        {!loading && meta && tab === 'query' && (
          <div className={styles.layerPropsGrid}>
            <label className={styles.saveNameField} style={{ marginTop: 0 }}>
              <span className={styles.saveNameLabel}>{t('layerProps.whereLabel')}</span>
              <textarea
                className={styles.saveNameInput}
                style={{ minHeight: 80, resize: 'vertical', fontFamily: 'monospace', fontSize: 13 }}
                value={whereExpr}
                placeholder={t('layerProps.wherePlaceholder')}
                maxLength={4096}
                onChange={(e) => setWhereExpr(e.target.value)}
              />
            </label>
            <div className={styles.tile3dHint} style={{ marginTop: 4 }}>
              {t('layerProps.whereHint')}
            </div>
            {whereExpr.trim() && (
              <button
                type="button"
                className={styles.projectModalBtn}
                onClick={() => setWhereExpr('')}
                style={{ marginTop: 4 }}
              >
                {t('layerProps.whereClear')}
              </button>
            )}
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
              disabled={saving || !hasGeneralChanges}
              onClick={() => void saveGeneral()}
            >
              {saving ? t('settings.saving') : t('settings.save')}
            </button>
          )}
          {tab === 'display' && (
            <button
              type="button"
              className={`${styles.projectModalBtn} ${styles.projectModalBtnPrimary}`}
              disabled={saving}
              onClick={() => void saveDisplay()}
            >
              {saving ? t('settings.saving') : t('settings.save')}
            </button>
          )}
          {tab === 'query' && (
            <button
              type="button"
              className={`${styles.projectModalBtn} ${styles.projectModalBtnPrimary}`}
              disabled={saving}
              onClick={() => void saveQuery()}
            >
              {saving ? t('settings.saving') : t('settings.save')}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
