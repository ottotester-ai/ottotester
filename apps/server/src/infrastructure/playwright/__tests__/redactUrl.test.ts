/**
 * URL secret-redaction. Captured resource URLs are kept in full and
 * surface in the Issues card, the PDF export, and the run-completed email, so
 * secret-looking query VALUES are scrubbed at capture time.
 */
import { describe, it, expect } from 'vitest'
import { namesSecret, originAndPath, redactUrlSecrets } from '../redactUrl.js'

describe('redactUrlSecrets', () => {
  it('leaves a URL with no query string untouched', () => {
    expect(redactUrlSecrets('https://x/images/flag.png')).toBe('https://x/images/flag.png')
  })

  it('keeps non-sensitive params verbatim', () => {
    const url = 'https://x/api/items?id=42&page=2&sort=name&code=US'
    expect(redactUrlSecrets(url)).toBe(url)
  })

  it('redacts the values of secret-named params, keeping names + structure', () => {
    expect(redactUrlSecrets('https://x/api/a?id=1&token=abc&sig=def&signature=ghi'))
      .toBe('https://x/api/a?id=1&token=[redacted]&sig=[redacted]&signature=[redacted]')
  })

  it('matches case-insensitively and on compound names', () => {
    expect(redactUrlSecrets('https://x/a?Access_Token=z&csrf_token=q&app_secret=s&keep=1'))
      .toBe('https://x/a?Access_Token=[redacted]&csrf_token=[redacted]&app_secret=[redacted]&keep=1')
  })

  it('does not over-match innocuous names (monkey, sort key, country code)', () => {
    const url = 'https://x/a?monkey=1&sortkey=name&code=US'
    expect(redactUrlSecrets(url)).toBe(url)
  })

  it('works on a path-only URL and preserves the fragment', () => {
    expect(redactUrlSecrets('/api/asset?id=9&token=secretval#section'))
      .toBe('/api/asset?id=9&token=[redacted]#section')
  })

  it('leaves a bare flag param (no value) alone', () => {
    expect(redactUrlSecrets('https://x/a?token&id=1')).toBe('https://x/a?token&id=1')
  })
})

describe('namesSecret', () => {
  it("reads a name by its words, in any case and number, and takes code's own names besides", () => {
    for (const name of ['dbPassword', 'ADMIN_TOKENS', 'x-api-key', 'userOTP', 'HTTPCookie', 'credentials', 'sessionIds', 'access key', 'passphrase']) expect(namesSecret(name), name).toBe(true)
    for (const name of ['monkey', 'keyPersonName', 'pinnedItem', 'tokenizer', 'sessionTitle', 'key', 'accessList', 'compass', '']) expect(namesSecret(name), name).toBe(false)
  })

  it("leaves what an address hides as it was: the names a form's fields have in code are hidden there still", () => {
    for (const name of ['auth', 'sig', 'signature', 'session', 'sid']) {
      expect(namesSecret(name), name).toBe(false)
      expect(redactUrlSecrets(`https://x/a?${name}=v`)).toBe(`https://x/a?${name}=[redacted]`)
    }
    for (const name of ['otp', 'totp', 'pin', 'cookie', 'bearer', 'passphrase']) expect(redactUrlSecrets(`https://x/a?${name}=v`)).toBe(`https://x/a?${name}=v`)
  })
})

describe('originAndPath', () => {
  it('drops user-info, the query and the fragment', () => {
    expect(originAndPath('https://u:p@site.test/cb?code=abc&state=xyz#t=1')).toBe('https://site.test/cb')
  })

  it('keeps a port and the trailing slash', () => {
    expect(originAndPath('http://localhost:8091/basic/')).toBe('http://localhost:8091/basic/')
  })

  it('returns nothing for an address that is not a web page or does not parse', () => {
    expect(originAndPath('about:blank')).toBeUndefined()
    expect(originAndPath('data:text/html,<p>x</p>')).toBeUndefined()
    expect(originAndPath('/relative/path')).toBeUndefined()
  })
})
