/**
 * Markdown AST → React 元素安全渲染（零 dangerouslySetInnerHTML / innerHTML；原始 HTML 仅作为文本）。
 * Markdown AST to React elements with zero dangerouslySetInnerHTML; raw HTML stays plain text.
 */
import type { CSSProperties, JSX, ReactNode } from 'react'
import { useMemo } from 'react'
import {
  parseMarkdown,
  sanitizeUrl,
  type MdBlock,
  type MdInline,
} from '../../studio-docs/index.js'
import styles from '../dash/dash.module.css'

function safeHref(raw: string): string {
  return sanitizeUrl(raw, 'link', { allowRelative: true }) ?? '#'
}

function safeImageSrc(raw: string): string | null {
  return sanitizeUrl(raw, 'image', { allowRelative: false })
}

function renderInline(nodes: MdInline[], keyPrefix: string): ReactNode[] {
  return nodes.map((n, i) => {
    const key = `${keyPrefix}-${i}`
    switch (n.t) {
      case 'text':
        return n.v
      case 'code':
        return <code key={key} className={styles.mdCode}>{n.v}</code>
      case 'strong':
        return <strong key={key}>{renderInline(n.c, key)}</strong>
      case 'em':
        return <em key={key}>{renderInline(n.c, key)}</em>
      case 'del':
        return <del key={key}>{renderInline(n.c, key)}</del>
      case 'br':
        return <br key={key} />
      case 'link': {
        const href = safeHref(n.href)
        const external = /^https?:|^mailto:/i.test(href)
        return (
          <a
            key={key}
            href={href}
            title={n.title}
            className={styles.mdLink}
            {...(external ? { target: '_blank', rel: 'noopener noreferrer nofollow' } : {})}
          >
            {renderInline(n.c, key)}
          </a>
        )
      }
      case 'image': {
        const src = safeImageSrc(n.src)
        if (!src) {
          return (
            <span key={key} className={styles.mdImageBlocked} title={n.title ?? n.src}>
              {n.alt || '[image]'}
            </span>
          )
        }
        return (
          <img
            key={key}
            src={src}
            alt={n.alt}
            title={n.title}
            loading="lazy"
            referrerPolicy="no-referrer"
            className={styles.mdImage}
          />
        )
      }
    }
  })
}

function renderBlocks(blocks: MdBlock[], keyPrefix: string, depth = 0): ReactNode[] {
  return blocks.map((b, i) => {
    const key = `${keyPrefix}-${i}`
    switch (b.t) {
      case 'heading': {
        const Tag = (`h${b.level}` as unknown) as 'h1'
        return (
          <Tag key={key} className={styles[`mdH${b.level}` as keyof typeof styles] as string | undefined}>
            {renderInline(b.c, key)}
          </Tag>
        )
      }
      case 'paragraph':
        return <p key={key} className={styles.mdP}>{renderInline(b.c, key)}</p>
      case 'code':
        return (
          <pre key={key} className={styles.mdPre} data-lang={b.lang ?? ''}>
            <code>{b.v}</code>
          </pre>
        )
      case 'blockquote':
        return (
          <blockquote key={key} className={styles.mdQuote}>
            {renderBlocks(b.c, key, depth + 1)}
          </blockquote>
        )
      case 'list': {
        const items = b.items.map((item, j) => (
          <li key={`${key}-li-${j}`}>{renderBlocks(item, `${key}-li-${j}`, depth + 1)}</li>
        ))
        return b.ordered
          ? <ol key={key} className={styles.mdList} start={b.start}>{items}</ol>
          : <ul key={key} className={styles.mdList}>{items}</ul>
      }
      case 'table': {
        return (
          <div key={key} className={styles.mdTableWrap}>
            <table className={styles.mdTable}>
              <thead>
                <tr>
                  {b.head.map((cell, ci) => (
                    <th key={ci} style={alignStyle(b.align[ci])}>
                      {renderInline(cell, `${key}-h-${ci}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {b.rows.map((row, ri) => (
                  <tr key={ri}>
                    {row.map((cell, ci) => (
                      <td key={ci} style={alignStyle(b.align[ci])}>
                        {renderInline(cell, `${key}-r-${ri}-${ci}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      }
      case 'hr':
        return <hr key={key} className={styles.mdHr} />
    }
  })
}

function alignStyle(align: 'left' | 'center' | 'right' | null | undefined): CSSProperties | undefined {
  return align ? { textAlign: align } : undefined
}

export interface MarkdownViewProps {
  source: string
  className?: string
  /** 仅渲染前 N 节点（可选）。 */
  maxBytes?: number
}

/** 便捷组件：解析并安全渲染 Markdown 源码。 */
export function MarkdownView({ source, className, maxBytes }: MarkdownViewProps): JSX.Element {
  const blocks = useMemo(() => parseMarkdown(source, maxBytes ? { maxBytes } : {}), [source, maxBytes])
  const content = useMemo(() => renderBlocks(blocks, 'md'), [blocks])
  return <div className={`${styles.mdView} ${className ?? ''}`}>{content}</div>
}

/** 按 AST 渲染（供调用方缓存 AST 时使用）。 */
export function renderMarkdownToReact(ast: MdBlock[]): ReactNode[] {
  return renderBlocks(ast, 'md')
}
