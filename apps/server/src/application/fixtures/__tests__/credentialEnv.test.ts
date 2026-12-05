/**
 * Tests for normalizeCredential + composeCredentialEnv across every
 * shape a credential row might land in Mongo. Catches shape-handling
 * regressions without needing a Playwright run.
 */
import { describe, it, expect } from 'vitest'
import { normalizeCredential } from '@server/db/models/TestData.js'
import { composeCredentialEnv, applyFixtureLoginUrls } from '@server/application/fixtures/runtime.js'

describe('credential env composition', () => {
  it('canonical shape — values in steps[0]', () => {
    const raw = {
      id: '1', role: 'admin',
      steps: [{ name: 'default', method: 'mfa', username: 'u@example.com', password: 'p1', totpSecret: 't1' }],
    }
    const cred = normalizeCredential(raw)
    expect(cred.steps[0].username).toBe('u@example.com')
    expect(cred.steps[0].password).toBe('p1')
    expect(cred.steps[0].totpSecret).toBe('t1')

    const env = composeCredentialEnv([cred])
    expect(env.AUTH_ADMIN_USERNAME).toBe('u@example.com')
    expect(env.AUTH_ADMIN_PASSWORD).toBe('p1')
    expect(env.AUTH_ADMIN_TOTP_SECRET).toBe('t1')
  })

  it('legacy shape — values at credential top level, no steps array', () => {
    const raw = {
      id: '1', role: 'admin',
      username: 'u@example.com', password: 'p1', totpSecret: 't1',
    }
    const cred = normalizeCredential(raw)
    expect(cred.steps).toHaveLength(1)
    expect(cred.steps[0].username).toBe('u@example.com')

    const env = composeCredentialEnv([cred])
    expect(env.AUTH_ADMIN_USERNAME).toBe('u@example.com')
    expect(env.AUTH_ADMIN_PASSWORD).toBe('p1')
    expect(env.AUTH_ADMIN_TOTP_SECRET).toBe('t1')
  })

  it('mixed shape — top-level has values, steps[0] is empty (UI re-save bug)', () => {
    const raw = {
      id: '1', role: 'admin',
      username: 'u@example.com', password: 'p1', totpSecret: 't1',
      steps: [{ name: 'default', method: 'mfa' }],  // empty step
    }
    const cred = normalizeCredential(raw)
    expect(cred.steps[0].username).toBe('u@example.com')

    const env = composeCredentialEnv([cred])
    expect(env.AUTH_ADMIN_USERNAME).toBe('u@example.com')
    expect(env.AUTH_ADMIN_PASSWORD).toBe('p1')
    expect(env.AUTH_ADMIN_TOTP_SECRET).toBe('t1')
  })

  it('mixed shape — top-level and steps both have values, step values win', () => {
    const raw = {
      id: '1', role: 'admin',
      username: 'OLD',
      steps: [{ name: 'default', method: 'mfa', username: 'NEW', password: 'p1' }],
    }
    const cred = normalizeCredential(raw)
    expect(cred.steps[0].username).toBe('NEW')

    const env = composeCredentialEnv([cred])
    expect(env.AUTH_ADMIN_USERNAME).toBe('NEW')
  })

  it('credential with no role → no env vars composed', () => {
    const cred = normalizeCredential({
      id: '1',
      steps: [{ name: 'default', method: 'mfa', username: 'u', password: 'p' }],
    })
    const env = composeCredentialEnv([cred])
    expect(Object.keys(env)).toHaveLength(0)
  })

  it('credential with role but no values anywhere → no env vars composed', () => {
    const cred = normalizeCredential({
      id: '1', role: 'admin',
      steps: [{ name: 'default', method: 'basic' }],
    })
    const env = composeCredentialEnv([cred])
    expect(Object.keys(env)).toHaveLength(0)
  })

  it('role with hyphen normalizes to underscore in env key', () => {
    const cred = normalizeCredential({
      id: '1', role: 'grants-admin',
      username: 'u',
    })
    const env = composeCredentialEnv([cred])
    expect(env.AUTH_GRANTS_ADMIN_USERNAME).toBe('u')
  })

  it('role with mixed case preserves stored case in env key (uppercased)', () => {
    const cred = normalizeCredential({
      id: '1', role: 'Applicant',
      steps: [{ name: 'default', method: 'mfa', username: 'a@b', password: 'p', totpSecret: 's' }],
    })
    const env = composeCredentialEnv([cred])
    expect(env.AUTH_APPLICANT_USERNAME).toBe('a@b')
    expect(env.AUTH_APPLICANT_PASSWORD).toBe('p')
    expect(env.AUTH_APPLICANT_TOTP_SECRET).toBe('s')
  })

  it('multiple credentials produce one env-var set per role', () => {
    const a = normalizeCredential({ id: '1', role: 'admin', username: 'a', password: 'pa' })
    const b = normalizeCredential({ id: '2', role: 'reviewer', username: 'r', password: 'pr' })
    const env = composeCredentialEnv([a, b])
    expect(env.AUTH_ADMIN_USERNAME).toBe('a')
    expect(env.AUTH_ADMIN_PASSWORD).toBe('pa')
    expect(env.AUTH_REVIEWER_USERNAME).toBe('r')
    expect(env.AUTH_REVIEWER_PASSWORD).toBe('pr')
    expect(Object.keys(env)).toHaveLength(4)
  })

  it('whitespace-only role is treated as no role', () => {
    const cred = normalizeCredential({ id: '1', role: '   ', username: 'u' })
    const env = composeCredentialEnv([cred])
    expect(Object.keys(env)).toHaveLength(0)
  })

  it('empty-string values do not produce env vars (avoids blank fills)', () => {
    const cred = normalizeCredential({
      id: '1', role: 'admin',
      steps: [{ name: 'default', method: 'mfa', username: '', password: '', totpSecret: '' }],
    })
    const env = composeCredentialEnv([cred])
    expect(Object.keys(env)).toHaveLength(0)
  })
})

describe('applyFixtureLoginUrls — discovered sign-in entry → AUTH_<ROLE>_LOGIN_URL', () => {
  const ENTRY = 'https://staging.app.example/api/auth/login'

  it('fills AUTH_<ROLE>_LOGIN_URL from a fixture plan\'s signInEntryUrl when the key is absent', () => {
    const env: Record<string, string> = { AUTH_APPLICANT_USERNAME: 'a@b' }
    applyFixtureLoginUrls(env, [{ role: 'Applicant', signInEntryUrl: ENTRY }])
    expect(env.AUTH_APPLICANT_LOGIN_URL).toBe(ENTRY)
  })

  it('operator-typed loginUrl wins — never overwrites an existing key', () => {
    // composeCredentialEnv already placed the operator value; the overlay
    // must leave it untouched even though the plan carries a different url.
    const env: Record<string, string> = { AUTH_APPLICANT_LOGIN_URL: 'https://operator.example/login' }
    applyFixtureLoginUrls(env, [{ role: 'Applicant', signInEntryUrl: ENTRY }])
    expect(env.AUTH_APPLICANT_LOGIN_URL).toBe('https://operator.example/login')
  })

  it('treats an intentionally-set empty string as present and does NOT overwrite it', () => {
    // Invariant: absence is `=== undefined`, not falsiness — a set key
    // (even empty) wins.
    const env: Record<string, string> = { AUTH_APPLICANT_LOGIN_URL: '' }
    applyFixtureLoginUrls(env, [{ role: 'Applicant', signInEntryUrl: ENTRY }])
    expect(env.AUTH_APPLICANT_LOGIN_URL).toBe('')
  })

  it('uses the same role→key normalization as composeCredentialEnv (hyphen, case)', () => {
    const env: Record<string, string> = {}
    applyFixtureLoginUrls(env, [{ role: ' grants-admin ', signInEntryUrl: ENTRY }])
    expect(env.AUTH_GRANTS_ADMIN_LOGIN_URL).toBe(ENTRY)
  })

  it('skips plans without a role or without a signInEntryUrl', () => {
    const env: Record<string, string> = {}
    applyFixtureLoginUrls(env, [
      { role: 'Applicant' }, // no entry url
      { signInEntryUrl: ENTRY }, // no role
      { role: '   ', signInEntryUrl: ENTRY }, // whitespace-only role
    ])
    expect(Object.keys(env)).toHaveLength(0)
  })

  it('fills one key per role across multiple plans', () => {
    const env: Record<string, string> = {}
    applyFixtureLoginUrls(env, [
      { role: 'Applicant', signInEntryUrl: ENTRY },
      { role: 'Reviewer', signInEntryUrl: 'https://staging.app.example/reviewer/login' },
    ])
    expect(env.AUTH_APPLICANT_LOGIN_URL).toBe(ENTRY)
    expect(env.AUTH_REVIEWER_LOGIN_URL).toBe('https://staging.app.example/reviewer/login')
  })
})
