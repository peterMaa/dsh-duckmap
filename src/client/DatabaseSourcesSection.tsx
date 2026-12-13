import type { JSX } from 'react'
import { useCallback, useEffect, useState } from 'react'
import { IconChevronDownOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import type { DbDataSourceView, DbSourceType } from '../datasources.js'
import type { WebgisT } from './webgis-i18n.js'
import styles from './webgis.module.css'

interface FormDraft {
  id?: string
  type: DbSourceType
  name: string
  host: string
  port: string
  database: string
  user: string
  password: string
  passwordSet: boolean
  filePath: string
  askFrom: string
  autoClusterFrom: string
  maxLoad: string
}

const EMPTY_DRAFT: FormDraft = {
  type: 'postgresql',
  name: '',
  host: 'localhost',
  port: '5432',
  database: '',
  user: 'postgres',
  password: '',
  passwordSet: false,
  filePath: '',
  askFrom: '50000',
  autoClusterFrom: '100000',
  maxLoad: '200000',
}

function draftConnSignature(d: FormDraft): string {
  if (d.type === 'duckdb') return `duckdb|${d.filePath.trim()}`
  return `pg|${d.id ?? ''}|${d.host.trim()}|${d.port.trim()}|${d.database.trim()}|${d.user.trim()}|${d.password}`
}

/**
 * 插件设置 → 「数据库源」子区：
 * 参考在线地图服务交互：先选数据库类型（PostgreSQL / DuckDB 文件）→ 填写配置 → 测试连接通过后才允许保存。
 *
 * Plugin settings → "Database Sources" subsection:
 * Mirrors the online map service interaction: choose a database type (PostgreSQL / DuckDB file) → fill in the config → saving is allowed only after a successful connection test.
 */
export function DatabaseSourcesSection({ t }: { t: WebgisT }): JSX.Element {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(true)
  const [sources, setSources] = useState<DbDataSourceView[]>([])
  const [formOpen, setFormOpen] = useState(false)
  const [draft, setDraft] = useState<FormDraft>(EMPTY_DRAFT)
  const [showAdvanced, setShowAdvanced] = useState(false)

  const [testing, setTesting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [testedSig, setTestedSig] = useState<string | null>(null)
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const loadList = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const res = await fetch('/webgis/datasources', { cache: 'no-store' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const body = (await res.json()) as { sources?: DbDataSourceView[] }
      setSources(Array.isArray(body.sources) ? body.sources : [])
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadList()
  }, [loadList])

  const currentSig = draftConnSignature(draft)
  const canSave = testedSig !== null && testedSig === currentSig && !testing && !saving

  const startNew = (): void => {
    setDraft(EMPTY_DRAFT)
    setFormOpen(true)
    setShowAdvanced(false)
    setTestedSig(null)
    setTestMsg(null)
    setError('')
    setNotice('')
  }

  const startEdit = (src: DbDataSourceView): void => {
    setDraft({
      id: src.id,
      type: src.type,
      name: src.name,
      host: src.host ?? 'localhost',
      port: String(src.port ?? 5432),
      database: src.database ?? '',
      user: src.user ?? '',
      password: '',
      passwordSet: Boolean(src.passwordSet),
      filePath: src.filePath ?? '',
      askFrom: String(src.cluster.askFrom),
      autoClusterFrom: String(src.cluster.autoClusterFrom),
      maxLoad: String(src.cluster.maxLoad),
    })
    setFormOpen(true)
    setShowAdvanced(false)
    setTestedSig(null)
    setTestMsg(null)
    setError('')
    setNotice('')
  }

  const buildPayload = (): Record<string, unknown> => ({
    ...(draft.id ? { id: draft.id } : {}),
    type: draft.type,
    name: draft.name.trim(),
    ...(draft.type === 'postgresql'
      ? {
          host: draft.host.trim(),
          port: Number(draft.port) || 5432,
          database: draft.database.trim(),
          user: draft.user.trim(),
          ...(draft.password ? { password: draft.password } : {}),
        }
      : {
          filePath: draft.filePath.trim(),
        }),
    cluster: {
      askFrom: Number(draft.askFrom) || 50000,
      autoClusterFrom: Number(draft.autoClusterFrom) || 100000,
      maxLoad: Number(draft.maxLoad) || 200000,
    },
  })

  const runTest = async (): Promise<void> => {
    setTesting(true)
    setError('')
    setNotice('')
    setTestMsg(null)
    setTestedSig(null)
    const sigAtStart = currentSig
    try {
      const res = await fetch('/webgis/datasources/test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(buildPayload()),
      })
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string }
      const ok = Boolean(res.ok && body.ok)
      setTestMsg({ ok, text: body.message ?? `HTTP ${res.status}` })
      if (ok) setTestedSig(sigAtStart)
    } catch (err) {
      setTestMsg({ ok: false, text: err instanceof Error ? err.message : String(err) })
    } finally {
      setTesting(false)
    }
  }

  const save = async (): Promise<void> => {
    if (!canSave) return
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const res = await fetch('/webgis/datasources', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...buildPayload(), setDefault: sources.length === 0 }),
      })
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; sources?: DbDataSourceView[]; message?: string }
      if (!res.ok || body.ok === false) throw new Error(body.message ?? `HTTP ${res.status}`)
      if (Array.isArray(body.sources)) setSources(body.sources)
      setFormOpen(false)
      setTestedSig(null)
      setTestMsg(null)
      setNotice(t('settings.saved'))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const remove = async (id: string): Promise<void> => {
    setError('')
    setNotice('')
    try {
      const res = await fetch('/webgis/datasources/remove', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id }),
      })
      const body = (await res.json().catch(() => ({}))) as { sources?: DbDataSourceView[]; message?: string }
      if (!res.ok) throw new Error(body.message ?? `HTTP ${res.status}`)
      if (Array.isArray(body.sources)) setSources(body.sources)
      if (draft.id === id) setFormOpen(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const setDefault = async (id: string): Promise<void> => {
    setError('')
    setNotice('')
    try {
      const res = await fetch('/webgis/datasources/default', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id }),
      })
      const body = (await res.json().catch(() => ({}))) as { sources?: DbDataSourceView[]; message?: string }
      if (!res.ok) throw new Error(body.message ?? `HTTP ${res.status}`)
      if (Array.isArray(body.sources)) setSources(body.sources)
      setNotice(t('dbsource.defaultUpdated'))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <div className={styles.settingsSubsection}>
      <button
        type="button"
        className={styles.settingsHeader}
        aria-expanded={open}
        aria-label={`${open ? t('settings.collapse') : t('settings.expand')}: ${t('postgis.cardName')}`}
        onClick={() => setOpen(!open)}
      >
        <span className={styles.settingsHeadText}>
          <span className={styles.settingsName}>{t('postgis.cardName')}</span>
          <span className={styles.settingsDesc}>{t('postgis.cardDesc')}</span>
        </span>
        <IconChevronDownOutlineMedium
          className={open ? `${styles.settingsChevron} ${styles.settingsChevronOpen}` : styles.settingsChevron}
        />
      </button>

      {open && (
        <div className={styles.settingsBody}>
          <div className={styles.schemeToolbar}>
            <span className={styles.resSubLabel} style={{ marginBottom: 0, flex: 1 }}>
              {t('dbsource.savedList')} ({sources.length})
            </span>
            <button type="button" className={styles.resMiniBtn} disabled={loading} onClick={startNew}>
              + {t('dbsource.addBtn')}
            </button>
          </div>

          {sources.length === 0 ? (
            <p className={styles.settingsHint}>{t('dbsource.empty')}</p>
          ) : (
            <div className={styles.resServiceList}>
              {sources.map((src) => (
                <div key={src.id} className={styles.resServiceRow}>
                  <div className={styles.resServiceMeta}>
                    <span className={styles.resServiceName} title={src.summary}>{src.name}</span>
                    <span className={styles.settingsListRowKind}>
                      {src.type === 'duckdb' ? 'DuckDB' : 'PostgreSQL'}
                    </span>
                    {src.isDefault && (
                      <span className={styles.schemeDefaultPill}>{t('dbsource.defaultTag')}</span>
                    )}
                    <span className={styles.schemeItemTags} title={src.summary}>{src.summary}</span>
                  </div>
                  <div className={styles.resServiceOps}>
                    {!src.isDefault && (
                      <button
                        type="button"
                        className={styles.resMiniBtn}
                        onClick={() => void setDefault(src.id)}
                      >
                        {t('dbsource.setDefaultBtn')}
                      </button>
                    )}
                    <button
                      type="button"
                      className={styles.resMiniBtn}
                      onClick={() => startEdit(src)}
                    >
                      {t('onlineSvc.editBtn')}
                    </button>
                    <button
                      type="button"
                      className={styles.settingsListRemove}
                      onClick={() => void remove(src.id)}
                    >
                      {t('overlay.remove')}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {formOpen && (
            <div className={styles.resFormBox}>
              <div className={styles.resSubLabel}>
                {draft.id ? t('dbsource.editTitle') : t('dbsource.newTitle')}
              </div>

              <div className={styles.resGrid2}>
                <label className={styles.settingsField}>
                  <span className={styles.settingsFieldLabel}>{t('dbsource.typeLabel')}</span>
                  <select
                    className={styles.settingsFieldInput}
                    value={draft.type}
                    disabled={Boolean(draft.id)}
                    onChange={(e) => {
                      setDraft({ ...draft, type: e.target.value as DbSourceType })
                      setTestedSig(null)
                      setTestMsg(null)
                    }}
                  >
                    <option value="postgresql">PostgreSQL / PostGIS</option>
                    <option value="duckdb">{t('dbsource.typeDuckdb')}</option>
                  </select>
                </label>
                <label className={styles.settingsField}>
                  <span className={styles.settingsFieldLabel}>{t('dbsource.nameLabel')}</span>
                  <input
                    className={styles.settingsFieldInput}
                    type="text"
                    value={draft.name}
                    placeholder={t('dbsource.namePh')}
                    onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  />
                </label>
              </div>

              {draft.type === 'postgresql' ? (
                <>
                  <div className={styles.resGrid2}>
                    <label className={styles.settingsField}>
                      <span className={styles.settingsFieldLabel}>Host</span>
                      <input
                        className={styles.settingsFieldInput}
                        type="text"
                        value={draft.host}
                        placeholder={t('postgis.pgHostPh')}
                        onChange={(e) => setDraft({ ...draft, host: e.target.value })}
                      />
                    </label>
                    <label className={styles.settingsField}>
                      <span className={styles.settingsFieldLabel}>Port</span>
                      <input
                        className={styles.settingsFieldInput}
                        type="number"
                        value={draft.port}
                        placeholder="5432"
                        onChange={(e) => setDraft({ ...draft, port: e.target.value })}
                      />
                    </label>
                  </div>
                  <div className={styles.resGrid2}>
                    <label className={styles.settingsField}>
                      <span className={styles.settingsFieldLabel}>Database</span>
                      <input
                        className={styles.settingsFieldInput}
                        type="text"
                        value={draft.database}
                        placeholder={t('postgis.pgDbPh')}
                        onChange={(e) => setDraft({ ...draft, database: e.target.value })}
                      />
                    </label>
                    <label className={styles.settingsField}>
                      <span className={styles.settingsFieldLabel}>User</span>
                      <input
                        className={styles.settingsFieldInput}
                        type="text"
                        value={draft.user}
                        placeholder={t('postgis.pgUserPh')}
                        onChange={(e) => setDraft({ ...draft, user: e.target.value })}
                      />
                    </label>
                  </div>
                  <label className={styles.settingsField}>
                    <span className={styles.settingsFieldLabel}>Password</span>
                    <input
                      className={styles.settingsFieldInput}
                      type="password"
                      value={draft.password}
                      placeholder={draft.passwordSet ? t('postgis.pgPwdPhSet') : t('postgis.pgPwdPhEmpty')}
                      autoComplete="new-password"
                      onChange={(e) => setDraft({ ...draft, password: e.target.value })}
                    />
                  </label>
                </>
              ) : (
                <label className={styles.settingsField}>
                  <span className={styles.settingsFieldLabel}>{t('dbsource.duckdbPathLabel')}</span>
                  <input
                    className={styles.settingsFieldInput}
                    type="text"
                    value={draft.filePath}
                    placeholder="/path/to/spatial.duckdb"
                    spellCheck={false}
                    onChange={(e) => setDraft({ ...draft, filePath: e.target.value })}
                  />
                  <span className={styles.settingsHint}>{t('dbsource.duckdbHint')}</span>
                </label>
              )}

              <button
                type="button"
                className={styles.resMiniBtn}
                style={{ alignSelf: 'flex-start' }}
                onClick={() => setShowAdvanced((v) => !v)}
              >
                {showAdvanced ? '▾ ' : '▸ '}{t('dbsource.thresholdsToggle')}
              </button>
              {showAdvanced && (
                <div className={styles.resGrid3}>
                  <label className={styles.settingsField}>
                    <span className={styles.settingsFieldLabel}>{t('postgis.askFromLabel')}</span>
                    <input
                      className={styles.settingsFieldInput}
                      type="number"
                      value={draft.askFrom}
                      onChange={(e) => setDraft({ ...draft, askFrom: e.target.value })}
                    />
                  </label>
                  <label className={styles.settingsField}>
                    <span className={styles.settingsFieldLabel}>{t('postgis.autoClusterLabel')}</span>
                    <input
                      className={styles.settingsFieldInput}
                      type="number"
                      value={draft.autoClusterFrom}
                      onChange={(e) => setDraft({ ...draft, autoClusterFrom: e.target.value })}
                    />
                  </label>
                  <label className={styles.settingsField}>
                    <span className={styles.settingsFieldLabel}>{t('postgis.maxLoadLabel')}</span>
                    <input
                      className={styles.settingsFieldInput}
                      type="number"
                      value={draft.maxLoad}
                      onChange={(e) => setDraft({ ...draft, maxLoad: e.target.value })}
                    />
                  </label>
                </div>
              )}

              {testMsg && (
                <p className={testMsg.ok ? styles.resStatusOk : styles.settingsFailed}>
                  {testMsg.ok ? '✓ ' : '✕ '}{testMsg.text}
                </p>
              )}
              {!canSave && (
                <p className={styles.settingsHint}>{t('dbsource.testBeforeSaveHint')}</p>
              )}

              <div className={styles.settingsFooter}>
                <button
                  type="button"
                  className={styles.settingsDiscard}
                  onClick={() => {
                    setFormOpen(false)
                    setTestMsg(null)
                    setTestedSig(null)
                  }}
                >
                  {t('project.cancelBtn')}
                </button>
                <button
                  type="button"
                  className={styles.settingsDiscard}
                  disabled={testing}
                  onClick={() => void runTest()}
                >
                  {testing ? t('postgis.actionTestBusy') : t('postgis.actionTest')}
                </button>
                <button
                  type="button"
                  className={styles.settingsSave}
                  disabled={!canSave}
                  title={!canSave ? t('dbsource.testBeforeSaveHint') : undefined}
                  onClick={() => void save()}
                >
                  {saving ? t('settings.saving') : t('dbsource.saveBtn')}
                </button>
              </div>
            </div>
          )}

          {error && <p className={styles.settingsFailed}>{error}</p>}
          {notice && !error && <p className={styles.resStatusOk}>{notice}</p>}
        </div>
      )}
    </div>
  )
}
