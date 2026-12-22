import type { JSX } from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { IconChevronDownOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  DEFAULT_SCHEME_ID,
  MAX_SCHEME_SERVICES,
  MIN_SCHEME_SERVICES,
  type BasemapScheme,
} from '../basemap-schemes.js'
import type { CatalogMapService } from '../map-services-catalog.js'
import type { WebgisT } from './webgis-i18n.js'
import styles from './webgis.module.css'

interface SchemesResponse {
  activeSchemeId: string
  schemes: BasemapScheme[]
  catalog: CatalogMapService[]
}

/**
 * 插件设置 → 「基础底图」子区（全局资源配置中心）：
 * - 二级为「方案」：默认方案（3 矢量 + 3 影像）只读不可修改，可复制为新方案；
 * - 用户可新建、编辑、删除自定义方案；支持从可用地图服务列表拖入或点击添加、方案内拖拽排序（1~10 个）；
 * - 保存并确认启用后，之后新打开的 DuckMap 底图组合自动同步为该方案（第 1 项为默认底图）。
 *
 * Plugin settings -> "Basemaps" subsection (global resource configuration hub):
 * - The second level is "Schemes": the default scheme (3 vector + 3 imagery) is read-only and can be duplicated;
 * - Users can create, edit, and delete custom schemes; drag services in from the catalog or click to add, and
 *   reorder within a scheme (1-10 services);
 * - After saving and confirming activation, newly opened DuckMap sessions sync to that scheme (its first item is the default basemap).
 */
export function BasemapSchemesSection({
  t,
  catalogVersion = 0,
}: {
  t: WebgisT
  catalogVersion?: number
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const [schemes, setSchemes] = useState<BasemapScheme[]>([])
  const [activeSchemeId, setActiveSchemeId] = useState<string>(DEFAULT_SCHEME_ID)
  const [catalog, setCatalog] = useState<CatalogMapService[]>([])

  // 当前选中的方案编辑态 / Edit state of the currently selected scheme
  const [selectedId, setSelectedId] = useState<string>(DEFAULT_SCHEME_ID)
  const [isCreating, setIsCreating] = useState(false)
  const [draftName, setDraftName] = useState('')
  const [draftIds, setDraftIds] = useState<string[]>([])

  // 拖拽态（左侧拖入 或 右侧重排） / Drag state (dragging in from the left column or reordering on the right)
  const [dragPayload, setDragPayload] = useState<{ from: 'catalog' | 'scheme'; serviceId: string; fromIndex?: number } | null>(null)
  const [dropOverIdx, setDropOverIdx] = useState<number | null>(null)

  const catalogById = useMemo(() => new Map(catalog.map((s) => [s.id, s])), [catalog])

  const loadSchemes = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const res = await fetch('/webgis/basemap-schemes', { cache: 'no-store' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const body = (await res.json()) as SchemesResponse
      const list = Array.isArray(body.schemes) ? body.schemes : []
      setSchemes(list)
      setActiveSchemeId(body.activeSchemeId || DEFAULT_SCHEME_ID)
      setCatalog(Array.isArray(body.catalog) ? body.catalog : [])
      setSelectedId((prev) => {
        if (list.some((s) => s.id === prev)) return prev
        return body.activeSchemeId || DEFAULT_SCHEME_ID
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadSchemes()
  }, [loadSchemes, catalogVersion])

  const currentScheme = useMemo(
    () => schemes.find((s) => s.id === selectedId) ?? schemes[0] ?? null,
    [schemes, selectedId],
  )

  // 切换选中方案时同步草稿 / Sync the draft when the selected scheme changes
  useEffect(() => {
    if (isCreating || !currentScheme) return
    setDraftName(currentScheme.name)
    setDraftIds(currentScheme.serviceIds)
  }, [currentScheme, isCreating])

  const isReadonly = !isCreating && (currentScheme?.readonly === true || currentScheme?.id === DEFAULT_SCHEME_ID)
  const isActiveSelected = !isCreating && currentScheme?.id === activeSchemeId

  const startNewScheme = (seedIds?: string[], seedName?: string): void => {
    setIsCreating(true)
    setDraftName(seedName ?? '')
    setDraftIds(seedIds && seedIds.length > 0 ? seedIds.slice(0, MAX_SCHEME_SERVICES) : ['default'])
    setError('')
    setNotice('')
  }

  const addServiceToDraft = (serviceId: string, insertAt?: number): void => {
    if (isReadonly) return
    setError('')
    setDraftIds((prev) => {
      if (prev.includes(serviceId)) return prev
      if (prev.length >= MAX_SCHEME_SERVICES) {
        setError(t('scheme.limitErr', { max: String(MAX_SCHEME_SERVICES) }))
        return prev
      }
      if (insertAt !== undefined && insertAt >= 0 && insertAt <= prev.length) {
        const next = prev.slice()
        next.splice(insertAt, 0, serviceId)
        return next
      }
      return [...prev, serviceId]
    })
  }

  const removeServiceFromDraft = (serviceId: string): void => {
    if (isReadonly) return
    setDraftIds((prev) => prev.filter((id) => id !== serviceId))
  }

  const moveServiceInDraft = (fromIdx: number, toIdx: number): void => {
    if (isReadonly || fromIdx === toIdx) return
    setDraftIds((prev) => {
      if (fromIdx < 0 || fromIdx >= prev.length || toIdx < 0 || toIdx >= prev.length) return prev
      const next = prev.slice()
      const [item] = next.splice(fromIdx, 1)
      if (!item) return prev
      next.splice(toIdx, 0, item)
      return next
    })
  }

  const saveScheme = async (activate: boolean): Promise<void> => {
    if (isReadonly) return
    const trimmed = draftName.trim()
    if (!trimmed) {
      setError(t('scheme.nameRequired'))
      return
    }
    if (draftIds.length < MIN_SCHEME_SERVICES || draftIds.length > MAX_SCHEME_SERVICES) {
      setError(t('scheme.countRangeErr', { min: String(MIN_SCHEME_SERVICES), max: String(MAX_SCHEME_SERVICES) }))
      return
    }
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const payload: Record<string, unknown> = {
        ...(!isCreating && currentScheme ? { id: currentScheme.id } : {}),
        name: trimmed,
        serviceIds: draftIds,
        activate,
      }
      const res = await fetch('/webgis/basemap-schemes', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        scheme?: BasemapScheme
        activeSchemeId?: string
        schemes?: BasemapScheme[]
        message?: string
      }
      if (!res.ok || body.ok === false) throw new Error(body.message ?? `HTTP ${res.status}`)
      if (Array.isArray(body.schemes)) setSchemes(body.schemes)
      if (body.activeSchemeId) setActiveSchemeId(body.activeSchemeId)
      if (body.scheme) {
        setIsCreating(false)
        setSelectedId(body.scheme.id)
      }
      setNotice(activate ? t('scheme.savedAndActive') : t('settings.saved'))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const activateScheme = async (id: string): Promise<void> => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await fetch('/webgis/basemap-schemes/activate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id }),
      })
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        activeSchemeId?: string
        schemes?: BasemapScheme[]
        message?: string
      }
      if (!res.ok || body.ok === false) throw new Error(body.message ?? `HTTP ${res.status}`)
      if (body.activeSchemeId) setActiveSchemeId(body.activeSchemeId)
      if (Array.isArray(body.schemes)) setSchemes(body.schemes)
      setNotice(t('scheme.activatedHint'))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const deleteScheme = async (id: string): Promise<void> => {
    if (id === DEFAULT_SCHEME_ID) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await fetch('/webgis/basemap-schemes/remove', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id }),
      })
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        activeSchemeId?: string
        schemes?: BasemapScheme[]
        message?: string
      }
      if (!res.ok || body.ok === false) throw new Error(body.message ?? `HTTP ${res.status}`)
      if (Array.isArray(body.schemes)) setSchemes(body.schemes)
      setActiveSchemeId(body.activeSchemeId || DEFAULT_SCHEME_ID)
      setIsCreating(false)
      setSelectedId(body.activeSchemeId || DEFAULT_SCHEME_ID)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const providerLabel = (p: CatalogMapService['provider']): string => (
    p === 'amap' ? t('onlineSvc.provAmap')
      : p === 'carto' ? t('onlineSvc.provCarto')
        : p === 'tianditu' ? t('onlineSvc.provTianditu')
          : p === 'esri' ? t('onlineSvc.provEsri')
            : p === 'openstreetmap' ? t('onlineSvc.provOpenstreetmap')
              : p === 'openfreemap' ? 'OSM'
                : t('onlineSvc.provCustom')
  )

  /** 服务目录按发布源英文名 + 服务英文名排序。 / Catalog sorted by provider English name, then service English name. */
  const catalogSorted = useMemo(() => {
    const providerEn: Record<string, string> = {
      amap: 'Amap', carto: 'CartoDB', custom: 'Custom', esri: 'Esri',
      openfreemap: 'OpenFreeMap', openstreetmap: 'OpenStreetMap', tianditu: 'Tianditu',
    }
    return [...catalog].sort((a, b) => {
      const p = (providerEn[a.provider] ?? a.provider).localeCompare(providerEn[b.provider] ?? b.provider, 'en')
      if (p !== 0) return p
      return (a.nameEn ?? a.name).localeCompare(b.nameEn ?? b.name, 'en')
    })
  }, [catalog])

  return (
    <div className={styles.settingsSubsection}>
      <button
        type="button"
        className={styles.settingsHeader}
        aria-expanded={open}
        aria-label={`${open ? t('settings.collapse') : t('settings.expand')}: ${t('scheme.cardName')}`}
        onClick={() => setOpen(!open)}
      >
        <span className={styles.settingsHeadText}>
          <span className={styles.settingsName}>{t('scheme.cardName')}</span>
          <span className={styles.settingsDesc}>{t('scheme.cardDesc')}</span>
        </span>
        <IconChevronDownOutlineMedium
          className={open ? `${styles.settingsChevron} ${styles.settingsChevronOpen}` : styles.settingsChevron}
        />
      </button>

      {open && (
        <div className={styles.settingsBody}>
          {/* 方案选择行 / Scheme selector row */}
          <div className={styles.schemeToolbar}>
            <label className={styles.settingsFieldLabel} htmlFor="webgis-scheme-select">
              {t('scheme.levelLabel')}
            </label>
            <select
              id="webgis-scheme-select"
              className={styles.settingsFieldInput}
              style={{ flex: 1 }}
              value={isCreating ? '__new__' : selectedId}
              disabled={loading || busy}
              onChange={(e) => {
                const v = e.target.value
                if (v === '__new__') {
                  startNewScheme()
                } else {
                  setIsCreating(false)
                  setSelectedId(v)
                  setError('')
                  setNotice('')
                }
              }}
            >
              {schemes.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.id === DEFAULT_SCHEME_ID ? t('scheme.defaultName') : s.name}
                  {s.id === activeSchemeId ? ` · ${t('scheme.activeTag')}` : ''}
                </option>
              ))}
              {isCreating && <option value="__new__">{t('scheme.newOption')}</option>}
            </select>
            <button
              type="button"
              className={styles.resMiniBtn}
              disabled={busy}
              onClick={() => startNewScheme()}
            >
              + {t('scheme.newBtn')}
            </button>
          </div>

          {/* 当前方案状态栏 / Current scheme status row */}
          <div className={styles.schemeMetaRow}>
            {isReadonly ? (
              <span className={styles.settingsHint}>{t('scheme.readonlyHint')}</span>
            ) : (
              <input
                type="text"
                className={styles.settingsFieldInput}
                value={draftName}
                placeholder={t('scheme.namePh')}
                maxLength={80}
                onChange={(e) => setDraftName(e.target.value)}
              />
            )}
            <div className={styles.resServiceOps}>
              {isReadonly && (
                <button
                  type="button"
                  className={styles.resMiniBtn}
                  disabled={busy}
                  onClick={() => startNewScheme(
                    currentScheme?.serviceIds ?? [],
                    `${t('scheme.defaultName')} (${t('scheme.copySuffix')})`,
                  )}
                >
                  {t('scheme.copyBtn')}
                </button>
              )}
              {isReadonly && !isActiveSelected && currentScheme && (
                <button
                  type="button"
                  className={styles.settingsSave}
                  disabled={busy}
                  onClick={() => void activateScheme(currentScheme.id)}
                >
                  {t('scheme.useBtn')}
                </button>
              )}
              {!isReadonly && !isCreating && currentScheme && !isActiveSelected && (
                <button
                  type="button"
                  className={styles.resMiniBtn}
                  disabled={busy}
                  onClick={() => void activateScheme(currentScheme.id)}
                >
                  {t('scheme.useBtn')}
                </button>
              )}
              {!isReadonly && !isCreating && currentScheme && (
                <button
                  type="button"
                  className={styles.settingsListRemove}
                  disabled={busy}
                  onClick={() => void deleteScheme(currentScheme.id)}
                >
                  {t('overlay.remove')}
                </button>
              )}
            </div>
          </div>

          {/* 双栏拖拽组合器 / Two-column drag composer */}
          <div className={styles.schemeComposer}>
            {/* 左栏：可用在线地图服务 / Left column: available online map services */}
            <div className={styles.schemeCol}>
              <div className={styles.schemeColHead}>
                <span>{t('scheme.availableTitle')}</span>
                <span className={styles.schemeColCount}>{catalogSorted.length}</span>
              </div>
              <div className={styles.schemeList}>
                {catalogSorted.map((svc) => {
                  const inScheme = draftIds.includes(svc.id)
                  const full = draftIds.length >= MAX_SCHEME_SERVICES
                  const disabled = isReadonly || inScheme || full
                  return (
                    <div
                      key={svc.id}
                      className={`${styles.schemeItem}${disabled ? ` ${styles.schemeItemDisabled}` : ''}`}
                      draggable={!disabled}
                      onDragStart={(e) => {
                        if (disabled) {
                          e.preventDefault()
                          return
                        }
                        e.dataTransfer.effectAllowed = 'copy'
                        e.dataTransfer.setData('text/plain', svc.id)
                        setDragPayload({ from: 'catalog', serviceId: svc.id })
                      }}
                      onDragEnd={() => {
                        setDragPayload(null)
                        setDropOverIdx(null)
                      }}
                    >
                      <div className={styles.schemeItemMain}>
                        <span className={styles.schemeItemName} title={svc.name}>{svc.name}</span>
                        <span className={styles.schemeItemTags}>
                          {providerLabel(svc.provider)} · {svc.category === '影像' ? t('basemap.groupImagery') : t('basemap.groupVector')}
                        </span>
                      </div>
                      {!isReadonly && (
                        <button
                          type="button"
                          className={styles.resMiniBtn}
                          disabled={disabled}
                          onClick={() => addServiceToDraft(svc.id)}
                          title={inScheme ? t('scheme.addedTag') : t('scheme.addTip')}
                        >
                          {inScheme ? '✓' : '+'}
                        </button>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>

            {/* 右栏：方案内地图服务（支持从左拖入与内部拖动排序） / Right column: services in the scheme (supports dragging in from the left and internal reordering) */}
            <div
              className={styles.schemeCol}
              onDragOver={(e) => {
                if (isReadonly || !dragPayload) return
                e.preventDefault()
                e.dataTransfer.dropEffect = dragPayload.from === 'catalog' ? 'copy' : 'move'
              }}
              onDrop={(e) => {
                if (isReadonly || !dragPayload) return
                e.preventDefault()
                if (dragPayload.from === 'catalog') {
                  addServiceToDraft(dragPayload.serviceId)
                }
                setDragPayload(null)
                setDropOverIdx(null)
              }}
            >
              <div className={styles.schemeColHead}>
                <span>{t('scheme.selectedTitle')}</span>
                <span className={styles.schemeColCount}>
                  {draftIds.length} / {MAX_SCHEME_SERVICES}
                </span>
              </div>
              <div className={styles.schemeList}>
                {draftIds.length === 0 && (
                  <div className={styles.schemeEmptyDrop}>{t('scheme.dropHint')}</div>
                )}
                {draftIds.map((sid, idx) => {
                  const svc = catalogById.get(sid)
                  return (
                    <div
                      key={sid}
                      className={`${styles.schemeItem}${dropOverIdx === idx ? ` ${styles.schemeItemDropTarget}` : ''}`}
                      draggable={!isReadonly}
                      onDragStart={(e) => {
                        if (isReadonly) {
                          e.preventDefault()
                          return
                        }
                        e.dataTransfer.effectAllowed = 'move'
                        e.dataTransfer.setData('text/plain', sid)
                        setDragPayload({ from: 'scheme', serviceId: sid, fromIndex: idx })
                      }}
                      onDragOver={(e) => {
                        if (isReadonly || !dragPayload) return
                        e.preventDefault()
                        e.stopPropagation()
                        if (dropOverIdx !== idx) setDropOverIdx(idx)
                      }}
                      onDragLeave={() => {
                        if (dropOverIdx === idx) setDropOverIdx(null)
                      }}
                      onDrop={(e) => {
                        if (isReadonly || !dragPayload) return
                        e.preventDefault()
                        e.stopPropagation()
                        if (dragPayload.from === 'catalog') {
                          addServiceToDraft(dragPayload.serviceId, idx)
                        } else if (dragPayload.from === 'scheme' && dragPayload.fromIndex !== undefined) {
                          moveServiceInDraft(dragPayload.fromIndex, idx)
                        }
                        setDragPayload(null)
                        setDropOverIdx(null)
                      }}
                      onDragEnd={() => {
                        setDragPayload(null)
                        setDropOverIdx(null)
                      }}
                    >
                      {!isReadonly && <span className={styles.schemeGrip} aria-hidden="true">⋮⋮</span>}
                      <div className={styles.schemeItemMain}>
                        <span className={styles.schemeItemName}>
                          {svc?.name ?? sid}
                          {idx === 0 && <span className={styles.schemeDefaultPill}>{t('scheme.firstDefault')}</span>}
                        </span>
                        {svc && (
                          <span className={styles.schemeItemTags}>
                            {providerLabel(svc.provider)} · {svc.category === '影像' ? t('basemap.groupImagery') : t('basemap.groupVector')}
                          </span>
                        )}
                      </div>
                      {!isReadonly && (
                        <div className={styles.resServiceOps}>
                          <button
                            type="button"
                            className={styles.resMiniBtn}
                            disabled={idx === 0}
                            onClick={() => moveServiceInDraft(idx, idx - 1)}
                            title={t('scheme.moveUp')}
                          >
                            ↑
                          </button>
                          <button
                            type="button"
                            className={styles.resMiniBtn}
                            disabled={idx === draftIds.length - 1}
                            onClick={() => moveServiceInDraft(idx, idx + 1)}
                            title={t('scheme.moveDown')}
                          >
                            ↓
                          </button>
                          <button
                            type="button"
                            className={styles.settingsListRemove}
                            onClick={() => removeServiceFromDraft(sid)}
                            title={t('overlay.remove')}
                          >
                            ×
                          </button>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          </div>

          <p className={styles.settingsHint}>{t('scheme.applyHint')}</p>

          {error && <p className={styles.settingsFailed}>{error}</p>}
          {notice && !error && <p className={styles.resStatusOk}>{notice}</p>}

          {!isReadonly && (
            <div className={styles.settingsFooter}>
              {isCreating && (
                <button
                  type="button"
                  className={styles.settingsDiscard}
                  disabled={busy}
                  onClick={() => {
                    setIsCreating(false)
                    setError('')
                    setNotice('')
                  }}
                >
                  {t('project.cancelBtn')}
                </button>
              )}
              <button
                type="button"
                className={styles.settingsDiscard}
                disabled={busy || !draftName.trim() || draftIds.length < MIN_SCHEME_SERVICES}
                onClick={() => void saveScheme(false)}
              >
                {busy ? t('settings.saving') : t('scheme.saveBtn')}
              </button>
              <button
                type="button"
                className={styles.settingsSave}
                disabled={busy || !draftName.trim() || draftIds.length < MIN_SCHEME_SERVICES}
                onClick={() => void saveScheme(true)}
              >
                {busy ? t('settings.saving') : t('scheme.saveAndUseBtn')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
