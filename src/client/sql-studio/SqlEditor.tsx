/**
 * CodeMirror 6 编辑器包装（SQL / JSON / Markdown）：受控 value 同步、自动补全数据热更新、
 * Cmd/Ctrl+Enter 执行、诊断下划线、只读态、聚焦行与输入法安全。
 * CodeMirror 6 wrapper (SQL / JSON / Markdown): controlled value sync, live completion data,
 * run shortcut, diagnostics underlines, read-only mode, focus-line request, IME-safe.
 */
import type { CSSProperties, JSX } from 'react'
import { useEffect, useRef } from 'react'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import {
  applyEditorDiagnostics,
  createStudioEditorExtensions,
  type EditorDiagnostic,
  type StudioCompletionData,
  type StudioEditorLanguage,
} from './sql-language.js'
import styles from './sql-studio.module.css'

export interface EditorFocusLineRequest {
  line: number
  column?: number
  seq: number
}

export interface SqlEditorProps {
  value: string
  onChange: (next: string) => void
  onRun?: () => void
  onFormat?: () => void
  /** 补全用 schema/函数数据（catalog 变化时更新，不重建编辑器）。 */
  completionData?: StudioCompletionData
  placeholder?: string
  language?: StudioEditorLanguage
  readOnly?: boolean
  diagnostics?: EditorDiagnostic[]
  height?: number | string
  className?: string
  ariaLabel?: string
  /** 外部请求跳转光标到指定行（1-based）。 */
  focusLine?: EditorFocusLineRequest | null
}

export function SqlEditor({
  value,
  onChange,
  onRun,
  onFormat,
  completionData,
  placeholder,
  language = 'sql',
  readOnly = false,
  diagnostics,
  height,
  className,
  ariaLabel,
  focusLine,
}: SqlEditorProps): JSX.Element {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const completionRef = useRef<StudioCompletionData | undefined>(completionData)
  const onChangeRef = useRef(onChange)
  const onRunRef = useRef(onRun)
  const onFormatRef = useRef(onFormat)
  const applyingExternalRef = useRef(false)
  const lastFocusSeqRef = useRef<number>(0)

  completionRef.current = completionData
  onChangeRef.current = onChange
  onRunRef.current = onRun
  onFormatRef.current = onFormat

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const extensions = createStudioEditorExtensions({
      language,
      readOnly,
      getCompletionData: () => completionRef.current ?? { tables: [] },
      onRun: () => {
        if (viewRef.current?.composing) return
        onRunRef.current?.()
      },
      onFormat: () => onFormatRef.current?.(),
    })
    extensions.push(
      EditorView.updateListener.of((update) => {
        if (update.docChanged && !applyingExternalRef.current) {
          onChangeRef.current(update.state.doc.toString())
        }
      }),
    )
    const state = EditorState.create({ doc: value, extensions })
    const view = new EditorView({ state, parent: host })
    viewRef.current = view
    return () => {
      view.destroy()
      viewRef.current = null
    }
    // 语言/只读变化才重建编辑器；value 变更由下方 effect 同步。
    // Recreate only when language/readOnly changes; value changes are synced by the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [language, readOnly])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const current = view.state.doc.toString()
    if (current === value) return
    applyingExternalRef.current = true
    try {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
        selection: { anchor: Math.min(view.state.selection.main.anchor, value.length) },
      })
    } finally {
      applyingExternalRef.current = false
    }
  }, [value])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    applyEditorDiagnostics(view, diagnostics ?? [])
  }, [diagnostics])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    if (!focusLine || focusLine.seq === lastFocusSeqRef.current) return
    lastFocusSeqRef.current = focusLine.seq
    const total = view.state.doc.lines
    const lineNo = Math.max(1, Math.min(total, Math.floor(focusLine.line || 1)))
    const line = view.state.doc.line(lineNo)
    const anchor = Math.min(line.to, line.from + Math.max(0, (focusLine.column ?? 1) - 1))
    view.dispatch({
      selection: { anchor },
      effects: EditorView.scrollIntoView(anchor, { y: 'center' }),
    })
    try {
      view.focus()
    } catch {
      /* ignore */
    }
  }, [focusLine])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    if (placeholder) view.contentDOM.setAttribute('aria-placeholder', placeholder)
    else view.contentDOM.removeAttribute('aria-placeholder')
    view.contentDOM.setAttribute('aria-label', ariaLabel ?? placeholder ?? 'SQL')
  }, [placeholder, ariaLabel])

  const wrapStyle: CSSProperties = {}
  if (height !== undefined) wrapStyle.height = typeof height === 'number' ? `${height}px` : height
  return (
    <div
      ref={hostRef}
      className={`${styles.editorWrap} ${className ?? ''}`}
      style={wrapStyle}
      data-studio-editor=""
      data-language={language}
    />
  )
}
