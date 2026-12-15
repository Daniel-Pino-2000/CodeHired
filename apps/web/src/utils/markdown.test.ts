import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { parseInline, parseMarkdown, safeHref } from './markdown.ts'

const ORIGIN = 'https://codehired.example'

describe('safeHref', () => {
  test('allows http(s) addresses and paths on this site', () => {
    assert.deepEqual(safeHref('https://example.com/a?b=1', ORIGIN), { kind: 'external', url: 'https://example.com/a?b=1' })
    assert.deepEqual(safeHref('HTTP://example.com', ORIGIN), { kind: 'external', url: 'http://example.com/' })
    assert.deepEqual(safeHref('/jobs/42', ORIGIN), { kind: 'internal', path: '/jobs/42' })
    assert.deepEqual(safeHref('/search?q=react#top', ORIGIN), { kind: 'internal', path: '/search?q=react#top' })
    assert.deepEqual(safeHref(`${ORIGIN}/jobs/7`, ORIGIN), { kind: 'internal', path: '/jobs/7' })
  })

  test('drops every other scheme and paths that lead to another site', () => {
    for (const href of [
      'javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' javascript:alert(1)', 'java\tscript:alert(1)',
      'data:text/html,<script>alert(1)</script>', 'vbscript:x', 'mailto:a@b.c', 'file:///etc/passwd',
      '//evil.example/x', '/\\evil.example', '/\t/evil.example', 'jobs/1', '#top', ''
    ]) {
      assert.equal(safeHref(href, ORIGIN), null, href)
    }
  })
})

describe('parseInline', () => {
  test('reads bold, italic and inline code', () => {
    assert.deepEqual(parseInline('**Fit:** 0 / 100'), [{ type: 'strong', children: ['Fit:'] }, ' 0 / 100'])
    assert.deepEqual(parseInline('an *odd* and _plain_ `score_fit`'), [
      'an ', { type: 'em', children: ['odd'] }, ' and ', { type: 'em', children: ['plain'] }, ' ', { type: 'code', text: 'score_fit' }
    ])
    assert.deepEqual(parseInline('***both***'), [{ type: 'strong', children: [{ type: 'em', children: ['both'] }] }])
    assert.deepEqual(parseInline('__bold__'), [{ type: 'strong', children: ['bold'] }])
  })

  test('leaves what is not Markdown as it is', () => {
    assert.deepEqual(parseInline('2 * 3 * 4'), ['2 * 3 * 4'])
    assert.deepEqual(parseInline('snake_case_name and **unclosed'), ['snake_case_name and **unclosed'])
    assert.deepEqual(parseInline('a \\*literal\\* star'), ['a *literal* star'])
    assert.deepEqual(parseInline('`code with **stars**`'), [{ type: 'code', text: 'code with **stars**' }])
    assert.deepEqual(parseInline('<img src=x onerror=alert(1)>'), ['<img src=x onerror=alert(1)>'])
  })

  test('reads links and bare addresses, and keeps only the words of a link that is not allowed', () => {
    assert.deepEqual(parseInline('[the job](/jobs/42)'), [{ type: 'link', href: { kind: 'internal', path: '/jobs/42' }, children: ['the job'] }])
    assert.deepEqual(parseInline('[**Acme**](https://acme.example "Acme")'), [
      { type: 'link', href: { kind: 'external', url: 'https://acme.example/' }, children: [{ type: 'strong', children: ['Acme'] }] }
    ])
    assert.deepEqual(parseInline('[x](javascript:alert(1))'), ['x'])
    assert.deepEqual(parseInline('[x](data:text/html,hi) done'), ['x', ' done'])
    assert.deepEqual(parseInline('See https://acme.example/jobs (or <https://b.example>).'), [
      'See ',
      { type: 'link', href: { kind: 'external', url: 'https://acme.example/jobs' }, children: ['https://acme.example/jobs'] },
      ' (or ',
      { type: 'link', href: { kind: 'external', url: 'https://b.example/' }, children: ['https://b.example'] },
      ').'
    ])
  })

  test('a line break stays a line break', () => {
    assert.deepEqual(parseInline('one\ntwo'), ['one', { type: 'break' }, 'two'])
  })
})

describe('parseMarkdown', () => {
  test('reads the answer seen on production into paragraphs and a list', () => {
    const answer = '**Fit:** 0 / 100 – not a good match.\n\n**Why:**\n- **Level mismatch:** the role asks for a senior developer.\n- **Technologies:** it uses Go, which your profile lacks.'
    assert.deepEqual(parseMarkdown(answer), [
      { type: 'paragraph', content: [{ type: 'strong', children: ['Fit:'] }, ' 0 / 100 – not a good match.'] },
      { type: 'paragraph', content: [{ type: 'strong', children: ['Why:'] }] },
      {
        type: 'list',
        ordered: false,
        start: 1,
        items: [
          { content: [{ type: 'strong', children: ['Level mismatch:'] }, ' the role asks for a senior developer.'], lists: [] },
          { content: [{ type: 'strong', children: ['Technologies:'] }, ' it uses Go, which your profile lacks.'], lists: [] }
        ]
      }
    ])
  })

  test('nests lists by indent and keeps the first number', () => {
    const blocks = parseMarkdown('3. Three\n   - a\n   - b\n4. Four\n\n* other')
    assert.equal(blocks.length, 2)
    const [numbered, bullets] = blocks
    assert.ok(numbered?.type === 'list' && bullets?.type === 'list')
    assert.equal(numbered.ordered, true)
    assert.equal(numbered.start, 3)
    assert.equal(numbered.items.length, 2)
    assert.deepEqual(numbered.items[0]?.lists[0]?.items.map((item) => item.content), [['a'], ['b']])
    assert.equal(bullets.ordered, false)
  })

  test('reads headings, rules, code blocks and tables', () => {
    const blocks = parseMarkdown('## Best matches\n---\n```\n<b>raw</b>\n```\n| Job | Fit |\n|---|:-:|\n| Acme | **80** |')
    assert.deepEqual(blocks, [
      { type: 'heading', content: ['Best matches'] },
      { type: 'rule' },
      { type: 'code', text: '<b>raw</b>' },
      { type: 'table', header: [['Job'], ['Fit']], rows: [[['Acme'], [{ type: 'strong', children: ['80'] }]]] }
    ])
  })

  test('a plain answer is one paragraph', () => {
    assert.deepEqual(parseMarkdown('One remote Python job.'), [{ type: 'paragraph', content: ['One remote Python job.'] }])
  })
})
