/**
 * `withRegisteredSecrets`: work run outside a run, such as the repair
 * script that audits unscored scripts, masks what it saves with the values
 * it was given, and stops masking them when it ends, even when it fails.
 */
import { describe, expect, it } from 'vitest'
import { maskRecursive, withRegisteredSecrets } from '../redaction.js'

const SECRET = 'hunter2-acme-password'

describe('withRegisteredSecrets', () => {
  it('masks the values while the work runs, and not after', async () => {
    const during = await withRegisteredSecrets([SECRET], async () => maskRecursive(`types ${SECRET}`))
    expect(during).toBe('types [REDACTED]')
    expect(maskRecursive(`types ${SECRET}`)).toBe(`types ${SECRET}`)
  })

  it('disposes them when the work throws', async () => {
    await expect(withRegisteredSecrets([SECRET], async () => { throw new Error('audit failed') })).rejects.toThrow('audit failed')
    expect(maskRecursive(SECRET)).toBe(SECRET)
  })
})
