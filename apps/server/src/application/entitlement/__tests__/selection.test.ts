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
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'dotenv'

const askMaySpend = vi.fn()
const askOrgEntitlements = vi.fn()

vi.mock('@server/infrastructure/accounts/accountServiceClient.js', () => ({
  askMaySpend,
  askOrgEntitlements,
}))

const { entitlement } = await import('../index.js')
const { checkPlanSourceSetting, PlanSourceSettingsDisagree } = await import('@server/infrastructure/accounts/index.js')

const KEYS = ['PLAN_ENTITLEMENT_SOURCE', 'ENTITLEMENT_SOURCE', 'ACCOUNT_SCOPE', 'MODEL_API_KEY_OTTOCLOUD'] as const
/** The account service's answer: a limit of 7 applications, so a limit
 * from it can't be mistaken for the local, unbounded one. */
const ACCOUNT_SERVICE_ANSWER = {
  limits: {
    maxApplications: 7,
    maxWorkspaces: 2,
    maxUserAccounts: 5,
    maxMonthlyRuns: 100,
    maxMonthlyAgentCostCents: 1000,
    maxTestScripts: 50,
  },
  features: [],
  agentModels: {},
}

const before: Partial<Record<(typeof KEYS)[number], string | undefined>> = {}

beforeEach(() => {
  for (const k of KEYS) before[k] = process.env[k]
  vi.clearAllMocks()
  askMaySpend.mockResolvedValue({ kind: 'answered', maySpend: true, balanceCents: 100 })
  askOrgEntitlements.mockResolvedValue({ kind: 'answered', body: ACCOUNT_SERVICE_ANSWER })
  delete process.env.PLAN_ENTITLEMENT_SOURCE
  delete process.env.ENTITLEMENT_SOURCE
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
    delete process.env.PLAN_ENTITLEMENT_SOURCE

    await entitlement().creditsExhausted('org-1')

    expect(askMaySpend).not.toHaveBeenCalled()
  })

  it('uses the local self-host path — never the account service', async () => {
    delete process.env.PLAN_ENTITLEMENT_SOURCE

    // The open/self-host impl has no credit gate: it answers `false` without
    // reaching out anywhere.
    expect(await entitlement().creditsExhausted('org-1')).toBe(false)
    expect(askMaySpend).not.toHaveBeenCalled()
  })

  it('treats an unrecognized value as off rather than guessing', async () => {
    // A typo falling back to local costs nothing. Falling back the other way
    // would send traffic to a service the operator never enabled.
    process.env.PLAN_ENTITLEMENT_SOURCE = 'remotr'

    await entitlement().creditsExhausted('org-1')

    expect(askMaySpend).not.toHaveBeenCalled()
  })

  it('is off when the value is empty', async () => {
    process.env.PLAN_ENTITLEMENT_SOURCE = ''

    await entitlement().creditsExhausted('org-1')

    expect(askMaySpend).not.toHaveBeenCalled()
  })
})

describe('with the switch on', () => {
  it('asks the account service', async () => {
    process.env.PLAN_ENTITLEMENT_SOURCE = 'remote'

    await entitlement().creditsExhausted('org-1')

    expect(askMaySpend).toHaveBeenCalledOnce()
  })

  it('ignores case, so a capitalized value is not silently off', async () => {
    process.env.PLAN_ENTITLEMENT_SOURCE = 'REMOTE'

    await entitlement().creditsExhausted('org-1')

    expect(askMaySpend).toHaveBeenCalledOnce()
  })

  it('is read per call, so a change takes effect without a restart', async () => {
    // `entitlement()` is a function rather than a constant for this reason.
    // A module-level constant would mean the first caller in a process fixed
    // the choice for every later one.
    delete process.env.PLAN_ENTITLEMENT_SOURCE
    await entitlement().creditsExhausted('org-1')
    expect(askMaySpend).not.toHaveBeenCalled()

    process.env.PLAN_ENTITLEMENT_SOURCE = 'remote'
    await entitlement().creditsExhausted('org-1')

    expect(askMaySpend).toHaveBeenCalledOnce()
  })
})

describe('PLAN_ENTITLEMENT_SOURCE and its old name, ENTITLEMENT_SOURCE', () => {
  it('takes limits from the account service with only the new name set to remote', async () => {
    process.env.PLAN_ENTITLEMENT_SOURCE = 'remote'
    expect((await entitlement().effectiveFor('org-1')).limits.maxApplications).toBe(7)
    expect(askOrgEntitlements).toHaveBeenCalledTimes(1)
    expect(checkPlanSourceSetting()).toBeNull()
  })

  it('does the same with only the old name, and warns once naming the new one', async () => {
    process.env.ENTITLEMENT_SOURCE = 'remote'
    expect((await entitlement().effectiveFor('org-1')).limits.maxApplications).toBe(7)
    expect(askOrgEntitlements).toHaveBeenCalledTimes(1)
    const warning = checkPlanSourceSetting()
    expect(warning).toContain('PLAN_ENTITLEMENT_SOURCE')
    expect(warning).toContain('Copy its value into PLAN_ENTITLEMENT_SOURCE')
    expect(warning).toContain('then delete the ENTITLEMENT_SOURCE line')
  })

  it('answers for itself with neither set, and asks nothing', async () => {
    expect((await entitlement().effectiveFor('org-1')).limits.maxApplications).toBeNull()
    expect(askOrgEntitlements).not.toHaveBeenCalled()
    expect(checkPlanSourceSetting()).toBeNull()
  })

  it('treats an empty new name as not set, so the old name still counts', async () => {
    process.env.PLAN_ENTITLEMENT_SOURCE = '   '
    process.env.ENTITLEMENT_SOURCE = 'remote'
    expect((await entitlement().effectiveFor('org-1')).limits.maxApplications).toBe(7)
  })

  it('accepts both names when they match after spaces and case, with one warning', async () => {
    process.env.PLAN_ENTITLEMENT_SOURCE = ' REMOTE '
    process.env.ENTITLEMENT_SOURCE = 'remote'
    expect((await entitlement().effectiveFor('org-1')).limits.maxApplications).toBe(7)
    expect(checkPlanSourceSetting()).toContain('remove ENTITLEMENT_SOURCE')
  })

  it('refuses both names with different values, naming both settings and neither value', () => {
    process.env.PLAN_ENTITLEMENT_SOURCE = 'remote'
    process.env.ENTITLEMENT_SOURCE = 'remot'
    expect(() => checkPlanSourceSetting()).toThrow(PlanSourceSettingsDisagree)
    try {
      checkPlanSourceSetting()
    } catch (err) {
      const message = (err as Error).message
      expect(message).toContain('PLAN_ENTITLEMENT_SOURCE')
      expect(message).toContain('ENTITLEMENT_SOURCE')
      expect(message).not.toContain('remot')
    }
  })

  it('keeps an old settings file on remote after the settings sync adds the new name', async () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../..')
    const sync = await import(resolve(root, 'scripts/sync-local-env.mjs'))
    const example = readFileSync(resolve(root, '.env.example'), 'utf-8')
    const old = 'ENTITLEMENT_SOURCE=remote\nACCOUNT_SCOPE=install\n'
    const { additions, existingSectionTitles } = sync.computeAdditions(example, old)
    const synced = sync.joinAppend(old, sync.renderAppendBlock(additions, existingSectionTitles))
    const settings = parse(synced)
    expect(settings).toHaveProperty('PLAN_ENTITLEMENT_SOURCE', '')
    process.env.PLAN_ENTITLEMENT_SOURCE = settings.PLAN_ENTITLEMENT_SOURCE
    process.env.ENTITLEMENT_SOURCE = settings.ENTITLEMENT_SOURCE
    expect((await entitlement().effectiveFor('org-1')).limits.maxApplications).toBe(7)
    expect(askOrgEntitlements).toHaveBeenCalledTimes(1)

    // Then the operator follows the startup warning: the value copied into
    // the new line, the old line deleted. Still remote. Renaming the old
    // line instead would leave the blank one below it to win.
    const followed = parse(synced.replace(/^ENTITLEMENT_SOURCE=remote\n/m, '').replace(/^PLAN_ENTITLEMENT_SOURCE=$/m, 'PLAN_ENTITLEMENT_SOURCE=remote'))
    expect(followed).not.toHaveProperty('ENTITLEMENT_SOURCE')
    delete process.env.ENTITLEMENT_SOURCE
    process.env.PLAN_ENTITLEMENT_SOURCE = followed.PLAN_ENTITLEMENT_SOURCE
    expect((await entitlement().effectiveFor('org-1')).limits.maxApplications).toBe(7)
    expect(checkPlanSourceSetting()).toBeNull()

    const renamed = parse(synced.replace(/^ENTITLEMENT_SOURCE=remote$/m, 'PLAN_ENTITLEMENT_SOURCE=remote'))
    expect(renamed.PLAN_ENTITLEMENT_SOURCE).toBe('')
  })
})
