import type { JSX } from 'react'
/**
 * 「按属性选择」弹窗（严格对齐 RustGIS 截屏交互）：
 * - 输入行（目标图层）
 * - 选择类型（创建新选择内容 / 添加到当前选择 / 从当前选择中移除 / 从当前选择中选择子集）
 * - SQL WHERE 条件表达式输入框 + 点击插入的字段胶囊 + 运算符胶囊 + 函数 ▾ + 唯一值 ▾
 * - 后端调用 GET /webgis/layer-fields 与 POST /webgis/select-attr
 *
 * "Select by Attributes" modal (aligned with RustGIS interaction):
 * - Input layer (target layer)
 * - Selection method (New selection / Add to current / Remove from current / Select subset)
 * - SQL WHERE expression input + clickable field chips + operator chips + Functions ▾ + Unique Values ▾
 * - Calls GET /webgis/layer-fields and POST /webgis/select-attr on backend
 */
import { useEffect, useRef, useState } from 'react'
import type { Feature } from 'geojson'
import type { LayerSummary } from './gis-types.js'
import type { WebgisT } from './webgis-i18n.js'
import { sessionUrl } from './sessionUrl.js'
import type { MapSelectionState, SelectionCombineMode } from './use-map-selection.js'
import styles from './selection.module.css'

export interface SelectByAttrResult {
  layerId: string
  layerName: string
  selectionType: SelectionCombineMode
  rowIndices?: number[]
  rids?: number[]
  serverSelectionId?: string
  totalCount: number
  previewFeatures?: Feature[]
}

export interface SelectByAttrModalProps {
  open: boolean
  layers: LayerSummary[]
  defaultLayerId?: string | null
  selection: MapSelectionState
  sessionId?: string
  t?: WebgisT
  onClose: () => void
  onApplied: (result: SelectByAttrResult) => void
}

interface FieldInfo {
  name: string
  type: 'number' | 'string' | 'boolean' | 'unknown'
}

const OPERATORS = ['=', '<>', '>', '<', '>=', '<=', 'LIKE', 'IN', 'IS NULL', 'AND', 'OR', 'NOT'] as const

const FUNCTIONS: Array<{ label: string; snippet: string; descZh: string; descEn: string }> = [
  { label: 'LOWER(x)', snippet: 'LOWER()', descZh: '转小写', descEn: 'lowercase' },
  { label: 'UPPER(x)', snippet: 'UPPER()', descZh: '转大写', descEn: 'uppercase' },
  { label: 'LENGTH(x)', snippet: 'LENGTH()', descZh: '字符串长度', descEn: 'string length' },
  { label: 'ABS(x)', snippet: 'ABS()', descZh: '绝对值', descEn: 'absolute value' },
  { label: 'ROUND(x, n)', snippet: 'ROUND(, 0)', descZh: '四舍五入', descEn: 'round' },
  { label: 'TRIM(x)', snippet: 'TRIM()', descZh: '去首尾空格', descEn: 'trim spaces' },
  { label: 'COALESCE(x, y)', snippet: "COALESCE(, '')", descZh: '空值回退', descEn: 'fallback if null' },
]

/** 列名包含空格/特殊符号或数字开头时加双引号，普通英文/中文标识符保持原样更易读。 / Quote column identifiers containing spaces/special chars or starting with digits; keep plain identifiers unquoted. */
function formatFieldIdent(name: string): string {
  if (/^[A-Za-z_\u4e00-\u9fff][A-Za-z0-9_\u4e00-\u9fff]*$/.test(name)) return name
  return `"${name.replace(/"/g, '""')}"`
}

/** 唯一值格式化为 SQL 字面量。 / Format a unique sample value as a SQL literal. */
function formatSampleLiteral(v: string | number): string {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return `'${String(v).replace(/'/g, "''")}'`
}

export function SelectByAttrModal(props: SelectByAttrModalProps): JSX.Element | null {
  const { open, layers, defaultLayerId, selection, sessionId, t, onClose, onApplied } = props
  const isEn = t?.('meta.lang') === 'en'

  const [layerId, setLayerId] = useState('')
  const [selectionType, setSelectionType] = useState<SelectionCombineMode>('new')
  const [whereExpr, setWhereExpr] = useState('')
  const [fields, setFields] = useState<FieldInfo[]>([])
  const [fieldsLoading, setFieldsLoading] = useState(false)
  const [activeField, setActiveField] = useState<string>('')
  const [samples, setSamples] = useState<Array<string | number>>([])
  const [samplesLoading, setSamplesLoading] = useState(false)
  const [openMenu, setOpenMenu] = useState<'fn' | 'val' | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [statusMsg, setStatusMsg] = useState('')

  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fieldsSeqRef = useRef(0)
  const sampleSeqRef = useRef(0)
  const wasOpenRef = useRef(false)

  // 仅在弹窗从关 → 开时初始化默认目标图层与提示状态，避免切换下拉或后台轮询重刷把用户选择弹回 / Initialize default target layer and status only on closed -> open transition so polling doesn't reset user choice
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false
      return
    }
    if (wasOpenRef.current) return
    wasOpenRef.current = true
    setError('')
    setStatusMsg('')
    setOpenMenu(null)
    if (defaultLayerId && layers.some((l) => l.id === defaultLayerId)) {
      setLayerId(defaultLayerId)
      return
    }
    const topVisible = [...layers].reverse().find((l) => l.visible && l.selectable !== false)
    const fallback = topVisible ?? layers[layers.length - 1]
    setLayerId(fallback?.id ?? '')
  }, [open, defaultLayerId, layers])

  // 打开期间若当前选中图层被删除，仅作兜底回退（使用函数式更新读取最新 queued layerId，避免首次打开覆盖 defaultLayerId） / Fall back if current target layer is removed while open (functional update preserves queued defaultLayerId)
  useEffect(() => {
    if (!open) return
    setLayerId((prev) => {
      if (prev && layers.some((l) => l.id === prev)) return prev
      const topVisible = [...layers].reverse().find((l) => l.visible && l.selectable !== false)
      const fallback = topVisible ?? layers[layers.length - 1]
      return fallback?.id ?? ''
    })
  }, [open, layers])

  // 切换图层时拉取字段清单 / Fetch field list when target layer changes
  useEffect(() => {
    if (!open || !layerId) {
      setFields([])
      setActiveField('')
      setSamples([])
      return
    }
    const seq = ++fieldsSeqRef.current
    setFieldsLoading(true)
    setSamples([])
    setOpenMenu(null)
    fetch(sessionUrl(sessionId, `/webgis/layer-fields?id=${encodeURIComponent(layerId)}`), { cache: 'no-store' })
      .then((res) => res.json() as Promise<{ ok?: boolean; fields?: FieldInfo[]; message?: string }>)
      .then((data) => {
        if (fieldsSeqRef.current !== seq) return
        const list = Array.isArray(data?.fields) ? data.fields : []
        setFields(list)
        setActiveField(list[0]?.name ?? '')
      })
      .catch(() => {
        if (fieldsSeqRef.current !== seq) return
        setFields([])
        setActiveField('')
      })
      .finally(() => {
        if (fieldsSeqRef.current === seq) setFieldsLoading(false)
      })
  }, [open, layerId, sessionId])

  // Esc 关闭弹窗 / Press Esc to close menu or modal
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        if (openMenu) {
          e.stopPropagation()
          setOpenMenu(null)
        } else {
          onClose()
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, openMenu, onClose])

  if (!open) return null

  const insertToken = (token: string, moveCursorBack = 0): void => {
    const ta = textareaRef.current
    if (!ta) {
      setWhereExpr((prev) => (prev ? `${prev} ${token}` : token))
      return
    }
    const start = ta.selectionStart ?? whereExpr.length
    const end = ta.selectionEnd ?? whereExpr.length
    const before = whereExpr.slice(0, start)
    const after = whereExpr.slice(end)
    const needLeftSpace = before.length > 0 && !/[\s(]$/.test(before)
    const needRightSpace = after.length > 0 && !/^[\s),;]/.test(after)
    const inserted = `${needLeftSpace ? ' ' : ''}${token}${needRightSpace ? ' ' : ''}`
    const next = `${before}${inserted}${after}`
    setWhereExpr(next)
    const caret = before.length + (needLeftSpace ? 1 : 0) + token.length - moveCursorBack
    window.requestAnimationFrame(() => {
      ta.focus()
      ta.setSelectionRange(caret, caret)
    })
  }

  const toggleSamplesMenu = (): void => {
    if (openMenu === 'val') {
      setOpenMenu(null)
      return
    }
    setOpenMenu('val')
    const targetField = activeField || fields[0]?.name || ''
    if (!layerId || !targetField) {
      setSamples([])
      return
    }
    const seq = ++sampleSeqRef.current
    setSamplesLoading(true)
    fetch(
      sessionUrl(
        sessionId,
        `/webgis/layer-fields?id=${encodeURIComponent(layerId)}&sampleField=${encodeURIComponent(targetField)}`,
      ),
      { cache: 'no-store' },
    )
      .then((res) => res.json() as Promise<{ ok?: boolean; samples?: Array<string | number> }>)
      .then((data) => {
        if (sampleSeqRef.current !== seq) return
        setSamples(Array.isArray(data?.samples) ? data.samples : [])
      })
      .catch(() => {
        if (sampleSeqRef.current !== seq) return
        setSamples([])
      })
      .finally(() => {
        if (sampleSeqRef.current === seq) setSamplesLoading(false)
      })
  }

  const handleApply = async (): Promise<void> => {
    if (!layerId) {
      setError(isEn ? 'Please select a target layer' : '请先选择目标图层')
      return
    }
    const expr = whereExpr.trim()
    if (!expr) {
      setError(isEn ? 'Please enter a WHERE condition' : '请输入 WHERE 筛选条件')
      return
    }
    setSubmitting(true)
    setError('')
    setStatusMsg('')
    try {
      const existing = selection.byLayer[layerId]
      const res = await fetch(sessionUrl(sessionId, '/webgis/select-attr'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          layerId,
          where: expr,
          selectionType,
          ...(existing?.rowIndices ? { currentRowIndices: existing.rowIndices } : {}),
          ...(existing?.rids ? { currentRids: existing.rids } : {}),
          ...(existing?.serverSelectionId ? { currentServerSelectionId: existing.serverSelectionId } : {}),
        }),
      })
      const data = await res.json().catch(() => null) as {
        ok?: boolean
        layerId?: string
        layerName?: string
        rowIndices?: number[]
        rids?: number[]
        serverSelectionId?: string
        totalCount?: number
        previewFeatures?: Feature[]
        message?: string
      } | null

      if (!res.ok || !data?.ok) {
        setError(data?.message || `HTTP ${res.status}`)
        return
      }
      const count = typeof data.totalCount === 'number'
        ? data.totalCount
        : (data.rowIndices?.length ?? data.rids?.length ?? 0)
      const layerObj = layers.find((l) => l.id === layerId)
      const resolvedName = data.layerName || layerObj?.name || layerId

      onApplied({
        layerId,
        layerName: resolvedName,
        selectionType,
        ...(data.rowIndices ? { rowIndices: data.rowIndices } : {}),
        ...(data.rids ? { rids: data.rids } : {}),
        ...(data.serverSelectionId ? { serverSelectionId: data.serverSelectionId } : {}),
        totalCount: count,
        ...(data.previewFeatures ? { previewFeatures: data.previewFeatures } : {}),
      })
      setStatusMsg(isEn ? `Selected ${count} features` : `已选中 ${count} 个要素`)
    } catch (err) {
      setError(err instanceof Error ? err.message : (isEn ? 'Query failed' : '属性选择执行失败'))
    } finally {
      setSubmitting(false)
    }
  }

  const selectionTypes: Array<{ value: SelectionCombineMode; label: string }> = [
    { value: 'new', label: isEn ? 'New selection' : '创建新选择内容' },
    { value: 'add', label: isEn ? 'Add to current selection' : '添加到当前选择' },
    { value: 'remove', label: isEn ? 'Remove from current selection' : '从当前选择中移除' },
    { value: 'subset', label: isEn ? 'Select subset from current selection' : '从当前选择中选择子集' },
  ]

  const sampleHint = fields[0]?.name
    ? (isEn ? `e.g. ${formatFieldIdent(fields[0].name)} = '...'` : `例如 ${formatFieldIdent(fields[0].name)} > 10000 AND ...`)
    : (isEn ? "e.g. pop_est > 10000000 AND continent = 'Asia'" : "例如 pop_est > 10000000 AND continent = 'Asia'")

  return (
    <div
      className={styles.modalBackdrop}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        className={styles.modalCard}
        role="dialog"
        aria-modal="true"
        aria-label={isEn ? 'Select by Attributes' : '按属性选择'}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={() => { if (openMenu) setOpenMenu(null) }}
      >
        <div className={styles.modalHead}>
          <span className={styles.modalTitle}>{isEn ? 'Select by Attributes' : '按属性选择'}</span>
          <button type="button" className={styles.modalClose} onClick={onClose} aria-label={isEn ? 'Close' : '关闭'}>×</button>
        </div>

        <div className={styles.modalBody}>
          {/* 输入行（目标图层） / Input layer (target layer) */}
          <div className={styles.formRow}>
            <label className={styles.formLabel} htmlFor="dsh-sel-attr-layer">
              {isEn ? 'Input Layer' : '输入行'}
            </label>
            <select
              id="dsh-sel-attr-layer"
              className={styles.selectInput}
              value={layerId}
              onChange={(e) => {
                setLayerId(e.target.value)
                setError('')
                setStatusMsg('')
              }}
            >
              {layers.length === 0 && (
                <option value="">{isEn ? 'No layers loaded' : '暂无可用图层'}</option>
              )}
              {[...layers].reverse().map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name} ({l.totalCount ?? l.featureCount})
                </option>
              ))}
            </select>
          </div>

          {/* 选择类型 / Selection method */}
          <div className={styles.formRow}>
            <label className={styles.formLabel} htmlFor="dsh-sel-attr-type">
              {isEn ? 'Method' : '选择类型'}
            </label>
            <select
              id="dsh-sel-attr-type"
              className={styles.selectInput}
              value={selectionType}
              onChange={(e) => setSelectionType(e.target.value as SelectionCombineMode)}
            >
              {selectionTypes.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
          </div>

          {/* 条件（SQL WHERE 表达式） / Condition (SQL WHERE expression) */}
          <div className={styles.whereBlock}>
            <label className={styles.formLabel} htmlFor="dsh-sel-attr-where">
              {isEn ? 'Condition (WHERE)' : '条件'}
            </label>
            <textarea
              id="dsh-sel-attr-where"
              ref={textareaRef}
              className={styles.whereTextarea}
              value={whereExpr}
              placeholder={sampleHint}
              onChange={(e) => {
                setWhereExpr(e.target.value)
                if (error) setError('')
              }}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault()
                  void handleApply()
                }
              }}
            />
          </div>

          {/* 字段胶囊 / Field chips */}
          <div className={styles.pillGroup}>
            <span className={styles.pillGroupLabel}>{isEn ? 'Fields:' : '字段：'}</span>
            {fieldsLoading && (
              <span className={styles.pillGroupLabel}>{isEn ? 'Loading…' : '读取字段中…'}</span>
            )}
            {!fieldsLoading && fields.length === 0 && (
              <span className={styles.pillGroupLabel}>{isEn ? 'No attribute fields' : '当前图层无属性字段'}</span>
            )}
            {fields.map((f) => (
              <button
                key={f.name}
                type="button"
                className={`${styles.chipBtn}${activeField === f.name ? ` ${styles.chipBtnActive}` : ''}`}
                title={`${f.name} (${f.type})`}
                onClick={() => {
                  setActiveField(f.name)
                  insertToken(formatFieldIdent(f.name))
                }}
              >
                {f.name}
              </button>
            ))}
          </div>

          {/* 运算符胶囊 + 函数 ▾ + 唯一值 ▾ / Operator chips + Functions ▾ + Unique Values ▾ */}
          <div className={styles.pillGroup}>
            {OPERATORS.map((op) => (
              <button
                key={op}
                type="button"
                className={styles.chipBtn}
                onClick={() => insertToken(op)}
              >
                {op}
              </button>
            ))}

            {/* 函数 ▾ / Functions ▾ */}
            <div className={styles.chipDropdownWrap} onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className={`${styles.chipBtn}${openMenu === 'fn' ? ` ${styles.chipBtnActive}` : ''}`}
                onClick={() => setOpenMenu((m) => (m === 'fn' ? null : 'fn'))}
              >
                <span>{isEn ? 'Functions' : '函数'}</span>
                <span aria-hidden="true">▾</span>
              </button>
              {openMenu === 'fn' && (
                <div className={styles.chipDropdown} role="menu">
                  {FUNCTIONS.map((fn) => (
                    <button
                      key={fn.label}
                      type="button"
                      role="menuitem"
                      className={styles.chipDropdownItem}
                      onClick={() => {
                        const back = fn.snippet.endsWith(', 0)') ? 4 : fn.snippet.endsWith(", '')") ? 5 : 1
                        insertToken(fn.snippet, back)
                        setOpenMenu(null)
                      }}
                    >
                      <span>{fn.label}</span>
                      <span style={{ color: '#94a3b8', fontSize: 11 }}>{isEn ? fn.descEn : fn.descZh}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* 唯一值 ▾ / Unique Values ▾ */}
            <div className={styles.chipDropdownWrap} onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className={`${styles.chipBtn}${openMenu === 'val' ? ` ${styles.chipBtnActive}` : ''}`}
                disabled={!activeField && fields.length === 0}
                title={activeField
                  ? (isEn ? `Unique values of ${activeField}` : `获取字段「${activeField}」的唯一值`)
                  : (isEn ? 'Click a field first' : '请先点击选择字段')}
                onClick={toggleSamplesMenu}
              >
                <span>{isEn ? 'Unique Values' : '唯一值'}</span>
                <span aria-hidden="true">▾</span>
              </button>
              {openMenu === 'val' && (
                <div className={styles.chipDropdown} role="menu">
                  <div className={styles.chipDropdownEmpty}>
                    {activeField ? `${activeField}` : (isEn ? 'No field selected' : '未选字段')}
                  </div>
                  {samplesLoading && (
                    <div className={styles.chipDropdownEmpty}>{isEn ? 'Loading…' : '加载中…'}</div>
                  )}
                  {!samplesLoading && samples.length === 0 && (
                    <div className={styles.chipDropdownEmpty}>{isEn ? 'No sample values' : '暂无唯一值'}</div>
                  )}
                  {!samplesLoading && samples.map((val, idx) => (
                    <button
                      key={`${String(val)}-${idx}`}
                      type="button"
                      role="menuitem"
                      className={styles.chipDropdownItem}
                      title={String(val)}
                      onClick={() => {
                        insertToken(formatSampleLiteral(val))
                        setOpenMenu(null)
                      }}
                    >
                      {String(val)}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          {error && <div className={styles.statusError}>{error}</div>}
          {statusMsg && <div className={styles.statusOk}>{statusMsg}</div>}
        </div>

        <div className={styles.modalFooter}>
          <span className={styles.footerNote}>
            {isEn ? 'Cmd/Ctrl + Enter to apply' : '快捷键 Cmd/Ctrl + Enter 执行'}
          </span>
          <button type="button" className={styles.btnSecondary} onClick={onClose}>
            {isEn ? 'Cancel' : '取消'}
          </button>
          <button
            type="button"
            className={styles.btnPrimary}
            disabled={submitting || !layerId || !whereExpr.trim()}
            onClick={() => void handleApply()}
          >
            {submitting ? (isEn ? 'Applying…' : '执行中…') : (isEn ? 'Apply' : '应用')}
          </button>
        </div>
      </div>
    </div>
  )
}
