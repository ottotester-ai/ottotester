/**
 * fillLoginStep telling a refused login from a wrong submit locator, in
 * real headless Chromium.
 *
 * The code fillLoginStep sends to the browser is run here the way the MCP
 * server runs it: as a function handed the page, inside a sandbox with no
 * timer functions or `URL`. A real page shows the app's answer, after a
 * delay where the case needs one, so the bounded wait is exercised too.
 *
 * Chromium: CI installs the version Playwright expects. Locally,
 * `LINK_RENDER_TEST_CHROMIUM` (the same override `renderPage.test.ts`
 * reads) can point at a Chromium already on the machine. With neither, the
 * browser cases are skipped outside CI, and fail in CI.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { chromium, type Browser, type Page } from 'playwright'

/** The saved login the step fills in, as the caller's read returns it. */
const adminLogin = { id: 'login-admin', role: 'admin', roles: ['admin'], steps: [{ name: 'default', method: 'basic', username: 'jdoe-admin', password: 'hunter2-secret' }] }
const findLogin = async () => adminLogin as never

const {
  fillLoginStep,
  cleanRefusalText,
  SIGN_IN_REJECTION_PATTERN,
  SIGN_IN_FAILED_PATTERN,
  REFUSAL_TEXT_MAX,
} = await import('../fillLoginStep.js')

describe('the sign-in rejection wording', () => {
  it.each([
    'Invalid email or password.',
    'Incorrect username or password',
    'The email or password you entered is incorrect.',
    'Wrong password. Try again or click Forgot password.',
    "That password doesn't match our records",
    'Your password isn’t correct',
    'Invalid credentials',
    'Invalid email address or password',
    'Wrong email address or password',
    'Wrong email/password',
  ])('counts "%s"', (text) => {
    expect(SIGN_IN_REJECTION_PATTERN.test(text)).toBe(true)
  })

  it.each([
    'Password is required',
    'Please enter your email',
    'Something went wrong. Please try again.',
    'Something went wrong with your login',
    'Invalid email address',
    'Email address is invalid',
    'Wrong email address',
    'Forgot password?',
    'Signing in…',
    'We use cookies to improve your experience',
    'Service temporarily unavailable',
  ])('does not count "%s"', (text) => {
    expect(SIGN_IN_REJECTION_PATTERN.test(text)).toBe(false)
  })

  it.each([
    'Login failed',
    'Sign-in failed. Please check your details.',
    "We couldn't sign you in",
  ])('treats "%s" as saying only that sign-in did not work', (text) => {
    expect(SIGN_IN_REJECTION_PATTERN.test(text)).toBe(false)
    expect(SIGN_IN_FAILED_PATTERN.test(text)).toBe(true)
  })
})

describe('cleaning what the app said', () => {
  const fills = [
    { selector: 'u', value: 'jdoe-admin' },
    { selector: 'p', value: 'hunter2-secret' },
  ]

  it('replaces filled values and email addresses, and folds spaces', () => {
    expect(cleanRefusalText('  Invalid password\n for jdoe-admin (ask  admin@corp.example) ', fills))
      .toBe('Invalid password for [REDACTED] (ask [email])')
  })

  it('hides a password that contains the username, not just the username part', () => {
    const overlapping = [
      { selector: 'u', value: 'alice' },
      { selector: 'p', value: 'alice-secret' },
    ]
    expect(cleanRefusalText('Wrong password alice-secret for alice', overlapping))
      .toBe('Wrong password [REDACTED] for [REDACTED]')
  })

  it('hides a value whose spaces the page folded', () => {
    const spaced = [{ selector: 'p', value: 'two  words' }]
    expect(cleanRefusalText('Invalid password: two words', spaced)).toBe('Invalid password: [REDACTED]')
    expect(cleanRefusalText('Invalid password: two\n  words', spaced)).toBe('Invalid password: [REDACTED]')
  })

  it('treats characters in a value as plain text', () => {
    const special = [{ selector: 'p', value: 'a.b*(c)' }]
    expect(cleanRefusalText('Invalid password a.b*(c) and aXb', special)).toBe('Invalid password [REDACTED] and aXb')
  })

  it('cuts a long message to the limit after replacing, never half-showing a value', () => {
    const text = `Invalid password. ${'x'.repeat(REFUSAL_TEXT_MAX - 25)} hunter2-secret and more`
    const out = cleanRefusalText(text, fills)
    expect(out.length).toBe(REFUSAL_TEXT_MAX)
    expect(out.endsWith('…')).toBe(true)
    expect(out).not.toContain('hunter')
  })
})

const localChromium = process.env.LINK_RENDER_TEST_CHROMIUM
const browserAvailable = localChromium ? existsSync(localChromium) : existsSync(chromium.executablePath())
const runHere = browserAvailable || Boolean(process.env.CI)

/** A sign-in page. `onSubmit` is the page script run when the form is
 * submitted; `before` is markup already on the page. */
function signInPage(opts: { onSubmit: string; before?: string }): string {
  return `<!doctype html><title>Sign in</title>
<form id="f">
  ${opts.before ?? ''}
  <label>Email <input name="email" type="text"></label>
  <label>Password <input name="password" type="password"></label>
  <button type="submit">Sign in</button>
</form>
<div id="out"></div>
<script>
  const show = (html) => { document.getElementById('out').innerHTML = html }
  document.getElementById('f').addEventListener('submit', (e) => { e.preventDefault(); ${opts.onSubmit} })
</script>`
}

describe.runIf(runHere)('fillLoginStep against a real sign-in page', () => {
  let browser: Browser
  let page: Page
  let html = ''
  /** How the page's sign-in request is answered: a status, or never. */
  let api: number | 'unreachable' = 200

  beforeAll(async () => {
    browser = await chromium.launch(localChromium ? { executablePath: localChromium } : {})
  })
  afterAll(async () => {
    await browser?.close()
  })
  beforeEach(async () => {
    page = await browser.newPage()
    await page.route('https://app.test/**', (route) => {
      const url = route.request().url()
      if (url.endsWith('/api/sign-in')) {
        return api === 'unreachable' ? route.abort('connectionrefused') : route.fulfill({ status: api, body: '{}' })
      }
      return route.fulfill({
        contentType: 'text/html',
        body: url.endsWith('/home') ? '<!doctype html><title>Home</title><h1>Dashboard</h1>' : html,
      })
    })
  })

  /** Runs each piece of code the way the MCP server does: in a sandbox
   * without timers or URL, as a function handed the page. */
  const mcp = {
    callTool: async (_name: string, args: { code: string }) => {
      try {
        const fn = runInNewContext(`(${args.code})`, {}) as (p: Page) => Promise<unknown>
        const result = await fn(page)
        return { content: `### Result\n${JSON.stringify(result)}`, isError: false }
      } catch (err) {
        return { content: `### Error\n${(err as Error).message}`, isError: true }
      }
    },
  } as never

  async function signIn(pageHtml: string, answer: number | 'unreachable' = 200) {
    html = pageHtml
    api = answer
    await page.goto('https://app.test/login')
    return fillLoginStep({
      mcp,
      variantId: 'var-1',
      role: 'admin',
      selectors: { username: 'input[name="email"]', password: 'input[name="password"]' },
      submit: 'button[type="submit"]',
      findLogin,
    })
  }

  it('reports a refusal when the app answers a moment later with rejection wording', async () => {
    const r = await signIn(signInPage({
      onSubmit: `setTimeout(() => show('<p role="alert">Invalid email or password.</p>'), 800)`,
    }))
    expect(r.ok).toBe(false)
    expect(r.refused).toBe(true)
    expect(r.refusalText).toBe('Invalid email or password.')
    expect(r.error).not.toMatch(/locator/)
  }, 20_000)

  it('quotes only the message, cleaned, never the page around it', async () => {
    const r = await signIn(signInPage({
      onSubmit: `show('<section><h2>Account help</h2><p>Incorrect password for jdoe-admin. Ask admin@corp.example.</p></section>')`,
    }))
    expect(r.refused).toBe(true)
    expect(r.refusalText).toBe('Incorrect password for [REDACTED]. Ask [email].')
  }, 20_000)

  it('quotes the message, not the box around it', async () => {
    const r = await signIn(signInPage({
      onSubmit: `show('<div class="alert">Error: <p>Invalid email or password.</p><p>Need help? Call support on 555 0100.</p></div>')`,
    }))
    expect(r.refused).toBe(true)
    expect(r.refusalText).toBe('Invalid email or password.')
  }, 20_000)

  /** A page that posts the sign-in and then shows `message`, whatever the
   * answer, the way an app with one generic alert does. */
  const postsThenShows = (message: string) => signInPage({
    onSubmit: `fetch('/api/sign-in', { method: 'POST' }).catch(() => {}).then(() => show('<p role="alert">${message}</p>'))`,
  })

  it('does not blame the password when the sign-in request hits a server error', async () => {
    const r = await signIn(postsThenShows('Sign-in failed'), 502)
    expect(r.refused).toBeUndefined()
    expect(r.error).toMatch(/server error \(HTTP 502\)\. This does not mean the saved login is wrong/)
  }, 20_000)

  it('lets a server error win over wording that names the password', async () => {
    const r = await signIn(postsThenShows('Invalid email or password.'), 503)
    expect(r.refused).toBeUndefined()
    expect(r.error).toMatch(/HTTP 503/)
  }, 20_000)

  it('does not blame the password when the sign-in request never gets an answer', async () => {
    const r = await signIn(postsThenShows('Sign-in failed'), 'unreachable')
    expect(r.refused).toBeUndefined()
    expect(r.error).toMatch(/^the sign-in request never got an answer from the app\. This does not mean/)
  }, 20_000)

  it('counts a generic message as a refusal when the app answered 401', async () => {
    const r = await signIn(postsThenShows('Sign-in failed'), 401)
    expect(r.refused).toBe(true)
    expect(r.refusalText).toBe('Sign-in failed')
  }, 20_000)

  it('does not count a generic message on its own', async () => {
    const r = await signIn(postsThenShows('Login failed'), 200)
    expect(r.refused).toBeUndefined()
    expect(r.error).toMatch(/^submit did not advance the page/)
  }, 20_000)

  it('keeps the wrong-locator message when the page shows nothing', async () => {
    const r = await signIn(signInPage({ onSubmit: '' }))
    expect(r.ok).toBe(false)
    expect(r.refused).toBeUndefined()
    expect(r.error).toMatch(/^submit did not advance the page/)
  }, 20_000)

  it('keeps the wrong-locator message for a message that is not a rejection', async () => {
    const r = await signIn(signInPage({ onSubmit: `show('<p class="error">Password is required</p>')` }))
    expect(r.refused).toBeUndefined()
    expect(r.error).toMatch(/^submit did not advance the page/)
  }, 20_000)

  it('does not count a rejection that was already showing before the click', async () => {
    const r = await signIn(signInPage({
      before: '<p class="error">Invalid email or password.</p>',
      onSubmit: '',
    }))
    expect(r.refused).toBeUndefined()
    expect(r.error).toMatch(/^submit did not advance the page/)
  }, 20_000)

  it('succeeds as before when the sign-in moves to the app', async () => {
    const r = await signIn(signInPage({ onSubmit: `setTimeout(() => { location.href = '/home' }, 300)` }))
    expect(r.ok).toBe(true)
    expect(r.refused).toBeUndefined()
    expect(r.url).toBe('https://app.test/home')
    expect(r.walk?.filled).toEqual(['username', 'password'])
  }, 20_000)
})
