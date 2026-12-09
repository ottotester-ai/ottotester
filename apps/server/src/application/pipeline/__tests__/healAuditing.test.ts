/**
 * Heal-phase auditor ordering tests.
 *
 * `runHealAuditors` runs two auditor stages whose order is a
 * cross-phase contract: `auditHealerBatch` (HQI) MUST run before
 * `auditHintAdoptionBatch` (hint-efficacy counters). The hint-adoption
 * judge depends on heal-loop side effects — the heal diff and the
 * deterministic verification result — so a future edit that reorders
 * the two, or runs hint-adoption before the verify run, would
 * mis-derive every `effectiveCount` / `failureCount`. These tests pin
 * the sequence per `feedback_pipeline_ordering_tests.md`.
 *
 * Both auditor batches are mocked — this test asserts the orchestration
 * contract (order, payload mapping, no-op on empty), not the auditors'
 * internals (covered by `auditor/__tests__/healer.test.ts` +
 * `hintAdoption.test.ts`).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  auditHealerBatchMock: vi.fn(),
  auditHintAdoptionBatchMock: vi.fn(),
  /** Records the order the two stages were invoked in. */
  callOrder: [] as string[],
}))

vi.mock('@server/application/agents/auditor/index.js', async () => {
  const actual = await vi.importActual<typeof import('@server/application/agents/auditor/index.js')>(
    '@server/application/agents/auditor/index.js',
  )
  return {
    ...actual,
    auditHealerBatch: hoisted.auditHealerBatchMock,
    auditHintAdoptionBatch: hoisted.auditHintAdoptionBatchMock,
  }
})

import { runHealAuditors } from '@server/application/pipeline/healAuditing.js'
import type { HealAuditRecord } from '@server/application/pipeline/healRunner.js'
import type { TestRunRequest } from '@server/types/index.js'

const ctx = { runId: 'run-1', workspaceId: 'ws-1', orgId: 'org-test', applicationId: 'app-1', variantId: 'var-1' }

const sampleRequest = {} as TestRunRequest

function healRecord(over: Partial<HealAuditRecord> = {}): HealAuditRecord {
  return {
    testName: 'user can transfer funds',
    testCaseId: 'tc-1',
    originalSource: "test('t', async () => { await expect(x).toBe(1) })",
    healedSource: "test('t', async () => { await expect(x).toBe(2) })",
    failure: { error: 'locator resolved to 0 elements' },
    healedTestPassed: true,
    ...over,
  }
}

beforeEach(() => {
  hoisted.callOrder.length = 0
  hoisted.auditHealerBatchMock.mockReset().mockImplementation(async () => {
    hoisted.callOrder.push('healer')
  })
  hoisted.auditHintAdoptionBatchMock.mockReset().mockImplementation(async () => {
    hoisted.callOrder.push('hintAdoption')
  })
})

describe('runHealAuditors — cross-phase ordering', () => {
  it('runs auditHealerBatch BEFORE auditHintAdoptionBatch', async () => {
    await runHealAuditors(ctx, {
      healAudits: [healRecord()],
      request: sampleRequest,
      runType: 'discovery',
      log: () => {},
    })
    expect(hoisted.callOrder).toEqual(['healer', 'hintAdoption'])
  })

  it('does not start hint-adoption until the healer audit resolves', async () => {
    // Healer audit resolves on a deferred promise — hint-adoption must
    // not have run while the healer audit is still pending.
    let resolveHealer: () => void = () => {}
    hoisted.auditHealerBatchMock.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveHealer = () => {
            hoisted.callOrder.push('healer')
            resolve()
          }
        }),
    )

    const runPromise = runHealAuditors(ctx, {
      healAudits: [healRecord()],
      request: sampleRequest,
      runType: 'discovery',
      log: () => {},
    })

    // Yield: hint-adoption must still be un-called — healer is pending.
    await Promise.resolve()
    expect(hoisted.auditHintAdoptionBatchMock).not.toHaveBeenCalled()

    resolveHealer()
    await runPromise
    expect(hoisted.callOrder).toEqual(['healer', 'hintAdoption'])
  })

  it('is a no-op when there are no heal audits — neither stage runs', async () => {
    await runHealAuditors(ctx, {
      healAudits: [],
      request: sampleRequest,
      runType: 'discovery',
      log: () => {},
    })
    expect(hoisted.auditHealerBatchMock).not.toHaveBeenCalled()
    expect(hoisted.auditHintAdoptionBatchMock).not.toHaveBeenCalled()
  })
})

describe('runHealAuditors — payload mapping', () => {
  it('passes the verification result + testCaseId through to hint-adoption', async () => {
    await runHealAuditors(ctx, {
      healAudits: [healRecord({ testCaseId: 'tc-9', healedTestPassed: false })],
      request: sampleRequest,
      runType: 'replay',
      log: () => {},
    })
    const [, heals] = hoisted.auditHintAdoptionBatchMock.mock.calls[0]
    expect(heals[0].testCaseId).toBe('tc-9')
    // healedTestPassed is the deterministic verification result the
    // hint-adoption judge derives effective-vs-failed from.
    expect(heals[0].healedTestPassed).toBe(false)
  })

  it('threads postHealFailure through to the healer auditor', async () => {
    const postHealFailure = {
      error: 'TimeoutError on #confirm',
      failedLine: 14,
      failedSelector: '#confirm',
      pageSnapshot: 'button "Cancel"',
      testSource: "test('t', async () => {})",
    }
    await runHealAuditors(ctx, {
      healAudits: [healRecord({ healedTestPassed: false, postHealFailure })],
      request: sampleRequest,
      runType: 'discovery',
      log: () => {},
    })
    const [, heals] = hoisted.auditHealerBatchMock.mock.calls[0]
    expect(heals[0].postHealFailure).toEqual(postHealFailure)
  })

  it('omits postHealFailure from the healer-audit payload when the re-run passed', async () => {
    await runHealAuditors(ctx, {
      healAudits: [healRecord({ healedTestPassed: true })],
      request: sampleRequest,
      runType: 'discovery',
      log: () => {},
    })
    const [, heals] = hoisted.auditHealerBatchMock.mock.calls[0]
    expect(heals[0].postHealFailure).toBeUndefined()
  })

  it('stamps healedByModel onto the healer-audit payload when provided', async () => {
    await runHealAuditors(ctx, {
      healAudits: [healRecord()],
      healedByModel: 'anthropic:claude-3-5-sonnet-20241022',
      request: sampleRequest,
      runType: 'discovery',
      log: () => {},
    })
    const [, heals] = hoisted.auditHealerBatchMock.mock.calls[0]
    expect(heals[0].healedByModel).toBe('anthropic:claude-3-5-sonnet-20241022')
  })

  it('forwards the runType to the healer auditor only', async () => {
    await runHealAuditors(ctx, {
      healAudits: [healRecord()],
      request: sampleRequest,
      runType: 'replay',
      log: () => {},
    })
    const [, , healerOpts] = hoisted.auditHealerBatchMock.mock.calls[0]
    expect(healerOpts.runType).toBe('replay')
  })

  it('forwards the run org model tier to BOTH heal-phase auditor stages', async () => {
    // Slice 2 contract: the orchestrator resolves the run org's
    // effective `agentModels` once and threads it here so both the
    // heal-quality and hint-adoption judges resolve their auditor model
    // through the `'org'` tier. Both stages must receive it — a
    // regression that drops it from either reverts that stage to
    // AppSettings/env.
    const orgAgentModels = { auditor: { provider: 'anthropic', model: 'org-auditor-x' } }
    await runHealAuditors(ctx, {
      healAudits: [healRecord()],
      request: sampleRequest,
      runType: 'discovery',
      orgAgentModels,
      log: () => {},
    })
    const [, , healerOpts] = hoisted.auditHealerBatchMock.mock.calls[0]
    const [, , hintOpts] = hoisted.auditHintAdoptionBatchMock.mock.calls[0]
    expect(healerOpts.orgAgentModels).toEqual(orgAgentModels)
    expect(hintOpts.orgAgentModels).toEqual(orgAgentModels)
  })
})

describe('runHealAuditors — a review that stops on an error', () => {
  it('says the review was skipped, keeps the error at debug, and still runs the next one', async () => {
    hoisted.auditHealerBatchMock.mockReset().mockRejectedValue(new Error('E11000 duplicate key at runScores'))
    const lines: Array<{ level: string; message: string }> = []
    await runHealAuditors(ctx, {
      healAudits: [healRecord()],
      request: sampleRequest,
      runType: 'discovery',
      log: (level, message) => { lines.push({ level, message }) },
    })
    expect(lines.filter(l => l.level !== 'debug')).toEqual([{
      level: 'warn',
      message: "review · skipped · the repair review didn't run: it stopped on an error OttoTester didn't expect · this run's repairs weren't reviewed",
    }])
    expect(lines.filter(l => l.level !== 'debug').map(l => l.message).join('\n')).not.toContain('E11000')
    expect(hoisted.callOrder).toEqual(['hintAdoption'])
  })
})
