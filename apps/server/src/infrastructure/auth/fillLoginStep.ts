/**
 * fillLoginStep — server-side handler for the `fill_login_step` MCP tool.
 *
 * Architecture: the AGENT supplies selectors (read from the live page);
 * the SERVER supplies credential values (never exposed in tool args or
 * results). The tool drives the MCP browser through one auth wall so the
 * planner can continue exploring the post-auth app.
 *
 * Since fixtures became test cases, this tool is purely an
 * exploration-time helper. It does NOT persist anything onto the
 * credential. The captured walk (loginUrl, selectors, submit locator)
 * comes back in the result; the planner uses that data to compose the
 * fixture TestCase's mcpSteps when it submits its plan. The runtime
 * fixture spec (emitted by the generator) reads credential values from
 * env vars set by the orchestrator.
 */
import { TOTP } from 'otpauth'
import type { ICredential, ICredentialStep } from '@server/db/models/TestData.js'
import type { PlaywrightMcpClient } from '@server/infrastructure/playwright/index.js'

export interface FillLoginStepParams {
  mcp: PlaywrightMcpClient
  variantId: string
  role: string
  /** The variant's saved login for `role`, or null. The caller reads it
   * through the credentials repository (`findCredentialByRole`), which
   * counts a login record only in its variant's own workspace, so a record
   * saved under another workspace's variant id is never filled in. Passed
   * in because this layer can't read the domain. */
  findLogin: (variantId: string, role: string) => Promise<ICredential | null>
  /** Locators for fields the agent wants filled on the current page. Only
   * the fields present here are filled. */
  selectors: {
    username?: string
    password?: string
    totp?: string
    token?: string
  }
  /** Optional locator for a submit button. If present, click it after
   * filling. Omit if the page auto-submits or advances some other way. */
  submit?: string
}

/** Captured walk for one auth wall — returned in the tool result so the
 * planner can compose the fixture TestCase's mcpSteps. Selectors and
 * loginUrl are public DOM info; values are never included. */
export interface CapturedWall {
  loginUrl: string
  selectors: {
    username?: string
    password?: string
    totp?: string
    token?: string
  }
  submit?: string
  /** Which credential fields were actually filled (i.e. had stored
   * values for this role). Lets the planner know "this wall consumed
   * username+password", which it uses to describe the step accurately. */
  filled: string[]
}

export interface FillLoginStepResult {
  ok: boolean
  url: string
  pageTitle: string
  /** The walk this call exercised, returned verbatim so the planner can
   * compose the fixture's mcpSteps. Omitted on failure. */
  walk?: CapturedWall
  /** Terse failure message. On selector timeout, includes a page probe
   * (visible inputs + buttons) so the agent can re-identify selectors
   * against the live DOM instead of guessing. */
  error?: string
  /** The app turned the login down: after submit the page kept its address
   * and showed a new message in sign-in rejection wording, and the sign-in
   * request did not end in a server error. Distinct from a submit locator
   * that hit the wrong element, which shows no such message, and from an
   * app that is down, which says nothing about the password. Callers stop
   * trying this role rather than retrying other locators. */
  refused?: boolean
  /** What the app said, cleaned for display: the matching message only, at
   * most {@link REFUSAL_TEXT_MAX} characters, with filled values and email
   * addresses replaced. Set only with `refused`. */
  refusalText?: string
}

/** How long, after a submit that left the address unchanged, to keep
 * looking for the app's answer before blaming the submit locator. A form
 * that signs in through a background request shows its "wrong password"
 * message only once the server replies, a moment after the click. */
export const REFUSAL_WAIT_MS = 5000
const REFUSAL_POLL_MS = 250
/** The longest quoted rejection message. */
export const REFUSAL_TEXT_MAX = 200
/** A text block longer than this is a container, not a message. */
const MESSAGE_SCAN_MAX = 300

/**
 * Wording that means the app turned the credentials down: it names the
 * email, username, password or credentials as wrong. Deliberately narrow: a
 * missing field ("Password is required"), an outage ("Something went
 * wrong") or an unrelated notice does not say the saved login is wrong,
 * and treating one as a refusal would stop a run whose login is fine. A
 * wording outside this list falls back to the "submit did not advance"
 * message, which is today's behavior. The curated helpers keep their own
 * provider-specific rejection selectors; this is for a plain form.
 *
 * "Email" followed by "address" or "format" is left out on purpose:
 * "Invalid email address" is a complaint about how the field was typed,
 * not a verdict on the account.
 */
const EMAIL = String.raw`e-?mail\b(?!\s+(?:address|format))`
export const SIGN_IN_REJECTION_PATTERN = new RegExp([
  String.raw`\b(?:invalid|incorrect|unrecogni[sz]ed)\b[^.!?\n]{0,40}?\b(?:${EMAIL}|user ?name\b|user ?id\b|password\b|passcode\b|credentials?\b|log ?in\b|sign[- ]?in\b)`,
  String.raw`\bwrong (?:${EMAIL}|user ?name\b|password\b|passcode\b|credentials?\b)`,
  // "Wrong email address or password": the address exclusion above would
  // drop it, but naming the password as well makes it a verdict.
  String.raw`\bwrong (?:e-?mail(?:\s+address)?|user ?name)\s*(?:or|and|&|\/)\s*password\b`,
  String.raw`\b(?:${EMAIL}|user ?name\b|password\b|credentials?\b)[^.!?\n]{0,40}?(?:\b(?:invalid|incorrect|wrong|not recogni[sz]ed)\b|\b(?:does not|doesn['’]t|did not|didn['’]t|do not|don['’]t) match\b|\b(?:is not|isn['’]t|are not|aren['’]t) (?:correct|valid|right)\b)`,
].join('|'), 'i')

/**
 * Wording that says only that signing in did not work ("Sign-in failed",
 * "We couldn't sign you in"). Many apps show the same words when their
 * server has an error, so on its own this is not a verdict on the password.
 * It counts as a refusal only when the sign-in request was answered with
 * 401 or 403, the app's own "not allowed".
 */
export const SIGN_IN_FAILED_PATTERN = new RegExp([
  String.raw`\b(?:could not|couldn['’]t|unable to|can['’]t|cannot) (?:sign|log) (?:you )?in\b`,
  String.raw`\b(?:authentication|log ?in|sign[- ]?in) (?:failed|unsuccessful)\b`,
].join('|'), 'i')

/** Requests that can carry a sign-in: a form post or a script's call that
 * is not a plain read. Images, styles and page reads are left out, so a
 * missing icon never counts as the app's answer. Runs in the MCP sandbox. */
const SIGN_IN_REQUEST = `(req) => req.method() !== 'GET' && ['document', 'xhr', 'fetch'].includes(req.resourceType())`

/** In-page scan for visible messages in rejection wording. Runs in the
 * browser via `page.evaluate`; returns each matching message's own text,
 * never the page around it. A text block longer than a message is a
 * container and is skipped, so a whole form never comes back. */
const REJECTION_SCAN = `(src) => {
    const re = new RegExp(src, 'i')
    const out = []
    if (!document.body) return out
    const checked = new Set()
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    let node
    while ((node = walker.nextNode()) && out.length < 5) {
      // Only text that says something. The blank text between tags belongs
      // to the enclosing container, often the whole body, and reading that
      // would quote the form instead of the message.
      if (!(node.textContent || '').trim()) continue
      const el = node.parentElement
      if (!el || checked.has(el)) continue
      checked.add(el)
      if (el.closest('script, style, noscript, template')) continue
      const raw = el.textContent || ''
      if (!raw.trim() || raw.length > ${MESSAGE_SCAN_MAX * 2}) continue
      const text = (el.innerText || '').replace(/\\s+/g, ' ').trim()
      if (!text || text.length > ${MESSAGE_SCAN_MAX} || !re.test(text)) continue
      // A box with a heading of its own ("Error:") also matches through the
      // message inside it. Leave it to that inner element, which the walk
      // reaches next, so the quote is the message and not the box around it.
      if (Array.from(el.children).some((c) => re.test((c.innerText || '').replace(/\\s+/g, ' ')))) continue
      const r = el.getBoundingClientRect()
      const s = getComputedStyle(el)
      if (r.width === 0 || r.height === 0 || s.visibility === 'hidden' || s.display === 'none') continue
      out.push(text)
    }
    return out
  }`

type CredField = 'username' | 'password' | 'totp' | 'token'

export async function fillLoginStep(p: FillLoginStepParams): Promise<FillLoginStepResult> {
  try {
    return await runFillLoginStep(p)
  } catch (err) {
    return {
      ok: false, url: '', pageTitle: '',
      error: `fill_login_step internal error: ${(err as Error)?.message ?? String(err)}`,
    }
  }
}

async function runFillLoginStep(p: FillLoginStepParams): Promise<FillLoginStepResult> {
  const cred = await p.findLogin(p.variantId, p.role)
  if (!cred) {
    return { ok: false, url: '', pageTitle: '', error: `no credential with role "${p.role}" for variant ${p.variantId}` }
  }

  // Values come from the credential's first step (or the credential
  // itself in the legacy single-step shape). Multi-wall flows still
  // share one credential identity — the generator-emitted fixture spec
  // walks each wall but reads the same env vars per role.
  const valueSource: ICredentialStep = cred.steps?.[0] ?? (cred as any)

  const fills: Array<{ selector: string; value: string }> = []
  const missing: CredField[] = []
  const filledFields: CredField[] = []
  for (const field of ['username', 'password', 'totp', 'token'] as const) {
    const sel = p.selectors[field]
    if (!sel) continue
    const value = resolveValue(valueSource, field)
    if (value == null) missing.push(field)
    else {
      fills.push({ selector: sel, value })
      filledFields.push(field)
    }
  }
  if (missing.length) {
    return {
      ok: false, url: '', pageTitle: '',
      error: `credential "${p.role}" has no value for requested field(s): ${missing.join(', ')}`,
    }
  }

  const fillLines = hiddenFillLines(fills)
  // After the click, while the address has not changed, watch for the app's
  // answer for up to REFUSAL_WAIT_MS. A message counts only if it was not on
  // the page before the click, so a notice already showing (a stale error,
  // a banner, live validation from the fill) is never read as the verdict.
  // The wait uses `page.waitForTimeout`: the MCP server's code sandbox has
  // no timer functions of its own. The status of each sign-in request made
  // after the click is kept (0 for one that never got an answer), so a
  // server error is never read as a wrong password.
  const submitLines = p.submit
    ? `    const scan = ${REJECTION_SCAN}
    const shown = async () => {
      try { return await page.evaluate(scan, ${JSON.stringify(`${SIGN_IN_REJECTION_PATTERN.source}|${SIGN_IN_FAILED_PATTERN.source}`)}) }
      catch { return [] }
    }
    const isSignInRequest = ${SIGN_IN_REQUEST}
    const onResponse = (res) => { try { if (isSignInRequest(res.request())) answers.push(res.status()) } catch {} }
    const onFailed = (req) => { try { if (isSignInRequest(req)) answers.push(0) } catch {} }
    const before = await shown()
    page.on('response', onResponse)
    page.on('requestfailed', onFailed)
    try {
      await page.locator(${JSON.stringify(p.submit)}).first().click()
      await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {})
      for (let waited = 0; page.url() === startUrl; waited += ${REFUSAL_POLL_MS}) {
        const fresh = (await shown()).filter((text) => !before.includes(text))
        if (fresh.length) { refusal = fresh[0]; break }
        if (waited >= ${REFUSAL_WAIT_MS}) break
        await page.waitForTimeout(${REFUSAL_POLL_MS})
      }
    } finally {
      page.off('response', onResponse)
      page.off('requestfailed', onFailed)
    }`
    : ''

  const code = `async (page) => {
    const startUrl = page.url()
    let refusal = ''
    const answers = []
${fillLines}
${submitLines}
    return { url: page.url(), title: await page.title(), startUrl, refusal, answers }
  }`

  const r = await p.mcp.callTool('browser_run_code_unsafe', {
    intent: `fill_login_step (role=${p.role}, fields=${Object.keys(p.selectors).join(',')})`,
    code,
  })
  if (r.isError) {
    const probe = await probePage(p.mcp).catch(() => null)
    const base = redactValues(r.content.slice(0, 300), fills)
    return {
      ok: false, url: '', pageTitle: '',
      error: probe ? `${base}\n\n### Page probe\n${probe}` : base,
    }
  }

  const parsed = extractRunCodeJson(r.content) as {
    url?: string; title?: string; startUrl?: string; refusal?: string; answers?: unknown
  } | null

  // Detect "submit didn't advance the page" — when the caller asked us
  // to click submit but the URL is identical before and after. If the
  // sign-in request hit a server error, the app could not answer at all,
  // whatever the page says. If the page answered with a new message in
  // rejection wording, the app turned the login down. Otherwise the submit
  // locator almost certainly hit the wrong element: fail loud with page
  // probe so the agent can reorient.
  if (p.submit && parsed?.startUrl && parsed?.url && parsed.url === parsed.startUrl) {
    const answers = Array.isArray(parsed.answers)
      ? parsed.answers.filter((s): s is number => typeof s === 'number')
      : []
    const serverTrouble = answers.find(s => s === 0 || s >= 500)
    if (serverTrouble !== undefined) {
      return {
        ok: false,
        url: parsed.url,
        pageTitle: parsed.title ?? '',
        error:
          (serverTrouble === 0
            ? 'the sign-in request never got an answer from the app'
            : `the app answered the sign-in with a server error (HTTP ${serverTrouble})`) +
          '. This does not mean the saved login is wrong. Wait a moment and try once more; if it ' +
          'fails the same way again, the app is having trouble and signing in cannot work right now.',
      }
    }
    const said = typeof parsed.refusal === 'string' ? parsed.refusal.trim() : ''
    const authRejected = answers.some(s => s === 401 || s === 403)
    if (said && (SIGN_IN_REJECTION_PATTERN.test(said) || (authRejected && SIGN_IN_FAILED_PATTERN.test(said)))) {
      const refusalText = cleanRefusalText(said, fills)
      return {
        ok: false,
        url: parsed.url,
        pageTitle: parsed.title ?? '',
        refused: true,
        refusalText,
        error: `the app refused the login for role "${p.role}". The page said: "${refusalText}"`,
      }
    }
    const probe = await probePage(p.mcp).catch(() => null)
    return {
      ok: false,
      url: parsed.url,
      pageTitle: parsed.title ?? '',
      error:
        `submit did not advance the page — still at ${parsed.url} after clicking ${JSON.stringify(p.submit)}. ` +
        `The submit locator likely matched the wrong element (e.g. a banner disclosure button with type="submit" ` +
        `that sits ahead of the real form submit in the DOM). Try a more specific locator such as ` +
        `\`button[name="button"][type="submit"]\`, \`button[type="submit"]:has-text("Submit")\`, or ` +
        `\`getByRole('button', { name: /sign in|continue|submit/i })\`.` +
        (probe ? `\n\n### Page probe\n${probe}` : ''),
    }
  }

  return {
    ok: true,
    url: parsed?.url ?? '',
    pageTitle: parsed?.title ?? '',
    walk: {
      loginUrl: parsed?.startUrl ?? '',
      selectors: {
        ...(p.selectors.username ? { username: p.selectors.username } : {}),
        ...(p.selectors.password ? { password: p.selectors.password } : {}),
        ...(p.selectors.totp ? { totp: p.selectors.totp } : {}),
        ...(p.selectors.token ? { token: p.selectors.token } : {}),
      },
      submit: p.submit,
      filled: filledFields,
    },
  }
}

/** Defense-in-depth: if the MCP server ever echoes the ran code in error
 * content (it doesn't today, but formatting could change), strip every
 * filled value before surfacing the error string to the agent. Also
 * cleans the app's rejection message (`cleanRefusalText`).
 *
 * One pass over every value, longest first. Replacing values one at a time
 * lets a short one break up a longer one it is part of: a username "alice"
 * replaced first leaves "-secret" of the password "alice-secret" showing.
 * Any run of spaces in a value matches any run of spaces in the text,
 * because the browser folds the page's spaces before the text gets here. */
/** The lines of browser code that type each value into its field. The
 * values live only in this code, which runs on the browser server; the
 * agent sees the tool's intent and result, never the code. */
export function hiddenFillLines(fills: Array<{ selector: string; value: string }>): string {
  return fills
    .map(f => `    await page.locator(${JSON.stringify(f.selector)}).first().fill(${JSON.stringify(f.value)})`)
    .join('\n')
}

/** Type values into fields on the current page without the agent ever
 * seeing them: the same code path sign-in uses (`hiddenFillLines`), run
 * through the browser server's code tool with an `intent` that names no
 * value, and any error text returned with every value replaced
 * (`redactValues`). For a secret value from a Test Data Set the tester
 * picked. */
export async function fillFieldsWithoutShowing(
  mcp: PlaywrightMcpClient,
  fills: Array<{ selector: string; value: string }>,
  intent: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const code = `async (page) => {
${hiddenFillLines(fills)}
    return { url: page.url() }
  }`
  const r = await mcp.callTool('browser_run_code_unsafe', { intent, code })
  if (r.isError) return { ok: false, error: redactValues(r.content.slice(0, 300), fills) }
  return { ok: true }
}

export function redactValues(text: string, fills: Array<{ selector: string; value: string }>): string {
  const values = [...new Set(fills.map(f => f.value.trim()).filter(v => v.length > 0))]
    .sort((a, b) => b.length - a.length)
  if (values.length === 0) return text
  const pattern = values
    .map(v => v.split(/\s+/).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'))
    .join('|')
  return text.replace(new RegExp(pattern, 'g'), '[REDACTED]')
}

/** The app's rejection message, safe to show and log: every filled value
 * and any email address replaced, whitespace folded, then cut to
 * {@link REFUSAL_TEXT_MAX}. Replaced before cutting, so a value split at
 * the cut is never half shown. Exported for its test. */
export function cleanRefusalText(text: string, fills: Array<{ selector: string; value: string }>): string {
  const redacted = redactValues(text, fills)
    .replace(/[^\s@"'<>(),;:]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, '[email]')
    .replace(/\s+/g, ' ')
    .trim()
  return redacted.length > REFUSAL_TEXT_MAX ? `${redacted.slice(0, REFUSAL_TEXT_MAX - 1)}…` : redacted
}

function resolveValue(step: ICredentialStep, field: CredField): string | null {
  switch (field) {
    case 'username': return step.username ?? null
    case 'password': return step.password ?? null
    case 'token':    return step.token ?? null
    case 'totp':
      if (!step.totpSecret) return null
      return new TOTP({ secret: step.totpSecret }).generate()
  }
}

function extractRunCodeJson(content: string): unknown {
  const match = content.match(/### Result\s*([\s\S]*?)(?=\n###|$)/)
  if (!match) return null
  try { return JSON.parse(match[1].trim()) }
  catch { return match[1].trim() }
}

/** Snapshot visible form controls on the page the browser is currently
 * sitting on. Runs entirely in the page via `page.evaluate` — attribute
 * metadata only, never filled values. */
const PROBE_CODE = `async (page) => {
  return await page.evaluate(() => {
    const vis = (el) => {
      const r = el.getBoundingClientRect()
      const s = getComputedStyle(el)
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'
    }
    const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== '' && v !== null))
    const inputs = Array.from(document.querySelectorAll('input, textarea, select')).filter(vis).slice(0, 15).map((el) => clean({
      tag: el.tagName.toLowerCase(),
      id: el.id,
      name: el.name,
      type: el.type,
      placeholder: el.placeholder,
      autocomplete: el.autocomplete,
      inputmode: el.getAttribute('inputmode'),
      maxlength: el.maxLength > 0 ? el.maxLength : undefined,
      ariaLabel: el.getAttribute('aria-label'),
      labelText: el.labels && el.labels[0] ? el.labels[0].textContent.trim().slice(0, 60) : undefined,
    }))
    const buttons = Array.from(document.querySelectorAll('button, input[type=submit], input[type=button], [role=button]')).filter(vis).slice(0, 8).map((el) => clean({
      tag: el.tagName.toLowerCase(),
      id: el.id,
      name: el.name,
      type: el.type,
      ariaLabel: el.getAttribute('aria-label'),
      text: (el.textContent || el.value || '').trim().slice(0, 60),
    }))
    return { url: location.href, title: document.title, inputs, buttons }
  })
}`

async function probePage(mcp: PlaywrightMcpClient): Promise<string | null> {
  const r = await mcp.callTool('browser_run_code_unsafe', { intent: 'probe after failed fill_login_step', code: PROBE_CODE })
  if (r.isError) return null
  const match = r.content.match(/### Result\s*([\s\S]*?)(?=\n###|$)/)
  const raw = match ? match[1].trim() : r.content.slice(0, 1800)
  try { return JSON.stringify(JSON.parse(raw), null, 2).slice(0, 1800) }
  catch { return raw.slice(0, 1800) }
}
