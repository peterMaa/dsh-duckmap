import type { JSX } from 'react'
/**
 * 地图底部属性查询浮窗（严格对齐 RustGIS 截屏样式）：
 * - 多图层 Tab 切换（多图层存在选中要素时显示）
 * - 顶栏：图层名 + `已选择 X 项，共 Y 项` + `按属性选择` + `缩放至选中` + `导出选中要素` + `清空选择` + `[✓] 仅所选` + `筛选行...` + `×`
 * - 表格：要素 ID + 属性列，选中行蓝色高亮，点击行定位/缩放到该要素
 *
 * Map bottom attribute table drawer (aligned with RustGIS layout):
 * - Multi-layer tab switcher (shown when multiple layers have selected features)
 * - Toolbar: layer name + selected/total counts + Select by Attributes + Zoom + Export + Clear + Selected only + Filter rows + Close
 * - Table: Feature ID + attribute columns, selected rows highlighted in blue, click row to locate/zoom to feature
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Feature } from 'geojson'
import type { LayerSummary } from './gis-types.js'
import type { WebgisT } from './webgis-i18n.js'
import { sessionUrl } from './sessionUrl.js'
import type { LayerSelection, MapSelectionState } from './use-map-selection.js'
import styles from './selection.module.css'

const PAGE_SIZE = 200
const MAX_CELL = 72
const INTERNAL_KEYS = new Set(['__i', '__layer', '__rid'])

export interface SelectionBottomDrawerProps {
  open: boolean
  layers: LayerSummary[]
  selection: MapSelectionState
  activeLayerId?: string | null
  /** 外部打开浮窗时强制设置的「仅所选」初态（右键「属性表」传 false 展示全部行）。 / Forced initial "Selected only" state when opened externally (context menu "Attribute Table" passes false to show all rows). */
  initialOnlySelected?: boolean
  /** 外部打开请求自增序号：递增时按 initialOnlySelected 重置过滤开关。 / Monotonic external open request sequence: resets filter toggle to initialOnlySelected on increment. */
  openRequestSeq?: number
  onActiveLayerChange?: (layerId: string) => void
  /** 读取客户端已缓存的物化图层要素（用于完整显示属性与点击定位，减少往返请求）。 / Read client-cached materialized layer features (for full attributes and row-click zoom without extra round-trips). */
  getCachedFeatures?: (layerId: string) => Feature[] | null
  sessionId?: string
  t?: WebgisT
  onClose: () => void
  onOpenAttrSelect: (layerId: string) => void
  onZoomToSelection: (layerId?: string) => void
  onZoomToFeature: (layerId: string, feature: Feature, rowIndex?: number) => void
  onOpenExportFeatures: () => void
  onClearSelection: () => void
}

interface TableRowItem {
  id: number
  selected: boolean
  props: Record<string, unknown>
  feature: Feature | null
}

function fmtCell(v: unknown): string {
  if (v == null) return ''
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v)
  try {
    return JSON.stringify(v)
  } catch {
    return String(v)
  }
}

function TableSmallIcon(): JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="1.6" stroke="currentColor" strokeWidth="1.6" />
      <path d="M3 9h18M9 9v11M3 14.5h18" stroke="currentColor" strokeWidth="1.3" />
      <path d="M3 5.6A1.6 1.6 0 0 1 4.6 4h14.8A1.6 1.6 0 0 1 21 5.6V9H3V5.6Z" fill="#3b82f6" />
    </svg>
  )
}

function FunnelSmallIcon(): JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M3 5h18l-7 8v6l-4-2v-4L3 5Z" stroke="#60a5fa" strokeWidth="1.7" fill="rgba(59,130,246,0.22)" strokeLinejoin="round" />
    </svg>
  )
}

function ZoomSmallIcon(): JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="11" cy="11" r="6" stroke="currentColor" strokeWidth="1.8" />
      <path d="m15.8 15.8 4.4 4.4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}

function ExportSmallIcon(): JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3v12m0 0-4-4m4 4 4-4" />
      <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
    </svg>
  )
}

function ClearSmallIcon(): JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3.5" y="4" width="13.5" height="13.5" rx="1.5" stroke="currentColor" strokeWidth="1.6" strokeDasharray="3 2.2" />
      <circle cx="17.2" cy="17.2" r="4.5" fill="#ef4444" />
      <path d="m15.5 15.5 3.4 3.4m0-3.4-3.4 3.4" stroke="#ffffff" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

export function SelectionBottomDrawer(props: SelectionBottomDrawerProps): JSX.Element | null {
  const {
    open,
    layers,
    selection,
    activeLayerId: controlledLayerId,
    initialOnlySelected,
    openRequestSeq = 0,
    onActiveLayerChange,
    getCachedFeatures,
    sessionId,
    t,
    onClose,
    onOpenAttrSelect,
    onZoomToSelection,
    onZoomToFeature,
    onOpenExportFeatures,
    onClearSelection,
  } = props

  const isEn = t?.('meta.lang') === 'en'

  // 有选中要素的图层列表（按 layers 面板顺序：顶层在前） / Layers with selected features (in LayerPanel order: top layer first)
  const selectedLayers = useMemo<LayerSelection[]>(() => {
    const out: LayerSelection[] = []
    const seen = new Set<string>()
    for (const l of [...layers].reverse()) {
      const sel = selection.byLayer[l.id]
      if (sel && sel.totalCount > 0) {
        out.push(sel)
        seen.add(l.id)
      }
    }
    for (const sel of Object.values(selection.byLayer)) {
      if (!seen.has(sel.layerId) && sel.totalCount > 0) out.push(sel)
    }
    return out
  }, [layers, selection])

  const [internalLayerId, setInternalLayerId] = useState<string>('')
  const [onlySelected, setOnlySelected] = useState(initialOnlySelected ?? true)

  useEffect(() => {
    if (openRequestSeq > 0 && initialOnlySelected !== undefined) {
      setOnlySelected(initialOnlySelected)
    }
  }, [openRequestSeq, initialOnlySelected])
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  const [remoteRows, setRemoteRows] = useState<Array<Record<string, unknown>>>([])
  const [remoteKeys, setRemoteKeys] = useState<string[]>([])
  const [remoteTotal, setRemoteTotal] = useState<number>(0)
  const [remoteLoading, setRemoteLoading] = useState(false)
  const fetchSeqRef = useRef(0)

  const resolvedLayerId = useMemo(() => {
    if (controlledLayerId && layers.some((l) => l.id === controlledLayerId)) return controlledLayerId
    if (internalLayerId && selectedLayers.some((s) => s.layerId === internalLayerId)) return internalLayerId
    if (selectedLayers[0]) return selectedLayers[0].layerId
    if (internalLayerId && layers.some((l) => l.id === internalLayerId)) return internalLayerId
    return layers[layers.length - 1]?.id ?? ''
  }, [controlledLayerId, internalLayerId, selectedLayers, layers])

  const activeLayer = layers.find((l) => l.id === resolvedLayerId) ?? null
  const activeSel = resolvedLayerId ? selection.byLayer[resolvedLayerId] : undefined

  const switchLayer = (id: string): void => {
    setInternalLayerId(id)
    setPage(0)
    onActiveLayerChange?.(id)
  }

  // 切换图层或过滤方式时回到第一页 / Reset to first page when layer or filter changes
  useEffect(() => {
    setPage(0)
  }, [resolvedLayerId, onlySelected, search, selection.rev])

  // 当「仅所选」关闭且本地没有完整缓存（或轻量层/大层），分页拉取 /webgis/layer-attrs / Paginate /webgis/layer-attrs when "Selected only" is off and full features are not cached locally
  const cachedFeatures = useMemo(
    () => (open && resolvedLayerId && getCachedFeatures ? getCachedFeatures(resolvedLayerId) : null),
    [open, resolvedLayerId, getCachedFeatures, selection.rev],
  )

  const needRemoteAllRows = open && !onlySelected && !!resolvedLayerId && !cachedFeatures

  // 轻量渲染层仅所选但 previewFeatures 无属性时，按行号从 /webgis/layer-attrs 或缓存读取 / Fetch paginated rows from /webgis/layer-attrs when needed
  useEffect(() => {
    if (!needRemoteAllRows) return
    const seq = ++fetchSeqRef.current
    setRemoteLoading(true)
    const q = `id=${encodeURIComponent(resolvedLayerId)}&offset=${page * PAGE_SIZE}&limit=${PAGE_SIZE}`
    fetch(sessionUrl(sessionId, `/webgis/layer-attrs?${q}`), { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((d: { total?: number; keys?: string[]; rows?: Array<Record<string, unknown>> } | null) => {
        if (fetchSeqRef.current !== seq) return
        setRemoteTotal(typeof d?.total === 'number' ? d.total : (activeLayer?.featureCount ?? 0))
        setRemoteKeys(Array.isArray(d?.keys) ? d.keys.filter((k) => !INTERNAL_KEYS.has(k)) : [])
        setRemoteRows(Array.isArray(d?.rows) ? d.rows : [])
      })
      .catch(() => {
        if (fetchSeqRef.current !== seq) return
        setRemoteRows([])
      })
      .finally(() => {
        if (fetchSeqRef.current === seq) setRemoteLoading(false)
      })
  }, [needRemoteAllRows, resolvedLayerId, sessionId, page, activeLayer?.featureCount])

  const selectedIndexSet = useMemo(() => {
    const set = new Set<number>()
    if (activeSel?.rowIndices) {
      for (const idx of activeSel.rowIndices) set.add(idx)
    }
    if (activeSel?.rids) {
      for (const rid of activeSel.rids) set.add(rid)
    }
    return set
  }, [activeSel])

  // 构造当前表格数据行与列头 / Build current table rows and column headers
  const { rows, keys, totalRows } = useMemo<{ rows: TableRowItem[]; keys: string[]; totalRows: number }>(() => {
    if (!open || !resolvedLayerId) return { rows: [], keys: [], totalRows: 0 }

    const keySet = new Set<string>()
    const collectKeys = (p: Record<string, unknown> | null | undefined): void => {
      if (!p) return
      for (const k of Object.keys(p)) {
        if (!INTERNAL_KEYS.has(k)) keySet.add(k)
      }
    }

    let rawItems: TableRowItem[] = []

    if (onlySelected) {
      if (activeSel?.previewFeatures && activeSel.previewFeatures.length > 0) {
        rawItems = activeSel.previewFeatures.map((f, i) => {
          const p = (f.properties ?? {}) as Record<string, unknown>
          collectKeys(p)
          const id = typeof p.__rid === 'number'
            ? p.__rid
            : typeof p.__i === 'number'
              ? p.__i
              : (activeSel.rowIndices?.[i] ?? activeSel.rids?.[i] ?? i)
          return { id, selected: true, props: p, feature: f }
        })
      } else if (activeSel?.rowIndices && cachedFeatures) {
        rawItems = activeSel.rowIndices
          .map((idx): TableRowItem | null => {
            const f = cachedFeatures[idx]
            if (!f) return null
            const p = (f.properties ?? {}) as Record<string, unknown>
            collectKeys(p)
            return { id: idx, selected: true, props: p, feature: f }
          })
          .filter((item): item is TableRowItem => item !== null)
      }
    } else if (cachedFeatures) {
      rawItems = cachedFeatures.map((f, idx) => {
        const p = (f.properties ?? {}) as Record<string, unknown>
        collectKeys(p)
        return {
          id: idx,
          selected: selectedIndexSet.has(idx),
          props: p,
          feature: f,
        }
      })
    } else {
      // 远端分页模式 / Remote pagination mode
      const items: TableRowItem[] = remoteRows.map((p, i) => {
        const idx = page * PAGE_SIZE + i
        return {
          id: idx,
          selected: selectedIndexSet.has(idx),
          props: p,
          feature: null,
        }
      })
      const q = search.trim().toLowerCase()
      const filtered = q
        ? items.filter((r) => String(r.id).includes(q) || remoteKeys.some((k) => fmtCell(r.props[k]).toLowerCase().includes(q)))
        : items
      return { rows: filtered, keys: remoteKeys, totalRows: remoteTotal }
    }

    const allKeys = [...keySet]
    const q = search.trim().toLowerCase()
    const filtered = q
      ? rawItems.filter((r) => String(r.id).includes(q) || allKeys.some((k) => fmtCell(r.props[k]).toLowerCase().includes(q)))
      : rawItems
    return {
      rows: filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE),
      keys: allKeys,
      totalRows: filtered.length,
    }
  }, [open, resolvedLayerId, onlySelected, activeSel, cachedFeatures, selectedIndexSet, remoteRows, remoteKeys, remoteTotal, page, search])

  if (!open) return null

  const layerTotalCount = activeLayer?.totalCount ?? activeLayer?.featureCount ?? 0
  const layerSelectedCount = activeSel?.totalCount ?? 0
  const pages = Math.max(1, Math.ceil(totalRows / PAGE_SIZE))
  const curPage = Math.min(page + 1, pages)
  const truncatedPreview = onlySelected && layerSelectedCount > totalRows && !search.trim()

  return (
    <div
      className={styles.bottomDrawer}
      role="region"
      aria-label={isEn ? 'Selected Features Attribute Table' : '选中要素属性表'}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {/* 多图层选中 Tab 栏（≥2 个图层有选中时显示） / Multi-layer selection tab bar (shown when >= 2 layers have selections) */}
      {selectedLayers.length > 1 && (
        <div className={styles.bottomTabBar} role="tablist">
          {selectedLayers.map((sl) => (
            <button
              key={sl.layerId}
              type="button"
              role="tab"
              aria-selected={sl.layerId === resolvedLayerId}
              className={`${styles.bottomTab}${sl.layerId === resolvedLayerId ? ` ${styles.bottomTabActive}` : ''}`}
              onClick={() => switchLayer(sl.layerId)}
            >
              <span>{sl.layerName}</span>
              <span className={styles.bottomTabCount}>{sl.totalCount}</span>
            </button>
          ))}
        </div>
      )}

      {/* 顶部工具栏（严格对齐 RustGIS 截屏） / Top toolbar (aligned with RustGIS layout) */}
      <div className={styles.bottomBar}>
        <div className={styles.bottomLayerSummary}>
          <TableSmallIcon />
          <span className={styles.bottomLayerName} title={activeLayer?.name ?? activeSel?.layerName ?? ''}>
            {activeLayer?.name ?? activeSel?.layerName ?? (isEn ? 'No Layer' : '未选择图层')}
          </span>
          <span className={styles.bottomCountText}>
            {isEn
              ? `${layerSelectedCount} selected, ${layerTotalCount} total`
              : `已选择 ${layerSelectedCount} 项，共 ${layerTotalCount} 项`}
          </span>
        </div>

        <button
          type="button"
          className={styles.bottomToolBtn}
          disabled={!resolvedLayerId}
          title={isEn ? 'Select by Attributes' : '按属性选择'}
          onClick={() => { if (resolvedLayerId) onOpenAttrSelect(resolvedLayerId) }}
        >
          <FunnelSmallIcon />
          <span>{isEn ? 'Select by Attributes' : '按属性选择'}</span>
        </button>

        <button
          type="button"
          className={`${styles.bottomToolBtn} ${styles.bottomToolIconBtn}`}
          disabled={selection.totalSelected === 0}
          title={isEn ? 'Zoom to Selection' : '缩放至选中要素'}
          aria-label={isEn ? 'Zoom to Selection' : '缩放至选中'}
          onClick={() => onZoomToSelection(resolvedLayerId || undefined)}
        >
          <ZoomSmallIcon />
        </button>

        <button
          type="button"
          className={`${styles.bottomToolBtn} ${styles.bottomToolIconBtn}`}
          disabled={selection.totalSelected === 0}
          title={isEn ? 'Export Selected Features' : '导出选中要素'}
          aria-label={isEn ? 'Export Selected Features' : '导出选中要素'}
          onClick={onOpenExportFeatures}
        >
          <ExportSmallIcon />
        </button>

        <button
          type="button"
          className={`${styles.bottomToolBtn} ${styles.bottomToolIconBtn}`}
          disabled={selection.totalSelected === 0}
          title={isEn ? 'Clear Selection & Return to Pan' : '清空所有选中要素并恢复平移'}
          aria-label={isEn ? 'Clear Selection' : '清空选择'}
          onClick={onClearSelection}
        >
          <ClearSmallIcon />
        </button>

        <label className={styles.bottomOnlySelected}>
          <input
            type="checkbox"
            checked={onlySelected}
            onChange={(e) => setOnlySelected(e.target.checked)}
          />
          <span>{isEn ? 'Selected only' : '仅所选'}</span>
        </label>

        <input
          type="search"
          className={styles.bottomSearchInput}
          value={search}
          placeholder={isEn ? 'Filter rows...' : '筛选行...'}
          onChange={(e) => setSearch(e.target.value)}
        />

        <span className={styles.bottomBarSpacer} />

        <button
          type="button"
          className={styles.modalClose}
          title={isEn ? 'Close' : '关闭'}
          aria-label={isEn ? 'Close' : '关闭'}
          onClick={onClose}
        >
          ×
        </button>
      </div>

      {/* 属性表格主体 / Attribute table body */}
      <div className={styles.bottomTableWrap}>
        {remoteLoading && rows.length === 0 ? (
          <div className={styles.bottomEmpty}>{isEn ? 'Loading attributes…' : '正在加载属性…'}</div>
        ) : rows.length === 0 ? (
          <div className={styles.bottomEmpty}>
            {onlySelected
              ? (isEn ? 'No selected features in this layer' : '当前图层暂无选中要素')
              : (isEn ? 'No matching rows' : '暂无匹配记录')}
          </div>
        ) : (
          <table className={styles.bottomTable}>
            <thead>
              <tr>
                <th className={styles.bottomRowIdCell}>{isEn ? 'Feature ID' : '要素 ID'}</th>
                {keys.map((k) => (
                  <th key={k} title={k}>{k}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr
                  key={row.id}
                  className={`${styles.bottomRow}${row.selected ? ` ${styles.bottomRowSelected}` : ''}`}
                  title={isEn ? 'Click to locate feature on map' : '点击定位到该要素'}
                  onClick={() => {
                    if (row.feature && resolvedLayerId) {
                      onZoomToFeature(resolvedLayerId, row.feature, row.id)
                    }
                  }}
                >
                  <td className={styles.bottomRowIdCell}>{row.id + 1}</td>
                  {keys.map((k) => {
                    const full = fmtCell(row.props[k])
                    const display = full.length > MAX_CELL ? `${full.slice(0, MAX_CELL)}…` : full
                    return (
                      <td key={k} title={full.length > MAX_CELL ? full : undefined}>
                        {display}
                      </td>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* 底部翻页/截断提示条 / Footer pagination & truncation notice bar */}
      {(totalRows > PAGE_SIZE || truncatedPreview) && (
        <div className={styles.bottomPager}>
          <span>
            {truncatedPreview
              ? (isEn
                ? `Showing preview of ${totalRows} / ${layerSelectedCount} selected features (export includes all)`
                : `预览前 ${totalRows} / ${layerSelectedCount} 个选中要素（导出将包含全部）`)
              : (isEn ? `Page ${curPage} / ${pages} (${totalRows} rows)` : `第 ${curPage} / ${pages} 页（共 ${totalRows} 行）`)}
          </span>
          {totalRows > PAGE_SIZE && (
            <div className={styles.bottomPagerActions}>
              <button
                type="button"
                className={styles.btnSecondary}
                style={{ padding: '2px 8px', fontSize: 11.5 }}
                disabled={curPage <= 1}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
              >
                {isEn ? 'Prev' : '上一页'}
              </button>
              <button
                type="button"
                className={styles.btnSecondary}
                style={{ padding: '2px 8px', fontSize: 11.5 }}
                disabled={curPage >= pages}
                onClick={() => setPage((p) => p + 1)}
              >
                {isEn ? 'Next' : '下一页'}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
