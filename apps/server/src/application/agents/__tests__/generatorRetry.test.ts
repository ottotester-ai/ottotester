/**
 * Generator silent-done retry.
 *
 * The generator agent occasionally calls `done` after only navigating /
 * snapshotting / generating locators, never actually driving the test
 * via `browser_*` calls. The recording session has nothing to dump,
 * so no spec file is written even though the agent reports success.
 *
 * These tests cover the in-run retry shape:
 *   1. Success on attempt 3 — file picked up, scriptsGenerated counts it.
 *   2. All 3 attempts fail — TestCase is marked blocked, generationFailed
 *      contains the row, scriptsGenerated stays at 0.
 *
 * The generator pulls in real Mongoose models, hints, MCP clients —
 * everything heavy is mocked so this stays a unit test. The contract
 * being verified is the orchestration around AgentRunner.run(), not
 * the runner itself.
 */
import { noRunUser } from '../../../infrastructure/playwright/__tests__/_runUser.js'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'

// ── Mocks ──────────────────────────────────────────────────────────────

// AgentRunner — the system-under-test in this file is the loop around
// generator.run(). We control its outcome per-attempt via the queue.
// Hoisted so the vi.mock factory (which itself hoists) can see them.
const hoisted = vi.hoisted(() => {
  return {
    runQueue: [] as Array<() => Promise<{ success: boolean; message: string | null; iterations: number; stopReason: string }>>,
    runCallCount: { value: 0 },
    markBlockedSpy: vi.fn(async () => {}),
    syncDeletedSpy: vi.fn(async (_variantId: string, _ids: string[]) => [] as string[]),
    // Normalized roles the sign-in-setup preflight should treat as
    // having NO sign-in fixture. Empty by default so the preflight never
    // blocks in the pre-existing cases.
    missingSignInRoles: [] as string[],
    // MCP catalog the mocked client should expose to the generator.
    // Tests rewrite this to drive the catalog-trim allowlist path.
    mcpToolsToReturn: [] as Array<{ type: 'function'; function: { name: string; description: string; parameters: object } }>,
    // Captures the array passed to excludeTools so tests can assert
    // exactly which tools the generator filtered out.
    excludeToolsSpy: vi.fn((_names: string[]) => {}),
    // The mid-run hint extraction, so a test can see whether it ran.
    extractFromFailuresSpy: vi.fn(async (_failures: unknown[], _ctx: unknown) => ({ candidates: [] })),
    // Prompt-builder spies — see the project-name wiring describe
    // block at the bottom of this file for why they're hoisted.
    buildGeneratorSystemPromptSpy: vi.fn((_ctx: unknown, _projectName: string) => 'sys'),
    buildGeneratorUserPromptSpy: vi.fn((_ctx: {
      projectName: string
      testCase?: {
        availableFixtures?: Array<{
          id: string
          file: string
          role: string
          name: string
        }>
      }
    }) => 'user'),
    // Rows returned by `testCaseRepo.findByPlan(...)` for the
    // variant-level fixture-menu query. Tests set this
    // per-case to simulate the variant's scripted test cases. Only rows
    // with type='fixture' + role + file land in availableFixtures.
    testCaseFindByPlanResult: [] as Array<{
      _id: string
      type?: string
      file?: string
      role?: string
      name: string
    }>,
    // Plan the generator finds via `planRepo.find(appId, variantId)`.
    // Set per-test when the case under test exercises the menu path.
    planFindResult: null as null | { _id: string },
    // Typecheck gate: per-attempt `typeCheckSpec` outcomes. Each
    // call shifts the next entry; an empty queue defaults to a clean
    // pass so tests that don't exercise the gate stay unchanged.
    typeCheckQueue: [] as Array<{ ok: boolean; diagnostics: Array<{ line: number; column: number; code: string; message: string }> }>,
    typeCheckSpy: vi.fn(),
    // Post-write contract gate: per-call `evaluateSpecContract`
    // outcomes. Each call shifts the next entry; when the queue empties it
    // falls back to `contractDefault` (an accepting verdict by default, so
    // tests that don't exercise the gate keep their shape). A test drives
    // a violation→retry→accept sequence by queuing one violation, or a
    // persistent violation by setting `contractDefault`.
    contractQueue: [] as Array<{ ok: boolean; error?: string }>,
    contractDefault: { ok: true } as { ok: boolean; error?: string },
    contractSpy: vi.fn(),
    /** When true, the contract gate is the real `evaluateSpecContract`. */
    realContract: { value: false },
    /** Every text a runner was told to keep out of its logs, in order. */
    doNotLogged: [] as string[],
    // Records calls to the deterministic planned-value swap so a
    // wiring test can assert it runs, with the test's plannedDataFields,
    // BEFORE the contract gate.
    parameterizeSpy: vi.fn(),
    /** The context each `applySourceRewrites` call received. */
    rewriteCtxSpy: vi.fn(),
    /** When true, the rewrite stub reports one first-goto fix. */
    rewriteChanged: { value: false },
    /** When true, the rewrite stub runs the real `applySourceRewrites`. */
    realRewrites: { value: false },
    // Every userMessage passed to AgentRunner.run(), in order — lets
    // tests assert the corrective addendum reaches the retry prompt.
    promptLog: [] as string[],
    /** The options each AgentRunner was built with, in order. */
    runnerOpts: [] as Array<{ maxIterations?: number; additionalToolHandler?: (name: string, args: unknown) => Promise<string> }>,
    /** What each `add_test_data_field` call was handled with. */
    addFieldSpy: vi.fn(),
    /** What each run was told to keep out of its log file, in order. */
    unloggedLog: [] as Array<string | undefined>,
    /** Where the team's code is read from, and what it answers. */
    openSuites: vi.fn(),
    teamCodeOf: vi.fn(),
    /** How many runs had started each time the server made a script file
     * for the browser tool (`prepareSpecForTestCode`). */
    specPreparedAfterRuns: [] as number[],
  }
})

// The real helper, watched: a refused script's file must be made again
// before the next try, or a fenced browser tool can't write it.
vi.mock('@server/infrastructure/playwright/testUser.js', async () => {
  const actual = await vi.importActual<typeof import('@server/infrastructure/playwright/testUser.js')>('@server/infrastructure/playwright/testUser.js')
  return {
    ...actual,
    prepareSpecForTestCode: (...args: Parameters<typeof actual.prepareSpecForTestCode>) => {
      hoisted.specPreparedAfterRuns.push(hoisted.runCallCount.value)
      return actual.prepareSpecForTestCode(...args)
    },
  }
})

vi.mock('@server/application/agents/agentRunner.js', async () => {
  // The real error, so a run stopped on a slow browser action reads as it
  // does in production.
  const actual = await vi.importActual<typeof import('@server/application/agents/agentRunner.js')>('@server/application/agents/agentRunner.js')
  return {
    BrowserStepTooSlowError: actual.BrowserStepTooSlowError,
    AgentRunner: class {
      constructor(opts: { maxIterations?: number }) { hoisted.runnerOpts.push(opts) }
      charsBeside() { return 1_000 }
      doNotLog(text: string) { hoisted.doNotLogged.push(text) }
      hide(text: string) { return text }
      diagnose() {}
      async run(userMessage: string, opts: { unlogged?: string } = {}) {
        hoisted.promptLog.push(userMessage)
        hoisted.unloggedLog.push(opts.unlogged)
        hoisted.runCallCount.value++
        const next = hoisted.runQueue.shift()
        if (!next) throw new Error('runQueue empty — test misconfigured')
        return next()
      }
    },
  }
})

// Playwright MCP — startup is async and external; stub it. The mock
// is wired to hoisted state so individual tests can control the
// catalog the client exposes (`mcpToolsToReturn`) and assert on the
// names passed to `excludeTools` (`excludeToolsSpy`).
// What setting a test up before exploring it (ADR 0041) reads: each
// browser tool session started, with its options, the setup call's
// answer, the run's chains, and the values read for a setup's pass.
const setupStubs = vi.hoisted(() => ({
  sessions: [] as Array<{ env?: Record<string, string> }>,
  callTool: vi.fn(async (_name: string, _args: unknown, _opts?: unknown) => ({ isError: false, content: '### Paused at end of test. ready for interaction' })),
  chain: { providers: [] as unknown[], dependents: [] as unknown[] },
  /** Reading the chains fails, as when the database is unreachable. */
  chainFails: false,
  resolve: vi.fn(async (_runId: string, _testCaseId: string, _pass: string, _copy?: string) => ({ kind: 'ok' as const, values: {} as Record<string, string> })),
  order: [] as string[],
}))

vi.mock('@server/infrastructure/playwright/index.js', async () => ({
  // The real formatter, so a setup names the project the config writes.
  browserGroupProjectName: (await import('@server/infrastructure/playwright/configGenerator.js')).browserGroupProjectName,
  PlaywrightMcpClient: {
    create: vi.fn(async (opts: { env?: Record<string, string> }) => {
      setupStubs.sessions.push(opts)
      return {
        close: vi.fn(async () => {}),
        getSdkToolSchemas: vi.fn(() => hoisted.mcpToolsToReturn),
        excludeTools: hoisted.excludeToolsSpy,
        callTool: setupStubs.callTool,
        // The run's limit per browser action, as the client reports it.
        stepTimeoutMs: 120_000,
      }
    }),
  },
  // The generator reads this map at the prompt-
  // builder call site to thread the project name through. The factory
  // replaces all exports of the mocked module, so any export the
  // generator imports must be re-stubbed here.
  BROWSER_TO_PROJECT_NAME: { chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit' },
  loadFailureGrounding: vi.fn(async () => undefined),
  // Typecheck gate. Routed through `typeCheckSpy` so tests can
  // assert how many times the gate ran, and through `typeCheckQueue`
  // so per-attempt outcomes are controllable. An empty queue defaults
  // to a clean pass — the existing silent-done / salvage tests don't
  // exercise the gate and must keep their shape.
  typeCheckSpec: (...args: unknown[]) => {
    hoisted.typeCheckSpy(...args)
    const next = hoisted.typeCheckQueue.shift()
    return Promise.resolve(next ?? { ok: true, diagnostics: [] })
  },
  formatTypeCheckDiagnostics: (
    specRel: string,
    diagnostics: Array<{ line: number; column: number; code: string; message: string }>,
  ) => diagnostics.map(d => `${specRel}:${d.line}:${d.column} ${d.code} ${d.message}`).join('\n'),
}))

// MCP tool registry — return empty arrays so the agent runner builds
// without trying to load real tool schemas.
vi.mock('@server/application/mcp/tools/index.js', async () => ({
  // The real stop tool, so a report reaches the generator as it does in a run.
  ...(await vi.importActual<Record<string, unknown>>('@server/application/mcp/tools/reportAppUnavailable.js')),
  FILL_FROM_TEST_DATA_TOOL: 'fill_from_test_data',
  getFillFromTestDataTool: () => ({ type: 'function' as const, function: { name: 'fill_from_test_data', description: '', parameters: { type: 'object' } } }),
  handleFillFromTestData: async () => '{}',
  getGeneratorDoneTool: () => ({ type: 'function' as const, function: { name: 'done', description: '', parameters: { type: 'object' } } }),
  getUpdatePlanTool: () => ({ type: 'function' as const, function: { name: 'update_plan', description: '', parameters: { type: 'object' } } }),
  // Stub `safeParse` to a pass-through: anything the generator's
  // `update_plan` handler gets called with is treated as a valid plan.
  // This file's tests don't exercise plan capture directly, but
  // pass-through is the correct default — stubbing to always-fail
  // would silently mask plan-capture regressions in cross-cutting
  // tests that happen to dispatch an `update_plan` call.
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
  handleAddTestDataField: (given: unknown) => {
    hoisted.addFieldSpy(given)
    return 'added'
  },
  ADD_TEST_DATA_FIELD_TOOL: 'add_test_data_field',
}))

// testCases — the generator queries TestCase state. Stub to the
// minimum shape the loop reads.
vi.mock('@server/domain/testCases/index.js', () => ({
  // The block reason for a test cut off by a deleted prerequisite test;
  // its wording is pinned with the repository.
  prerequisiteDeletedReason: (notes: Array<{ name: string; stateId: string }>) => `needs deleted ${notes.map(n => `"${n.name}" (${n.stateId})`).join(', ')}`,
  testCaseRepo: {
    getPlannedCasesAwaitingScript: async () => [],
    // Saved prerequisite tests, read to add their files to the setup check.
    findProvidersForVariant: async () => [],
    removePlannedDataFields: provisioned.removed,
    markBlocked: hoisted.markBlockedSpy,
    syncDeletedPrerequisiteBlocks: hoisted.syncDeletedSpy,
    // The repository's one lookup, answered by the real chain rule over the
    // plan's rows.
    findDeletedPrerequisitesFor: async (_variantId: string, ids: string[]) => {
      const g = await import('@server/domain/testCases/stateFixtureGraph.js')
      const all = hoisted.testCaseFindByPlanResult as Array<{ _id: string; dependencies?: string[] }>
      const rows = await g.readChainRows(ids, next => Promise.resolve(all.filter(r => next.includes(r._id))))
      return new Map(ids.map(id => [id, g.deletedPrerequisitesIn(id, rows)] as const).filter(([, notes]) => notes.length > 0))
    },
    // Variant-level fixture-menu query. The generator
    // calls this once per phase to populate `availableFixtures` for
    // every authenticated regular test. Returns whatever the test
    // wired into `testCaseFindByPlanResult`.
    findByPlan: async (_planId: string, _opts?: unknown) =>
      hoisted.testCaseFindByPlanResult,
    // The sign-in-setup preflight resolves each role-tagged
    // test's role through the same variant-scoped lookup the planner's
    // join uses. Default: a sign-in fixture EXISTS for every role, so
    // the preflight is a no-op and these tests keep exercising what they
    // were written for. Its own suite covers the missing-setup path.
    findFixturePlanByRole: async (_variantId: string, role: string) =>
      hoisted.missingSignInRoles.includes(role) ? null : { _id: `fixture-${role}`, role },
    // The pass re-links tests whose sign-in step was deleted and looks up
    // the setup steps they link to. Nothing to re-link here; a lookup by id
    // finds the same rows the plan holds.
    relinkSignInDependencies: async () => [],
    findByIds: async (ids: string[]) =>
      (hoisted.testCaseFindByPlanResult as Array<{ _id: string }>).filter(r => ids.includes(r._id)),
    // The run's chains, read for the run groups a setup runs under, and
    // the test providing a label, read to name it in the instructions.
    findProvidersWithDependents: async () => {
      if (setupStubs.chainFails) throw new Error('chains unreadable')
      return setupStubs.chain
    },
    findProviderByStateId: async () => setupStubs.chain.providers[0] ?? null,
  },
}))
vi.mock('@server/application/runs/runtimeDataResolver.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveFromValuesForPass: setupStubs.resolve,
  // No Test Data yet for any test written here.
  findBoundValues: async () => null,
}))
vi.mock('@server/application/fixtures/service.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  // No sign-in steps for a setup to check for a lockout.
  getFixturePlans: async () => [],
}))

// testPlans — the generator looks up the plan via TestPlanRepository,
// both for orphan-retry and for the fixture-menu query.
vi.mock('@server/domain/testPlans/index.js', () => ({
  TestPlanRepository: class {
    async find() { return hoisted.planFindResult }
  },
}))

vi.mock('@server/application/scriptProcessing/index.js', async () => {
  const realGotoUrls = await vi.importActual<typeof import('@server/application/scriptProcessing/sanitizeGotoUrls.js')>(
    '@server/application/scriptProcessing/sanitizeGotoUrls.js',
  )
  const realRewrites = await vi.importActual<typeof import('@server/application/scriptProcessing/applySourceRewrites.js')>(
    '@server/application/scriptProcessing/applySourceRewrites.js',
  )
  const realValidation = await vi.importActual<typeof import('@server/application/scriptProcessing/validation.js')>(
    '@server/application/scriptProcessing/validation.js',
  )
  const realTypedValues = await vi.importActual<typeof import('@server/application/scriptProcessing/parameterizeTypedValues.js')>(
    '@server/application/scriptProcessing/parameterizeTypedValues.js',
  )
  const realKeptChecks = await vi.importActual<typeof import('@server/application/scriptProcessing/keptChecks.js')>(
    '@server/application/scriptProcessing/keptChecks.js',
  )
  const realOutputChecks = await vi.importActual<typeof import('@server/application/scriptProcessing/outputChecks.js')>(
    '@server/application/scriptProcessing/outputChecks.js',
  )
  return {
  // The one way a refusal is worded: pure, so the real one.
  fixProblemsMessage: realOutputChecks.fixProblemsMessage,
  // A test's context for the script checks: pure, so the real one.
  scriptCheckContextOf: realOutputChecks.scriptCheckContextOf,
  // What a test made from a team's own keeps: pure, so the real ones.
  keptTestOfSaved: realKeptChecks.keptTestOfSaved,
  checkStepsOf: realKeptChecks.checkStepsOf,
  checksMadeSometimes: realKeptChecks.checksMadeSometimes,
  // The step a run log line names: pure, so the real one.
  proposedStepOf: realKeptChecks.proposedStepOf,
  // The check for values outside the plan and Test Data, and the saved
  // fields a script reads: pure, so the real ones.
  findValuesOutsideTestData: realValidation.findValuesOutsideTestData,
  addedFieldsReadBy: realTypedValues.addedFieldsReadBy,
  // The generator reads the post-write contract verdict
  // (coverage + the unified data-contract) through a single
  // `evaluateSpecContract` helper. Controllable per-call via
  // `contractQueue` (falling back to `contractDefault`, an accepting
  // verdict) so the contract-gate tests can drive a violation→retry→accept
  // sequence without touching the existing retry-shape tests, whose stub
  // specs are always accepted.
  evaluateSpecContract: (...args: unknown[]) => {
    hoisted.contractSpy(...args)
    if (hoisted.realContract.value) return realValidation.evaluateSpecContract(...(args as Parameters<typeof realValidation.evaluateSpecContract>))
    return hoisted.contractQueue.shift() ?? hoisted.contractDefault
  },
  // The precondition itself is exercised in stepStructure.test.ts and
  // generatorAssertionCap.test.ts — for the silent-done-retry tests we
  // just need stub implementations that don't reject so the existing
  // assertions on retry shape stay clean.
  analyzeStepStructure: () => ({
    totalSteps: 1,
    totalExpects: 1,
    ratio: 1,
    missingTestStep: false,
  }),
  resolveAssertionRatioMax: () => 1.5,
  // Post-process step that inserts the
  // `import { claimRow } from '...'` line. No-op for these tests (no
  // bound fields, no claimRow calls); the mock returns input unchanged.
  ensureHelperImports: (code: string) => code,
  // Deterministic planned-value swap. Records the call (for the
  // wiring test) and returns `null` ("nothing swapped"), so the generator
  // writes nothing extra and the existing retry-shape assertions stay
  // clean. The real swap behavior is unit-tested in
  // parameterizePlannedValues.test.ts.
  parameterizePlannedValues: (...args: unknown[]) => {
    hoisted.parameterizeSpy(...args)
    return null
  },
  // The generator runs its source rewrites through this one
  // helper instead of calling the two transforms directly. The mock
  // mirrors the real helper's order (import pass, then the planned-value
  // swap) so the wiring assertions below still see the swap called with
  // this test's planned fields, in the same before-the-contract-gate
  // order. Returns the pinned result shape; `changed: false` so the stub
  // specs write nothing extra and the retry-shape tests stay clean.
  applySourceRewrites: (source: string, ctx: { file: string; plannedDataFields?: unknown }) => {
    hoisted.parameterizeSpy(source, ctx.plannedDataFields)
    hoisted.rewriteCtxSpy(ctx)
    if (hoisted.realRewrites.value) {
      return realRewrites.applySourceRewrites(source, ctx as Parameters<typeof realRewrites.applySourceRewrites>[1])
    }
    return hoisted.rewriteChanged.value
      ? { code: source, changed: true, stats: { firstGoto: 1 }, addedDataFields: [] }
      : { code: source, changed: false, stats: {}, addedDataFields: [] }
  },
  // Input-derivation classifier. Returns empty for
  // these tests (no input data flowing through the mocks); the
  // generator phase's captureGenerationContext step then no-ops.
  deriveAssertionInputContext: () => [],
  // Plan-URL readers: pure, so the real ones, which lets the wiring test
  // below see the start URL the generator derives from the steps.
  extractUrlsFromSteps: realGotoUrls.extractUrlsFromSteps,
  planStartUrl: realGotoUrls.planStartUrl,
  }
})

vi.mock('@server/domain/testScripts/provenanceHeader.js', () => ({
  ensureProvenanceHeader: (code: string) => code,
}))

vi.mock('@server/domain/credentials/index.js', () => ({
  getCredentials: async () => [],
}))

// A setup step with a role is matched against the built-in sign-in helpers
// first. None match here, so the step is generated like any other.
vi.mock('@server/application/fixtures/librarySelector.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/application/fixtures/librarySelector.js')>()),
  listCatalogForMatch: async () => [],
}))

vi.mock('@server/domain/hints/index.js', () => ({
  upsertHints: async () => ({ inserted: 0, reinforced: 0, superseded: 0, gracedOut: 0, evicted: 0, validationRejected: 0, semanticDropped: 0 }),
  extractFromFailures: (failures: unknown[], ctx: unknown) => hoisted.extractFromFailuresSpy(failures, ctx),
}))

vi.mock('@server/domain/hints/formatter.js', () => ({
  formatHintForLog: () => '',
}))

vi.mock('@server/domain/hints/hintRepository.js', () => ({
  findActiveForVariant: async () => [],
}))

// TestScript repo — generator queries it to skip already-scripted cases
// + load verified-reference examples. Both stubs return empty.
// The saved prerequisite tests a pass needs are put in the run folder
// before the setup check (ADR 0041). Recorded so a test can see the call.
const prereqWrites = vi.hoisted(() => ({
  calls: [] as unknown[][],
  /** Saved scripts the real prerequisite walk finds, by test. */
  savedScripts: [] as Array<{ _id: string; testCaseId: string; name: string; scriptCode: string }>,
}))
vi.mock('@server/application/pipeline/runArtifacts.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/application/pipeline/runArtifacts.js')>()
  return {
    ...actual,
    // The real walk and writer, with each call recorded.
    writePrerequisiteScripts: async (...args: Parameters<typeof actual.writePrerequisiteScripts>) => {
      prereqWrites.calls.push(args)
      return actual.writePrerequisiteScripts(...args)
    },
  }
})
vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  findExistingForVariantLean: async () => [],
  findVerifiedExamples: async () => [],
  // The prerequisite walk reads saved scripts, and the writer saves a
  // script back when it fixes the header.
  findByTestCaseIds: async (ids: string[]) => prereqWrites.savedScripts.filter(sc => ids.includes(sc.testCaseId)),
  findByTestCaseId: async (id: string) => ({ _id: `script-of-${id}`, testCaseId: id }),
  setScriptCode: async () => undefined,
}))

/** What each written test's Test Data was provisioned with, and the fields
 * taken off its plan. */
const provisioned = vi.hoisted(() => ({
  spy: vi.fn(async (_input: Record<string, unknown>) => ({ kind: 'no-changes' })),
  removed: vi.fn(async (_id: string, fields: Array<{ key: string }>) => fields.map(f => f.key)),
}))
vi.mock('@server/application/agents/testDataAutoCreate.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  autoCreateOrDiffTestData: provisioned.spy,
}))

// Observability mocks: production code now
// reaches span helpers through `getProvider().startAgentSpan(...)`
// etc. Mock returns a partial ObservabilityProvider with just the
// methods the generator actually touches; stub span only needs the
// methods the implementation touches; stub ctx is a no-op object
// that `otelContext.with(ctx, cb)` treats as opaque data before
// invoking cb.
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

vi.mock('@server/application/budgets/index.js', async () => ({
  resolveGeneratorBudget: async () => 50,
  outOfStepsSentence: (await vi.importActual<typeof import('@server/application/budgets/outOfSteps.js')>('@server/application/budgets/outOfSteps.js')).outOfStepsSentence,
}))

// Prompts — short stubs so we don't pull the real builders. Routed
// through hoisted spies so the project-name wiring test can assert
// what arguments the generator-phase call site passes through.
vi.mock('@server/application/candidateProposer/savedSuites.js', () => ({ openSavedSuites: hoisted.openSuites }))
vi.mock('@server/application/agents/prompts/generator.js', () => ({
  teamCodeBlock: ({ text }: { text: string }) => `<${text}>`,
  buildGeneratorSystemPrompt: hoisted.buildGeneratorSystemPromptSpy,
  buildGeneratorUserPrompt: hoisted.buildGeneratorUserPromptSpy,
  buildTestPlanJson: () => '{}',
}))

// ── Imports ────────────────────────────────────────────────────────────

import { spendingRefusal } from '@server/application/entitlement/refusal.js'
import { runGeneratorPhase, SETUP_PAGE_REFUSAL, SETUP_FAILED_REASON, REPAIR_SETUP_PAGE_REFUSAL, REPAIR_NOT_WRITTEN, generatorOutOfStepsReason } from '@server/application/agents/generator.js'
import { readRunChains } from '@server/application/pipeline/runArtifacts.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'
import type { AgentContext } from '@server/application/agents/types.js'
import { TokenTracker } from '@server/application/agents/tokenTracker.js'
import type { CheckpointService } from '@server/application/checkpoint/index.js'
import { HintRuntimeTracker } from '@server/domain/hints/runtimeTracker.js'
import { loadFailureGrounding } from '@server/infrastructure/playwright/index.js'

// ── Helpers ────────────────────────────────────────────────────────────

let runDir: string

beforeEach(() => {
  hoisted.runQueue.length = 0
  hoisted.runCallCount.value = 0
  hoisted.specPreparedAfterRuns.length = 0
  hoisted.markBlockedSpy.mockClear()
  hoisted.syncDeletedSpy.mockClear()
  hoisted.mcpToolsToReturn = []
  hoisted.excludeToolsSpy.mockClear()
  hoisted.buildGeneratorSystemPromptSpy.mockClear()
  hoisted.buildGeneratorUserPromptSpy.mockClear()
  hoisted.testCaseFindByPlanResult = []
  hoisted.planFindResult = null
  hoisted.typeCheckQueue.length = 0
  hoisted.typeCheckSpy.mockClear()
  hoisted.contractQueue.length = 0
  hoisted.contractDefault = { ok: true }
  hoisted.contractSpy.mockClear()
  hoisted.realContract.value = false
  hoisted.doNotLogged.length = 0
  hoisted.parameterizeSpy.mockClear()
  hoisted.rewriteCtxSpy.mockClear()
  hoisted.rewriteChanged.value = false
  hoisted.realRewrites.value = false
  hoisted.unloggedLog.length = 0
  hoisted.teamCodeOf.mockReset().mockResolvedValue(undefined)
  hoisted.openSuites.mockReset().mockReturnValue(hoisted.teamCodeOf)
  hoisted.promptLog.length = 0
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gen-retry-'))
})

afterEach(() => {
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
})

function makeTestCase(): TestCaseRow {
  return {
    _id: 'tc-1',
    workspaceId: 'ws-1',
    planId: 'plan-1',
    applicationId: 'app-1',
    variantId: 'variant-1',
    name: 'Sort and paginate trademark search results',
    description: '',
    workflow: '',
    intent: 'happy-path',
    categories: [],
    priority: 'P1',
    status: 'planned',
    mcpSteps: [
      { perform: 'open the search page', expect: [] },
      { perform: 'click sort', expect: [] },
    ],
    file: 'tests/sort-and-paginate.spec.ts',
    snapshots: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  }
}

function makeCtx(overrides?: {
  browserType?: 'chromium' | 'firefox' | 'webkit'
  authEnv?: Record<string, string>
}): AgentContext {
  return {
    runId: 'run-1',
    runDir,
    runUser: noRunUser,
    workspaceId: 'ws-1',
    orgId: 'org-1',
    request: {
      applicationId: 'app-1',
      variant: { id: 'variant-1', baseUrl: 'https://example.test' },
    } as any,
    browserConfig: { type: overrides?.browserType ?? 'chromium', headless: true, timeout: 30000 } as any,
    progress: { runId: 'run-1', status: 'running', progress: 0, results: [], logs: [] } as any,
    tokenTracker: new TokenTracker(),
    isCancelled: () => false,
    onProgress: () => {},
    log: () => {},
    applicationName: 'Test App',
    // Real HintRuntimeTracker — cheap, pure-state, no external deps.
    // Smaller mock surface than the dissolved HintsManager required.
    hintTracker: new HintRuntimeTracker(),
    // AgentContext carries the AUTH_* env map the
    // orchestrator composes at run start. Default to empty so tests
    // that don't exercise auth-related preflight paths pass through
    // unchanged. Tests that DO exercise role-based preflight wire up
    // a per-case authEnv via the overrides param.
    authEnv: overrides?.authEnv ?? {},
  }
}

function makeCheckpoint(): CheckpointService {
  return {
    checkpoint: vi.fn(async () => {}),
  } as unknown as CheckpointService
}

function queueRun(opts: {
  writeFileForTestCase?: TestCaseRow
  /** Override the runner's return value. Defaults to a clean done.
   * Tests can pass `{ success: false, stopReason: 'max_iterations' }`
   * to simulate the runner exhausting iteration budget (this
   * exercises the salvage path when a spec was written
   * before the cap fired). */
  result?: { success: boolean; message?: string | null; iterations?: number; stopReason?: string; failure?: string; error?: string }
  /** The spec's code, when the case needs more than a bare goto. */
  code?: string
}) {
  hoisted.runQueue.push(async () => {
    if (opts.writeFileForTestCase) {
      const filePath = path.join(runDir, opts.writeFileForTestCase.file!)
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.writeFileSync(filePath, opts.code ?? "import { test, expect } from '@playwright/test'\ntest('x', async ({ page }) => { await page.goto('/') })\n")
    }
    const base = { success: true, message: '{}', iterations: 1, stopReason: 'done_called' }
    return { ...base, ...(opts.result ?? {}) }
  })
}

// ── Tests ──────────────────────────────────────────────────────────────

describe('runGeneratorPhase — what it wrote', () => {
  it('returns each written test with the spec file it was saved with, for the results manifest', async () => {
    const tc: TestCaseRow = { ...makeTestCase(), file: 'tests/loans/sort-and-paginate.spec.ts' }
    queueRun({ writeFileForTestCase: tc })
    const result = await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())
    expect(result.writtenTestCaseIds).toEqual(['tc-1'])
    expect(result.writtenFileByTestCaseId).toEqual({ 'tc-1': 'tests/loans/sort-and-paginate.spec.ts' })
  })
})

describe('runGeneratorPhase — planned-value parameterization', () => {
  it('runs the deterministic swap with the test\'s plannedDataFields BEFORE the contract gate', async () => {
    const tc: TestCaseRow = {
      ...makeTestCase(),
      plannedDataFields: [{ key: 'userRole', value: 'ESS', source: 'fill' }],
    }
    // One attempt writes a spec; the (stubbed) contract gate accepts it.
    queueRun({ writeFileForTestCase: tc })

    const result = await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    expect(result.scriptsGenerated).toBe(1)
    // The swap ran once, receiving the emitted spec source + this test's
    // planned fields (so it can rewrite a hardcoded planned value).
    expect(hoisted.parameterizeSpy).toHaveBeenCalledTimes(1)
    const plannedArg = hoisted.parameterizeSpy.mock.calls[0]![1]
    expect(plannedArg).toEqual([{ key: 'userRole', value: 'ESS', source: 'fill' }])
    // And it ran BEFORE the contract gate for this spec — the seam that
    // lets a fixable hardcode be corrected on this attempt rather than
    // burning the retry budget.
    expect(hoisted.parameterizeSpy.mock.invocationCallOrder[0]!).toBeLessThan(
      hoisted.contractSpy.mock.invocationCallOrder[0]!,
    )
  })
})

describe("runGeneratorPhase — a test made from a team's own", () => {
  type Kept = { test: { signsIn: boolean; checks: Array<{ words: string; code?: string }> }; runsSignedIn: (code: string) => boolean }
  const keptGiven = async (row: Partial<TestCaseRow>): Promise<Kept | undefined> => {
    const tc: TestCaseRow = { ...makeTestCase(), mcpSteps: [{ perform: 'a', expect: [{ kind: 'freeform', text: 'The box is checked' }] }], ...row }
    queueRun({ writeFileForTestCase: tc })
    await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())
    const given = hoisted.contractSpy.mock.calls.map(call => (call[1] as { kept?: Kept }).kept)
    // The retry's check and the one that decides what is kept are the same.
    expect(given).toHaveLength(2)
    expect(given[1]?.test).toBe(given[0]?.test)
    return given[0]
  }

  it('has its script checked against what it keeps, on both checks', async () => {
    const kept = await keptGiven({ keepsAllChecks: true, sourceChecks: [{ words: 'The box is checked', code: "expect(page).toHaveURL('https://example.test/a')" }] })
    expect(kept!.test).toMatchObject({ signsIn: false, checks: [{ words: 'The box is checked', code: "await expect(page).toHaveURL(appUrl('/a'))" }] })
    expect(["test.use({ storageState: '.auth/a.json' })", ''].map(kept!.runsSignedIn)).toEqual([true, false])
  })

  it('and no other test does', async () => {
    expect(await keptGiven({})).toBeUndefined()
  })

  it('may add a field, but not for a value it only checks', async () => {
    for (const keepsAllChecks of [true, undefined]) {
      const tc: TestCaseRow = { ...makeTestCase(), ...(keepsAllChecks ? { keepsAllChecks } : {}) }
      queueRun({ writeFileForTestCase: tc })
      await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())
      await hoisted.runnerOpts.at(-1)!.additionalToolHandler!('add_test_data_field', {})
      expect(hoisted.addFieldSpy.mock.lastCall![0]).toMatchObject({ keepsAllChecks: keepsAllChecks === true })
    }
  })
})

describe("runGeneratorPhase — the team's own code", () => {
  const kept = (over: Partial<TestCaseRow> = {}): TestCaseRow => ({
    ...makeTestCase(), keepsAllChecks: true,
    mcpSteps: [{ perform: 'a', expect: [{ kind: 'freeform', text: 'The box is checked' }, { kind: 'freeform', text: 'Two show' }] }], ...over,
  })
  const CODE = "getByRole('row', { name: 'Pat Kim' }) has Budget < 10"
  const shown = () => hoisted.buildGeneratorUserPromptSpy.mock.calls.map(call => (call[0] as { testCase: { teamCode?: string } }).testCase.teamCode)
  const written = (...steps: string[]) => `import { test, expect } from '@playwright/test'\ntest('T', async ({ page }) => {\n${steps.join('\n')}\n})\n`
  const step = (title: string, body: string) => `  await test.step('${title}', async () => {\n    ${body}\n  })`
  const box = "await expect(page.locator('#box')).toBeChecked()"
  const write = async (...tests: Array<[TestCaseRow, string?]>) => {
    for (const [tc, code] of tests) queueRun({ writeFileForTestCase: tc, ...(code !== undefined ? { code } : {}) })
    const logs: string[] = []
    const ctx = makeCtx()
    ctx.log = (level, msg) => { logs.push(`${level}: ${msg}`) }
    await runGeneratorPhase(ctx, tests.map(([tc]) => tc), 'variant-1', makeCheckpoint())
    return logs
  }
  const counted = (logs: string[]) => logs.slice(Math.max(0, logs.findIndex(l => l.includes('put under a condition')))).filter(l => l.includes('put under a condition') || l.startsWith('warn: write · done · test: '))

  it('is in the prompt of every attempt, read once, with room for what is sent beside it, and kept out of the log file', async () => {
    hoisted.teamCodeOf.mockResolvedValue({ text: CODE, leftOut: [] })
    const tc = kept()
    hoisted.contractQueue.push({ ok: false, error: 'checks: no step is titled "A"' })
    queueRun({ writeFileForTestCase: tc })
    await write([tc])

    expect(hoisted.promptLog).toHaveLength(2)
    expect(hoisted.openSuites).toHaveBeenCalledTimes(1)
    expect(hoisted.openSuites.mock.calls[0]![0]).toMatchObject({ agent: 'generator', model: expect.any(String) })
    expect(hoisted.teamCodeOf).toHaveBeenCalledTimes(1)
    expect(hoisted.teamCodeOf.mock.calls[0]![0]).toBe(tc)
    // The runner's, and the prompt without the code.
    expect(hoisted.teamCodeOf.mock.calls[0]![1]).toBe(1_000 + 'user'.length)
    expect(shown()).toEqual([undefined, `<${CODE}>`, `<${CODE}>`])
    expect(hoisted.unloggedLog).toEqual([`<${CODE}>`, `<${CODE}>`])
  })

  it('is not asked for again where there is none, and the test is written as before', async () => {
    hoisted.teamCodeOf.mockResolvedValue(undefined)
    const tc = kept()
    hoisted.contractQueue.push({ ok: false, error: 'checks: no step is titled "A"' })
    queueRun({ writeFileForTestCase: tc })
    await write([tc])
    expect(hoisted.teamCodeOf).toHaveBeenCalledTimes(1)
    expect(shown()).toEqual([undefined, undefined, undefined])
    expect(hoisted.unloggedLog).toEqual([undefined, undefined])
  })

  it("isn't read for a test that isn't made from a team's own", async () => {
    const logs = await write([makeTestCase()])
    expect(hoisted.teamCodeOf).not.toHaveBeenCalled()
    expect(shown()).toEqual([undefined])
    expect(counted(logs)).toEqual([])
  })

  it("has the writer look for a name in it without being told that the name isn't in the plan", async () => {
    const byName = written("  await page.goto('/')", "  const data = await readData('tc-1')", "  await page.getByRole('row', { name: 'Pat Kim' }).click()")
    hoisted.teamCodeOf.mockResolvedValue({ text: CODE, leftOut: [] })
    await write([kept(), byName])
    expect(hoisted.runCallCount.value).toBe(1)
    hoisted.teamCodeOf.mockResolvedValue(undefined)
    hoisted.runCallCount.value = 0
    queueRun({ writeFileForTestCase: kept(), code: byName })
    await write([kept(), byName])
    expect(hoisted.runCallCount.value).toBe(2)
  })

  it('is followed, at the end, by how many of their checks the scripts put under a condition, each by test and title', async () => {
    const plain = written(step('The box is checked', box), step('Two show', "await expect(page.locator('p')).toHaveCount(2)"))
    const under = written(step('The box is checked', `if (await page.locator('#a').isVisible()) ${box}`), step('Two show', "await expect(page.locator('p')).toHaveCount(2)"))
    const other = written(step('The box is checked', box), step('Two show', "for (const p of await page.locator('p').all()) await expect(p).toBeVisible()"))
    expect(counted(await write([kept(), plain]))).toEqual(["info: write · done · your own tests' checks put under a condition their code doesn't have: 0 of 2, in 0 of 1 tests"])
    expect(counted(await write(
      [kept({ _id: 'tc-1', name: 'First', file: 'tests/first.spec.ts' }), under],
      [kept({ _id: 'tc-2', name: 'Second', file: 'tests/second.spec.ts' }), plain],
      [kept({ _id: 'tc-3', name: 'Third', file: 'tests/third.spec.ts' }), other],
    ))).toEqual([
      "warn: write · done · your own tests' checks put under a condition their code doesn't have: 2 of 6, in 2 of 3 tests",
      `warn: write · done · test: First · the step "The box is checked" isn't the team's check: expect(page.locator('#box')).toBeChecked() only runs sometimes, and the team's always runs`,
      `warn: write · done · test: Third · the step "Two show" isn't the team's check: expect(p).toBeVisible() only runs sometimes, and the team's always runs`,
    ])
  })

  it('says the count before a run that stops early, too', async () => {
    for (const stop of [async () => { throw spendingRefusal() }, async () => ({ success: false, message: null, iterations: 1, stopReason: 'error', failure: 'browserTimeout', error: 'timed out' })]) {
      const logs: string[] = []
      const ctx = makeCtx()
      ctx.log = (level, msg) => { logs.push(`${level}: ${msg}`) }
      const [first, second] = [kept({ _id: 'tc-1', name: 'First', file: 'tests/first.spec.ts' }), kept({ _id: 'tc-2', name: 'Second', file: 'tests/second.spec.ts' })]
      queueRun({ writeFileForTestCase: first, code: written(step('The box is checked', box)) })
      hoisted.runQueue.push(stop)
      await expect(runGeneratorPhase(ctx, [first, second], 'variant-1', makeCheckpoint())).rejects.toThrow()
      expect(counted(logs)).toEqual(["info: write · done · your own tests' checks put under a condition their code doesn't have: 0 of 2, in 0 of 1 tests"])
    }
  })

  it("keeps the writer's summary of where the plan and the code differ out of the run log", async () => {
    hoisted.teamCodeOf.mockResolvedValueOnce({ text: CODE, leftOut: [] }).mockResolvedValueOnce({ text: CODE, leftOut: [] }).mockResolvedValue(undefined)
    const logs: string[] = []
    const ctx = makeCtx()
    ctx.log = (level, msg) => { logs.push(`${level}: ${msg}`) }
    const tests = [1, 2, 3].map(n => kept({ _id: `tc-${n}`, name: `T${n}`, file: `tests/t${n}.spec.ts` }))
    const learnings = [{ category: 'selector', description: 'a learning' }]
    queueRun({ writeFileForTestCase: tests[0], result: { success: true, message: JSON.stringify({ summary: 'The plan says "Who", the code "Eligibility": the code.', learnings }) } })
    queueRun({ writeFileForTestCase: tests[1] })
    queueRun({ writeFileForTestCase: tests[2], result: { success: true, message: JSON.stringify({ summary: 'A test.' }) } })
    await runGeneratorPhase(ctx, tests, 'variant-1', makeCheckpoint())
    expect(logs.filter(l => l.includes('Eligibility') || l.includes('A test.') || l.includes('as the writer says'))).toEqual([])
  })

  it('counts none whose own code says it runs only sometimes, and none of a script that was not kept', async () => {
    const under = written(step('The box is checked', `if (await page.locator('#a').isVisible()) ${box}`))
    const own = kept({ mcpSteps: [{ perform: 'a', expect: [{ kind: 'freeform', text: 'The box is checked' }] }], sourceChecks: [{ words: 'The box is checked', code: 'expect(box).toBeChecked()', runs: 'sometimes' }] })
    expect(counted(await write([own, under]))).toEqual(["info: write · done · your own tests' checks put under a condition their code doesn't have: 0 of 1, in 0 of 1 tests"])
    hoisted.contractDefault = { ok: false, error: 'refused' }
    queueRun({ writeFileForTestCase: kept(), code: under })
    queueRun({ writeFileForTestCase: kept(), code: under })
    expect(counted(await write([kept(), under]))).toEqual([])
  })
})

describe("runGeneratorPhase — the app's addresses", () => {
  it('asks the write check about both, on every attempt and before saving', async () => {
    const tc: TestCaseRow = makeTestCase()
    hoisted.contractQueue.push({ ok: false, error: "checks the page's address against x" })
    queueRun({ writeFileForTestCase: tc })
    queueRun({ writeFileForTestCase: tc })
    const ctx = makeCtx()
    ctx.request = { ...ctx.request, targetUrl: 'https://pr-1.example.test' }

    const result = await runGeneratorPhase(ctx, [tc], 'variant-1', makeCheckpoint())

    expect(result.scriptsGenerated).toBe(1)
    expect(hoisted.contractSpy.mock.calls.map(([, opts]) => (opts as { appAddresses?: string[] }).appAddresses))
      .toEqual(Array(3).fill(['https://example.test', 'https://pr-1.example.test']))
  })
})

describe('runGeneratorPhase — the first goto', () => {
  it("passes the plan's first-step URL and the variant's base URL to the source rewrites", async () => {
    const tc: TestCaseRow = {
      ...makeTestCase(),
      mcpSteps: [
        { perform: 'Navigate to https://example.test/app/start', expect: [] },
        { perform: 'Click Search', expect: [] },
      ] as never,
    }
    queueRun({ writeFileForTestCase: tc })

    await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    expect(hoisted.rewriteCtxSpy).toHaveBeenCalledWith(expect.objectContaining({
      planStartUrl: 'https://example.test/app/start',
      baseUrl: 'https://example.test',
    }))
  })

  /** A setup step for the admin role whose plan starts on a known page. */
  const setupStep = (over: Partial<TestCaseRow>): TestCaseRow => ({
    ...makeTestCase(),
    type: 'fixture',
    role: 'admin',
    mcpSteps: [{ perform: 'Navigate to https://example.test/app/start', expect: [] }] as never,
    ...over,
  })
  const adminSignIn = { AUTH_ADMIN_USERNAME: 'admin@example.test', AUTH_ADMIN_PASSWORD: 'redacted' }

  it('leaves the start URL out for a sign-in step', async () => {
    const tc = setupStep({ _id: 'tc-sign-in', name: 'Login as Admin', file: 'tests/_fixtures/login-as-admin.spec.ts' })
    queueRun({ writeFileForTestCase: tc })

    await runGeneratorPhase(makeCtx({ authEnv: adminSignIn }), [tc], 'variant-1', makeCheckpoint())

    expect(hoisted.rewriteCtxSpy).toHaveBeenCalledWith(expect.objectContaining({ planStartUrl: undefined }))
  })

  it('passes the start URL for a data setup step, which starts on the app like a test', async () => {
    const tc = setupStep({
      _id: 'tc-setup', name: 'Ensure leave type', stateId: 'leave-type:exists', file: 'tests/_fixtures/ensure-leave-type.spec.ts',
    })
    queueRun({ writeFileForTestCase: tc })

    await runGeneratorPhase(makeCtx({ authEnv: adminSignIn }), [tc], 'variant-1', makeCheckpoint())

    expect(hoisted.rewriteCtxSpy).toHaveBeenCalledWith(expect.objectContaining({
      planStartUrl: 'https://example.test/app/start',
    }))
  })

  it('logs which rewrites fired, by name and count only', async () => {
    const tc = makeTestCase()
    hoisted.rewriteChanged.value = true
    queueRun({ writeFileForTestCase: tc })
    const ctx = makeCtx()
    const logs: Array<{ level: string; msg: string }> = []
    ctx.log = (level, msg) => { logs.push({ level, msg }) }

    await runGeneratorPhase(ctx, [tc], 'variant-1', makeCheckpoint())

    // A file path and rewrite counts are internals: debug.
    expect(logs).toContainEqual({ level: 'debug', msg: `Rewrote ${tc.file}: {"firstGoto":1}` })
  })
})

describe('runGeneratorPhase — provisioning Test Data', () => {
  beforeEach(() => { provisioned.spy.mockClear() })
  const write = async (tc: TestCaseRow, code?: string) => {
    queueRun({ writeFileForTestCase: tc, ...(code ? { code } : {}) })
    const result = await runGeneratorPhase(makeCtx({ authEnv: { AUTH_ADMIN_USERNAME: 'admin@example.test', AUTH_ADMIN_PASSWORD: 'redacted' } }), [tc], 'variant-1', makeCheckpoint())
    expect(result.scriptsGenerated).toBe(1)
  }

  it("hands a test's planned fields over, and nothing of its script", async () => {
    const tc: TestCaseRow = { ...makeTestCase(), plannedDataFields: [{ key: 'userRole', value: 'ESS', source: 'fill' }] }
    await write(tc)
    expect(provisioned.spy).toHaveBeenCalledTimes(1)
    const input = provisioned.spy.mock.calls[0]![0]
    expect(input).toMatchObject({ testCaseId: tc._id, scriptId: `script-of-${tc._id}`, plannedDataFields: [{ key: 'userRole', value: 'ESS', source: 'fill' }] })
    expect(JSON.stringify(input)).not.toContain('page.goto')
  })

  it('hands over a field found in the script, through the real source rewrites, beside the planned ones', async () => {
    hoisted.realRewrites.value = true
    const tc: TestCaseRow = { ...makeTestCase(), plannedDataFields: [{ key: 'userRole', value: 'ESS', source: 'fill' }] }
    await write(tc, [
      "import { test, expect } from '@playwright/test'",
      "test('x', async ({ page }) => {",
      "  await page.goto('/')",
      `  const data = await readData('${tc._id}')`,
      "  await page.getByLabel('Role').fill(data.userRole)",
      "  await page.getByLabel('Employee Name').fill('Casey Rivera')",
      '})',
      '',
    ].join('\n'))
    expect(provisioned.spy.mock.calls.map(([input]) => input.plannedDataFields)).toEqual([[
      { key: 'userRole', value: 'ESS', source: 'fill' },
      { key: 'employeeName', value: 'Casey Rivera', source: 'fill' },
    ]])
  })

  describe("for a test made from a team's own, planned with fields only its checks name", () => {
    const status = { key: 'status', value: 'closed', source: 'assertion' } as const
    const given = { key: 'id', source: 'assertion', from: { stateId: 's', key: 'id' } } as const
    const role = { key: 'userRole', value: 'ESS', source: 'fill' } as const
    const row = (over: Partial<TestCaseRow> = {}): TestCaseRow => ({ ...makeTestCase(), keepsAllChecks: true, plannedDataFields: [role, status, given], ...over })
    beforeEach(() => { provisioned.removed.mockClear(); hoisted.contractSpy.mockClear() })

    it('is written without them, and they leave the plan when its script is saved', async () => {
      const tc = row()
      await write(tc)
      const promptCtx = hoisted.buildGeneratorUserPromptSpy.mock.calls.at(-1)![0] as { testCase: { plannedDataFields?: Array<{ key: string }> } }
      expect(promptCtx.testCase.plannedDataFields!.map(f => f.key)).toEqual(['userRole', 'id'])
      for (const [, opts] of hoisted.contractSpy.mock.calls) expect((opts as { plannedFields: unknown[] }).plannedFields).toEqual([role, given])
      expect(provisioned.spy.mock.calls.map(([input]) => input.plannedDataFields)).toEqual([[role, given]])
      expect(provisioned.removed.mock.calls).toEqual([[tc._id, [status]]])
    })

    it('keeps them when its script is not saved', async () => {
      for (let i = 0; i < 3; i++) hoisted.contractQueue.push({ ok: false, error: 'checks: no' })
      hoisted.contractQueue.push({ ok: false, error: 'checks: no' })
      const tc = row()
      for (let i = 0; i < 3; i++) queueRun({ writeFileForTestCase: tc })
      const result = await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())
      expect(result.scriptsGenerated).toBe(0)
      expect(provisioned.removed).not.toHaveBeenCalled()
    })

    it('and any other test, or one with none, is left as it is', async () => {
      await write(row({ keepsAllChecks: undefined }))
      expect(provisioned.spy.mock.calls.at(-1)![0].plannedDataFields).toEqual([role, status, given])
      await write(row({ plannedDataFields: [role] }))
      expect(provisioned.removed).not.toHaveBeenCalled()
    })
  })

  it('hands an empty list over for a test whose plan names no field', async () => {
    await write(makeTestCase())
    expect(provisioned.spy.mock.calls.map(([input]) => input.plannedDataFields)).toEqual([[]])
  })

  it.each([
    ['a sign-in step', { _id: 'tc-sign-in', name: 'Login as Admin', file: 'tests/_fixtures/login-as-admin.spec.ts' }],
    ['a data setup step', { _id: 'tc-setup', name: 'Ensure leave type', stateId: 'leave-type:exists', file: 'tests/_fixtures/ensure-leave-type.spec.ts' }],
  ])('never provisions %s, even one whose plan names a field: a run gives it no Test Data', async (_what, over) => {
    await write({
      ...makeTestCase(), type: 'fixture', role: 'admin', mcpSteps: [{ perform: 'Navigate to https://example.test/app/start', expect: [] }] as never,
      plannedDataFields: [{ key: 'leaveType', value: 'Annual', source: 'fill' }], ...over,
    } as TestCaseRow)
    expect(provisioned.spy).not.toHaveBeenCalled()
  })
})

describe('runGeneratorPhase — silent-done retry', () => {
  it('retries when done is called without producing a file, and picks up the file on a later attempt', async () => {
    const tc = makeTestCase()
    // Attempts 1 + 2: success but no file written. Attempt 3: file written.
    queueRun({})
    queueRun({})
    queueRun({ writeFileForTestCase: tc })

    const result = await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    expect(hoisted.runCallCount.value).toBe(3)
    expect(result.scriptsGenerated).toBe(1)
    expect(result.generationFailed).toEqual([])
    expect(hoisted.markBlockedSpy).not.toHaveBeenCalled()
  })

  it('marks the test case blocked and reports it as generationFailed when all 3 attempts fail to produce a file', async () => {
    const tc = makeTestCase()
    queueRun({})
    queueRun({})
    queueRun({})

    const checkpoint = makeCheckpoint()
    const result = await runGeneratorPhase(makeCtx(), [tc], 'variant-1', checkpoint)

    expect(hoisted.runCallCount.value).toBe(3)
    expect(result.scriptsGenerated).toBe(0)
    expect(result.generationFailed).toHaveLength(1)
    expect(result.generationFailed[0].name).toBe(tc.name)
    expect(result.generationFailed[0].reason).toMatch(/done without producing a spec file/i)

    // TestCase doc updated independently of the checkpoint handler.
    expect(hoisted.markBlockedSpy).toHaveBeenCalledTimes(1)
    expect(hoisted.markBlockedSpy).toHaveBeenCalledWith(tc._id, expect.stringMatching(/done without producing a spec file/i), 'generation')

    // Checkpoint called with status: 'failed' — same path as the
    // failure handling before this retry existed, so the cross-run
    // attempt counter still increments.
    expect(checkpoint.checkpoint).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', testCaseId: tc._id }),
    )
  })
})

describe('runGeneratorPhase — a browser action that runs past its limit', () => {
  const slow = { success: false, stopReason: 'error', failure: 'browserTimeout', error: 'MCP tool timed out: browser_run_code_unsafe' }
  function cases() {
    const [a, b, c] = ['a', 'b', 'c'].map(k => ({ ...makeTestCase(), _id: `tc-${k}`, name: `Test ${k.toUpperCase()}`, file: `tests/${k}.spec.ts` }))
    return { a: a!, b: b!, c: c! }
  }

  it('stops the run before the next test, keeps the one written, and does not count the slow one as failed', async () => {
    const { a, b, c } = cases()
    queueRun({ writeFileForTestCase: a })
    queueRun({ result: slow })
    queueRun({ writeFileForTestCase: c })
    const checkpoint = makeCheckpoint()

    const err = await runGeneratorPhase(makeCtx(), [a, b, c], 'variant-1', checkpoint).catch((e: unknown) => e)

    expect((err as Error).name).toBe('BrowserStepTooSlowError')
    expect((err as Error).message).toBe(
      'A browser action took longer than 120 seconds (2 minutes) while writing "Test B", so the run stopped. ' +
      'If the site is slow, raise the time limit per browser action in the run settings and run again.',
    )
    // A was written and saved; C was never started.
    expect(hoisted.runCallCount.value).toBe(2)
    expect(checkpoint.checkpoint).toHaveBeenCalledWith(expect.objectContaining({ testCaseId: 'tc-a', status: 'completed' }))
    expect(checkpoint.checkpoint).not.toHaveBeenCalledWith(expect.objectContaining({ testCaseId: 'tc-c' }))
    // B is not failed or blocked, so the next run writes it again.
    expect(checkpoint.checkpoint).not.toHaveBeenCalledWith(expect.objectContaining({ testCaseId: 'tc-b', status: 'failed' }))
    expect(hoisted.markBlockedSpy).not.toHaveBeenCalled()
  })

  it('still records an ordinary failure as before', async () => {
    const { a, b } = cases()
    queueRun({ result: { success: false, stopReason: 'error', error: 'something else' } })
    queueRun({ writeFileForTestCase: b })
    const result = await runGeneratorPhase(makeCtx(), [a, b], 'variant-1', makeCheckpoint())
    expect(result.generationFailed).toEqual([{ name: 'Test A', reason: 'something else' }])
    expect(result.scriptsGenerated).toBe(1)
  })
})

describe('runGeneratorPhase — the app shows a setup page instead of the app', () => {
  function cases() {
    const [a, b, c] = ['a', 'b', 'c'].map(k => ({ ...makeTestCase(), _id: `tc-${k}`, name: `Test ${k.toUpperCase()}`, file: `tests/${k}.spec.ts` }))
    return { a: a!, b: b!, c: c! }
  }
  /** A writer that starts a spec, then finds the installer and reports it
   * through the real tool handler. The runner stops as on a cancel. */
  function queueReport(tc: TestCaseRow) {
    hoisted.runQueue.push(async () => {
      const filePath = path.join(runDir, tc.file!)
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.writeFileSync(filePath, "import { test } from '@playwright/test'\ntest('x', async ({ page }) => { await page.goto('/install') })\n")
      const opts = hoisted.runnerOpts.at(-1) as { additionalToolHandler: (name: string, args: unknown) => Promise<string>; isCancelled: () => boolean }
      expect(opts.isCancelled()).toBe(false)
      await opts.additionalToolHandler('report_app_unavailable', { seen: 'error-or-setup-page', pageShows: 'The app\'s installer, asking for a database name.' })
      expect(opts.isCancelled()).toBe(true)
      return { success: false, message: null, iterations: 3, stopReason: 'cancelled' }
    })
  }

  it('stops the run before the next test, keeps the earlier test, saves nothing for this one, and runs no retry', async () => {
    const { a, b, c } = cases()
    hoisted.runnerOpts.length = 0
    queueRun({ writeFileForTestCase: a })
    queueReport(b)
    queueRun({ writeFileForTestCase: c })
    const checkpoint = makeCheckpoint()

    const err = await runGeneratorPhase(makeCtx(), [a, b, c], 'variant-1', checkpoint).catch((e: unknown) => e)

    expect((err as Error).name).toBe('AppUnavailableError')
    expect((err as Error).message).toBe(
      'The app showed an error or setup page in place of the app, so the run stopped. Check that the app is running and set up, then run it again.',
    )
    // A ran and B ran once: no retry, and C was never started.
    expect(hoisted.runCallCount.value).toBe(2)
    expect(checkpoint.checkpoint).toHaveBeenCalledWith(expect.objectContaining({ testCaseId: 'tc-a', status: 'completed' }))
    expect(checkpoint.checkpoint).not.toHaveBeenCalledWith(expect.objectContaining({ testCaseId: 'tc-b', status: 'completed' }))
    expect(checkpoint.checkpoint).not.toHaveBeenCalledWith(expect.objectContaining({ testCaseId: 'tc-c' }))
    // B's spec, written against the installer, is gone, and B is not
    // counted as failed or blocked, so the next run writes it again.
    expect(fs.existsSync(path.join(runDir, b.file!))).toBe(false)
    expect(checkpoint.checkpoint).not.toHaveBeenCalledWith(expect.objectContaining({ testCaseId: 'tc-b', status: 'failed' }))
    expect(hoisted.markBlockedSpy).not.toHaveBeenCalled()
  })
})

describe('runGeneratorPhase — the script content checks, through the real write check', () => {
  const WHOLE = "await expect(page.locator('body')).toBeVisible()"
  const spec = (check: string) => `import { test, expect } from '@playwright/test'
test('sort', async ({ page }) => {
  await test.step('open the search page', async () => { await page.goto('/search') })
  await test.step('click sort', async () => {
    await page.getByRole('button', { name: 'Sort' }).click()
    ${check}
  })
})
`
  const GOOD = spec("await expect(page.getByRole('row').first()).toContainText('A')")
  const SUMMARY = 'The script failed its checks: a check passes on any page'
  const run = async () => {
    hoisted.realContract.value = true
    const logs: string[] = []
    const ctx = makeCtx()
    ctx.log = (level, msg, details) => { logs.push(`${level}: ${msg} ${details ?? ''}`) }
    const checkpoint = makeCheckpoint()
    const result = await runGeneratorPhase(ctx, [makeTestCase()], 'variant-1', checkpoint)
    return { result, logs: logs.join('\n'), checkpoint }
  }

  it('sends a whole-page check back with the builder\'s message, and saves the fixed script', async () => {
    const tc = makeTestCase()
    queueRun({ writeFileForTestCase: tc, code: spec(WHOLE) })
    queueRun({ writeFileForTestCase: tc, code: GOOD })
    const { result, logs } = await run()
    expect(hoisted.runCallCount.value).toBe(2)
    expect(hoisted.promptLog[1]).toMatch(/the spec you wrote on the previous attempt was rejected\. Below is everything the check on a spec found\. Fix all of it, then re-run the test steps and call `done` again:/)
    expect(hoisted.promptLog[1]).toContain(`script-check: line 6: \`${WHOLE}\` passes on any page that loads`)
    expect(result.scriptsGenerated).toBe(1)
    // The model got the line; the logs got the reason, in fixed words.
    expect(logs).toContain(`write · refused · test: ${tc.name} · the script failed its checks: a check passes on any page · writing it again`)
    expect(logs).not.toContain("locator('body')")
    expect(hoisted.doNotLogged).toEqual([expect.stringContaining(WHOLE)])
  })

  it('deletes the spec and records the test as failed when every attempt keeps it, with only the summary saved', async () => {
    const tc = makeTestCase()
    for (let i = 0; i < 3; i++) queueRun({ writeFileForTestCase: tc, code: spec(WHOLE) })
    const { result, logs, checkpoint } = await run()
    expect(hoisted.runCallCount.value).toBe(3)
    expect(result.scriptsGenerated).toBe(0)
    expect(fs.existsSync(path.join(runDir, tc.file!))).toBe(false)
    expect(result.generationFailed).toEqual([{ name: tc.name, reason: SUMMARY }])
    expect(checkpoint.checkpoint).toHaveBeenCalledWith(expect.objectContaining({ testCaseId: tc._id, status: 'failed', data: { error: SUMMARY } }))
    expect(logs).not.toContain("locator('body')")
    // Each corrective prompt was kept out of that attempt's logs.
    expect(hoisted.doNotLogged).toHaveLength(2)
  })

  it('checks salvaged work before it is saved', async () => {
    const tc = makeTestCase()
    queueRun({ writeFileForTestCase: tc, code: spec(WHOLE), result: { success: false, stopReason: 'max_iterations' } })
    const { result, logs } = await run()
    expect(result.scriptsGenerated).toBe(0)
    expect(fs.existsSync(path.join(runDir, tc.file!))).toBe(false)
    expect(result.generationFailed).toEqual([{ name: tc.name, reason: SUMMARY }])
    expect(logs).not.toContain("locator('body')")
  })
})

// Covers the salvage path. When the runner stops on
// `max_iterations` (or any non-success exit) BUT the agent had
// already written the spec file via `generator_write_test` in an
// earlier iteration, the orchestrator should validate + persist the
// artifact instead of discarding it. Phoenix trace evidence on
// G2Xchange showed the prior else-branch throwing away a fully-
// written filter spec because result.success was false — exactly the
// silent failure mode the preflight pattern is designed to eliminate.
describe('runGeneratorPhase — salvage on max_iterations with spec written', () => {
  it('persists the spec when the runner returns success=false but the file is on disk', async () => {
    const tc = makeTestCase()
    queueRun({
      writeFileForTestCase: tc,
      result: { success: false, stopReason: 'max_iterations' },
    })

    const result = await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    // Salvaged — counted as a successful generation, NOT a failure.
    expect(result.scriptsGenerated).toBe(1)
    expect(result.generationFailed).toEqual([])
    expect(hoisted.markBlockedSpy).not.toHaveBeenCalled()
  })

  it('adds the readData import to a kept spec, on disk and in the saved script', async () => {
    // The live shape: the writer's last step wrote a spec that calls
    // readData with no import, then it ran out of steps.
    hoisted.realRewrites.value = true
    const tc = makeTestCase()
    queueRun({
      writeFileForTestCase: tc,
      code:
        "import { test, expect } from '@playwright/test'\n" +
        "test('x', async ({ page }) => {\n  const data = await readData('tc-1')\n  await page.goto('/')\n})\n",
      result: { success: false, stopReason: 'max_iterations' },
    })
    const checkpoint = makeCheckpoint()

    const result = await runGeneratorPhase(makeCtx(), [tc], 'variant-1', checkpoint)

    expect(result.scriptsGenerated).toBe(1)
    const imported = "import { readData } from './shared-set'"
    // The file the run executes.
    expect(fs.readFileSync(path.join(runDir, tc.file!), 'utf-8')).toContain(imported)
    // The script that is saved.
    const completed = vi.mocked(checkpoint.checkpoint).mock.calls
      .map(([c]) => c as { status: string; data?: { scriptCode?: string } })
      .find(c => c.status === 'completed')
    expect(completed?.data?.scriptCode).toContain(imported)
  })

  it('still records a hard failure when runner failed AND no file was written', async () => {
    // The flip side: max_iterations with no spec on disk → still
    // failure (the salvage path doesn't loosen the existing failure
    // semantics, it just adds an "but the file exists" branch).
    const tc = makeTestCase()
    queueRun({ result: { success: false, stopReason: 'max_iterations' } })

    const result = await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    expect(result.scriptsGenerated).toBe(0)
    expect(result.generationFailed).toHaveLength(1)
    // A plain sentence naming the limit and where to raise it, not the
    // runner's stop word. `resolveGeneratorBudget` stands in at 50.
    expect(result.generationFailed[0].reason).toBe(generatorOutOfStepsReason(50))
    expect(result.generationFailed[0].reason).toContain('all 50 of its steps')
    expect(result.generationFailed[0].reason).toContain('"Generator iterations per script" under Settings, Run budgets')
    expect(result.generationFailed[0].reason).not.toContain('max_iterations')
  })

  it('saves the same plain reason on the failed checkpoint', async () => {
    const tc = makeTestCase()
    queueRun({ result: { success: false, stopReason: 'max_iterations' } })
    const checkpoint = makeCheckpoint()

    await runGeneratorPhase(makeCtx(), [tc], 'variant-1', checkpoint)

    const failed = vi.mocked(checkpoint.checkpoint).mock.calls
      .map(([c]) => c as { status: string; data?: { error?: string } })
      .find(c => c.status === 'failed')
    expect(failed?.data?.error).toBe(generatorOutOfStepsReason(50))
  })

  it('keeps a runner error as the reason when it stopped for another cause', async () => {
    const tc = makeTestCase()
    queueRun({ result: { success: false, stopReason: 'error', error: 'The AI supplier refused the call.' } })

    const result = await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    expect(result.generationFailed[0].reason).toBe('The AI supplier refused the call.')
  })

  // TEMP: pins the diagnostic-log shape on the silent-done path.
  // Production trace evidence (Phoenix b95fc06a35...) showed the MCP
  // tool reporting "Test written to <path>" but the salvage check
  // seeing no file at the seemingly-identical path. We added a one-shot
  // diagnostic log (`[salvage-diag] ...`) right after the existsSync
  // check to print scriptPath, testCase.file, the existsSync result,
  // and a readdir of the parent directory so the next failing run
  // reveals the divergence. This test pins the log shape so a future
  // refactor doesn't accidentally drop a field we need to read.
  // Remove together with the diagnostic block once root cause is found.
  it('logs salvage diagnostic line with path/existsSync/parent-entries when the runner reported success', async () => {
    const tc = makeTestCase()
    // Silent-done retries in-loop, so all three attempts must be queued
    // before the salvage check runs.
    queueRun({})
    queueRun({})
    queueRun({})

    const logs: Array<{ level: string; msg: string }> = []
    const ctx = makeCtx()
    ctx.log = (level, msg) => { logs.push({ level, msg }) }

    await runGeneratorPhase(ctx, [tc], 'variant-1', makeCheckpoint())

    const diag = logs.find(l => l.msg.startsWith('[salvage-diag]'))
    expect(diag, 'expected a [salvage-diag] log line on the silent-done path').toBeDefined()
    expect(diag!.level).toBe('debug')
    // Every field the next live failure will need:
    expect(diag!.msg).toContain(`testCase.file=${JSON.stringify(tc.file)}`)
    expect(diag!.msg).toMatch(/scriptPath="[^"]+"/)
    expect(diag!.msg).toContain('existsSync=false')
    expect(diag!.msg).toContain('runDirExists=true')
    expect(diag!.msg).toMatch(/parentEntries=\[/)
    expect(diag!.msg).toContain('result.success=true')
  })

  // The diagnostic hunts ONE shape: the runner says it succeeded
  // and nothing is on disk. It had fired six times in the field and every
  // one was an ordinary hard failure whose cause is already logged on the
  // line above it, which made it look like it had caught something.
  it('stays quiet when the runner reported a hard failure', async () => {
    const tc = makeTestCase()
    queueRun({ result: { success: false, stopReason: 'max_iterations' } })

    const logs: Array<{ level: string; msg: string }> = []
    const ctx = makeCtx()
    ctx.log = (level, msg) => { logs.push({ level, msg }) }

    await runGeneratorPhase(ctx, [tc], 'variant-1', makeCheckpoint())

    expect(logs.find(l => l.msg.startsWith('[salvage-diag]'))).toBeUndefined()
  })
})

describe('runGeneratorPhase — MCP catalog trim', () => {
  // The trim is the whole point of this PR: stop shipping ~80 tool
  // schemas when the generator only uses ~25. These tests run the
  // mocked MCP client with a non-empty catalog so the allowlist code
  // path is actually exercised in CI, not just covered structurally.
  function tool(name: string) {
    return { type: 'function' as const, function: { name, description: '', parameters: { type: 'object' } } }
  }

  it('excludes MCP tools that are not in the generator allowlist', async () => {
    // browser_click is in the allowlist; planner_done and
    // browser_imaginary_tool are not. The generator should call
    // excludeTools with exactly the two non-allowlisted names.
    hoisted.mcpToolsToReturn = [
      tool('browser_click'),
      tool('planner_done'),
      tool('browser_imaginary_tool'),
    ]
    const tc = makeTestCase()
    queueRun({ writeFileForTestCase: tc })

    await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    expect(hoisted.excludeToolsSpy).toHaveBeenCalledTimes(1)
    const excluded = hoisted.excludeToolsSpy.mock.calls[0][0]
    expect(excluded).toEqual(expect.arrayContaining(['planner_done', 'browser_imaginary_tool']))
    expect(excluded).not.toContain('browser_click')
  })

  it('does not call excludeTools when every MCP tool is already in the allowlist', async () => {
    // Defensive: the trim is gated on `toExclude.length > 0`. With
    // a fully-allowlisted catalog there is nothing to remove and
    // calling excludeTools([]) would just be noise.
    hoisted.mcpToolsToReturn = [tool('browser_click'), tool('browser_navigate')]
    const tc = makeTestCase()
    queueRun({ writeFileForTestCase: tc })

    await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    expect(hoisted.excludeToolsSpy).not.toHaveBeenCalled()
  })
})

// Pins the generator-phase call site (`agents/generator.ts:541`-ish)
// that reads `BROWSER_TO_PROJECT_NAME[ctx.browserConfig.type]` and
// threads the casing-correct project name into both prompt builders.
//
// The prompt-builder unit tests (`generatorPrompt.test.ts`,
// `setupPageInstruction.test.ts`) verify that a given project name
// renders correctly. They do NOT cover what the call site reads from
// `ctx.browserConfig.type` — a refactor that hardcoded "Chromium" or
// pulled from the wrong field would still pass them. Copilot called
// this out in review; covered here.
describe('runGeneratorPhase — project name wiring', () => {
  it.each([
    ['chromium', 'Chromium'],
    ['firefox', 'Firefox'],
    ['webkit', 'WebKit'],
  ] as const)(
    'passes %s → %s through to both prompt builders',
    async (browserType, expectedProjectName) => {
      const tc = makeTestCase()
      queueRun({ writeFileForTestCase: tc })

      await runGeneratorPhase(
        makeCtx({ browserType }),
        [tc],
        'variant-1',
        makeCheckpoint(),
      )

      expect(hoisted.buildGeneratorSystemPromptSpy).toHaveBeenCalledTimes(1)
      // System prompt: second positional arg is the project name.
      const systemCalls = hoisted.buildGeneratorSystemPromptSpy.mock.calls
      expect(systemCalls[0]?.[1]).toBe(expectedProjectName)

      // User prompt: builder takes a single ctx object with
      // `.projectName` on it. At least one call must carry the right
      // value — the retry loop may invoke the user-prompt builder
      // multiple times on retry, but the project name doesn't change
      // mid-iteration.
      expect(hoisted.buildGeneratorUserPromptSpy).toHaveBeenCalled()
      for (const call of hoisted.buildGeneratorUserPromptSpy.mock.calls) {
        expect(call[0]?.projectName).toBe(expectedProjectName)
      }
    },
  )

  it('never lets the lowercase Playwright-docs form leak through', async () => {
    // Defense-in-depth: the whole reason this test exists is that the
    // pre-fix prompt let the LLM default to `chromium` (lowercase).
    // If a future refactor accidentally lowercased here, this fails.
    const tc = makeTestCase()
    queueRun({ writeFileForTestCase: tc })

    await runGeneratorPhase(
      makeCtx({ browserType: 'chromium' }),
      [tc],
      'variant-1',
      makeCheckpoint(),
    )

    const systemArg = hoisted.buildGeneratorSystemPromptSpy.mock.calls[0]?.[1]
    expect(systemArg).not.toBe('chromium')
    expect(systemArg).toBe('Chromium')
  })
})

// Covers the generator-phase call site that builds the variant-level
// fixture menu and forwards it to every authenticated test's prompt
// context. The agent picks one (or chains several) from the menu as
// the `seedFile` for `generator_setup_page`; this wiring guarantees
// the menu is populated, filtered to scripted fixtures with role+file,
// and includes every fixture for the variant — not only the planner-
// declared ones for this particular test case.
/**
 * A test blocked on a failed setup step says WHY.
 *
 * The message used to end "inspect the dependency's own testcase row for
 * the upstream failure reason". That row is reset to `planned` and
 * records nothing after a failed generation — on purpose, because it is
 * retried next run — so the operator was sent to a place the answer was
 * never going to be. The reason exists: the generator produced it a few
 * loop iterations earlier, for the fixture itself.
 *
 * The block was also stamped `sign-in`, because the shared stopper
 * hardcoded that kind on the strength of a comment claiming the sign-in
 * preflight was its only caller. It was not.
 */
describe('runGeneratorPhase — a blocked dependent quotes its setup step', () => {
  function makeFixture(): TestCaseRow {
    return {
      ...makeTestCase(),
      _id: 'fixture-login-admin',
      name: 'Login as Admin',
      file: 'tests/_fixtures/login-as-admin.spec.ts',
      type: 'fixture',
      dependencies: [],
    } as TestCaseRow
  }

  function makeDependent(): TestCaseRow {
    return {
      ...makeTestCase(),
      _id: 'tc-dependent',
      name: 'Admin can search patents',
      file: 'tests/search.spec.ts',
      // Deliberately role-less. The sign-in preflight runs BEFORE the
      // fixture-dependency one and would block first on a missing
      // credential, which is a different rule than the one under test.
      type: 'test',
      dependencies: ['fixture-login-admin'],
    } as TestCaseRow
  }

  it('quotes the error the fixture failed with, and stamps a generation block', async () => {
    const fixture = makeFixture()
    const dependent = makeDependent()
    hoisted.testCaseFindByPlanResult = [fixture as never]

    // The fixture runs first and dies on a provider error — the exact
    // shape seen in the field, where a deprecated model took two apps'
    // whole plans down.
    queueRun({ result: { success: false, stopReason: 'error', message: null } })

    const result = await runGeneratorPhase(
      makeCtx(), [fixture, dependent], 'variant-1', makeCheckpoint(),
    )

    expect(result.scriptsGenerated).toBe(0)

    const blockedDependent = hoisted.markBlockedSpy.mock.calls.find(
      (c: unknown[]) => c[0] === dependent._id,
    )
    expect(blockedDependent).toBeDefined()
    const [, reason, kind] = blockedDependent as unknown as [string, string, string]

    // The point of the issue: the upstream error is IN the message.
    expect(reason).toMatch(/error/i)
    // And the operator is not sent anywhere to find it.
    expect(reason).not.toMatch(/inspect the dependency/i)
    expect(reason).not.toMatch(/testcase row/i)
    // A missing setup step is not a sign-in problem, so "Try again"
    // must not offer to re-check credentials that are fine.
    expect(kind).toBe('generation')
  })

  it('names the step and bounds the quoted error', async () => {
    // Two things the first cut got wrong (caught by Copilot + Codex):
    // an unlabeled list says something failed but not which, and the
    // runner's error is verbatim text that lands in `blockedReason` on
    // every dependent, where it is stored and shown on one line.
    const fixture = makeFixture()
    const dependent = makeDependent()
    hoisted.testCaseFindByPlanResult = [fixture as never]

    // The reason comes from `result.error || result.stopReason`, so the
    // long text has to arrive on one of those. Putting it on `message`
    // left the assertions checking a short string that was never at risk
    // of tripping them.
    const sprawling = 'Provider exploded.\n' + 'x'.repeat(500)
    queueRun({ result: { success: false, stopReason: sprawling, message: null } })

    await runGeneratorPhase(makeCtx(), [fixture, dependent], 'variant-1', makeCheckpoint())

    const blocked = hoisted.markBlockedSpy.mock.calls.find(
      (c: unknown[]) => c[0] === dependent._id,
    )
    const [, reason] = blocked as unknown as [string, string, string]

    expect(reason).toContain(fixture.name)   // which step
    expect(reason).not.toMatch(/\n/)         // one line
    expect(reason.length).toBeLessThan(400)  // bounded
  })

  it('gives a test that needed a setup step the plain reason when that step ran out of steps', async () => {
    const fixture = makeFixture()
    const dependent = makeDependent()
    queueRun({ result: { success: false, stopReason: 'max_iterations', message: null } })

    await runGeneratorPhase(makeCtx(), [fixture, dependent], 'variant-1', makeCheckpoint())

    const blocked = hoisted.markBlockedSpy.mock.calls.find(
      (c: unknown[]) => c[0] === dependent._id,
    )
    const [, reason] = blocked as unknown as [string, string, string]
    expect(reason).toContain(`"${fixture.name}" could not be written: ${generatorOutOfStepsReason(50)}`)
    expect(reason).not.toContain('max_iterations')
  })

  it('brings a blocked sign-in step into a pass that holds only the test linking to it', async () => {
    // A Resume scoped to one test: the sign-in step is blocked and outside
    // the pass. If the pass did not bring it in, the dependent would read
    // "not available"; because it does, the step is attempted and its
    // failure is the one quoted.
    const fixture = { ...makeFixture(), role: 'admin', status: 'blocked' } as TestCaseRow
    const dependent = makeDependent()
    hoisted.testCaseFindByPlanResult = [fixture as never]
    queueRun({ result: { success: false, stopReason: 'error', message: null } })

    await runGeneratorPhase(makeCtx(), [dependent], 'variant-1', makeCheckpoint())

    const blocked = hoisted.markBlockedSpy.mock.calls.find(
      (c: unknown[]) => c[0] === dependent._id,
    )
    const [, reason] = blocked as unknown as [string, string, string]
    expect(reason).toContain(`"${fixture.name}" could not be written`)
  })

  it('writes the blocked sign-in step first, then the one test, on a Resume with a limit of one', async () => {
    const fixture = { ...makeFixture(), role: 'admin', status: 'blocked' } as TestCaseRow
    const dependent = makeDependent()
    // The plan the pass reads its usable setup steps from. Once the sign-in
    // step is written, the dependent finds it there and on disk.
    hoisted.planFindResult = { _id: 'plan-1' }
    hoisted.testCaseFindByPlanResult = [fixture as never]
    queueRun({ writeFileForTestCase: fixture })
    queueRun({ writeFileForTestCase: dependent })
    const checkpoint = makeCheckpoint()

    const result = await runGeneratorPhase(makeCtx(), [dependent], 'variant-1', checkpoint, 1)

    expect(result.scriptsGenerated).toBe(2)
    const written = (checkpoint.checkpoint as ReturnType<typeof vi.fn>).mock.calls
      .map(c => c[0] as { phase: string; status: string; testCaseId: string })
      .filter(c => c.phase === 'generating' && c.status === 'completed')
      .map(c => c.testCaseId)
    expect(written).toEqual([fixture._id, dependent._id])
  })

  it('still reads clearly when the setup step never ran at all', async () => {
    // Nothing failed in this run — the fixture was never planned, so
    // there is no error to quote and the message must not imply one.
    const dependent = makeDependent()
    hoisted.testCaseFindByPlanResult = []

    await runGeneratorPhase(makeCtx(), [dependent], 'variant-1', makeCheckpoint())

    const blocked = hoisted.markBlockedSpy.mock.calls.find(
      (c: unknown[]) => c[0] === dependent._id,
    )
    expect(blocked).toBeDefined()
    const [, reason, kind] = blocked as unknown as [string, string, string]
    expect(reason).toMatch(/not ready/i)
    expect(reason).not.toMatch(/undefined|\[object/i)
    expect(kind).toBe('generation')
  })
})

describe('runGeneratorPhase — fixture menu wiring', () => {
  function makeAuthedTestCase(): TestCaseRow {
    return {
      ...makeTestCase(),
      _id: 'tc-filter',
      name: 'Subscriber can filter Health articles by category',
      file: 'tests/health/filter.spec.ts',
      role: 'subscriber',
      type: 'test',
      dependencies: ['fixture-login-subscriber'],
    } as TestCaseRow
  }

  /** Materialize the in-test fixture menu to disk so the
   * `findMissingFixtureSpecsOnDisk` preflight sees
   * the dependency specs and lets the test case proceed into the
   * generator. Tests that don't care about dep-wiring use
   * `makeTestCase()` (no deps) instead, which bypasses the preflight. */
  function materializeMenuFixturesToDisk() {
    for (const f of hoisted.testCaseFindByPlanResult) {
      if (f.type === 'fixture' && f.file && f.role) {
        const abs = path.resolve(runDir, f.file)
        fs.mkdirSync(path.dirname(abs), { recursive: true })
        fs.writeFileSync(abs, '// fixture spec stub')
      }
    }
  }

  /** Compose an authEnv with credentials for every role in the in-test
   * fixture menu so the `findMissingCredentialsForRoles` preflight
   * doesn't intercept. Mirrors what the orchestrator's
   * `composeCredentialEnv(credentials)` would produce for the same
   * role set. */
  function makeAuthEnvForMenu(): Record<string, string> {
    const env: Record<string, string> = {}
    const roles = new Set<string>()
    for (const f of hoisted.testCaseFindByPlanResult) {
      if (f.role) roles.add(f.role)
    }
    for (const role of roles) {
      const safe = role.toUpperCase().replace(/[^A-Z0-9]/g, '_')
      env[`AUTH_${safe}_USERNAME`] = `${role}@example.test`
      env[`AUTH_${safe}_PASSWORD`] = 'redacted'
    }
    return env
  }

  it('forwards the full variant-level fixture menu (id+file+role+name) to every authenticated test', async () => {
    hoisted.planFindResult = { _id: 'plan-1' }
    hoisted.testCaseFindByPlanResult = [
      {
        _id: 'fixture-login-subscriber',
        name: 'Login as Subscriber',
        type: 'fixture',
        role: 'subscriber',
        file: 'tests/_fixtures/login-as-subscriber.spec.ts',
      },
      {
        _id: 'fixture-login-admin',
        name: 'Login as Admin',
        type: 'fixture',
        role: 'admin',
        file: 'tests/_fixtures/login-as-admin.spec.ts',
      },
    ]
    materializeMenuFixturesToDisk()
    const tc = makeAuthedTestCase()
    queueRun({ writeFileForTestCase: tc })

    await runGeneratorPhase(
      makeCtx({ authEnv: makeAuthEnvForMenu() }),
      [tc], 'variant-1', makeCheckpoint(),
    )

    expect(hoisted.buildGeneratorUserPromptSpy).toHaveBeenCalled()
    const userCtx = hoisted.buildGeneratorUserPromptSpy.mock.calls[0]?.[0] as {
      testCase: { availableFixtures?: Array<{ id: string; file: string; role: string; name: string }> }
    }
    expect(userCtx.testCase.availableFixtures).toEqual([
      {
        id: 'fixture-login-subscriber',
        file: 'tests/_fixtures/login-as-subscriber.spec.ts',
        role: 'subscriber',
        name: 'Login as Subscriber',
      },
      {
        id: 'fixture-login-admin',
        file: 'tests/_fixtures/login-as-admin.spec.ts',
        role: 'admin',
        name: 'Login as Admin',
      },
    ])
  })

  it('drops rows missing type=fixture, file, or role (defense-in-depth on data shape)', async () => {
    hoisted.planFindResult = { _id: 'plan-1' }
    hoisted.testCaseFindByPlanResult = [
      // Valid fixture — keep
      { _id: 'a', name: 'Login as Subscriber', type: 'fixture', role: 'subscriber', file: 'tests/_fixtures/login.spec.ts' },
      // Wrong type — drop
      { _id: 'b', name: 'Some Test', type: 'test', role: 'subscriber', file: 'tests/x.spec.ts' },
      // Missing role — drop (no way to match against test.role)
      { _id: 'c', name: 'Orphan fixture', type: 'fixture', file: 'tests/_fixtures/orphan.spec.ts' },
      // Missing file — drop (can't be used as seedFile)
      { _id: 'd', name: 'Half-scripted', type: 'fixture', role: 'admin' },
    ]
    // This test asserts on the menu's filtering shape, not on
    // dep-wiring. Use a no-dep test case so the preflight doesn't
    // intercept — we only care that `availableFixtures` reaches the
    // prompt builder correctly filtered.
    const tc = makeTestCase()
    queueRun({ writeFileForTestCase: tc })

    await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    const userCtx = hoisted.buildGeneratorUserPromptSpy.mock.calls[0]?.[0] as {
      testCase: { availableFixtures?: Array<{ id: string }> }
    }
    expect(userCtx.testCase.availableFixtures).toEqual([
      expect.objectContaining({ id: 'a', role: 'subscriber' }),
    ])
  })

  it('queries the menu ONCE per phase, not per test case', async () => {
    // The menu is variant-level — same for every test case in the
    // phase. Re-querying per test case would N×-multiply Mongo work
    // for no semantic gain.
    const findByPlanSpy = vi.fn(async () => hoisted.testCaseFindByPlanResult)
    hoisted.planFindResult = { _id: 'plan-1' }
    hoisted.testCaseFindByPlanResult = [
      { _id: 'a', name: 'Login as Subscriber', type: 'fixture', role: 'subscriber', file: 'tests/_fixtures/login.spec.ts' },
    ]
    // Patch the mock module's findByPlan to use the spy for this test.
    const testCasesModule = (await import('@server/domain/testCases/index.js')) as unknown as {
      testCaseRepo: { findByPlan: (planId: string, opts?: unknown) => Promise<unknown> }
    }
    testCasesModule.testCaseRepo.findByPlan = findByPlanSpy

    const tc1 = { ...makeAuthedTestCase(), _id: 'tc-a' } as TestCaseRow
    const tc2 = { ...makeAuthedTestCase(), _id: 'tc-b' } as TestCaseRow
    queueRun({ writeFileForTestCase: tc1 })
    queueRun({ writeFileForTestCase: tc2 })

    await runGeneratorPhase(makeCtx(), [tc1, tc2], 'variant-1', makeCheckpoint())

    expect(findByPlanSpy).toHaveBeenCalledTimes(1)
  })

  it('passes an empty menu when no plan exists for the variant', async () => {
    hoisted.planFindResult = null
    // No-plan path is independent of dep-wiring; use a no-dep test
    // case so the preflight doesn't intercept and the prompt builder
    // actually sees the empty menu.
    const tc = makeTestCase()
    queueRun({ writeFileForTestCase: tc })

    await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    const userCtx = hoisted.buildGeneratorUserPromptSpy.mock.calls[0]?.[0] as {
      testCase: { availableFixtures?: unknown[] }
    }
    expect(userCtx.testCase.availableFixtures).toEqual([])
  })
})

// Covers the typecheck gate. A spec that is written to
// disk but fails `tsc --noEmit` (type-invalid code — hallucinated /
// garbled Playwright APIs) is fed its diagnostics back through the
// SAME silent-done retry loop. After the budget is exhausted the spec
// still falls through to the executor — the gate is defense-in-depth,
// not a hard wall.
describe('runGeneratorPhase — typecheck gate', () => {
  function tsError(message: string) {
    return { line: 2, column: 10, code: 'TS2339', message }
  }

  it('retries when the first spec fails typecheck, then accepts a clean spec on the retry', async () => {
    const tc = makeTestCase()
    // Both attempts write a file; attempt 1 fails typecheck, attempt 2 passes.
    queueRun({ writeFileForTestCase: tc })
    queueRun({ writeFileForTestCase: tc })
    hoisted.typeCheckQueue.push({ ok: false, diagnostics: [tsError("Property 'setExtra' does not exist on type 'BrowserContext'.")] })
    hoisted.typeCheckQueue.push({ ok: true, diagnostics: [] })

    const result = await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    // Two runner attempts — the failed typecheck drove a retry.
    expect(hoisted.runCallCount.value).toBe(2)
    expect(hoisted.typeCheckSpy).toHaveBeenCalledTimes(2)
    // Spec accepted on attempt 2.
    expect(result.scriptsGenerated).toBe(1)
    expect(result.generationFailed).toEqual([])
  })

  it('feeds the tsc diagnostics text into the corrective retry prompt', async () => {
    const tc = makeTestCase()
    queueRun({ writeFileForTestCase: tc })
    queueRun({ writeFileForTestCase: tc })
    hoisted.typeCheckQueue.push({ ok: false, diagnostics: [tsError("Property 'setExtra' does not exist on type 'BrowserContext'.")] })
    hoisted.typeCheckQueue.push({ ok: true, diagnostics: [] })

    await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    expect(hoisted.promptLog).toHaveLength(2)
    // Attempt 1 is the clean prompt; attempt 2 carries the diagnostics.
    expect(hoisted.promptLog[0]).not.toMatch(/does NOT typecheck/)
    expect(hoisted.promptLog[1]).toMatch(/does NOT typecheck/)
    expect(hoisted.promptLog[1]).toContain('TS2339')
    expect(hoisted.promptLog[1]).toContain("Property 'setExtra' does not exist")
  })

  it('hands the spec off to the executor anyway after the retry budget is exhausted', async () => {
    const tc = makeTestCase()
    // Every attempt writes a file but every typecheck fails.
    queueRun({ writeFileForTestCase: tc })
    queueRun({ writeFileForTestCase: tc })
    queueRun({ writeFileForTestCase: tc })
    for (let i = 0; i < 3; i++) {
      hoisted.typeCheckQueue.push({ ok: false, diagnostics: [tsError("Property 'setExtra' does not exist on type 'BrowserContext'.")] })
    }

    const logs: Array<[string, string]> = []
    const result = await runGeneratorPhase({ ...makeCtx(), log: (level: string, msg: string) => { logs.push([level, msg]) } } as never, [tc], 'variant-1', makeCheckpoint())

    // Loop ran the full budget.
    expect(hoisted.runCallCount.value).toBe(3)
    expect(hoisted.typeCheckSpy).toHaveBeenCalledTimes(3)
    // The spec is still persisted — the gate never blocks an artifact.
    expect(result.scriptsGenerated).toBe(1)
    expect(result.generationFailed).toEqual([])
    expect(hoisted.markBlockedSpy).not.toHaveBeenCalled()
    // The tester's lines say it in fixed words; the compiler's, which quote
    // the script, are only at debug.
    expect(logs).toContainEqual(['warn', `write · error · test: ${tc.name} · the script still doesn't compile after 3 tries (1 error) · it runs anyway, so expect it to fail; run it again, and if it fails the same way, edit the test's plan`])
    // At no level: debug lines are saved and shown too. Only the retry
    // prompt gets the compiler's words.
    expect(logs.filter(([, msg]) => msg.includes('setExtra'))).toEqual([])
    expect(hoisted.promptLog[1]).toContain("Property 'setExtra' does not exist")
  })

  it('names the step a type error falls in, on the sent-back line and the last one', async () => {
    const tc = makeTestCase()
    // The error's line 3 is in the step titled with plan step 2's action.
    const code = "import { test, expect } from '@playwright/test'\ntest('x', async ({ page }) => {\n  await test.step('click sort', async () => { await page.nope() })\n})\n"
    for (let i = 0; i < 3; i++) {
      queueRun({ writeFileForTestCase: tc, code })
      hoisted.typeCheckQueue.push({ ok: false, diagnostics: [{ ...tsError("Property 'nope' does not exist on type 'Page'."), line: 3 }] })
    }
    const logs: Array<[string, string]> = []
    await runGeneratorPhase({ ...makeCtx(), log: (level: string, msg: string) => { logs.push([level, msg]) } } as never, [tc], 'variant-1', makeCheckpoint())

    expect(logs.filter(([, msg]) => msg.startsWith('write · refused'))).toEqual([
      ['warn', `write · refused · test: ${tc.name} · the script doesn't compile (1 error, in step 2) · writing it again`],
      ['warn', `write · refused · test: ${tc.name} · the script doesn't compile (1 error, in step 2) · writing it again`],
    ])
    expect(logs).toContainEqual(['warn', `write · error · test: ${tc.name} · the script still doesn't compile after 3 tries (1 error, in step 2) · it runs anyway, so expect it to fail; run it again, and if it fails the same way, edit the test's plan`])
    expect(logs.filter(([, msg]) => msg.includes('nope'))).toEqual([])
  })

  it('logs one line for a try sent back for a type error and the write check together', async () => {
    const tc = makeTestCase()
    queueRun({ writeFileForTestCase: tc })
    queueRun({ writeFileForTestCase: tc })
    hoisted.typeCheckQueue.push({ ok: false, diagnostics: [tsError("Property 'setExtra' does not exist on type 'BrowserContext'.")] })
    hoisted.typeCheckQueue.push({ ok: true, diagnostics: [] })
    hoisted.contractQueue.push({ ok: false, error: 'cleanup: missing', summary: 'The script failed its checks: its cleanup calls are missing' } as never)
    const logs: Array<[string, string]> = []
    await runGeneratorPhase({ ...makeCtx(), log: (level: string, msg: string) => { logs.push([level, msg]) } } as never, [tc], 'variant-1', makeCheckpoint())

    expect(logs.filter(([, msg]) => msg.startsWith('write · refused'))).toEqual([
      ['warn', `write · refused · test: ${tc.name} · the script doesn't compile (1 error) · the script failed its checks: its cleanup calls are missing · writing it again`],
    ])
  })

  it("names the write tool's own refusal when a try wrote no script", async () => {
    const tc = makeTestCase()
    // Try 1: the write tool refuses a script written to the wrong file, so
    // nothing is written. Try 2 writes it.
    hoisted.runQueue.push(async () => {
      const pre = (hoisted.runnerOpts.at(-1) as { toolPreconditions: Record<string, (args: unknown) => unknown> }).toolPreconditions.generator_write_test!
      expect(await pre({ fileName: 'tests/elsewhere.spec.ts', code: "test('x', async () => {})" })).toContain('NOT been written')
      return { success: true, message: '{}', iterations: 1, stopReason: 'done_called' }
    })
    queueRun({ writeFileForTestCase: tc })
    const logs: Array<[string, string]> = []
    await runGeneratorPhase({ ...makeCtx(), log: (level: string, msg: string) => { logs.push([level, msg]) } } as never, [tc], 'variant-1', makeCheckpoint())

    expect(logs).toContainEqual(['warn', `write · refused · test: ${tc.name} · the write tool refused the script: it was written to the wrong file · writing it again`])
  })

  it("doesn't name an earlier try's refusal for a try that never called the write tool", async () => {
    const tc = makeTestCase()
    hoisted.runQueue.push(async () => {
      const pre = (hoisted.runnerOpts.at(-1) as { toolPreconditions: Record<string, (args: unknown) => unknown> }).toolPreconditions.generator_write_test!
      await pre({ fileName: 'tests/elsewhere.spec.ts', code: "test('x', async () => {})" })
      return { success: true, message: '{}', iterations: 1, stopReason: 'done_called' }
    })
    queueRun({})
    queueRun({ writeFileForTestCase: tc })
    const logs: Array<[string, string]> = []
    await runGeneratorPhase({ ...makeCtx(), log: (level: string, msg: string) => { logs.push([level, msg]) } } as never, [tc], 'variant-1', makeCheckpoint())

    expect(logs.filter(([, msg]) => msg.startsWith('write · refused')).map(([, msg]) => msg)).toEqual([
      `write · refused · test: ${tc.name} · the write tool refused the script: it was written to the wrong file · writing it again`,
      `write · refused · test: ${tc.name} · the try ended without writing a script · writing it again`,
    ])
  })

  it('does not run the typecheck on the silent-done path (no spec on disk)', async () => {
    const tc = makeTestCase()
    // Attempt 1: silent-done (no file). Attempt 2: file written + clean.
    queueRun({})
    queueRun({ writeFileForTestCase: tc })

    const result = await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    // typeCheckSpec only runs when a spec is actually on disk — once.
    expect(hoisted.typeCheckSpy).toHaveBeenCalledTimes(1)
    expect(result.scriptsGenerated).toBe(1)
  })
})

// Covers the post-write data-contract gate retry. A spec that
// typechecks but breaks the test-data contract — most often a planned
// value hardcoded inline instead of read via `data.<key>` — is fed the
// violation back through the SAME retry loop the typecheck gate uses,
// instead of being discarded on the first slip (the production bug: one
// slip produced 0/1 scripts and dead-ended the run). After the budget is
// exhausted a still-violating spec fails terminally — unlike a typecheck
// error, a contract-breaking spec is NOT handed off to the executor.
describe('runGeneratorPhase — data-contract gate', () => {
  const hardcodeViolation = {
    ok: false,
    error: 'legacy-test-data: hardcodes the value "laser" inline — this is planned data field "searchKeyword"; reference data.searchKeyword instead',
    summary: 'The script failed its checks: a value that should come from its Test Data, or a retired helper',
  }

  it('retries when the spec hardcodes a planned value, then accepts the corrected spec', async () => {
    const tc = makeTestCase()
    queueRun({ writeFileForTestCase: tc })
    queueRun({ writeFileForTestCase: tc })
    // Attempt 1's spec violates the contract; everything after (the
    // corrected re-emission AND the post-loop authority check) falls back
    // to the accepting default.
    hoisted.contractQueue.push(hardcodeViolation)

    const result = await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    expect(hoisted.runCallCount.value).toBe(2)
    expect(result.scriptsGenerated).toBe(1)
    expect(result.generationFailed).toEqual([])
    expect(hoisted.markBlockedSpy).not.toHaveBeenCalled()
  })

  it('feeds the contract violation into the corrective retry prompt', async () => {
    const tc = makeTestCase()
    queueRun({ writeFileForTestCase: tc })
    queueRun({ writeFileForTestCase: tc })
    hoisted.contractQueue.push(hardcodeViolation)

    await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    expect(hoisted.promptLog).toHaveLength(2)
    // Attempt 1 is the clean prompt; attempt 2 carries the contract
    // corrective addendum, with the specific violation embedded.
    expect(hoisted.promptLog[0]).not.toMatch(/was rejected/)
    expect(hoisted.promptLog[1]).toMatch(/the spec you wrote on the previous attempt was rejected/)
    expect(hoisted.promptLog[1]).toContain('searchKeyword')
    expect(hoisted.promptLog[1]).toContain('data.searchKeyword')
  })

  it('fails terminally (no script, no handoff) when the contract still breaks after the budget', async () => {
    const tc = makeTestCase()
    queueRun({ writeFileForTestCase: tc })
    queueRun({ writeFileForTestCase: tc })
    queueRun({ writeFileForTestCase: tc })
    // Every verdict — across all attempts AND the post-loop authority
    // check — is a violation.
    hoisted.contractDefault = hardcodeViolation

    const result = await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    // The loop ran the full budget retrying the contract slip.
    expect(hoisted.runCallCount.value).toBe(3)
    // Terminal: no script persisted, reported as a generation failure
    // carrying the contract's summary, never its detail, which quotes the
    // script — and NOT handed off to the executor.
    expect(result.scriptsGenerated).toBe(0)
    expect(result.generationFailed).toHaveLength(1)
    expect(result.generationFailed[0].reason).toBe(hardcodeViolation.summary)
    expect(result.generationFailed[0].reason).not.toContain('laser')
    expect(hoisted.markBlockedSpy).not.toHaveBeenCalled()
  })
})

// A test made from a team's own, refused by the write check for the same
// plan checks twice in a row: the second refusal ends the tries, and the
// test ends as when the budget runs out. Compared by `refusedFor`, since the
// words quote each try's own code.
describe('runGeneratorPhase — a try refused for the same checks as the one before', () => {
  // As the real check gives them: a refusal by the `checks` gate says so.
  const refused = (error: string, refusedFor: string[]) => ({ ok: false, error, summary: "The script failed its checks: it doesn't keep the team's checks", refusedFor, ...(error.startsWith('checks:') ? { refusedTeamChecks: true } : {}) })
  const missingA = (code: string) => refused(`checks: no step is titled "A"; ${code} is in no check's step`, ['an assertion in no step', 'missing A\n1'])
  const write = async (tries: number) => {
    const tc = makeTestCase()
    for (let i = 0; i < tries; i++) queueRun({ writeFileForTestCase: tc })
    const logs: string[] = []
    const ctx = makeCtx()
    ctx.log = (level, msg) => { logs.push(`${level}: ${msg}`) }
    // Whether the script was on disk each time the write check read it.
    const onDisk: boolean[] = []
    hoisted.contractSpy.mockImplementation((file: string) => { onDisk.push(fs.existsSync(file)) })
    try {
      const result = await runGeneratorPhase(ctx, [tc], 'variant-1', makeCheckpoint())
      return { result, logs, onDisk }
    } finally {
      hoisted.contractSpy.mockReset()
    }
  }

  it('stops after the second, keeps the script on disk for the last check, and ends as a spent budget does', async () => {
    hoisted.contractQueue.push(missingA("expect(page.getByRole('list'))"), missingA("expect(page.locator('ul'))"))
    hoisted.contractDefault = missingA("expect(page.locator('ul'))")
    const { result, logs, onDisk } = await write(3)
    expect(hoisted.runCallCount.value).toBe(2)
    // Each try's check, then the check after the loop, which still finds it.
    expect(onDisk).toEqual([true, true, true])
    expect(result.scriptsGenerated).toBe(0)
    expect(result.generationFailed).toEqual([{ name: makeTestCase().name, reason: missingA("expect(page.locator('ul'))").summary }])
    expect(hoisted.markBlockedSpy).not.toHaveBeenCalled()
    expect(logs).toContain(`warn: write · refused · test: ${makeTestCase().name} · sent back again for the same checks · no more tries`)
  })

  it('goes on to the budget when a try is refused for other checks', async () => {
    hoisted.contractQueue.push(missingA('x'), refused('checks: no step is titled "B"', ['missing B\n1']), refused('checks: no step is titled "A"', ['missing A\n1']))
    hoisted.contractDefault = refused('checks: no step is titled "A"', ['missing A\n1'])
    const { result } = await write(3)
    expect(hoisted.runCallCount.value).toBe(3)
    expect(result.scriptsGenerated).toBe(0)
  })

  it('goes on when the second also has a type error', async () => {
    hoisted.contractQueue.push(missingA('x'), missingA('x'))
    hoisted.typeCheckQueue.push({ ok: true, diagnostics: [] }, { ok: false, diagnostics: [{ line: 3, column: 5, code: 'TS2339', message: "Property 'nope' does not exist" }] })
    const { result } = await write(3)
    expect(hoisted.runCallCount.value).toBe(3)
    expect(result.scriptsGenerated).toBe(1)
  })

  it('compares only tries in a row: one that writes no script in between starts it over', async () => {
    vi.stubEnv('GENERATOR_RETRY_BUDGET', '5')
    try {
      const tc = makeTestCase()
      queueRun({ writeFileForTestCase: tc })
      queueRun({})
      for (let i = 0; i < 3; i++) queueRun({ writeFileForTestCase: tc })
      // Refused for other checks than the team's, so no try is a repair.
      hoisted.contractDefault = refused('cleanup: no note before the save', ['gate cleanup'])
      hoisted.contractQueue.push(refused('cleanup: no note before the save', ['gate cleanup']))
      await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())
      // Refused, no script, refused: that starts it over. Refused again: stop.
      expect(hoisted.runCallCount.value).toBe(4)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('stops when the repair after a refusal for the team\'s checks writes nothing', async () => {
    const tc = makeTestCase()
    queueRun({ writeFileForTestCase: tc })
    queueRun({})
    queueRun({ writeFileForTestCase: tc })
    hoisted.contractDefault = missingA('x')
    await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())
    expect(hoisted.runCallCount.value).toBe(2)
  })

  it('never stops a test with no plan checks, whose refusals say nothing of them', async () => {
    hoisted.contractDefault = { ok: false, error: 'legacy-test-data: hardcodes the value "laser"' }
    const { result } = await write(3)
    expect(hoisted.runCallCount.value).toBe(3)
    expect(result.scriptsGenerated).toBe(0)
  })
})

// A test made from a team's own whose script doesn't keep the team's checks
// is repaired, not written again: the next try gets the script and every
// reason, in the same browser session, and a repair that writes nothing ends
// the tries. Writing it again from scratch explored the whole app and often
// wrote nothing, try after try. Through the real write check.
describe("runGeneratorPhase — repairing a script that doesn't keep the team's checks", () => {
  const kept = (): TestCaseRow => ({
    ...makeTestCase(), keepsAllChecks: true,
    mcpSteps: [{ perform: 'a', expect: [{ kind: 'freeform', text: 'The box is checked' }, { kind: 'freeform', text: 'Two show' }] }],
  })
  const step = (title: string, body: string) => `  await test.step('${title}', async () => {\n    ${body}\n  })`
  const written = (...steps: string[]) => `import { test, expect } from '@playwright/test'\ntest('T', async ({ page }) => {\n${steps.join('\n')}\n})\n`
  const box = step('The box is checked', "await expect(page.locator('#box')).toBeChecked()")
  const two = step('Two show', "await expect(page.locator('p')).toHaveCount(2)")
  const act = "  await page.goto('/')\n  await page.locator('#a').click()"
  // Leaves out the team's second check.
  const MISSING = written(act, box)
  const FIXED = written(act, box, two)
  const run = async (runUser?: AgentContext['runUser']) => {
    hoisted.realContract.value = true
    // Only this run's runners, for `setupRefusal`.
    hoisted.runnerOpts.length = 0
    const logs: string[] = []
    const ctx = { ...makeCtx(), ...(runUser ? { runUser } : {}) }
    ctx.log = (level, msg) => { logs.push(`${level}: ${msg}`) }
    const checkpoint = makeCheckpoint()
    const result = await runGeneratorPhase(ctx, [kept()], 'variant-1', checkpoint)
    return { result, logs, checkpoint }
  }
  const setupRefusal = (i: number) =>
    (hoisted.runnerOpts[i] as { toolPreconditions?: Record<string, (args: Record<string, unknown>) => string | null> }).toolPreconditions?.generator_setup_page

  it('gives try 2 the refused script and the exact reasons, refuses a new setup, and saves the fixed script', async () => {
    const tc = kept()
    queueRun({ writeFileForTestCase: tc, code: MISSING })
    // The repair finds the empty file the refused script left, and writes.
    let foundEmpty: boolean | undefined
    hoisted.runQueue.push(async () => {
      const file = path.join(runDir, tc.file!)
      foundEmpty = fs.existsSync(file) ? fs.statSync(file).size === 0 : undefined
      fs.writeFileSync(file, FIXED)
      return { success: true, message: '{}', iterations: 1, stopReason: 'done_called' }
    })
    // A run user of its own, as a fenced install has. Here it is this
    // process's own id, so the server makes the file without handing it over.
    const { result } = await run({ user: { uid: process.getuid!(), gid: process.getgid!(), home: runDir }, release: async () => undefined, connectionsRefused: async () => 0 })

    expect(hoisted.runCallCount.value).toBe(2)
    expect(result.scriptsGenerated).toBe(1)
    const repair = hoisted.promptLog[1]!
    // The prompt builder was told this try is a repair; the first wasn't.
    const repairFlags = hoisted.buildGeneratorUserPromptSpy.mock.calls.slice(-2).map(call => (call[0] as { testCase: { repair?: boolean } }).testCase.repair)
    expect(repairFlags).toEqual([undefined, true])
    // Every reason the check gave, and the script itself, quoted as outside text.
    expect(repair).toMatch(/checks: .*Two show/)
    expect(repair).toContain('<<<OUTSIDE TEXT: the rejected script>>>')
    expect(repair).toContain(MISSING.trim())
    expect(repair).toContain('Do NOT run the whole test again')
    expect(repair).not.toContain('re-run the test steps and call `done` again')
    // A step the fix changes is tried in the browser and reported again:
    // a changed step nobody saw work is never saved.
    expect(repair).toContain('When the fix changes what a step does or checks, try that step in the browser first and see it work')
    expect(repair).toContain('call `update_plan` again before `done`')
    expect(repair).not.toMatch(/browser tool only/)
    // Both tries may set the page up: the repair, to reach a step it changed.
    expect(setupRefusal(0)).toBeUndefined()
    expect(setupRefusal(1)).toBeUndefined()
    // The script stays out of the logs.
    expect(hoisted.doNotLogged).toHaveLength(1)
    expect(hoisted.doNotLogged[0]).toContain(MISSING.trim())
    // The server made the file again between the tries, empty, for the
    // browser tool, which runs as the run's user and can't make it.
    expect(hoisted.specPreparedAfterRuns).toContain(1)
    expect(foundEmpty).toBe(true)
  })

  it('names the step whose check the script dropped on the sent-back line, never the check', async () => {
    hoisted.realContract.value = true
    const tc: TestCaseRow = {
      ...kept(),
      mcpSteps: [{ perform: 'a', expect: [{ kind: 'freeform', text: 'The box is checked' }] }, { perform: 'b', expect: [{ kind: 'freeform', text: 'Two show' }] }],
    }
    queueRun({ writeFileForTestCase: tc, code: MISSING })
    queueRun({ writeFileForTestCase: tc, code: FIXED })
    const logs: string[] = []
    const ctx = makeCtx()
    ctx.log = (level, msg) => { logs.push(`${level}: ${msg}`) }
    await runGeneratorPhase(ctx, [tc], 'variant-1', makeCheckpoint())

    const sent = logs.filter(l => l.includes('write · refused'))
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatch(/^warn: write · refused · test: .* · the script failed its checks: it doesn't keep the team's checks · dropped the checks in step 2 · trying a repair of this script$/)
    expect(sent[0]).not.toContain('Two show')
  })

  it('ends the tries when try 2 writes nothing, leaves no script, and records why', async () => {
    const tc = kept()
    queueRun({ writeFileForTestCase: tc, code: MISSING })
    queueRun({})
    queueRun({ writeFileForTestCase: tc, code: FIXED })
    const { result, logs, checkpoint } = await run()

    expect(hoisted.runCallCount.value).toBe(2)
    expect(result.scriptsGenerated).toBe(0)
    // Nothing on disk for Playwright to find.
    expect(fs.existsSync(path.join(runDir, tc.file!))).toBe(false)
    const reason = result.generationFailed[0]!.reason
    expect(reason).toMatch(/^The script failed its checks: .*\. No repaired script was written\.$/)
    expect(reason.endsWith(REPAIR_NOT_WRITTEN)).toBe(true)
    expect(checkpoint.checkpoint).toHaveBeenCalledWith(expect.objectContaining({ testCaseId: tc._id, status: 'failed', data: { error: reason } }))
    // The first try was sent back for the team's checks, so the next repairs it.
    expect(logs).toContainEqual(expect.stringMatching(new RegExp(`^warn: write · refused · test: ${tc.name} · the script failed its checks: .* · trying a repair of this script$`)))
    expect(logs).toContain(`warn: write · refused · test: ${tc.name} · the repair wrote no script · no more tries`)
    expect(logs).toContainEqual(expect.stringMatching(new RegExp(`^warn: write · not-written · test: ${tc.name} · the script failed its checks: .*\\. No repaired script was written\\. · run it again, and if it's refused again, edit the test's plan$`)))
    // Failed as a refused script, not as a silent done: not blocked.
    expect(hoisted.markBlockedSpy).not.toHaveBeenCalled()
  })

  it('tells a repair with a type error too to fix and write, never to run the steps again', async () => {
    const tc = kept()
    queueRun({ writeFileForTestCase: tc, code: MISSING })
    queueRun({ writeFileForTestCase: tc, code: FIXED })
    hoisted.typeCheckQueue.push({ ok: false, diagnostics: [{ line: 3, column: 5, code: 'TS2339', message: "Property 'nope' does not exist" }] })
    const { result } = await run()
    expect(result.scriptsGenerated).toBe(1)
    const repair = hoisted.promptLog[1]!
    expect(repair).toContain('does NOT typecheck')
    expect(repair).toContain('<<<OUTSIDE TEXT: the rejected script>>>')
    expect(repair).not.toContain('re-run the test steps and call `done` again')
  })

  it('saves a repaired script once the repair sees the step it changed work in the app', async () => {
    const tc = kept()
    /** A try that reports its plan through the real update_plan handler,
     * then writes `code`. */
    const reportAndWrite = (code: string, seen: boolean) => hoisted.runQueue.push(async () => {
      const handler = (hoisted.runnerOpts.at(-1) as { additionalToolHandler: (name: string, args: unknown) => Promise<string> }).additionalToolHandler
      await handler('update_plan', { plan: { summary: 's', finalVerdict: 'partial', items: [
        { id: 'count', category: 'assertion', hypothesis: 'Two paragraphs show', approach: "toHaveCount(2) on 'p'", status: 'tried', step: 1, mcpVerifiedDuringExploration: seen, ...(seen ? {} : { seenInApp: 'Only one paragraph shows.', outcomeNotes: 'Wrote the count without seeing it.' }) },
        { id: 'gone', category: 'selector', hypothesis: 'An old locator', approach: '#old', status: 'failed', outcomeNotes: 'Resolved to nothing.' },
      ] } })
      const file = path.join(runDir, tc.file!)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, code)
      return { success: true, message: '{}', iterations: 1, stopReason: 'done_called' }
    })
    // Try 1 leaves out a check and never saw its step work. The repair
    // adds the check, tries the step in the browser, and sees it work.
    reportAndWrite(MISSING, false)
    reportAndWrite(FIXED, true)
    const { result } = await run()
    expect(hoisted.runCallCount.value).toBe(2)
    expect(hoisted.promptLog[1]).toContain('try that step in the browser first and see it work')
    // The repair gets the report the last try sent, to send again with
    // only its changed steps' items changed.
    const repair = hoisted.promptLog[1]!
    expect(repair).toContain("<<<OUTSIDE TEXT: the last attempt's report>>>")
    expect(repair).toContain('"seenInApp": "Only one paragraph shows."')
    expect(repair).toContain('"id": "gone"')
    expect(repair).toContain('keep each item for a step you did not change as it is')
    expect(result.scriptsGenerated).toBe(1)
    expect(hoisted.markBlockedSpy).not.toHaveBeenCalled()
    // The report stays out of the logs, with the script.
    expect(hoisted.doNotLogged.at(-1)).toContain("the last attempt's report")
  })

  it("lets a repair set the page up again when a changed step isn't on the page the browser shows", async () => {
    const tc = kept()
    queueRun({ writeFileForTestCase: tc, code: MISSING })
    // The repair finds the browser elsewhere: its setup call goes through
    // untouched, and it writes the fixed script.
    let setupAllowed: boolean | undefined
    hoisted.runQueue.push(async () => {
      setupAllowed = setupRefusal(1) === undefined
      const file = path.join(runDir, tc.file!)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, FIXED)
      return { success: true, message: '{}', iterations: 1, stopReason: 'done_called' }
    })
    const { result } = await run()
    expect(setupAllowed).toBe(true)
    // The repair is told how to get to the step, with the call filled in.
    expect(hoisted.promptLog[1]).toContain("If the browser is not where that step starts, get it there first, as the test's instructions say")
    const repairCtx = hoisted.buildGeneratorUserPromptSpy.mock.calls.at(-1)![0] as { testCase: { repair?: boolean; setUp?: boolean } }
    expect(repairCtx.testCase).toMatchObject({ repair: true })
    expect(repairCtx.testCase.setUp).toBeUndefined()
    expect(result.scriptsGenerated).toBe(1)
  })

  it('keeps the current tries for a test not made from a team\'s own', async () => {
    const tc = makeTestCase()
    queueRun({ writeFileForTestCase: tc, code: "import { test, expect } from '@playwright/test'\ntest('x', async ({ page }) => { await page.goto('/'); await page.locator('#a').click(); await expect(page.locator('body')).toBeVisible() })\n" })
    queueRun({})
    queueRun({})
    hoisted.realContract.value = true
    await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())
    expect(hoisted.runCallCount.value).toBe(3)
    expect(hoisted.promptLog[1]).toContain('re-run the test steps and call `done` again')
  })
})

// A spec that picks a record by a name neither the plan nor Test Data
// gives is one environment's data. The writer gets ONE retry naming it,
// then the script is kept and the value logged.
describe('runGeneratorPhase — values outside the plan and Test Data', () => {
  const spec = (pick: string) =>
    `import { test, expect } from '@playwright/test'\ntest('x', async ({ page }) => {\n  await page.goto('/')\n  const data = await readData('tc-1')\n  await ${pick}.click()\n})\n`
  const byName = spec("page.getByRole('row', { name: 'Pat Kim' })")
  const byPosition = spec("page.getByRole('row').first()")

  it('retries once, naming the value, and keeps the corrected spec', async () => {
    const tc = makeTestCase()
    queueRun({ writeFileForTestCase: tc, code: byName })
    queueRun({ writeFileForTestCase: tc, code: byPosition })

    const result = await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    expect(hoisted.runCallCount.value).toBe(2)
    expect(hoisted.promptLog[1]).toContain(`"Pat Kim", picked by name with getByRole('row')`)
    expect(hoisted.promptLog[1]).toContain('add_test_data_field')
    expect(result.scriptsGenerated).toBe(1)
  })

  it('keeps the script after the one retry, and logs how many values, not what they are', async () => {
    const tc = makeTestCase()
    queueRun({ writeFileForTestCase: tc, code: byName })
    queueRun({ writeFileForTestCase: tc, code: byName })
    queueRun({ writeFileForTestCase: tc, code: byName })
    const ctx = makeCtx()
    const logs: Array<{ level: string; msg: string }> = []
    ctx.log = (level, msg) => { logs.push({ level, msg }) }

    const result = await runGeneratorPhase(ctx, [tc], 'variant-1', makeCheckpoint())

    expect(hoisted.runCallCount.value).toBe(2)
    expect(result.scriptsGenerated).toBe(1)
    expect(logs).toContainEqual({
      level: 'warn',
      msg: `Kept ${tc.file} for "${tc.name}", though it still uses 1 value(s) that aren't in its plan or Test Data`,
    })
    expect(logs.filter(l => l.msg.includes('Pat Kim'))).toEqual([])
  })

  it("does not retry for a name the team's own code looks for", async () => {
    const tc: TestCaseRow = { ...makeTestCase(), sourceChecks: [{ words: 'The row shows', code: "expect(page.getByRole('row', { name: 'Pat Kim' })).toBeVisible()" }] }
    queueRun({ writeFileForTestCase: tc, code: byName })

    await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    expect(hoisted.runCallCount.value).toBe(1)
  })

  it('names it beside a type error and what the write check found, in one retry', async () => {
    const tc = makeTestCase()
    const refused = { ok: false, error: 'checks: no step is titled "A"' }
    queueRun({ writeFileForTestCase: tc, code: byName })
    queueRun({ writeFileForTestCase: tc, code: byName })
    hoisted.typeCheckQueue.push({ ok: false, diagnostics: [{ line: 3, column: 5, code: 'TS2339', message: "Property 'nope' does not exist" }] })
    hoisted.contractQueue.push(refused)

    const result = await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    expect(hoisted.promptLog[1]).toContain('TS2339')
    expect(hoisted.promptLog[1]).toContain('no step is titled "A"')
    expect(hoisted.promptLog[1]).toContain('"Pat Kim", picked by name')
    // The one retry for the value is used, so the second script is kept.
    expect(hoisted.runCallCount.value).toBe(2)
    expect(result.scriptsGenerated).toBe(1)
  })

  it('leaves no refused script behind for a retry that writes none, and keeps one with only a type error', async () => {
    const tc = makeTestCase()
    const diagnostics = [{ line: 3, column: 5, code: 'TS2339', message: "Property 'nope' does not exist" }]
    queueRun({ writeFileForTestCase: tc })
    queueRun({})
    queueRun({ writeFileForTestCase: tc })
    hoisted.typeCheckQueue.push({ ok: false, diagnostics })
    hoisted.contractQueue.push({ ok: false, error: 'checks: no step is titled "A"' })
    await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())
    expect(hoisted.promptLog[2]).toContain('no spec file was written')

    hoisted.promptLog.length = 0
    const other = { ...makeTestCase(), file: 'tests/other.spec.ts' }
    queueRun({ writeFileForTestCase: other })
    queueRun({})
    hoisted.typeCheckQueue.push({ ok: false, diagnostics })
    const result = await runGeneratorPhase(makeCtx(), [other], 'variant-1', makeCheckpoint())
    expect(hoisted.promptLog).toHaveLength(2)
    expect(result.scriptsGenerated).toBe(1)
  })

  it('does not retry for a name the plan gives', async () => {
    const tc: TestCaseRow = { ...makeTestCase(), mcpSteps: [{ perform: 'Open the request for Pat Kim', expect: [] }] }
    queueRun({ writeFileForTestCase: tc, code: byName })

    const result = await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    expect(hoisted.runCallCount.value).toBe(1)
    expect(result.scriptsGenerated).toBe(1)
  })

  it('retries for the day of a Test Data date picked as fixed text, even when the plan names the date', async () => {
    const tc: TestCaseRow = {
      ...makeTestCase(),
      mcpSteps: [{ perform: 'Choose November 20, 2026 from the date picker calendar', expect: [] }],
      plannedDataFields: [{ key: 'dateValue', value: '11/20/2026', source: 'fill' }],
    }
    queueRun({ writeFileForTestCase: tc, code: spec("page.getByRole('cell', { name: '20', exact: true })") })
    queueRun({ writeFileForTestCase: tc, code: byPosition })

    await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    expect(hoisted.runCallCount.value).toBe(2)
    expect(hoisted.promptLog[1]).toContain(
      `"20", picked by name with getByRole('cell'), though it is only part of the Test Data value "11/20/2026"`)
  })
})

describe('runGeneratorPhase — the test it is writing, for the live run card', () => {
  it('names each test with its place in the list, then clears it', async () => {
    const first = { ...makeTestCase(), _id: 'tc-1', name: 'First', file: 'tests/first.spec.ts' }
    const second = { ...makeTestCase(), _id: 'tc-2', name: 'Second', file: 'tests/second.spec.ts' }
    queueRun({ writeFileForTestCase: first })
    queueRun({ writeFileForTestCase: second })
    const ctx = makeCtx()
    const seen: unknown[] = []
    ctx.onProgress = (p) => { if (p.currentTest) seen.push({ ...p.currentTest }) }

    await runGeneratorPhase(ctx, [first, second], 'variant-1', makeCheckpoint())

    // Deduped: a step may report the same test more than once.
    const distinct = seen.filter((t, i) => JSON.stringify(t) !== JSON.stringify(seen[i - 1]))
    expect(distinct).toEqual([
      { name: 'First', position: 1, total: 2, activity: 'writing' },
      { name: 'Second', position: 2, total: 2, activity: 'writing' },
    ])
    expect(ctx.progress.currentTest).toBeUndefined()
  })
})

describe('runGeneratorPhase — the write stage\'s last line', () => {
  it('says how many tests were written, of how many', async () => {
    const tc = makeTestCase()
    queueRun({ writeFileForTestCase: tc })
    const logs: Array<[string, string]> = []
    await runGeneratorPhase({ ...makeCtx(), log: (level: string, msg: string) => { logs.push([level, msg]) } } as never, [tc], 'variant-1', makeCheckpoint())
    expect(logs).toContainEqual(['info', 'write · done · wrote 1 of 1 test'])
  })

  it('counts a test that couldn\'t be written', async () => {
    const tc = makeTestCase()
    hoisted.contractDefault = { ok: false, error: 'skip: x', summary: 'The script failed its checks: it skips a test or a step' } as never
    try {
      for (let i = 0; i < 3; i++) queueRun({ writeFileForTestCase: tc })
      const logs: Array<[string, string]> = []
      const result = await runGeneratorPhase({ ...makeCtx(), log: (level: string, msg: string) => { logs.push([level, msg]) } } as never, [tc], 'variant-1', makeCheckpoint())
      expect(result.generationFailed).toHaveLength(1)
      expect(logs).toContainEqual(['info', 'write · done · wrote 0 of 1 test · 1 test not written'])
    } finally {
      hoisted.contractDefault = { ok: true } as never
    }
  })
})

describe('runGeneratorPhase — saved prerequisite tests', () => {
  it('puts the saved prerequisite tests the pass needs in the run folder before the setup check', async () => {
    prereqWrites.calls.length = 0
    const tc = makeTestCase()
    queueRun({ writeFileForTestCase: tc })
    const ctx = makeCtx()

    await runGeneratorPhase(ctx, [tc], 'variant-1', makeCheckpoint())

    expect(prereqWrites.calls).toEqual([[[tc._id], (ctx as { runDir: string }).runDir, { standIns: false }]])
  })
})

describe('runGeneratorPhase — a prerequisite further up the chain with no script', () => {
  it('blocks the test, naming the prerequisite, through the real walk', async () => {
    // "Make the employee active" is saved and gets copied in; "Create an
    // employee", above it, has no script and is not in this pass.
    const create = { ...makeTestCase(), _id: 'tc-create', name: 'Create an employee', type: 'test', stateId: 'employee:exists', file: 'tests/create-an-employee.spec.ts' } as TestCaseRow
    const active = { ...makeTestCase(), _id: 'tc-active', name: 'Make the employee active', type: 'test', stateId: 'employee:active', dependencies: ['tc-create'], file: 'tests/make-the-employee-active.spec.ts' } as TestCaseRow
    const terminate = { ...makeTestCase(), _id: 'tc-terminate', name: 'Terminate an employee', type: 'test', dependencies: ['tc-active'], file: 'tests/terminate-an-employee.spec.ts' } as TestCaseRow
    hoisted.testCaseFindByPlanResult = [create, active, terminate] as never
    hoisted.planFindResult = { _id: 'plan-1' }
    prereqWrites.savedScripts = [{ _id: 'sc-active', testCaseId: 'tc-active', name: active.name, scriptCode: "test('Make the employee active', () => {})" }]
    try {
      const logs: Array<[string, string]> = []
      const result = await runGeneratorPhase({ ...makeCtx(), log: (level: string, msg: string) => { logs.push([level, msg]) } } as never, [terminate], 'variant-1', makeCheckpoint())

      expect(result.scriptsGenerated).toBe(0)
      // The run log says it in fixed words, and the stage ends with its count.
      expect(logs).toContainEqual(['warn', "write · not-written · test: Terminate an employee · a setup step or prerequisite test it needs isn't ready · get that test written first (Resume Tests writes it), then run again"])
      expect(logs.at(-1)).toEqual(['info', 'write · done · wrote 0 of 1 test · 1 test not written'])
      expect(fs.existsSync(path.join(runDir, 'tests/make-the-employee-active.spec.ts'))).toBe(true)
      const blocked = hoisted.markBlockedSpy.mock.calls.find((c: unknown[]) => c[0] === terminate._id) as unknown as [string, string, string]
      expect(blocked[1]).toBe('This test needs a prerequisite test that is not ready: "Create an employee" is a prerequisite test with no saved script yet, and Resume Tests writes it.')
      expect(blocked[2]).toBe('generation')
    } finally {
      prereqWrites.savedScripts = []
    }
  })

  it('blocks a test a deleted prerequisite test cut off, through another test, with no model call', async () => {
    // "Make the employee active" lost its link to a deleted "Create an
    // employee" and carries the note; "Terminate an employee" needs it.
    const active = { ...makeTestCase(), _id: 'tc-active', name: 'Make the employee active', type: 'test', stateId: 'employee:active', dependencies: [], deletedPrerequisites: [{ stateId: 'employee:exists', name: 'Create an employee' }], file: 'tests/make-the-employee-active.spec.ts' } as unknown as TestCaseRow
    const terminate = { ...makeTestCase(), _id: 'tc-terminate', name: 'Terminate an employee', type: 'test', dependencies: ['tc-active'], file: 'tests/terminate-an-employee.spec.ts' } as TestCaseRow
    const search = { ...makeTestCase(), _id: 'tc-search', name: 'Search the employee list', type: 'test', file: 'tests/search.spec.ts' } as TestCaseRow
    hoisted.testCaseFindByPlanResult = [active, terminate, search] as never
    hoisted.planFindResult = { _id: 'plan-1' }
    // Only "Search the employee list" reaches the model; a model call for
    // either cut-off test would find the run queue empty and throw.
    queueRun({ writeFileForTestCase: search })

    const result = await runGeneratorPhase(makeCtx(), [active, terminate, search], 'variant-1', makeCheckpoint())

    expect(result.scriptsGenerated).toBe(1)
    // Blocked through the notes' sync, the one place that writes and words
    // that block, never by writing the block itself.
    expect(hoisted.syncDeletedSpy.mock.calls).toEqual([['variant-1', ['tc-active']], ['variant-1', ['tc-terminate']]])
    expect(hoisted.markBlockedSpy.mock.calls.filter((c: unknown[]) => c[0] === 'tc-active' || c[0] === 'tc-terminate')).toEqual([])
    expect(result.generationFailed.map(f => f.name).sort()).toEqual(['Make the employee active', 'Terminate an employee'])
  })

  it('writes a test whose saved, passing prerequisite is copied into the run', async () => {
    const active = { ...makeTestCase(), _id: 'tc-active', name: 'Make the employee active', type: 'test', stateId: 'employee:active', file: 'tests/make-the-employee-active.spec.ts' } as TestCaseRow
    const terminate = { ...makeTestCase(), _id: 'tc-terminate', name: 'Terminate an employee', type: 'test', dependencies: ['tc-active'], file: 'tests/terminate-an-employee.spec.ts' } as TestCaseRow
    hoisted.testCaseFindByPlanResult = [active, terminate] as never
    hoisted.planFindResult = { _id: 'plan-1' }
    prereqWrites.savedScripts = [{ _id: 'sc-active', testCaseId: 'tc-active', name: active.name, scriptCode: "test('Make the employee active', () => {})" }]
    queueRun({ writeFileForTestCase: terminate })
    try {
      const result = await runGeneratorPhase(makeCtx(), [terminate], 'variant-1', makeCheckpoint())

      expect(fs.existsSync(path.join(runDir, 'tests/make-the-employee-active.spec.ts'))).toBe(true)
      expect(hoisted.markBlockedSpy.mock.calls.find((c: unknown[]) => c[0] === terminate._id)).toBeUndefined()
      expect(result.scriptsGenerated).toBe(1)
    } finally {
      prereqWrites.savedScripts = []
    }
  })

  it('writes a test whose saved prerequisite has no declared file, found at the file it is copied to', async () => {
    const active = { ...makeTestCase(), _id: 'tc-active', name: 'Make the employee active', type: 'test', stateId: 'employee:active', file: undefined } as unknown as TestCaseRow
    const terminate = { ...makeTestCase(), _id: 'tc-terminate', name: 'Terminate an employee', type: 'test', dependencies: ['tc-active'], file: 'tests/terminate-an-employee.spec.ts' } as TestCaseRow
    hoisted.testCaseFindByPlanResult = [active, terminate] as never
    hoisted.planFindResult = { _id: 'plan-1' }
    prereqWrites.savedScripts = [{ _id: 'sc-active', testCaseId: 'tc-active', name: active.name, scriptCode: "test('Make the employee active', () => {})" }]
    queueRun({ writeFileForTestCase: terminate })
    try {
      const result = await runGeneratorPhase(makeCtx(), [terminate], 'variant-1', makeCheckpoint())

      // Copied to the file `specFileFor` gives it, and found there.
      expect(fs.existsSync(path.join(runDir, 'tests/make-the-employee-active.spec.ts'))).toBe(true)
      expect(hoisted.markBlockedSpy.mock.calls.find((c: unknown[]) => c[0] === terminate._id)).toBeUndefined()
      expect(result.scriptsGenerated).toBe(1)
    } finally {
      prereqWrites.savedScripts = []
    }
  })
})

describe('runGeneratorPhase — the step budget of each test it writes', () => {
  it('gives every test its full per-test budget, prerequisite tests included', async () => {
    // 2 tests, each needing a chain of 2 prerequisite tests: 6 tests in all.
    const row = (id: string, extra: Partial<TestCaseRow>) =>
      ({ ...makeTestCase(), _id: id, name: id, file: `tests/${id}.spec.ts`, type: 'test', ...extra }) as TestCaseRow
    const rows = [
      row('p1', { stateId: 'a:one' }), row('p2', { stateId: 'a:two', dependencies: ['p1'] }), row('t1', { dependencies: ['p2'] }),
      row('p3', { stateId: 'b:one' }), row('p4', { stateId: 'b:two', dependencies: ['p3'] }), row('t2', { dependencies: ['p4'] }),
    ]
    hoisted.testCaseFindByPlanResult = rows as never
    hoisted.planFindResult = { _id: 'plan-1' }
    hoisted.runnerOpts.length = 0
    // Queued in the order the generator writes them: chain order.
    for (const r of ['p1', 'p3', 'p2', 'p4', 't1', 't2']) queueRun({ writeFileForTestCase: rows.find(x => x._id === r)! })

    const result = await runGeneratorPhase(makeCtx(), rows, 'variant-1', makeCheckpoint())

    expect(result.scriptsGenerated).toBe(6)
    expect(hoisted.runnerOpts).toHaveLength(6)
    // `resolveGeneratorBudget` stands in at 50 per test.
    expect(hoisted.runnerOpts.every(o => o.maxIterations === 50)).toBe(true)
  })
})


describe('runGeneratorPhase — a step that hands a value on (ADR 0041)', () => {
  /** Queue a run whose writer reports a plan through the generator's own
   * update_plan handler, then writes the spec. */
  function queueRunReporting(tc: TestCaseRow, items: unknown[]) {
    hoisted.runQueue.push(async () => {
      const handler = (hoisted.runnerOpts.at(-1) as { additionalToolHandler: (name: string, args: unknown) => Promise<string> }).additionalToolHandler
      await handler('update_plan', { plan: { summary: 's', items, finalVerdict: 'partial' } })
      const filePath = path.join(runDir, tc.file!)
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.writeFileSync(filePath, "import { test, expect } from '@playwright/test'\ntest('x', async ({ page }) => { await page.goto('/') })\n")
      return { success: true, message: '{}', iterations: 1, stopReason: 'done_called' }
    })
  }
  const item = (id: string, extra: Record<string, unknown>) => ({
    id, category: 'selector', hypothesis: id, approach: id, status: 'tried', ...extra,
  })
  const handOnStep = item('hand-on', { mcpVerifiedDuringExploration: false, handsOn: 'employeeId', outcomeNotes: 'Handed the id on.' })

  it('saves the test though the hand-on step was not seen working, when it hands on one of its handOn fields', async () => {
    const tc: TestCaseRow = { ...makeTestCase(), stateId: 'employee:exists', plannedDataFields: [{ key: 'employeeId', source: 'handOn' }] }
    hoisted.runnerOpts.length = 0
    queueRunReporting(tc, [item('seen', { mcpVerifiedDuringExploration: true }), handOnStep])

    const result = await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    expect(result.scriptsGenerated).toBe(1)
  })

  it('does not save it when the key is not one of the test\'s handOn fields', async () => {
    const tc: TestCaseRow = { ...makeTestCase(), plannedDataFields: [{ key: 'employeeName', source: 'fill' }] }
    hoisted.runnerOpts.length = 0
    queueRunReporting(tc, [item('seen', { mcpVerifiedDuringExploration: true }), handOnStep])

    const result = await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())

    expect(result.scriptsGenerated).toBe(0)
  })
})

describe('runGeneratorPhase — setting a test up before exploring it (ADR 0041)', () => {
  const PAUSED = { isError: false, content: '### Paused at end of test. ready for interaction' }
  const row = (id: string, extra: Partial<TestCaseRow>) =>
    ({ ...makeTestCase(), _id: id, name: id, file: `tests/${id}.spec.ts`, type: 'test', ...extra }) as TestCaseRow
  const provider = row('create', { stateId: 'employee:exists' })
  /** A context whose generator sets tests up, with a pass counter of its
   * own. Its chains are read as the run reads them for its config, with
   * own copies for `runIds` (by default every test in the chains). */
  const ctxWithSetup = (runIds?: string[]) => {
    let n = 0
    const ctx = {
      ...makeCtx(),
      exploreSetup: {
        dataEnv: async () => ({ OTTOTESTER_RUN_ID: 'run-1', OTTOTESTER_RUN_TOKEN: 'tok' }),
        lockedOutRoles: new Set<string>(),
        nextPass: () => `explore-${++n}`,
        runChains: () => readRunChains('variant-1', (level, msg) => ctx.log(level, msg),
          runIds ?? [...setupStubs.chain.providers, ...setupStubs.chain.dependents].map(r => (r as { _id: string })._id)),
      },
    }
    return ctx
  }
  const passes = () => setupStubs.sessions.map(s => s.env?.OTTOTESTER_RUN_PASS).filter(Boolean)
  const setupCalls = () => setupStubs.callTool.mock.calls.filter(c => c[0] === 'generator_setup_page')

  beforeEach(() => {
    setupStubs.sessions.length = 0
    setupStubs.order.length = 0
    setupStubs.callTool.mockReset()
    setupStubs.callTool.mockImplementation(async (name: string) => {
      if (name === 'generator_setup_page') setupStubs.order.push('setup')
      return PAUSED
    })
    setupStubs.resolve.mockReset()
    setupStubs.resolve.mockResolvedValue({ kind: 'ok', values: {} })
    hoisted.runnerOpts.length = 0
    hoisted.planFindResult = { _id: 'plan-1' }
    setupStubs.chainFails = false
  })

  /** The run's chains: `create` provides `employee:exists`, and each of
   * `dependents` requires it. */
  function chainOf(...dependents: TestCaseRow[]) {
    setupStubs.chain = {
      providers: [{ _id: provider._id, name: provider.name, type: 'test', stateId: 'employee:exists', file: provider.file, dependencies: [], requires: [], fields: [] }],
      dependents: dependents.map(d => ({ _id: d._id, name: d.name, type: 'test', dependencies: [provider._id], file: d.file, ...(d.ownCopies ? { ownCopies: d.ownCopies } : {}) })),
    }
    hoisted.testCaseFindByPlanResult = [provider, ...dependents] as never
  }
  function queueWrite(tc: TestCaseRow, label = tc._id, opts: { write?: boolean } = {}) {
    hoisted.runQueue.push(async () => {
      setupStubs.order.push(`run:${label}`)
      if (opts.write !== false) {
        const filePath = path.join(runDir, tc.file!)
        fs.mkdirSync(path.dirname(filePath), { recursive: true })
        fs.writeFileSync(filePath, "import { test, expect } from '@playwright/test'\ntest('x', async ({ page }) => { await page.goto('/') })\n")
      }
      return { success: true, message: '{}', iterations: 1, stopReason: 'done_called' }
    })
  }

  it('runs the prerequisites before the model\'s first turn, explores with their values, and refuses a second setup call', async () => {
    const terminate = row('terminate', {
      dependencies: [provider._id],
      plannedDataFields: [{ key: 'employeeFirstName', source: 'fill', from: { stateId: 'employee:exists', key: 'employeeFirstName' } }],
    })
    chainOf(terminate)
    setupStubs.resolve.mockResolvedValue({ kind: 'ok', values: { employeeFirstName: 'AutoTest-x1' } })
    queueWrite(provider)
    queueWrite(terminate)

    const result = await runGeneratorPhase(ctxWithSetup() as never, [provider, terminate], 'variant-1', makeCheckpoint())

    expect(result.scriptsGenerated).toBe(2)
    // Only Terminate was set up, once, before its own turn, in explore-1.
    expect(setupStubs.order).toEqual(['run:create', 'setup', 'run:terminate'])
    expect(setupCalls()[0]![1]).toMatchObject({ project: 'Chromium · Requires employee:exists', seedFile: terminate.file })
    expect(passes()).toEqual(['explore-1'])
    expect(setupStubs.resolve).toHaveBeenCalledWith('run-1', 'terminate', 'explore-1', undefined)
    // The instructions say the page is ready and give the value to explore with.
    const promptCtx = hoisted.buildGeneratorUserPromptSpy.mock.calls.at(-1)![0] as { testCase: { setUp?: boolean; plannedDataFields?: Array<{ key: string; exploreValue?: string }> } }
    expect(promptCtx.testCase.setUp).toBe(true)
    expect(promptCtx.testCase.plannedDataFields).toEqual([expect.objectContaining({ key: 'employeeFirstName', exploreValue: 'AutoTest-x1' })])
    // The model's own setup call is refused.
    const preconditions = (hoisted.runnerOpts.at(-1) as { toolPreconditions?: Record<string, (args: Record<string, unknown>) => string | null> }).toolPreconditions!
    expect(preconditions.generator_setup_page!({})).toBe(SETUP_PAGE_REFUSAL)
    expect((hoisted.runnerOpts[0] as { toolPreconditions?: Record<string, unknown> }).toolPreconditions?.generator_setup_page).toBeUndefined()
  })

  it("doesn't set a test up again for a repair: the repair keeps the session and the values", async () => {
    const terminate = row('terminate', {
      dependencies: [provider._id],
      keepsAllChecks: true,
      plannedDataFields: [{ key: 'employeeFirstName', source: 'fill', from: { stateId: 'employee:exists', key: 'employeeFirstName' } }],
    })
    chainOf(terminate)
    setupStubs.resolve.mockResolvedValue({ kind: 'ok', values: { employeeFirstName: 'AutoTest-x1' } })
    // The prerequisite's two checks pass; Terminate's first try is refused.
    hoisted.contractQueue.push({ ok: true }, { ok: true }, { ok: false, error: 'checks: no step is titled "A"', summary: "The script failed its checks: it doesn't keep the team's checks", refusedFor: ['missing A'], refusedTeamChecks: true } as never)
    queueWrite(provider)
    queueWrite(terminate, 'try-1')
    queueWrite(terminate, 'repair')

    const result = await runGeneratorPhase(ctxWithSetup() as never, [provider, terminate], 'variant-1', makeCheckpoint())

    expect(result.scriptsGenerated).toBe(2)
    // Set up once, before the first try. The repair ran in that session.
    expect(setupStubs.order).toEqual(['run:create', 'setup', 'run:try-1', 'run:repair'])
    expect(passes()).toEqual(['explore-1'])
    // With the values that setup made.
    const promptCtx = hoisted.buildGeneratorUserPromptSpy.mock.calls.at(-1)![0] as { testCase: { plannedDataFields?: Array<{ key: string; exploreValue?: string }> } }
    expect(promptCtx.testCase.plannedDataFields).toEqual([expect.objectContaining({ key: 'employeeFirstName', exploreValue: 'AutoTest-x1' })])
    const preconditions = (hoisted.runnerOpts.at(-1) as { toolPreconditions?: Record<string, (args: Record<string, unknown>) => string | null> }).toolPreconditions!
    expect(preconditions.generator_setup_page!({})).toBe(REPAIR_SETUP_PAGE_REFUSAL)
  })

  it('gives every setup its own pass, across two tests that share a prerequisite and a retry', async () => {
    const terminate = row('terminate', { dependencies: [provider._id] })
    const rehire = row('rehire', { dependencies: [provider._id] })
    chainOf(terminate, rehire)
    queueWrite(provider)
    queueWrite(terminate, 'terminate-1', { write: false }) // no spec: retried
    queueWrite(terminate, 'terminate-2')
    queueWrite(rehire)

    const result = await runGeneratorPhase(ctxWithSetup() as never, [provider, terminate, rehire], 'variant-1', makeCheckpoint())

    expect(passes()).toEqual(['explore-1', 'explore-2', 'explore-3'])
    expect(result.setupBlockedTestCaseIds).toEqual([])
    expect(setupStubs.order).toEqual(['run:create', 'setup', 'run:terminate-1', 'setup', 'run:terminate-2', 'setup', 'run:rehire'])
  })

  it('blocks a test whose setup failed, before any model call, leaving no spec of its own', async () => {
    const terminate = row('terminate', { dependencies: [provider._id] })
    chainOf(terminate)
    // A script from an earlier run, which the run step must not run.
    fs.mkdirSync(path.dirname(path.join(runDir, terminate.file!)), { recursive: true })
    fs.writeFileSync(path.join(runDir, terminate.file!), '// the earlier script\n')
    setupStubs.callTool.mockImplementation(async () => ({
      isError: true,
      content: '  1 failed\n    [id=1] [project=Provides employee:exists] › tests\\create.spec.ts:3:1 › create \n  1 did not run',
    }))
    queueWrite(provider)

    // A model call for Terminate would find the run queue empty and throw.
    const result = await runGeneratorPhase(ctxWithSetup() as never, [provider, terminate], 'variant-1', makeCheckpoint())

    expect(result.scriptsGenerated).toBe(1)
    expect(hoisted.markBlockedSpy).toHaveBeenCalledWith(
      'terminate',
      'The prerequisite test "create" failed while setting up this test, so it wasn\'t explored.',
      'generation',
    )
    // Reported, so a Resume doesn't run its saved script instead.
    expect(result.setupBlockedTestCaseIds).toEqual(['terminate'])
    expect(fs.existsSync(path.join(runDir, terminate.file!))).toBe(false)
  })

  it('blocks a test that needs a prerequisite when the chains are unreadable, and explores the rest', async () => {
    const terminate = row('terminate', { dependencies: [provider._id] })
    const plain = row('search', {})
    chainOf(terminate)
    hoisted.testCaseFindByPlanResult = [provider, terminate, plain] as never
    setupStubs.chainFails = true
    fs.mkdirSync(path.dirname(path.join(runDir, terminate.file!)), { recursive: true })
    fs.writeFileSync(path.join(runDir, terminate.file!), '// the earlier script\n')
    queueWrite(provider)
    queueWrite(plain)

    const result = await runGeneratorPhase(ctxWithSetup() as never, [provider, terminate, plain], 'variant-1', makeCheckpoint())

    expect(result.scriptsGenerated).toBe(2)
    expect(hoisted.markBlockedSpy).toHaveBeenCalledWith('terminate', SETUP_FAILED_REASON, 'generation')
    expect(result.setupBlockedTestCaseIds).toEqual(['terminate'])
    expect(fs.existsSync(path.join(runDir, terminate.file!))).toBe(false)
    expect(setupCalls()).toHaveLength(0)
    expect(setupStubs.order).toEqual(['run:create', 'run:search'])
  })

  it('blocks a test with a Requires that a loop left with no run group, and logs the loop in its own words', async () => {
    const terminate = row('terminate', { dependencies: [provider._id] })
    chainOf(terminate)
    // The provider links to itself in the chains, so it requires the label
    // it provides: a loop, which groups nothing.
    const looped = setupStubs.chain.providers[0] as { dependencies: string[] }
    looped.dependencies = [provider._id]
    queueWrite(provider)
    const ctx = ctxWithSetup()
    const logs: Array<{ level: string; msg: string }> = []
    ctx.log = (level: string, msg: string) => { logs.push({ level, msg }) }

    // A model call for Terminate would find the run queue empty and throw.
    const result = await runGeneratorPhase(ctx as never, [provider, terminate], 'variant-1', makeCheckpoint())

    expect(result.scriptsGenerated).toBe(1)
    expect(hoisted.markBlockedSpy).toHaveBeenCalledWith('terminate', SETUP_FAILED_REASON, 'generation')
    expect(result.setupBlockedTestCaseIds).toEqual(['terminate'])
    expect(setupCalls()).toHaveLength(0)
    expect(setupStubs.order).toEqual(['run:create'])
    const warning = logs.find(l => l.level === 'warn' && /require each other/.test(l.msg))
    expect(warning).toBeDefined()
    expect(logs.some(l => l.msg === 'warn')).toBe(false)
  })

  it('sets a test with its own copy up in that copy and reads its values there, and one sharing the chain as before', async () => {
    const terminate = row('terminate', {
      dependencies: [provider._id],
      ownCopies: [{ stateId: 'employee:exists', details: [{ stateId: 'employee:exists', key: 'birthDate', value: '1970-05-01' }] }],
    })
    const update = row('update', { dependencies: [provider._id] })
    chainOf(terminate, update)
    queueWrite(provider)
    queueWrite(terminate)
    queueWrite(update)

    const result = await runGeneratorPhase(ctxWithSetup() as never, [provider, terminate, update], 'variant-1', makeCheckpoint())

    expect(result.setupBlockedTestCaseIds).toEqual([])
    expect(setupCalls().map(c => (c[1] as { project: string }).project)).toEqual([
      'Chromium · Requires employee:exists (copy for terminate)',
      'Chromium · Requires employee:exists',
    ])
    expect(setupStubs.resolve).toHaveBeenNthCalledWith(1, 'run-1', 'terminate', 'explore-1', 'terminate')
    expect(setupStubs.resolve).toHaveBeenNthCalledWith(2, 'run-1', 'update', 'explore-2', undefined)
  })

  it('runs no copy for a saved test that asks for one but isn\'t in the run', async () => {
    const update = row('update', { dependencies: [provider._id] })
    const fire = row('fire', { dependencies: [provider._id], ownCopies: [{ stateId: 'employee:exists' }] })
    chainOf(update, fire)
    queueWrite(provider)
    queueWrite(update)
    const ctx = ctxWithSetup([provider._id, update._id])

    await runGeneratorPhase(ctx as never, [provider, update], 'variant-1', makeCheckpoint())

    expect(setupCalls().map(c => (c[1] as { project: string }).project)).toEqual(['Chromium · Requires employee:exists'])
    const { groups } = await ctx.exploreSetup.runChains()
    expect(groups.some(g => g.copy)).toBe(false)
    expect(groups.find(g => g.name === 'Requires employee:exists')!.dependsOn).toEqual(['Provides employee:exists'])
  })

  it.each([
    ['signs in for it first', [] as string[]],
    ['is blocked when its role is locked out', ['Admin']],
    ['is not blocked by a lockout of a role it doesn\'t sign in as', ['Auditor']],
  ])('reads the chains again before each setup: a prerequisite written in this pass that opens another session %s', async (_case, lockedOut) => {
    const terminate = row('terminate', { dependencies: [provider._id] })
    chainOf(terminate)
    queueWrite(provider)
    queueWrite(terminate)
    const ctx = ctxWithSetup()
    for (const role of lockedOut) ctx.exploreSetup.lockedOutRoles.add(role)
    const first = await ctx.exploreSetup.runChains()
    const group = first.groups.find(g => g.requires.length > 0)!
    const step = { name: 'Sign in as Admin', file: 'tests/_fixtures/admin.spec.ts', dependsOn: [], testCaseId: 's-admin', stepName: 'Log in', role: 'Admin' }
    fs.mkdirSync(path.join(runDir, 'tests', '_fixtures'), { recursive: true })
    fs.writeFileSync(path.join(runDir, step.file), "test('Log in', () => {})")
    // What the run's config holds once the provider is written: its script
    // opens the Admin session.
    const after = {
      ...first,
      signIns: [step],
      groups: first.groups.map(g => (g === group ? { ...g, name: `${g.name} (written again)` } : { ...g, dependsOn: ['Sign in as Admin'], signIns: ['s-admin'] })),
    }
    ctx.exploreSetup.runChains = async () => (setupStubs.order.includes('run:create') ? after : first)

    const result = await runGeneratorPhase(ctx as never, [provider, terminate], 'variant-1', makeCheckpoint())

    const projects = setupCalls().map(c => (c[1] as { project: string }).project)
    if (lockedOut.includes('Admin')) {
      expect(projects).toEqual([])
      expect(result.generationFailed.map(f => f.reason)).toEqual([expect.stringContaining('signs in as "Admin", which was locked out earlier')])
    } else {
      expect(projects).toEqual(['Chromium · Requires employee:exists (written again)'])
      expect(result.generationFailed).toEqual([])
    }
    hoisted.runQueue.length = 0
  })

  it('explores a test with no Requires exactly as before', async () => {
    const plain = row('search', {})
    chainOf()
    hoisted.testCaseFindByPlanResult = [plain] as never
    queueWrite(plain)

    await runGeneratorPhase(ctxWithSetup() as never, [plain], 'variant-1', makeCheckpoint())

    expect(setupCalls()).toHaveLength(0)
    expect(passes()).toEqual([])
    expect(setupStubs.sessions).toHaveLength(1)
  })
})

describe('runGeneratorPhase — the test mailbox tool', () => {
  it('offers read_test_mailbox, keeps its answer out of the logs, and routes calls to it', async () => {
    const tc = makeTestCase()
    hoisted.runnerOpts.length = 0
    queueRun({ writeFileForTestCase: tc })
    await runGeneratorPhase(makeCtx(), [tc], 'variant-1', makeCheckpoint())
    const opts = hoisted.runnerOpts.at(-1) as unknown as {
      additionalTools: Array<{ function: { name: string } }>
      unloggedToolResults?: string[]
      additionalToolHandler: (name: string, args: unknown) => Promise<string>
    }
    expect(opts.additionalTools.map((t) => t.function.name)).toContain('read_test_mailbox')
    expect(opts.unloggedToolResults).toEqual(['read_test_mailbox'])
    // An empty call is answered by the mailbox tool itself, before any look.
    expect(await opts.additionalToolHandler('read_test_mailbox', {})).toContain('pass the address')
  })
})

// A rate limit is about the run's pacing, not the test, so no Agent Memory
// note is learned from it. The check runs after the failure's evidence is
// loaded: here the error alone reads as an ordinary failure, and only the
// loaded page snapshot or network log shows the site said "too many
// requests".
describe('runGeneratorPhase — mid-run hint extraction skips a rate-limited failure', () => {
  const grounding = vi.mocked(loadFailureGrounding) as unknown as { mockReturnValueOnce: (v: unknown) => void }

  beforeEach(() => {
    hoisted.extractFromFailuresSpy.mockClear()
  })

  async function failOnce(loaded: Record<string, unknown> | undefined) {
    const tc = { ...makeTestCase(), _id: 'tc-a', name: 'Search with Quick Lookup', file: 'tests/a.spec.ts' }
    if (loaded) grounding.mockReturnValueOnce(loaded)
    queueRun({ result: { success: false, stopReason: 'error', error: "locator.click: Timeout 5000ms exceeded waiting for getByRole('row')" } })
    const lines: string[] = []
    const ctx = { ...makeCtx(), log: (_level: string, message: string) => { lines.push(message) } }
    await runGeneratorPhase(ctx as AgentContext, [tc], 'variant-1', makeCheckpoint())
    return lines
  }

  it('makes no extraction call when only the loaded page snapshot shows the limit, and says so once', async () => {
    const lines = await failOnce({ pageSnapshot: '- alert: There are too many requests in your user session. Please try your request again later.' })
    expect(hoisted.extractFromFailuresSpy).not.toHaveBeenCalled()
    const said = lines.filter((l) => l.includes('too many requests'))
    expect(said).toHaveLength(1)
    expect(said[0]).toMatch(/^write · skipped · test: Search with Quick Lookup · /)
    expect(said[0]).toContain('Pause between test steps')
  })

  it('makes no extraction call when only the loaded network log has a 429', async () => {
    await failOnce({ networkLog: { entries: [{ method: 'POST', url: 'https://ppubs.example.test/searches', status: 429 }], isGap: false } })
    expect(hoisted.extractFromFailuresSpy).not.toHaveBeenCalled()
  })

  it("meters the extraction to the run's tracker", async () => {
    const tc = { ...makeTestCase(), _id: 'tc-m', name: 'Metered', file: 'tests/m.spec.ts' }
    queueRun({ result: { success: false, stopReason: 'error', error: 'locator.click: Timeout 5000ms exceeded' } })
    const ctx = makeCtx()
    await runGeneratorPhase(ctx as AgentContext, [tc], 'variant-1', makeCheckpoint())
    const passed = hoisted.extractFromFailuresSpy.mock.calls[0]![1] as { usageSink?: { record: (e: unknown) => void } }
    // What the extractor records through the sink it was given lands in the
    // run's own tracker.
    passed.usageSink!.record({ usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 }, agent: 'extractor', modelSpec: 'openrouter:x/y' })
    expect(ctx.tokenTracker.getCalls().map(c => c.tool)).toContain('extractor')
  })

  it('still extracts from an ordinary failure', async () => {
    const lines = await failOnce(undefined)
    expect(hoisted.extractFromFailuresSpy).toHaveBeenCalledTimes(1)
    expect(lines.some((l) => l.includes('too many requests'))).toBe(false)
  })
})

describe('runGeneratorPhase — a check that expects the opposite of its plan step, through the real write check', () => {
  const OPPOSITE = "await expect(page.getByText('No Records Found')).toBeVisible()"
  const spec = (check: string) => `import { test, expect } from '@playwright/test'
test('sort', async ({ page }) => {
  await test.step('open the search page', async () => { await page.goto('/search') })
  await test.step('click sort', async () => {
    await page.getByRole('button', { name: 'Sort' }).click()
    ${check}
  })
})
`
  const SUMMARY = 'The script failed its checks: a check expects the opposite of its plan step'
  const testCase = (): TestCaseRow => ({
    ...makeTestCase(),
    mcpSteps: [
      { perform: 'open the search page', expect: [{ kind: 'freeform', text: 'The search page opens' }] },
      { perform: 'click sort', expect: [{ kind: 'freeform', text: 'The sorted results show' }] },
    ],
  } as TestCaseRow)
  const run = async (tc: TestCaseRow) => {
    hoisted.realContract.value = true
    const logs: string[] = []
    const ctx = makeCtx()
    ctx.log = (level, msg, details) => { logs.push(`${level}: ${msg} ${details ?? ''}`) }
    const failures = vi.spyOn(ctx.hintTracker!, 'recordFailure')
    const checkpoint = makeCheckpoint()
    const result = await runGeneratorPhase(ctx, [tc], 'variant-1', checkpoint)
    return { result, logs: logs.join('\n'), checkpoint, failures }
  }

  it('sends the opposite check back, and saves the corrected script', async () => {
    const tc = testCase()
    queueRun({ writeFileForTestCase: tc, code: spec(OPPOSITE) })
    queueRun({ writeFileForTestCase: tc, code: spec("await expect(page.getByRole('row').first()).toContainText('A')") })
    const { result, logs } = await run(tc)
    expect(hoisted.runCallCount.value).toBe(2)
    expect(hoisted.promptLog[1]).toContain('outcome: the step "click sort" checks')
    expect(result.scriptsGenerated).toBe(1)
    expect(logs).not.toContain('No Records Found')
  })

  it('gives the checkpoint, the hint tracker and the failure list only the safe summary when every attempt keeps it', async () => {
    const tc = testCase()
    for (let i = 0; i < 3; i++) queueRun({ writeFileForTestCase: tc, code: spec(OPPOSITE) })
    const { result, logs, checkpoint, failures } = await run(tc)
    expect(result.generationFailed).toEqual([{ name: tc.name, reason: SUMMARY }])
    expect(checkpoint.checkpoint).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', data: { error: SUMMARY } }))
    expect(failures).toHaveBeenCalledWith(expect.objectContaining({ error: SUMMARY }))
    expect(JSON.stringify(failures.mock.calls)).not.toContain('No Records Found')
    expect(logs).not.toContain('No Records Found')
  })
})

describe('runGeneratorPhase — a check on the sign-in page, through the real write check', () => {
  // The outside reviewer's script: a PIM employee list test whose only
  // check is the sign-in page's heading. "Zqxv" stands in for a word of the
  // check that must never reach a log.
  const LOGIN = "await expect(page.getByRole('heading', { name: 'Login' }).filter({ hasText: 'Zqxv' })).toBeVisible()"
  const spec = (check: string) => `import { test, expect } from '@playwright/test'
test('PIM employee list', async ({ page }) => {
  await test.step('open PIM', async () => { await page.goto('/pim') })
  await test.step('the employee list shows', async () => {
    ${check}
  })
})
`
  const GOOD = spec("await expect(page.getByRole('table')).toContainText('Employee Name')")
  const SUMMARY = 'The script failed its checks: a check on the sign-in page, not the page under test'
  const testCase = (): TestCaseRow => ({
    ...makeTestCase(),
    name: 'PIM employee list',
    file: 'tests/pim-employee-list.spec.ts',
    mcpSteps: [
      { perform: 'open PIM', expect: [] },
      { perform: 'the employee list shows', expect: [{ kind: 'freeform', text: 'The employee list shows' }] },
    ],
  }) as TestCaseRow
  const run = async (tc: TestCaseRow) => {
    hoisted.realContract.value = true
    const logs: string[] = []
    const ctx = makeCtx()
    ctx.log = (level, msg, details) => { logs.push(`${level}: ${msg} ${details ?? ''}`) }
    const failures = vi.spyOn(ctx.hintTracker!, 'recordFailure')
    const checkpoint = makeCheckpoint()
    const result = await runGeneratorPhase(ctx, [tc], 'variant-1', checkpoint)
    return { result, logs: logs.join('\n'), checkpoint, failures }
  }

  it('sends the check back, and saves the corrected script', async () => {
    const tc = testCase()
    queueRun({ writeFileForTestCase: tc, code: spec(LOGIN) })
    queueRun({ writeFileForTestCase: tc, code: GOOD })
    const { result, logs } = await run(tc)
    expect(hoisted.runCallCount.value).toBe(2)
    expect(hoisted.promptLog[1]).toContain('checks the sign-in page, not the page this test is about')
    expect(result.scriptsGenerated).toBe(1)
    expect(logs).not.toContain('Zqxv')
  })

  it('saves no script when every attempt keeps it, with only the summary in the checkpoint and the hint tracker', async () => {
    const tc = testCase()
    for (let i = 0; i < 3; i++) queueRun({ writeFileForTestCase: tc, code: spec(LOGIN) })
    const { result, logs, checkpoint, failures } = await run(tc)
    expect(result.scriptsGenerated).toBe(0)
    expect(fs.existsSync(path.join(runDir, tc.file!))).toBe(false)
    expect(result.generationFailed).toEqual([{ name: tc.name, reason: SUMMARY }])
    expect(checkpoint.checkpoint).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', data: { error: SUMMARY } }))
    expect(JSON.stringify(vi.mocked(checkpoint.checkpoint).mock.calls)).not.toContain('Zqxv')
    expect(JSON.stringify(failures.mock.calls)).not.toContain('Zqxv')
    expect(logs).not.toContain('Zqxv')
  })

  it('saves no salvaged script that holds it', async () => {
    const tc = testCase()
    queueRun({ writeFileForTestCase: tc, code: spec(LOGIN), result: { success: false, stopReason: 'max_iterations' } })
    const { result, logs } = await run(tc)
    expect(result.scriptsGenerated).toBe(0)
    expect(result.generationFailed).toEqual([{ name: tc.name, reason: SUMMARY }])
    expect(logs).not.toContain('Zqxv')
  })
})

describe('runGeneratorPhase — a skip in a generated script, through the real write check', () => {
  const spec = (extra: string) => `import { test, expect } from '@playwright/test'
test('sort', async ({ page }) => {
  await test.step('open the search page', async () => { await page.goto('/search') })
  await test.step('click sort', async () => {
    await page.getByRole('button', { name: 'Sort' }).click()
    await expect(page.getByRole('row').first()).toContainText('A')
    ${extra}
  })
})
`
  const SKIPPED = spec("test.skip(true, 'Quokkaberry not ready')")
  const SUMMARY = 'The script failed its checks: it skips a test or a step'
  const run = async () => {
    hoisted.realContract.value = true
    const logs: string[] = []
    const ctx = makeCtx()
    ctx.log = (level, msg, details) => { logs.push(`${level}: ${msg} ${details ?? ''}`) }
    const failures = vi.spyOn(ctx.hintTracker!, 'recordFailure')
    const checkpoint = makeCheckpoint()
    const result = await runGeneratorPhase(ctx, [makeTestCase()], 'variant-1', checkpoint)
    return { result, logs: logs.join('\n'), checkpoint, failures }
  }

  it('sends a skip back, and saves the corrected script', async () => {
    const tc = makeTestCase()
    queueRun({ writeFileForTestCase: tc, code: SKIPPED })
    queueRun({ writeFileForTestCase: tc, code: spec('') })
    const { result, logs } = await run()
    expect(hoisted.runCallCount.value).toBe(2)
    expect(hoisted.promptLog[1]).toContain('skip: `test.skip(...)` skips a test or a step')
    expect(result.scriptsGenerated).toBe(1)
    expect(logs).not.toContain('Quokkaberry')
  })

  it('deletes and leaves out a script every attempt skips, with only the summary saved', async () => {
    const tc = makeTestCase()
    for (let i = 0; i < 3; i++) queueRun({ writeFileForTestCase: tc, code: SKIPPED })
    const { result, logs, checkpoint, failures } = await run()
    expect(result.scriptsGenerated).toBe(0)
    expect(fs.existsSync(path.join(runDir, tc.file!))).toBe(false)
    expect(result.generationFailed).toEqual([{ name: tc.name, reason: SUMMARY }])
    expect(checkpoint.checkpoint).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', data: { error: SUMMARY } }))
    expect(failures).toHaveBeenCalledWith(expect.objectContaining({ error: SUMMARY }))
    expect(`${logs}\n${JSON.stringify(failures.mock.calls)}\n${JSON.stringify(vi.mocked(checkpoint.checkpoint).mock.calls)}`).not.toContain('Quokkaberry')
  })

  it('refuses a skipped script an interrupted attempt left, before saving it', async () => {
    const tc = makeTestCase()
    queueRun({ writeFileForTestCase: tc, code: SKIPPED, result: { success: false, stopReason: 'max_iterations' } })
    const { result } = await run()
    expect(result.scriptsGenerated).toBe(0)
    expect(fs.existsSync(path.join(runDir, tc.file!))).toBe(false)
    expect(result.generationFailed).toEqual([{ name: tc.name, reason: SUMMARY }])
  })
})

describe('runGeneratorPhase — a learning model this install cannot use', () => {
  const saved = { ...process.env }
  afterEach(async () => {
    process.env = { ...saved }
    const { __resetAvailability } = await import('@server/application/modelVerification/availability.js')
    __resetAvailability()
  })

  it('writes its tests anyway, and says once that learning was skipped', async () => {
    const { __setAvailabilityForTests } = await import('@server/application/modelVerification/availability.js')
    process.env.MODEL_API_KEY_OPENAI = 'sk-test-not-real'
    process.env.GENERATOR_MODEL = 'openai:gpt-listed'
    process.env.EXTRACTOR_MODEL = 'openai:gpt-gone'
    const at = new Date()
    __setAvailabilityForTests([{ _id: 'openai', outcome: 'listed', at, listedAt: at, listedCount: 1, ids: ['openai:gpt-listed'] } as never])
    const tc = makeTestCase()
    queueRun({ writeFileForTestCase: tc })
    const logs: Array<[string, string]> = []

    const result = await runGeneratorPhase({ ...makeCtx(), log: (level: string, msg: string) => { logs.push([level, msg]) } } as never, [tc], 'variant-1', makeCheckpoint())

    expect(result.scriptsGenerated).toBe(1)
    expect(logs.filter(([, msg]) => msg.startsWith('finish · skipped'))).toEqual([
      ['warn', "finish · skipped · learning from this run didn't run: its model, openai:gpt-gone, isn't available on this install · this run added no hints for later runs; its results are unchanged · pick another model under Global Admin > AI Models > Assignments"],
    ])
  })
})
