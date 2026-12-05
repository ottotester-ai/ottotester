/**
 * `applyPlaywrightReportRewrites` — pins the patches we apply to
 * Playwright's HTML report `index.html` before we serve it. The
 * selectors and literal strings here are tightly coupled to a PW
 * version pinned in this repo's lockfile; tests fail loudly if a
 * future change accidentally drops a patch.
 */
import { describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import * as path from 'node:path'
import { applyPlaywrightReportRewrites } from '../reportRewrites.js'

// Minimal HTML that mirrors the shape of PW's shipped index.html
// (verified against playwright-core's vite/htmlReport bundle).
const PW_INDEX_HTML = `<!DOCTYPE html>
<html>
  <head>
    <meta charset="UTF-8">
    <title>Playwright Test Report</title>
    <script type="module" crossorigin src="./report.js"></script>
    <link rel="stylesheet" crossorigin href="./report.css">
  </head>
  <body>
    <div id='root'></div>
    <!-- inline bundle references "Project: " literal: -->
    <script>var label = "Project: ";</script>
  </body>
</html>`

describe('applyPlaywrightReportRewrites', () => {
  it('relabels "Project: " to "Browser: " (the original rewriter contract)', () => {
    const out = applyPlaywrightReportRewrites(PW_INDEX_HTML)
    expect(out).not.toContain('"Project: "')
    expect(out).toContain('"Browser: "')
  })

  it('rewrites the <title> from "Playwright Test Report" to "Test results"', () => {
    const out = applyPlaywrightReportRewrites(PW_INDEX_HTML)
    expect(out).not.toContain('<title>Playwright Test Report</title>')
    expect(out).toContain('<title>Test results</title>')
  })

  it('injects a chrome-strip <style> block tagged with a data-attribute marker', () => {
    const out = applyPlaywrightReportRewrites(PW_INDEX_HTML)
    expect(out).toContain('data-ottotester="report-chrome-strip"')
    // The selector list is the contract — these classes are the
    // PW header chrome we hide. A future PW upgrade that renames
    // them is the moment to revisit; the test fails loudly here so
    // we catch the drift at PR time, not at runtime.
    expect(out).toContain('.header-view')
    expect(out).toContain('.header-superheader')
    expect(out).toContain('.header-title')
    expect(out).toContain('display: none !important')
  })

  it('hides PW 1.49+ "Copy prompt" AI-debug button (wrapper + button selectors)', () => {
    const out = applyPlaywrightReportRewrites(PW_INDEX_HTML)
    // The wrapper around the Copy prompt button is inline-styled
    // with `position: absolute; right: 16px; padding: 10px; z-index: 1`.
    // Both `right: 16px` and the button's `min-width: 100px` are
    // unique strings in the report bundle (each appears exactly once
    // in the version pinned in this repo's lockfile), so the
    // attribute selectors are precise.
    expect(out).toContain('div[style*="right: 16px"][style*="position: absolute"]')
    // Belt-and-suspenders rule for the button itself, in case a
    // future PW refactor moves the button out of the absolute-
    // positioned wrapper.
    expect(out).toContain('button[style*="min-width: 100px"]')
  })

  it('injects the style just before </head> so it wins the cascade', () => {
    const out = applyPlaywrightReportRewrites(PW_INDEX_HTML)
    const styleIdx = out.indexOf('data-ottotester="report-chrome-strip"')
    const headCloseIdx = out.indexOf('</head>')
    expect(styleIdx).toBeGreaterThan(-1)
    expect(headCloseIdx).toBeGreaterThan(-1)
    // Style precedes </head>; both precede the body content. Order
    // matters: a style placed AFTER </head> would still apply but
    // signals sloppy mutation; we want the head to remain valid.
    expect(styleIdx).toBeLessThan(headCloseIdx)
  })

  it('is idempotent — running twice does not double-inject the style', () => {
    const once = applyPlaywrightReportRewrites(PW_INDEX_HTML)
    const twice = applyPlaywrightReportRewrites(once)
    // Count style-block occurrences via the unique data-attribute.
    const matches = twice.match(/data-ottotester="report-chrome-strip"/g) ?? []
    expect(matches.length).toBe(1)
    // The relabel + title rewrite are also idempotent (literal
    // markers gone after first pass) — confirm no string drift.
    expect(twice).toBe(once)
  })

  it('preserves the React mount point and body structure', () => {
    const out = applyPlaywrightReportRewrites(PW_INDEX_HTML)
    // The rewriter targets the head (title + injected style) and a
    // narrow string literal in the bundle (`"Project: "`). Body
    // STRUCTURE — the React mount point + the closing tags — must
    // remain intact so the SPA can boot. The literal-string mutation
    // inside body scripts is intentional and covered by the relabel
    // test above; this test guards against accidental wholesale
    // body rewrites (e.g. a future patch that uses an overly broad
    // regex and clobbers the mount node).
    expect(out).toContain(`<div id='root'></div>`)
    expect(out).toContain('</body>')
    expect(out).toContain('</html>')
  })
})

// The fixture above can't notice a Playwright upgrade that changes its
// bundle. This reads the report bundle of the Playwright the server
// installs, so a change to what the patches target fails here.
describe('applyPlaywrightReportRewrites on the installed Playwright report', () => {
  const require = createRequire(import.meta.url)
  const playwrightDir = path.dirname(require.resolve('playwright/package.json'))
  const coreDir = path.dirname(require.resolve('playwright-core/package.json', { paths: [playwrightDir] }))
  const bundle = fs.readFileSync(path.join(coreDir, 'lib', 'vite', 'htmlReport', 'report.js'), 'utf8')
  const label = /[`"']Project: [`"']/

  it('relabels the bundle\'s "Project: " label', () => {
    expect(bundle).toMatch(label)
    const out = applyPlaywrightReportRewrites(`<html><head><title>Playwright Test Report</title></head><body><script>${bundle}</script></body></html>`)
    expect(out).not.toMatch(label)
    expect(out).toMatch(/[`"']Browser: [`"']/)
  })

  it('still gives the "Copy prompt" button the width the hiding rule matches', () => {
    expect(bundle).toContain('Copy prompt')
    expect(bundle).toMatch(/children:\w+\?`Copied`:`Copy prompt`/)
    expect(bundle).toContain('style:{minWidth:100}')
  })

  it('still names the header blocks the hiding rule matches', () => {
    for (const cls of ['header-view', 'header-superheader', 'header-title']) expect(bundle).toContain(cls)
  })
})
