/**
 * The docs build step for a copy served under a base path (the self-hosted
 * image's `/docs/`): it adds the base to authored links, and its check
 * catches every way the copy could send a reader or a browser elsewhere.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { addBaseToHtml, withBase } from '../../apps/docs/src/lib/baseLinks.mjs'
import { addBase, problemsIn } from '../../apps/docs/scripts/serve-under-base.mjs'

test('withBase puts the base in front of docs-root links only', () => {
  assert.equal(withBase('/quickstart/', '/docs'), '/docs/quickstart/')
  assert.equal(withBase('/variants#add-a-variant', '/docs/'), '/docs/variants#add-a-variant')
  for (const kept of ['/docs/quickstart/', '/docs', '/docs#top', '//cdn.example.com/x.js', 'https://example.com/', '#step-3', 'quickstart']) {
    assert.equal(withBase(kept, '/docs'), kept, kept)
  }
  assert.equal(withBase('/docsearch/', '/docs'), '/docs/docsearch/')
  assert.equal(withBase('/quickstart/', '/'), '/quickstart/', 'the public site at the root is unchanged')
})

test('addBaseToHtml rewrites href and src, and leaves the root build alone', () => {
  const html = '<a href="/quickstart/">Q</a><img src="/favicon.svg"><a href="/docs/faq/">F</a><a href="https://x.example/">X</a>'
  assert.equal(addBaseToHtml(html, '/docs'),
    '<a href="/docs/quickstart/">Q</a><img src="/docs/favicon.svg"><a href="/docs/faq/">F</a><a href="https://x.example/">X</a>')
  assert.equal(addBaseToHtml(html, '/'), html)
})

test('addBaseToHtml also rewrites data, poster and each srcset address', () => {
  const html = '<object data="/a.pdf"></object><video poster="/p.png"></video><img srcset="/s.png 1x, /docs/t.png 2x, https://x.example/u.png 3x">'
  assert.equal(addBaseToHtml(html, '/docs'),
    '<object data="/docs/a.pdf"></object><video poster="/docs/p.png"></video><img srcset="/docs/s.png 1x, /docs/t.png 2x, https://x.example/u.png 3x">')
})

function builtCopy() {
  const root = mkdtempSync(path.join(tmpdir(), 'otto-docs-'))
  const write = (rel, body) => {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    writeFileSync(path.join(root, rel), body)
  }
  write('index.html', '<link rel="stylesheet" href="/docs/_astro/site.css"><a href="/quickstart/">Q</a><a href="faq/">F</a><a href="https://nodejs.org/">Node</a>')
  write('quickstart/index.html', '<a href="/docs/">Home</a><a href="../faq/#top">F</a><a href="mailto:a@example.com">Mail</a>')
  write('faq/index.html', '<p>FAQ</p>')
  write('_astro/site.css', 'body{background:url(/docs/_astro/bg.png)}')
  write('_astro/bg.png', 'png')
  write('pagefind/pagefind-entry.json', '{"version":"1.5.2","languages":{"en":{"hash":"en_1","wasm":"en","page_count":3}}}')
  return root
}

test('a good copy has no problems once the base is added', () => {
  const root = builtCopy()
  try {
    assert.equal(addBase(root, '/docs'), 1)
    assert.match(readFileSync(path.join(root, 'index.html'), 'utf8'), /href="\/docs\/quickstart\/"/)
    assert.deepEqual(problemsIn(root, '/docs'), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the check names each way a copy can go wrong', () => {
  const root = builtCopy()
  try {
    addBase(root, '/docs')
    // Written after the base step, as if it had been missed or a page
    // shipped something it should not.
    writeFileSync(path.join(root, 'faq', 'index.html'), [
      '<a href="/docs/no-such-page/">gone</a>',
      '<a href="/settings">app</a>',
      '<a href="https://docs.ottotester.ai/quickstart/">public</a>',
      '<script src="https://cdn.example.com/tracker.js"></script>',
      '<link rel="icon" href="//cdn.example.com/icon.png">',
      '<object data="https://cdn.example.com/form.pdf"></object>',
      '<img srcset="/docs/_astro/bg.png 1x, https://cdn.example.com/big.png 2x">',
      '<video poster="https://cdn.example.com/still.png"></video>',
    ].join(''))
    writeFileSync(path.join(root, '_astro', 'site.css'), '@font-face{src:url(https://fonts.example.com/f.woff2)}')
    writeFileSync(path.join(root, 'install.sh'), '#!/bin/sh')
    writeFileSync(path.join(root, 'pagefind', 'pagefind-entry.json'), '')
    const problems = problemsIn(root, '/docs')
    const expected = [
      /install\.sh is in the built docs/,
      /The search index is broken/,
      /\/docs\/no-such-page\/, which matches no built page/,
      /\/settings, which is outside \/docs\/ and would open the app/,
      /links to the public docs site/,
      /loads https:\/\/cdn\.example\.com\/tracker\.js from another host/,
      /loads \/\/cdn\.example\.com\/icon\.png from another host/,
      /loads https:\/\/cdn\.example\.com\/form\.pdf from another host/,
      /loads https:\/\/cdn\.example\.com\/big\.png from another host/,
      /loads https:\/\/cdn\.example\.com\/still\.png from another host/,
      /loads https:\/\/fonts\.example\.com\/f\.woff2 from another host/,
    ]
    for (const pattern of expected) assert.ok(problems.some((p) => pattern.test(p)), `${pattern} in:\n${problems.join('\n')}`)
    assert.equal(problems.length, expected.length, problems.join('\n'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the check stops a copy whose search index is missing, or names no language', () => {
  for (const [what, setUp, pattern] of [
    ['missing', (root) => rmSync(path.join(root, 'pagefind'), { recursive: true }), /The search index is missing/],
    ['not JSON', (root) => writeFileSync(path.join(root, 'pagefind', 'pagefind-entry.json'), '{"version":'), /The search index is broken/],
    ['no language', (root) => writeFileSync(path.join(root, 'pagefind', 'pagefind-entry.json'), '{"version":"1.5.2","languages":{}}'), /The search index is broken/],
  ]) {
    const root = builtCopy()
    try {
      addBase(root, '/docs')
      setUp(root)
      const problems = problemsIn(root, '/docs')
      assert.ok(problems.some((p) => pattern.test(p)), `${what}: ${problems.join('\n')}`)
      assert.equal(problems.length, 1, `${what}: ${problems.join('\n')}`)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
})
