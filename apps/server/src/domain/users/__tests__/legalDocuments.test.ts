/**
 * legalDocuments — which terms and privacy pages signup asks people to
 * agree to, and the startup check on the two settings.
 */
import { describe, it, expect } from 'vitest'

import {
  assertLegalDocumentUrls,
  asksForAgreement,
  legalDocumentUrls,
} from '@server/domain/users/legalDocuments.js'

describe('legalDocumentUrls', () => {
  it('returns nothing when neither page is set', () => {
    expect(legalDocumentUrls({})).toEqual({})
    expect(asksForAgreement({})).toBe(false)
  })

  it('treats a blank or whitespace value as unset', () => {
    const env = { TERMS_URL: '', PRIVACY_URL: '   ' }
    expect(legalDocumentUrls(env)).toEqual({})
    expect(asksForAgreement(env)).toBe(false)
  })

  it('returns only the page that is set', () => {
    const env = { PRIVACY_URL: 'https://example.com/privacy' }
    expect(legalDocumentUrls(env)).toEqual({ privacyUrl: 'https://example.com/privacy' })
    expect(asksForAgreement(env)).toBe(true)
  })

  it('returns both when both are set', () => {
    const env = { TERMS_URL: ' https://example.com/terms ', PRIVACY_URL: 'http://example.com/privacy' }
    expect(legalDocumentUrls(env)).toEqual({
      termsUrl: 'https://example.com/terms',
      privacyUrl: 'http://example.com/privacy',
    })
  })
})

describe('assertLegalDocumentUrls', () => {
  it('accepts unset and http or https values', () => {
    expect(() => assertLegalDocumentUrls({})).not.toThrow()
    expect(() =>
      assertLegalDocumentUrls({ TERMS_URL: 'https://example.com/terms', PRIVACY_URL: 'http://intranet/privacy' }),
    ).not.toThrow()
  })

  it.each([
    ['TERMS_URL', 'example.com/terms'],
    ['TERMS_URL', 'javascript:alert(1)'],
    ['PRIVACY_URL', 'ftp://example.com/privacy'],
    ['PRIVACY_URL', '/privacy'],
  ])('refuses %s=%s and names the setting', (name, value) => {
    expect(() => assertLegalDocumentUrls({ [name]: value })).toThrow(name)
  })
})
