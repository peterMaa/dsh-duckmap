/**
 * 左侧三标签目录：图层数据 / 外部表格 / 内存数据库，含统一右键/⋯菜单。
 * Left 3-tab catalog: layers / external mounts / memory DB with unified context menu.
 */
import type { JSX, MouseEvent as ReactMouseEvent } from 'react'
import { useState } from 'react'
import type {
  CatalogAttachedDatabase,
  CatalogExternalItem,
  CatalogLayerItem,
  CatalogServiceItem,
  MemoryObjectItem,
  SqlServiceKind,
  StudioCatalog,
  StudioT,
} from './types.js'
import { ContextMenu, type ContextMenuItem } from './ContextMenu.js'
import styles from './sql-studio.module.css'

export type CatalogTab = 'layers' | 'external' | 'memory'

export interface CatalogRef {
  kind: 'layer' | 'service' | 'external' | 'memory'
  id?: string
  sqlName: string
  name: string
  spatial: boolean
  wmsOnly?: boolean
  serviceKind?: SqlServiceKind
  rowCount?: number
  columnsCount?: number
}

export interface CatalogPanelProps {
  catalog: StudioCatalog | null
  loading: boolean
  error: string | null
  activeTab: CatalogTab
  onTabChange: (tab: CatalogTab) => void
  selectedSqlName: string | null
  busyIds: Record<string, boolean>
  t: StudioT
  onRefresh: () => void
  onOpenMountDialog: () => void
  onOpenAttachDatabaseDialog: () => void
  onOpenServiceDialog: () => void
  onSaveDatabase: () => void
  onDetachDatabase: (db: CatalogAttachedDatabase) => void
  onRefreshDatabase: (db: CatalogAttachedDatabase) => void
  onGenerateSelect: (ref: CatalogRef) => void
  onProfile: (ref: CatalogRef) => void
  onHighlight: (ref: CatalogRef) => void
  onCopyName: (ref: CatalogRef) => void
  onCopyInfo: (ref: CatalogRef) => void
  onLoadService: (svc: CatalogServiceItem) => void
  onRemoveService: (svc: CatalogServiceItem) => void
  onWmsPoint: (svc: CatalogServiceItem) => void
  onRemoveMount: (mnt: CatalogExternalItem) => void
  onRefreshMount: (mnt: CatalogExternalItem) => void
  onSyncLayer: (layer: CatalogLayerItem) => void
}

const SERVICE_KIND_LABEL: Record<SqlServiceKind, string> = {
  wfs: 'WFS',
  'ogc-api-features': 'OGC API',
  'arcgis-featureserver': 'ArcGIS',
  wms: 'WMS',
}

function statusTagClass(status: string): string {
  if (status === 'ready' || status === 'loaded') return styles.catalogTagOk ?? ''
  if (status === 'pending' || status === 'syncing' || status === 'loading') return styles.catalogTagAccent ?? ''
  if (status === 'error') return styles.catalogTagErr ?? ''
  return ''
}

export function CatalogPanel(props: CatalogPanelProps): JSX.Element {
  const {
    catalog,
    loading,
    error,
    activeTab,
    onTabChange,
    selectedSqlName,
    busyIds,
    t,
    onRefresh,
  } = props
  const [menu, setMenu] = useState<{ x: number; y: number; title: string; items: ContextMenuItem[] } | null>(null)
  const [collapsedDbs, setCollapsedDbs] = useState<Record<string, boolean>>({})

  const layers = catalog?.layers ?? []
  const services = catalog?.services ?? []
  const external = catalog?.external ?? []
  const databases = catalog?.databases ?? []
  const memTables = catalog?.memory.tables ?? []
  const memViews = catalog?.memory.views ?? []

  const openMenu = (e: ReactMouseEvent, ref: CatalogRef, extra?: ContextMenuItem[]): void => {
    e.preventDefault()
    e.stopPropagation()
    const items: ContextMenuItem[] = [
      {
        key: 'select',
        label: t('studio.menuQuery'),
        disabled: Boolean(ref.wmsOnly),
        onClick: () => props.onGenerateSelect(ref),
      },
      {
        key: 'profile',
        label: t('studio.menuProfile'),
        disabled: Boolean(ref.wmsOnly),
        onClick: () => props.onProfile(ref),
      },
      { key: 'copy-name', label: t('studio.menuCopyName'), onClick: () => props.onCopyName(ref) },
      { key: 'copy-info', label: t('studio.menuCopyInfo'), onClick: () => props.onCopyInfo(ref) },
    ]
    if (ref.spatial) {
      items.push({
        key: 'highlight',
        label: t('studio.menuHighlight'),
        disabled: Boolean(ref.wmsOnly),
        onClick: () => props.onHighlight(ref),
      })
    }
    if (extra && extra.length > 0) {
      items.push({ ...extra[0]!, dividerBefore: true }, ...extra.slice(1))
    }
    setMenu({ x: e.clientX, y: e.clientY, title: ref.name || ref.sqlName, items })
  }

  const renderLayer = (layer: CatalogLayerItem): JSX.Element => {
    const ref: CatalogRef = {
      kind: 'layer',
      id: layer.id,
      sqlName: layer.sqlName,
      name: layer.name,
      spatial: layer.spatial,
      rowCount: layer.rowCount ?? layer.featureCount,
      columnsCount: layer.columns.length,
    }
    const busy = Boolean(busyIds[layer.id])
    const statusText =
      layer.status === 'ready'
        ? t('studio.statusReady')
        : layer.status === 'error'
          ? t('studio.statusError')
          : layer.status === 'syncing'
            ? t('studio.statusSyncing')
            : t('studio.statusPending')
    const extra: ContextMenuItem[] = [
      {
        key: 'sync',
        label: t('studio.syncBtn'),
        disabled: busy,
        onClick: () => props.onSyncLayer(layer),
      },
    ]
    return (
      <div
        key={`layer-${layer.id}`}
        className={`${styles.catalogItem} ${selectedSqlName === layer.sqlName ? styles.catalogItemSelected : ''}`}
        onContextMenu={(e) => openMenu(e, ref, extra)}
        onClick={() => props.onGenerateSelect(ref)}
        title={`${layer.name} → ${layer.sqlName}`}
      >
        <div className={styles.catalogItemHead}>
          <span className={styles.catalogItemName}>{layer.name}</span>
          <span className={`${styles.catalogTag} ${statusTagClass(layer.status)}`}>{statusText}</span>
          <button
            type="button"
            className={styles.catalogItemMenuBtn}
            aria-label="menu"
            onClick={(e) => openMenu(e, ref, extra)}
          >
            ⋯
          </button>
        </div>
        <div className={styles.catalogSqlName}>{layer.sqlName}</div>
        <div className={styles.catalogItemMeta}>
          {layer.spatial && <span className={`${styles.catalogTag} ${styles.catalogTagAccent}`}>{t('studio.tagSpatial')}</span>}
          <span className={styles.catalogTag}>{t('studio.tagColumns').replace('{n}', String(layer.columns.length))}</span>
          {(layer.rowCount ?? layer.featureCount) !== undefined && (
            <span className={styles.catalogTag}>{t('studio.tagRows').replace('{n}', String(layer.rowCount ?? layer.featureCount))}</span>
          )}
          {layer.tags.filter((x) => x === 'definition-query' || x === 'dirty' || x === 'syncing').map((x) => (
            <span key={x} className={styles.catalogTag}>
              {x}
            </span>
          ))}
        </div>
        {layer.error && <div className={styles.catalogError}>{layer.error}</div>}
      </div>
    )
  }

  const renderService = (svc: CatalogServiceItem): JSX.Element => {
    const ref: CatalogRef = {
      kind: 'service',
      id: svc.id,
      sqlName: svc.sqlName,
      name: svc.name,
      spatial: svc.spatial,
      wmsOnly: svc.wmsOnly,
      serviceKind: svc.kind,
      rowCount: svc.cache?.rowCount,
      columnsCount: svc.fields.length,
    }
    const busy = Boolean(busyIds[svc.id]) || svc.status === 'loading'
    const stale = Boolean(svc.cache && (svc.cache.stale || svc.cache.staleByViewport))
    const statusText = svc.wmsOnly
      ? t('studio.wmsPointOnly')
      : svc.status === 'loaded'
        ? t('studio.statusLoaded')
        : svc.status === 'loading'
          ? t('studio.statusLoading')
          : svc.status === 'error'
            ? t('studio.statusError')
            : t('studio.statusNotLoaded')
    const extra: ContextMenuItem[] = []
    if (svc.wmsOnly) {
      extra.push({ key: 'wms', label: t('studio.menuWmsPoint'), onClick: () => props.onWmsPoint(svc) })
    } else {
      extra.push({
        key: 'load',
        label: svc.cache ? t('studio.menuLoadReload') : t('studio.menuLoad'),
        disabled: busy,
        onClick: () => props.onLoadService(svc),
      })
    }
    extra.push({
      key: 'remove-svc',
      label: t('studio.menuRemoveService'),
      danger: true,
      onClick: () => props.onRemoveService(svc),
    })
    return (
      <div
        key={`service-${svc.id}`}
        className={`${styles.catalogItem} ${selectedSqlName === svc.sqlName ? styles.catalogItemSelected : ''}`}
        onContextMenu={(e) => openMenu(e, ref, extra)}
        title={`${svc.name}\n${svc.url}`}
      >
        <div className={styles.catalogItemHead}>
          <span className={styles.catalogItemName}>{svc.name}</span>
          <span className={`${styles.catalogTag} ${statusTagClass(svc.wmsOnly ? 'not_loaded' : svc.status)}`}>{statusText}</span>
          <button
            type="button"
            className={styles.catalogItemMenuBtn}
            aria-label="menu"
            onClick={(e) => openMenu(e, ref, extra)}
          >
            ⋯
          </button>
        </div>
        <div className={styles.catalogSqlName}>{svc.sqlName}</div>
        <div className={styles.catalogItemMeta}>
          <span className={`${styles.catalogTag} ${styles.catalogTagAccent}`}>{SERVICE_KIND_LABEL[svc.kind]}</span>
          {!svc.wmsOnly && (
            <span className={styles.catalogTag}>{t('studio.tagColumns').replace('{n}', String(svc.fields.length))}</span>
          )}
          {svc.cache && (
            <span className={`${styles.catalogTag} ${stale ? styles.catalogTagWarn : styles.catalogTagOk}`}>
              {t('studio.cacheRows').replace('{n}', String(svc.cache.rowCount))}
            </span>
          )}
          {svc.cache?.truncated && <span className={`${styles.catalogTag} ${styles.catalogTagWarn}`}>{t('studio.cacheTruncated')}</span>}
          {svc.cache?.stale && <span className={`${styles.catalogTag} ${styles.catalogTagWarn}`}>{t('studio.cacheStale')}</span>}
          {svc.cache?.staleByViewport && (
            <span className={`${styles.catalogTag} ${styles.catalogTagWarn}`}>{t('studio.cacheStaleViewport')}</span>
          )}
        </div>
        {svc.lastError && <div className={styles.catalogError}>{svc.lastError}</div>}
        <div className={styles.catalogItemActions}>
          {svc.wmsOnly ? (
            <button
              type="button"
              className={`${styles.miniBtn} ${styles.miniBtnPrimary}`}
              onClick={(e) => {
                e.stopPropagation()
                props.onWmsPoint(svc)
              }}
            >
              {t('studio.wmsPoint')}
            </button>
          ) : (
            <button
              type="button"
              className={`${styles.miniBtn} ${svc.cache ? '' : styles.miniBtnPrimary}`}
              disabled={busy}
              onClick={(e) => {
                e.stopPropagation()
                props.onLoadService(svc)
              }}
            >
              {busy ? t('studio.statusLoading') : svc.cache ? t('studio.reloadBtn') : t('studio.loadBtn')}
            </button>
          )}
        </div>
      </div>
    )
  }

  const renderExternal = (mnt: CatalogExternalItem): JSX.Element => {
    const ref: CatalogRef = {
      kind: 'external',
      id: mnt.id,
      sqlName: mnt.sqlName,
      name: mnt.name,
      spatial: mnt.spatial,
      rowCount: mnt.rowCount,
      columnsCount: mnt.columns.length,
    }
    const busy = Boolean(busyIds[mnt.id])
    const extra: ContextMenuItem[] = [
      { key: 'refresh-mount', label: t('studio.menuRefresh'), disabled: busy, onClick: () => props.onRefreshMount(mnt) },
      { key: 'remove-mount', label: t('studio.menuRemove'), danger: true, onClick: () => props.onRemoveMount(mnt) },
    ]
    return (
      <div
        key={`ext-${mnt.id}`}
        className={`${styles.catalogItem} ${selectedSqlName === mnt.sqlName ? styles.catalogItemSelected : ''}`}
        onContextMenu={(e) => openMenu(e, ref, extra)}
        onClick={() => props.onGenerateSelect(ref)}
        title={`${mnt.filePath}${mnt.sheet ? ` · ${mnt.sheet}` : ''}`}
      >
        <div className={styles.catalogItemHead}>
          <span className={styles.catalogItemName}>{mnt.name}</span>
          <span className={`${styles.catalogTag} ${mnt.status === 'error' ? styles.catalogTagErr : styles.catalogTagOk}`}>
            {mnt.fileKind}
          </span>
          <button
            type="button"
            className={styles.catalogItemMenuBtn}
            aria-label="menu"
            onClick={(e) => openMenu(e, ref, extra)}
          >
            ⋯
          </button>
        </div>
        <div className={styles.catalogSqlName}>{mnt.sqlName}</div>
        <div className={styles.catalogItemMeta}>
          {mnt.spatial && <span className={`${styles.catalogTag} ${styles.catalogTagAccent}`}>{t('studio.tagSpatial')}</span>}
          <span className={styles.catalogTag}>{t('studio.tagColumns').replace('{n}', String(mnt.columns.length))}</span>
          {mnt.rowCount !== undefined && (
            <span className={styles.catalogTag}>{t('studio.tagRows').replace('{n}', String(mnt.rowCount))}</span>
          )}
          {mnt.sheet && <span className={styles.catalogTag}>{mnt.sheet}</span>}
        </div>
        {mnt.error && <div className={styles.catalogError}>{mnt.error}</div>}
      </div>
    )
  }

  const renderDatabase = (db: CatalogAttachedDatabase): JSX.Element => {
    const busy = Boolean(busyIds[db.id])
    const collapsed = Boolean(collapsedDbs[db.id])
    const dbRef: CatalogRef = {
      kind: 'external',
      id: db.id,
      sqlName: db.alias,
      name: db.alias,
      spatial: false,
      columnsCount: 0,
    }
    const openDbMenu = (e: ReactMouseEvent): void => {
      e.preventDefault()
      e.stopPropagation()
      setMenu({
        x: e.clientX,
        y: e.clientY,
        title: db.alias,
        items: [
          { key: 'copy-alias', label: t('studio.menuCopyName'), onClick: () => props.onCopyName(dbRef) },
          {
            key: 'refresh-db',
            label: t('studio.refresh'),
            disabled: busy || db.status !== 'ready',
            onClick: () => props.onRefreshDatabase(db),
          },
          { key: 'detach-db', label: t('studio.databaseDetach'), danger: true, onClick: () => props.onDetachDatabase(db) },
        ],
      })
    }
    return (
      <div
        key={`db-${db.id}`}
        className={`${styles.catalogDbItem} ${selectedSqlName === db.alias ? styles.catalogItemSelected : ''}`}
        data-attached-database={db.alias}
        title={`${db.alias}
${db.filePath}`}
      >
        <div className={styles.catalogDbHead}>
          <button
            type="button"
            className={styles.catalogDbToggle}
            aria-label={collapsed ? 'expand' : 'collapse'}
            onClick={(e) => {
              e.stopPropagation()
              setCollapsedDbs((prev) => ({ ...prev, [db.id]: !prev[db.id] }))
            }}
          >
            {collapsed ? '▸' : '▾'}
          </button>
          <span className={styles.catalogDbAlias}>{db.alias}</span>
          <span className={`${styles.catalogTag} ${db.status === 'error' ? styles.catalogTagErr : styles.catalogTagOk}`}>
            {db.kind === 'sqlite' ? 'SQLITE' : 'DUCKDB'}
          </span>
          <span className={styles.catalogTag}>{t('studio.readOnly')}</span>
          <button
            type="button"
            className={styles.catalogItemMenuBtn}
            aria-label="menu"
            onClick={openDbMenu}
          >
            ⋯
          </button>
        </div>
        <div className={styles.catalogDbPath} title={db.filePath}>{db.filePath}</div>
        {db.error && <div className={styles.catalogError}>{db.error}</div>}
        {!collapsed && db.tables.length > 0 && (
          <div className={styles.catalogDbTables}>
            {db.tables.map((tb) => {
              const tblRef: CatalogRef = {
                kind: 'external',
                id: `${db.id}:${tb.sqlName}`,
                sqlName: tb.sqlName,
                name: tb.name,
                spatial: tb.spatial,
                columnsCount: tb.columns.length,
              }
              return (
                <button
                  key={`${db.id}:${tb.schema}.${tb.name}`}
                  type="button"
                  className={styles.catalogDbTableRow}
                  title={tb.sqlName}
                  data-attached-table={tb.sqlName}
                  onClick={() => props.onGenerateSelect(tblRef)}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    e.stopPropagation()
                    setMenu({
                      x: e.clientX,
                      y: e.clientY,
                      title: tb.sqlName,
                      items: [
                        { key: 'select', label: t('studio.menuQuery'), onClick: () => props.onGenerateSelect(tblRef) },
                        { key: 'copy-name', label: t('studio.menuCopyName'), onClick: () => props.onCopyName(tblRef) },
                      ],
                    })
                  }}
                >
                  <span className={styles.catalogDbTableName}>{tb.name}</span>
                  {tb.spatial && <span className={`${styles.catalogTag} ${styles.catalogTagAccent}`}>{t('studio.tagSpatial')}</span>}
                  {tb.columns.length > 0 && (
                    <span className={styles.catalogTag}>{t('studio.tagColumns').replace('{n}', String(tb.columns.length))}</span>
                  )}
                </button>
              )
            })}
          </div>
        )}
      </div>
    )
  }

  const renderMemory = (obj: MemoryObjectItem): JSX.Element => {
    const ref: CatalogRef = {
      kind: 'memory',
      sqlName: obj.name,
      name: obj.name,
      spatial: Boolean(obj.spatial),
      columnsCount: obj.columnCount,
      rowCount: obj.estimatedRows,
    }
    return (
      <div
        key={`mem-${obj.kind}-${obj.name}`}
        className={`${styles.catalogItem} ${selectedSqlName === obj.name ? styles.catalogItemSelected : ''}`}
        onContextMenu={(e) => openMenu(e, ref)}
        onClick={() => props.onGenerateSelect(ref)}
        title={obj.name}
      >
        <div className={styles.catalogItemHead}>
          <span className={styles.catalogItemName}>{obj.name}</span>
          <span className={styles.catalogTag}>{obj.kind === 'view' ? 'VIEW' : 'TABLE'}</span>
          <button
            type="button"
            className={styles.catalogItemMenuBtn}
            aria-label="menu"
            onClick={(e) => openMenu(e, ref)}
          >
            ⋯
          </button>
        </div>
        <div className={styles.catalogItemMeta}>
          {obj.spatial && <span className={`${styles.catalogTag} ${styles.catalogTagAccent}`}>{t('studio.tagSpatial')}</span>}
          {obj.columnCount !== undefined && (
            <span className={styles.catalogTag}>{t('studio.tagColumns').replace('{n}', String(obj.columnCount))}</span>
          )}
          {obj.estimatedRows !== undefined && (
            <span className={styles.catalogTag}>{t('studio.tagRows').replace('{n}', String(obj.estimatedRows))}</span>
          )}
          {obj.temp && <span className={styles.catalogTag}>TEMP</span>}
        </div>
      </div>
    )
  }

  return (
    <div className={styles.catalogueWrap} data-studio-catalog="">
      <div className={styles.catalogTabs} role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'layers'}
          className={`${styles.catalogTab} ${activeTab === 'layers' ? styles.catalogTabActive : ''}`}
          onClick={() => onTabChange('layers')}
        >
          {t('studio.tabLayers')} ({layers.length + services.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'external'}
          className={`${styles.catalogTab} ${activeTab === 'external' ? styles.catalogTabActive : ''}`}
          onClick={() => onTabChange('external')}
        >
          {t('studio.tabExternal')} ({external.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'memory'}
          className={`${styles.catalogTab} ${activeTab === 'memory' ? styles.catalogTabActive : ''}`}
          onClick={() => onTabChange('memory')}
        >
          {t('studio.tabMemory')} ({memTables.length + memViews.length})
        </button>
      </div>
      <div className={styles.catalogToolbar}>
        <button type="button" className={styles.catalogActionBtn} onClick={onRefresh} disabled={loading}>
          {loading ? t('studio.loading') : t('studio.refresh')}
        </button>
        {activeTab === 'external' && (
          <>
            <button type="button" className={styles.catalogActionBtn} onClick={props.onOpenMountDialog}>
              ＋ {t('studio.addFile')}
            </button>
            <button type="button" className={styles.catalogActionBtn} onClick={props.onOpenAttachDatabaseDialog} data-open-attach-database="">
              ＋ {t('studio.attachDatabase')}
            </button>
          </>
        )}
        {activeTab === 'memory' && (
          <button type="button" className={styles.catalogActionBtn} onClick={props.onSaveDatabase} data-open-save-database="">
            {t('studio.saveDatabase')}
          </button>
        )}
        {activeTab === 'layers' && (
          <button type="button" className={styles.catalogActionBtn} onClick={props.onOpenServiceDialog}>
            ＋ {t('studio.loadService')}
          </button>
        )}
      </div>
      {error && <div className={styles.catalogError} style={{ padding: '4px 8px' }}>{error}</div>}
      <div className={styles.catalogList}>
        {activeTab === 'layers' && (
          <>
            {layers.length === 0 && services.length === 0 && !loading && (
              <div className={styles.catalogEmpty}>{t('studio.catalogEmptyLayers')}</div>
            )}
            {layers.map(renderLayer)}
            {services.length > 0 && (
              <div className={styles.catalogGroupTitle}>
                <span>{t('studio.onlineServicesGroup')}</span>
              </div>
            )}
            {services.map(renderService)}
          </>
        )}
        {activeTab === 'external' && (
          <>
            {databases.length > 0 && (
              <div className={styles.catalogGroupTitle}>
                <span>{t('studio.attachedDatabases')} ({databases.length})</span>
              </div>
            )}
            {databases.map(renderDatabase)}
            {external.length === 0 && databases.length === 0 && !loading && (
              <div className={styles.catalogEmpty}>{t('studio.catalogEmptyExternal')}</div>
            )}
            {external.map(renderExternal)}
          </>
        )}
        {activeTab === 'memory' && (
          <>
            {memTables.length + memViews.length === 0 && !loading && (
              <div className={styles.catalogEmpty}>
                {t('studio.catalogEmptyMemory').replace('{n}', String(catalog?.memory.stats.internalCount ?? 0))}
              </div>
            )}
            {memTables.length > 0 && (
              <div className={styles.catalogGroupTitle}>
                <span>{t('studio.memTables')} ({memTables.length})</span>
              </div>
            )}
            {memTables.map(renderMemory)}
            {memViews.length > 0 && (
              <div className={styles.catalogGroupTitle}>
                <span>{t('studio.memViews')} ({memViews.length})</span>
              </div>
            )}
            {memViews.map(renderMemory)}
          </>
        )}
      </div>
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} title={menu.title} items={menu.items} onClose={() => setMenu(null)} />
      )}
    </div>
  )
}
