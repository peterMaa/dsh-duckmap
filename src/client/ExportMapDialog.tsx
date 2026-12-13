import type { JSX } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Map as MapLibreMap } from 'maplibre-gl'
import styles from './webgis.module.css'
import {
  EXPORT_DPIS,
  EXPORT_LAYOUT_STYLES,
  EXPORT_PAPERS,
  exportOutputSize,
  exportPaperOf,
  layoutPage,
  legendItemsFromLayers,
  exportFilename,
  normalizeExportDpi,
  normalizeExportLayoutStyle,
  normalizeExportOrientation,
  normalizeExportPaper,
  paperSupportsOrientation,
  type ExportLayoutStyle,
  type ExportOrientation,
  type ExportPaperDef,
  type ExportPaperId,
} from './export-layout.js'
import {
  captureMapLocator,
  captureMapRaster,
  composeExportImage,
  canvasToDataUrl,
  exportPixelsPerRasterPixel,
  waitMapIdle,
  type ExportComposeOpts,
} from './map-export.js'
import type { WebgisT } from './webgis-i18n.js'

/** 出图弹窗输入图层摘要（结构兼容 MapView LayerSummary 所需字段）。 / Input layer summary for ExportMapDialog (structurally compatible with MapView LayerSummary). */
interface ExportLayerSummary {
  id: string
  name: string
  color?: string
  fillColor?: string
  geometryTypes?: string[]
  visible?: boolean
  materialized?: boolean
  featureCount?: number
  totalCount?: number
  bbox?: [number, number, number, number] | null
}

/** 正在进行的动作：预览 / 导出（下载）/ 发给 Agent。 / In-progress action: preview / export (download) / send to Agent. */
type BusyKind = 'preview' | 'export' | 'send' | null

/** host 出图请求预填（webgis_export_map 参数；结构兼容 session ExportRequestParams）。 / Host map export prefill (webgis_export_map params; compatible with session ExportRequestParams). */
export interface ExportPrefill {
  title?: string
  subtitle?: string
  layerIds?: string[]
  legend?: boolean
  north?: boolean
  scale?: boolean
  note?: string
  extent?: 'view' | 'all'
  paper?: ExportPaperId
  orientation?: ExportOrientation
  dpi?: number
  style?: ExportLayoutStyle
}

type ExportTextKey = Parameters<WebgisT>[0]

const STYLE_NAME_KEY: Record<ExportLayoutStyle, ExportTextKey> = {
  classic: 'export.styleClassic',
  editorial: 'export.styleEditorial',
  mapRight: 'export.styleMapRight',
  mapLeft: 'export.styleMapLeft',
}

const STYLE_DESC_KEY: Record<ExportLayoutStyle, ExportTextKey> = {
  classic: 'export.styleClassicDesc',
  editorial: 'export.styleEditorialDesc',
  mapRight: 'export.styleMapRightDesc',
  mapLeft: 'export.styleMapLeftDesc',
}

const STYLE_THUMB_KEY: Record<ExportLayoutStyle, string> = {
  classic: 'exportThumbClassic',
  editorial: 'exportThumbEditorial',
  mapRight: 'exportThumbMapRight',
  mapLeft: 'exportThumbMapLeft',
}

function metersPerPixel(lat: number, zoom: number): number {
  return (156543.03392 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom
}

function fmtPx(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/** 纸张选项的文字：纸张带毫米尺寸，屏幕尺寸带像素，跟随窗口不带。 / Paper option label: paper shows mm size, screen presets show px, window mode shows title only. */
function paperOptionLabel(paper: ExportPaperDef, t: WebgisT): string {
  if (paper.group === 'window') return t('export.paperWindow')
  if (paper.group === 'paper') return `${paper.id.toUpperCase()} · ${paper.w} × ${paper.h} mm`
  const name = paper.id === 'uhd' ? '4K' : t('export.paperFhd')
  return `${name} · ${paper.w} × ${paper.h}`
}

/** 折叠头摘要里用的短名称。 / Short paper name used in collapsed section summary. */
function paperShortName(paper: ExportPaperDef, t: WebgisT): string {
  if (paper.group === 'window') return t('export.paperWindow')
  if (paper.group === 'paper') return paper.id.toUpperCase()
  return paper.id === 'uhd' ? '4K' : t('export.paperFhd')
}

function downloadCanvas(canvas: HTMLCanvasElement, filename: string): void {
  const a = document.createElement('a')
  canvas.toBlob((blob) => {
    if (!blob) return
    const url = URL.createObjectURL(blob)
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 4000)
  }, 'image/png')
}

/**
 * 出图弹窗：选择标题/副标题/图层/组件/范围/纸张/方向/分辨率/样式/高清 2×，预览 / 导出 / 发给 Agent。
 * 设置区按「图层」「版式与输出」两组折叠，折叠头右侧回显当前参数摘要；
 * 底部动作条固定（预览 / 导出 / 发给 Agent），弹窗打开时自动渲染一次初始预览。
 * 导出会临时 fit 到「全部可见图层」范围（若选 all）并恢复相机；
 * 截图前把地图容器临时调成页面上地图矩形的宽高比，地图铺满不留白边。
 *
 * Map export dialog: configure title/subtitle/layers/elements/extent/paper/orientation/DPI/style/2x HD, and preview / export / send to Agent.
 * Settings are grouped into collapsible "Layers" and "Layout & Output" sections with live parameter summaries;
 * fixed footer action bar renders an initial preview automatically on open.
 * Temporarily fits to all visible layers (when extent='all') and restores camera; resizes map container aspect ratio before capture to avoid whitespace.
 */
export function ExportMapDialog(props: {
  open: boolean
  onClose: () => void
  layers: ExportLayerSummary[]
  mapRef: { current: MapLibreMap | null }
  t: WebgisT
  /** 每次导出（下载或发给 Agent）都回调一次：上传 host → 解除 webgis_export_map 的等待 + 更新「最近一次出图」。 / Invoked on every export (download or send to Agent): uploads to host to resolve pending webgis_export_map and update last export. */
  onExported?: (dataUrl: string, width: number, height: number, title: string) => void | Promise<void>
  /** 「发给 Agent」成功后的回调（父组件负责关窗与提示）。 / Callback after "Send to Agent" succeeds (parent handles closing and toast). */
  onSentToAgent?: () => void
  /** host 出图请求预填（webgis_export_map）。 / Host export request prefill (webgis_export_map). */
  prefill?: ExportPrefill | null
}): JSX.Element | null {
  const { t } = props
  const [title, setTitle] = useState('')
  const [subtitle, setSubtitle] = useState('')
  const visibleIds = useRef<string[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [showLegend, setShowLegend] = useState(true)
  const [showNorth, setShowNorth] = useState(true)
  const [showScale, setShowScale] = useState(true)
  const [showLocator, setShowLocator] = useState(true)
  const [note, setNote] = useState(() => t('export.attribution'))
  /** 版权注记是否为「未显式提供」状态：默认值跟随语言切换，AI 显式 note 不覆盖。 / Whether attribution note is pristine (default follows locale switches; explicit AI note is preserved). */
  const notePristineRef = useRef(true)
  const [extent, setExtent] = useState<'view' | 'all'>('view')
  const [paper, setPaper] = useState<ExportPaperId>('A4')
  const [orientation, setOrientation] = useState<ExportOrientation>('portrait')
  const [dpi, setDpi] = useState<number>(150)
  const [layoutStyle, setLayoutStyle] = useState<ExportLayoutStyle>('classic')
  const [scale2, setScale2] = useState(false)
  const [busyKind, setBusyKind] = useState<BusyKind>(null)
  const [err, setErr] = useState('')
  /** 两个设置分组的折叠态（默认展开）。 / Collapsed state of the two settings sections (expanded by default). */
  const [openLayers, setOpenLayers] = useState(true)
  const [openOutput, setOpenOutput] = useState(true)
  const previewRef = useRef<HTMLCanvasElement | null>(null)

  // 语言切换：版权注记仍是默认值时跟着换语言（显式 note 由 AI 提供，不覆盖）。 / Locale switch: update default attribution note if pristine (do not overwrite explicit AI note).
  useEffect(() => {
    if (notePristineRef.current) setNote(t('export.attribution'))
  }, [t])

  // 打开时默认全选可见图层；有 host 预填（AI 工具参数）则按预填初始化 / Select all visible layers on open by default, or initialize from host prefill (AI tool params)
  useEffect(() => {
    if (!props.open) return
    const ids = props.layers.filter((l) => l.visible !== false).map((l) => l.id)
    visibleIds.current = ids
    const p = props.prefill
    const chosen = p?.layerIds && p.layerIds.length ? ids.filter((id) => p.layerIds!.includes(id)) : ids
    setSelected(new Set(chosen))
    setErr('')
    setTitle(typeof p?.title === 'string' ? p.title : '')
    setSubtitle(typeof p?.subtitle === 'string' ? p.subtitle : '')
    setShowLegend(p?.legend ?? true)
    setShowNorth(p?.north ?? true)
    setShowScale(p?.scale ?? true)
    const hasNote = p?.note != null && p.note.trim() !== ''
    notePristineRef.current = !hasNote
    setNote(hasNote ? p.note! : t('export.attribution'))
    setExtent(p?.extent === 'all' ? 'all' : 'view')
    setPaper(normalizeExportPaper(p?.paper))
    setOrientation(normalizeExportOrientation(p?.orientation))
    setDpi(normalizeExportDpi(p?.dpi))
    setLayoutStyle(normalizeExportLayoutStyle(p?.style))
  }, [props.open, props.layers, props.prefill, t])

  const toggle = (id: string): void => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const items = legendItemsFromLayers(props.layers, { ids: [...selected], t })
  const visibleCount = props.layers.filter((l) => l.visible !== false).length
  const paperDef = exportPaperOf(paper)
  const canOrient = paperSupportsOrientation(paper)
  const effOrientation: ExportOrientation = canOrient ? orientation : 'landscape'

  /** 若选 all：把相机临时 fit 到选中层并集 bbox；返回恢复函数。 / When extent='all', temporarily fit camera to union bbox of selected layers and return a restore callback. */
  const prepareExtent = async (map: MapLibreMap): Promise<() => void> => {
    if (extent !== 'all') return () => {}
    const chosen = props.layers.filter((l) => selected.has(l.id) && l.bbox)
    const west = Math.min(...chosen.map((l) => l.bbox![0]))
    const south = Math.min(...chosen.map((l) => l.bbox![1]))
    const east = Math.max(...chosen.map((l) => l.bbox![2]))
    const north = Math.max(...chosen.map((l) => l.bbox![3]))
    const cam = map.getCenter()
    const zoom0 = map.getZoom()
    const bearing0 = map.getBearing()
    const pitch0 = map.getPitch()
    const restore = (): void => {
      map.jumpTo({ center: [cam.lng, cam.lat], zoom: zoom0, bearing: bearing0, pitch: pitch0 })
    }
    if (chosen.length === 0 || !Number.isFinite(west) || west >= east || south >= north) return restore
    map.fitBounds([[west, south], [east, north]], { padding: 60, duration: 600, maxZoom: 16 })
    await waitMapIdle(map)
    return restore
  }

  /** 组装 PNG（预览或导出共用），返回画布。 / Compose PNG canvas (shared by preview and export). */
  const build = useCallback(async (): Promise<HTMLCanvasElement | null> => {
    const map = props.mapRef.current
    if (!map) return null
    setErr('')
    try {
      const restore = await prepareExtent(map)
      try {
        const container = map.getContainer()
        const win = { w: Math.max(1, container.clientWidth), h: Math.max(1, container.clientHeight) }
        const scale = scale2 ? 2 : 1
        const layoutOpts = {
          style: layoutStyle,
          title: title.trim() || undefined,
          subtitle: subtitle.trim() || undefined,
          legend: showLegend,
          north: showNorth,
          scale: showScale,
          note: note.trim() || undefined,
          locator: showLocator,
        }
        // 先按目标尺寸算出版式，得到地图矩形的宽高比；截图时把地图容器调成这个比例 / Compute target layout first to get map rect aspect ratio, then resize map container accordingly during capture
        const preset = exportOutputSize(paper, effOrientation, dpi, win)
        const preLayout = layoutPage(
          paperDef.group === 'window' ? win.w * scale : preset.w,
          paperDef.group === 'window' ? win.h * scale : preset.h,
          items,
          layoutOpts,
        )
        const raster = await captureMapRaster(map, scale, preLayout.map.w / Math.max(1, preLayout.map.h))
        if (!raster) throw new Error(t('export.captureFailed'))
        const out = paperDef.group === 'window' ? { w: raster.width, h: raster.height } : preset
        const layout = layoutPage(out.w, out.h, items, layoutOpts)
        // 比例尺：每输出像素的米数 = 每个地图 CSS 像素的米数 ÷ 设备像素比 × 每个光栅像素铺到的输出像素数 / Scale bar: meters per output px = (meters per CSS px / devicePixelRatio) * (output px per raster px)
        const mPerCss = metersPerPixel(map.getCenter().lat, map.getZoom())
        const mPerOut = (mPerCss / (window.devicePixelRatio || 1)) * exportPixelsPerRasterPixel(layout, raster)
        let locatorRaster: HTMLCanvasElement | null = null
        if (showLocator && layoutStyle === 'editorial' && layout.locator) {
          locatorRaster = await captureMapLocator(map, layout.locator.box.w / Math.max(1, layout.locator.box.h))
        }
        const opts: ExportComposeOpts = { ...layoutOpts, layoutStyle, metersPerPixel: mPerOut, legendCaption: t('export.sectionLayers') }
        return composeExportImage({ raster, outW: out.w, outH: out.h, items, opts, locatorRaster })
      } finally {
        restore()
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
      return null
    }
  }, [extent, selected, title, subtitle, showLegend, showNorth, showScale, showLocator, note, paper, paperDef.group, effOrientation, dpi, layoutStyle, scale2, items, props.layers, props.mapRef, t])

  const runPreview = async (): Promise<void> => {
    if (!previewRef.current) return
    setBusyKind('preview')
    try {
      const canvas = await build()
      if (!canvas) return
      const ctx = previewRef.current.getContext('2d')
      const maxW = 480
      const s = Math.min(1, maxW / canvas.width)
      previewRef.current.width = Math.round(canvas.width * s)
      previewRef.current.height = Math.round(canvas.height * s)
      ctx?.drawImage(canvas, 0, 0, previewRef.current.width, previewRef.current.height)
    } finally {
      setBusyKind(null)
    }
  }

  // 打开弹窗后自动渲染一次初始预览（与导出同一条组装路径，参数改动用户可再点预览刷新）。 / Render initial preview automatically after opening (uses same pipeline as export; user can click Preview after edits).
  const previewOnceRef = useRef<() => Promise<void>>(async () => {})
  previewOnceRef.current = runPreview
  useEffect(() => {
    if (!props.open) return
    const id = window.setTimeout(() => { void previewOnceRef.current() }, 120)
    return () => window.clearTimeout(id)
  }, [props.open])

  const runExport = async (toAi: boolean): Promise<void> => {
    if (busyKind) return
    setBusyKind(toAi ? 'send' : 'export')
    try {
      const canvas = await build()
      if (!canvas) return
      const dataUrl = canvasToDataUrl(canvas)
      // 两条路**都要上报 host**。曾经只有「发给 Agent」上报，于是用户在 AI 等待期间点
      // 「导出」（拿到文件就满足了）时，host 收不到任何消息 → 干等到 60s 超时，看起来像卡死。
      // 上报的另一个收益：任何一次手动导出都会更新「最近一次出图」，webgis_get_export_map 随时能取到。
      // Both paths MUST report to host so pending webgis_export_map calls resolve even if user clicks "Export PNG", and last export stays updated for webgis_get_export_map.
      if (props.onExported) await props.onExported(dataUrl, canvas.width, canvas.height, title)
      else if (toAi) downloadCanvas(canvas, exportFilename(title))
      // 纯下载路径额外给用户落一份文件 / Pure download path also saves a local file for the user
      if (!toAi) downloadCanvas(canvas, exportFilename(title))
      if (toAi) props.onSentToAgent?.()
    } finally {
      setBusyKind(null)
    }
  }

  /** 当前设置下的输出像素（「跟随窗口」取地图窗口当前大小）。 / Output pixel dimensions under current settings ('window' uses current map container size). */
  const mapContainer = props.mapRef.current?.getContainer()
  const outSize = exportOutputSize(paper, effOrientation, dpi, { w: mapContainer?.clientWidth ?? 0, h: mapContainer?.clientHeight ?? 0 })

  /** 折叠头摘要：组件 · 范围 · 纸张与方向 · 分辨率 · 样式。 / Collapsed header summary: elements · extent · paper & orientation · DPI · style. */
  const outputSummary = ((): string => {
    const comps = [showLegend ? t('export.legend') : '', showNorth ? t('export.north') : '', showScale ? t('export.scale') : '']
      .filter(Boolean)
    const parts: string[] = []
    parts.push(comps.length > 0 ? comps.join('·') : t('export.summaryNone'))
    parts.push(extent === 'all' ? t('export.extentAll') : t('export.extentView'))
    const paperName = paperShortName(paperDef, t)
    parts.push(canOrient
      ? `${paperName} ${effOrientation === 'landscape' ? t('export.orientationLandscape') : t('export.orientationPortrait')}`
      : paperName)
    if (canOrient) parts.push(`${dpi} DPI`)
    parts.push(t(STYLE_NAME_KEY[layoutStyle]))
    return parts.join(' | ')
  })()

  if (!props.open) return null
  const busy = busyKind !== null
  return (
    <div className={styles.exportOverlay} onPointerDown={props.onClose}>
      <div className={styles.exportCard} onPointerDown={(e) => e.stopPropagation()}>
        <div className={styles.exportHead}>
          <span>{t('export.title')}</span>
          <button className={styles.exportClose} onClick={props.onClose} title={t('export.close')}>×</button>
        </div>
        <div className={styles.exportBody}>
          <label className={styles.exportField}>
            <span className={styles.exportLabel}>{t('export.titleLabel')}</span>
            <input className={styles.exportInput} value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t('export.titlePh')} />
          </label>
          <label className={styles.exportField}>
            <span className={styles.exportLabel}>{t('export.subtitleLabel')}</span>
            <input className={styles.exportInput} value={subtitle} onChange={(e) => setSubtitle(e.target.value)} placeholder={t('export.subtitlePh')} />
          </label>

          {/* 分组 1：图层（折叠头右侧回显已选数量） / Group 1: Layers (shows selected count on right of header) */}
          <div className={styles.exportSection}>
            <button type="button" className={styles.exportSectionHead} onClick={() => setOpenLayers((v) => !v)}>
              <span className={styles.exportSectionArrow} aria-hidden="true">{openLayers ? '▾' : '▸'}</span>
              <span className={styles.exportSectionTitle}>{t('export.sectionLayers')}</span>
              <span className={styles.exportSectionSummary}>{t('export.selected', { n: String(selected.size), total: String(visibleCount) })}</span>
            </button>
            {openLayers && (
              <div className={styles.exportSectionBody}>
                <div className={styles.exportLayerList}>
                  {props.layers.filter((l) => l.visible !== false).map((l) => (
                    <label key={l.id} className={styles.exportLayerItem}>
                      <input type="checkbox" checked={selected.has(l.id)} onChange={() => toggle(l.id)} />
                      <span className={styles.exportSwatch} style={{ background: l.fillColor ?? l.color }} />
                      {l.name}
                    </label>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* 分组 2：版式与输出（组件 / 范围 / 纸张 / 方向 / 分辨率 / 样式） / Group 2: Layout & Output (elements / extent / paper / orientation / DPI / style) */}
          <div className={styles.exportSection}>
            <button type="button" className={styles.exportSectionHead} onClick={() => setOpenOutput((v) => !v)}>
              <span className={styles.exportSectionArrow} aria-hidden="true">{openOutput ? '▾' : '▸'}</span>
              <span className={styles.exportSectionTitle}>{t('export.sectionOutput')}</span>
              <span className={styles.exportSectionSummary}>{outputSummary}</span>
            </button>
            {openOutput && (
              <div className={`${styles.exportSectionBody} ${styles.exportSectionBodyScroll}`}>
                <div className={styles.exportRow}>
                  <span className={styles.exportRowLabel}>{t('export.componentsLabel')}</span>
                  <label className={styles.exportCheck}><input type="checkbox" checked={showLegend} onChange={(e) => setShowLegend(e.target.checked)} />{t('export.legend')}</label>
                  <label className={styles.exportCheck}><input type="checkbox" checked={showNorth} onChange={(e) => setShowNorth(e.target.checked)} />{t('export.north')}</label>
                  <label className={styles.exportCheck}><input type="checkbox" checked={showScale} onChange={(e) => setShowScale(e.target.checked)} />{t('export.scale')}</label>
                  <label className={styles.exportCheck}>
                    <input
                      type="checkbox"
                      checked={showLocator && layoutStyle === 'editorial'}
                      disabled={layoutStyle !== 'editorial'}
                      onChange={(e) => setShowLocator(e.target.checked)}
                    />
                    {t('export.locator')}
                  </label>
                </div>
                <div className={styles.exportRow}>
                  <span className={styles.exportRowLabel}>{t('export.extentLabel')}</span>
                  <label className={styles.exportCheck}><input type="radio" name="extent" checked={extent === 'view'} onChange={() => setExtent('view')} />{t('export.extentView')}</label>
                  <label className={styles.exportCheck}><input type="radio" name="extent" checked={extent === 'all'} onChange={() => setExtent('all')} />{t('export.extentAll')}</label>
                </div>
                <div className={styles.exportRow}>
                  <span className={styles.exportRowLabel}>{t('export.paperLabel')}</span>
                  <select
                    className={styles.exportSelect}
                    value={paper}
                    aria-label={t('export.paperLabel')}
                    onChange={(e) => setPaper(normalizeExportPaper(e.target.value))}
                  >
                    <option value="window">{t('export.paperWindow')}</option>
                    <optgroup label={t('export.paperGroupPaper')}>
                      {EXPORT_PAPERS.filter((p) => p.group === 'paper').map((p) => (
                        <option key={p.id} value={p.id}>{paperOptionLabel(p, t)}</option>
                      ))}
                    </optgroup>
                    <optgroup label={t('export.paperGroupScreen')}>
                      {EXPORT_PAPERS.filter((p) => p.group === 'screen').map((p) => (
                        <option key={p.id} value={p.id}>{paperOptionLabel(p, t)}</option>
                      ))}
                    </optgroup>
                  </select>
                </div>
                <div className={styles.exportRow}>
                  <span className={styles.exportRowLabel}>{t('export.orientationLabel')}</span>
                  <div className={styles.exportSeg} role="group" aria-label={t('export.orientationLabel')}>
                    <button
                      type="button"
                      className={`${styles.exportSegBtn}${canOrient && effOrientation === 'portrait' ? ` ${styles.exportSegBtnActive}` : ''}`}
                      aria-pressed={canOrient && effOrientation === 'portrait'}
                      disabled={!canOrient}
                      onClick={() => setOrientation('portrait')}
                    >
                      <span className={styles.exportPageIcon} aria-hidden="true" />
                      {t('export.orientationPortrait')}
                    </button>
                    <button
                      type="button"
                      className={`${styles.exportSegBtn}${effOrientation === 'landscape' ? ` ${styles.exportSegBtnActive}` : ''}`}
                      aria-pressed={effOrientation === 'landscape'}
                      disabled={!canOrient}
                      onClick={() => setOrientation('landscape')}
                    >
                      <span className={`${styles.exportPageIcon} ${styles.exportPageIconWide}`} aria-hidden="true" />
                      {t('export.orientationLandscape')}
                    </button>
                  </div>
                </div>
                <div className={styles.exportRow}>
                  <span className={styles.exportRowLabel}>{t('export.dpiLabel')}</span>
                  <div className={styles.exportSeg} role="group" aria-label={t('export.dpiLabel')}>
                    {EXPORT_DPIS.map((d) => (
                      <button
                        key={d}
                        type="button"
                        className={`${styles.exportSegBtn}${canOrient && dpi === d ? ` ${styles.exportSegBtnActive}` : ''}`}
                        aria-pressed={canOrient && dpi === d}
                        disabled={!canOrient}
                        onClick={() => setDpi(d)}
                      >
                        {d}
                      </button>
                    ))}
                  </div>
                  <span className={styles.exportDpiUnit}>{t('export.dpiUnit')}</span>
                  <label className={styles.exportCheck} title={t('export.quality2xTitle')}>
                    <input type="checkbox" checked={scale2} onChange={(e) => setScale2(e.target.checked)} />
                    {t('export.quality2x')}
                  </label>
                  <span className={styles.exportHint}>{t('export.outputPx', { w: fmtPx(outSize.w), h: fmtPx(outSize.h) })}</span>
                </div>
                <div className={styles.exportRowTop}>
                  <span className={styles.exportRowLabel}>{t('export.styleLabel')}</span>
                  <div className={styles.exportStyleGrid} role="group" aria-label={t('export.styleLabel')}>
                    {EXPORT_LAYOUT_STYLES.map((s) => (
                      <button
                        key={s}
                        type="button"
                        className={`${styles.exportStyleCard}${layoutStyle === s ? ` ${styles.exportStyleCardActive}` : ''}`}
                        aria-pressed={layoutStyle === s}
                        onClick={() => setLayoutStyle(s)}
                      >
                        <span className={styles[STYLE_THUMB_KEY[s]]} aria-hidden="true">
                          <i className={styles.exportThumbTitle} />
                          <i className={styles.exportThumbSub} />
                          <i className={styles.exportThumbMap} />
                          <i className={styles.exportThumbPanel} />
                          <i className={styles.exportThumbRamp} />
                        </span>
                        <span className={styles.exportStyleName}>
                          <span className={styles.exportStyleDot} aria-hidden="true" />
                          {t(STYLE_NAME_KEY[s])}
                        </span>
                        <span className={styles.exportStyleDesc}>{t(STYLE_DESC_KEY[s])}</span>
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>

          {err && <div className={styles.exportErr}>{err}</div>}
          <canvas ref={previewRef} className={styles.exportPreview} hidden={items.length === 0} />
        </div>
        <div className={styles.exportFooter}>
          <div className={styles.exportActions}>
            <button className={styles.exportBtn} disabled={busy} onClick={() => void runPreview()}>{busyKind === 'preview' ? t('export.previewing') : t('export.preview')}</button>
            <button className={styles.exportBtn} disabled={busy} onClick={() => void runExport(false)}>{busyKind === 'export' ? t('export.exporting') : t('export.exportPng')}</button>
            <button className={styles.exportBtnPrimary} disabled={busy} onClick={() => void runExport(true)}>{busyKind === 'send' ? t('export.sending') : t('export.sendToAgent')}</button>
          </div>
        </div>
      </div>
    </div>
  )
}
