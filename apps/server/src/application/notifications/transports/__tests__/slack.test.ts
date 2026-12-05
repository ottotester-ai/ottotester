/**
 * `dispatchSlackNotification` tests.
 *
 * Pins the defense-in-depth gate behavior:
 *
 *   1. When the org has `integration.slack` entitled, the (stub)
 *      delivery proceeds and returns `{ delivered: true }`.
 *   2. When the gate throws `PlanError(403 plan-feature-not-entitled)`,
 *      the dispatcher CATCHES the throw, logs at info level, and
 *      returns `{ delivered: false, skippedReason: 'feature-not-entitled' }`.
 *      Never propagates — a downgrade is a normal event, not a
 *      delivery failure that should crash callers.
 *   3. When the gate throws an unexpected error (e.g. resolver
 *      failure), the dispatcher catches at warn level and returns
 *      `{ delivered: false, skippedReason: <error message> }`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@server/application/capacity/planCapacity.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/application/capacity/planCapacity.js')>()
  return {
    ...actual,
    requirePlanFeature: vi.fn(),
  }
})
// The entitlement port's local impl builds the feature set itself and calls
// `requirePlanFeature` (mocked above) with it; the mocked guard controls the
// outcome regardless of the set.

import {
  dispatchSlackNotification,
} from '@server/application/notifications/transports/slack.js'
import {
  requirePlanFeature,
  PlanError,
} from '@server/application/capacity/planCapacity.js'

beforeEach(() => {
  vi.mocked(requirePlanFeature).mockReset()
})

const baseInput = {
  orgId: 'org-1',
  workspaceId: 'ws-1',
  payload: { text: 'run failed' },
}

describe('dispatchSlackNotification — happy path', () => {
  it('delivers when the org is entitled to integration.slack', async () => {
    vi.mocked(requirePlanFeature).mockResolvedValueOnce(undefined)
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})

    const result = await dispatchSlackNotification(baseInput)

    expect(result).toEqual({ delivered: true })
    expect(requirePlanFeature).toHaveBeenCalledWith(expect.any(Set), 'integration.slack')
    expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('delivered to orgId=org-1'))
    infoSpy.mockRestore()
  })
})

describe('dispatchSlackNotification — gate refuses (feature-not-entitled)', () => {
  it('catches the PlanError, logs at info, returns delivered:false', async () => {
    vi.mocked(requirePlanFeature).mockRejectedValueOnce(
      new PlanError({
        status: 403,
        code: 'plan-feature-not-entitled',
        message: "the 'integration.slack' feature is not included in this org's plan",
      }),
    )
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await dispatchSlackNotification(baseInput)

    expect(result).toEqual({
      delivered: false,
      skippedReason: 'feature-not-entitled',
    })
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining('skipping delivery for orgId=org-1'),
    )
    // A downgrade is NOT an error — the warn channel should be silent.
    expect(warnSpy).not.toHaveBeenCalled()
    infoSpy.mockRestore()
    warnSpy.mockRestore()
  })

  it('does NOT throw — the caller is insulated', async () => {
    vi.mocked(requirePlanFeature).mockRejectedValueOnce(
      new PlanError({
        status: 403,
        code: 'plan-feature-not-entitled',
        message: 'not entitled',
      }),
    )
    vi.spyOn(console, 'info').mockImplementation(() => {})

    await expect(dispatchSlackNotification(baseInput)).resolves.toBeDefined()
  })
})

describe('dispatchSlackNotification — gate fails unexpectedly', () => {
  it('catches a non-PlanError, logs at warn, returns delivered:false', async () => {
    vi.mocked(requirePlanFeature).mockRejectedValueOnce(new Error('mongo down'))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await dispatchSlackNotification(baseInput)

    expect(result.delivered).toBe(false)
    expect(result.skippedReason).toBe('mongo down')
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('entitlements check failed'),
      expect.anything(),
    )
    warnSpy.mockRestore()
  })

  it('catches a non-feature-not-entitled PlanError (e.g. 402 from a different gate seam wrongly throwing here)', async () => {
    vi.mocked(requirePlanFeature).mockRejectedValueOnce(
      new PlanError({
        status: 402,
        code: 'plan-script-cap-reached',
        message: 'script cap reached',
      }),
    )
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await dispatchSlackNotification(baseInput)

    expect(result.delivered).toBe(false)
    // It's not the entitlement-mismatch path, so skippedReason is the
    // generic error message rather than the dedicated sentinel.
    expect(result.skippedReason).not.toBe('feature-not-entitled')
  })
})
