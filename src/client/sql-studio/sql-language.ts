/**
 * CodeMirror 6 SQL 语言配置：语法高亮、括号匹配、多行/撤销、自动补全（Catalog 表/列 + DuckDB ST_*）。
 * 仅在 SQL Console 懒 chunk 内引用，绝不被 shell 静态导入。
 *
 * CodeMirror 6 SQL setup: syntax highlight, bracket matching, multiline/undo, autocompletion
 * (Catalog tables/columns + DuckDB ST_* functions). Imported only by the lazy SQL Console chunk.
 */
import { EditorState, StateEffect, StateField, type Extension, type Range } from '@codemirror/state'
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  drawSelection,
  dropCursor,
  Decoration,
  type DecorationSet,
} from '@codemirror/view'
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from '@codemirror/commands'
import { bracketMatching, indentOnInput, HighlightStyle, syntaxHighlighting, StreamLanguage } from '@codemirror/language'
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from '@codemirror/autocomplete'
import { sql, StandardSQL } from '@codemirror/lang-sql'
import { tags } from '@lezer/highlight'

export interface StudioSchemaTable {
  name: string
  columns: string[]
}

export interface StudioCompletionData {
  tables: StudioSchemaTable[]
  /** 额外可用的 DuckDB 函数（ST_* 等）。 */
  functions?: string[]
}

/** DuckDB spatial 常用 ST_* 函数（常驻补全）。 */
export const DUCKDB_ST_FUNCTIONS: string[] = [
  'ST_AsGeoJSON', 'ST_AsText', 'ST_GeomFromText', 'ST_GeomFromGeoJSON', 'ST_GeomFromWKB', 'ST_AsWKB',
  'ST_Point', 'ST_MakePoint', 'ST_MakeLine', 'ST_MakePolygon', 'ST_MakeEnvelope', 'ST_PointFromText',
  'ST_StartPoint', 'ST_EndPoint', 'ST_PointN', 'ST_NumPoints', 'ST_NPoints', 'ST_GeometryType',
  'ST_IsValid', 'ST_IsEmpty', 'ST_IsSimple', 'ST_IsClosed', 'ST_IsRing', 'ST_Area', 'ST_Length',
  'ST_Perimeter', 'ST_Distance', 'ST_DWithin', 'ST_DistanceWithin', 'ST_Intersects', 'ST_Contains',
  'ST_Within', 'ST_Covers', 'ST_CoveredBy', 'ST_Touches', 'ST_Crosses', 'ST_Overlaps', 'ST_Disjoint',
  'ST_Equals', 'ST_Intersection', 'ST_Union', 'ST_Union_Agg', 'ST_Difference', 'ST_SymDifference',
  'ST_Simplify', 'ST_SimplifyPreserveTopology', 'ST_Buffer', 'ST_ConvexHull', 'ST_Centroid',
  'ST_PointOnSurface', 'ST_Envelope', 'ST_Boundary', 'ST_ExteriorRing', 'ST_InteriorRings',
  'ST_NumGeometries', 'ST_GeometryN', 'ST_Transform', 'ST_SetSRID', 'ST_SRID', 'ST_FlipCoordinates',
  'ST_X', 'ST_Y', 'ST_Z', 'ST_M', 'ST_Extent', 'ST_Extent_Agg', 'ST_Envelope_Agg', 'ST_Force2D',
  'ST_Collect', 'ST_LineMerge', 'ST_Polygonize', 'ST_Node', 'ST_Voronoi', 'ST_Delaunay',
  'ST_H3', 'ST_Read', 'ST_ReadOSM', 'ST_Read_Meta', 'ST_Drivers',
]

export const SQL_KEYWORDS: string[] = [
  'SELECT', 'FROM', 'WHERE', 'GROUP BY', 'ORDER BY', 'HAVING', 'LIMIT', 'OFFSET', 'DISTINCT',
  'JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'INNER JOIN', 'FULL JOIN', 'CROSS JOIN', 'ON', 'USING',
  'AS', 'AND', 'OR', 'NOT', 'NULL', 'IS', 'IN', 'LIKE', 'ILIKE', 'BETWEEN', 'CASE', 'WHEN',
  'THEN', 'ELSE', 'END', 'WITH', 'RECURSIVE', 'UNION', 'UNION ALL', 'INTERSECT', 'EXCEPT',
  'ASC', 'DESC', 'OVER', 'PARTITION BY', 'CAST', 'EXPLAIN', 'DESCRIBE', 'SUMMARIZE', 'VALUES',
  'SHOW', 'TABLES', 'QUALIFY', 'EXCLUDE', 'REPLACE', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX',
  'ROUND', 'COALESCE', 'NULLIF', 'ROW_NUMBER', 'RANK', 'LAG', 'LEAD', 'DATE_TRUNC', 'EXTRACT',
]

const highlightStyle = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--st-cm-keyword, #1d4ed8)', fontWeight: '600' },
  { tag: [tags.string, tags.special(tags.string)], color: 'var(--st-cm-string, #047857)' },
  { tag: [tags.number, tags.bool, tags.null], color: 'var(--st-cm-number, #b45309)' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: 'var(--st-cm-comment, #6b7280)', fontStyle: 'italic' },
  { tag: [tags.typeName, tags.standard(tags.name)], color: 'var(--st-cm-type, #7c3aed)' },
  { tag: [tags.operator, tags.punctuation], color: 'var(--st-cm-operator, #374151)' },
  { tag: tags.variableName, color: 'var(--st-cm-var, #111827)' },
  { tag: [tags.quote, tags.special(tags.variableName)], color: 'var(--st-cm-quote, #0f766e)' },
  { tag: [tags.propertyName, tags.attributeName], color: 'var(--st-cm-prop, #0369a1)' },
  { tag: [tags.heading, tags.strong], color: 'var(--st-cm-heading, #111827)', fontWeight: '700' },
  { tag: tags.emphasis, color: 'var(--st-cm-heading, #111827)', fontStyle: 'italic' },
  { tag: tags.link, color: 'var(--st-cm-link, #2563eb)', textDecoration: 'underline' },
  { tag: [tags.monospace, tags.url], color: 'var(--st-cm-string, #047857)' },
  { tag: tags.invalid, color: 'var(--st-cm-invalid, #b91c1c)', textDecoration: 'underline wavy' },
])

const studioTheme = EditorView.theme({
  '&': { backgroundColor: 'transparent', color: 'inherit', height: '100%', fontSize: '12.5px' },
  '.cm-scroller': { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace', overflow: 'auto', lineHeight: '1.55' },
  '.cm-content': { padding: '8px 0', caretColor: 'var(--st-cm-caret, #2563eb)' },
  '.cm-gutters': { backgroundColor: 'transparent', color: 'var(--st-cm-gutter, #9ca3af)', border: 'none', paddingRight: '4px' },
  '.cm-activeLine': { backgroundColor: 'var(--st-cm-active-line, rgba(37, 99, 235, 0.06))' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--st-cm-gutter-active, #2563eb)' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': { backgroundColor: 'var(--st-cm-selection, rgba(37, 99, 235, 0.22)) !important' },
  '.cm-matchingBracket': { backgroundColor: 'var(--st-cm-bracket-bg, rgba(37, 99, 235, 0.22))', outline: '1px solid var(--st-cm-bracket-outline, rgba(37, 99, 235, 0.45))' },
  '.cm-tooltip': { border: '1px solid var(--st-cm-tooltip-border, rgba(15,23,42,0.14))', borderRadius: '8px', boxShadow: 'var(--st-cm-tooltip-shadow, 0 8px 24px rgba(15,23,42,0.16))', backgroundColor: 'var(--st-cm-tooltip-bg, #ffffff)', color: 'var(--st-cm-tooltip-text, #111827)' },
  '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: 'var(--st-cm-tooltip-sel-bg, #2563eb)', color: 'var(--st-cm-tooltip-sel-text, #ffffff)' },
  '.cm-tooltip-autocomplete ul li': { padding: '2px 8px', fontFamily: 'ui-monospace, Menlo, monospace' },
  '.cm-studio-diag-error': { textDecoration: 'underline wavy var(--st-cm-diag-error, #dc2626)', textUnderlineOffset: '2px' },
  '.cm-studio-diag-warning': { textDecoration: 'underline wavy var(--st-cm-diag-warning, #d97706)', textUnderlineOffset: '2px' },
})

/** 编辑器诊断区间（绝对字符偏移）。 */
export interface EditorDiagnostic {
  from: number
  to: number
  message?: string
  severity?: 'error' | 'warning'
}

export const setEditorDiagnosticsEffect = StateEffect.define<EditorDiagnostic[]>()

const errorMark = Decoration.mark({ class: 'cm-studio-diag-error' })
const warningMark = Decoration.mark({ class: 'cm-studio-diag-warning' })

const diagnosticsField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    let next = deco.map(tr.changes)
    for (const effect of tr.effects) {
      if (effect.is(setEditorDiagnosticsEffect)) {
        const ranges: Range<Decoration>[] = []
        const docLen = tr.state.doc.length
        for (const d of effect.value) {
          const from = Math.max(0, Math.min(docLen, Math.floor(d.from)))
          const to = Math.max(from, Math.min(docLen, Math.floor(d.to)))
          if (to > from) {
            ranges.push((d.severity === 'warning' ? warningMark : errorMark).range(from, to))
          }
        }
        ranges.sort((a, b) => a.from - b.from || a.value.startSide - b.value.startSide)
        next = Decoration.set(ranges, true)
      }
    }
    return next
  },
  provide: (f) => EditorView.decorations.from(f),
})

/** 把诊断列表应用到编辑器视图（不重建状态）。 */
export function applyEditorDiagnostics(view: EditorView, diagnostics: EditorDiagnostic[]): void {
  view.dispatch({ effects: setEditorDiagnosticsEffect.of(diagnostics) })
}

/** 极简 JSON 高亮（StreamLanguage，零额外依赖）。 */
const jsonLanguage = StreamLanguage.define({
  token(stream) {
    if (stream.eatSpace()) return null
    const ch = stream.peek()
    if (ch === '"' ) {
      // 判断是属性名还是字符串值：向后找下一个非空白字符是否为 ':'
      const start = stream.pos
      stream.next()
      let escaped = false
      while (!stream.eol()) {
        const c = stream.next()
        if (escaped) {
          escaped = false
          continue
        }
        if (c === '\\') {
          escaped = true
          continue
        }
        if (c === '"') break
      }
      const after = stream.string.slice(stream.pos)
      const isKey = /^\s*:/.test(after)
      void start
      return isKey ? 'propertyName' : 'string'
    }
    if (ch === '-' || (ch !== undefined && ch !== null && /[0-9]/.test(ch))) {
      stream.match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/) 
      return 'number'
    }
    if (stream.match(/^(?:true|false)/)) return 'bool'
    if (stream.match(/^null/)) return 'null'
    if (stream.match(/^[{}\[\]]/)) return 'bracket'
    if (stream.match(/^[,:]/)) return 'punctuation'
    stream.next()
    return 'invalid'
  },
})

/** 极简 Markdown 高亮（StreamLanguage，零额外依赖）。 */
const markdownLanguage = StreamLanguage.define({
  startState: () => ({ fenced: false }),
  token(stream, state) {
    if (stream.sol()) {
      if (/^\s*```/.test(stream.string)) {
        state.fenced = !state.fenced
        stream.skipToEnd()
        return 'monospace'
      }
      if (state.fenced) {
        stream.skipToEnd()
        return 'string'
      }
      if (/^\s{0,3}#{1,6}\s/.test(stream.string)) {
        stream.skipToEnd()
        return 'heading'
      }
      if (/^\s*>/.test(stream.string)) {
        stream.skipToEnd()
        return 'quote'
      }
      if (/^\s*(?:[-*+]|\d+\.)\s/.test(stream.string)) {
        stream.match(/^\s*(?:[-*+]|\d+\.)\s/)
        return 'operator'
      }
    }
    if (state.fenced) {
      stream.skipToEnd()
      return 'string'
    }
    if (stream.eatSpace()) return null
    if (stream.match(/^`[^`]*`/)) return 'monospace'
    if (stream.match(/^!?\[[^\]]*\]\([^)]*\)/)) return 'link'
    if (stream.match(/^(?:\*\*|__)[^*_]+(?:\*\*|__)/)) return 'strong'
    if (stream.match(/^(?:\*|_)[^*_]+(?:\*|_)/)) return 'emphasis'
    if (stream.match(/^https?:\/\/\S+/)) return 'url'
    stream.next()
    const rest = stream.string.slice(stream.pos - 1)
    if (/^(?:\*\*|__)/.test(rest)) return 'strong'
    return null
  },
})

export type StudioEditorLanguage = 'sql' | 'json' | 'markdown'

function wordAt(context: CompletionContext): { from: number; text: string } | null {
  return context.matchBefore(/[\w$]+/)
}

function quoteIdentIfNeeded(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`
}

/** 构建 SQL 补全源（Catalog 表/列 + ST_* 函数 + 常用关键字）。 */
export function createStudioCompletionSource(getData: () => StudioCompletionData) {
  return (context: CompletionContext): CompletionResult | null => {
    const data = getData()
    const dataTables = data.tables
    const fnNames = data.functions && data.functions.length > 0 ? data.functions : DUCKDB_ST_FUNCTIONS

    // 表名.列名 上下文
    const before = context.state.sliceDoc(Math.max(0, context.pos - 200), context.pos)
    const qualMatch = /(?:"((?:[^"]|"")+)"|([A-Za-z_][\w$]*))\s*\.\s*(?:"?([\w$]*)"?)?$/.exec(before)
    if (qualMatch) {
      const tableName = (qualMatch[1] ?? qualMatch[2] ?? '').replace(/""/g, '"')
      const prefixRaw = qualMatch[3] ?? ''
      const table = dataTables.find((t) => t.name.toLowerCase() === tableName.toLowerCase())
      if (table) {
        const options: Completion[] = table.columns
          .filter((c) => !prefixRaw || c.toLowerCase().startsWith(prefixRaw.toLowerCase()))
          .slice(0, 120)
          .map((c) => ({
            label: c,
            type: 'property',
            detail: table.name,
            apply: quoteIdentIfNeeded(c),
          }))
        if (options.length === 0) return null
        return { from: context.pos - prefixRaw.length, options, validFor: /^[\w$]*$/ }
      }
      return null
    }

    const word = wordAt(context)
    const prefix = word?.text ?? ''
    if (!prefix && !context.explicit) return null
    const lower = prefix.toLowerCase()
    const options: Completion[] = []
    const seen = new Set<string>()
    const add = (opt: Completion): void => {
      const key = `${opt.type ?? ''}:${opt.label}`
      if (seen.has(key)) return
      seen.add(key)
      options.push(opt)
    }
    for (const t of dataTables) {
      if (!lower || t.name.toLowerCase().includes(lower)) {
        add({ label: t.name, type: 'class', detail: 'table', apply: quoteIdentIfNeeded(t.name), boost: 5 })
      }
      for (const c of t.columns) {
        if (lower && c.toLowerCase().startsWith(lower)) {
          add({ label: c, type: 'property', detail: t.name, apply: quoteIdentIfNeeded(c), boost: t.name.toLowerCase().startsWith(lower) ? 4 : 1 })
        }
      }
    }
    for (const fn of fnNames) {
      if (!lower || fn.toLowerCase().startsWith(lower)) {
        add({ label: fn, type: 'function', detail: 'DuckDB', apply: `${fn}(`, boost: 3 })
      }
    }
    for (const kw of SQL_KEYWORDS) {
      if (!lower || kw.toLowerCase().startsWith(lower)) {
        add({ label: kw, type: 'keyword', boost: 0 })
      }
    }
    if (options.length === 0) return null
    options.sort((a, b) => (b.boost ?? 0) - (a.boost ?? 0))
    return {
      from: word ? word.from : context.pos,
      options: options.slice(0, 100),
      validFor: /^[\w$]*$/,
    }
  }
}

export interface StudioEditorOptions {
  language?: StudioEditorLanguage
  readOnly?: boolean
  getCompletionData?: () => StudioCompletionData
  onRun?: () => void
  onFormat?: () => void
}

/** 创建编辑器扩展集合（SQL / JSON / Markdown，CodeMirror 6）。 */
export function createStudioEditorExtensions(opts: StudioEditorOptions): Extension[] {
  const language = opts.language ?? 'sql'
  const isSql = language === 'sql'
  const completionSource = isSql
    ? createStudioCompletionSource(opts.getCompletionData ?? (() => ({ tables: [] })))
    : null
  const exts: Extension[] = [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightActiveLine(),
    drawSelection(),
    dropCursor(),
    history(),
    EditorView.lineWrapping,
    syntaxHighlighting(highlightStyle),
    studioTheme,
    diagnosticsField,
  ]
  if (isSql) {
    exts.push(indentOnInput(), bracketMatching(), closeBrackets())
    exts.push(sql({ dialect: StandardSQL, upperCaseKeywords: true }))
    if (completionSource) {
      exts.push(autocompletion({ override: [completionSource], activateOnTyping: true }))
    }
  } else if (language === 'json') {
    exts.push(bracketMatching(), closeBrackets())
    exts.push(jsonLanguage)
  } else {
    exts.push(markdownLanguage)
  }
  if (opts.readOnly) {
    exts.push(EditorState.readOnly.of(true), EditorView.editable.of(false))
  }
  const bindings = []
  if (opts.onRun) {
    bindings.push({
      key: 'Mod-Enter',
      run: () => {
        opts.onRun?.()
        return true
      },
    })
  }
  if (opts.onFormat) {
    bindings.push({
      key: 'Mod-Shift-f',
      run: () => {
        opts.onFormat?.()
        return true
      },
    })
  }
  exts.push(
    keymap.of([
      ...bindings,
      ...(isSql ? closeBracketsKeymap : []),
      ...defaultKeymap,
      ...historyKeymap,
      indentWithTab,
    ]),
  )
  return exts
}
