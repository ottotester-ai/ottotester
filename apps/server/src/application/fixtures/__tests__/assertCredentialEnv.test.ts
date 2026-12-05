/**
 * `assertCredentialEnv` — the message an operator reads when a sign-in
 * fixture cannot run.
 *
 * This is the only signal the operator gets when a sign-in fails before it
 * starts, and it used to be unreadable:
 *
 *   assertCredentialEnv: missing env var(s) for role "grantee":
 *   AUTH_GRANTEE_LOGIN_URL. Visible AUTH_* keys in subprocess: ... The
 *   orchestrator should have set these via composeCredentialEnv; if visible
 *   keys are empty, the env-var propagation between server and Playwright
 *   subprocess is broken.
 *
 * The function is EMITTED as source into the run's `tests/totp.ts`, so a
 * test that imports the app's own copy would prove nothing about what
 * actually runs. This writes the emitted source to a real file inside the
 * package (so `otpauth` and the node builtins resolve) and imports THAT —
 * the artifact the fixture spec really loads.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { TOTP_HELPER_SOURCE } from '../runtime.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const generatedPath = path.join(here, '__generated_totp_helper.ts')

let assertCredentialEnv: (
  role: string,
  fields: Array<'USERNAME' | 'PASSWORD' | 'TOKEN' | 'TOTP_SECRET' | 'LOGIN_URL'>,
) => void

beforeAll(async () => {
  fs.writeFileSync(generatedPath, TOTP_HELPER_SOURCE, 'utf-8')
  const mod = await import(pathToFileURL(generatedPath).href)
  assertCredentialEnv = mod.assertCredentialEnv
})

afterAll(() => {
  fs.rmSync(generatedPath, { force: true })
})

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('AUTH_')) delete process.env[key]
  }
})

/** Everything an operator must never be shown here. */
const CONTRIBUTOR_VOCABULARY =
  /assertCredentialEnv|env var|AUTH_|composeCredentialEnv|subprocess|orchestrator|process\.env/

function messageFrom(fn: () => void): string {
  try {
    fn()
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
  throw new Error('expected assertCredentialEnv to throw')
}

describe('assertCredentialEnv — passes when the details are all there', () => {
  it('does not throw when every required field arrived', () => {
    process.env.AUTH_GRANTEE_USERNAME = 'u'
    process.env.AUTH_GRANTEE_PASSWORD = 'p'
    process.env.AUTH_GRANTEE_LOGIN_URL = 'https://app.example.com/sign-in'
    expect(() => assertCredentialEnv('grantee', ['USERNAME', 'PASSWORD', 'LOGIN_URL'])).not.toThrow()
  })

  it('matches the role case-insensitively, as the rest of the join does', () => {
    process.env.AUTH_GRANTEE_USERNAME = 'u'
    expect(() => assertCredentialEnv('Grantee', ['USERNAME'])).not.toThrow()
  })
})

describe('assertCredentialEnv — one field blank (the operator can fix this)', () => {
  it('names the missing field in the words the Test Data screen uses', () => {
    process.env.AUTH_GRANTEE_USERNAME = 'u'
    process.env.AUTH_GRANTEE_PASSWORD = 'p'
    process.env.AUTH_GRANTEE_TOTP_SECRET = 's'
    // The exact shape of the real failure: everything but the address.
    const msg = messageFrom(() =>
      assertCredentialEnv('grantee', ['USERNAME', 'PASSWORD', 'TOTP_SECRET', 'LOGIN_URL']),
    )
    expect(msg).toMatch(/signs in as "grantee"/)
    expect(msg).toMatch(/sign-in address is missing/)
    expect(msg).toMatch(/Open Test Data/)
    expect(msg).not.toMatch(CONTRIBUTOR_VOCABULARY)
  })

  it('lists several missing fields in prose, pluralized', () => {
    process.env.AUTH_GRANTEE_LOGIN_URL = 'https://app.example.com/sign-in'
    const msg = messageFrom(() => assertCredentialEnv('grantee', ['USERNAME', 'PASSWORD', 'LOGIN_URL']))
    expect(msg).toMatch(/username and password are missing/)
    expect(msg).not.toMatch(CONTRIBUTOR_VOCABULARY)
  })
})

describe('assertCredentialEnv — saved under a different name', () => {
  it('says so, and names what did arrive, instead of blaming a blank field', () => {
    // Details exist — just not for this role. Telling the operator to fill
    // in a field would send them looking at the wrong sign-in.
    process.env.AUTH_APPLICANT_USERNAME = 'u'
    process.env.AUTH_APPLICANT_PASSWORD = 'p'
    const msg = messageFrom(() => assertCredentialEnv('grantee', ['USERNAME', 'PASSWORD']))
    expect(msg).toMatch(/no sign-in details are saved under that name/)
    expect(msg).toMatch(/applicant/)
    expect(msg).not.toMatch(CONTRIBUTOR_VOCABULARY)
  })
})

describe('assertCredentialEnv — nothing arrived at all (not the operator)', () => {
  it('owns the failure rather than sending the operator to fix their setup', () => {
    const msg = messageFrom(() => assertCredentialEnv('grantee', ['USERNAME', 'LOGIN_URL']))
    expect(msg).toMatch(/could not pass the saved sign-in details/)
    expect(msg).toMatch(/on us, not your setup/)
    // Must NOT tell them to go add details — that would be a false lead.
    expect(msg).not.toMatch(/Open Test Data/)
    expect(msg).not.toMatch(CONTRIBUTOR_VOCABULARY)
  })
})
