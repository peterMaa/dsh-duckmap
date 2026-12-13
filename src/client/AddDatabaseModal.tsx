import type { JSX } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  pickDefaultGeometryColumn,
  type DbDataSourceView,
  type DbTableSummary,
} from '../datasources.js'
import { sessionUrl } from './sessionUrl.js'
import { showFileEntryToast } from './file-entry.js'
import type { WebgisT } from './webgis-i18n.js'
import { SqlWhereBuilder } from './SqlWhereBuilder.js'
import styles from './webgis.module.css'

const ALL_GEOM_VALUE = '__ALL_GEOM__'

/** 「表」下拉菜单的最大 / 最小高度（像素）。 / Max / min height of the "Table" dropdown menu (pixels). */
const TABLE_MENU_MAX_HEIGHT = 264
const TABLE_MENU_MIN_HEIGHT = 120

export interface DbSelectOption {
  value: string
  name: string
  meta?: string
}

interface DbTableSelectProps {
  value: string
  options: DbSelectOption[]
  /** 没有可选项时按钮上显示的文字。 / Text shown on the button when there are no options. */
  placeholder: string
  disabled?: boolean
  ariaLabel: string
  /** 菜单不得超出的边界（弹窗主卡片），下方空间不足时改为向上展开。 / Boundary the menu must not overflow (the modal's main card); when there is not enough room below, the menu opens upward instead. */
  boundaryRef: React.RefObject<HTMLElement | null>
  onSelect: (value: string) => void
}

function optionTitle(o: DbSelectOption): string {
  return o.meta ? `${o.name} (${o.meta})` : o.name
}

/**
 * 「表」下拉：原生 <select> 的弹出菜单会按最长选项撑开宽度，超出主卡片；
 * 这里改为与输入框等宽的自定义菜单，超长表名 / 几何类型以省略号收尾，完整内容放在悬停提示里。
 *
 * Table dropdown: the native <select> popup widens to fit its longest option and overflows the main card; this custom menu matches the input width, truncates long table names / geometry types with an ellipsis, and shows the full text in a tooltip.
 */
function DbTableSelect({
  value,
  options,
  placeholder,
  disabled,
  ariaLabel,
  boundaryRef,
  onSelect,
}: DbTableSelectProps): JSX.Element {
  const wrapRef = useRef<HTMLDivElement>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuUp, setMenuUp] = useState(false)
  const [menuMaxHeight, setMenuMaxHeight] = useState(TABLE_MENU_MAX_HEIGHT)
  const [activeIndex, setActiveIndex] = useState(-1)

  const selected = options.find((o) => o.value === value) ?? null

  const openMenu = useCallback(() => {
    const wrap = wrapRef.current
    if (!wrap || options.length === 0) return
    const wrapRect = wrap.getBoundingClientRect()
    const boundaryRect = boundaryRef.current?.getBoundingClientRect() ?? null
    const pad = 22
    const spaceBelow = boundaryRect ? boundaryRect.bottom - wrapRect.bottom - pad : TABLE_MENU_MAX_HEIGHT
    const spaceAbove = boundaryRect ? wrapRect.top - boundaryRect.top - pad : TABLE_MENU_MAX_HEIGHT
    const up = spaceBelow < TABLE_MENU_MIN_HEIGHT && spaceAbove > spaceBelow
    setMenuUp(up)
    setMenuMaxHeight(
      Math.max(TABLE_MENU_MIN_HEIGHT, Math.min(TABLE_MENU_MAX_HEIGHT, up ? spaceAbove : spaceBelow)),
    )
    setActiveIndex(Math.max(0, options.findIndex((o) => o.value === value)))
    setMenuOpen(true)
  }, [boundaryRef, options, value])

  const pick = (val: string): void => {
    setMenuOpen(false)
    btnRef.current?.focus()
    if (val !== value) onSelect(val)
  }

  // 选项变化后菜单内容已失效，直接收起 / Menu contents are stale after the options change, so close it.
  useEffect(() => {
    setMenuOpen(false)
  }, [options, disabled])

  useEffect(() => {
    if (!menuOpen) return
    // 主卡片会阻止 pointerdown 冒泡，这里用捕获阶段才能收到卡片内的点击 / The main card stops pointerdown propagation, so use the capture phase to receive clicks inside the card.
    const onPointerDown = (e: PointerEvent): void => {
      if (!wrapRef.current?.contains(e.target as Node)) setMenuOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        setMenuOpen(false)
        return
      }
      if (!wrapRef.current?.contains(document.activeElement)) return
      const n = options.length
      if (n === 0) return
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        setActiveIndex((i) => (e.key === 'ArrowDown' ? (i + 1) % n : (i - 1 + n) % n))
      } else if (e.key === 'Enter' && options[activeIndex]) {
        e.preventDefault()
        pick(options[activeIndex].value)
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
    }
    // pick 只依赖已在本依赖里的状态 / pick depends only on state already listed in these deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menuOpen, options, activeIndex])

  useEffect(() => {
    if (!menuOpen || activeIndex < 0) return
    menuRef.current?.children[activeIndex]?.scrollIntoView({ block: 'nearest' })
  }, [menuOpen, activeIndex])

  return (
    <div ref={wrapRef} className={styles.addDbSelectWrap}>
      <button
        ref={btnRef}
        type="button"
        className={`${styles.saveNameInput} ${styles.addDbSelectBtn}`}
        aria-haspopup="listbox"
        aria-expanded={menuOpen}
        aria-label={ariaLabel}
        disabled={disabled || options.length === 0}
        title={selected ? optionTitle(selected) : undefined}
        onClick={() => (menuOpen ? setMenuOpen(false) : openMenu())}
        onKeyDown={(e) => {
          if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !menuOpen) {
            e.preventDefault()
            openMenu()
          }
        }}
      >
        {selected ? (
          <>
            <span className={styles.addDbSelectName}>{selected.name}</span>
            {selected.meta && <span className={styles.addDbSelectMeta}>{selected.meta}</span>}
          </>
        ) : (
          <span className={styles.addDbSelectName}>{placeholder}</span>
        )}
        <svg
          className={styles.addDbSelectArrow}
          width="10"
          height="6"
          viewBox="0 0 10 6"
          aria-hidden="true"
        >
          <path
            d="M1 1l4 4 4-4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
      {menuOpen && options.length > 0 && (
        <div
          ref={menuRef}
          role="listbox"
          aria-label={ariaLabel}
          className={`${styles.addDbSelectMenu} ${menuUp ? styles.addDbSelectMenuUp : styles.addDbSelectMenuDown}`}
          style={{ maxHeight: menuMaxHeight }}
        >
          {options.map((o, i) => {
            const isSelected = o.value === value
            const optionClass = [
              styles.addDbSelectOption,
              isSelected ? styles.addDbSelectOptionSelected : '',
              i === activeIndex ? styles.addDbSelectOptionActive : '',
            ]
              .filter(Boolean)
              .join(' ')
            return (
              <button
                key={o.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                className={optionClass}
                title={optionTitle(o)}
                onMouseEnter={() => setActiveIndex(i)}
                onClick={() => pick(o.value)}
              >
                <span className={styles.addDbSelectOptionBody}>
                  <span className={styles.addDbSelectOptionName}>{o.name}</span>
                  {o.meta && <span className={styles.addDbSelectOptionMeta}>{o.meta}</span>}
                </span>
                {isSelected && (
                  <svg
                    className={styles.addDbSelectOptionCheck}
                    width="12"
                    height="10"
                    viewBox="0 0 12 10"
                    aria-hidden="true"
                  >
                    <path
                      d="M1 5.5l3.5 3.5L11 1"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                )}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

export interface AddDatabaseModalProps {
  open: boolean
  sessionId?: string
  t: WebgisT
  onClose: () => void
  onAdded: () => void
}

/**
 * 图层模块「添加 ▸ 数据库源」弹窗（参照 RustGIS「从数据库添加」交互）：
 * - 与插件设置 → 「数据库源」联动，列出已保存的 PostgreSQL / DuckDB 数据源；
 * - 点击「列出表」浏览该数据源中的空间表，支持单选表或「所有含几何的表」；
 * - 可选「设置」区：
 *   1. 几何字段确认：单几何列自动回显并标明几何类型；多几何列提供下拉选择，默认优先填入带空间索引的字段；
 *   2. 查询条件：支持 RustGIS 风格 SQL WHERE 条件配置（字段胶囊 / 运算符胶囊 / 函数菜单 / 清除）。
 *
 * Layer module "Add > Database source" modal (modeled on RustGIS' "Add from database" flow):
 * - Integrates with Settings -> Database sources and lists saved PostgreSQL / DuckDB sources;
 * - "List tables" browses the spatial tables of the selected source, allowing a single table or "all tables with geometry";
 * - Optional "Settings" section:
 *   1. Geometry column confirmation: a single geometry column is auto-filled and labeled with its geometry type; multiple columns offer a dropdown that prefers the spatially indexed column by default;
 *   2. Query condition: RustGIS-style SQL WHERE builder (field pills / operator pills / function menu / clear).
 */
export function AddDatabaseModal({
  open,
  sessionId,
  t,
  onClose,
  onAdded,
}: AddDatabaseModalProps): JSX.Element | null {
  const [sources, setSources] = useState<DbDataSourceView[]>([])
  const [sourceId, setSourceId] = useState('')
  const [loadingSources, setLoadingSources] = useState(false)

  const [tables, setTables] = useState<DbTableSummary[]>([])
  const [loadingTables, setLoadingTables] = useState(false)
  const [selectedTable, setSelectedTable] = useState<string>(ALL_GEOM_VALUE)
  const [sridOverride, setSridOverride] = useState('')

  // 可选「设置」区状态 / State of the optional "Settings" section.
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [geometryColumn, setGeometryColumn] = useState('')
  const [whereExpr, setWhereExpr] = useState('')

  const [adding, setAdding] = useState(false)
  const [err, setErr] = useState('')
  const cardRef = useRef<HTMLDivElement>(null)

  const applyTableDefaults = useCallback((tb: DbTableSummary | null) => {
    if (!tb) {
      setGeometryColumn('')
      setSridOverride('')
      return
    }
    const defGeom = pickDefaultGeometryColumn(tb.geometryColumns)
    setGeometryColumn(defGeom?.column ?? '')
    setSridOverride(defGeom?.srid && defGeom.srid > 0 ? String(defGeom.srid) : '')
    // 多几何字段时自动展开「设置」，便于用户立即确认选中的空间索引几何列 / Auto-expand "Settings" when there are multiple geometry columns so the user can immediately confirm the spatially indexed column.
    if (tb.geometryColumns.length > 1) {
      setSettingsOpen(true)
    }
  }, [])

  const fetchTables = useCallback(async (sid: string, refresh = false) => {
    if (!sid) return
    setLoadingTables(true)
    setErr('')
    try {
      const res = await fetch('/webgis/datasources/tables', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sourceId: sid, refresh }),
      })
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        tables?: DbTableSummary[]
        message?: string
      }
      if (!res.ok || body.ok === false) throw new Error(body.message ?? `HTTP ${res.status}`)
      const list = Array.isArray(body.tables) ? body.tables : []
      setTables(list)
      const geomList = list.filter((x) => x.hasGeometry)
      if (geomList.length > 1) {
        setSelectedTable(ALL_GEOM_VALUE)
        const firstGeom = pickDefaultGeometryColumn(geomList[0]?.geometryColumns ?? [])
        setGeometryColumn('')
        setSridOverride(firstGeom?.srid && firstGeom.srid > 0 ? String(firstGeom.srid) : '')
      } else {
        const only = geomList[0] ?? null
        setSelectedTable(only?.fullName ?? '')
        applyTableDefaults(only)
      }
      setWhereExpr('')
    } catch (e) {
      setTables([])
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setLoadingTables(false)
    }
  }, [applyTableDefaults])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoadingSources(true)
    setErr('')
    setSettingsOpen(false)
    setWhereExpr('')
    fetch('/webgis/datasources', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((body: { defaultSourceId?: string; sources?: DbDataSourceView[] }) => {
        if (cancelled) return
        const list = Array.isArray(body.sources) ? body.sources : []
        setSources(list)
        const chosen = body.defaultSourceId && list.some((s) => s.id === body.defaultSourceId)
          ? body.defaultSourceId
          : (list[0]?.id ?? '')
        setSourceId(chosen)
        if (chosen) void fetchTables(chosen, false)
        else setTables([])
      })
      .catch((e: unknown) => {
        if (!cancelled) setErr(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (!cancelled) setLoadingSources(false)
      })
    return () => { cancelled = true }
  }, [open, fetchTables])

  const activeSource = sources.find((s) => s.id === sourceId) ?? null
  const geomTables = useMemo(() => tables.filter((x) => x.hasGeometry), [tables])
  const selectedObj = useMemo(
    () => (selectedTable === ALL_GEOM_VALUE ? null : (geomTables.find((x) => x.fullName === selectedTable) ?? null)),
    [geomTables, selectedTable],
  )
  const activeGeomMeta = useMemo(() => {
    if (!selectedObj) return null
    if (geometryColumn) {
      const hit = selectedObj.geometryColumns.find((g) => g.column === geometryColumn)
      if (hit) return hit
    }
    return pickDefaultGeometryColumn(selectedObj.geometryColumns)
  }, [selectedObj, geometryColumn])

  const queryFields = useMemo(() => {
    if (!selectedObj) return []
    const geomNames = new Set(selectedObj.geometryColumns.map((g) => g.column))
    return selectedObj.columns.filter((c) => !geomNames.has(c.name))
  }, [selectedObj])

  const tableOptions = useMemo<DbSelectOption[]>(() => {
    const tableItems: DbSelectOption[] = geomTables.map((tb) => {
      const defG = pickDefaultGeometryColumn(tb.geometryColumns)
      const gInfo = defG
        ? `${defG.type}${tb.geometryColumns.length > 1 ? ` ×${tb.geometryColumns.length}` : ''}${defG.srid ? ` · EPSG:${defG.srid}` : ''}`
        : 'Lon/Lat Point'
      return { value: tb.fullName, name: tb.fullName, meta: gInfo }
    })
    return geomTables.length > 1
      ? [{ value: ALL_GEOM_VALUE, name: t('addDb.allGeomTables') }, ...tableItems]
      : tableItems
  }, [geomTables, t])

  if (!open) return null

  const submitAdd = async (): Promise<void> => {
    if (!sourceId || !selectedTable) return
    setAdding(true)
    setErr('')
    try {
      const isSingle = selectedTable !== ALL_GEOM_VALUE
      const payload: Record<string, unknown> = {
        sourceId,
        tables: isSingle ? [selectedTable] : 'all',
        ...(sridOverride.trim() ? { sridOverride: Number(sridOverride.trim()) } : {}),
        ...(isSingle && geometryColumn ? { geometryColumn } : {}),
        ...(isSingle && whereExpr.trim() ? { where: whereExpr.trim() } : {}),
      }
      const res = await fetch(sessionUrl(sessionId, '/webgis/datasources/add-table'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string }
      if (!res.ok || body.ok === false) {
        setErr(body.message ?? `HTTP ${res.status}`)
        return
      }
      showFileEntryToast('ok', body.message ?? t('addDb.addedOk'), 4500)
      onAdded()
      onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setAdding(false)
    }
  }

  const geomSummaryChip = selectedObj
    ? (activeGeomMeta
      ? `${activeGeomMeta.column} (${activeGeomMeta.type})`
      : selectedObj.coordColumns
        ? `${selectedObj.coordColumns.lon}/${selectedObj.coordColumns.lat} (Point)`
        : '')
    : ''

  return (
    <div
      className={styles.projectModalBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={t('addDb.dialogTitle')}
      onPointerDown={onClose}
    >
      <div
        ref={cardRef}
        className={`${styles.projectModalCard} ${styles.addDbModal}`}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div className={styles.saveModalHead}>
          <div className={styles.projectModalTitle}>{t('addDb.dialogTitle')}</div>
          <button
            type="button"
            className={styles.attrDrawerClose}
            onClick={onClose}
            aria-label={t('attr.close')}
          >
            ×
          </button>
        </div>

        <p className={styles.tile3dHint} style={{ margin: 0 }}>{t('addDb.desc')}</p>

        {sources.length === 0 && !loadingSources ? (
          <div className={styles.tile3dInfoBox}>{t('addDb.noSources')}</div>
        ) : (
          <>
            <label className={styles.saveNameField}>
              <span className={styles.saveNameLabel}>{t('addDb.savedSourceLabel')}</span>
              <select
                className={styles.saveNameInput}
                value={sourceId}
                disabled={loadingSources}
                onChange={(e) => {
                  const nextId = e.target.value
                  setSourceId(nextId)
                  setTables([])
                  setSelectedTable('')
                  setGeometryColumn('')
                  setWhereExpr('')
                  if (nextId) void fetchTables(nextId, false)
                }}
              >
                {sources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.type === 'duckdb' ? 'DuckDB' : 'PostgreSQL'})
                  </option>
                ))}
              </select>
            </label>

            {activeSource && (
              <div className={styles.tile3dInfoBox}>
                <b>{activeSource.type === 'duckdb' ? 'DuckDB' : 'PostgreSQL'}</b> · {activeSource.summary}
              </div>
            )}

            <div className={styles.tile3dRow2}>
              <div className={styles.saveNameField}>
                <span className={styles.saveNameLabel}>{t('addDb.tableLabel')}</span>
                <DbTableSelect
                  value={selectedTable}
                  options={tableOptions}
                  placeholder={loadingTables ? t('addDb.loadingTables') : t('addDb.noGeomTables')}
                  disabled={loadingTables}
                  ariaLabel={t('addDb.tableLabel')}
                  boundaryRef={cardRef}
                  onSelect={(val) => {
                    setSelectedTable(val)
                    setWhereExpr('')
                    if (val === ALL_GEOM_VALUE) {
                      setGeometryColumn('')
                      const firstGeom = pickDefaultGeometryColumn(geomTables[0]?.geometryColumns ?? [])
                      setSridOverride(firstGeom?.srid && firstGeom.srid > 0 ? String(firstGeom.srid) : '')
                    } else {
                      const hit = geomTables.find((x) => x.fullName === val) ?? null
                      applyTableDefaults(hit)
                    }
                  }}
                />
              </div>
              <button
                type="button"
                className={styles.projectModalBtn}
                disabled={loadingTables || !sourceId}
                style={{ height: 34, alignSelf: 'flex-end' }}
                onClick={() => void fetchTables(sourceId, true)}
              >
                {loadingTables ? t('addDb.loadingShort') : t('addDb.listTablesBtn')}
              </button>
            </div>

            <label className={styles.saveNameField}>
              <span className={styles.saveNameLabel}>{t('addDb.crsLabel')}</span>
              <input
                type="number"
                className={styles.saveNameInput}
                value={sridOverride}
                placeholder={activeGeomMeta?.srid ? `EPSG:${activeGeomMeta.srid}` : '4326（留空自动识别）'}
                onChange={(e) => setSridOverride(e.target.value)}
              />
            </label>

            {/* 可选「设置」折叠区（几何字段确认 + 查询条件 SQL WHERE） / Optional collapsible "Settings" section (geometry column confirmation + SQL WHERE query condition). */}
            <div className={styles.addDbSettingsBox}>
              <button
                type="button"
                className={styles.addDbSettingsToggle}
                aria-expanded={settingsOpen}
                onClick={() => setSettingsOpen((v) => !v)}
              >
                <span className={styles.addDbSettingsToggleLeft}>
                  <span className={styles.addDbSettingsArrow} aria-hidden="true">
                    {settingsOpen ? '▾' : '▸'}
                  </span>
                  <span>{t('addDb.settingsToggle')}</span>
                </span>
                <span className={styles.addDbSettingsBadges}>
                  {selectedObj && selectedObj.geometryColumns.length > 1 && (
                    <span className={styles.addDbWarnBadge}>{t('addDb.multiGeomBadge')}</span>
                  )}
                  {geomSummaryChip && (
                    <span className={styles.addDbInfoBadge}>{geomSummaryChip}</span>
                  )}
                  {whereExpr.trim() && (
                    <span className={styles.addDbActiveBadge}>{t('addDb.whereActiveBadge')}</span>
                  )}
                </span>
              </button>

              {settingsOpen && (
                <div className={styles.addDbSettingsBody}>
                  {selectedTable === ALL_GEOM_VALUE ? (
                    <p className={styles.tile3dHint} style={{ margin: 0 }}>
                      {t('addDb.batchSettingsHint')}
                    </p>
                  ) : !selectedObj ? (
                    <p className={styles.tile3dHint} style={{ margin: 0 }}>
                      {t('addDb.noGeomTables')}
                    </p>
                  ) : (
                    <>
                      {/* 1. 几何字段确认 / 1. Geometry column confirmation. */}
                      <div className={styles.saveNameField}>
                        <span className={styles.saveNameLabel}>{t('addDb.geomFieldLabel')}</span>
                        {selectedObj.geometryColumns.length > 1 ? (
                          <>
                            <select
                              className={styles.saveNameInput}
                              value={geometryColumn}
                              onChange={(e) => {
                                const nextCol = e.target.value
                                setGeometryColumn(nextCol)
                                const hit = selectedObj.geometryColumns.find((g) => g.column === nextCol)
                                if (hit) setSridOverride(hit.srid > 0 ? String(hit.srid) : '')
                              }}
                            >
                              {selectedObj.geometryColumns.map((g) => (
                                <option key={g.column} value={g.column}>
                                  {g.column} · {g.type}
                                  {g.srid > 0 ? ` · EPSG:${g.srid}` : ''}
                                  {g.hasSpatialIndex ? ` · ${t('addDb.spatialIdxTag')}` : ''}
                                </option>
                              ))}
                            </select>
                            <span className={styles.tile3dHint}>{t('addDb.multiGeomHint')}</span>
                          </>
                        ) : activeGeomMeta ? (
                          <div className={styles.addDbGeomReadonly}>
                            <span className={styles.addDbGeomColName}>{activeGeomMeta.column}</span>
                            <span className={styles.addDbInfoBadge}>{activeGeomMeta.type}</span>
                            {activeGeomMeta.srid > 0 && (
                              <span className={styles.addDbInfoBadge}>EPSG:{activeGeomMeta.srid}</span>
                            )}
                            {activeGeomMeta.hasSpatialIndex && (
                              <span className={styles.addDbActiveBadge}>{t('addDb.spatialIdxTag')}</span>
                            )}
                          </div>
                        ) : selectedObj.coordColumns ? (
                          <div className={styles.addDbGeomReadonly}>
                            <span className={styles.addDbGeomColName}>
                              {selectedObj.coordColumns.lon} / {selectedObj.coordColumns.lat}
                            </span>
                            <span className={styles.addDbInfoBadge}>Point (Lon/Lat)</span>
                          </div>
                        ) : null}
                      </div>

                      {/* 2. 查询条件（SQL WHERE 构造器，与图层属性「查询」页共用） / 2. Query condition (SQL WHERE builder, shared with the "Query" tab in layer properties). */}
                      <SqlWhereBuilder
                        value={whereExpr}
                        onChange={setWhereExpr}
                        fields={queryFields}
                        t={t}
                        placeholder={t('addDb.wherePh')}
                        hint={t('addDb.whereHint')}
                        onSubmit={() => void submitAdd()}
                      />
                    </>
                  )}
                </div>
              )}
            </div>
          </>
        )}

        {err && <div className={styles.tile3dErr}>{err}</div>}

        <div className={styles.addDbFooter}>
          <span className={styles.resStatusOk}>
            {geomTables.length > 0 ? t('addDb.geomCount', { n: String(geomTables.length) }) : ''}
          </span>
          <div className={styles.projectModalActions} style={{ marginTop: 0 }}>
            <button type="button" className={styles.projectModalBtn} onClick={onClose}>
              {t('project.cancelBtn')}
            </button>
            <button
              type="button"
              className={`${styles.projectModalBtn} ${styles.projectModalBtnPrimary}`}
              disabled={adding || !sourceId || geomTables.length === 0 || !selectedTable}
              onClick={() => void submitAdd()}
            >
              {adding ? t('layer.importBusy') : t('overlay.add')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
