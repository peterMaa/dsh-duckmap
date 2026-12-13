import type { JSX } from 'react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { WebgisT } from './webgis-i18n.js'
import styles from './webgis.module.css'

/**
 * 查询条件构造器（SQL WHERE 子句）：表达式输入框 + 字段胶囊 + 运算符胶囊 + 函数菜单 + 清除。
 * 「添加数据库源」的可选设置与图层属性「查询」页共用。
 * Query condition builder (SQL WHERE clause): expression textarea + field chips + operator chips + function menu + clear.
 * Shared by optional settings in "Add Database Source" and the "Query" tab in Layer Properties.
 */

const SQL_OPERATORS = ['=', '<>', '>', '<', '>=', '<=', 'LIKE', 'IN', 'IS NULL', 'AND', 'OR', 'NOT'] as const

const SQL_FUNCTIONS: Array<{ label: string; snippet: string; descZh: string; descEn: string }> = [
  { label: 'LOWER(x)', snippet: 'LOWER()', descZh: '转小写', descEn: 'lowercase' },
  { label: 'UPPER(x)', snippet: 'UPPER()', descZh: '转大写', descEn: 'uppercase' },
  { label: 'LENGTH(x)', snippet: 'LENGTH()', descZh: '字符串长度', descEn: 'string length' },
  { label: 'ABS(x)', snippet: 'ABS()', descZh: '绝对值', descEn: 'absolute value' },
  { label: 'ROUND(x, n)', snippet: 'ROUND(, 0)', descZh: '四舍五入', descEn: 'round' },
  { label: 'TRIM(x)', snippet: 'TRIM()', descZh: '去首尾空格', descEn: 'trim spaces' },
  { label: 'COALESCE(x, y)', snippet: "COALESCE(, '')", descZh: '空值回退', descEn: 'fallback if null' },
]

/** 字段名含特殊字符时用双引号包裹，否则原样返回。 / Wrap field identifier in double quotes if it contains special characters, otherwise return as-is. */
function formatFieldIdent(name: string): string {
  if (/^[A-Za-z_\u4e00-\u9fff][A-Za-z0-9_\u4e00-\u9fff]*$/.test(name)) return name
  return `"${name.replace(/"/g, '""')}"`
}

export interface SqlWhereBuilderProps {
  value: string
  onChange: (next: string) => void
  /** 可点选插入的字段；为空时不显示字段栏。 / Clickable fields to insert; hides field row when empty. */
  fields: Array<{ name: string; type?: string }>
  t: WebgisT
  placeholder: string
  /** 输入框下方的说明文字。 / Hint text below the input. */
  hint?: ReactNode
  maxLength?: number
  /** 最多显示的字段胶囊数。 / Maximum number of field chips displayed. */
  maxFieldChips?: number
  /**
   * 「清除」按钮恢复到的值；当前内容（去首尾空白后）与之不同时显示按钮。
   * 缺省为空串：内容非空时显示，点击后清空。
   * Target value restored by the "Clear" button; shown when trimmed value differs from it (defaults to '').
   */
  clearTo?: string
  /** Ctrl/Cmd+Enter 触发（如保存、应用）。 / Triggered on Ctrl/Cmd+Enter (e.g. save or apply). */
  onSubmit?: () => void
  /** 「应用」按钮（「清除」右侧）：传入后才显示。点击与 Ctrl/Cmd+Enter 走同一个回调时，把回调同时传给 onSubmit。 / "Apply" button (to the right of "Clear"): shown only when provided. */
  onApply?: () => void
  /** 「应用」不可点击（如内容没有变化、正在应用）。 / Disable "Apply" button (e.g. unchanged or currently applying). */
  applyDisabled?: boolean
  /** 「应用」进行中：按钮显示进行中的文字。 / Whether "Apply" is in progress (shows busy label). */
  applyBusy?: boolean
}

export function SqlWhereBuilder({
  value,
  onChange,
  fields,
  t,
  placeholder,
  hint,
  maxLength,
  maxFieldChips = 24,
  clearTo = '',
  onSubmit,
  onApply,
  applyDisabled = false,
  applyBusy = false,
}: SqlWhereBuilderProps): JSX.Element {
  const isEn = t('meta.lang') === 'en'
  const [fnMenuOpen, setFnMenuOpen] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fnMenuRef = useRef<HTMLDivElement>(null)

  // 点击函数菜单外部时关闭菜单 / Close function menu when clicking outside
  useEffect(() => {
    if (!fnMenuOpen) return
    const onDocDown = (e: MouseEvent): void => {
      if (fnMenuRef.current && !fnMenuRef.current.contains(e.target as Node)) {
        setFnMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocDown)
    return () => document.removeEventListener('mousedown', onDocDown)
  }, [fnMenuOpen])

  /** 在光标处（或替换选中内容）插入一段文本，两侧按需补空格。 / Insert token at cursor (or replace selection), padding spaces on either side as needed. */
  const insertToken = (token: string, moveCursorBack = 0): void => {
    const ta = textareaRef.current
    if (!ta) {
      onChange(value ? `${value} ${token}` : token)
      return
    }
    const start = ta.selectionStart ?? value.length
    const end = ta.selectionEnd ?? value.length
    const before = value.slice(0, start)
    const after = value.slice(end)
    const needLeftSpace = before.length > 0 && !/[\s(]$/.test(before)
    const needRightSpace = after.length > 0 && !/^[\s),;]/.test(after)
    const inserted = `${needLeftSpace ? ' ' : ''}${token}${needRightSpace ? ' ' : ''}`
    onChange(`${before}${inserted}${after}`)
    const caret = before.length + (needLeftSpace ? 1 : 0) + token.length - moveCursorBack
    window.requestAnimationFrame(() => {
      ta.focus()
      ta.setSelectionRange(caret, caret)
    })
  }

  const showClear = value.trim() !== clearTo.trim()

  return (
    <div className={styles.saveNameField}>
      <div className={styles.addDbWhereHead}>
        <span className={styles.saveNameLabel}>{t('addDb.whereLabel')}</span>
        <span className={styles.addDbWhereActions}>
          {showClear && (
            <button
              type="button"
              className={styles.resMiniBtn}
              disabled={applyBusy}
              onClick={() => onChange(clearTo)}
            >
              {t('addDb.whereClear')}
            </button>
          )}
          {onApply && (
            <button
              type="button"
              className={styles.resMiniBtn}
              disabled={applyDisabled || applyBusy}
              onClick={onApply}
            >
              {applyBusy ? t('layerProps.whereApplying') : t('layerProps.whereApply')}
            </button>
          )}
        </span>
      </div>
      {hint != null && <span className={styles.tile3dHint}>{hint}</span>}
      <textarea
        ref={textareaRef}
        className={styles.addDbWhereTextarea}
        rows={2}
        value={value}
        placeholder={placeholder}
        maxLength={maxLength}
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (onSubmit && (e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault()
            onSubmit()
          }
        }}
      />

      {/* 字段胶囊栏 / Field chip bar */}
      {fields.length > 0 && (
        <div className={styles.addDbChipRow}>
          <span className={styles.addDbChipPrefix}>{t('addDb.fieldsPrefix')}</span>
          {fields.slice(0, maxFieldChips).map((col) => (
            <button
              key={col.name}
              type="button"
              className={styles.addDbChip}
              title={col.type ? `${col.name} (${col.type})` : col.name}
              onClick={() => insertToken(formatFieldIdent(col.name))}
            >
              {col.name}
            </button>
          ))}
        </div>
      )}

      {/* 运算符胶囊栏 + 函数菜单 / Operator chip bar + function menu */}
      <div className={styles.addDbChipRow}>
        {SQL_OPERATORS.map((op) => (
          <button
            key={op}
            type="button"
            className={styles.addDbChip}
            onClick={() => insertToken(op)}
          >
            {op}
          </button>
        ))}
        <div className={styles.addDbFnWrap} ref={fnMenuRef}>
          <button
            type="button"
            className={styles.addDbChip}
            onClick={() => setFnMenuOpen((v) => !v)}
          >
            {t('addDb.fnBtn')} ▾
          </button>
          {fnMenuOpen && (
            <div className={styles.addDbFnPopover}>
              {SQL_FUNCTIONS.map((fn) => (
                <button
                  key={fn.label}
                  type="button"
                  className={styles.addDbFnItem}
                  onClick={() => {
                    const back = fn.snippet.includes(',') ? fn.snippet.length - fn.snippet.indexOf(',') : 1
                    insertToken(fn.snippet, back)
                    setFnMenuOpen(false)
                  }}
                >
                  <span>{fn.label}</span>
                  <span className={styles.addDbFnDesc}>{isEn ? fn.descEn : fn.descZh}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
