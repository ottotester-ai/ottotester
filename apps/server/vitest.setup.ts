/**
 * Vitest setup — global env defaults for the test runtime.
 *
 * `HINT_RETRIEVAL_MODE=topk` so tests that mock the legacy
 * `findActiveForVariant` path keep working without each having to
 * also mock the RAG retriever or `fetchHintsForAgent` itself.
 * Tests that exercise the dual / rag branches override this via
 * `process.env.HINT_RETRIEVAL_MODE = 'dual'` in their own
 * `beforeEach`, then restore in `afterEach`.
 *
 * Use a trim-and-truthy check rather than `??` so an empty-string
 * env value (`HINT_RETRIEVAL_MODE=''` from a docker-compose
 * `${HINT_RETRIEVAL_MODE:-}` interpolation, or a stray editor save)
 * still gets the default — same trap shape that bit the
 * `OPENAI_BASE_URL` resolution earlier.
 */
if (!process.env.HINT_RETRIEVAL_MODE?.trim()) {
  process.env.HINT_RETRIEVAL_MODE = 'topk'
}

/**
 * Tests start Playwright as the user running them, on a machine with no
 * test user and no firewall rights, so the fence around test code
 * (`infrastructure/playwright/testUser.ts`) is off here. Its own tests set
 * the setting per test. Never off in a compose file.
 */
if (!process.env.TEST_ISOLATION_ENABLED?.trim()) {
  process.env.TEST_ISOLATION_ENABLED = 'false'
}

/**
 * Live run folders in the temp folder, one per test's state folder, even in
 * the server's image, which sets one fixed path: test files run side by
 * side and clear their own. The container proof sets the image's path.
 */
process.env.RUN_CHECKOUT_DIR = ''

/**
 * Disable HIBP breach-list password screening during tests so the
 * integration suites that exercise signup / password change don't
 * make live network calls to api.pwnedpasswords.com (slow, flaky,
 * and a privacy-leaky default for unrelated tests). The dedicated
 * `hibp.test.ts` clears this var per-test where it specifically
 * exercises the screening path. See
 * docs/adrs/README.md#0011-password-policy for the production policy.
 */
if (!process.env.HIBP_SCREENING_ENABLED?.trim()) {
  process.env.HIBP_SCREENING_ENABLED = 'false'
}

/**
 * Recovery window. Production defaults to 0 (no hold — deletes are
 * permanent on the spot), but the recovery-flow integration suites were
 * written against a positive hold and exercise the soft-delete + restore
 * path. Default the test runtime to 30 days so those keep passing; the
 * window-0 (permanent-delete) suites set `RECOVERY_WINDOW_DAYS='0'` before
 * importing the modules under test, since the value is read at module load.
 */
if (!process.env.RECOVERY_WINDOW_DAYS?.trim()) {
  process.env.RECOVERY_WINDOW_DAYS = '30'
}
