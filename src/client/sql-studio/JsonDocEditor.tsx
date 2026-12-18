/**
 * JSON 文档源码编辑器：CodeMirror 6（language="json"）+ 实时诊断下划线 + 错误列表定位。
 * JSON source editor built on SqlEditor (language="json") with diagnostics and clickable error list.
 * 由 sqlstudio chunk 导出，dash chunk 源码模式通过 ensure('sqlstudio') 按需加载。
 */
import type { CSSProperties, JSX } from 'react'
import { useMemo, useRef, useState } from 'react'
import { formatJsonText, type DocValidationError } from '../../studio-docs/index.js'
import type { StudioT } from './types.js'
import { SqlEditor, type EditorFocusLineRequest } from './SqlEditor.js'
import type { EditorDiagnostic } from './sql-language.js'
import styles from './sql-studio.module.css'

export interface JsonDocErrorItem extends DocValidationError {
  line?: number
  column?: number
}

export interface JsonDocEditorProps {
  value: string
  onChange: (next: string) => void
  errors?: JsonDocErrorItem[]
  t: StudioT
  height?: number | string
  readOnly?: boolean
  showToolbar?: boolean
  onFormat?: () => void
  onValidate?: () => void
  ariaLabel?: string
  className?: string
}

function offsetToLineCol(text: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(text.length, offset))
  let line = 1
  let lastNl = -1
  for (let i = 0; i < clamped; i++) {
    if (text.charCodeAt(i) === 10) {
      line += 1
      lastNl = i
    }
  }
  return { line, column: clamped - lastNl }
}

function lineColToOffset(text: string, line: number, column: number): number {
  const lines = text.split('\n')
  const l = Math.max(1, Math.min(lines.length, line))
  let offset = 0
  for (let i = 0; i < l - 1; i++) offset += lines[i]!.length + 1
  return Math.min(text.length, offset + Math.max(0, column - 1))
}

function locateError(text: string, err: JsonDocErrorItem): { line: number; column: number } {
  if (err.line && err.line > 0) return { line: err.line, column: err.column ?? 1 }
  if (err.code === 'JSON_PARSE') {
    const lc = /line\s+(\d+)\s+column\s+(\d+)/i.exec(err.message)
    if (lc) return { line: Number(lc[1]), column: Number(lc[2]) }
    const pos = /position\s+(\d+)/i.exec(err.message)
    if (pos) return offsetToLineCol(text, Number(pos[1]))
    return { line: 1, column: 1 }
  }
  const lines = text.split('\n')
  const segs = err.path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean)
  const last = segs[segs.length - 1]
  if (last) {
    const re = new RegExp(`"${last.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`)
    for (let i = 0; i < lines.length; i++) {
      const m = re.exec(lines[i]!)
      if (m) return { line: i + 1, column: m.index + 1 }
    }
  }
  return { line: 1, column: 1 }
}

export function JsonDocEditor({
  value,
  onChange,
  errors = [],
  t,
  height = 320,
  readOnly = false,
  showToolbar = true,
  onFormat,
  onValidate,
  ariaLabel,
  className,
}: JsonDocEditorProps): JSX.Element {
  const [focusReq, setFocusReq] = useState<EditorFocusLineRequest | null>(null)
  const seqRef = useRef(0)
  const located = useMemo(() => errors.map((e) => ({ err: e, ...locateError(value, e) })), [value, errors])
  const diagnostics = useMemo<EditorDiagnostic[]>(() => {
    return located.map(({ err, line, column }) => {
      const from = lineColToOffset(value, line, column)
      const lines = value.split('\n')
      const lineText = lines[Math.max(0, Math.min(lines.length - 1, line - 1))] ?? ''
      const keyMatch = /^"([^"]+)"|\[|\{/.exec(lineText.slice(Math.max(0, column - 1)))
      const len = Math.max(1, keyMatch?.[0].length ?? Math.min(12, Math.max(1, lineText.length - column + 1)))
      void err
      return { from, to: Math.min(value.length, from + len), message: err.message, severity: 'error' as const }
    })
  }, [located, value])

  const handleFormat = (): void => {
    if (onFormat) {
      onFormat()
      return
    }
    const formatted = formatJsonText(value)
    if (formatted.ok && formatted.text !== value) onChange(formatted.text)
  }

  const style: CSSProperties = {
    height: typeof height === 'number' ? `${height}px` : height,
  }

  return (
    <div className={`${styles.jsonDocEditor} ${className ?? ''}`} data-json-doc-editor="">
      {showToolbar && (
        <div className={styles.jsonDocToolbar}>
          <button type="button" className={styles.miniBtn} onClick={handleFormat} disabled={readOnly}>
            {t('studio.dashFormatJson')}
          </button>
          <button type="button" className={styles.miniBtn} onClick={() => onValidate?.()}>
            {t('studio.dashValidate')}
          </button>
          <span className={styles.statusSpacer} />
          {errors.length > 0 ? (
            <span className={styles.jsonDocErrorCount} role="status">
              {t('studio.dashSourceErrors').replace('{count}', String(errors.length))}
            </span>
          ) : (
            <span className={styles.jsonDocOk} role="status">
              {t('studio.dashSourceValid')}
            </span>
          )}
        </div>
      )}
      <div className={styles.jsonDocEditorBody} style={style}>
        <SqlEditor
          value={value}
          onChange={onChange}
          language="json"
          readOnly={readOnly}
          diagnostics={diagnostics}
          height="100%"
          ariaLabel={ariaLabel ?? t('studio.dashSourceMode')}
          focusLine={focusReq}
        />
        {errors.length > 0 && (
          <div className={styles.jsonDocErrorPanel} role="list" aria-label={t('studio.dashSourceErrors').replace('{count}', String(errors.length))}>
            {located.map(({ err, line, column }, i) => (
              <button
                key={`${err.path}-${i}`}
                type="button"
                className={styles.jsonDocErrorItem}
                onClick={() => {
                  seqRef.current += 1
                  setFocusReq({ line, column, seq: seqRef.current })
                }}
              >
                <span className={styles.jsonDocErrorPath}>
                  L{line}:{column} · {err.path || '$'}
                </span>
                <span>{err.message}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
