/**
 * Generator `generator_write_test` precondition.
 *
 * Locks the contract for the assertion-ratio cap:
 *   - A spec missing `await test.step(...)` is rejected with
 *     `'test.step() required'`.
 *   - A spec whose `await expect(` / `await test.step(` ratio exceeds
 *     the cap is rejected with `'over-assertion'`.
 *   - A passing spec returns `null` (no rejection).
 *   - When all 3 silent-done retries reject, `generationFailed.reason`
 *     surfaces the precondition reason, not the generic silent-done
 *     message.
 *
 * Two test groups:
 *   1. Pure unit tests on `buildGeneratorWriteTestPrecondition` — no
 *      MCP, no AgentRunner. Exercises the rejection logic directly.
 *   2. Integration test on `runGeneratorPhase` that drives the
 *      AgentRunner mock to invoke the precondition and asserts the
 *      generationFailed reason that flows out.
 */
import { noRunUser } from '../../../infrastructure/playwright/__tests__/_runUser.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'

// ── Group 1: precondition factory unit tests ───────────────────────────

import {
  buildGeneratorWriteTestPrecondition,
  WRITE_TEST_REJECTION_REASONS,
  type WriteTestRejectionReason,
} from '@server/application/agents/generator.js'

describe('buildGeneratorWriteTestPrecondition', () => {
  const ENV_KEY = 'MAX_GENERATOR_ASSERTION_RATIO'
  const original = process.env[ENV_KEY]
  beforeEach(() => { delete process.env[ENV_KEY] })
  afterEach(() => {
    if (original === undefined) delete process.env[ENV_KEY]
    else process.env[ENV_KEY] = original
  })

  function makeRecorder() {
    return { lastReason: null as WriteTestRejectionReason | null }
  }

  it('accepts a spec with 5 steps + 4 expects (ratio 0.8 < 2.5)', () => {
    const code = `
      test('t', async ({ page }) => {
        await test.step('s1', async () => { await page.click('a'); await expect(page).toHaveURL(/a/); });
        await test.step('s2', async () => { await page.click('b'); await expect(page).toHaveURL(/b/); });
        await test.step('s3', async () => { await page.click('c'); await expect(page).toHaveURL(/c/); });
        await test.step('s4', async () => { await page.click('d'); await expect(page).toHaveURL(/d/); });
        await test.step('s5', async () => { await page.click('e'); });
      });
    `
    const recorder = makeRecorder()
    const result = buildGeneratorWriteTestPrecondition(recorder)({ fileName: 't.spec.ts', code })
    expect(result).toBeNull()
    expect(recorder.lastReason).toBeNull()
  })

  it('accepts a spec at ratio 1.4 (under the default 2.5)', () => {
    const code = `
      test('t', async ({ page }) => {
        await test.step('s1', async () => { await expect(page).toHaveURL(/a/); });
        await test.step('s2', async () => { await expect(page).toHaveURL(/b/); });
        await test.step('s3', async () => {
          await expect(page).toHaveURL(/c/);
          await expect(page.locator('.x')).toBeVisible();
        });
        await test.step('s4', async () => {
          await expect(page).toHaveURL(/d/);
          await expect(page.locator('.y')).toBeVisible();
        });
        await test.step('s5', async () => { await expect(page).toHaveURL(/e/); });
      });
    `
    const recorder = makeRecorder()
    const result = buildGeneratorWriteTestPrecondition(recorder)({ fileName: 't.spec.ts', code })
    expect(result).toBeNull()
    expect(recorder.lastReason).toBeNull()
  })

  it('rejects a spec at ratio 3.0 (over the default 2.5) with over-assertion', () => {
    const code = `
      test('t', async ({ page }) => {
        await test.step('s1', async () => {
          await expect(page).toHaveURL(/a/);
          await expect(page.locator('.x1')).toBeVisible();
          await expect(page.locator('.x2')).toBeVisible();
        });
        await test.step('s2', async () => {
          await expect(page).toHaveURL(/b/);
          await expect(page.locator('.y1')).toBeVisible();
          await expect(page.locator('.y2')).toBeVisible();
        });
        await test.step('s3', async () => {
          await expect(page.locator('.z1')).toBeVisible();
          await expect(page.locator('.z2')).toBeVisible();
        });
        await test.step('s4', async () => {
          await expect(page.locator('.w1')).toBeVisible();
          await expect(page.locator('.w2')).toBeVisible();
          await expect(page.locator('.w3')).toBeVisible();
          await expect(page.locator('.w4')).toBeVisible();
        });
      });
    `
    const recorder = makeRecorder()
    const result = buildGeneratorWriteTestPrecondition(recorder)({ fileName: 't.spec.ts', code })
    expect(result).not.toBeNull()
    expect(result).toContain(WRITE_TEST_REJECTION_REASONS.OVER_ASSERTION)
    expect(result).toContain('3.00')
    expect(result).toContain('cap 2.5')
    expect(result).toContain('NOT been written')
    expect(recorder.lastReason).toBe(WRITE_TEST_REJECTION_REASONS.OVER_ASSERTION)
  })

  it("accepts that same ratio for a test that keeps every check of the team's test it came from", () => {
    const code = `
      test('t', async ({ page }) => {
        await test.step('s1', async () => {
          await expect(page).toHaveURL(/a/);
          await expect(page.locator('.x1')).toBeVisible();
          await expect(page.locator('.x2')).toBeVisible();
          await expect(page.locator('.x3')).toBeVisible();
        });
      });
    `
    const recorder = makeRecorder()
    const result = buildGeneratorWriteTestPrecondition(recorder, undefined, { keepsAllChecks: true })({ fileName: 't.spec.ts', code })
    expect(result).toBeNull()
    expect(recorder.lastReason).toBeNull()
  })

  it('still asks a test that keeps every check for its test.step blocks and its path', () => {
    const recorder = makeRecorder()
    const noSteps = buildGeneratorWriteTestPrecondition(recorder, undefined, { keepsAllChecks: true })({
      fileName: 't.spec.ts',
      code: "test('plain', async ({ page }) => { await expect(page).toHaveURL(/a/); })",
    })
    expect(noSteps).toContain(WRITE_TEST_REJECTION_REASONS.MISSING_TEST_STEP)
    const wrongPath = buildGeneratorWriteTestPrecondition(recorder, 'tests/search/a.spec.ts', { keepsAllChecks: true })({
      fileName: 'tests/a.spec.ts',
      code: "test('t', async () => { await test.step('s', async () => {}) })",
    })
    expect(wrongPath).toContain(WRITE_TEST_REJECTION_REASONS.WRONG_PATH)
  })

  it('rejects a spec with await expect(...) but no test.step with test.step() required', () => {
    const code = `
      test('plain', async ({ page }) => {
        await page.goto('/');
        await expect(page).toHaveURL(/\\/$/);
        await expect(page.locator('.x')).toBeVisible();
      });
    `
    const recorder = makeRecorder()
    const result = buildGeneratorWriteTestPrecondition(recorder)({ fileName: 't.spec.ts', code })
    expect(result).not.toBeNull()
    expect(result).toContain(WRITE_TEST_REJECTION_REASONS.MISSING_TEST_STEP)
    expect(result).toContain('NOT been written')
    expect(recorder.lastReason).toBe(WRITE_TEST_REJECTION_REASONS.MISSING_TEST_STEP)
  })

  it('rejects an empty spec with test.step() required', () => {
    const recorder = makeRecorder()
    const result = buildGeneratorWriteTestPrecondition(recorder)({ fileName: 't.spec.ts', code: '' })
    expect(result).not.toBeNull()
    expect(result).toContain(WRITE_TEST_REJECTION_REASONS.MISSING_TEST_STEP)
    expect(recorder.lastReason).toBe(WRITE_TEST_REJECTION_REASONS.MISSING_TEST_STEP)
  })

  it('treats missing-test.step as a hard reject even if expect-count would otherwise be fine', () => {
    // No await test.step → missingTestStep wins, no fallback to the
    // ratio path. The locked design explicitly says
    // "No fallback to comment counting".
    const code = `
      test('plain', async ({ page }) => {
        await page.goto('/');
        await expect(page).toHaveURL(/\\/$/);
      });
    `
    const recorder = makeRecorder()
    const result = buildGeneratorWriteTestPrecondition(recorder)({ fileName: 't.spec.ts', code })
    expect(result).toContain(WRITE_TEST_REJECTION_REASONS.MISSING_TEST_STEP)
  })

  it('coerces a missing/non-string code arg into rejection (treated as empty)', () => {
    const recorder = makeRecorder()
    const result = buildGeneratorWriteTestPrecondition(recorder)({ fileName: 't.spec.ts' })
    // No code → analyzed as empty → missingTestStep → rejected.
    expect(result).toContain(WRITE_TEST_REJECTION_REASONS.MISSING_TEST_STEP)
  })

  it('rejects with wrong-path when fileName disagrees with the expected path', () => {
    const code = `
      test('t', async ({ page }) => {
        await test.step('s1', async () => { await expect(page).toHaveURL(/a/); });
      });
    `
    const recorder = makeRecorder()
    const guard = buildGeneratorWriteTestPrecondition(recorder, 'tests/search/sort.spec.ts')
    const result = guard({ fileName: 'tests/sort.spec.ts', code })
    expect(result).not.toBeNull()
    expect(result).toContain(WRITE_TEST_REJECTION_REASONS.WRONG_PATH)
    expect(result).toContain('tests/search/sort.spec.ts')
    expect(result).toContain('tests/sort.spec.ts')
    expect(result).toContain('NOT been written')
    expect(recorder.lastReason).toBe(WRITE_TEST_REJECTION_REASONS.WRONG_PATH)
  })

  it('accepts when fileName matches the expected path (path check normalizes slashes)', () => {
    const code = `
      test('t', async ({ page }) => {
        await test.step('s1', async () => { await expect(page).toHaveURL(/a/); });
      });
    `
    const recorder = makeRecorder()
    const guard = buildGeneratorWriteTestPrecondition(recorder, 'tests/search/sort.spec.ts')
    // Backslashes (Windows-y) normalize to the same canonical form.
    expect(guard({ fileName: 'tests\\search\\sort.spec.ts', code })).toBeNull()
    expect(recorder.lastReason).toBeNull()
  })

  it('skips the path check when expectedFile is omitted (back-compat)', () => {
    const code = `
      test('t', async ({ page }) => {
        await test.step('s1', async () => { await expect(page).toHaveURL(/a/); });
      });
    `
    const recorder = makeRecorder()
    // Two-arg form still works; without expectedFile any fileName is OK.
    expect(buildGeneratorWriteTestPrecondition(recorder)({ fileName: 'whatever.spec.ts', code })).toBeNull()
  })

  it('rejects with wrong-path when expectedFile is set but fileName is missing/non-string', () => {
    // Without a usable fileName the call can't land at the expected
    // path, so the wrong-path guard fires up front instead of
    // letting the call fall through to the underlying MCP server.
    const code = `
      test('t', async ({ page }) => {
        await test.step('s1', async () => { await expect(page).toHaveURL(/a/); });
      });
    `
    const recorder = makeRecorder()
    const guard = buildGeneratorWriteTestPrecondition(recorder, 'tests/search/sort.spec.ts')
    // Missing fileName.
    const r1 = guard({ code })
    expect(r1).toContain(WRITE_TEST_REJECTION_REASONS.WRONG_PATH)
    expect(r1).toContain('<missing/non-string>')
    expect(recorder.lastReason).toBe(WRITE_TEST_REJECTION_REASONS.WRONG_PATH)
    // Non-string fileName (numeric / object).
    const recorder2 = makeRecorder()
    const guard2 = buildGeneratorWriteTestPrecondition(recorder2, 'tests/search/sort.spec.ts')
    const r2 = guard2({ fileName: 42 as unknown as string, code })
    expect(r2).toContain(WRITE_TEST_REJECTION_REASONS.WRONG_PATH)
  })

  it('honors MAX_GENERATOR_ASSERTION_RATIO env override (lower cap rejects spec that default accepted)', () => {
    // Ratio 1.4 — accepts at default 2.5, rejects at 1.0.
    const code = `
      test('t', async ({ page }) => {
        await test.step('s1', async () => { await expect(page).toHaveURL(/a/); });
        await test.step('s2', async () => { await expect(page).toHaveURL(/b/); });
        await test.step('s3', async () => {
          await expect(page).toHaveURL(/c/);
          await expect(page.locator('.x')).toBeVisible();
        });
        await test.step('s4', async () => {
          await expect(page).toHaveURL(/d/);
          await expect(page.locator('.y')).toBeVisible();
        });
        await test.step('s5', async () => { await expect(page).toHaveURL(/e/); });
      });
    `
    // Default → accept.
    const r1 = buildGeneratorWriteTestPrecondition(makeRecorder())({ fileName: 't.spec.ts', code })
    expect(r1).toBeNull()

    // Override → reject.
    process.env[ENV_KEY] = '1.0'
    const recorder = makeRecorder()
    const r2 = buildGeneratorWriteTestPrecondition(recorder)({ fileName: 't.spec.ts', code })
    expect(r2).toContain(WRITE_TEST_REJECTION_REASONS.OVER_ASSERTION)
    expect(r2).toContain('cap 1')
    expect(recorder.lastReason).toBe(WRITE_TEST_REJECTION_REASONS.OVER_ASSERTION)
  })
})

// ── Group 2: runGeneratorPhase integration ─────────────────────────────
// We mock everything heavy (Mongoose models, MCP client, hints) and
// drive the AgentRunner via a captured `toolPreconditions` reference
// so the test can simulate the LLM "submitting a spec" by calling the
// precondition directly. The shape mirrors generatorRetry.test.ts.

const hoisted = vi.hoisted(() => ({
  // Pre-built spec strings the fake AgentRunner submits to the
  // precondition on each run() invocation.
  submissionQueue: [] as string[],
  // Captures the toolPreconditions map passed to the AgentRunner so
  // the fake runner can dispatch the precondition itself.
  capturedPreconditions: null as Record<string, (args: Record<string, unknown>) => string | null> | null,
  runCallCount: { value: 0 },
  precondCallCount: { value: 0 },
  markBlockedSpy: vi.fn(async () => {}),
  // What the generator handed its instructions builder, per test written.
  userPromptInputs: [] as Array<{ testCase: { plannedDataFields?: Array<Record<string, unknown>>; teamChecks?: Array<{ title: string; code?: string; sometimes?: boolean }> } }>,
  // The test's bound Test Data columns, as the run's lookup returns them.
  boundColumns: null as Map<string, { freshPerRun?: boolean; type: string }> | null,
}))

vi.mock('@server/application/agents/agentRunner.js', () => ({
  AgentRunner: class {
    constructor(opts: { toolPreconditions?: Record<string, (args: Record<string, unknown>) => string | null> }) {
      hoisted.capturedPreconditions = opts.toolPreconditions ?? null
    }
    charsBeside() { return 0 }
    doNotLog() {}
    async run(_userMessage: string) {
      hoisted.runCallCount.value++
      const code = hoisted.submissionQueue.shift() ?? ''
      // Drive the captured precondition so we exercise the actual
      // factory output, not a stub. If it rejects, the file is NOT
      // written (matching real runtime behavior). If it accepts, we
      // also do not write a file — the silent-done shape is what we're
      // testing for the over-assertion / missing-step case.
      const guard = hoisted.capturedPreconditions?.['generator_write_test']
      if (guard) {
        hoisted.precondCallCount.value++
        // Use the same path the test case declared so the wrong-path
        // guard (added with the dual-write fix) doesn't fire ahead of
        // the over-assertion / missing-step guards we're exercising.
        guard({ fileName: 'tests/sort.spec.ts', code })
      }
      return { success: true, message: '{}', iterations: 1, stopReason: 'done_called' as const }
    }
  },
}))

vi.mock('@server/infrastructure/playwright/index.js', () => ({
  PlaywrightMcpClient: {
    create: vi.fn(async () => ({
      close: vi.fn(async () => {}),
      getSdkToolSchemas: vi.fn(() => []),
      excludeTools: vi.fn(),
    })),
  },
  // See matching block in generatorRetry.test.ts.
  BROWSER_TO_PROJECT_NAME: { chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit' },
  loadFailureGrounding: vi.fn(async () => undefined),
  // Typecheck gate: default to a clean pass so these assertion-cap
  // tests (which don't exercise the gate) keep their existing shape.
  typeCheckSpec: vi.fn(async () => ({ ok: true, diagnostics: [] })),
  formatTypeCheckDiagnostics: vi.fn(() => ''),
}))

vi.mock('@server/application/mcp/tools/index.js', async () => ({
  // The real stop tool, so a report reaches the generator as it does in a run.
  ...(await vi.importActual<Record<string, unknown>>('@server/application/mcp/tools/reportAppUnavailable.js')),
  FILL_FROM_TEST_DATA_TOOL: 'fill_from_test_data',
  getFillFromTestDataTool: () => ({ type: 'function' as const, function: { name: 'fill_from_test_data', description: '', parameters: { type: 'object' } } }),
  handleFillFromTestData: async () => '{}',
  getGeneratorDoneTool: () => ({ type: 'function' as const, function: { name: 'done', description: '', parameters: { type: 'object' } } }),
  getUpdatePlanTool: () => ({ type: 'function' as const, function: { name: 'update_plan', description: '', parameters: { type: 'object' } } }),
  // Pass-through stub: see the matching block in `generatorRetry.test.ts`
  // for rationale (don't silently mask plan-capture in cross-cutting tests).
  updatePlanInputSchema: { safeParse: (args: unknown) => ({ success: true, data: args }) },
  generatorUpdatePlanInputSchemaFor: () => ({ safeParse: (args: unknown) => ({ success: true, data: args }) }),
  getAuthTools: () => [],
  dispatchAuthTool: vi.fn(async () => null),
  getMakeSampleFileTool: () => ({ type: 'function' as const, function: { name: 'make_sample_file', description: '', parameters: { type: 'object' } } }),
  handleMakeSampleFile: async () => 'made a sample file',
  // The test mailbox tool: a stand-in schema, and a handler that answers
  // an empty call the way the real one does, before any look.
  mailboxSince: (start: Date | number) => new Date(start),
  mailboxToolForRun: () => ({
    tool: { type: 'function' as const, function: { name: 'read_test_mailbox', description: '', parameters: { type: 'object' } } },
    handle: async () => 'Error: pass the address the email was sent to, as typed into the app, in `to`.',
  }),
  READ_TEST_MAILBOX_TOOL: 'read_test_mailbox',
  // The tool a test that reads Test Data uses to add a field: a stand-in.
  getAddTestDataFieldTool: () => ({ type: 'function' as const, function: { name: 'add_test_data_field', description: '', parameters: { type: 'object' } } }),
  handleAddTestDataField: () => 'added',
  ADD_TEST_DATA_FIELD_TOOL: 'add_test_data_field',
}))

vi.mock('@server/domain/testCases/index.js', () => ({
  testCaseRepo: {
    getPlannedCasesAwaitingScript: async () => [],
    markBlocked: hoisted.markBlockedSpy,
    // The pass re-links tests whose sign-in step was deleted and looks up
    // the setup steps they link to; nothing here links to any.
    relinkSignInDependencies: async () => [],
    findByIds: async () => [],
    // No test here lost a prerequisite test to a delete.
    findDeletedPrerequisitesFor: async () => new Map(),
  },
}))

vi.mock('@server/domain/testPlans/index.js', () => ({
  TestPlanRepository: class { async find() { return null } },
}))

// We need the REAL scriptProcessing exports here so the precondition's
// analyzer runs end-to-end. Only validateTestFileCoverage is stubbed
// because the scriptPath never exists on disk in these tests.
vi.mock('@server/application/scriptProcessing/index.js', async () => {
  const real = await vi.importActual<typeof import('@server/application/scriptProcessing/index.js')>('@server/application/scriptProcessing/index.js')
  return {
    ...real,
    validateTestFileCoverage: () => ({ valid: true }),
  }
})

vi.mock('@server/domain/testScripts/provenanceHeader.js', () => ({
  ensureProvenanceHeader: (code: string) => code,
}))

vi.mock('@server/domain/credentials/index.js', () => ({
  getCredentials: async () => [],
}))

vi.mock('@server/domain/hints/index.js', () => ({
  upsertHints: async () => ({ inserted: 0, reinforced: 0, superseded: 0, gracedOut: 0, evicted: 0, validationRejected: 0, semanticDropped: 0 }),
}))

vi.mock('@server/domain/hints/formatter.js', () => ({ formatHintForLog: () => '' }))
vi.mock('@server/domain/hints/hintRepository.js', () => ({ findActiveForVariant: async () => [] }))
vi.mock('@server/domain/hints/retrieval/index.js', () => ({
  fetchHintsForAgent: async () => ({
    hints: [],
    provenance: {
      mode: 'topk' as const,
      queryText: '',
      retrievedAt: new Date(),
      kRequested: 10,
      kReturned: 0,
    },
  }),
  // The generator now composes its queryText through this stage-
  // agnostic helper. Generator phase only feeds the result
  // into the (mocked) `fetchHintsForAgent`, so a no-op stub is fine
  // here — the real builder behavior is covered in
  // `hints/retrieval/__tests__/queryBuilder.test.ts`.
  buildHintQueryText: () => '',
}))

vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  findExistingForVariantLean: async () => [],
  findVerifiedExamples: async () => [],
}))

// Observability mocks: production code reaches
// span helpers through `getProvider().startAgentSpan(...)`. Mock
// returns a partial ObservabilityProvider with the methods the
// generator touches; stub span only needs the methods the
// implementation calls (`setAttribute` / `setStatus` /
// `recordException` / `end`); stub ctx is a no-op object —
// `otelContext.with(ctx, cb)` treats it as opaque data and invokes
// the callback. None of the production code under test reads any
// field off these stubs.
vi.mock('@server/infrastructure/observability/index.js', () => {
  const stubSpan = {
    setAttribute: vi.fn(),
    setStatus: vi.fn(),
    recordException: vi.fn(),
    end: vi.fn(),
    spanContext: () => ({ traceId: '', spanId: '', traceFlags: 0 }),
  }
  const stubCtx = {}
  const started = { span: stubSpan, ctx: stubCtx }
  return {
    getProvider: () => ({
      enabled: true,
      startPhaseSpan: () => started,
      endPhaseSpan: vi.fn(),
      startAgentSpan: () => started,
      endAgentSpan: vi.fn(),
      buildTelemetryOptions: () => ({ isEnabled: true }),
    }),
  }
})

vi.mock('@server/application/budgets/index.js', () => ({ resolveGeneratorBudget: async () => 50 }))

vi.mock('@server/application/agents/prompts/generator.js', () => ({
  buildGeneratorSystemPrompt: () => 'sys',
  buildGeneratorUserPrompt: (input: { testCase: { plannedDataFields?: Array<Record<string, unknown>>; teamChecks?: Array<{ title: string; code?: string }> } }) => {
    hoisted.userPromptInputs.push(input)
    return 'user'
  },
}))

vi.mock('@server/application/runs/runtimeDataResolver.js', () => ({
  findBoundColumns: async () => hoisted.boundColumns,
  findBoundValues: async () => null,
}))

import { runGeneratorPhase } from '@server/application/agents/generator.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'
import type { AgentContext } from '@server/application/agents/types.js'
import { TokenTracker } from '@server/application/agents/tokenTracker.js'
import type { CheckpointService } from '@server/application/checkpoint/index.js'
import { HintRuntimeTracker } from '@server/domain/hints/runtimeTracker.js'

let runDir: string

beforeEach(() => {
  hoisted.submissionQueue.length = 0
  hoisted.capturedPreconditions = null
  hoisted.runCallCount.value = 0
  hoisted.precondCallCount.value = 0
  hoisted.markBlockedSpy.mockClear()
  hoisted.userPromptInputs.length = 0
  hoisted.boundColumns = null
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gen-cap-'))
})

afterEach(() => {
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
})

function makeTestCase(): TestCaseRow {
  return {
    _id: 'tc-1', workspaceId: 'ws-1', planId: 'plan-1',
    applicationId: 'app-1', variantId: 'variant-1',
    name: 'Sort search results', description: '', workflow: '',
    intent: 'happy-path', categories: [], priority: 'P1',
    status: 'planned',
    mcpSteps: [
      { perform: 's1', expect: [] },
      { perform: 's2', expect: [] },
    ],
    file: 'tests/sort.spec.ts', snapshots: [],
    createdAt: new Date(), updatedAt: new Date(),
  }
}

function makeCtx(): AgentContext {
  return {
    runId: 'run-1', runDir, runUser: noRunUser, workspaceId: 'ws-1', orgId: 'org-1',
    request: { applicationId: 'app-1', variant: { id: 'variant-1', baseUrl: 'https://example.test' } } as any,
    browserConfig: { headless: true, timeout: 30000 } as any,
    progress: { runId: 'run-1', status: 'running', progress: 0, results: [], logs: [] } as any,
    tokenTracker: new TokenTracker(),
    isCancelled: () => false, onProgress: () => {}, log: () => {},
    applicationName: 'Test App',
    hintTracker: new HintRuntimeTracker(),
    authEnv: {},
  }
}

function makeCheckpoint(): CheckpointService {
  return { checkpoint: vi.fn(async () => {}) } as unknown as CheckpointService
}

describe('runGeneratorPhase — assertion-ratio cap', () => {
  it('exhausts retries and surfaces "over-assertion" in generationFailed when every attempt has too many expects', async () => {
    const overAssertedSpec = `
      test('t', async ({ page }) => {
        await test.step('s1', async () => {
          await expect(page).toHaveURL(/a/);
          await expect(page.locator('.x1')).toBeVisible();
          await expect(page.locator('.x2')).toBeVisible();
        });
        await test.step('s2', async () => {
          await expect(page).toHaveURL(/b/);
          await expect(page.locator('.y1')).toBeVisible();
          await expect(page.locator('.y2')).toBeVisible();
        });
        await test.step('s3', async () => {
          await expect(page.locator('.z1')).toBeVisible();
          await expect(page.locator('.z2')).toBeVisible();
        });
        await test.step('s4', async () => {
          await expect(page.locator('.w1')).toBeVisible();
          await expect(page.locator('.w2')).toBeVisible();
          await expect(page.locator('.w3')).toBeVisible();
          await expect(page.locator('.w4')).toBeVisible();
        });
      });
    `
    // 12 expects / 4 steps = 3.0 > 2.5 → reject all 3 attempts.
    hoisted.submissionQueue.push(overAssertedSpec, overAssertedSpec, overAssertedSpec)

    const tc = makeTestCase()
    const result = await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    expect(hoisted.runCallCount.value).toBe(3)
    expect(hoisted.precondCallCount.value).toBe(3)
    expect(result.scriptsGenerated).toBe(0)
    expect(result.generationFailed).toHaveLength(1)
    expect(result.generationFailed[0].name).toBe(tc.name)
    expect(result.generationFailed[0].reason).toMatch(/^over-assertion/)
    expect(result.generationFailed[0].reason).toContain('after 3 attempt')
    expect(hoisted.markBlockedSpy).toHaveBeenCalledTimes(1)
    expect(hoisted.markBlockedSpy).toHaveBeenCalledWith(tc._id, expect.stringMatching(/^over-assertion/), 'generation')
  })

  it('exhausts retries and surfaces "test.step() required" when every attempt omits test.step', async () => {
    const noStepSpec = `
      test('t', async ({ page }) => {
        await page.goto('/');
        await expect(page).toHaveURL(/a/);
      });
    `
    hoisted.submissionQueue.push(noStepSpec, noStepSpec, noStepSpec)

    const tc = makeTestCase()
    const result = await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    expect(hoisted.runCallCount.value).toBe(3)
    expect(result.scriptsGenerated).toBe(0)
    expect(result.generationFailed).toHaveLength(1)
    expect(result.generationFailed[0].reason).toMatch(/^test\.step\(\) required/)
    expect(result.generationFailed[0].reason).toContain('after 3 attempt')
  })
})

describe("runGeneratorPhase — a test that keeps every check of the team's test", () => {
  it('tells the prompt, and lets a spec past the checks-per-step cap', async () => {
    const manyChecks = `
      test('t', async ({ page }) => {
        await test.step('s1', async () => {
          await expect(page).toHaveURL(/a/);
          await expect(page.locator('.x1')).toBeVisible();
          await expect(page.locator('.x2')).toBeVisible();
          await expect(page.locator('.x3')).toBeVisible();
        });
      });
    `
    hoisted.submissionQueue.push(manyChecks, manyChecks, manyChecks)
    const tc = {
      ...makeTestCase(), keepsAllChecks: true,
      mcpSteps: [{ perform: 's1', expect: [{ kind: 'freeform', text: 'The box is checked' }, { kind: 'freeform', text: 'The steps finish without an error' }, { kind: 'freeform', text: 'Mine' }] }],
      sourceChecks: [{ words: 'The box is checked', code: "expect(page).toHaveURL('https://example.test/a')", runs: 'sometimes' }],
    } as TestCaseRow

    const result = await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    expect(hoisted.userPromptInputs[0]!.testCase.teamChecks).toEqual([{ title: 'The box is checked', code: "await expect(page).toHaveURL(appUrl('/a'))", sometimes: true }, { title: 'Mine' }])
    expect(result.generationFailed.map(f => f.reason).join(' ')).not.toMatch(/over-assertion/)
  })
})

describe('runGeneratorPhase — values to type while exploring', () => {
  function teamTest(): TestCaseRow {
    return {
      ...makeTestCase(),
      plannedDataFields: [
        { key: 'teamName', value: 'QA Pool Alpha', source: 'fill', freshPerRun: true },
        { key: 'searchTerm', value: 'Pool', source: 'fill' },
      ],
    } as TestCaseRow
  }

  it('hands each "new value each run" field a value to type while exploring, and leaves others as they are', async () => {
    await runGeneratorPhase(makeCtx(), [teamTest()], 'variant-1', makeCheckpoint())
    const fields = hoisted.userPromptInputs[0]!.testCase.plannedDataFields!
    expect(fields[0]).toMatchObject({ key: 'teamName', value: 'QA Pool Alpha' })
    expect(fields[0]!.exploreValue).toMatch(/^QA Pool Alpha-[a-z0-9]{1,6}$/)
    expect(fields[1]!.exploreValue).toBeUndefined()
  })

  it('gives each retry in the same run its own value, since the attempt before may have created the thing', async () => {
    // Nothing is submitted, so every attempt fails and the generator retries.
    await runGeneratorPhase(makeCtx(), [teamTest()], 'variant-1', makeCheckpoint())
    const values = hoisted.userPromptInputs.map(i => i.testCase.plannedDataFields![0]!.exploreValue)
    expect(values.length).toBeGreaterThan(1)
    expect(new Set(values).size).toBe(values.length)
  })

  it("follows the test's Test Data column, so a flag turned off by hand counts", async () => {
    hoisted.boundColumns = new Map([['teamName', { freshPerRun: false, type: 'string' }]])
    await runGeneratorPhase(makeCtx(), [teamTest()], 'variant-1', makeCheckpoint())
    expect(hoisted.userPromptInputs[0]!.testCase.plannedDataFields![0]!.exploreValue).toBeUndefined()
  })
})
