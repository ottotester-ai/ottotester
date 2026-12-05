/**
 * HTML extraction + remote-type resolution tests.
 *
 *   - `extractHtml`: main-content (Readability) keeps the article body
 *     and `<title>`; nav / footer / cookie-banner boilerplate is
 *     dropped; an empty/script-only page throws `EmptyExtractionError`.
 *   - `resolveRemoteDocumentType`: the Content-Type → extension →
 *     magic-byte precedence, including the mislabel-tolerance cases,
 *     telling Word from Excel and other Office zips by their content
 *     types, and the unsupported fallthrough.
 */
import { describe, it, expect } from 'vitest'
import {
  extractHtml,
  resolveRemoteDocumentType,
  EmptyExtractionError,
  READABILITY_EXTRACTOR,
  PAGE_TEXT_EXTRACTOR,
} from '../index.js'
import { makeDocx, makePptx, makeWorkbook, XLSX_MIME } from './_officeFiles.js'

const ARTICLE_HTML = `<!doctype html>
<html>
<head><title>Search Requirements — QA Space</title></head>
<body>
  <nav id="site-nav"><a href="/">Home</a><a href="/pricing">Pricing</a></nav>
  <div class="cookie-banner">We use cookies. Accept all cookies to continue.</div>
  <article>
    <h1>Trademark search requirements</h1>
    <p>The search box must accept a mark and return matching registrations within two seconds. Users can filter by class and by status. Every result links to its full record, and the record page shows the owner, the filing date, and the current legal status of the mark.</p>
    <p>Search is case-insensitive and tolerant of extra whitespace. Partial matches are ranked below exact matches. The results table paginates at fifty rows and remembers the operator's chosen page size between visits.</p>
    <p>When no matches are found, the app shows a clear empty state with a suggestion to broaden the query. The suggestion offers to drop the class filter and re-run the search across every class at once.</p>
    <p>Every search the operator runs is written to an audit log with the query text, the timestamp, and the signed-in user, so a compliance reviewer can reconstruct exactly what was searched and when.</p>
  </article>
  <footer>© 2026 Acme. All rights reserved. Privacy policy. Terms of service.</footer>
</body>
</html>`

describe('extractHtml — main content', () => {
  it('keeps the article body and title, drops nav/footer/cookie boilerplate', () => {
    const { text, title } = extractHtml(ARTICLE_HTML, { url: 'https://wiki.acme.com/qa/search' })
    expect(title).toMatch(/Search Requirements/i)
    // Body signal is present…
    expect(text).toMatch(/matching registrations within two seconds/i)
    expect(text).toMatch(/clear empty state/i)
    // …and the site chrome is gone.
    expect(text).not.toMatch(/Accept all cookies/i)
    expect(text).not.toMatch(/All rights reserved/i)
    expect(text).not.toMatch(/Pricing/i)
  })

  it('falls back to body text when Readability finds no article', () => {
    const bare = '<html><body><div>Just one line of prose, no article structure at all here.</div></body></html>'
    const { text } = extractHtml(bare, { url: 'https://x.test/' })
    expect(text).toMatch(/Just one line of prose/i)
  })

  it('does not leak script/style content into the fallback text', () => {
    const withScript =
      '<html><body><script>var secret = "do-not-save-this";</script>' +
      '<style>.x{color:red}</style><p>Visible copy.</p></body></html>'
    const { text } = extractHtml(withScript, { url: 'https://x.test/' })
    expect(text).toMatch(/Visible copy/i)
    expect(text).not.toMatch(/do-not-save-this/i)
  })

  it('throws EmptyExtractionError on a page with no readable text', () => {
    const empty = '<html><head><title></title></head><body><script>1+1</script></body></html>'
    expect(() => extractHtml(empty, { url: 'https://x.test/' })).toThrow(EmptyExtractionError)
  })

  it('saves exactly the text it saved before the short-page reading was added', () => {
    // Recorded from the reader as it was. Line endings are compared as
    // \n, since the fixture's own follow the checkout.
    const { text } = extractHtml(ARTICLE_HTML, { url: 'https://wiki.acme.com/qa/search' })
    expect(text.replace(/\r\n/g, '\n')).toBe([
      'Trademark search requirements',
      '    The search box must accept a mark and return matching registrations within two seconds. Users can filter by class and by status. Every result links to its full record, and the record page shows the owner, the filing date, and the current legal status of the mark.',
      "    Search is case-insensitive and tolerant of extra whitespace. Partial matches are ranked below exact matches. The results table paginates at fifty rows and remembers the operator's chosen page size between visits.",
      '    When no matches are found, the app shows a clear empty state with a suggestion to broaden the query. The suggestion offers to drop the class filter and re-run the search across every class at once.',
      '    Every search the operator runs is written to an audit log with the query text, the timestamp, and the signed-in user, so a compliance reviewer can reconstruct exactly what was searched and when.',
    ].join('\n'))
  })

  it('tags an article it keeps as read by Readability', () => {
    expect(READABILITY_EXTRACTOR).toBe('readability@0.x')
    expect(extractHtml(ARTICLE_HTML, { url: 'https://wiki.acme.com/qa/search' }).extractorVersion).toBe(READABILITY_EXTRACTOR)
  })

  it('keeps an article inside <main> as Readability reads it, without the main area\'s other links', () => {
    const html = ARTICLE_HTML
      .replace('<article>', '<main><article>')
      .replace('</article>', '</article><ul class="related"><li>Related: pricing plans</li><li>Related: release notes</li></ul></main>')
    const { text } = extractHtml(html, { url: 'https://wiki.acme.com/qa/search' })
    expect(text).toMatch(/matching registrations within two seconds/)
    expect(text).not.toMatch(/Related:/)
  })
})

/** A trimmed copy of https://tmsearch.uspto.gov/help as the browser draws
 * it (a US government work): the government banner and the site's header
 * and menus inside a role="banner" header, a short content area with the
 * search bar and two help links, the footer, and the chat button. No
 * <main>, and not an article. */
const USPTO_HELP_HTML = `<!doctype html>
<html lang="en"><head><title>Trademark search</title></head>
<body><app-root><div class="main-navigation-container">
<header role="banner" id="global-header">
  <app-header-banner><section class="banner"><div class="accordion">
    <div class="d-sm-none">An official website of the United States government <i class="material-icons">keyboard_arrow_down</i></div>
    <div id="gov-banner-light" class="banner-content collapse">
      <p><strong>Official websites use .gov</strong> A <strong>.gov</strong> website belongs to an official government organization in the United States.</p>
      <p><strong>Secure .gov websites use HTTPS</strong> A <strong>lock</strong> ( <i class="material-icons">lock</i> ) or <strong>https://</strong> means you’ve safely connected to the .gov website. Share sensitive information only on official, secure websites.</p>
    </div>
  </div></section></app-header-banner>
  <app-header>
    <div class="uspto-header-top"><nav class="navbar navbar-expand-lg">
      <a class="uspto-logo" href="https://www.uspto.gov">United States Patent and Trademark Office</a>
      <div class="ms-auto d-flex"><a href="https://patentcenter.uspto.gov">Patent Center</a><a href="https://ppubs.uspto.gov">Search with Patent Public Search</a><a href="https://tsdr.uspto.gov">Check filing status</a></div>
    </nav></div>
    <div class="uspto-header-middle"><a class="navbar-brand" href="/">Trademark search</a></div>
  </app-header>
  <app-subheader><nav class="navbar navbar-expand-md"><div role="navigation"><a href="/">Home</a></div><a role="button" class="help-button">Help</a></nav></app-subheader>
</header>
<app-search>
  <app-search-bar><div class="container-fluid print-hide"><form role="search"><div class="search-bar input-group">
    <div class="mat-mdc-select-value"><span class="mat-mdc-select-min-line">Wordmark</span></div>
    <input type="text" id="searchbar" aria-label="Search trademarks" placeholder="Search for marks that contain a specific word">
    <button type="button" class="btn btn-primary"><i class="material-icons">search</i></button>
  </div></form></div></app-search-bar>
  <app-search-information><div class="container-fluid pt-4 pb-4"><div class="row justify-content-center">
    <div class="col-4 text-center p-2"><a role="button" aria-label="Help" href="/?page=help"><div class="text-align-center"><i class="material-icons text-primary">help</i><div class="h4 clickable pt-1"> Help </div></div></a><p>Answers to frequently asked questions</p></div>
    <div class="col-4 text-center p-2"><a role="button" aria-label="Announcements" href="/?page=announcements"><div class="text-align-center"><i class="material-icons text-primary">campaign</i><div class="h4 clickable pt-1"> Announcements </div></div></a><p> Important notifications, announcements and release notes </p></div>
  </div></div></app-search-information>
</app-search>
<app-footer><footer id="modern-footer">
  <div id="modern-footer-top"><p>Receive updates from the USPTO</p><label>Enter your email to subscribe or update your preferences</label><button>Subscribe</button></div>
  <div id="modern-footer-bottom"><p>USPTO - United States Patent and Trademark Office</p><p>Follow us</p></div>
</footer></app-footer>
</div></app-root>
<div class="cdk-overlay-container"><button id="chatButtonDesktop">Need help? Ask the USPTO Virtual Assistant!</button></div>
</body></html>`

describe('extractHtml — a short page that is not an article', () => {
  it("saves the USPTO help page's own text, not the government banner", () => {
    const { text, title } = extractHtml(USPTO_HELP_HTML, { url: 'https://tmsearch.uspto.gov/help' })
    expect(title).toBe('Trademark search')
    expect(text).toContain('Answers to frequently asked questions')
    expect(text).toContain('Announcements')
    expect(text).not.toContain('An official website of the United States government')
    expect(text).not.toContain('Patent Center')
    expect(text).not.toContain('Receive updates from the USPTO')
  })

  it("tags a page's own text as read by the page reader, not Readability", () => {
    expect(PAGE_TEXT_EXTRACTOR).toBe('page-text@1')
    expect(extractHtml(USPTO_HELP_HTML, { url: 'https://tmsearch.uspto.gov/help' }).extractorVersion).toBe(PAGE_TEXT_EXTRACTOR)
  })

  it("saves a short content area's text, without the header, menu and footer around it", () => {
    const html = '<html><body><header>Acme Corp</header><nav><a href="/">Home</a><a href="/pricing">Pricing</a></nav>'
      + '<div class="content"><h1>Help</h1><p>Reset your password from the sign-in page.</p></div>'
      + '<footer>© 2026 Acme</footer></body></html>'
    expect(extractHtml(html, { url: 'https://x.test/help' }).text).toBe('Help\nReset your password from the sign-in page.')
  })

  it('saves the text of <main>, when the page has one', () => {
    const html = '<html><body><header>Acme Corp</header><main><h1>Index</h1><ul><li>Orders</li><li>Invoices</li></ul></main>'
      + '<aside>Try our new app</aside></body></html>'
    expect(extractHtml(html, { url: 'https://x.test/' }).text).toBe('Index\nOrders\nInvoices')
  })

  it('reads role="main" the same as <main>', () => {
    const html = '<html><body><nav>Home</nav><div role="main"><p>Order history</p></div><div>Ads</div></body></html>'
    expect(extractHtml(html, { url: 'https://x.test/' }).text).toBe('Order history')
  })

  it('moves past an empty <main> to the rest of the page', () => {
    const html = '<html><body><header>Acme Corp</header><main></main><div>Useful help</div></body></html>'
    expect(extractHtml(html, { url: 'https://x.test/' }).text).toBe('Useful help')
  })

  it('keeps the header of a section on the page, which is not the site header', () => {
    const html = '<html><body><header>Acme Corp</header>'
      + '<section><header><h2>Opening hours</h2></header><p>Open 9 to 5.</p></section></body></html>'
    expect(extractHtml(html, { url: 'https://x.test/' }).text).toBe('Opening hours\nOpen 9 to 5.')
  })

  it('saves the whole body of a page made only of a header, menu and footer', () => {
    const html = '<html><body><header>Acme Corp</header><nav><a href="/">Home</a></nav><footer>Contact us</footer></body></html>'
    expect(extractHtml(html, { url: 'https://x.test/' }).text).toBe('Acme Corp\nHome\nContact us')
  })

  it("keeps a page's menu when Readability's pick is long but the page isn't an article", () => {
    // Readability returns the 528-character notice alone and drops the
    // menu of links; its own check says the page is not an article, so the
    // page's own area is read instead.
    const notice = 'This service is provided for authorized use only, and all activity on it may be recorded, reviewed and reported to the proper authorities. By continuing, you agree that your use of this service is subject to the terms of use, the privacy statement, the accessibility statement, the records retention schedule and every other policy the agency publishes, as each may be updated from time to time without notice, and that you have read, understood and accepted all of them in full. Questions about this notice go to the help desk.'
    const html = `<html><body><header>Acme</header><div id="page"><div class="notice-wrap"><div class="notice"><p>${notice}</p></div></div>`
      + '<div class="content"><ul><li><a href="/help">Order help</a></li><li><a href="/faq">Returns FAQ</a></li></ul></div></div></body></html>'
    expect(extractHtml(html, { url: 'https://x.test/' }).text).toBe(`${notice}\nOrder help\nReturns FAQ`)
  })

  it("reads the page's own area when Readability's article is under 500 characters", () => {
    // Readability calls this an article but returns only the 274-character
    // paragraph, under its own threshold, so the aside is kept too.
    const para = 'Each order shows its number, its date, its total and its delivery status, and every line links to the full order page where the items, the address and the payment are listed. Orders older than two years move to the archive, which keeps them searchable by number and by date.'
    const html = `<html><body><header><a href="/">Acme Shop</a></header><article><p>${para}</p></article>`
      + '<aside><p>Ask us about gift cards.</p></aside><footer>Contact</footer></body></html>'
    expect(extractHtml(html, { url: 'https://x.test/' }).text).toBe(`${para}\nAsk us about gift cards.`)
  })

  it('reads a list of 10,000 links in well under two seconds', () => {
    // Reading an element's children once per child made this take about
    // eight seconds, inside the request that adds the link. Measured at
    // about 0.2 seconds once read once per element.
    const html = `<html><body><header>Acme</header><ul>${Array.from({ length: 10_000 }, (_, i) => `<li>Item ${i}</li>`).join('')}</ul></body></html>`
    const started = performance.now()
    const { text } = extractHtml(html, { url: 'https://x.test/' })
    expect(performance.now() - started).toBeLessThan(2000)
    expect(text.split('\n')).toHaveLength(10_000)
  }, 30_000)

  it('keeps neighboring list items apart', () => {
    const html = '<html><body><ul><li>Wordmark search help</li><li>Answers</li></ul></body></html>'
    expect(extractHtml(html, { url: 'https://x.test/' }).text.split('\n')).toEqual(['Wordmark search help', 'Answers'])
  })
})

const DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

describe('resolveRemoteDocumentType — .csv links', () => {
  it('reads a link served as text/csv as CSV, whatever its address', async () => {
    for (const contentType of ['text/csv; charset=utf-8', 'application/csv']) {
      const r = await resolveRemoteDocumentType({ contentType, url: 'https://x/export', bytes: Buffer.from('a,b') })
      expect(r).toMatchObject({ kind: 'file', filename: 'document.csv', mimeType: 'text/csv' })
    }
  })

  it('reads a .csv address as CSV when the server sends no more specific type', async () => {
    for (const contentType of ['text/plain', 'application/octet-stream', '']) {
      const r = await resolveRemoteDocumentType({ contentType, url: 'https://x/cases.csv', bytes: Buffer.from('a,b') })
      expect(r).toMatchObject({ kind: 'file', filename: 'document.csv', mimeType: 'text/csv' })
    }
  })

  it('still reads a .csv address served as a web page as a web page', async () => {
    const r = await resolveRemoteDocumentType({ contentType: 'text/html', url: 'https://x/cases.csv', bytes: Buffer.from('<html>') })
    expect(r).toEqual({ kind: 'html' })
  })
})

describe('resolveRemoteDocumentType — precedence', () => {
  it('routes text/html to the HTML reader', async () => {
    expect(
      await resolveRemoteDocumentType({ contentType: 'text/html; charset=utf-8', url: 'https://x/', bytes: Buffer.from('') }),
    ).toEqual({ kind: 'html' })
  })

  it('routes a PDF content-type to the file extractor', async () => {
    const r = await resolveRemoteDocumentType({ contentType: 'application/pdf', url: 'https://x/spec', bytes: Buffer.from('') })
    expect(r).toMatchObject({ kind: 'file', mimeType: 'application/pdf' })
  })

  it('falls back to the URL extension when the content-type is octet-stream', async () => {
    const r = await resolveRemoteDocumentType({
      contentType: 'application/octet-stream',
      url: 'https://files.x/report.pdf',
      bytes: Buffer.from(''),
    })
    expect(r).toMatchObject({ kind: 'file', mimeType: 'application/pdf' })
  })

  it('honors a Markdown extension the server mislabeled as text/plain via magic/ext', async () => {
    const r = await resolveRemoteDocumentType({
      contentType: 'application/octet-stream',
      url: 'https://x/readme.md',
      bytes: Buffer.from('# hi'),
    })
    expect(r).toMatchObject({ kind: 'file', mimeType: 'text/markdown' })
  })

  it('lets a .feature URL served as text/plain resolve by extension, not straight to .txt', async () => {
    const r = await resolveRemoteDocumentType({
      contentType: 'text/plain; charset=utf-8',
      url: 'https://x/checkout.feature',
      bytes: Buffer.from('Feature: checkout'),
    })
    expect(r).toMatchObject({ kind: 'file', mimeType: 'text/plain', filename: 'document.feature' })
  })

  it('defaults extensionless text/plain to .txt', async () => {
    const r = await resolveRemoteDocumentType({
      contentType: 'text/plain',
      url: 'https://x/notes',
      bytes: Buffer.from('just some plain notes'),
    })
    expect(r).toMatchObject({ kind: 'file', filename: 'document.txt' })
  })

  it('falls back to the %PDF magic byte when type + extension are unhelpful', async () => {
    const r = await resolveRemoteDocumentType({
      contentType: '',
      url: 'https://x/download?id=42',
      bytes: Buffer.from('%PDF-1.7\n...'),
    })
    expect(r).toMatchObject({ kind: 'file', mimeType: 'application/pdf' })
  })

  it('detects a DOCX from the zip signature and its content types', async () => {
    const r = await resolveRemoteDocumentType({
      contentType: '',
      url: 'https://x/download',
      bytes: await makeDocx('Requirements'),
    })
    expect(r).toMatchObject({ kind: 'file', mimeType: DOCX_MIME, filename: 'document.docx' })
  })

  it('routes an Excel content-type to the file extractor', async () => {
    const r = await resolveRemoteDocumentType({ contentType: XLSX_MIME, url: 'https://x/export', bytes: Buffer.from('') })
    expect(r).toMatchObject({ kind: 'file', mimeType: XLSX_MIME, filename: 'document.xlsx' })
  })

  it('reads an .xlsx address as Excel when the content-type is octet-stream', async () => {
    const r = await resolveRemoteDocumentType({
      contentType: 'application/octet-stream',
      url: 'https://files.x/requirements.xlsx',
      bytes: Buffer.from(''),
    })
    expect(r).toMatchObject({ kind: 'file', mimeType: XLSX_MIME })
  })

  it('detects an XLSX from the zip signature and its content types, not as Word', async () => {
    const r = await resolveRemoteDocumentType({
      contentType: 'application/octet-stream',
      url: 'https://x/download?id=7',
      bytes: await makeWorkbook([{ name: 'Requirements', rows: [['ID']] }]),
    })
    expect(r).toMatchObject({ kind: 'file', mimeType: XLSX_MIME, filename: 'document.xlsx' })
  })

  it('refuses a zip that is PowerPoint, macro-enabled Excel or Word, or a plain archive', async () => {
    const zips = [
      await makePptx(),
      await makeWorkbook([{ name: 'S', rows: [['x']] }], { macroEnabled: true }),
      await makeDocx('x', { macroEnabled: true }),
      Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]),
    ]
    for (const bytes of zips) {
      expect(await resolveRemoteDocumentType({ contentType: '', url: 'https://x/download', bytes })).toEqual({
        kind: 'unsupported',
      })
    }
  })

  it('detects HTML from a <!doctype html> body sniff', async () => {
    const r = await resolveRemoteDocumentType({
      contentType: '',
      url: 'https://x/page',
      bytes: Buffer.from('\n  <!DOCTYPE html><html>...'),
    })
    expect(r).toEqual({ kind: 'html' })
  })

  it('refuses an unsupported type', async () => {
    const r = await resolveRemoteDocumentType({
      contentType: 'image/png',
      url: 'https://x/logo.png',
      bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    })
    expect(r).toEqual({ kind: 'unsupported' })
  })
})
