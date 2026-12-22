import type { JSX } from 'react'
import { useState } from 'react'
import { BASE_MAPS, needsCartoKey, needsTiandituKey, type BaseMapDef } from '../basemaps.js'
import type { WebgisT } from './webgis-i18n.js'
import styles from './webgis.module.css'

/**
 * 左下角底图切换器：按钮显示当前底图，点击弹出当前生效方案的底图清单。
 * - 默认方案（schemeId === 'default'）：按「矢量 / 影像」分组展示；
 * - 用户自定义方案：严格按用户在方案中拖拽编排的顺序展示，并附带「矢量 / 影像」标签；
 * - 若当前底图来自 .rgis 工程且不在当前方案内，临时置底展示以免丢失当前项指示。
 *
 * Bottom-left basemap switcher: the button shows the current basemap and opens the basemap list of the active scheme.
 * - Default scheme (schemeId === 'default'): grouped into "Vector / Imagery";
 * - Custom schemes: shown strictly in the order the user arranged them, with a "Vector / Imagery" tag;
 * - If the current basemap came from a .rgis project and is not in the active scheme, it is appended at the end
 *   so the current selection indicator is never lost.
 */
export function BasemapSwitcher({
  baseMap,
  maps,
  schemeId = 'default',
  onSwitch,
  tiandituKey = '',
  cartoKey = '',
  tiandituServices,
  defaultCustom = false,
  t,
}: {
  baseMap: BaseMapDef
  /** 当前生效方案解析出的底图列表（缺省回退 BASE_MAPS）。 / Basemap list resolved from the active scheme (falls back to BASE_MAPS). */
  maps?: BaseMapDef[]
  schemeId?: string
  onSwitch: (def: BaseMapDef) => void
  /** 默认项（default）的瓦片被配置成非高德地址时，显示「自定义底图」。 / Show "Custom basemap" when the default item's tiles are configured to a non-Amap URL. */
  defaultCustom?: boolean
  /** 天地图密钥（/webgis/state 下发）；空串 = 未配置。 / Tianditu key (delivered by /webgis/state); empty string = not configured. */
  tiandituKey?: string
  /** CartoDB API Key（/webgis/state 下发）；空串 = 未配置。 / CartoDB API Key (delivered by /webgis/state); empty string = not configured. */
  cartoKey?: string
  /** 设置页选择启用的天地图服务；默认都启用，兼容尚未下发该字段的旧 host。 / Tianditu services enabled in settings; both default to enabled for older hosts that do not send this field. */
  tiandituServices?: { vector: boolean; imagery: boolean }
  t: WebgisT
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const groups = ['矢量', '影像'] as const
  const enabledVector = tiandituServices?.vector ?? true
  const enabledImagery = tiandituServices?.imagery ?? true

  const sourceMaps = maps && maps.length > 0 ? maps : BASE_MAPS
  const displayMaps = sourceMaps.some((d) => d.id === baseMap.id)
    ? sourceMaps
    : [...sourceMaps, baseMap]

  const groupLabel = (g: string): string => (g === '矢量' ? t('basemap.groupVector') : t('basemap.groupImagery'))

  const baseName = (d: BaseMapDef): string => (
    d.id === 'default' ? (defaultCustom ? t('basemap.customDefault') : t('basemap.default'))
      : d.id === 'amap-img' ? t('basemap.amapImg')
        : d.id === 'esri-imagery' ? t('basemap.esriImagery')
          : d.id === 'tianditu-vec' ? t('basemap.tiandituVec')
            : d.id === 'tianditu-img' ? t('basemap.tiandituImg')
              : d.id === 'openfreemap-liberty' ? t('basemap.osmLiberty')
                : d.name
  )

  const serviceEnabled = (d: BaseMapDef): boolean => (
    d.id !== 'tianditu-vec' || enabledVector
  ) && (d.id !== 'tianditu-img' || enabledImagery)

  const isCustomScheme = schemeId !== 'default'

  const renderItem = (d: BaseMapDef, showTag = false): JSX.Element => {
    const needTdt = needsTiandituKey(d) && !tiandituKey
    const needCarto = needsCartoKey(d) && !cartoKey
    const locked = needTdt || needCarto
    return (
      <button
        key={d.id}
        type="button"
        className={`${styles.baseSwitcherItem}${d.id === baseMap.id ? ` ${styles.baseSwitcherItemActive}` : ''}`}
        disabled={locked}
        title={locked ? (needTdt ? t('basemap.needTiandituKey') : t('basemap.needCartoKey')) : undefined}
        onClick={() => {
          if (locked) return
          onSwitch(d)
          setOpen(false)
        }}
      >
        <span>{baseName(d)}{locked ? ' 🔒' : ''}</span>
        {showTag && (
          <span className={styles.baseSwitcherTag}>
            {groupLabel(d.category)}
          </span>
        )}
      </button>
    )
  }

  return (
    <div className={styles.baseSwitcher}>
      <button
        type="button"
        className={styles.baseSwitcherBtn}
        onClick={() => setOpen(!open)}
        title={t('basemap.switchTitle')}
      >
        {baseName(baseMap)}
      </button>
      {open && (
        <div className={styles.baseSwitcherPanel}>
          {isCustomScheme ? (
            displayMaps.filter(serviceEnabled).map((d) => renderItem(d, true))
          ) : (
            groups.map((g) => {
              const items = displayMaps.filter((d) => d.category === g && serviceEnabled(d))
              if (items.length === 0) return null
              return (
                <div key={g}>
                  <div className={styles.baseSwitcherGroupLabel}>{groupLabel(g)}</div>
                  {items.map((d) => renderItem(d, false))}
                </div>
              )
            })
          )}
        </div>
      )}
    </div>
  )
}
