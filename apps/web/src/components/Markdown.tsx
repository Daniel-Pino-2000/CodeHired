import { Fragment } from 'react'
import { Link } from 'react-router'
import { parseMarkdown, type Block, type Inline, type ListBlock } from '../utils/markdown.ts'
import styles from './Markdown.module.css'

// The assistant's answers, written in Markdown (#193). Only a safe subset is shown, and only as
// React elements: no HTML from the text is ever rendered, and links go only to http(s) addresses
// (a new tab) or to pages of this site (the same tab, where the conversation is kept).

function Inlines ({ items }: { items: Inline[] }) {
  return items.map((item, index) => {
    if (typeof item === 'string') return <Fragment key={index}>{item}</Fragment>
    switch (item.type) {
      case 'break': return <br key={index} />
      case 'strong': return <strong key={index}><Inlines items={item.children} /></strong>
      case 'em': return <em key={index}><Inlines items={item.children} /></em>
      case 'code': return <code key={index} className={styles.code}>{item.text}</code>
      case 'link':
        return item.href.kind === 'internal'
          ? <Link key={index} to={item.href.path}><Inlines items={item.children} /></Link>
          : (
            <a key={index} href={item.href.url} target='_blank' rel='noopener noreferrer'>
              <Inlines items={item.children} /><span className='visually-hidden'> (opens in a new tab)</span>
            </a>
            )
    }
    return null
  })
}

function List ({ list }: { list: ListBlock }) {
  const items = list.items.map((item, index) => (
    <li key={index}>
      <Inlines items={item.content} />
      {item.lists.map((inner, at) => <List key={at} list={inner} />)}
    </li>
  ))
  return list.ordered
    ? <ol className={styles.list} start={list.start === 1 ? undefined : list.start}>{items}</ol>
    : <ul className={styles.list}>{items}</ul>
}

function BlockView ({ block }: { block: Block }) {
  switch (block.type) {
    case 'paragraph': return <p><Inlines items={block.content} /></p>
    // A heading inside an answer would break the page's outline: it's a bold line instead
    case 'heading': return <p><strong><Inlines items={block.content} /></strong></p>
    case 'list': return <List list={block} />
    case 'code': return <pre className={styles.pre}><code>{block.text}</code></pre>
    case 'rule': return <hr className={styles.rule} />
    case 'table':
      return (
        <table className={styles.table}>
          <thead>
            <tr>{block.header.map((cell, index) => <th key={index} scope='col'><Inlines items={cell} /></th>)}</tr>
          </thead>
          <tbody>
            {block.rows.map((row, index) => (
              <tr key={index}>{block.header.map((_, at) => <td key={at}><Inlines items={row[at] ?? []} /></td>)}</tr>
            ))}
          </tbody>
        </table>
      )
  }
}

export default function Markdown ({ text, className }: { text: string, className?: string }) {
  const blocks = parseMarkdown(text)
  return (
    <div className={className ? `${styles.markdown} ${className}` : styles.markdown}>
      {blocks.map((block, index) => <BlockView key={index} block={block} />)}
    </div>
  )
}
