/**
 * Unit tests for `captureGenerationContext`.
 *
 * The helper persists two pieces of generation-time provenance after
 * a successful spec emission:
 *   1. `TestPlan.generationContext.inputRows` for the per-test-case
 *      row the generator consumed.
 *   2. `TestCase.mcpSteps[].expect[].generationContext` for every
 *      TypedAssertion whose literal value verbatim-matches an input
 *      column value (the deriver decides this).
 *
 * Both writes are best-effort: a repository failure on either side
 * is swallowed and logged at debug so the spec emission isn't rolled
 * back. The tests mock both repositories and exercise the
 * empty-input, plan-missing, derived-match, and error-tolerance paths.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  // Type the mocks via explicit function signatures. Without the
  // annotation, vitest infers the parameter tuple as `[]` and the
  // `.mock.calls[0]` accesses below fail with "Tuple type '[]' has
  // no element at index '0'" on stricter typecheck environments
  // (Linux CI). The explicit annotation gives the mock framework
  // the call-arg tuple it needs for proper indexing.
  appendInputRowsSpy: vi.fn<(planId: string, rows: unknown[]) => Promise<void>>(),
  setAssertionGenContextsSpy: vi.fn<(testCaseId: string, patches: unknown[]) => Promise<void>>(),
}))

vi.mock('@server/domain/testCases/index.js', () => ({
  testCaseRepo: {
    setAssertionGenerationContexts: hoisted.setAssertionGenContextsSpy,
  },
}))

vi.mock('@server/domain/testPlans/index.js', () => ({
  TestPlanRepository: class {
    async appendGenerationContextInputRows(planId: string, rows: unknown[]) {
      return hoisted.appendInputRowsSpy(planId, rows as any)
    }
  },
}))

import { captureGenerationContext } from '@server/application/agents/generator.js'

const log = vi.fn()

beforeEach(() => {
  hoisted.appendInputRowsSpy.mockReset()
  hoisted.appendInputRowsSpy.mockResolvedValue(undefined)
  hoisted.setAssertionGenContextsSpy.mockReset()
  hoisted.setAssertionGenContextsSpy.mockResolvedValue(undefined)
  log.mockClear()
})

describe('captureGenerationContext', () => {
  it('writes inputRows to the plan AND derivedFrom to the test case on a match', async () => {
    await captureGenerationContext({
      planId: 'plan-1',
      testCaseId: 'tc-1',
      testCaseName: 'welcome',
      workspaceId: 'ws-1',
      variantId: 'v-1',
      mcpSteps: [
        {
          perform: 'verify',
          expect: [
            { kind: 'text_equals', target: 'banner', value: 'Welcome, jdoe!' },
          ],
        },
      ],
      inputRows: [
        {
          setId: '__row__',
          rowId: 'r1',
          valuesSnapshot: { username: 'jdoe' },
          claimedAt: new Date('2026-06-07'),
        },
      ],
      log,
    })

    expect(hoisted.appendInputRowsSpy).toHaveBeenCalledTimes(1)
    const [planId, rows] = hoisted.appendInputRowsSpy.mock.calls[0]
    expect(planId).toBe('plan-1')
    expect(rows).toHaveLength(1)
    expect((rows as any)[0].setId).toBe('__row__')

    expect(hoisted.setAssertionGenContextsSpy).toHaveBeenCalledTimes(1)
    const [tcId, patches] = hoisted.setAssertionGenContextsSpy.mock.calls[0]
    expect(tcId).toBe('tc-1')
    expect(patches).toHaveLength(1)
    expect((patches as any)[0].generationContext.derivedFrom[0].columnOrName).toBe('username')
  })

  it('skips the plan write when no inputRows were captured', async () => {
    await captureGenerationContext({
      planId: 'plan-1',
      testCaseId: 'tc-1',
      testCaseName: 'x',
      workspaceId: 'ws-1',
      variantId: 'v-1',
      mcpSteps: [
        { perform: '', expect: [{ kind: 'text_equals', target: 't', value: 'x' }] },
      ],
      inputRows: [],
      log,
    })
    expect(hoisted.appendInputRowsSpy).not.toHaveBeenCalled()
    expect(hoisted.setAssertionGenContextsSpy).not.toHaveBeenCalled()
  })

  it('skips the plan write when the planId is null (variant has no plan yet)', async () => {
    await captureGenerationContext({
      planId: null,
      testCaseId: 'tc-1',
      testCaseName: 'x',
      workspaceId: 'ws-1',
      variantId: 'v-1',
      mcpSteps: [],
      inputRows: [
        {
          setId: '__row__',
          rowId: 'r1',
          valuesSnapshot: { x: 'y' },
          claimedAt: new Date(),
        },
      ],
      log,
    })
    expect(hoisted.appendInputRowsSpy).not.toHaveBeenCalled()
  })

  it('skips the assertion write when no assertion verbatim-matches an input', async () => {
    await captureGenerationContext({
      planId: 'plan-1',
      testCaseId: 'tc-1',
      testCaseName: 'x',
      workspaceId: 'ws-1',
      variantId: 'v-1',
      mcpSteps: [
        // Hardcoded value does NOT contain any input column value.
        { perform: '', expect: [{ kind: 'text_equals', target: 't', value: 'Dashboard' }] },
      ],
      inputRows: [
        {
          setId: '__row__',
          rowId: 'r1',
          valuesSnapshot: { username: 'jdoe' },
          claimedAt: new Date(),
        },
      ],
      log,
    })
    expect(hoisted.appendInputRowsSpy).toHaveBeenCalledTimes(1)
    expect(hoisted.setAssertionGenContextsSpy).not.toHaveBeenCalled()
  })

  it('swallows a plan-write error and continues (best-effort contract)', async () => {
    hoisted.appendInputRowsSpy.mockRejectedValueOnce(new Error('plan write failed'))
    await expect(captureGenerationContext({
      planId: 'plan-1',
      testCaseId: 'tc-1',
      testCaseName: 'x',
      workspaceId: 'ws-1',
      variantId: 'v-1',
      mcpSteps: [],
      inputRows: [
        {
          setId: '__row__',
          rowId: 'r1',
          valuesSnapshot: { username: 'jdoe' },
          claimedAt: new Date(),
        },
      ],
      log,
    })).resolves.toBeUndefined()
    // The error was logged at debug — per-sub-step isolation surfaces
    // the specific write that failed (Copilot review on this PR).
    expect(log).toHaveBeenCalledWith(
      'debug',
      expect.stringContaining('inputRows plan write skipped'),
      expect.any(String),
    )
  })

  // Per-sub-step error isolation (Copilot review on this PR). A
  // failure in the inputRows plan write must NOT prevent later
  // sub-steps (derivation + per-assertion patch write) from running.
  it('still records assertion patches when the inputRows plan write fails', async () => {
    hoisted.appendInputRowsSpy.mockRejectedValueOnce(new Error('plan write failed'))
    await captureGenerationContext({
      planId: 'plan-1',
      testCaseId: 'tc-1',
      testCaseName: 'welcome',
      workspaceId: 'ws-1',
      variantId: 'v-1',
      mcpSteps: [
        {
          perform: 'verify',
          expect: [
            { kind: 'text_equals', target: 'banner', value: 'Welcome, jdoe!' },
          ],
        },
      ],
      inputRows: [
        {
          setId: '__row__',
          rowId: 'r1',
          valuesSnapshot: { username: 'jdoe' },
          claimedAt: new Date(),
        },
      ],
      log,
    })
    // Even though the input-rows plan write failed, the assertion-
    // patches write still landed.
    expect(hoisted.setAssertionGenContextsSpy).toHaveBeenCalledTimes(1)
  })
})
