/**
 * Integration smoke test for the Better Auth React client wiring.
 *
 * Pairs with apps/server/src/services/auth/__tests__/betterAuth.integration.test.ts
 * (Phase 1) to prove the round-trip works at *both* boundaries:
 *   - Phase 1: server handler responds correctly to direct HTTP
 *   - Phase 2: frontend authClient module makes the same call shape
 *
 * Catches the regressions that are easy to hide between Phase 1 and
 * Phase 3 (when actual UI ships): wrong baseURL pattern, broken plugin
 * config, accidentally consumed body, version drift between server's
 * better-auth and frontend's. We don't render React here — just call
 * `authClient.getSession()` (the Promise method, no hook), which is
 * what the React hook calls under the hood.
 *
 * Skips if the dev backend isn't running on localhost:3002 — keeps
 * `pnpm test` green on machines without docker up.
 */
import { describe, it, expect } from 'vitest'

import { authClient } from '../authClient.js'

const BACKEND = 'http://localhost:3002'

async function backendReachable(): Promise<boolean> {
  try {
    const res = await fetch(`${BACKEND}/api/health`, {
      signal: AbortSignal.timeout(1500),
    })
    return res.ok
  } catch {
    return false
  }
}

const reachable = await backendReachable()

describe.skipIf(!reachable)('Better Auth Phase 2 — React client wiring', () => {
  it('authClient.getSession() returns { data: null } against the running backend', async () => {
    const result = await authClient.getSession()
    // Better Auth returns { data: null, error: null } for unauthenticated
    // sessions. Just assert the shape; don't be strict about extra fields
    // the SDK might add in patch releases.
    expect(result).toBeTruthy()
    expect(result.data).toBeNull()
    expect(result.error).toBeNull()
  })
})
