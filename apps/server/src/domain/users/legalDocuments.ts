/**
 * legalDocuments — the terms and privacy pages this installation asks
 * people to agree to at signup, if any.
 *
 * Two settings, `TERMS_URL` and `PRIVACY_URL`, each optional and blank by
 * default. A self-hosted copy has no reason to make its people agree to
 * the terms of a hosted service they are not using, so nothing is asked
 * unless the installation names its own pages. Our hosted service sets
 * both to ours.
 *
 * Server settings rather than frontend build settings because the server
 * is the one that records agreement (`termsConsentRepository`). It has to
 * know whether anything was asked; a build setting it cannot see would
 * leave it recording agreement either way.
 *
 * Lives beside `termsConsentRepository.ts`, which records the agreement
 * these links ask for. Reads `process.env` on every call so a test can
 * change a setting without reloading the module.
 */

export const LEGAL_DOCUMENT_SETTINGS = ['TERMS_URL', 'PRIVACY_URL'] as const

export interface LegalDocumentUrls {
  termsUrl?: string
  privacyUrl?: string
}

function read(name: (typeof LEGAL_DOCUMENT_SETTINGS)[number], env: NodeJS.ProcessEnv): string | undefined {
  const raw = env[name]?.trim()
  return raw ? raw : undefined
}

function isWebAddress(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Refuse to start when either setting is set to something that is not an
 * http or https address. A typo would otherwise put a broken link, or a
 * `javascript:` one, on the signup screen. Called once at startup.
 */
export function assertLegalDocumentUrls(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of LEGAL_DOCUMENT_SETTINGS) {
    const value = read(name, env)
    if (value !== undefined && !isWebAddress(value)) {
      throw new Error(
        `ERROR: ${name} is "${value}". It must be a full http or https address, such as https://example.com/terms, or left blank.`,
      )
    }
  }
}

/** The pages that are set. An empty object means signup asks nothing. */
export function legalDocumentUrls(env: NodeJS.ProcessEnv = process.env): LegalDocumentUrls {
  const termsUrl = read('TERMS_URL', env)
  const privacyUrl = read('PRIVACY_URL', env)
  return {
    ...(termsUrl ? { termsUrl } : {}),
    ...(privacyUrl ? { privacyUrl } : {}),
  }
}

/** True when signup asks the person to agree to at least one page. */
export function asksForAgreement(env: NodeJS.ProcessEnv = process.env): boolean {
  const urls = legalDocumentUrls(env)
  return Boolean(urls.termsUrl || urls.privacyUrl)
}
