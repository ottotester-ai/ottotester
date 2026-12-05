import { describe, it, expect, vi, afterEach } from 'vitest'
import { orgsAPI, slackAPI } from '@/lib/api'

/** A refused read of an org's settings, as the server sends it. */
function refuseWith(status: number, body: Record<string, unknown>) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })))
}

afterEach(() => vi.unstubAllGlobals())

describe('orgsAPI.getSettings refusals', () => {
  it("carries a plan refusal's code and upgrade hint, so the page can tell it apart without showing it", async () => {
    refuseWith(403, {
      error: 'plan-feature-not-entitled',
      message: "the 'runBudgets.configure' feature is not included in this org's plan",
      upgradeHint: 'Upgrade the plan to unlock this feature.',
    })
    await expect(orgsAPI.getSettings('org-1')).rejects.toMatchObject({
      code: 'plan-feature-not-entitled',
      upgradeHint: 'Upgrade the plan to unlock this feature.',
    })
  })

  it('keeps choosing the message as before', async () => {
    refuseWith(500, { error: 'Failed to read org settings', message: 'connection reset' })
    await expect(orgsAPI.getSettings('org-1')).rejects.toThrow('Failed to read org settings')
  })
})

describe('orgsAPI.updateRunBudgets refusals', () => {
  const budgets = { iterationsPerTestCase: 10, iterationsPerScript: 25, iterationsPerHeal: 25 }

  it("carries a plan refusal's code and upgrade hint, like the read", async () => {
    refuseWith(403, {
      error: 'plan-feature-not-entitled',
      message: "the 'runBudgets.configure' feature is not included in this org's plan",
      upgradeHint: 'Upgrade the plan to unlock this feature.',
    })
    await expect(orgsAPI.updateRunBudgets('org-1', budgets)).rejects.toMatchObject({
      code: 'plan-feature-not-entitled',
      upgradeHint: 'Upgrade the plan to unlock this feature.',
    })
  })

  it('keeps choosing the message as before', async () => {
    refuseWith(400, { error: 'iterationsPerHeal must be a positive integer' })
    await expect(orgsAPI.updateRunBudgets('org-1', budgets)).rejects.toThrow('iterationsPerHeal must be a positive integer')
  })
})

describe('Slack call refusals', () => {
  // The Slack calls share the error helper with the org settings calls but
  // keep their own message rule: the server's sentence first, then its code.
  it("prefers the server's sentence and still carries the code and upgrade hint", async () => {
    refuseWith(403, {
      error: 'plan-feature-not-entitled',
      message: "Slack isn't part of your organization's plan.",
      upgradeHint: 'Upgrade the plan to unlock this feature.',
    })
    const refused = await slackAPI.initiateOAuth('ws-1').catch((e: unknown) => e)
    expect(refused).toBeInstanceOf(Error)
    expect((refused as Error).message).toBe("Slack isn't part of your organization's plan.")
    expect(refused).toMatchObject({
      code: 'plan-feature-not-entitled',
      upgradeHint: 'Upgrade the plan to unlock this feature.',
    })
  })
})
