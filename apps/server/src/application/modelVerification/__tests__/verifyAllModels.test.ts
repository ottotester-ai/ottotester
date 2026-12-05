/**
 * verifyAllModels transition-alert tests.
 *
 * Pins the load-bearing dedup: `model.health_failed` fires only when a
 * target crosses INTO a failing state, never on a repeat sweep where it
 * was already failing. The orchestrator reads the prior persisted
 * status before `verifyModel` upserts the new one, so the mocks here
 * control both the prior state (`findByTargetId`) and the check result
 * (`verifyModel`).
 *
 * No Mongo — every persistence + provider call is mocked.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const listVerificationTargets = vi.fn()
const verifyModel = vi.fn()
const findByTargetId = vi.fn()
const notifyEvent = vi.fn()

vi.mock('../targets.js', () => ({ listVerificationTargets }))
vi.mock('../verifyModel.js', () => ({ verifyModel }))
vi.mock('../repository.js', () => ({ findByTargetId }))
vi.mock('@server/application/notifications/index.js', () => ({ notifyEvent }))

const { verifyAllModels } = await import('../verifyAllModels.js')

const target = {
  kind: 'agent' as const,
  targetId: 'agent:planner',
  displayName: 'Planner',
  provider: 'openai',
  model: 'gpt-5.4-mini',
  modelSpec: 'openai:gpt-5.4-mini',
}

const failingResult = {
  ok: false,
  latencyMs: 12,
  errorClass: 'auth' as const,
  errorMessage: 'invalid api key',
  fixMessage: 'The API key was rejected — check OPENAI_API_KEY.',
}

describe('verifyAllModels — health-failure alert on transition', () => {
  beforeEach(() => {
    listVerificationTargets.mockReset().mockReturnValue([target])
    verifyModel.mockReset()
    findByTargetId.mockReset()
    notifyEvent.mockReset().mockResolvedValue({ recipients: 1, enqueued: 1, slackEnqueued: 0 })
  })

  it('emits once when a target with no prior row fails (first-ever failure is a transition)', async () => {
    findByTargetId.mockResolvedValue(null)
    verifyModel.mockResolvedValue(failingResult)

    const report = await verifyAllModels()

    expect(report.notWorking).toBe(1)
    expect(notifyEvent).toHaveBeenCalledTimes(1)
    const arg = notifyEvent.mock.calls[0][0]
    expect(arg.eventType).toBe('model.health_failed')
    expect(arg.payload).toMatchObject({
      targetId: 'agent:planner',
      displayName: 'Planner',
      modelId: 'openai:gpt-5.4-mini',
      fixMessage: 'The API key was rejected — check OPENAI_API_KEY.',
    })
  })

  it('emits when a previously-working target fails (working → notWorking)', async () => {
    findByTargetId.mockResolvedValue({ state: 'working' })
    verifyModel.mockResolvedValue(failingResult)

    await verifyAllModels()

    expect(notifyEvent).toHaveBeenCalledTimes(1)
  })

  it('does NOT emit on a repeat sweep where the target was already failing', async () => {
    findByTargetId.mockResolvedValue({ state: 'notWorking' })
    verifyModel.mockResolvedValue(failingResult)

    const report = await verifyAllModels()

    expect(report.notWorking).toBe(1)
    expect(notifyEvent).not.toHaveBeenCalled()
  })

  it('does NOT re-alert when a row is mid-manual-check (checking) but carries prior failure metadata', async () => {
    // markChecking flips state to 'checking' without clearing the prior
    // failure's errorClass — so a sweep reading this row must still treat
    // it as "was failing" and stay quiet.
    findByTargetId.mockResolvedValue({ state: 'checking', errorClass: 'auth' })
    verifyModel.mockResolvedValue(failingResult)

    await verifyAllModels()

    expect(notifyEvent).not.toHaveBeenCalled()
  })

  it('DOES alert when a checking row has no prior failure metadata (never failed before)', async () => {
    findByTargetId.mockResolvedValue({ state: 'checking' })
    verifyModel.mockResolvedValue(failingResult)

    await verifyAllModels()

    expect(notifyEvent).toHaveBeenCalledTimes(1)
  })

  it('does NOT emit when the target is healthy', async () => {
    findByTargetId.mockResolvedValue({ state: 'notWorking' })
    verifyModel.mockResolvedValue({ ok: true, latencyMs: 9 })

    const report = await verifyAllModels()

    expect(report.working).toBe(1)
    expect(notifyEvent).not.toHaveBeenCalled()
  })

  it('a notify failure never aborts the sweep', async () => {
    findByTargetId.mockResolvedValue(null)
    verifyModel.mockResolvedValue(failingResult)
    notifyEvent.mockRejectedValueOnce(new Error('resolver down'))

    const report = await verifyAllModels()

    // The sweep still reports the failing target — the alert is
    // best-effort, the persisted status is the durable record.
    expect(report.notWorking).toBe(1)
  })
})
