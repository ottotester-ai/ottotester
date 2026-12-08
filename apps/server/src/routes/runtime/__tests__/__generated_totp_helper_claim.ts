/**
 * Auto-generated fixture runtime helpers. DO NOT EDIT.
 */
import { TOTP } from 'otpauth'

const TOTP_WINDOW_SECONDS = 30
const TOTP_DYING_TAIL_SECONDS = 5
/** How many times a sign-in asks the server for a code before giving up.
 * Each "busy" answer waits at most one window. */
const TOTP_MAX_CLAIM_TRIES = 6
/** How long one request to the server may take. */
const TOTP_CLAIM_TIMEOUT_MS = 10_000

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** The reference this run was given for the sign-in whose secret this is,
 * or null outside a run. The run's environment maps each one-time-code
 * secret setting to its reference. */
function signInRefOf(secret: string): string | null {
  let refs: Record<string, string>
  try {
    refs = JSON.parse(process.env.OTTOTESTER_SIGN_IN_REFS || '{}')
  } catch {
    return null
  }
  for (const [name, ref] of Object.entries(refs)) {
    if (process.env[name] === secret && typeof ref === 'string') return ref
  }
  return null
}

/** A code made here, for a script run outside OttoTester or a secret the
 * run didn't start with: the current window, or the next if this one is
 * about to end. Nothing guards against another sign-in using it too. */
async function localCode(secret: string): Promise<string> {
  const remaining = TOTP_WINDOW_SECONDS - (Math.floor(Date.now() / 1000) % TOTP_WINDOW_SECONDS)
  if (remaining <= TOTP_DYING_TAIL_SECONDS) await sleep((remaining + 1) * 1000)
  return new TOTP({ secret }).generate()
}

/** Generate a fresh 6-digit TOTP code from a Base32 secret. */
export function generateTotp(secret: string): string {
  if (!secret) throw new Error('generateTotp: empty secret')
  return new TOTP({ secret }).generate()
}

/**
 * Get a one-time code that no other sign-in with this account has used, by
 * this run or any other. One-time codes are the same for everyone within a
 * 30-second window and the sign-in service rejects a reused one (counting
 * it toward lockout), so in a run the OttoTester server makes the code: it
 * gives each window to one sign-in only, and never one about to end. When
 * none is free it says how long to wait, and this asks again.
 *
 * Sends only this run's reference for the sign-in, with the run's key; the
 * secret never leaves the test. Outside a run, or for a secret the run
 * didn't start with, the code is made here instead.
 */
export async function claimFreshTotp(secret: string): Promise<string> {
  if (!secret) throw new Error('claimFreshTotp: empty secret')
  const backendUrl = process.env.OTTOTESTER_BACKEND_URL
  const runId = process.env.OTTOTESTER_RUN_ID
  const token = process.env.OTTOTESTER_RUN_TOKEN
  if (!backendUrl || !runId || !token) return localCode(secret)
  const ref = signInRefOf(secret)
  if (!ref) {
    console.warn("[one-time code] This secret isn't one of the run's saved sign-ins, so the code is made here and could repeat another sign-in's.")
    return localCode(secret)
  }
  const url = backendUrl.replace(/\/+$/, '') + '/api/runtime/runs/' + encodeURIComponent(runId) + '/one-time-code'
  let lastProblem = 'the OttoTester server did not answer'
  for (let attempt = 0; attempt < TOTP_MAX_CLAIM_TRIES; attempt++) {
    let res: Response
    const askedAt = Date.now()
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ ref }),
        signal: AbortSignal.timeout(TOTP_CLAIM_TIMEOUT_MS),
      })
    } catch {
      await sleep(1000)
      continue
    }
    const body = (await res.json().catch(() => ({}))) as { code?: unknown; retryAfterMs?: unknown; message?: unknown }
    if (res.ok && typeof body.code === 'string') {
      // The server gives out a code only with more than the dying tail
      // left in its window. A reply slower than that may arrive after the
      // window ended, so the code is dropped and another asked for.
      if (Date.now() - askedAt < (TOTP_DYING_TAIL_SECONDS - 1) * 1000) return body.code
      lastProblem = 'the OttoTester server answered too slowly for the code to still be good'
      continue
    }
    if (res.ok && typeof body.retryAfterMs === 'number') {
      lastProblem = 'every code window was taken by other sign-ins with this account'
      await sleep(Math.min(Math.max(body.retryAfterMs, 0), TOTP_WINDOW_SECONDS * 1000) + 100)
      continue
    }
    throw new Error('Could not get a one-time code: ' + (typeof body.message === 'string' ? body.message : 'the OttoTester server refused (' + res.status + ').'))
  }
  throw new Error('Could not get a one-time code: ' + lastProblem + '. Try the run again.')
}

/** How many seconds to sleep before the next "safe" TOTP window starts,
 * or 0 if we're already in one. Returns 0 unless we're within
 * `safeThresholdSeconds` of a 30-second window boundary.
 *
 * Why: TOTP codes are valid for the 30-second window in which they're
 * generated. Generating in the dying seconds of a window means the
 * code can roll over before the IdP processes it — the IdP rejects it
 * as expired AND counts the rejection against lockout limits. Login.gov
 * locks accounts for ~4 weeks after 5 such rejections.
 *
 * Usage:
 *   const delay = secondsUntilFreshTotpWindow()
 *   if (delay > 0) await page.waitForTimeout(delay * 1000)
 *   const code = generateTotp(secret)
 */
export function secondsUntilFreshTotpWindow(safeThresholdSeconds: number = 5, windowSeconds: number = 30): number {
  const remaining = windowSeconds - (Math.floor(Date.now() / 1000) % windowSeconds)
  return remaining <= safeThresholdSeconds ? remaining + 1 : 0
}

/** Verify that this role's saved sign-in details actually reached the
 * Playwright subprocess. Call as the FIRST line of every fixture spec —
 * without this, a missing value produces silent empty-string fills and
 * tests can phantom-pass.
 *
 * The thrown message is read by OPERATORS in the run report, so it is
 * written for them: it names what is missing in the words the Test Data
 * screen uses, and says what to do about it. It distinguishes three
 * situations that need three different answers, which the previous single
 * blob of internal vocabulary did not:
 *   1. nothing arrived at all  → our plumbing, not their setup;
 *   2. details arrived, but under a different name → the name doesn't match;
 *   3. this role's details arrived but one is blank → add that one.
 * Deliberately carries no AUTH_* key names, function names, or the words
 * "env var" — the stack trace and the spec source still carry those for a
 * contributor, and none of them help the person reading the report.
 *
 * The field wording is duplicated from the Test Data screen's labels on
 * purpose: this function is emitted verbatim into the generated spec and
 * cannot import from the app.
 *
 * @param role e.g. "Applicant"
 * @param fields the credential fields this fixture needs, e.g. ['USERNAME','PASSWORD','TOTP_SECRET','LOGIN_URL']
 */
export function assertCredentialEnv(role: string, fields: Array<'USERNAME' | 'PASSWORD' | 'TOKEN' | 'TOTP_SECRET' | 'LOGIN_URL'>): void {
  const safe = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '_')
  const prefix = 'AUTH_' + safe(role) + '_'
  const LABELS: Record<string, string> = {
    USERNAME: 'username',
    PASSWORD: 'password',
    TOKEN: 'API token',
    TOTP_SECRET: 'authenticator code',
    LOGIN_URL: 'sign-in address',
  }
  // Longest first: TOTP_SECRET and LOGIN_URL contain underscores.
  const SUFFIXES = ['_TOTP_SECRET', '_LOGIN_URL', '_USERNAME', '_PASSWORD', '_TOKEN']
  const missing: string[] = []
  for (const f of fields) {
    if (!process.env[prefix + f]) missing.push(f)
  }
  if (missing.length === 0) return

  const names = missing.map(f => LABELS[f] || f.toLowerCase())
  // Joins the names as listInWords does; emitted into the spec, so it
  // can't import it.
  const list = names.length === 1
    ? names[0]
    : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1]
  const isAre = names.length === 1 ? 'is' : 'are'

  const visible = Object.keys(process.env).filter(k => k.startsWith('AUTH_'))
  if (visible.length === 0) {
    // Nothing at all arrived: this is our plumbing between the server and
    // the test run. Telling the operator to go add details would be wrong.
    throw new Error(
      'We could not pass the saved sign-in details for "' + role + '" to this test run, so it could not sign in. ' +
      'This one is on us, not your setup — please run it again, and let support know if it keeps happening.'
    )
  }

  // Which names DID arrive? If this role's details are absent entirely but
  // another name's are present, the name on the test does not match the one
  // the details are saved under — that is the operator's actual problem.
  const arrivedRoles: string[] = []
  for (const key of visible) {
    let name = key.slice('AUTH_'.length)
    for (const suffix of SUFFIXES) {
      if (name.endsWith(suffix)) { name = name.slice(0, -suffix.length); break }
    }
    if (name && arrivedRoles.indexOf(name) === -1) arrivedRoles.push(name)
  }
  const thisRole = safe(role)
  if (arrivedRoles.indexOf(thisRole) === -1) {
    throw new Error(
      'This test signs in as "' + role + '", but no sign-in details are saved under that name. ' +
      'Details are saved under: ' + arrivedRoles.join(', ').toLowerCase() + '. ' +
      'Open Test Data and either use one of those names on this test, or add a sign-in for "' + role + '".'
    )
  }

  throw new Error(
    'This test signs in as "' + role + '", but the ' + list + ' ' + isAre +
    ' missing from the sign-in details saved under that name. ' +
    'Open Test Data, fill it in for "' + role + '", then run this again.'
  )
}

