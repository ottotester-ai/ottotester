/**
 * The scan's sign-in answer: `true`, `false`, or `null` when it couldn't
 * tell.
 *
 * The scan has no browser (ADR 0020), so it never sees a form a page's
 * own scripts draw. A page with almost no text that loads a script file
 * may have such a form, and saving "no sign-in" for it stated a guess as
 * a fact. These tests pin the rule's edges: how many sign-in fields, how
 * much text, and what kind of script.
 *
 * The OrangeHRM page is the reported case: its login page, as the demo
 * app serves it, is 189 characters of text, two classic script tags and
 * an `<auth-login>` element.
 */
import { beforeEach, describe, it, expect, vi } from 'vitest'
import { answerEveryDownload } from './_scanDownload.js'

const hoisted = vi.hoisted(() => ({ callLlmMock: vi.fn() }))

// The scan-level cases at the end run the whole scan, so its model
// calls, tracing and agent config are mocked, and its download answers
// from the shared stand-in. The rule's own cases don't touch any of it.
const download = vi.hoisted(() => ({ fetchRemoteDocument: vi.fn() }))
vi.mock('@server/infrastructure/urlFetch/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/infrastructure/urlFetch/index.js')>()),
  fetchRemoteDocument: download.fetchRemoteDocument,
}))
vi.mock('@server/infrastructure/llm/index.js', () => ({ callLlm: hoisted.callLlmMock }))
vi.mock('@server/infrastructure/search/searchProvider.js', () => ({
  getSearchProvider: () => null,
  _resetSearchProviderForTest: vi.fn(),
}))
vi.mock('@server/infrastructure/observability/index.js', () => ({
  getProvider: () => ({ startScanTrace: () => null, endScanTrace: () => {} }),
}))
vi.mock('../resolveAgentConfig.js', () => ({
  resolveAgentConfig: () => ({ provider: 'openai', model: 'gpt-4o-mini', source: 'env', temperature: 0 }),
}))

const { authRequiredFromForTests: authRequiredFrom, scanVariantUrl } = await import(
  '@server/application/agents/scanner.js'
)

/** A page whose text, once tags and scripts are stripped, is `chars` long. */
function page({ chars, scripts = '', body = '' }: { chars: number; scripts?: string; body?: string }): string {
  return `<html><head>${scripts}</head><body>${body}<p>${'x'.repeat(chars)}</p></body></html>`
}

const EXTERNAL_CLASSIC = '<script src="/web/dist/js/app.js"></script>'
const EXTERNAL_MODULE = '<script type="module" src="/assets/index-abc.js"></script>'
const INLINE = '<script>window.app = {}</script>'

const ORANGEHRM_LOGIN = `<!DOCTYPE html><html lang="en"><head>
<meta charset="utf-8"><title>OrangeHRM</title>
<script type="text/javascript">window.appGlobal = { baseUrl: "/web/index.php" }</script>
</head><body><noscript><strong>We're sorry but OrangeHRM doesn't work properly without JavaScript enabled. Please enable it to continue.</strong></noscript>
<div id="app"><auth-login :token="'abc'" :is-demo-mode="true"></auth-login></div>
<script src="/web/dist/js/chunk-vendors.js?v=1"></script>
<script src="/web/dist/js/app.js?v=1"></script>
</body></html>`

describe('the scan sign-in answer', () => {
  it("can't tell on the OrangeHRM login page, which its scripts draw", () => {
    expect(authRequiredFrom(ORANGEHRM_LOGIN, 0)).toBeNull()
  })

  describe('by how many sign-in fields were seen', () => {
    const thinScripted = page({ chars: 100, scripts: EXTERNAL_CLASSIC })

    it('is a sign-in at two fields, whatever the page looks like', () => {
      expect(authRequiredFrom(thinScripted, 2)).toBe(true)
      expect(authRequiredFrom(page({ chars: 5000 }), 2)).toBe(true)
    })

    it("can't tell at one field or none on a thin page with a script file", () => {
      expect(authRequiredFrom(thinScripted, 1)).toBeNull()
      expect(authRequiredFrom(thinScripted, 0)).toBeNull()
    })
  })

  describe('by how much text the page has', () => {
    it("can't tell at 1,499 characters", () => {
      expect(authRequiredFrom(page({ chars: 1499, scripts: EXTERNAL_CLASSIC }), 0)).toBeNull()
    })

    it('is no sign-in at 1,500 characters, the same line the login-wall check draws', () => {
      expect(authRequiredFrom(page({ chars: 1500, scripts: EXTERNAL_CLASSIC }), 0)).toBe(false)
    })
  })

  describe('by what kind of script the page loads', () => {
    it("can't tell with a classic script file", () => {
      expect(authRequiredFrom(page({ chars: 100, scripts: EXTERNAL_CLASSIC }), 0)).toBeNull()
    })

    it("can't tell with a module script file", () => {
      expect(authRequiredFrom(page({ chars: 100, scripts: EXTERNAL_MODULE }), 0)).toBeNull()
    })

    it.each([
      ['unquoted', '<script src=/web/dist/js/app.js></script>'],
      ['spaced around =', '<script src = "/web/dist/js/app.js"></script>'],
      ['single-quoted', "<script src='/web/dist/js/app.js'></script>"],
      ['after other attributes', '<script defer type="text/javascript" src="/app.js"></script>'],
    ])("can't tell with a script file whose src is written %s", (_how, tag) => {
      expect(authRequiredFrom(page({ chars: 100, scripts: tag }), 0)).toBeNull()
    })

    it('does not count an attribute that only ends in src, like data-src', () => {
      expect(authRequiredFrom(page({ chars: 100, scripts: '<script data-src="/later.js">window.x = 1</script>' }), 0)).toBe(false)
    })

    it('is no sign-in with only an inline script, which has no file to draw the page', () => {
      expect(authRequiredFrom(page({ chars: 100, scripts: INLINE }), 0)).toBe(false)
    })

    it('is no sign-in with no script at all', () => {
      expect(authRequiredFrom(page({ chars: 100 }), 0)).toBe(false)
    })
  })
})

describe('the scan saves the answer', () => {
  beforeEach(() => {
    download.fetchRemoteDocument.mockReset()
    hoisted.callLlmMock.mockReset()
    // The model calls bail at once: only the sign-in answer is checked.
    hoisted.callLlmMock.mockResolvedValue({ toolCall: undefined })
  })

  const LOGIN = 'http://demo/web/index.php/auth/login'

  it.each(['http://demo', 'http://demo/web', LOGIN])(
    "can't tell when %s lands on the OrangeHRM login page",
    async (address) => {
      answerEveryDownload(download.fetchRemoteDocument, { html: ORANGEHRM_LOGIN, finalUrl: LOGIN })

      const result = await scanVariantUrl(address, { billing: { orgId: 'org-test' } })

      expect(result.authRequired).toBeNull()
      expect(result.authFields).toEqual([])
    },
  )

  it('is a sign-in for a page whose form is in its HTML', async () => {
    answerEveryDownload(download.fetchRemoteDocument, {
      html: '<html><body><form><input name="username"><input type="password" name="password"></form></body></html>',
    })

    const result = await scanVariantUrl('https://app.example.test/login', { billing: { orgId: 'org-test' } })

    expect(result.authRequired).toBe(true)
  })

  it('is no sign-in for a page with real text and no form', async () => {
    answerEveryDownload(download.fetchRemoteDocument, {
      html: `<html><body><script src="/app.js"></script><p>${'Real content. '.repeat(200)}</p></body></html>`,
    })

    const result = await scanVariantUrl('https://app.example.test/', { billing: { orgId: 'org-test' } })

    expect(result.authRequired).toBe(false)
  })
})
