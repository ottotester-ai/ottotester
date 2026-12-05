/**
 * The switch, tested through the port rather than around it.
 *
 * **Why this exists separately.** `remoteBacked.test.ts` imports the remote
 * implementation directly, so it proves that implementation behaves and
 * nothing at all about which one is selected. Criterion 1 is that with the
 * switch off no request reaches the account service, and a test that
 * reaches past `entitlement()` cannot show it. The defect it guards is the
 * one this whole slice nearly shipped in another form: something that looks
 * switched and is not.
 *
 * So every case here goes through `entitlement()`, which is what admission
 * and every other caller uses.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const askMaySpend = vi.fn()

vi.mock('@server/infrastructure/accounts/accountServiceClient.js', () => ({
  askMaySpend,
}))

const { entitlement } = await import('../index.js')

const KEYS = ['ENTITLEMENT_SOURCE', 'ACCOUNT_SCOPE', 'MODEL_API_KEY_OTTOCLOUD'] as const
const before: Partial<Record<(typeof KEYS)[number], string | undefined>> = {}

beforeEach(() => {
  for (const k of KEYS) before[k] = process.env[k]
  vi.clearAllMocks()
  askMaySpend.mockResolvedValue({ kind: 'answered', maySpend: true, balanceCents: 100 })
  process.env.ACCOUNT_SCOPE = 'install'
  process.env.MODEL_API_KEY_OTTOCLOUD = 'occ_secret'
})

afterEach(() => {
  for (const k of KEYS) {
    if (before[k] === undefined) delete process.env[k]
    else process.env[k] = before[k]
  }
})

describe('with the switch off', () => {
  it('reaches the account service for nothing, even fully configured', async () => {
    // Criterion 1. The account settings are all present and valid; only the
    // switch is absent. Nothing may leave the box.
    delete process.env.ENTITLEMENT_SOURCE

    await entitlement().creditsExhausted('org-1')

    expect(askMaySpend).not.toHaveBeenCalled()
  })

  it('uses the local self-host path — never the account service', async () => {
    delete process.env.ENTITLEMENT_SOURCE

    // The open/self-host impl has no credit gate: it answers `false` without
    // reaching out anywhere.
    expect(await entitlement().creditsExhausted('org-1')).toBe(false)
    expect(askMaySpend).not.toHaveBeenCalled()
  })

  it('treats an unrecognized value as off rather than guessing', async () => {
    // A typo falling back to local costs nothing. Falling back the other way
    // would send traffic to a service the operator never enabled.
    process.env.ENTITLEMENT_SOURCE = 'remotr'

    await entitlement().creditsExhausted('org-1')

    expect(askMaySpend).not.toHaveBeenCalled()
  })

  it('is off when the value is empty', async () => {
    process.env.ENTITLEMENT_SOURCE = ''

    await entitlement().creditsExhausted('org-1')

    expect(askMaySpend).not.toHaveBeenCalled()
  })
})

describe('with the switch on', () => {
  it('asks the account service', async () => {
    process.env.ENTITLEMENT_SOURCE = 'remote'

    await entitlement().creditsExhausted('org-1')

    expect(askMaySpend).toHaveBeenCalledOnce()
  })

  it('ignores case, so a capitalized value is not silently off', async () => {
    process.env.ENTITLEMENT_SOURCE = 'REMOTE'

    await entitlement().creditsExhausted('org-1')

    expect(askMaySpend).toHaveBeenCalledOnce()
  })

  it('is read per call, so a change takes effect without a restart', async () => {
    // `entitlement()` is a function rather than a constant for this reason.
    // A module-level constant would mean the first caller in a process fixed
    // the choice for every later one.
    delete process.env.ENTITLEMENT_SOURCE
    await entitlement().creditsExhausted('org-1')
    expect(askMaySpend).not.toHaveBeenCalled()

    process.env.ENTITLEMENT_SOURCE = 'remote'
    await entitlement().creditsExhausted('org-1')

    expect(askMaySpend).toHaveBeenCalledOnce()
  })
})
