/**
 * Vitest globalSetup — runs once per `vitest` invocation, before any
 * test file loads. The returned function runs once AFTER the entire
 * suite completes (including after a crash, when vitest is shutting
 * down). We use it as the teardown surface.
 *
 * What teardown does:
 *   - Drop every Mongo database on the test Mongo URI that is NOT in
 *     the `PROTECTED_DATABASES` strict allowlist. Reuses the
 *     `cleanupTestDatabases` library function from
 *     `src/scripts/cleanupTestDbs.ts`, which also backs the manual
 *     CLI. One allowlist, one place to change.
 *
 * Why a global teardown and not just `afterAll`:
 *   - Per-file `afterAll` hooks already drop their own database when
 *     they fire — but they don't fire when the test process is killed
 *     (debugger detach, OOM, Ctrl-C, vitest crash). Over time the
 *     dropped-by-crash databases pile up. The global teardown sweeps
 *     them on every run as a safety net.
 *
 * Connect failures are swallowed: a developer running unit tests on a
 * machine with no test Mongo container shouldn't see a noisy teardown
 * error. The library returns `{ connectError, ... }` in that case and
 * we log it as info.
 */
import { cleanupTestDatabases, DEFAULT_TEST_MONGO_URI } from './src/scripts/cleanupTestDbs.js'

// Vitest's globalSetup contract is `export default function setup()` —
// the function returns an optional teardown callback that runs once
// after the entire suite completes.
// Named `setup` / `teardown` exports are NOT recognized.
export default async function setup(): Promise<() => Promise<void>> {
  return async function teardown(): Promise<void> {
    const target = process.env.TEST_MONGODB_URI?.trim() || DEFAULT_TEST_MONGO_URI
    const result = await cleanupTestDatabases({ apply: true, target })
    if (result.connectError) {
      console.log(
        `[vitest.globalSetup] test Mongo unreachable at ${target}; skipping test-DB cleanup ` +
        `(${result.connectError.split('\n')[0]})`,
      )
      return
    }
    if (result.dropped.length === 0) {
      console.log('[vitest.globalSetup] no orphan test databases to drop')
      return
    }
    console.log(
      `[vitest.globalSetup] dropped ${result.dropped.length} orphan test database(s): ` +
      `${result.dropped.join(', ')}`,
    )
  }
}
