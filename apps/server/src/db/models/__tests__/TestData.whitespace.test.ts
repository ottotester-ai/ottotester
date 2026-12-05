/**
 * `normalizeStep` trims the safe credential fields on every read and
 * write, but never the bearer fields. Because the AC turns on the real
 * encrypt/decrypt boundary, the password check reads the value back through
 * the decrypting normalizer (not the raw stored payload).
 */
// Real field encryption runs in the normalizer; give it a valid test key.
// (secretField reads MASTER_KEY per call, so setting it before the test
// bodies run is enough.)
process.env.MASTER_KEY = Buffer.alloc(32, 'k').toString('base64')

import { describe, it, expect } from 'vitest'
import { normalizeCredential } from '@server/db/models/TestData.js'
import { encryptSecret } from '@server/infrastructure/crypto/secretField.js'

function step(overrides: Record<string, unknown>) {
  return normalizeCredential({ role: 'Applicant', steps: [{ name: 'default', method: 'basic', ...overrides }] }).steps[0]
}

describe('normalizeStep whitespace handling', () => {
  it('trims the safe fields — username, TOTP secret, client id, login URL, token endpoint', () => {
    const s = step({
      username: ' bob ',
      totpSecret: ' sec ',
      clientId: ' cid ',
      loginUrl: ' https://app/login ',
      tokenEndpoint: ' https://app/token ',
    })
    expect(s.username).toBe('bob')
    expect(s.totpSecret).toBe('sec')
    expect(s.clientId).toBe('cid')
    expect(s.loginUrl).toBe('https://app/login')
    expect(s.tokenEndpoint).toBe('https://app/token')
  })

  it('never trims bearer fields — a password survives the real encrypt→decrypt boundary', () => {
    // Stored exactly as a save leaves it: encrypted. Read back through the
    // decrypting normalizer, not the raw payload — the only check that proves
    // the surrounding whitespace survived the full write/read round trip.
    const s = step({
      password: encryptSecret('hunter2 '),
      token: encryptSecret(' bearer\t'),
      clientSecret: encryptSecret(' sec with spaces '),
    })
    expect(s.password).toBe('hunter2 ')
    expect(s.token).toBe(' bearer\t')
    expect(s.clientSecret).toBe(' sec with spaces ')
  })

  it('repairs an existing stored row on read, with no migration', () => {
    expect(step({ username: ' legacy-user ' }).username).toBe('legacy-user')
    expect(step({ totpSecret: encryptSecret(' legacy-secret ') }).totpSecret).toBe('legacy-secret')
  })

  it('a whitespace-only safe field normalizes to undefined, not an empty string', () => {
    expect(step({ username: '   ' }).username).toBeUndefined()
    expect(step({ clientId: '\n\t' }).clientId).toBeUndefined()
  })
})
