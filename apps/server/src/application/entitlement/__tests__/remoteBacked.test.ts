/**
 * The entitlement implementation that asks OttoCloud.
 *
 * **What these are really guarding.** Three of the defects in this slice
 * were caught by review rather than by a failing test, and each one had the
 * property that everything passed while the feature did not work:
 *
 *  - Moving only the methods named after credits leaves every real run on
 *    local billing, because admission calls `requireCapacity`.
 *  - Replay was described as exempt from credits. It is not; it asks and
 *    then does not refuse.
 *  - Inferring the deployment shape from whether a key is set lets a
 *    multi-tenant install bill every tenant to one account.
 *
 * So the tests below assert on what was asked and of whom, not only on what
 * came back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const askMaySpend = vi.fn()
const askOrgEntitlements = vi.fn()
const requirePlanCapacity = vi.fn()
const findAccountKeyByOrgId = vi.fn()

vi.mock('@server/infrastructure/accounts/accountServiceClient.js', () => ({
  askMaySpend,
  askOrgEntitlements,
}))
vi.mock('@server/domain/orgs/settings/orgSettingsRepository.js', () => ({
  findAccountKeyByOrgId,
}))
// The capacity guard, so a test can see the caps the port injects and whether
// the remote path reached the credit gate. Mocked rather than spied because
// reaching the wrong branch is the failure being guarded.
vi.mock('@server/application/capacity/planCapacity.js', () => ({
  requirePlanCapacity,
  requireCostAndRunAllowance: vi.fn(),
}))

/** The account service answers a hosted /entitlements read. Default:
 * every cap unbounded, no features, no agent-model overrides. */
function entitles(limits: Record<string, number | null> = {}): void {
  askOrgEntitlements.mockResolvedValue({
    kind: 'answered',
    body: {
      limits: {
        maxApplications: null,
        maxWorkspaces: null,
        maxUserAccounts: null,
        maxMonthlyRuns: null,
        maxMonthlyAgentCostCents: null,
        maxTestScripts: null,
        ...limits,
      },
      features: [],
      agentModels: null,
    },
  })
}

const { remoteBackedEntitlement } = await import('../remoteBacked.js')
const { openBackedEntitlement } = await import('../openBacked.js')
const { EntitlementsUnreachable } = await import('../types.js')
const { _resetForTests, FRESH_FOR_MS_FOR_TESTS } = await import('../lastAnswer.js')

const ENV = ['ACCOUNT_SCOPE', 'ACCOUNT_ID', 'MODEL_API_KEY_OTTOCLOUD', 'ACCOUNT_SERVICE_URL'] as const
const original: Partial<Record<(typeof ENV)[number], string | undefined>> = {}

/** The service answers this next, optionally saying why it refused. */
function answers(maySpend: boolean, reason?: string): void {
  askMaySpend.mockResolvedValue({
    kind: 'answered',
    maySpend,
    balanceCents: maySpend ? 500 : 0,
    ...(reason ? { reason } : {}),
  })
}

beforeEach(() => {
  for (const k of ENV) original[k] = process.env[k]
  vi.clearAllMocks()
  _resetForTests()
  process.env.ACCOUNT_SCOPE = 'install'
  // No ACCOUNT_ID: the credential alone links the install.
  delete process.env.ACCOUNT_ID
  process.env.MODEL_API_KEY_OTTOCLOUD = 'occ_secret'
  process.env.ACCOUNT_SERVICE_URL = 'https://x.test'
  entitles() // hosted caps read answers by default; a test overrides as needed
})

afterEach(() => {
  for (const k of ENV) {
    if (original[k] === undefined) delete process.env[k]
    else process.env[k] = original[k]
  }
})

describe('the spend-accounting methods', () => {
  // The remote adapter does not reimplement measuring — it inherits the
  // billing-backed methods by spreading them, so a hosted run is measured by
  // the same wired call that injects the billing hooks. If a later change
  // overrides these on the remote side, this catches it: the hosted path
  // would silently stop snapshotting the allowance and firing the threshold
  // alerts, with nothing else failing.
  it('inherits recordRunSpend from the billing-backed adapter', () => {
    expect(remoteBackedEntitlement.recordRunSpend).toBe(openBackedEntitlement.recordRunSpend)
  })

  it('inherits recordOutOfRunSpend from the billing-backed adapter', () => {
    expect(remoteBackedEntitlement.recordOutOfRunSpend).toBe(
      openBackedEntitlement.recordOutOfRunSpend,
    )
  })
})

describe('an authoring run', () => {
  it('asks the account service for spend permission', async () => {
    // The defect this whole slice nearly shipped. Admission goes through
    // `requireCapacity`, so an implementation that only replaced the
    // credit-named methods would never ask the account service on an
    // authoring run and would look switched while it was not. The
    // authoring path must reach `askMaySpend`.
    answers(true)

    await remoteBackedEntitlement.requireCapacity('org-1', { kind: 'run', runKind: 'authoring' })

    expect(askMaySpend).toHaveBeenCalledOnce()
  })

  it('enforces the caps read from the account service', async () => {
    // The cost ceiling, run allowance and script cap now come from the
    // account service's /entitlements, and are injected into the guard.
    answers(true)
    entitles({ maxMonthlyRuns: 100 })

    await remoteBackedEntitlement.requireCapacity('org-1', { kind: 'run', runKind: 'authoring' })

    expect(requirePlanCapacity).toHaveBeenCalledWith(
      'org-1',
      { kind: 'run', runKind: 'authoring' },
      expect.objectContaining({ maxMonthlyRuns: 100 }),
    )
  })

  it('refuses with the same error local billing throws', async () => {
    // Nothing downstream should be able to tell which implementation
    // refused, so the status, code and message have to match today's.
    answers(false)

    await expect(
      remoteBackedEntitlement.requireCapacity('org-1', { kind: 'run', runKind: 'authoring' }),
    ).rejects.toMatchObject({ status: 402, code: 'plan-ai-credits-exhausted' })

    // Refused before the caps are even consulted: there is nothing to check
    // the allowance of if the org may not spend at all.
    expect(requirePlanCapacity).not.toHaveBeenCalled()
  })
})

/** The refusal a call threw, failing the test if it did not throw one.
 * Without the second half, a call that started succeeding would return
 * undefined and every assertion below would quietly pass on nothing. */
interface Refusal { message: string; upgradeHint: string; status: number; code: string; detail: Record<string, unknown> }
async function refusalFrom(p: Promise<void>): Promise<Refusal> {
  const caught = await p.then(() => null, (e: unknown) => e)
  expect(caught, 'expected this to be refused, and it was not').not.toBeNull()
  return caught as Refusal
}

describe('the refusal says what actually stopped it', () => {
  // One message for every reason is what this replaced, and it was copied
  // from local billing: out of credits, this month's used up, wait for the
  // reset. Right for one reason and wrong for the rest, and wrong for the
  // most common one once an install could connect before paying.
  it('tells an unpaid account to finish paying, not to wait for a reset', async () => {
    answers(false, 'unpaid')

    const err = await refusalFrom(remoteBackedEntitlement.requireCredits('org-1'))

    expect(err.upgradeHint).toMatch(/payment/i)
    expect(err.message).not.toMatch(/used up/i)
    expect(err.upgradeHint).not.toMatch(/reset/i)
  })

  it('tells an unverified account to open the email', async () => {
    answers(false, 'unverified')

    const err = await refusalFrom(remoteBackedEntitlement.requireCredits('org-1'))

    expect(err.upgradeHint).toMatch(/email/i)
  })

  it('still says out of credits when that is what happened', async () => {
    answers(false, 'no_balance')

    const err = await refusalFrom(remoteBackedEntitlement.requireCredits('org-1'))

    expect(err.message).toMatch(/out of AI credits/i)
  })

  it('distinguishes a daily limit from a period one', async () => {
    // They need different things from a person: one resets tonight, the
    // other at the account's own billing boundary.
    answers(false, 'daily_limit')
    const daily = await refusalFrom(remoteBackedEntitlement.requireCredits('org-1'))

    answers(false, 'monthly_limit')
    const monthly = await refusalFrom(remoteBackedEntitlement.requireCredits('org-2'))

    expect(daily.message).not.toBe(monthly.message)
    expect(daily.message).toMatch(/single day/i)
    expect(monthly.message).toMatch(/billing period/i)
  })

  it('says less rather than guessing when the reason is one it has not seen', async () => {
    // The account service may add reasons. An install that has not been
    // updated must still refuse correctly, and inventing advice for a word
    // it does not know is how it would give wrong advice confidently.
    answers(false, 'some_future_reason')

    const err = await refusalFrom(remoteBackedEntitlement.requireCredits('org-1'))

    expect(err.message).toMatch(/cannot use AI right now/i)
    // The unknown reason still reaches the audit trail, so somebody can
    // find out what the service actually said.
    expect(err.detail.reason).toBe('some_future_reason')
  })

  it('keeps the refusal type and status whatever the reason', async () => {
    answers(false, 'unpaid')

    await expect(remoteBackedEntitlement.requireCredits('org-1')).rejects.toMatchObject({
      status: 402,
      code: 'plan-ai-credits-exhausted',
    })
  })
})

describe('a replay run', () => {
  it('asks the account service too', async () => {
    // An earlier draft said replay never asks, because "credits never
    // applied to it". It does ask. It just never refuses.
    answers(false)

    expect(await remoteBackedEntitlement.creditsExhausted('org-1')).toBe(true)
    expect(askMaySpend).toHaveBeenCalledOnce()
  })

  it('is admitted through capacity without a credit question', async () => {
    // Replay admission asks `creditsExhausted` separately and uses the answer
    // to disable billable model work. `requireCapacity` for a replay has no
    // credit component — it reads the caps from /entitlements and enforces
    // them, but never asks the spend gate.
    await remoteBackedEntitlement.requireCapacity('org-1', { kind: 'run', runKind: 'replay' })

    expect(askMaySpend).not.toHaveBeenCalled()
    expect(requirePlanCapacity).toHaveBeenCalledWith(
      'org-1',
      { kind: 'run', runKind: 'replay' },
      expect.anything(),
    )
  })
})

describe('effectiveFor + the fail-open topology', () => {
  it('effectiveFor throws EntitlementsUnreachable on a failed read', async () => {
    askOrgEntitlements.mockResolvedValue({ kind: 'unreachable', because: 'ECONNREFUSED' })
    await expect(remoteBackedEntitlement.effectiveFor('org-1')).rejects.toThrow(
      EntitlementsUnreachable,
    )
  })

  it('effectiveFor parses the answered body — features filtered, caps mapped', async () => {
    askOrgEntitlements.mockResolvedValue({
      kind: 'answered',
      body: {
        limits: {
          maxApplications: 5,
          maxWorkspaces: null,
          maxUserAccounts: null,
          maxMonthlyRuns: null,
          maxMonthlyAgentCostCents: null,
          maxTestScripts: null,
        },
        features: ['sso', 'not-a-real-feature'],
        agentModels: null,
      },
    })
    const ent = await remoteBackedEntitlement.effectiveFor('org-1')
    expect(ent.limits.maxApplications).toBe(5)
    // Unknown feature dropped; known one kept (document-not-enforce).
    expect(ent.features.has('sso' as never)).toBe(true)
    expect(ent.features.has('not-a-real-feature' as never)).toBe(false)
  })

  it('requireCapacity FAILS OPEN on an unreachable read — admits, guard not reached', async () => {
    askOrgEntitlements.mockResolvedValue({ kind: 'unreachable', because: 'timeout' })
    await expect(
      remoteBackedEntitlement.requireCapacity('org-1', { kind: 'application-create' }),
    ).resolves.toBeUndefined()
    expect(requirePlanCapacity).not.toHaveBeenCalled()
  })

  it('requireFeature PROPAGATES the unreachable read (retryable, not "feature off")', async () => {
    askOrgEntitlements.mockResolvedValue({ kind: 'refused' })
    await expect(remoteBackedEntitlement.requireFeature('org-1', 'sso')).rejects.toThrow(
      EntitlementsUnreachable,
    )
  })
})

describe('when the answer does not arrive', () => {
  it('keeps refusing an org we recently learned to refuse', async () => {
    answers(false)
    await remoteBackedEntitlement.creditsExhausted('org-1')
    askMaySpend.mockResolvedValue({ kind: 'unreachable', because: 'ECONNREFUSED' })

    expect(await remoteBackedEntitlement.creditsExhausted('org-1')).toBe(true)
  })

  it('lets an org through once that refusal is stale', async () => {
    // A stale "no" is a guess about an org that may have topped up since,
    // and refusing on a guess is what this design rejects.
    answers(false)
    await remoteBackedEntitlement.creditsExhausted('org-1')
    askMaySpend.mockResolvedValue({ kind: 'unreachable', because: 'ECONNREFUSED' })
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + FRESH_FOR_MS_FOR_TESTS + 1)

    expect(await remoteBackedEntitlement.creditsExhausted('org-1')).toBe(false)
  })

  it('lets an org we know nothing about through', async () => {
    askMaySpend.mockResolvedValue({ kind: 'unreachable', because: 'timeout' })

    expect(await remoteBackedEntitlement.creditsExhausted('never-seen')).toBe(false)
  })

  it('does not let a failure overwrite what we already knew', async () => {
    // The memory is written only on a real answer. If a failure could
    // write, one outage would erase every refusal it interrupted.
    answers(false)
    await remoteBackedEntitlement.creditsExhausted('org-1')
    askMaySpend.mockResolvedValue({ kind: 'unreachable', because: 'timeout' })
    await remoteBackedEntitlement.creditsExhausted('org-1')

    expect(await remoteBackedEntitlement.creditsExhausted('org-1')).toBe(true)
  })

  it('says so plainly when the credential was rejected, without printing it', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    askMaySpend.mockResolvedValue({ kind: 'refused' })

    await remoteBackedEntitlement.creditsExhausted('org-1')

    const line = String(err.mock.calls[0]?.[0])
    expect(line).toContain('MODEL_API_KEY_OTTOCLOUD')
    expect(line).not.toContain('occ_secret')
    err.mockRestore()
  })
})

describe('which account an org bills to', () => {
  it('uses the install-level key alone under install scope', async () => {
    answers(true)

    await remoteBackedEntitlement.creditsExhausted('org-1')

    expect(askMaySpend).toHaveBeenCalledWith('https://x.test', { credential: 'occ_secret' })
    expect(findAccountKeyByOrgId).not.toHaveBeenCalled()
  })

  it('ignores an ACCOUNT_ID left in an older .env', async () => {
    process.env.ACCOUNT_ID = 'acct_old'
    answers(true)

    await remoteBackedEntitlement.creditsExhausted('org-1')

    expect(askMaySpend).toHaveBeenCalledWith('https://x.test', { credential: 'occ_secret' })
  })

  it('ignores a stray install-level key under organization scope', async () => {
    // The failure a declared setting exists to prevent. With the shape
    // inferred from whether MODEL_API_KEY_OTTOCLOUD was set, this install would
    // bill every tenant to one account while looking correct.
    process.env.ACCOUNT_SCOPE = 'organization'
    findAccountKeyByOrgId.mockResolvedValue({ credential: 'occ_org' })
    answers(true)

    await remoteBackedEntitlement.creditsExhausted('org-1')

    expect(askMaySpend).toHaveBeenCalledWith('https://x.test', { credential: 'occ_org' })
  })

  it('asks nobody about an org with no account of its own', async () => {
    // "Not ours to say", the same answer the port already gives an install
    // with no account. Billing somebody to an account that is not theirs is
    // the worse failure.
    process.env.ACCOUNT_SCOPE = 'organization'
    findAccountKeyByOrgId.mockResolvedValue(null)

    expect(await remoteBackedEntitlement.creditsExhausted('org-1')).toBe(false)
    expect(askMaySpend).not.toHaveBeenCalled()
  })

  it('treats a half-configured install as no account rather than a broken one', async () => {
    delete process.env.MODEL_API_KEY_OTTOCLOUD

    expect(await remoteBackedEntitlement.creditsExhausted('org-1')).toBe(false)
    expect(askMaySpend).not.toHaveBeenCalled()
  })
})
