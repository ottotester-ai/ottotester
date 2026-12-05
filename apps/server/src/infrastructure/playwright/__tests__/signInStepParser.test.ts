/**
 * The allowlist is the security boundary for recorded sign-in steps.
 *
 * These tests exist mainly to prove what CANNOT be recorded. A parser that
 * accepts slightly too much would let a credential literal, or arbitrary code
 * destined for a generated spec, into the database — so the rejection cases
 * matter more than the happy path.
 */
import { describe, it, expect } from 'vitest'
import {
  parseRecordedSignInStep,
  renderRecordedSignInStep,
} from '@server/infrastructure/playwright/signInStepParser.js'

/** The shape the Playwright MCP server actually returns. */
const result = (code: string) => [
  '### Ran Playwright code',
  '```js',
  code,
  '```',
  '### Page',
  '- Page URL: https://idp.int.identitysandbox.gov/openid_connect/authorize',
].join('\n')

describe('parseRecordedSignInStep — what it accepts', () => {
  it('records a role click', () => {
    expect(parseRecordedSignInStep(result("await page.getByRole('link', { name: 'Sign in' }).click();")))
      .toEqual({ action: 'click', locator: { type: 'role', role: 'link', name: 'Sign in' } })
  })

  it('records a button click and keeps exact when set', () => {
    expect(parseRecordedSignInStep(result("await page.getByRole('button', { name: 'Sign in with Login.gov', exact: true }).click();")))
      .toEqual({
        action: 'click',
        locator: { type: 'role', role: 'button', name: 'Sign in with Login.gov', exact: true },
      })
  })

  it('records a text click', () => {
    expect(parseRecordedSignInStep(result("await page.getByText('Sign in').click()")))
      .toEqual({ action: 'click', locator: { type: 'text', text: 'Sign in' } })
  })

  it('tolerates a bare code fence and a missing semicolon', () => {
    const content = ['### Ran Playwright code', '```', "await page.getByRole('link', { name: 'Log in' }).click()", '```'].join('\n')
    expect(parseRecordedSignInStep(content)?.locator).toEqual({ type: 'role', role: 'link', name: 'Log in' })
  })
})

describe('parseRecordedSignInStep — what it refuses', () => {
  // The one that matters: a fill carries the credential itself.
  it('refuses a fill, so a username or password can never be recorded', () => {
    expect(parseRecordedSignInStep(result("await page.getByRole('textbox', { name: 'Email' }).fill('user@example.gov');"))).toBeNull()
    expect(parseRecordedSignInStep(result("await page.fill('#password', 'hunter2');"))).toBeNull()
  })

  it('refuses type, evaluate, and goto', () => {
    expect(parseRecordedSignInStep(result("await page.getByRole('textbox', { name: 'Email' }).type('x');"))).toBeNull()
    expect(parseRecordedSignInStep(result("await page.evaluate(() => document.cookie);"))).toBeNull()
    expect(parseRecordedSignInStep(result("await page.goto('https://example.gov/login');"))).toBeNull()
  })

  it('refuses a block with more than one statement rather than guessing which mattered', () => {
    const content = result([
      "await page.getByRole('link', { name: 'Sign in' }).click();",
      "await page.getByRole('textbox', { name: 'Email' }).fill('user@example.gov');",
    ].join('\n'))
    expect(parseRecordedSignInStep(content)).toBeNull()
  })

  it('refuses a locator name containing a quote or backslash (the injection seam)', () => {
    expect(parseRecordedSignInStep(result("await page.getByRole('link', { name: 'Sign\\' in' }).click();"))).toBeNull()
    expect(parseRecordedSignInStep(result("await page.getByText('a\\\\b').click();"))).toBeNull()
  })

  it('refuses chained calls and unmodelled locator kinds', () => {
    expect(parseRecordedSignInStep(result("await page.getByRole('link', { name: 'Sign in' }).first().click();"))).toBeNull()
    expect(parseRecordedSignInStep(result("await page.locator('#signin').click();"))).toBeNull()
    expect(parseRecordedSignInStep(result("await page.getByRole('link', { name: 'Sign in' }).nth(2).click();"))).toBeNull()
  })

  it('returns null when there is no code block at all', () => {
    expect(parseRecordedSignInStep('### Page\n- Page URL: https://example.gov/')).toBeNull()
    expect(parseRecordedSignInStep('')).toBeNull()
    expect(parseRecordedSignInStep(result(''))).toBeNull()
  })
})

describe('renderRecordedSignInStep', () => {
  it('round-trips every shape the parser can produce', () => {
    for (const code of [
      "await page.getByRole('link', { name: 'Sign in' }).click();",
      "await page.getByRole('button', { name: 'Continue', exact: true }).click();",
      "await page.getByText('Sign in').click();",
    ]) {
      const step = parseRecordedSignInStep(result(code))
      expect(step).not.toBeNull()
      // Rendered output must itself be re-parseable — that is what keeps the
      // two halves from drifting as shapes are added.
      expect(parseRecordedSignInStep(result(renderRecordedSignInStep(step!)))).toEqual(step)
    }
  })
})

/**
 * Shapes taken verbatim from real runs against staging.simpler.grants.gov.
 *
 * The first version of this parser split the code block on NEWLINES and
 * required exactly one line, which refused the second case below — the MCP
 * server wraps a click carrying an options object across three lines. That
 * made capture a silent no-op on the very app the feature was built for, and
 * no unit test caught it because every fixture here was hand-written on one
 * line. These are copied from actual tool results instead.
 */
describe('parseRecordedSignInStep — shapes observed on a real app', () => {
  const result = (code: string) =>
    ['### Ran Playwright code', '```js', code, '```', '### Page', '- Page URL: https://idp.int.identitysandbox.gov/'].join('\n')

  it('records the plain single-line click', () => {
    expect(parseRecordedSignInStep(result("await page.getByRole('link', { name: 'Sign in' }).click();"))?.locator)
      .toEqual({ type: 'role', role: 'link', name: 'Sign in' })
  })

  it('records a click wrapped across lines with a default-button option', () => {
    // Exactly what the planner produced on simpler.grants.gov.
    const code = "await page.getByRole('link', { name: 'Sign in with Login.gov' }).click({\n  button: 'left'\n});"
    expect(parseRecordedSignInStep(result(code))?.locator)
      .toEqual({ type: 'role', role: 'link', name: 'Sign in with Login.gov' })
  })

  it('refuses a click whose options would change what it means', () => {
    // A right-click is not the same action; replaying it as a left click
    // would be a quiet lie, so the capture is declined instead.
    for (const opts of ["{ button: 'right' }", "{ force: true }", "{ clickCount: 2 }", "{ modifiers: ['Shift'] }"]) {
      expect(parseRecordedSignInStep(result(`await page.getByRole('link', { name: 'Sign in' }).click(${opts});`))).toBeNull()
    }
  })

  it('still refuses two real statements, however they are wrapped', () => {
    const code = "await page.getByRole('link', { name: 'Sign in' }).click();\nawait page.getByRole('textbox', { name: 'Email' }).fill('user@example.gov');"
    expect(parseRecordedSignInStep(result(code))).toBeNull()
  })
})

/**
 * Comments end at a newline, not at a semicolon.
 *
 * Splitting on `;` before stripping comments glued a leading `// note` onto
 * the statement below it; the combined part then looked like a comment and was
 * filtered out, so a valid click vanished with no signal. Order matters here.
 */
describe('parseRecordedSignInStep — comments in the emitted block', () => {
  const result = (code: string) =>
    ['### Ran Playwright code', '```js', code, '```', '### Page', '- Page URL: https://x/'].join('\n')
  const CLICK = "await page.getByRole('link', { name: 'Sign in' }).click();"

  it('records the click when the block opens with a comment', () => {
    expect(parseRecordedSignInStep(result(`// navigate to the provider\n${CLICK}`))?.locator)
      .toEqual({ type: 'role', role: 'link', name: 'Sign in' })
  })

  it('records the click when a comment trails it', () => {
    expect(parseRecordedSignInStep(result(`${CLICK}\n// done`))?.locator)
      .toEqual({ type: 'role', role: 'link', name: 'Sign in' })
  })

  it('still records a commented multi-line click', () => {
    const code = "// with options\nawait page.getByRole('link', { name: 'Sign in' }).click({\n  button: 'left'\n});"
    expect(parseRecordedSignInStep(result(code))?.locator)
      .toEqual({ type: 'role', role: 'link', name: 'Sign in' })
  })

  it('records nothing when the block is only comments', () => {
    expect(parseRecordedSignInStep(result('// nothing happened'))).toBeNull()
  })
})
