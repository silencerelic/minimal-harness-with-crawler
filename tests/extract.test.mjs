/**
 * Rule-based extraction tests. They pin title/meta/entity/link behavior and
 * URL canonicalization without touching the network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  canonicalizeUrl,
  extractLinks,
  extractPage,
  htmlToText,
} from '../lib/core/extract/index.js'

test('HTML extraction keeps metadata, readable text, and absolute links', () => {
  const html = `<!doctype html>
    <html>
      <head>
        <title>影之刃零 - 官方</title>
        <meta property="og:site_name" content="S-GAME">
        <meta name="author" content="Team">
        <meta property="article:published_time" content="2026-10-31T08:00:00Z">
        <meta name="description" content="最新消息 &amp; 更新">
        <link rel="canonical" href="/news/1">
        <script>bad()</script>
      </head>
      <body>
        <h1>影之刃零</h1>
        <p>New &amp; improved&nbsp;demo.</p>
        <a href="/news/2#top">Next</a>
        <a href="https://other.example/x">Other</a>
        <a href="javascript:void(0)">Skip</a>
      </body>
    </html>`

  const page = extractPage({
    url: 'https://example.com/news/1',
    body: { kind: 'html', content: html },
    maxTextChars: 1_000,
  })

  assert.equal(page.title, '影之刃零 - 官方')
  assert.equal(page.siteName, 'S-GAME')
  assert.equal(page.author, 'Team')
  assert.equal(page.publishedAt, '2026-10-31T08:00:00Z')
  assert.equal(page.description, '最新消息 & 更新')
  assert.equal(page.canonicalUrl, 'https://example.com/news/1')
  assert.match(page.text, /影之刃零/)
  assert.match(page.text, /New & improved demo\./)
  assert.doesNotMatch(page.text, /bad\(\)/)
  assert.equal(page.textTruncated, false)
  assert.deepEqual(page.links, [
    'https://example.com/news/2',
    'https://other.example/x',
  ])
})

test('canonicalizeUrl removes fragments and tracking parameters', () => {
  assert.equal(
    canonicalizeUrl('https://Example.com/a/?utm_source=x&b=2&a=1#top'),
    'https://example.com/a/?a=1&b=2',
  )
  assert.equal(canonicalizeUrl('/rel', 'ftp://example.com'), undefined)
  assert.equal(canonicalizeUrl('mailto:test@example.com'), undefined)
})

test('plain text extraction uses the first line as its title and caps the body', () => {
  const page = extractPage({
    url: 'https://example.com/log',
    body: { kind: 'text', content: 'First line\n\nBody text that is long' },
    maxTextChars: 10,
  })

  assert.equal(page.title, 'First line')
  assert.equal(page.text, 'First line')
  assert.equal(page.textTruncated, true)
  assert.deepEqual(page.links, [])
})

test('link and text helpers tolerate malformed or empty markup', () => {
  assert.deepEqual(extractLinks('<a href="#only">x</a><a>no href</a>', 'https://example.com'), [])
  assert.equal(htmlToText('<style>.x{}</style><div>Hello</div>'), 'Hello')
})

test('inline tags do not split tokens and common entities decode', () => {
  const page = extractPage({
    url: 'https://example.com/code',
    body: {
      kind: 'html',
      content: '<p>main<code>()</code>;</p><p>A&nbsp;&amp;&hairsp;B&mdash;C</p>',
    },
  })

  assert.equal(page.text, 'main();\nA & B—C')
})

test('article selection drops site chrome and keeps content links', () => {
  const page = extractPage({
    url: 'https://example.com/story',
    body: {
      kind: 'html',
      content: `<html><head><title>Story</title></head><body>
        <header><a href="/home">Home</a><p>Site header</p></header>
        <nav><a href="/nav">Navigation</a></nav>
        <div class="sidebar"><p>Sidebar junk</p><a href="/side">Side</a></div>
        <article>
          <h1>Headline</h1>
          <p>Real <strong>content</strong> stays.</p>
          <a href="/next">Next</a>
        </article>
        <div class="comments"><p>Comment junk</p></div>
        <footer><p>Footer junk</p></footer>
      </body></html>`,
    },
  })

  assert.match(page.text, /Real content stays\./)
  assert.doesNotMatch(page.text, /Site header|Sidebar junk|Comment junk|Footer junk|Navigation/)
  assert.deepEqual(page.links, ['https://example.com/next'])
})

test('main is used when there is no article, and nested noise blocks are removed', () => {
  const page = extractPage({
    url: 'https://example.com/doc',
    body: {
      kind: 'html',
      content: `<body>
        <div class="menu"><div>inner junk</div>more junk</div>
        <main><p>Main body</p><div class="related"><p>Related junk</p></div></main>
        <footer>Footer junk</footer>
      </body>`,
    },
  })

  assert.equal(page.text, 'Main body')
})

test('a marked content container is chosen when there is no article or main', () => {
  const paragraph = 'Real article sentence. '.repeat(20)
  const page = extractPage({
    url: 'https://example.com/post',
    body: {
      kind: 'html',
      content: `<body>
        <div class="nav-bar"><a href="/home">Home</a><span>Menu label</span></div>
        <div class="post-content">
          <h1>Headline</h1>
          <p>${paragraph}</p>
          <a href="/next">Next</a>
        </div>
        <div class="widget"><p>Widget junk</p><a href="/widget">Widget</a></div>
      </body>`,
    },
  })

  assert.match(page.text, /Headline\nReal article sentence\./)
  assert.doesNotMatch(page.text, /Home|Menu label|Widget junk/)
  assert.deepEqual(page.links, ['https://example.com/next'])
})

test('an unclosed noise container keeps its text instead of eating the page', () => {
  const page = extractPage({
    url: 'https://example.com/broken',
    body: { kind: 'html', content: '<div class="sidebar">Content without a closing tag' },
  })

  assert.equal(page.text, 'Content without a closing tag')
})
