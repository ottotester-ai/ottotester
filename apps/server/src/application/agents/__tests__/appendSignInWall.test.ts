/**
 * Unit tests for `appendSignInWall` — the pure folder that turns
 * the planner's per-call `fill_login_step` results into a role's saved,
 * replayable `signInWalk`. No Mongo, no planner loop: just the shape logic
 * that the sign-in replay reads back.
 */
import { describe, it, expect } from 'vitest'
import { appendSignInWall } from '../planner.js'
import type { FillLoginStepResult } from '@server/infrastructure/auth/index.js'

function result(over: Partial<FillLoginStepResult>): FillLoginStepResult {
  return { ok: true, url: '', pageTitle: '', ...over }
}

describe('appendSignInWall', () => {
  it('seeds loginUrl + reachedUrl + one step from the first wall', () => {
    const walk = appendSignInWall(undefined, result({
      url: 'https://app.example/dashboard',
      walk: { loginUrl: 'https://app.example/login', selectors: { username: '#u', password: '#p' }, submit: '#go', filled: ['username', 'password'] },
    }))
    expect(walk).toEqual({
      loginUrl: 'https://app.example/login',
      reachedUrl: 'https://app.example/dashboard',
      steps: [{ selectors: { username: '#u', password: '#p' }, submit: '#go' }],
    })
  })

  it('appends a second wall and updates reachedUrl to the latest (multi-page login)', () => {
    const first = appendSignInWall(undefined, result({
      url: 'https://idp.example/mfa',
      walk: { loginUrl: 'https://idp.example/login', selectors: { username: '#u', password: '#p' }, submit: '#next', filled: ['username', 'password'] },
    }))
    const second = appendSignInWall(first, result({
      url: 'https://app.example/home',
      walk: { loginUrl: 'https://idp.example/mfa', selectors: { totp: '#code' }, submit: '#verify', filled: ['totp'] },
    }))
    expect(second).toEqual({
      loginUrl: 'https://idp.example/login', // first wall's loginUrl is preserved
      reachedUrl: 'https://app.example/home', // latest wall wins
      steps: [
        { selectors: { username: '#u', password: '#p' }, submit: '#next' },
        { selectors: { totp: '#code' }, submit: '#verify' },
      ],
    })
  })

  it('omits submit when the wall had none', () => {
    const walk = appendSignInWall(undefined, result({
      url: 'https://app.example/home',
      walk: { loginUrl: 'https://app.example/login', selectors: { token: '#t' }, filled: ['token'] },
    }))
    expect(walk?.steps[0]).toEqual({ selectors: { token: '#t' } })
    expect(walk?.steps[0]).not.toHaveProperty('submit')
  })

  it('returns the current walk unchanged when the result carries no walk', () => {
    const current = { loginUrl: 'https://app.example/login', steps: [{ selectors: { username: '#u' } }] }
    expect(appendSignInWall(current, result({ ok: false, error: 'nope' }))).toBe(current)
  })

  it('does not mutate the input walk (pure)', () => {
    const current = { loginUrl: 'https://app.example/login', reachedUrl: 'https://app.example/a', steps: [{ selectors: { username: '#u' } }] }
    const before = JSON.stringify(current)
    appendSignInWall(current, result({
      url: 'https://app.example/b',
      walk: { loginUrl: 'https://app.example/login', selectors: { password: '#p' }, submit: '#go', filled: ['password'] },
    }))
    expect(JSON.stringify(current)).toBe(before)
  })
})
