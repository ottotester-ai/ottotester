/**
 * `match_library_fixture` waterfall — local fixture plan first, then
 * SystemFixture library, then compose.
 *
 * Binding now lives per-credential on
 * `TestData.credentials[i].loginFixtureBinding`. These
 * tests assert that:
 *   - the mode is read straight off the credential (no variant-level
 *     resolver in the call path)
 *   - `mode === 'none'` on the credential short-circuits before the
 *     local fixture-plan check OR the URL match
 *   - the existing three-step waterfall semantics are preserved
 *
 * Before this rewrite the tool only checked for an existing variant
 * fixture plan when binding mode was `'library'` AND the existing
 * plan had `sourceLibraryId` set — leaving planner-composed fixture
 * plans invisible on mode='auto' variants. Phoenix trace evidence
 * showed the planner duplicating an existing
 * subscriber fixture as a result. The waterfall is now:
 *
 *   1. Local fixture plan for this role on this variant → return it,
 *      regardless of provenance (library-sourced or planner-composed).
 *   2. SystemFixture library URL-pattern match → copy template, return.
 *   3. No local, no URL match → matched=false → planner composes.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  // What `findCredentialByRole(variantId, role)` returns. The credential
  // carries its own `loginFixtureBinding` — the tool reads the mode off
  // it directly (no variant-level resolver in the call path any more).
  credentialResult: null as null | {
    roles?: string[]
    loginFixtureBinding?: { mode: 'library' | 'auto' | 'none'; libraryId?: string }
  },
  // What `testCaseRepo.findFixturePlanByRole(variantId, role)` returns.
  fixturePlanResult: null as null | {
    _id: string
    sourceLibraryId?: string
    sourceLibraryVersion?: number
  },
  // What the shared `copyLibraryFixtureByUrl(...)` core returns. Step 2
  // of the waterfall (catalog match + copy) was lifted into this single
  // function so the planner tool, the run-start L2 resolver, and the
  // generator pre-check all share one implementation; the tool just
  // forwards (url, role, via:'planner.landedUrl') to it. null => no
  // catalog entry covered the URL hostname.
  copyByUrlResult: null as null | {
    testCaseId: string
    libraryId: string
    libraryVersion: number
    matchedPattern: string
  },
  findCredentialByRoleSpy: vi.fn(),
  findFixturePlanByRoleSpy: vi.fn(),
  copyByUrlSpy: vi.fn(),
}))

vi.mock('@server/domain/credentials/credentialsRepository.js', () => ({
  findCredentialByRole: hoisted.findCredentialByRoleSpy,
}))

vi.mock('@server/domain/testCases/index.js', () => ({
  testCaseRepo: {
    findFixturePlanByRole: hoisted.findFixturePlanByRoleSpy,
  },
}))

vi.mock('@server/application/fixtures/librarySelector.js', () => ({
  copyLibraryFixtureByUrl: hoisted.copyByUrlSpy,
}))

import { handleMatchLibraryFixture } from '../matchLibraryFixture.js'

const makeParams = (overrides: Partial<Parameters<typeof handleMatchLibraryFixture>[0]> = {}) => ({
  args: { url: 'https://app.example.com/login', role: 'subscriber' },
  workspaceId: 'ws-1',
  applicationId: 'app-1',
  variantId: 'variant-1',
  runId: 'run-1',
  runDir: '/tmp/run',
  log: () => {},
  ...overrides,
})

const subscriberCredential = { roles: ['subscriber'] }

beforeEach(() => {
  hoisted.credentialResult = subscriberCredential
  hoisted.fixturePlanResult = null
  hoisted.copyByUrlResult = null
  hoisted.findCredentialByRoleSpy.mockReset()
  hoisted.findCredentialByRoleSpy.mockImplementation(async () => hoisted.credentialResult)
  hoisted.findFixturePlanByRoleSpy.mockReset()
  hoisted.findFixturePlanByRoleSpy.mockImplementation(async () => hoisted.fixturePlanResult)
  hoisted.copyByUrlSpy.mockReset()
  hoisted.copyByUrlSpy.mockImplementation(async () => hoisted.copyByUrlResult)
})

describe('handleMatchLibraryFixture — binding source', () => {
  it('reads the binding from the credential, not a variant-level resolver', async () => {
    // The credential carries `loginFixtureBinding`; the tool must
    // consult that directly. No variant-level resolver call is made
    // (we never imported one — the lack of a mock for it would crash
    // if the code accidentally re-imported the deleted resolver).
    hoisted.credentialResult = {
      roles: ['subscriber'],
      loginFixtureBinding: { mode: 'auto' },
    }
    hoisted.fixturePlanResult = { _id: 'tc-existing' }

    const result = JSON.parse(await handleMatchLibraryFixture(makeParams()))

    expect(result.matched).toBe(true)
    expect(hoisted.findCredentialByRoleSpy).toHaveBeenCalledWith('variant-1', 'subscriber')
  })

  it('defaults absent loginFixtureBinding to mode="auto" (backward-compat)', async () => {
    // Older credentials without a per-credential binding fell back
    // to whatever the variant-level resolver decided. Now the
    // variant-level surface is gone — absent binding => auto, which
    // matches the historical default behavior end users observed.
    hoisted.credentialResult = { roles: ['subscriber'] }  // no binding
    hoisted.copyByUrlResult = {
      testCaseId: 'tc-newly-copied', libraryId: 'loginGov', libraryVersion: 2,
      matchedPattern: '*.identitysandbox.gov',
    }

    const result = JSON.parse(await handleMatchLibraryFixture(makeParams()))

    expect(result.matched).toBe(true)
    expect(result.fixtureId).toBe('tc-newly-copied')
  })
})

describe('handleMatchLibraryFixture — step 1: local fixture plan check', () => {
  it('returns matched=true when a planner-composed fixture plan exists (no sourceLibraryId)', async () => {
    // The regression case. Pre-fix this scenario went straight to the
    // library URL match because the mode='auto' path skipped the local
    // check entirely. Now it returns the existing fixture plan.
    hoisted.fixturePlanResult = { _id: 'tc-existing' }
    hoisted.credentialResult = {
      roles: ['subscriber'],
      loginFixtureBinding: { mode: 'auto' },
    }

    const result = JSON.parse(await handleMatchLibraryFixture(makeParams()))

    expect(result.matched).toBe(true)
    expect(result.fixtureId).toBe('tc-existing')
    expect(result.libraryId).toBeUndefined()
    expect(result.libraryVersion).toBeUndefined()
    expect(result.reason).toMatch(/composed by a prior planner run/i)
    // We must NOT have called the library URL matcher or copier.
    expect(hoisted.copyByUrlSpy).not.toHaveBeenCalled()
  })

  it('returns matched=true when a library-sourced fixture plan exists (sourceLibraryId set)', async () => {
    hoisted.fixturePlanResult = {
      _id: 'tc-from-library',
      sourceLibraryId: 'loginGov',
      sourceLibraryVersion: 3,
    }
    hoisted.credentialResult = {
      roles: ['subscriber'],
      loginFixtureBinding: { mode: 'auto' },
    }

    const result = JSON.parse(await handleMatchLibraryFixture(makeParams()))

    expect(result.matched).toBe(true)
    expect(result.fixtureId).toBe('tc-from-library')
    expect(result.libraryId).toBe('loginGov')
    expect(result.libraryVersion).toBe(3)
    expect(result.reason).toMatch(/library-sourced/i)
    expect(hoisted.copyByUrlSpy).not.toHaveBeenCalled()
  })

  it('returns matched=true on mode=library when an existing plan is present, regardless of sourceLibraryId', async () => {
    // Pre-fix mode='library' required sourceLibraryId to be set;
    // post-fix the local check happens before mode-branching so any
    // existing fixture plan wins.
    hoisted.fixturePlanResult = { _id: 'tc-existing' }
    hoisted.credentialResult = {
      roles: ['subscriber'],
      loginFixtureBinding: { mode: 'library', libraryId: 'loginGov' },
    }

    const result = JSON.parse(await handleMatchLibraryFixture(makeParams()))

    expect(result.matched).toBe(true)
    expect(result.fixtureId).toBe('tc-existing')
    expect(hoisted.copyByUrlSpy).not.toHaveBeenCalled()
  })
})

describe('handleMatchLibraryFixture — step 2: library URL match when no local plan', () => {
  it('forwards to the shared URL resolver (with planner.landedUrl provenance) when no fixture plan exists locally', async () => {
    hoisted.fixturePlanResult = null
    hoisted.copyByUrlResult = {
      testCaseId: 'tc-newly-copied', libraryId: 'loginGov', libraryVersion: 2,
      matchedPattern: '*.identitysandbox.gov',
    }

    const result = JSON.parse(await handleMatchLibraryFixture(makeParams()))

    expect(result.matched).toBe(true)
    expect(result.fixtureId).toBe('tc-newly-copied')
    expect(result.libraryId).toBe('loginGov')
    expect(result.matchedPattern).toBe('*.identitysandbox.gov')
    expect(hoisted.copyByUrlSpy).toHaveBeenCalledTimes(1)
    // The tool tags planner-discovered URLs so the write-back memo records
    // them for deterministic resolution on the next run.
    expect(hoisted.copyByUrlSpy).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://app.example.com/login', role: 'subscriber', via: 'planner.landedUrl' }),
    )
  })

})

describe('handleMatchLibraryFixture — step 3: compose when neither local nor library covers it', () => {
  it('returns matched=false with the compose-yourself reason', async () => {
    hoisted.fixturePlanResult = null
    hoisted.copyByUrlResult = null // no catalog entry covers the URL

    const result = JSON.parse(await handleMatchLibraryFixture(makeParams()))

    expect(result.matched).toBe(false)
    expect(result.reason).toMatch(/Compose the fixture yourself with fill_login_step/i)
    // The resolver was consulted (step 2) but returned no match.
    expect(hoisted.copyByUrlSpy).toHaveBeenCalledTimes(1)
  })
})

describe('handleMatchLibraryFixture — early-out paths', () => {
  it('returns matched=false when no credential exists for the role', async () => {
    hoisted.credentialResult = null

    const result = JSON.parse(await handleMatchLibraryFixture(makeParams()))

    expect(result.matched).toBe(false)
    expect(result.reason).toMatch(/No credential exists for role/i)
    // Skip the local check entirely — early out before that.
    expect(hoisted.findFixturePlanByRoleSpy).not.toHaveBeenCalled()
  })

  it('returns matched=false when the credential\'s loginFixtureBinding.mode is "none" (user opted out)', async () => {
    // Read straight off the credential. Short-circuits
    // before the local fixture-plan check OR the URL match.
    hoisted.credentialResult = {
      roles: ['subscriber'],
      loginFixtureBinding: { mode: 'none' },
    }
    hoisted.fixturePlanResult = { _id: 'tc-existing' }  // would otherwise match

    const result = JSON.parse(await handleMatchLibraryFixture(makeParams()))

    expect(result.matched).toBe(false)
    expect(result.reason).toMatch(/opted out/i)
    // Mode=none bypasses the local check by design.
    expect(hoisted.findFixturePlanByRoleSpy).not.toHaveBeenCalled()
    expect(hoisted.copyByUrlSpy).not.toHaveBeenCalled()
  })

  it('returns matched=false when url or role is missing', async () => {
    const result = JSON.parse(
      await handleMatchLibraryFixture(makeParams({ args: { url: '', role: 'subscriber' } })),
    )
    expect(result.matched).toBe(false)
    expect(result.reason).toMatch(/url and role are required/i)
  })
})
