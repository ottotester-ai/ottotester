/**
 * `normalizeStep` must carry the discovered-address suggestion
 * (`suggestedLoginUrl` / `suggestedLoginUrlAt`) through normalization, so the
 * credentials screen can OFFER it on read and a normal save ROUND-TRIPS it on
 * write. An explicit "use the found address" clears it by sending the
 * credential WITHOUT those fields (with `loginUrlSource: 'operator'`).
 */
// normalizeStep runs the field decryptor; give it a valid key.
process.env.MASTER_KEY = Buffer.alloc(32, 'k').toString('base64')

import { describe, it, expect } from 'vitest'
import { normalizeCredential } from '@server/db/models/TestData.js'

function step(overrides: Record<string, unknown>) {
  return normalizeCredential({ role: 'Applicant', steps: [{ name: 'default', method: 'basic', ...overrides }] }).steps[0]
}

describe('normalizeStep — discovered-address suggestion round-trip', () => {
  it('preserves suggestedLoginUrl + suggestedLoginUrlAt (Date in, Date out)', () => {
    const at = new Date('2026-08-20T00:00:00.000Z')
    const s = step({
      loginUrl: 'https://app/login',
      suggestedLoginUrl: 'https://app/api/auth/login',
      suggestedLoginUrlAt: at,
    })
    expect(s.suggestedLoginUrl).toBe('https://app/api/auth/login')
    expect(s.suggestedLoginUrlAt).toEqual(at)
  })

  it('parses an ISO-string suggestedLoginUrlAt from a PUT payload into a Date', () => {
    const s = step({ suggestedLoginUrl: 'https://app/api/auth/login', suggestedLoginUrlAt: '2026-08-20T00:00:00.000Z' })
    expect(s.suggestedLoginUrlAt).toBeInstanceOf(Date)
  })

  it('drops a malformed suggestedLoginUrlAt rather than keeping an Invalid Date', () => {
    const s = step({ suggestedLoginUrl: 'https://app/api/auth/login', suggestedLoginUrlAt: 'not-a-date' })
    expect(s.suggestedLoginUrlAt).toBeUndefined()
    expect(s.suggestedLoginUrl).toBe('https://app/api/auth/login') // the address itself survives
  })

  it('clears the suggestion when the payload omits it — the accept case', () => {
    const s = step({ loginUrl: 'https://app/api/auth/login', loginUrlSource: 'operator' })
    expect(s.suggestedLoginUrl).toBeUndefined()
    expect(s.suggestedLoginUrlAt).toBeUndefined()
    expect(s.loginUrlSource).toBe('operator')
  })
})
