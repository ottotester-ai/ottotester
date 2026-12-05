/**
 * Noop smoke fixture — diagnostic only, no IdP traffic.
 *
 * Verifies that credential env vars (`AUTH_<ROLE>_USERNAME`, etc.)
 * actually reach the Playwright subprocess. Lets the user prove out
 * orchestrator → spawn → spec env-var plumbing without burning a real
 * login attempt against an IdP whose lockout policies are unforgiving.
 *
 * Writes an empty storageState so dependent tests can still wire up
 * end-to-end (they won't be authenticated, but the orchestration
 * mechanism — fixture project → setup project → dependent project —
 * exercises fully).
 */
import type { SystemFixtureTemplate } from './types.js'

const SPEC_TEMPLATE = `import { test } from '@playwright/test'
import { assertCredentialEnv } from '../totp.js'

test('Smoke: env vars present for {{ROLE}}', async ({ page }) => {
  assertCredentialEnv('{{ROLE}}', ['USERNAME', 'PASSWORD'])
  await page.context().storageState({ path: '.auth/{{ROLE}}.json' })
})
`

export const noopSmokeTemplate: SystemFixtureTemplate = {
  id: 'noopSmoke',
  name: 'Smoke check (no IdP traffic)',
  description: 'Diagnostic fixture: asserts credential env vars are visible to the Playwright subprocess. No real authentication, no IdP requests. Use to verify env-var plumbing without spending login attempts.',
  urlPatterns: [],
  specTemplate: SPEC_TEMPLATE,
  requiredFields: ['USERNAME', 'PASSWORD'],
  version: 1,
}
