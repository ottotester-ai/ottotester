/**
 * A review whose model this install can't use. The settings screens refuse
 * to save such a model, so no real run can be set up with one; this drives
 * the real repair review (`auditHealerBatch`), whose model check refuses it,
 * through the run's own handler for a failed review (`sayReviewSkipped`).
 * The run log gets one fixed "review · skipped" line, and the handler never
 * throws, so the run carries on.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type { ISupplierListing } from '@server/db/biModels/SupplierListing.js'

const { __setAvailabilityForTests, __resetAvailability, ModelUnavailableError } = await import('@server/application/modelVerification/availability.js')
const { auditHealerBatch } = await import('@server/application/agents/auditor/stages/healer.js')
const { sayReviewSkipped } = await import('../orchestrator.js')

const saved = { ...process.env }

beforeEach(() => {
  process.env.AUDITOR_ENABLED = 'true'
  process.env.MODEL_API_KEY_OPENAI = 'sk-test-not-real'
  const at = new Date()
  // OpenAI was listed, and the reviewer's model wasn't among its models.
  __setAvailabilityForTests([{ _id: 'openai', outcome: 'listed', at, listedAt: at, listedCount: 1, ids: ['openai:gpt-listed'] } as ISupplierListing])
})

afterEach(() => {
  process.env = { ...saved }
  __resetAvailability()
})

describe('a review whose model this install cannot use', () => {
  it('says once that it was skipped and why, and never stops the run', async () => {
    const heal = { testName: 'Filter loans', testCaseId: 'tc-1', originalSource: 'a', healedSource: 'b', healedTestPassed: true } as never
    const err = await auditHealerBatch(
      { runId: 'run-1', workspaceId: 'ws-1', orgId: 'org-1' },
      [heal],
      {},
    ).then(() => undefined, (e: unknown) => e)
    // The real review refuses the model before any call.
    expect(err).toBeInstanceOf(ModelUnavailableError)

    const lines: Array<{ level: string; message: string }> = []
    expect(() => sayReviewSkipped((level, message) => { lines.push({ level, message }) }, 'heal-quality', err)).not.toThrow()

    expect(lines.filter(l => l.level !== 'debug')).toEqual([{
      level: 'warn',
      message: `review · skipped · the repair review didn't run: its model, ${(err as InstanceType<typeof ModelUnavailableError>).modelSpec}, isn't available on this install · this run's repairs weren't reviewed · pick another model under Global Admin > AI Models > Assignments`,
    }])
  })
})

describe('a review that fails with a supplier error', () => {
  it("logs the supplier's words under the skipped line, with a key masked by its shape", async () => {
    const lines: Array<{ level: string; message: string; details?: string }> = []
    sayReviewSkipped((level, message, details) => { lines.push({ level, message, details }) }, 'plan-quality', new Error('upstream said: key sk-live-123 rejected'))
    expect(JSON.stringify(lines)).not.toContain('sk-live-123')
    expect(lines).toEqual([
      { level: 'debug', message: 'A review failed (Error)', details: undefined },
      { level: 'warn', message: "review · skipped · the plan review didn't run: its AI call failed · this run's plan wasn't reviewed\nThe AI supplier said: upstream said: key sk-*** rejected", details: undefined },
    ])
  })
})
