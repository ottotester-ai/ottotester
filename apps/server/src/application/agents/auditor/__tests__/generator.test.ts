/**
 * Generator auditor — integration tests.
 *
 * Mocks the two outbound seams (`callLlm` + the observability
 * provider) and exercises `auditGeneratorBatch` end-to-end:
 *   - Empty input → no LLM call, no score posts
 *   - `AUDITOR_ENABLED=false` → short-circuit before any LLM call
 *   - Happy path → one judge call per script, one `recordScore(...)` per
 *     dimension under the run trace, score names follow the
 *     documented convention, rationale rides on the primary score
 *   - LLM failure for one script → other scripts still audited
 *
 * `vi.mock` runs at file scope: the AI SDK ESM namespace
 * can't be spied with `vi.spyOn`, so the wrapper is replaced with a
 * factory.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { registerActiveBearers } from '@server/infrastructure/observability/redaction.js'
import { fingerprintScriptSource } from '@server/domain/testScripts/scriptFingerprint.js'
import { testPositionIn } from '../stages/generator.prompt.js'
import { withoutUntrustedRule } from '../../prompts/__tests__/_untrustedRule.js'

const hoisted = vi.hoisted(() => ({
  callLlmMock: vi.fn(),
  recordScoreMock: vi.fn(),
  getProviderMock: vi.fn(),
  writeRunScoresMock: vi.fn(),
  listModelPricingMock: vi.fn(),
  writeAgentExecutionMock: vi.fn(),
}))

// Spread the real module: `pricing.ts` imports `parseModelSpec` from this
// same barrel, and a mock exporting only `callLlm` leaves it undefined — every
// cost would silently land in the parse-failure branch as "no rate card".
vi.mock('@server/infrastructure/llm/index.js', async () => ({
  ...(await vi.importActual<typeof import('@server/infrastructure/llm/index.js')>(
    '@server/infrastructure/llm/index.js',
  )),
  callLlm: hoisted.callLlmMock,
}))

// A script carrying a `testCaseId` makes the stage look up the case's
// planned data fields. Unmocked, that reaches for Mongo and the test hangs
// until the 5s timeout rather than failing with anything readable.
vi.mock('@server/domain/testCases/caseRepository.js', () => ({
  testCaseRepo: { findById: vi.fn(async () => null) },
}))

vi.mock('@server/infrastructure/observability/index.js', () => ({
  getProvider: hoisted.getProviderMock,
}))

vi.mock('@server/infrastructure/bi/index.js', async () => {
  const actual = await vi.importActual<typeof import('@server/infrastructure/bi/index.js')>(
    '@server/infrastructure/bi/index.js',
  )
  return {
    ...actual,
    getMetricsRepository: () => ({
      writeRunScores: hoisted.writeRunScoresMock,
      listModelPricing: hoisted.listModelPricingMock,
      writeRunScore: vi.fn(),
      findRunScores: vi.fn(async () => []),
      findRunScoresByRunId: vi.fn(async () => []),
      writeRunPlanScore: vi.fn(),
      findRunPlanScoreByRunId: vi.fn(),
      writeAgentExecution: hoisted.writeAgentExecutionMock,
      findAgentExecutionsByRunId: vi.fn(async () => []),
    }),
  }
})

import {
  auditGeneratorBatch,
  flattenResultToDimensions,
  type AuditableScript,
  type AuditResult,
} from '@server/application/agents/auditor/index.js'

const sampleScript: AuditableScript = {
  _id: 'script-1',
  name: 'transfers.spec.ts',
  scriptCode: [
    "import { test, expect } from '@playwright/test'",
    "test('user can transfer funds', async ({ page }) => {",
    "  await page.goto('/transfer')",
    "  await expect(page.getByTestId('balance')).toHaveText('$900.00')",
    "})",
  ].join('\n'),
}

function llmReturns(result: AuditResult) {
  return {
    toolCalls: [{ toolName: 'submitAudit', args: result }],
    text: '',
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  }
}

const sampleEvidence = {
  actionPerformed: 'User transfers $100 between accounts',
  strongestAssertion: "expect(balance).toHaveText('$900.00')",
  behaviorEvidence: 'Directly verifies the named transfer effect.',
  flakeEvidence: 'No timing risks observed.',
  locatorEvidence: 'getByTestId throughout.',
  maintainabilityEvidence: 'none observed',
}

const sampleAuditResult: AuditResult = {
  tests: [
    {
      testName: 'user can transfer funds',
      evidence: sampleEvidence,
      behaviorCorrectness: 3,
      assertionQuality: 3,
      flakeResistance: 4,
      locatorStrategy: 3,
      maintainability: 2,
    },
  ],
}

/** Synthetic AntiPatternScan that flattenResultToDimensions tests can
 * pass in directly. Real callers feed the result of `scanAntiPatterns`
 * here; these tests don't care about the AST, just the wiring. */
const cleanScan = {
  emptyAssertion: { matched: false, locations: [] },
  urlRegexOr: { matched: false, locations: [] },
  silentSkipGuard: { matched: false, locations: [] },
  wholePageVisible: { matched: false, locations: [] },
  cantFail: { matched: false, locations: [] },
  caughtCheck: { matched: false, locations: [] },
  signInPageCheck: { matched: false, locations: [] },
  yesNoCheck: { matched: false, locations: [] },
}

/** Helper that builds a `Map<testName, scan>` with the same `cleanScan`
 * mirrored onto each entry. Tests that don't care about per-test flag
 * variation use this; the per-test-scan regression test uses an
 * explicit per-entry Map below. */
function cleanScansFor(...testNames: string[]): Map<string, typeof cleanScan> {
  return new Map(testNames.map(n => [n, cleanScan]))
}

const originalEnv = { ...process.env }

beforeEach(() => {
  hoisted.callLlmMock.mockReset()
  hoisted.recordScoreMock.mockReset()
  hoisted.getProviderMock.mockReset()
  hoisted.writeRunScoresMock.mockReset()
  hoisted.writeRunScoresMock.mockResolvedValue(undefined)
  hoisted.listModelPricingMock.mockReset()
  hoisted.listModelPricingMock.mockResolvedValue([])
  hoisted.writeAgentExecutionMock.mockReset()
  hoisted.writeAgentExecutionMock.mockResolvedValue({ _id: 'gen-auditor-exec-1', runId: 'run-1', agent: 'auditor', stage: 'generator' })
  // Default: provider enabled, recordScore observable. Tests that
  // care about the disabled path override `enabled` to false.
  hoisted.getProviderMock.mockReturnValue({
    enabled: true,
    recordScore: hoisted.recordScoreMock,
  })
  // Reset env to a clean slate so each test controls its own knobs.
  delete process.env.AUDITOR_ENABLED
  delete process.env.AUDITOR_MODEL
  delete process.env.AUDITOR_TEMPERATURE
})

afterEach(() => {
  process.env = { ...originalEnv }
})

describe('auditGeneratorBatch — gating', () => {
  it('is a no-op on empty input (no LLM call, no score posts)', async () => {
    await auditGeneratorBatch({ runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' }, [])
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
    expect(hoisted.recordScoreMock).not.toHaveBeenCalled()
  })

  it('short-circuits BEFORE any LLM call when AUDITOR_ENABLED=false', async () => {
    process.env.AUDITOR_ENABLED = 'false'
    await auditGeneratorBatch({ runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' }, [sampleScript])
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
    expect(hoisted.recordScoreMock).not.toHaveBeenCalled()
  })

  it('runs when AUDITOR_ENABLED is unset (default-on contract)', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    await auditGeneratorBatch({ runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' }, [sampleScript])
    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
  })

  it('runs when AUDITOR_ENABLED=true', async () => {
    process.env.AUDITOR_ENABLED = 'true'
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    await auditGeneratorBatch({ runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' }, [sampleScript])
    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
  })
})

describe('auditGeneratorBatch — an answer with unreadable scores', () => {
  it('skips the test whose scores the judge nested inside evidence, and saves the rest exactly, a real 0 included', async () => {
    // The real shape a judge once sent: all five scores inside `evidence`.
    // The shared judge keeps the answer although it fails validation.
    const nested = {
      testName: 'Login rejects a wrong password',
      evidence: { ...sampleEvidence, behaviorCorrectness: 3, assertionQuality: 1, flakeResistance: 4, locatorStrategy: 4, maintainability: 3 },
    }
    const valid = { ...sampleAuditResult.tests[0]!, behaviorCorrectness: 0 }
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns({ tests: [nested, valid] } as unknown as AuditResult))
    const log = vi.fn()
    await auditGeneratorBatch({ runId: 'run-n', workspaceId: 'ws-test', orgId: 'org-test' }, [sampleScript], { log } as never)

    const rows = hoisted.writeRunScoresMock.mock.calls.flatMap(c => c[0]) as Array<Record<string, unknown>>
    expect(rows.map(r => r.testName)).toEqual(['user can transfer funds'])
    expect(rows[0]).toMatchObject({ behaviorCorrectness: 0, assertionQuality: 3, flakeResistance: 4, locatorStrategy: 3, maintainability: 2 })

    const names = hoisted.recordScoreMock.mock.calls.map(c => c[0].name as string)
    expect(names.some(n => n.includes('login'))).toBe(false)
    // The trace carries the same five scores and TQI as the saved row.
    const traced = Object.fromEntries(hoisted.recordScoreMock.mock.calls.map(c => c[0]).map((c: { name: string; value: number }) => [c.name.split('.').pop(), c.value]))
    expect(traced).toMatchObject({ behaviorCorrectness: 0, assertionQuality: 3, flakeResistance: 4, locatorStrategy: 3, maintainability: 2, tqi: rows[0]!.tqi })
    expect(log).toHaveBeenCalledWith(
      'warn',
      "review · skipped · 1 script review had a score that couldn't be read, so it was left out",
      undefined, undefined, undefined,
      { stage: 'review', result: 'skipped' },
    )
  })

  it('saves nothing when no test in the answer can be read', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns({ tests: [{ testName: 't', evidence: sampleEvidence }] } as unknown as AuditResult))
    await auditGeneratorBatch({ runId: 'run-e', workspaceId: 'ws-test', orgId: 'org-test' }, [sampleScript])
    expect(hoisted.writeRunScoresMock).not.toHaveBeenCalled()
    expect(hoisted.writeAgentExecutionMock).not.toHaveBeenCalled()
  })
})

describe('auditGeneratorBatch — happy path', () => {
  it('posts one score per dimension + composite + flags under the run trace, plus a schemaVersion stamp', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    await auditGeneratorBatch({ runId: 'run-xyz', workspaceId: 'ws-test', orgId: 'org-test' }, [sampleScript])

    // Per test: 5 dimensions + 8 anti-pattern flags + 1 tqi = 14.
    // Plus one run-scoped `auditor.schemaVersion` stamp at batch start.
    expect(hoisted.recordScoreMock).toHaveBeenCalledTimes(15)

    // Every score posts under the run id.
    for (const call of hoisted.recordScoreMock.mock.calls) {
      expect(call[0].runId).toBe('run-xyz')
    }

    const calls = hoisted.recordScoreMock.mock.calls.map(c => c[0])

    // Schema version stamp — run-scoped, value=2.
    const schemaVersion = calls.find((c: any) => c.name === 'auditor.schemaVersion')
    expect(schemaVersion).toBeDefined()
    expect(schemaVersion.value).toBe(2)

    // TQI score — composite, carries the evidence as comment.
    const tqiCall = calls.find((c: any) => c.name.endsWith('.tqi'))
    expect(tqiCall).toBeDefined()
    expect(tqiCall.name).toBe('auditor.generator.user-can-transfer-funds.tqi')
    // Sample: 3/3/4/3/2 → numerator = 30*3+30*3+20*4+10*3+10*2 = 310
    // → 310/4 = 77.5 (exact, integer math throughout) → round → 78.
    expect(tqiCall.value).toBe(78)
    expect(tqiCall.comment).toContain('Action: User transfers $100')
    expect(tqiCall.comment).toContain('Strongest assertion:')
    expect(tqiCall.comment).toContain('Behavior evidence:')

    const allNames = calls.map((c: any) => c.name)
    expect(allNames).toContain('auditor.generator.user-can-transfer-funds.behaviorCorrectness')
    expect(allNames).toContain('auditor.generator.user-can-transfer-funds.assertionQuality')
    expect(allNames).toContain('auditor.generator.user-can-transfer-funds.flakeResistance')
    expect(allNames).toContain('auditor.generator.user-can-transfer-funds.locatorStrategy')
    expect(allNames).toContain('auditor.generator.user-can-transfer-funds.maintainability')
    expect(allNames).toContain('auditor.generator.user-can-transfer-funds.emptyAssertion')
    expect(allNames).toContain('auditor.generator.user-can-transfer-funds.urlRegexOr')
    expect(allNames).toContain('auditor.generator.user-can-transfer-funds.silentSkipGuard')
  })

  it('passes the auditor model + temperature + agent label through to callLlm', async () => {
    process.env.AUDITOR_MODEL = 'anthropic:claude-3-5-haiku-20241022'
    process.env.AUDITOR_TEMPERATURE = '0.5'
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns({ tests: [] }))

    await auditGeneratorBatch({ runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' }, [sampleScript])

    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
    const callOpts = hoisted.callLlmMock.mock.calls[0][0]
    expect(callOpts.model).toBe('anthropic:claude-3-5-haiku-20241022')
    expect(callOpts.temperature).toBe(0.5)
    // AI SDK telemetry label uses the `agent:auditor:<kind>`
    // shape, derived from `ctx.kind`. `auditGeneratorBatch` passes
    // `kind: 'gen-quality'` so the composed label is
    // `agent:auditor:gen-quality`.
    expect(callOpts.agent).toBe('agent:auditor:gen-quality')
    // Forced tool call → judge can't respond with prose.
    expect(callOpts.toolChoice).toEqual({ toolName: 'submitAudit' })
  })

  it('copies `generatedByModel` from the audited TestScript onto every runScore input', async () => {
    // The generator stamps `generatedByModel` on TestScript when it
    // writes the script; the auditor must propagate that attribution
    // onto each runScore for the model-comparison dashboards. Verify
    // the threading: a script with `generatedByModel` set produces
    // RunScoreInput rows that carry the same value.
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    const attributedScript: AuditableScript = {
      ...sampleScript,
      generatedByModel: 'openrouter:anthropic/claude-haiku-4.5',
    }

    await auditGeneratorBatch({ runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' }, [attributedScript])

    expect(hoisted.writeRunScoresMock).toHaveBeenCalledTimes(1)
    const inputs = hoisted.writeRunScoresMock.mock.calls[0][0] as Array<{ generatedByModel?: string }>
    expect(inputs).toHaveLength(1)
    expect(inputs[0].generatedByModel).toBe('openrouter:anthropic/claude-haiku-4.5')
  })

  it('saves the three newer flags, and posts their scores, for a script that holds each', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    const holdsEach: AuditableScript = {
      ...sampleScript,
      scriptCode: sampleScript.scriptCode.replace(
        "await expect(page.getByTestId('balance')).toHaveText('$900.00')",
        "await expect(true).toBe(true)\n  try { await expect(page.getByTestId('balance')).toHaveText('$900.00') } catch {}\n  await expect(page.getByRole('heading', { name: 'Login' })).toBeVisible()",
      ),
    }

    await auditGeneratorBatch({ runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' }, [holdsEach])

    const inputs = hoisted.writeRunScoresMock.mock.calls[0][0] as Array<{ antiPatterns: Record<string, boolean> }>
    expect(inputs[0].antiPatterns).toMatchObject({ cantFail: true, caughtCheck: true, signInPageCheck: true, yesNoCheck: false })
    const posted = hoisted.recordScoreMock.mock.calls.map((c: any[]) => c[0])
    for (const flag of ['cantFail', 'caughtCheck', 'signInPageCheck']) {
      expect(posted.find((s: any) => s.name.endsWith(`.${flag}`))?.value).toBe(1)
    }
  })

  it('saves yesNoCheck, and posts its score, for a script whose check only says yes or no', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    const yesNo: AuditableScript = {
      ...sampleScript,
      scriptCode: sampleScript.scriptCode.replace(
        "await expect(page.getByTestId('balance')).toHaveText('$900.00')",
        "const shows = async (t: string) => (await page.getByTestId('balance').innerText()) === t\n  expect(await shows('$900.00')).toBe(true)",
      ),
    }
    await auditGeneratorBatch({ runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' }, [yesNo])
    const inputs = hoisted.writeRunScoresMock.mock.calls[0][0] as Array<{ antiPatterns: Record<string, boolean> }>
    expect(inputs[0].antiPatterns.yesNoCheck).toBe(true)
    const posted = hoisted.recordScoreMock.mock.calls.map((c: any[]) => c[0])
    expect(posted.find((s: any) => s.name.endsWith('.yesNoCheck'))?.value).toBe(1)
  })

  it('saves wholePageVisible, and posts its score, for a script whose check is the page body being visible', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    const bodyOnly: AuditableScript = {
      ...sampleScript,
      scriptCode: sampleScript.scriptCode.replace(
        "await expect(page.getByTestId('balance')).toHaveText('$900.00')",
        "await expect(page.locator('body')).toBeVisible()",
      ),
    }

    await auditGeneratorBatch({ runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' }, [bodyOnly])

    const inputs = hoisted.writeRunScoresMock.mock.calls[0][0] as Array<{ antiPatterns: Record<string, boolean> }>
    expect(inputs[0].antiPatterns).toEqual({
      emptyAssertion: false, urlRegexOr: false, silentSkipGuard: false, wholePageVisible: true, cantFail: false, caughtCheck: false, signInPageCheck: false, yesNoCheck: false,
    })
    const posted = hoisted.recordScoreMock.mock.calls.map((c: any[]) => c[0])
    expect(posted.find((s: any) => s.name.endsWith('.wholePageVisible'))?.value).toBe(1)
  })

  it('omits `generatedByModel` from runScore inputs when the TestScript has none (legacy scripts)', async () => {
    // Legacy scripts have no model attribution. The runScore
    // must NOT fabricate a value — the dashboards filter null
    // attribution out, and a synthesized empty string would pollute
    // the leaderboard with a phantom "(unknown)" row.
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))

    await auditGeneratorBatch({ runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' }, [sampleScript])

    expect(hoisted.writeRunScoresMock).toHaveBeenCalledTimes(1)
    const inputs = hoisted.writeRunScoresMock.mock.calls[0][0] as Array<{ generatedByModel?: string }>
    expect(inputs[0].generatedByModel).toBeUndefined()
  })

  it('per-run agentConfig.auditor overrides AUDITOR_MODEL / AUDITOR_TEMPERATURE env', async () => {
    // Env says one thing; request override says another. The override
    // must win because that's the locked precedence in resolveAgentConfig.
    process.env.AUDITOR_MODEL = 'env-model'
    process.env.AUDITOR_TEMPERATURE = '0.5'
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns({ tests: [] }))

    await auditGeneratorBatch(
      { runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' },
      [sampleScript],
      {
        request: {
          agentConfig: {
            auditor: {
              model: 'openrouter:anthropic/claude-3.5-sonnet',
              temperature: 0.1,
            },
          },
        },
      },
    )

    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
    const callOpts = hoisted.callLlmMock.mock.calls[0][0]
    expect(callOpts.model).toBe('openrouter:anthropic/claude-3.5-sonnet')
    expect(callOpts.temperature).toBe(0.1)
  })

  it('encodes anti-pattern flags (server-detected) as 0/1 integers for histogram bucketing', async () => {
    // The flag values now come from the deterministic detector, not the
    // LLM. To exercise the 0/1 encoding path, feed a script whose source
    // contains an emptyAssertion + a urlRegexOr but no silentSkipGuard,
    // and verify the emitted scores match the detector's findings rather
    // than anything the LLM might say.
    const flaggedScript: AuditableScript = {
      _id: 'flagged',
      name: 'flagged.spec.ts',
      scriptCode: [
        "import { test, expect } from '@playwright/test'",
        "test('flaky one', async ({ page }) => {",
        "  await page.goto('/dashboard')",
        "  await expect(page.getByRole('heading'))",            // emptyAssertion
        "  await expect(page).toHaveURL(/dashboard|account/)",  // urlRegexOr
        "})",
      ].join('\n'),
    }
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns({
      tests: [
        {
          testName: 'flaky one',
          evidence: sampleEvidence,
          behaviorCorrectness: 0,
          assertionQuality: 0,
          flakeResistance: 0,
          locatorStrategy: 0,
          maintainability: 0,
        },
      ],
    }))

    await auditGeneratorBatch({ runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' }, [flaggedScript])

    const calls = hoisted.recordScoreMock.mock.calls.map(c => c[0])
    const empty = calls.find((c: any) => c.name.endsWith('.emptyAssertion'))
    const regex = calls.find((c: any) => c.name.endsWith('.urlRegexOr'))
    const skip = calls.find((c: any) => c.name.endsWith('.silentSkipGuard'))
    expect(empty.value).toBe(1)
    expect(regex.value).toBe(1)
    expect(skip.value).toBe(0)
  })
})

describe('auditGeneratorBatch — resilience', () => {
  it('continues to the next script when one judge call fails', async () => {
    const scriptA: AuditableScript = { ...sampleScript, _id: 'a', name: 'a.spec.ts' }
    const scriptB: AuditableScript = { ...sampleScript, _id: 'b', name: 'b.spec.ts' }

    // First call throws; second resolves cleanly.
    hoisted.callLlmMock
      .mockRejectedValueOnce(new Error('rate limited'))
      .mockResolvedValueOnce(llmReturns(sampleAuditResult))

    await auditGeneratorBatch({ runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' }, [scriptA, scriptB])

    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(2)
    // 1 schemaVersion stamp at batch start, 0 from the failed script,
    // 10 from the successful one (5 dims + 4 flags + 1 tqi). The stamp
    // fires unconditionally per audit run, before the per-script loop.
    expect(hoisted.recordScoreMock).toHaveBeenCalledTimes(15)
  })

  it('saves the grade when the grader sends its list of tests as JSON text, with a score as text inside', async () => {
    const tests = [{ ...sampleAuditResult.tests[0]!, behaviorCorrectness: ' 3 ' }]
    hoisted.callLlmMock.mockResolvedValueOnce({
      ...llmReturns(sampleAuditResult),
      toolCalls: [{ toolName: 'submitAudit', args: { tests: JSON.stringify(tests) } }],
    })
    const warns: string[] = []
    await auditGeneratorBatch(
      { runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' },
      [sampleScript],
      { log: (level, msg) => { if (level === 'warn') warns.push(msg) } },
    )

    expect(hoisted.writeRunScoresMock).toHaveBeenCalledTimes(1)
    const inputs = hoisted.writeRunScoresMock.mock.calls[0][0] as Array<{ testName: string; tqi: number }>
    expect(inputs.map(i => i.testName)).toEqual(['user can transfer funds'])
    // Same scores as the happy path once " 3 " is read, so the same TQI.
    expect(inputs[0]!.tqi).toBe(78)
    expect(warns.some(m => m.includes('failed schema validation'))).toBe(false)
  })

  it('skips the grade without crashing when the grader sends tests as a group of fields', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce({
      ...llmReturns(sampleAuditResult),
      toolCalls: [{ toolName: 'submitAudit', args: { tests: { 0: sampleAuditResult.tests[0] } } }],
    })
    const lines: Array<{ level: string; msg: string }> = []
    await auditGeneratorBatch(
      { runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' },
      [sampleScript],
      { log: (level, msg) => { lines.push({ level, msg }) } },
    )

    expect(hoisted.writeRunScoresMock).not.toHaveBeenCalled()
    expect(lines.some(l => l.msg.includes('unexpected failure'))).toBe(false)
    expect(lines.filter(l => l.level === 'debug' && l.msg.includes('judge output unusable'))).toHaveLength(1)
    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
  })

  it('falls back to the code-bundled rubric when the prompt repo throws (broken-pointer / data-integrity errors)', async () => {
    // Best-effort contract: the auditor must NEVER block the pipeline
    // on prompt-store data-integrity errors. `promptRepo.getActive`
    // intentionally throws on broken-pointer conditions
    // (Prompt.activeVersionId points at a missing PromptVersion row)
    // so an operator notices. That throw once aborted EVERY auditor
    // batch — the inverse of the documented best-effort contract. Now
    // we catch the throw, log error, and continue with the code-bundled
    // fallback rubric.
    //
    // Setup: spy on the prompt builder to throw on first call, then
    // confirm the audit still proceeds (callLlm fires, scores post).
    const promptModule = await import('@server/application/agents/auditor/stages/generator.prompt.js')
    const spy = vi.spyOn(promptModule, 'buildGeneratorJudgeSystemPrompt')
      .mockRejectedValueOnce(new Error('active pointer is broken'))

    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))

    const errors: string[] = []
    await auditGeneratorBatch(
      { runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' },
      [sampleScript],
      { log: (level, msg) => { if (level === 'debug') errors.push(msg) } },
    )

    // The fetch was attempted (and failed).
    expect(spy).toHaveBeenCalledTimes(1)
    // The error was logged on a debug line: the raw error message is
    // internal and stays off the tester's run log.
    expect(errors.some(m => m.includes('prompt fetch failed'))).toBe(true)
    expect(errors.some(m => m.includes('active pointer is broken'))).toBe(true)
    // The audit STILL ran: callLlm fired with the fallback body, and
    // the per-script scores landed.
    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
    const callOpts = hoisted.callLlmMock.mock.calls[0][0]
    expect(withoutUntrustedRule(callOpts.systemPrompt)).toBe(promptModule.DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT)
    // 1 schemaVersion stamp + 10 per-script scores = 11. The throw did
    // not interrupt the batch.
    expect(hoisted.recordScoreMock).toHaveBeenCalledTimes(15)

    spy.mockRestore()
  })

  it('skips score posts when the provider is disabled', async () => {
    hoisted.getProviderMock.mockReturnValue({
      enabled: false,
      recordScore: hoisted.recordScoreMock,
    })
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))

    await auditGeneratorBatch({ runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' }, [sampleScript])

    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
    // Neither the schemaVersion stamp nor the per-script scores fire
    // when the provider is disabled — postScores no-ops, by design.
    expect(hoisted.recordScoreMock).not.toHaveBeenCalled()
  })

  it('survives the judge returning a non-submitAudit tool call (null result after retries)', async () => {
    // Every attempt returns a non-submitAudit call, so the retry loop
    // exhausts and runJudge gives up gracefully.
    hoisted.callLlmMock.mockResolvedValue({
      toolCalls: [{ toolName: 'something_else', args: { foo: 'bar' } }],
      text: '',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    })

    await auditGeneratorBatch({ runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' }, [sampleScript])

    // A persistent missing submitAudit call is retried up to the default
    // 2 times (→ 3 total attempts) before giving up.
    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(3)
    // Still graceful: the failed judge call contributes zero per-script scores;
    // only the run-scoped schemaVersion stamp fires.
    expect(hoisted.recordScoreMock).toHaveBeenCalledTimes(1)
    expect(hoisted.recordScoreMock.mock.calls[0][0].name).toBe('auditor.schemaVersion')
  })
})

describe('flattenResultToDimensions — shape contract', () => {
  it('emits 14 scores per audited test (5 dims + 8 flags + 1 tqi)', () => {
    const result: AuditResult = {
      tests: [
        {
          testName: 'A',
          evidence: sampleEvidence,
          behaviorCorrectness: 2,
          assertionQuality: 2,
          flakeResistance: 1,
          locatorStrategy: 2,
          maintainability: 2,
        },
        {
          testName: 'B',
          evidence: sampleEvidence,
          behaviorCorrectness: 4,
          assertionQuality: 4,
          flakeResistance: 4,
          locatorStrategy: 4,
          maintainability: 4,
        },
      ],
    }
    const scores = flattenResultToDimensions(result, cleanScansFor('A', 'B'))
    expect(scores).toHaveLength(28)
    // TQI scores carry the flattened evidence on their comment.
    const tqiScores = scores.filter(s => s.name.endsWith('.tqi'))
    expect(tqiScores).toHaveLength(2)
    expect(tqiScores[0].comment).toContain('Action: User transfers')
    expect(tqiScores[1].comment).toContain('Strongest assertion:')
  })

  it('falls back to a stable `test-{idx}` slug when the test name slugifies to empty', () => {
    const result: AuditResult = {
      tests: [
        {
          // All-punctuation test name — slugifies to empty.
          testName: '!!!---???',
          evidence: sampleEvidence,
          behaviorCorrectness: 0,
          assertionQuality: 0,
          flakeResistance: 0,
          locatorStrategy: 0,
          maintainability: 0,
        },
      ],
    }
    const scores = flattenResultToDimensions(result, cleanScansFor('!!!---???'))
    expect(scores[0].name).toBe('auditor.generator.test-0.tqi')
  })

  it('emits per-test anti-pattern flag scores from the per-test scan map (caps DO NOT bleed across tests)', () => {
    // Regression for an earlier correctness bug: the scan was
    // script-level and one test's flags capped
    // all other tests' dimensions. Per-test scans are now keyed by
    // test name in the Map; the flag values for test A must come ONLY
    // from A's scan, never from B's.
    const result: AuditResult = {
      tests: [
        { testName: 'A', evidence: sampleEvidence, behaviorCorrectness: 1, assertionQuality: 1, flakeResistance: 0, locatorStrategy: 0, maintainability: 0 },
        { testName: 'B', evidence: sampleEvidence, behaviorCorrectness: 1, assertionQuality: 1, flakeResistance: 0, locatorStrategy: 0, maintainability: 0 },
      ],
    }
    // Test A has emptyAssertion + silentSkipGuard. Test B is clean.
    const scansByTest = new Map([
      ['A', {
        emptyAssertion: { matched: true, locations: [{ line: 5, snippet: 'await expect(x)' }] },
        urlRegexOr: { matched: false, locations: [] },
        silentSkipGuard: { matched: true, locations: [{ line: 9, snippet: 'if (...)' }] },
        wholePageVisible: { matched: true, locations: [{ line: 11, snippet: "await expect(page.locator('body')).toBeVisible()" }] },
        cantFail: { matched: false, locations: [] },
        caughtCheck: { matched: false, locations: [] },
        signInPageCheck: { matched: false, locations: [] },
        yesNoCheck: { matched: false, locations: [] },
      }],
      ['B', cleanScan],
    ])
    const scores = flattenResultToDimensions(result, scansByTest)
    const aFlags = scores.filter(s => s.name.startsWith('auditor.generator.a.'))
    const bFlags = scores.filter(s => s.name.startsWith('auditor.generator.b.'))
    // A's flags come from A's scan.
    expect(aFlags.find(s => s.name.endsWith('.emptyAssertion'))?.value).toBe(1)
    expect(aFlags.find(s => s.name.endsWith('.urlRegexOr'))?.value).toBe(0)
    expect(aFlags.find(s => s.name.endsWith('.silentSkipGuard'))?.value).toBe(1)
    expect(aFlags.find(s => s.name.endsWith('.wholePageVisible'))?.value).toBe(1)
    // B's flags come from B's scan — must stay clean even though A's
    // weren't.
    expect(bFlags.find(s => s.name.endsWith('.emptyAssertion'))?.value).toBe(0)
    expect(bFlags.find(s => s.name.endsWith('.urlRegexOr'))?.value).toBe(0)
    expect(bFlags.find(s => s.name.endsWith('.silentSkipGuard'))?.value).toBe(0)
    expect(bFlags.find(s => s.name.endsWith('.wholePageVisible'))?.value).toBe(0)
  })

  it('falls back to the fallbackScan when a test name has no entry in the map', () => {
    // Hits the `extractTestBlocks` parser-miss path: the whole script
    // is rendered as one block + one fallback scan; flatten uses the
    // fallback for any test it sees in the LLM result.
    const result: AuditResult = {
      tests: [
        { testName: 'unknown', evidence: sampleEvidence, behaviorCorrectness: 0, assertionQuality: 0, flakeResistance: 0, locatorStrategy: 0, maintainability: 0 },
      ],
    }
    const fallback = {
      emptyAssertion: { matched: true, locations: [{ line: 1, snippet: 'await expect(x)' }] },
      urlRegexOr: { matched: false, locations: [] },
      silentSkipGuard: { matched: false, locations: [] },
      wholePageVisible: { matched: false, locations: [] },
      cantFail: { matched: false, locations: [] },
      caughtCheck: { matched: false, locations: [] },
      signInPageCheck: { matched: false, locations: [] },
      yesNoCheck: { matched: false, locations: [] },
    }
    const scores = flattenResultToDimensions(result, new Map(), fallback)
    expect(scores.find(s => s.name.endsWith('.emptyAssertion'))?.value).toBe(1)
  })
})

describe('computeTqi — weighted formula', () => {
  // Re-derive the formula by hand against the table of weights to pin
  // the contract. If any weight changes, this test moves.
  it('weights primary dimensions at 60%, operational at 20%, hygiene at 20%', async () => {
    const { computeTqi } = await import('@server/application/agents/auditor/stages/generator.js')
    // All-4 input → TQI 100 (perfect).
    expect(computeTqi({
      testName: 'x', evidence: sampleEvidence,
      behaviorCorrectness: 4, assertionQuality: 4, flakeResistance: 4, locatorStrategy: 4, maintainability: 4,
    })).toBe(100)
    // All-0 input → TQI 0.
    expect(computeTqi({
      testName: 'x', evidence: sampleEvidence,
      behaviorCorrectness: 0, assertionQuality: 0, flakeResistance: 0, locatorStrategy: 0, maintainability: 0,
    })).toBe(0)
    // Deep invariant, ugly code: 4/4/3/0/0 → 0.30*4+0.30*4+0.20*3+0=3.0 → /4*100=75.
    expect(computeTqi({
      testName: 'x', evidence: sampleEvidence,
      behaviorCorrectness: 4, assertionQuality: 4, flakeResistance: 3, locatorStrategy: 0, maintainability: 0,
    })).toBe(75)
    // Shallow but pretty: 1/1/4/4/4 → 0.3+0.3+0.8+0.4+0.4=2.2 → /4*100=55.
    expect(computeTqi({
      testName: 'x', evidence: sampleEvidence,
      behaviorCorrectness: 1, assertionQuality: 1, flakeResistance: 4, locatorStrategy: 4, maintainability: 4,
    })).toBe(55)
  })

  it('rounds to nearest integer (never fractional)', async () => {
    const { computeTqi } = await import('@server/application/agents/auditor/stages/generator.js')
    // 0.30*3 + 0.30*3 + 0.20*3 + 0.10*3 + 0.10*3 = 3.0 → /4*100 = 75 exact.
    // Adjust one dim by 1 to land on a non-integer pre-round.
    const result = computeTqi({
      testName: 'x', evidence: sampleEvidence,
      behaviorCorrectness: 3, assertionQuality: 4, flakeResistance: 3, locatorStrategy: 3, maintainability: 2,
    })
    // 0.30*3+0.30*4+0.20*3+0.10*3+0.10*2 = 0.9+1.2+0.6+0.3+0.2 = 3.2 → /4*100 = 80 exact.
    expect(result).toBe(80)
    expect(Number.isInteger(result)).toBe(true)
  })
})


describe('auditGeneratorBatch — AgentExecution capture + FK stamping', () => {
  it('writes the auditor AgentExecution row + stamps its _id on every per-test RunScore', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))

    await auditGeneratorBatch({ runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' }, [sampleScript])

    // Auditor AgentExecution write fired exactly once for the batch.
    expect(hoisted.writeAgentExecutionMock).toHaveBeenCalledTimes(1)
    const execCall = hoisted.writeAgentExecutionMock.mock.calls[0][0]
    expect(execCall.agent).toBe('auditor')
    expect(execCall.stage).toBe('generator')
    expect(execCall.toolCatalogHash).toBeUndefined() // auditor has no MCP

    // FK stamped on every RunScore row.
    const inputs = hoisted.writeRunScoresMock.mock.calls[0][0] as Array<{ auditorExecutionId?: string }>
    expect(inputs.length).toBeGreaterThan(0)
    expect(inputs.every(r => r.auditorExecutionId === 'gen-auditor-exec-1')).toBe(true)
  })

  it('omits auditorExecutionId on RunScore rows when AgentExecution write failed', async () => {
    hoisted.writeAgentExecutionMock.mockResolvedValueOnce(null)
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))

    await auditGeneratorBatch({ runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' }, [sampleScript])

    const inputs = hoisted.writeRunScoresMock.mock.calls[0][0] as Array<{ auditorExecutionId?: string }>
    expect(inputs.every(r => r.auditorExecutionId === undefined)).toBe(true)
    // Audit rows STILL written — exec failure does not block audit.
    expect(hoisted.writeRunScoresMock).toHaveBeenCalledTimes(1)
  })

  it('records the actual runType passed via options (replay, not hardcoded discovery)', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))

    await auditGeneratorBatch(
      { runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' },
      [sampleScript],
      { runType: 'replay' },
    )

    const execCall = hoisted.writeAgentExecutionMock.mock.calls[0][0]
    expect(execCall.runType).toBe('replay')
  })
})

/**
 * Stamping each script's cost at audit time.
 *
 * The quality report used to recompute this on every read from whatever the
 * pricing catalog said that day, so a script grew cheaper as prices fell.
 * These pin that the figure is recorded once, here, and attributed to the
 * GENERATOR's model — not the auditor's, which is also in scope.
 */
describe('auditGeneratorBatch — script cost stamping', () => {
  const SCRIPT_TOKENS = { promptTokens: 1_000_000, completionTokens: 500_000, totalTokens: 1_500_000 }

  it('stamps the cost of the script at the rates in force now', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    hoisted.listModelPricingMock.mockResolvedValue([
      { namePattern: 'openai:gen-x', provider: null, inputCentsPer1M: 100, outputCentsPer1M: 200 },
    ])
    const attributed = { ...sampleScript, testCaseId: 'tc-1', generatedByModel: 'openai:gen-x' }

    await auditGeneratorBatch(
      { runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' },
      [attributed],
      { tokensByTestCaseId: new Map([['tc-1', SCRIPT_TOKENS]]) },
    )

    const inputs = hoisted.writeRunScoresMock.mock.calls[0][0] as Array<{ generationCostCents?: number }>
    // 1e6 × 100/1e6 + 5e5 × 200/1e6 = 200 cents.
    expect(inputs[0].generationCostCents).toBe(200)
  })

  it('stamps no cost when the model has no rate card', async () => {
    // Absent, not zero. Zero is a real price and the report renders absent as
    // a dash — collapsing them would turn "unknown" into "free".
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    hoisted.listModelPricingMock.mockResolvedValue([])
    const attributed = { ...sampleScript, testCaseId: 'tc-1', generatedByModel: 'openai:gen-x' }

    await auditGeneratorBatch(
      { runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' },
      [attributed],
      { tokensByTestCaseId: new Map([['tc-1', SCRIPT_TOKENS]]) },
    )

    const inputs = hoisted.writeRunScoresMock.mock.calls[0][0] as Array<{ generationCostCents?: number }>
    expect(inputs[0].generationCostCents).toBeUndefined()
  })

  it('stamps no cost when no tokens were captured', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    hoisted.listModelPricingMock.mockResolvedValue([
      { namePattern: 'openai:gen-x', provider: null, inputCentsPer1M: 100, outputCentsPer1M: 200 },
    ])
    const attributed = { ...sampleScript, generatedByModel: 'openai:gen-x' }

    await auditGeneratorBatch({ runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' }, [attributed])

    const inputs = hoisted.writeRunScoresMock.mock.calls[0][0] as Array<{ generationCostCents?: number }>
    expect(inputs[0].generationCostCents).toBeUndefined()
  })

  it('still writes the scores when the pricing read fails', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    hoisted.listModelPricingMock.mockRejectedValue(new Error('BI offline'))
    const attributed = { ...sampleScript, testCaseId: 'tc-1', generatedByModel: 'openai:gen-x' }

    await auditGeneratorBatch(
      { runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' },
      [attributed],
      { tokensByTestCaseId: new Map([['tc-1', SCRIPT_TOKENS]]) },
    )

    expect(hoisted.writeRunScoresMock).toHaveBeenCalledTimes(1)
    const inputs = hoisted.writeRunScoresMock.mock.calls[0][0] as Array<{ generationCostCents?: number; tqi?: number }>
    expect(inputs[0].generationCostCents).toBeUndefined()
    expect(inputs).toHaveLength(1)
  })
})

// What the Tests page reads from a script's review: the fingerprint of the
// code it judged, and its text, masked when it was saved.
describe('auditGeneratorBatch — what the Tests page reads', () => {
  const SECRET = 'hunter2-acme-password'

  it('saves a fingerprint of the code it judged', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    await auditGeneratorBatch({ runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' }, [sampleScript])
    const inputs = hoisted.writeRunScoresMock.mock.calls[0][0] as Array<{ scriptFingerprint?: string }>
    expect(inputs[0].scriptFingerprint).toBe(fingerprintScriptSource(sampleScript.scriptCode))
  })

  it("saves where each test sits in the script, and nothing for a test it can't find", async () => {
    const [first, ...rest] = sampleAuditResult.tests
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns({ ...sampleAuditResult, tests: [...rest, first!, { ...first!, testName: 'not in the script' }] }))
    await auditGeneratorBatch({ runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' }, [sampleScript])
    const inputs = hoisted.writeRunScoresMock.mock.calls.at(-1)![0] as Array<{ testName: string; testIndex?: number }>
    for (const input of inputs.slice(0, -1)) expect(input.testIndex).toBe(testPositionIn(sampleScript.scriptCode, input.testName))
    expect(inputs.slice(0, -1).every(i => typeof i.testIndex === 'number')).toBe(true)
    expect(inputs.at(-1)).not.toHaveProperty('testIndex')
  })

  it('masks a registered secret in the evidence before saving it', async () => {
    const quoting = { tests: [{ ...sampleAuditResult.tests[0]!, evidence: { ...sampleEvidence, behaviorEvidence: `It types ${SECRET} and checks nothing.` } }] }
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(quoting))
    const dispose = registerActiveBearers([SECRET])
    try {
      await auditGeneratorBatch({ runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' }, [sampleScript])
    } finally {
      dispose()
    }
    const inputs = hoisted.writeRunScoresMock.mock.calls[0][0] as Array<{ evidence: { behaviorEvidence: string } }>
    expect(inputs[0].evidence.behaviorEvidence).toBe('It types [REDACTED] and checks nothing.')
  })

  it('logs a failed write by the error name, never its text', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    hoisted.writeRunScoresMock.mockRejectedValueOnce(new Error('E11000 duplicate key: { behaviorEvidence: "the total is never read" }'))
    const lines: string[] = []
    await auditGeneratorBatch({ runId: 'run-1', workspaceId: 'ws-test', orgId: 'org-test' }, [sampleScript], { log: (_level, msg) => lines.push(msg) })
    const failed = lines.find(l => l.includes('Mongo write failed'))
    expect(failed).toContain(': Error')
    expect(lines.join('\n')).not.toContain('the total is never read')
  })
})
