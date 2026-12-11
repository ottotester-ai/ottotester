/**
 * The healer's typecheck gate.
 *
 * The generator compiles every spec it writes; the healer compiled
 * nothing. A heal that emitted an impossible API shape — the observed case
 * was `selectOption({ label: /regex/ })`, where `label` is typed `string` —
 * reached the browser, failed at runtime, and cost a whole extra
 * execute-and-heal cycle to discover what `tsc` knows instantly.
 *
 * These drive the real `runMcpHealer` loop with the agent and the compiler
 * stubbed, so what is under test is the gate's control flow: when it
 * re-prompts, what it feeds back, that budgets are per failure, and — the
 * load-bearing one — that an unfixable heal leaves the PREVIOUS script on
 * disk rather than known-uncompilable code.
 *
 * Also the healer's script boundary (ADR 0041): it edits only the failing
 * script, puts it back on every exit without a fix, and leaves a script
 * alone when a prerequisite test didn't hand on a value. And which error
 * context and trace a failure in an own copy of a chain hands the healer:
 * its copy's own.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

const hoisted = vi.hoisted(() => ({
  /** Per-`healer.run()` behavior, shifted in order. `write` is the content
   * the "agent" leaves on disk; null means it wrote nothing. `edits` go
   * through the real `edit_test_file` handler first. `outcome` replaces
   * the `done` call: an unreadable result, an agent failure, or a throw. */
  runQueue: [] as Array<{
    write: string | null
    fixed: boolean
    reason?: string
    edits?: Array<{ file: string; search: string; replace: string }>
    outcome?: 'unreadable' | 'failed' | 'throw'
    /** Sent with a decline: the AI's "this test used up its setup". */
    preconditionConsumed?: boolean
  }>,
  /** What `edit_test_file` answered, in order. */
  toolReplies: [] as string[],
  /** What each user prompt was built from. */
  userPromptArgs: [] as Array<Record<string, unknown>>,
  /** The rows the chain loader returns, by id. */
  chainRows: { value: new Map<string, Record<string, unknown>>() },
  markWasConsumed: vi.fn(),
  /** Prompts passed to each run, so a retry's feedback can be asserted. */
  promptLog: [] as string[],
  /** Per-`typeCheckSpec()` outcomes, shifted in order. Default: clean.
   * `'throw'` makes that typecheck throw. */
  typeCheckQueue: [] as Array<{ ok: boolean; diagnostics: Array<Record<string, unknown>> } | 'throw'>,
  typeCheckCalls: { value: 0 },
  /** The file each run should write to — set per test. */
  targetPath: { value: '' },
  retryBudget: { value: 3 },
  /** On-disk spec bytes at the instant typeCheckSpec ran — seam 1 of
   * the byte-identity assertion. */
  onDiskAtTypecheck: { value: null as string | null },
  /** What `testCaseRepo.findById` returns — the row a script's header
   * names. Null means no row. */
  testCaseRow: { value: null as Record<string, unknown> | null },
  /** Each trace the healer read, and whether trace reading is on. */
  traceReads: [] as Array<Record<string, unknown>>,
  traceEnabled: { value: false },
  /** Each runner's tool names and unlogged tools, in order. */
  runnerTools: [] as Array<{ tools: string[]; unlogged?: readonly string[] }>,
  /** What each run was told to keep out of its log file, in order. */
  unloggedLog: [] as Array<string | undefined>,
  /** Where the team's code is read from, and what it answers. */
  openSuites: vi.fn(),
  teamCodeOf: vi.fn(),
  /** What the healer registered with `doNotLog`, in order. */
  notLogged: [] as string[],
  diagnosed: [] as string[],
  /** What each mailbox tool was set up with. */
  mailboxSetups: [] as Array<{ workspaceId: string; since: Date }>,
}))

vi.mock('@server/application/agents/agentRunner.js', () => ({
  AgentRunner: class {
    private handler: (name: string, args: unknown) => Promise<string>
    constructor(o: {
      additionalToolHandler: (name: string, args: unknown) => Promise<string>
      additionalTools?: Array<{ function: { name: string } }>
      unloggedToolResults?: readonly string[]
    }) {
      this.handler = o.additionalToolHandler
      hoisted.runnerTools.push({ tools: (o.additionalTools ?? []).map((t) => t.function.name), unlogged: o.unloggedToolResults })
    }
    charsBeside() { return 1_000 }
    /** What the heal asked to keep out of the logs. */
    doNotLog(text: string) { hoisted.notLogged.push(text) }
    /** What went to the agent's server-only debug file. */
    diagnose(label: string, text: string) { hoisted.diagnosed.push(`${label}: ${text}`) }
    async run(userMessage: string, opts: { unlogged?: string } = {}) {
      hoisted.promptLog.push(userMessage)
      hoisted.unloggedLog.push(opts.unlogged)
      const next = hoisted.runQueue.shift()
      if (!next) throw new Error('runQueue empty — test misconfigured')
      for (const edit of next.edits ?? []) hoisted.toolReplies.push(await this.handler('edit_test_file', edit))
      if (next.write !== null) fs.writeFileSync(hoisted.targetPath.value, next.write)
      if (next.outcome === 'throw') throw new Error('spending refused')
      if (next.outcome === 'failed') return { success: false, error: 'the model stopped', iterations: 1, stopReason: 'error' }
      if (next.outcome === 'unreadable') return { success: true, message: 'not json {', iterations: 1, stopReason: 'done' }
      return {
        success: true,
        message: JSON.stringify(
          next.fixed
            ? { fixed: true, changes: 'did a thing' }
            // `reason` set to undefined on purpose sends a decline with none.
            : { fixed: false, reason: 'reason' in next ? next.reason : 'nope', ...(next.preconditionConsumed !== undefined ? { preconditionConsumed: next.preconditionConsumed } : {}) },
        ),
        iterations: 1,
        stopReason: 'done',
      }
    }
  },
}))

vi.mock('@server/infrastructure/playwright/index.js', () => ({
  typeCheckSpec: vi.fn(async () => {
    hoisted.typeCheckCalls.value++
    hoisted.onDiskAtTypecheck.value = fs.existsSync(hoisted.targetPath.value)
      ? fs.readFileSync(hoisted.targetPath.value, 'utf-8')
      : null
    const next = hoisted.typeCheckQueue.shift() ?? { ok: true, diagnostics: [] }
    if (next === 'throw') throw new Error('typecheck crashed')
    return next
  }),
  formatTypeCheckDiagnostics: (file: string, diags: Array<Record<string, unknown>>) =>
    diags.map(d => `${file}:${d.line}:${d.column} ${d.code} ${d.message}`).join('\n'),
}))

vi.mock('@server/application/agents/resolveAgentConfig.js', () => ({
  resolveAgentConfig: () => ({ provider: 'test', model: 'test', temperature: 0 }),
  resolveGeneratorRetryBudget: () => hoisted.retryBudget.value,
}))

// Prompt builders reach Mongo through promptRepo; stub to plain strings.
vi.mock('@server/application/candidateProposer/savedSuites.js', () => ({ openSavedSuites: hoisted.openSuites }))
vi.mock('@server/application/agents/prompts/healer.js', () => ({
  buildHealerSystemPrompt: async () => ({ body: 'sys', name: 'healer.system', version: 1 }),
  buildHealerUserPrompt: (args: Record<string, unknown>) => {
    hoisted.userPromptArgs.push(args)
    return 'USER_PROMPT'
  },
}))
vi.mock('@server/application/agents/prompts/promptComposer.js', () => ({ stampPromptOnSpan: vi.fn() }))
vi.mock('@server/application/mcp/tools/index.js', () => ({
  getHealerDoneTool: () => ({ type: 'function', function: { name: 'done', description: '', parameters: {} } }),
  getEditTestFileTool: () => ({ type: 'function', function: { name: 'edit_test_file', description: '', parameters: {} } }),
  // The test mailbox tool: a stand-in schema, and a handler that answers
  // an empty call the way the real one does, before any look.
  mailboxSince: (start: Date | number) => new Date(new Date(start).getTime() - 2000),
  mailboxToolForRun: (ctx: { workspaceId: string; since: Date }) => {
    hoisted.mailboxSetups.push({ workspaceId: ctx.workspaceId, since: ctx.since })
    return {
      tool: { type: 'function' as const, function: { name: 'read_test_mailbox', description: '', parameters: { type: 'object' } } },
      handle: async () => 'Error: pass the address the email was sent to, as typed into the app, in `to`.',
    }
  },
  READ_TEST_MAILBOX_TOOL: 'read_test_mailbox',
  getUpdatePlanTool: () => ({ type: 'function', function: { name: 'update_plan', description: '', parameters: {} } }),
  updatePlanInputSchema: { safeParse: (a: unknown) => ({ success: true, data: a }) },
}))
vi.mock('@server/domain/hints/retrieval/index.js', () => ({
  fetchHintsForAgent: async () => ({ hints: [], provenance: { mode: 'off', kRequested: 0, kReturned: 0 } }),
  buildHintQueryText: () => 'q',
}))
vi.mock('@server/domain/testCases/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/domain/testCases/index.js')>()),
  testCaseRepo: { markWasConsumed: hoisted.markWasConsumed, findById: vi.fn(async () => hoisted.testCaseRow.value) },
}))
vi.mock('@server/application/pipeline/runArtifacts.js', () => ({
  loadChainRows: vi.fn(async () => hoisted.chainRows.value),
  runsSignedIn: (source: string) => source.includes('storageState'),
}))
vi.mock('@server/infrastructure/observability/index.js', () => ({
  getProvider: () => ({
    // The healer reads `span.spanContext().spanId` for the AgentExecution
    // row, so the stub needs that shape, not a bare null.
    startAgentSpan: () => ({
      span: { spanContext: () => ({ spanId: 'span-1', traceId: 'trace-1' }) },
      ctx: {},
    }),
    endAgentSpan: vi.fn(),
  }),
}))
vi.mock('@server/application/budgets/index.js', () => ({ resolveHealerBudget: () => 10 }))
vi.mock('@server/infrastructure/playwright/traceNeighborhood.js', () => ({
  loadTraceNeighborhood: (input: Record<string, unknown>) => { hoisted.traceReads.push(input); return undefined },
  resolveHealerTraceNeighborhoodEnabled: () => hoisted.traceEnabled.value,
  resolveHealerTraceNeighborhoodCount: () => 0,
}))
vi.mock('@opentelemetry/api', () => ({ context: { with: (_c: unknown, fn: () => unknown) => fn() } }))
// The test's Test Data, the saved sign-in values, the saved script and
// provisioning, for a heal that types a value no field holds.
const dataHoisted = vi.hoisted(() => ({
  autoCreate: vi.fn(async (_input: Record<string, unknown>) => ({ kind: 'created' })),
  boundValues: { value: null as null | { values: Record<string, string>; secrets: string[] } },
  chosenSet: { value: null as null | { _id: string; name: string; columns: unknown[]; rows: unknown[] } },
}))
vi.mock('@server/application/agents/pickedTestDataSets.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/application/agents/pickedTestDataSets.js')>()),
  loadChosenSetForTest: vi.fn(async () => dataHoisted.chosenSet.value),
}))
vi.mock('@server/application/runs/runtimeDataResolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/application/runs/runtimeDataResolver.js')>()),
  findBoundValues: vi.fn(async () => dataHoisted.boundValues.value),
}))
vi.mock('@server/domain/credentials/index.js', () => ({ getCredentials: async () => [] }))
vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  findByTestCaseId: async (id: string) => ({ _id: `script-${id}` }),
}))
vi.mock('@server/application/agents/testDataAutoCreate.js', () => ({
  autoCreateOrDiffTestData: dataHoisted.autoCreate,
  SYSTEM_SET_CREATOR: 'system',
}))

const { runMcpHealer, restoreScript, USED_UP_SETUP_DIAGNOSIS, USED_UP_SETUP_UNMARKED, PRECONDITION_CONSUMED_DECLINE } = await import('@server/application/agents/healer.js')
const { injectDownloadWatch } = await import('@server/infrastructure/playwright/downloadWatch.js')
const { injectInterTestPause, INTER_TEST_PAUSE_MARKER } = await import('@server/infrastructure/playwright/interTestPause.js')
const { teamCodeBlock } = await import('@server/application/agents/prompts/generator.js')
const { KEPT_CHECKS_RULE } = await import('@server/application/scriptProcessing/index.js')
const { ensureProvenanceHeader } = await import('@server/domain/testScripts/provenanceHeader.js')
const { handedOnValueMissingMessage } = await import('@server/application/runs/runtimeDataResolver.js')
const { classifyPreconditionConsumed } = await import('@server/application/agents/preconditionConsumedFastPath.js')

const ORIGINAL = 'ORIGINAL SCRIPT CONTENT\n'
let runDir = ''

function makeCtx(baseUrl?: string, targetUrl?: string) {
  return {
    request: { applicationId: 'app-1', ...(targetUrl ? { targetUrl } : {}), variant: { id: 'v-1', ...(baseUrl ? { baseUrl } : {}) } },
    progress: {},
    onProgress: vi.fn(),
    log: vi.fn(),
    runDir,
    runId: 'run-1',
    workspaceId: 'ws-1',
    isCancelled: () => false,
    tokenTracker: {
      getTotals: () => ({ promptTokens: 0, completionTokens: 0, totalTokens: 0 }),
      // The healer meters its hint retrieval through this. A
      // double missing it fails the real call, which is the double being
      // wrong rather than the code: `AgentContext.tokenTracker` is a
      // `TokenTracker` and always has it.
      asUsageSink: () => ({ record: () => {} }),
    },
  } as never
}

function failure(file: string, testName = 'a test') {
  return { file, testName, error: 'boom' }
}

/** Seed a spec file in the run dir and point the fake agent at it. */
function seedSpec(rel: string): string {
  const full = path.join(runDir, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, ORIGINAL)
  hoisted.targetPath.value = full
  return full
}

const diag = [{ line: 4, column: 9, code: 'TS2322', message: "Type 'RegExp' is not assignable to type 'string'." }]

beforeEach(() => {
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ottotester-heal-gate-'))
  hoisted.runQueue = []
  hoisted.promptLog = []
  hoisted.unloggedLog = []
  hoisted.teamCodeOf.mockReset().mockResolvedValue(undefined)
  hoisted.openSuites.mockReset().mockReturnValue(hoisted.teamCodeOf)
  hoisted.typeCheckQueue = []
  hoisted.typeCheckCalls.value = 0
  hoisted.retryBudget.value = 3
  hoisted.onDiskAtTypecheck.value = null
  hoisted.testCaseRow.value = null
  hoisted.toolReplies = []
  hoisted.userPromptArgs = []
  hoisted.chainRows.value = new Map()
  hoisted.markWasConsumed.mockReset().mockResolvedValue(true)
  hoisted.traceReads = []
  hoisted.traceEnabled.value = false
  hoisted.runnerTools = []
  hoisted.mailboxSetups = []
  hoisted.notLogged = []
})

afterEach(() => {
  fs.rmSync(runDir, { recursive: true, force: true })
})

describe('healer typecheck gate — the heal compiles', () => {
  it('runs the healer once and keeps the healed file', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    hoisted.runQueue = [{ write: 'HEALED\n', fixed: true }]

    const { attempts } = await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])

    expect(hoisted.promptLog).toHaveLength(1)
    expect(hoisted.typeCheckCalls.value).toBe(1)
    expect(fs.readFileSync(spec, 'utf-8')).toBe('HEALED\n')
    expect(attempts[0]!.healerClaimedFix).toBe(true)
  })

  it('does not compile anything when the healer declines to fix', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    hoisted.runQueue = [{ write: null, fixed: false, reason: 'not a locator problem' }]

    const { attempts } = await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])

    // Nothing was written, so there is nothing to compile.
    expect(hoisted.typeCheckCalls.value).toBe(0)
    expect(hoisted.promptLog).toHaveLength(1)
    expect(fs.readFileSync(spec, 'utf-8')).toBe(ORIGINAL)
    expect(attempts[0]!.healerClaimedFix).toBe(false)
    expect(attempts[0]!.declineReason).toBe('not a locator problem')
  })
})

describe('healer typecheck gate — the heal does not compile', () => {
  it('re-prompts with the formatted diagnostics and keeps the corrected heal', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    hoisted.runQueue = [
      { write: 'BROKEN\n', fixed: true },
      { write: 'FIXED\n', fixed: true },
    ]
    hoisted.typeCheckQueue = [{ ok: false, diagnostics: diag }]

    const { attempts } = await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])

    expect(hoisted.promptLog).toHaveLength(2)
    // The retry carries the compiler's complaint, formatted — and says
    // which attempt it is.
    expect(hoisted.promptLog[1]).toContain('ATTEMPT 2 OF 3')
    expect(hoisted.promptLog[1]).toContain("Type 'RegExp' is not assignable to type 'string'.")
    expect(hoisted.promptLog[1]).toContain('tests/a.spec.ts:4:9 TS2322')
    // The corrected heal survives.
    expect(fs.readFileSync(spec, 'utf-8')).toBe('FIXED\n')
    expect(attempts[0]!.healerClaimedFix).toBe(true)
    expect(attempts[0]!.postHealCode).toBe('FIXED\n')
  })

  it('restores the previous script on disk when the budget is exhausted', async () => {
    // The load-bearing decision: unlike the generator, the healer
    // always has a working fallback. Handing the executor known-broken
    // code guarantees a wasted run and buries the original failure.
    const spec = seedSpec('tests/a.spec.ts')
    hoisted.retryBudget.value = 2
    hoisted.runQueue = [
      { write: 'BROKEN 1\n', fixed: true },
      { write: 'BROKEN 2\n', fixed: true },
    ]
    hoisted.typeCheckQueue = [
      { ok: false, diagnostics: diag },
      { ok: false, diagnostics: diag },
    ]

    const { attempts } = await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])

    expect(hoisted.promptLog).toHaveLength(2)
    expect(fs.readFileSync(spec, 'utf-8')).toBe(ORIGINAL)
    expect(attempts[0]!.healerClaimedFix).toBe(false)
    expect(attempts[0]!.postHealCode).toBeNull()
    expect(attempts[0]!.declineReason).toBe('heal-failed-typecheck')
  })
})

describe('healer typecheck gate — budgets are per failure', () => {
  it('one test retrying does not consume another test\'s budget', async () => {
    const specA = path.join(runDir, 'tests/a.spec.ts')
    const specB = path.join(runDir, 'tests/b.spec.ts')
    fs.mkdirSync(path.dirname(specA), { recursive: true })
    fs.writeFileSync(specA, ORIGINAL)
    fs.writeFileSync(specB, ORIGINAL)

    // Failure A heals cleanly on its first pass; failure B needs a retry.
    // Each run writes to whichever file the healer is currently on, so
    // retarget between failures via the queue's side effects.
    hoisted.targetPath.value = specA
    hoisted.runQueue = [
      { write: 'A HEALED\n', fixed: true },
      { write: 'B BROKEN\n', fixed: true },
      { write: 'B FIXED\n', fixed: true },
    ]
    hoisted.typeCheckQueue = [
      { ok: true, diagnostics: [] },   // A, clean
      { ok: false, diagnostics: diag },// B, first pass
      { ok: true, diagnostics: [] },   // B, retry
    ]

    const { attempts } = await runMcpHealer(makeCtx(), [
      failure('tests/a.spec.ts', 'test A'),
      failure('tests/b.spec.ts', 'test B'),
    ])

    // A: one pass. B: two. Three runs total — A's budget was untouched by
    // B's retry, and B still had its full budget available.
    expect(hoisted.promptLog).toHaveLength(3)
    expect(attempts).toHaveLength(2)
    expect(attempts[0]!.healerClaimedFix).toBe(true)
    expect(attempts[1]!.healerClaimedFix).toBe(true)
    // Only B's retry carried a diagnostics addendum.
    expect(hoisted.promptLog[0]).not.toContain('ATTEMPT 2 OF')
    expect(hoisted.promptLog[1]).not.toContain('ATTEMPT 2 OF')
    expect(hoisted.promptLog[2]).toContain('ATTEMPT 2 OF 3')
  })
})

describe('healer output runs the shared source rewrites before capture', () => {
  it('captures the rewritten bytes, identical to what is on disk and typechecked', async () => {
    // The heal calls `claimRow(` but writes no import, so the REAL
    // `ensureHelperImports` (scriptProcessing is not mocked here) adds
    // one. What the agent wrote and what gets captured therefore differ —
    // which is the point: it proves the capture is the post-rewrite bytes,
    // not an echo of the agent output.
    const spec = seedSpec('tests/deep/dir/a.spec.ts')
    const agentWrote = "test('x', async () => { await claimRow('set-1', 'col') })\n"
    hoisted.runQueue = [{ write: agentWrote, fixed: true }]

    const { attempts } = await runMcpHealer(makeCtx(), [failure('tests/deep/dir/a.spec.ts')])

    const onDisk = fs.readFileSync(spec, 'utf-8')
    expect(onDisk).toContain("import { claimRow } from")
    expect(onDisk).not.toBe(agentWrote)
    // Seam 1 (on-disk at typecheck) === seam 2 (postHealCode). Seam 3,
    // promotion, reads postHealCode verbatim in healRunner, so pinning
    // these two pins all three.
    expect(hoisted.onDiskAtTypecheck.value).toBe(onDisk)
    expect(attempts[0]!.postHealCode).toBe(onDisk)
    expect(attempts[0]!.postHealCode).not.toBe(agentWrote)
  })

  it('rewrites the incident selector — locator(role) becomes getByRole — on the heal', async () => {
    // The exact shape that prompted this: a heal wrote `locator('definition')`,
    // the ARIA role for <dd> with no such tag, so it matched nothing. The
    // healer now runs the deterministic rewrite before capture, so the
    // fix lands without a second execute-and-heal cycle.
    const spec = seedSpec('tests/a.spec.ts')
    const agentWrote = "await page.locator('definition').click()" + '\n'
    hoisted.runQueue = [{ write: agentWrote, fixed: true }]

    const { attempts } = await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])

    expect(attempts[0]!.postHealCode).toContain("getByRole('definition')")
    expect(attempts[0]!.postHealCode).not.toContain("locator('definition')")
    expect(fs.readFileSync(spec, 'utf-8')).toBe(attempts[0]!.postHealCode)
  })

  it('leaves a heal the rewrites do not touch byte-for-byte', async () => {
    // No shared-set helper, no planned fields, so both transforms no-op.
    // postHealCode is exactly what the agent wrote — the helper must not
    // perturb code it has no rewrite for.
    const spec = seedSpec('tests/a.spec.ts')
    const agentWrote = 'HEALED, NOTHING TO REWRITE\n'
    hoisted.runQueue = [{ write: agentWrote, fixed: true }]

    const { attempts } = await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])

    expect(fs.readFileSync(spec, 'utf-8')).toBe(agentWrote)
    expect(attempts[0]!.postHealCode).toBe(agentWrote)
  })

  it('leaves the canonical script unchanged after a FAILED heal', async () => {
    // A heal that never compiles restores the previous script and reports
    // no fix; the rewrites never run on a heal that was not kept, and
    // postHealCode is null. Asserts that and ONLY that — a failed heal
    // still writes audit history by design (recordFailedHealAttempt), so
    // asserting no audit row would assert the opposite of correct.
    const spec = seedSpec('tests/a.spec.ts')
    hoisted.retryBudget.value = 1
    hoisted.runQueue = [{ write: 'DOES NOT COMPILE\n', fixed: true }]
    hoisted.typeCheckQueue = [{ ok: false, diagnostics: diag }]

    const { attempts } = await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])

    expect(fs.readFileSync(spec, 'utf-8')).toBe(ORIGINAL)
    expect(attempts[0]!.postHealCode).toBeNull()
    expect(attempts[0]!.healerClaimedFix).toBe(false)
  })
})

describe('the download watcher on the run copy never reaches a saved heal', () => {
  // The executor adds the watcher to every run copy; the healer works on
  // the stored script and saves it clean. The next run adds it back.
  it('heals the stored script, saves it without the watcher, and the next run copy gets it back once', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    const stored = '// testCaseId=tc-1\n' + ORIGINAL
    fs.writeFileSync(spec, injectDownloadWatch(stored, 'a.spec.ts'))
    hoisted.runQueue = [{
      write: null,
      fixed: true,
      edits: [{ file: 'tests/a.spec.ts', search: 'ORIGINAL', replace: 'HEALED' }],
    }]

    const { attempts } = await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])

    const healed = '// testCaseId=tc-1\nHEALED SCRIPT CONTENT\n'
    expect(hoisted.userPromptArgs[0]!.scriptCode).toBe(stored)
    expect(attempts[0]!.preHealCode).toBe(stored)
    expect(attempts[0]!.postHealCode).toBe(healed)
    expect(fs.readFileSync(spec, 'utf-8')).toBe(healed)
    // Replay: the next run's copy is the healed script with the watcher.
    expect(injectDownloadWatch(attempts[0]!.postHealCode!, 'a.spec.ts')).toBe(injectDownloadWatch(healed, 'a.spec.ts'))
  })

  it('takes the watcher off a heal that wrote it back, before it is saved', async () => {
    seedSpec('tests/forms/a.spec.ts')
    hoisted.runQueue = [{ write: injectDownloadWatch('HEALED\n', 'forms/a.spec.ts'), fixed: true }]

    const { attempts } = await runMcpHealer(makeCtx(), [failure('tests/forms/a.spec.ts')])

    expect(attempts[0]!.postHealCode).toBe('HEALED\n')
  })
})

describe('the pause between tests on a paced run copy never reaches a saved heal', () => {
  // A paced run adds the pause, then the watcher, to its copy. The healer
  // works on the stored script and saves it with neither, so the next run
  // adds the pause the variant has then.
  it('heals the stored script and saves it without the pause, so the next run uses the current pause', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    // The pause is added only to a file that uses Playwright's `test`.
    const header = "// testCaseId=tc-1\nimport { test } from '@playwright/test'\n"
    const stored = header + ORIGINAL
    const runCopy = injectDownloadWatch(injectInterTestPause(stored, 2000), 'a.spec.ts')
    expect(runCopy).toContain(INTER_TEST_PAUSE_MARKER)
    fs.writeFileSync(spec, runCopy)
    hoisted.runQueue = [{
      write: null,
      fixed: true,
      edits: [{ file: 'tests/a.spec.ts', search: 'ORIGINAL', replace: 'HEALED' }],
    }]

    const { attempts } = await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])

    const healed = header + 'HEALED SCRIPT CONTENT\n'
    expect(hoisted.userPromptArgs[0]!.scriptCode).toBe(stored)
    expect(attempts[0]!.preHealCode).toBe(stored)
    expect(attempts[0]!.postHealCode).toBe(healed)
    expect(attempts[0]!.postHealCode).not.toContain(INTER_TEST_PAUSE_MARKER)
    // The pause moved from 2 to 5 seconds: the next run's copy has 5 only.
    const nextRun = injectInterTestPause(attempts[0]!.postHealCode!, 5000)
    expect(nextRun).toContain('setTimeout(resolve, 5000)')
    expect(nextRun).not.toContain('setTimeout(resolve, 2000)')
  })

  it('takes the pause off a heal that wrote it back, before it is saved', async () => {
    seedSpec('tests/a.spec.ts')
    const healed = "test('a', async () => {})\n"
    const written = injectDownloadWatch(injectInterTestPause(healed, 2000), 'a.spec.ts')
    expect(written).toContain(INTER_TEST_PAUSE_MARKER)
    hoisted.runQueue = [{ write: written, fixed: true }]

    const { attempts } = await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])

    expect(attempts[0]!.postHealCode).toBe(healed)
  })
})

describe('a heal cannot point the first goto at the wrong page', () => {
  const BASE = 'https://ppubs.uspto.gov/basic/'

  // The repaired goto is saved under the app's address as `appUrl`, like
  // every address under it the healer writes.
  it('repairs a healed goto to the site root when the base URL has a path', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    hoisted.runQueue = [{ write: "test('t', async ({ page }) => { await page.goto('/') })\n", fixed: true }]

    const { attempts } = await runMcpHealer(makeCtx(BASE), [failure('tests/a.spec.ts')])

    expect(attempts[0]!.postHealCode).toContain("page.goto(appUrl('/'))")
    expect(attempts[0]!.postHealCode).toContain("import { appUrl } from './app'")
    expect(fs.readFileSync(spec, 'utf-8')).toBe(attempts[0]!.postHealCode)
  })

  it('aligns to a saved step path on a CI run at another address, and saves no address of either', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    fs.writeFileSync(spec, ensureProvenanceHeader(ORIGINAL, 'tc-1'))
    hoisted.testCaseRow.value = { _id: 'tc-1', mcpSteps: [{ perform: 'Navigate to /search.', expect: [] }] }
    hoisted.runQueue = [{ write: "test('t', async ({ page }) => { await page.goto('/') })\n", fixed: true }]

    const { attempts } = await runMcpHealer(makeCtx(BASE, 'https://dev.uspto.example/basic/'), [failure('tests/a.spec.ts')])

    expect(attempts[0]!.postHealCode).toContain("page.goto(appUrl('/search'))")
    expect(attempts[0]!.postHealCode).not.toMatch(/uspto/)
  })

  it("uses the plan's first-step URL from the test case the script names", async () => {
    const spec = seedSpec('tests/a.spec.ts')
    fs.writeFileSync(spec, ensureProvenanceHeader(ORIGINAL, 'tc-1'))
    hoisted.testCaseRow.value = {
      _id: 'tc-1',
      mcpSteps: [{ perform: 'Navigate to https://ppubs.uspto.gov/basic/search.', expect: [] }],
    }
    hoisted.runQueue = [{ write: "test('t', async ({ page }) => { await page.goto('/') })\n", fixed: true }]

    const { attempts } = await runMcpHealer(makeCtx(BASE), [failure('tests/a.spec.ts')])

    expect(attempts[0]!.postHealCode).toContain("page.goto(appUrl('/search'))")
  })

  it('uses the plan the caller passed when the script has no header', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    hoisted.runQueue = [{ write: "test('t', async ({ page }) => { await page.goto('/') })\n", fixed: true }]
    const withPlan = {
      ...failure('tests/a.spec.ts'),
      plan: { mcpSteps: [{ perform: 'Navigate to https://ppubs.uspto.gov/basic/search', expect: [] }] as never },
    }

    const { attempts } = await runMcpHealer(makeCtx(BASE), [withPlan])

    expect(attempts[0]!.postHealCode).toContain("page.goto(appUrl('/search'))")
    expect(fs.readFileSync(spec, 'utf-8')).toBe(attempts[0]!.postHealCode)
  })

  it('ignores the plan URL of a sign-in helper, whose first step may be an outside sign-in page', async () => {
    const spec = seedSpec('tests/_fixtures/login.spec.ts')
    fs.writeFileSync(spec, ensureProvenanceHeader(ORIGINAL, 'tc-fx'))
    hoisted.testCaseRow.value = {
      _id: 'tc-fx',
      type: 'fixture',
      role: 'admin',
      mcpSteps: [{ perform: 'Navigate to https://idp.example.gov/authorize?state=abc', expect: [] }],
    }
    const healed = "test('t', async ({ page }) => { await page.goto('https://ppubs.uspto.gov/basic/') })\n"
    hoisted.runQueue = [{ write: healed, fixed: true }]

    const { attempts } = await runMcpHealer(makeCtx(BASE), [failure('tests/_fixtures/login.spec.ts')])

    // Not pointed at the sign-in page, only saved under the app's address.
    expect(attempts[0]!.postHealCode).toBe("import { appUrl } from '../app'\ntest('t', async ({ page }) => { await page.goto(appUrl('/')) })\n")
  })

  it('gives a data setup step under _fixtures/ no sign-in exemption', async () => {
    const spec = seedSpec('tests/_fixtures/employee-exists.spec.ts')
    fs.writeFileSync(spec, ensureProvenanceHeader(ORIGINAL, 'tc-setup'))
    hoisted.testCaseRow.value = {
      _id: 'tc-setup',
      type: 'fixture',
      role: 'admin',
      stateId: 'employee:exists',
      mcpSteps: [{ perform: 'Navigate to https://ppubs.uspto.gov/basic/search.', expect: [] }],
    }
    hoisted.runQueue = [{ write: "test('t', async ({ page }) => { await page.goto('/') })\n", fixed: true }]

    const { attempts } = await runMcpHealer(makeCtx(BASE), [failure('tests/_fixtures/employee-exists.spec.ts')])

    expect(attempts[0]!.postHealCode).toContain("page.goto(appUrl('/search'))")
  })
})

describe('the healer edits only the failing script', () => {
  it("refuses an edit to another test's script in the run folder, and leaves that file unchanged", async () => {
    const create = path.join(runDir, 'tests/create-an-employee.spec.ts')
    fs.mkdirSync(path.dirname(create), { recursive: true })
    fs.writeFileSync(create, ORIGINAL)
    seedSpec('tests/terminate-an-employee.spec.ts')
    hoisted.runQueue = [{
      write: null,
      fixed: false,
      edits: [{ file: 'tests/create-an-employee.spec.ts', search: 'ORIGINAL', replace: 'CHANGED' }],
    }]

    await runMcpHealer(makeCtx(), [failure('tests/terminate-an-employee.spec.ts', 'Terminate an employee')])

    expect(hoisted.toolReplies[0]).toContain("you can only edit the failing test's own script")
    expect(fs.readFileSync(create, 'utf-8')).toBe(ORIGINAL)
  })

  it('applies an edit to the failing script, however the path is written', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    hoisted.runQueue = [{
      write: null,
      fixed: true,
      edits: [{ file: './tests/../tests/a.spec.ts', search: 'ORIGINAL', replace: 'HEALED' }],
    }]

    await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])

    expect(hoisted.toolReplies[0]).toContain('Applied edit')
    expect(fs.readFileSync(spec, 'utf-8')).toBe('HEALED SCRIPT CONTENT\n')
  })

  it('never opens a failing script that sits outside the run folder, so nothing is edited', async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ottotester-heal-outside-'))
    try {
      const rel = path.relative(runDir, path.join(outsideDir, 'a.spec.ts')).split(path.sep).join('/')
      const spec = seedSpec(rel)
      hoisted.runQueue = [{ write: null, fixed: false, edits: [{ file: rel, search: 'ORIGINAL', replace: 'CHANGED' }] }]

      await runMcpHealer(makeCtx(), [failure(rel)])

      // Refused before the healer starts on it: the file is checked first.
      expect(hoisted.toolReplies).toEqual([])
      expect(fs.readFileSync(spec, 'utf-8')).toBe(ORIGINAL)
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true })
    }
  })
})

describe('every exit without a fix puts the script back', () => {
  const editThen = (rest: { fixed: boolean; outcome?: 'unreadable' | 'failed' }) => ({
    write: null,
    edits: [{ file: 'tests/a.spec.ts', search: 'ORIGINAL', replace: 'HALF-DONE' }],
    ...rest,
  })

  it('after the healer edits and then declines', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    hoisted.runQueue = [{ ...editThen({ fixed: false }), reason: 'not a script problem' }]

    const { attempts } = await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])

    expect(hoisted.toolReplies[0]).toContain('Applied edit')
    expect(fs.readFileSync(spec, 'utf-8')).toBe(ORIGINAL)
    expect(attempts[0]!.declineReason).toBe('not a script problem')
  })

  it('after the healer edits and returns an unreadable result', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    hoisted.runQueue = [editThen({ fixed: true, outcome: 'unreadable' })]

    const { attempts } = await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])

    expect(fs.readFileSync(spec, 'utf-8')).toBe(ORIGINAL)
    expect(attempts[0]!.healerClaimedFix).toBe(false)
  })

  it('after the healer edits and then fails', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    hoisted.runQueue = [editThen({ fixed: true, outcome: 'failed' })]

    await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])

    expect(fs.readFileSync(spec, 'utf-8')).toBe(ORIGINAL)
  })

  it('after a typecheck retry whose model call throws', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    hoisted.runQueue = [
      { write: 'BROKEN\n', fixed: true },
      { write: null, fixed: false, outcome: 'throw' },
    ]
    hoisted.typeCheckQueue = [{ ok: false, diagnostics: diag }]

    await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')]).catch(() => undefined)

    expect(hoisted.promptLog).toHaveLength(2)
    expect(fs.readFileSync(spec, 'utf-8')).toBe(ORIGINAL)
  })

  it('after the typecheck itself throws', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    hoisted.runQueue = [{ write: 'BROKEN\n', fixed: true }]
    hoisted.typeCheckQueue = ['throw']

    await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')]).catch(() => undefined)

    expect(hoisted.typeCheckCalls.value).toBe(1)
    expect(fs.readFileSync(spec, 'utf-8')).toBe(ORIGINAL)
  })

  it('after a typecheck retry that declines, back to the copy from before the first model call', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    hoisted.runQueue = [
      { write: 'BROKEN\n', fixed: true },
      { write: null, fixed: false, reason: 'cannot make it compile' },
    ]
    hoisted.typeCheckQueue = [{ ok: false, diagnostics: diag }]

    const { attempts } = await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])

    expect(hoisted.promptLog).toHaveLength(2)
    expect(fs.readFileSync(spec, 'utf-8')).toBe(ORIGINAL)
    expect(attempts[0]!.declineReason).toBe('cannot make it compile')
  })

  it('after a typecheck retry that fails', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    hoisted.runQueue = [
      { write: 'BROKEN\n', fixed: true },
      { write: null, fixed: true, outcome: 'failed' },
    ]
    hoisted.typeCheckQueue = [{ ok: false, diagnostics: diag }]

    await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])

    expect(fs.readFileSync(spec, 'utf-8')).toBe(ORIGINAL)
  })
})

describe('a prerequisite test that did not hand on a value', () => {
  /** "Create an employee" → "Make the employee active" → "Terminate an
   * employee": the value Terminate is missing comes from the oldest link. */
  function seedChain() {
    const spec = seedSpec('tests/terminate-an-employee.spec.ts')
    const withHeader = ensureProvenanceHeader(ORIGINAL, 'tc-terminate')
    fs.writeFileSync(spec, withHeader)
    hoisted.chainRows.value = new Map<string, Record<string, unknown>>([
      ['tc-terminate', { _id: 'tc-terminate', name: 'Terminate an employee', dependencies: ['tc-active'] }],
      ['tc-active', { _id: 'tc-active', name: 'Make the employee active', stateId: 'employee:active', dependencies: ['tc-create'] }],
      ['tc-create', { _id: 'tc-create', name: 'Create an employee', stateId: 'employee:exists', dependencies: [] }],
    ])
    return { spec, withHeader }
  }
  const missingFrom = (name: string) => ({
    file: 'tests/terminate-an-employee.spec.ts',
    testName: 'Terminate an employee',
    error: `Error: ${handedOnValueMissingMessage(name, 'employeeId')}`,
  })

  it('makes no model call or edit, names the prerequisite in plain words, and marks nothing used up', async () => {
    const { spec, withHeader } = seedChain()
    // The used-up check would claim this error too, so the test fails if
    // the missing-value check ever runs after it.
    const error = `Error: 409 Conflict: employee already exists\n${handedOnValueMissingMessage('Create an employee', 'employeeId')}`
    expect(classifyPreconditionConsumed({ error }).classification).toBe('precondition-consumed')

    const { attempts } = await runMcpHealer(makeCtx(), [{ ...missingFrom('Create an employee'), error }])

    expect(hoisted.promptLog).toHaveLength(0)
    expect(fs.readFileSync(spec, 'utf-8')).toBe(withHeader)
    expect(attempts).toHaveLength(1)
    expect(attempts[0]!.healerClaimedFix).toBe(false)
    expect(attempts[0]!.postHealCode).toBeNull()
    expect(attempts[0]!.declineReason).toBe(
      `The prerequisite test "Create an employee" didn't hand on employeeId in this run, ` +
      `so "Terminate an employee"'s script was left as it is.`,
    )
    expect(attempts[0]!.prerequisiteValueMissing).toEqual({ providerName: 'Create an employee', key: 'employeeId' })
    expect(hoisted.markWasConsumed).not.toHaveBeenCalled()
  })

  it('runs the healer as usual when the named test is not in the chain', async () => {
    seedChain()
    hoisted.runQueue = [{ write: null, fixed: false }]

    const { attempts } = await runMcpHealer(makeCtx(), [missingFrom('Delete an employee')])

    expect(hoisted.promptLog).toHaveLength(1)
    expect(attempts[0]!.prerequisiteValueMissing).toBeUndefined()
  })

  it("lists the failing test's prerequisite tests in its prompt, oldest first, by name and label", async () => {
    seedChain()
    hoisted.testCaseRow.value = { _id: 'tc-terminate', name: 'Terminate an employee' }
    hoisted.runQueue = [{ write: null, fixed: false }]

    await runMcpHealer(makeCtx(), [{ ...missingFrom('Create an employee'), error: 'Error: no row matched' }])

    expect(hoisted.userPromptArgs[0]!.prerequisites).toEqual([
      { name: 'Create an employee', label: 'employee:exists' },
      { name: 'Make the employee active', label: 'employee:active' },
    ])
  })
})

describe('healer — the test it is fixing, for the live run card', () => {
  it('names each failure with its place in this round, then clears it', async () => {
    seedSpec('tests/a.spec.ts')
    seedSpec('tests/b.spec.ts')
    hoisted.runQueue = [
      { write: null, fixed: false },
      { write: null, fixed: false },
    ]
    const ctx = makeCtx() as unknown as { progress: { currentTest?: unknown }; onProgress: ReturnType<typeof vi.fn> }
    const seen: unknown[] = []
    ctx.onProgress.mockImplementation((p: { currentTest?: unknown }) => { seen.push(p.currentTest && { ...(p.currentTest as object) }) })

    await runMcpHealer(ctx as never, [failure('tests/a.spec.ts', 'First'), failure('tests/b.spec.ts', 'Second')])

    const named = seen.filter(Boolean)
    expect(named).toEqual([
      { name: 'First', position: 1, total: 2, activity: 'fixing' },
      { name: 'Second', position: 2, total: 2, activity: 'fixing' },
    ])
    expect(ctx.progress.currentTest).toBeUndefined()
  })
})

describe('the evidence a failure in an own copy hands the healer', () => {
  function seedContext(slug: string, page: string): string {
    const dir = path.join(runDir, 'out', 'test-results', slug)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'error-context.md'), `# Test info\n- Name: a.spec.ts >> a test\n\n# Page snapshot\n${page}\n`)
    return dir
  }

  it('reads the failing copy\'s own error context and trace, not the first found by name', async () => {
    seedSpec('tests/a.spec.ts')
    seedContext('a-shared', 'shared page')
    const own = seedContext('b-copy', 'copy page')
    hoisted.traceEnabled.value = true
    hoisted.runQueue = [{ write: null, fixed: false }]

    await runMcpHealer(makeCtx(), [{ ...failure('tests/a.spec.ts'), artifacts: { root: path.join(runDir, 'out'), dir: own, tracePath: path.join(own, 'trace.zip') } }])

    expect(hoisted.userPromptArgs[0]!.errorContext).toContain('copy page')
    expect(hoisted.traceReads[0]).toMatchObject({ tracePath: path.join(own, 'trace.zip') })
  })

  it('reads no error context or trace that copy didn\'t capture, never another copy\'s', async () => {
    seedSpec('tests/a.spec.ts')
    seedContext('a-shared', 'shared page')
    hoisted.traceEnabled.value = true
    hoisted.runQueue = [{ write: null, fixed: false }]

    await runMcpHealer(makeCtx(), [{ ...failure('tests/a.spec.ts'), artifacts: { root: path.join(runDir, 'out') } }])

    expect(hoisted.userPromptArgs[0]!.errorContext).toBeUndefined()
    expect(hoisted.traceReads).toEqual([])
  })
})

describe('a cleanup repair edits only the cleanup', () => {
  /** A spec with a cleanup hook, a noted create, and test steps after it. */
  const SPEC = `import { test, expect } from '@playwright/test'
import { cleanUpAfterTest, noteCreateAttempt } from './cleanup'

test.afterEach(async ({ page }) => {
  await cleanUpAfterTest({
    exists: async (name) => {
      await page.goto('https://app.example.test/employees')
      return (await page.getByRole('cell', { name }).count()) > 0
    },
    remove: async (name) => {
      await page.getByRole('button', { name: 'Delete' }).click()
    },
  })
})

test('Add a new employee', async ({ page }) => {
  await page.getByLabel('Name').fill(data.name)
  noteCreateAttempt(data.name)
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByText('Saved')).toBeVisible()
})
`
  const repair = {
    ...failure('tests/a.spec.ts', 'Add a new employee'),
    kind: 'cleanup' as const,
    cleanup: { unconfirmed: [{ record: 'Casey-1', reason: 'not-found' as const }] },
  }
  function seedRepair(): string {
    const spec = seedSpec('tests/a.spec.ts')
    fs.writeFileSync(spec, SPEC)
    return spec
  }
  /** Run one edit through the real tool, then decline, which puts the script back. */
  async function tryEdit(search: string, replace: string, fixed = false): Promise<string> {
    hoisted.runQueue = [{ write: null, fixed, edits: [{ file: 'tests/a.spec.ts', search, replace }] }]
    await runMcpHealer(makeCtx(), [repair])
    return hoisted.toolReplies[0]!
  }

  it('applies an edit inside the cleanup hook, dropping a click there too, and hands the prompt the repair', async () => {
    const spec = seedRepair()
    const reply = await tryEdit(
      `      return (await page.getByRole('cell', { name }).count()) > 0`,
      `      await page.getByRole('searchbox', { name: 'Search' }).fill(name)\n      return (await page.getByRole('cell', { name, exact: true }).count()) > 0`,
      true,
    )
    expect(reply).toContain('Applied edit')
    expect(fs.readFileSync(spec, 'utf-8')).toContain("getByRole('cell', { name, exact: true })")
    expect(hoisted.userPromptArgs[0]!.failure).toMatchObject({ kind: 'cleanup', cleanup: repair.cleanup })
    // An ordinary heal may not lose an action; in the hook, a repair may.
    hoisted.toolReplies = []
    expect(await tryEdit(`      await page.getByRole('button', { name: 'Delete' }).click()\n`, '')).toContain('Applied edit')
  })

  it('applies an edit to the name passed to noteCreateAttempt', async () => {
    seedRepair()
    expect(await tryEdit('noteCreateAttempt(data.name)', 'noteCreateAttempt(data.fullName)')).toContain('Applied edit')
  })

  it('refuses an edit to the test\'s own steps', async () => {
    const spec = seedRepair()
    const reply = await tryEdit(`page.getByText('Saved')`, `page.getByText('Employee saved')`)
    expect(reply).toContain('you can change only the function inside the `test.afterEach` cleanup and the name passed to `noteCreateAttempt(...)`')
    expect(reply).toContain('The file is unchanged.')
    expect(fs.readFileSync(spec, 'utf-8')).toBe(SPEC)
  })

  it('refuses a replacement that closes the hook early and adds code after it', async () => {
    seedRepair()
    const reply = await tryEdit(
      `      await page.getByRole('button', { name: 'Delete' }).click()`,
      `      await page.getByRole('button', { name: 'Delete' }).click()\n    },\n  })\n})\n\ntest.beforeEach(async ({ page }) => {\n  await Promise.resolve({\n    exists: async () => false,\n    remove: async () => {`,
    )
    expect(reply).toContain('you can change only')
  })

  it('refuses a replacement that starts inside noteCreateAttempt\'s brackets and ends outside them', async () => {
    seedRepair()
    const reply = await tryEdit(
      `data.name)\n  await page.getByRole('button', { name: 'Save' })`,
      `data.name)\n  await page.reload()\n  await page.getByRole('button', { name: 'Save' })`,
    )
    expect(reply).toContain('you can change only')
  })

  it('refuses an edit that leaves cleanUpAfterTest only in a comment', async () => {
    seedRepair()
    const reply = await tryEdit('  await cleanUpAfterTest({', '  // await cleanUpAfterTest({\n  await Promise.resolve({')
    expect(reply).toContain('never calls cleanUpAfterTest(...) in test.afterEach')
  })

  it('refuses an edit that leaves noteCreateAttempt only in a string', async () => {
    seedRepair()
    const reply = await tryEdit('noteCreateAttempt(data.name)', "'noteCreateAttempt(data.name)'")
    expect(reply).toContain('never calls noteCreateAttempt(<the name it typed>) before its save')
  })

  it('refuses noteRemoved in the cleanup hook, even inside a template', async () => {
    seedRepair()
    const before = '  await cleanUpAfterTest({'
    expect(await tryEdit(before, '  noteRemoved(data.name)\n' + before)).toContain('uses noteRemoved in its test.afterEach cleanup')
    hoisted.toolReplies = []
    expect(await tryEdit(before, '  console.log(`${noteRemoved(data.name)}`)\n' + before)).toContain('uses noteRemoved in its test.afterEach cleanup')
  })

  it('refuses code added in the hook\'s call outside its function', async () => {
    seedRepair()
    expect(await tryEdit("  })\n})\n\ntest('Add a new employee'", "  })\n}, console.log(1))\n\ntest('Add a new employee'"))
      .toContain('you can change only the function inside the `test.afterEach` cleanup')
    hoisted.toolReplies = []
    expect(await tryEdit('test.afterEach(async ({ page }) => {', 'test.afterEach((console.log(1), async ({ page }) => {'))
      .toContain('The file is unchanged.')
    hoisted.toolReplies = []
    expect(await tryEdit('test.afterEach(async ({ page }) => {', 'test.afterEach(async ({ page, request }) => {')).toContain('Applied edit')
  })

  it('refuses a noted name that runs code, and takes a template of names', async () => {
    seedRepair()
    expect(await tryEdit('noteCreateAttempt(data.name)', 'noteCreateAttempt(lookUp(data.name))'))
      .toContain('may be given only the name the test typed')
    // A template whose \`\${...}\` runs code, which the scanner reads as text.
    hoisted.toolReplies = []
    expect(await tryEdit('noteCreateAttempt(data.name)', 'noteCreateAttempt(`${data.first} ${lookUp(data.last)}`)'))
      .toContain('may be given only the name the test typed')
    hoisted.toolReplies = []
    expect(await tryEdit('noteCreateAttempt(data.name)', 'noteCreateAttempt(`${data.first} ${data.last}`)')).toContain('Applied edit')
  })

  it('leaves an ordinary failure\'s edits unlimited by the cleanup rule', async () => {
    const spec = seedRepair()
    hoisted.runQueue = [{ write: null, fixed: true, edits: [{ file: 'tests/a.spec.ts', search: `page.getByText('Saved')`, replace: `page.getByText('Employee saved')` }] }]
    await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts', 'Add a new employee')])
    expect(hoisted.toolReplies[0]).toContain('Applied edit')
    expect(fs.readFileSync(spec, 'utf-8')).toContain("getByText('Employee saved')")
  })
})

describe('the healer and the test mailbox', () => {
  it("offers read_test_mailbox from the failed test's start, with its answer kept out of the logs", async () => {
    seedSpec('tests/a.spec.ts')
    hoisted.runQueue = [{ write: null, fixed: false, reason: 'no fix' }]
    await runMcpHealer(makeCtx(), [{ ...failure('tests/a.spec.ts'), startedAt: '2026-01-31T09:00:10.000Z' }])
    expect(hoisted.runnerTools[0]).toEqual({ tools: expect.arrayContaining(['read_test_mailbox']), unlogged: ['read_test_mailbox'] })
    expect(hoisted.mailboxSetups[0]!.since.toISOString()).toBe('2026-01-31T09:00:08.000Z')
  })

  it("offers no mailbox tool when the failed test's start is unknown", async () => {
    seedSpec('tests/a.spec.ts')
    hoisted.runQueue = [{ write: null, fixed: false, reason: 'no fix' }]
    await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])
    expect(hoisted.runnerTools[0]!.tools).not.toContain('read_test_mailbox')
    expect(hoisted.mailboxSetups).toEqual([])
  })
})

describe('the healer and a test that used up its setup', () => {
  const NL = String.fromCharCode(10)
  const HEADERED = '// testCaseId=tc-1' + NL + ORIGINAL
  /** A failure shaped like run 70be4826: an empty-state check timed out, no
   * HTTP status in the error. */
  const usedUp = (intent?: string) => ({
    ...failure('tests/a.spec.ts', 'Admin can search for user and create if not found'),
    error: ["Error: expect(locator).toBeVisible() failed", "Locator: getByText('No Records Found')", 'Timeout: 10000ms'].join(NL),
    ...(intent ? { plan: { intent } as never } : {}),
  })

  it('marks the test with the fixed sentence when the AI says so, and undoes its edit', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    fs.writeFileSync(spec, HEADERED)
    hoisted.runQueue = [{
      write: null,
      fixed: false,
      reason: 'The user testuser123 already exists, so the empty state no longer appears.',
      preconditionConsumed: true,
      edits: [{ file: 'tests/a.spec.ts', search: 'ORIGINAL', replace: 'EDITED' }],
    }]
    const { attempts } = await runMcpHealer(makeCtx(), [usedUp('happy-path')])
    expect(hoisted.markWasConsumed).toHaveBeenCalledWith('tc-1', USED_UP_SETUP_DIAGNOSIS)
    // The AI's own words, which may name a user, are never saved.
    expect(JSON.stringify(hoisted.markWasConsumed.mock.calls)).not.toContain('testuser123')
    expect(attempts[0]).toMatchObject({ healerClaimedFix: false, declineReason: PRECONDITION_CONSUMED_DECLINE })
    expect(fs.readFileSync(spec, 'utf-8')).toBe(HEADERED)
  })

  it.each([
    ['no reason', undefined],
    ['a blank reason', '   '],
    ['a very long reason', 'already exists '.repeat(500)],
  ])('saves the same fixed sentence with %s', async (_label, reason) => {
    const spec = seedSpec('tests/a.spec.ts')
    fs.writeFileSync(spec, HEADERED)
    hoisted.runQueue = [{ write: null, fixed: false, reason, preconditionConsumed: true }]
    const { attempts } = await runMcpHealer(makeCtx(), [usedUp('happy-path')])
    expect(hoisted.markWasConsumed).toHaveBeenCalledWith('tc-1', USED_UP_SETUP_DIAGNOSIS)
    expect(attempts[0]!.declineReason).toBe(PRECONDITION_CONSUMED_DECLINE)
  })

  it('keeps it an ordinary decline for a negative test', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    fs.writeFileSync(spec, HEADERED)
    hoisted.runQueue = [{ write: null, fixed: false, reason: 'already exists', preconditionConsumed: true }]
    const { attempts } = await runMcpHealer(makeCtx(), [usedUp('negative')])
    expect(hoisted.markWasConsumed).not.toHaveBeenCalled()
    expect(attempts[0]!.declineReason).toBe('already exists')
  })

  it('keeps a plain decline plain', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    fs.writeFileSync(spec, HEADERED)
    hoisted.runQueue = [{ write: null, fixed: false, reason: 'locator not on the page' }]
    const { attempts } = await runMcpHealer(makeCtx(), [usedUp('happy-path')])
    expect(hoisted.markWasConsumed).not.toHaveBeenCalled()
    expect(attempts[0]!.declineReason).toBe('locator not on the page')
  })

  it('still catches a status-code conflict before any AI call, with the same sentence', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    fs.writeFileSync(spec, HEADERED)
    const conflict = { ...failure('tests/a.spec.ts'), error: 'Error: 409 Conflict: user already exists' }
    const { attempts } = await runMcpHealer(makeCtx(), [conflict])
    expect(hoisted.promptLog).toHaveLength(0)
    expect(hoisted.markWasConsumed).toHaveBeenCalledWith('tc-1', USED_UP_SETUP_DIAGNOSIS)
    expect(attempts[0]!.declineReason).toBe(PRECONDITION_CONSUMED_DECLINE)
  })

  // Labeled used up only once the marker is saved. Otherwise no next plan
  // hears of it, so it stays an ordinary decline that gets reported.
  describe('when the marker is not saved', () => {
    const conflict = () => ({ ...failure('tests/a.spec.ts'), error: 'Error: 409 Conflict: user already exists' })

    it("keeps the marker's own code for a script with no header, and the AI's reason only in the debug file", async () => {
      seedSpec('tests/a.spec.ts')
      hoisted.diagnosed.length = 0
      hoisted.runQueue = [{ write: null, fixed: false, reason: 'already exists', preconditionConsumed: true }]
      const { attempts } = await runMcpHealer(makeCtx(), [usedUp('happy-path')])
      expect(hoisted.markWasConsumed).not.toHaveBeenCalled()
      expect(attempts[0]!.declineReason).toBe(USED_UP_SETUP_UNMARKED)
      expect(hoisted.diagnosed).toEqual(["THE REPAIR'S OWN REASON (tests/a.spec.ts): already exists"])
    })

    it('keeps the AI decline ordinary when the write fails, with a plain reason if it gave none', async () => {
      fs.writeFileSync(seedSpec('tests/a.spec.ts'), HEADERED)
      hoisted.markWasConsumed.mockRejectedValueOnce(new Error('database down'))
      hoisted.runQueue = [{ write: null, fixed: false, reason: undefined, preconditionConsumed: true }]
      const { attempts } = await runMcpHealer(makeCtx(), [usedUp('happy-path')])
      expect(hoisted.markWasConsumed).toHaveBeenCalledTimes(1)
      expect(attempts[0]!.declineReason).toBe(USED_UP_SETUP_UNMARKED)
    })

    it('keeps the fast-path decline ordinary for a script with no header', async () => {
      seedSpec('tests/a.spec.ts')
      const { attempts } = await runMcpHealer(makeCtx(), [conflict()])
      expect(hoisted.promptLog).toHaveLength(0)
      expect(hoisted.markWasConsumed).not.toHaveBeenCalled()
      expect(attempts[0]!.declineReason).toBe(USED_UP_SETUP_UNMARKED)
    })

    it.each([
      ['the AI', () => usedUp('happy-path')],
      ['the fast-path', () => conflict()],
    ])('keeps %s decline ordinary when the saved test no longer exists', async (_label, makeFailure) => {
      fs.writeFileSync(seedSpec('tests/a.spec.ts'), HEADERED)
      hoisted.markWasConsumed.mockResolvedValueOnce(false)
      hoisted.runQueue = [{ write: null, fixed: false, reason: undefined, preconditionConsumed: true }]
      const { attempts } = await runMcpHealer(makeCtx(), [makeFailure()])
      expect(hoisted.markWasConsumed).toHaveBeenCalledTimes(1)
      expect(attempts[0]!.declineReason).toBe(USED_UP_SETUP_UNMARKED)
    })

    it('keeps the fast-path decline ordinary when the write fails', async () => {
      fs.writeFileSync(seedSpec('tests/a.spec.ts'), HEADERED)
      hoisted.markWasConsumed.mockRejectedValueOnce(new Error('database down'))
      const { attempts } = await runMcpHealer(makeCtx(), [conflict()])
      expect(hoisted.markWasConsumed).toHaveBeenCalledTimes(1)
      expect(attempts[0]!.declineReason).toBe(USED_UP_SETUP_UNMARKED)
    })
  })
})

describe('healer — a value the heal types as fixed text', () => {
  const healed = "test('t', async ({ page }) => {\n  await page.goto('/')\n  const data = await readData('tc-1')\n  await page.getByLabel('Employee Name').fill('Pat Kim')\n})\n"
  beforeEach(() => {
    dataHoisted.autoCreate.mockClear()
    dataHoisted.boundValues.value = null
    dataHoisted.chosenSet.value = null
  })

  it('adds the column to the Test Data Set the tester picked for the test', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    fs.writeFileSync(spec, ensureProvenanceHeader(ORIGINAL, 'tc-1'))
    hoisted.testCaseRow.value = { _id: 'tc-1', name: 'Reject a leave request', mcpSteps: [], plannedDataFields: [], chosenDataSetId: 'set-picked' }
    dataHoisted.chosenSet.value = { _id: 'set-picked', name: 'Leave requests', columns: [], rows: [] }
    hoisted.runQueue = [{ write: healed, fixed: true }]

    await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])

    expect(dataHoisted.autoCreate).toHaveBeenCalledTimes(1)
    expect(dataHoisted.autoCreate.mock.calls[0]![0]).toMatchObject({ chosenSet: { _id: 'set-picked' } })
  })

  it('reads it from a new Test Data field, and adds its column before the heal is checked', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    fs.writeFileSync(spec, ensureProvenanceHeader(ORIGINAL, 'tc-1'))
    hoisted.testCaseRow.value = { _id: 'tc-1', name: 'Reject a leave request', mcpSteps: [], plannedDataFields: [] }
    hoisted.runQueue = [{ write: healed, fixed: true }]

    const { attempts } = await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])

    expect(attempts[0]!.postHealCode).toContain('.fill(data.employeeName)')
    expect(fs.readFileSync(spec, 'utf-8')).toBe(attempts[0]!.postHealCode)
    expect(attempts[0]!.addedDataFields).toEqual([{ key: 'employeeName', value: 'Pat Kim', source: 'fill' }])
    expect(dataHoisted.autoCreate).toHaveBeenCalledTimes(1)
    expect(dataHoisted.autoCreate.mock.calls[0]![0]).toMatchObject({
      testCaseId: 'tc-1',
      scriptId: 'script-tc-1',
      testCaseName: 'Reject a leave request',
      plannedDataFields: [{ key: 'employeeName', value: 'Pat Kim', source: 'fill' }],
      createdBy: 'system',
    })
  })

  it('reads the column that already holds it, and adds nothing', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    fs.writeFileSync(spec, ensureProvenanceHeader(ORIGINAL, 'tc-1'))
    hoisted.testCaseRow.value = { _id: 'tc-1', name: 'Reject a leave request', mcpSteps: [], plannedDataFields: [] }
    dataHoisted.boundValues.value = { values: { employee: 'Pat Kim' }, secrets: [] }
    hoisted.runQueue = [{ write: healed, fixed: true }]

    const { attempts } = await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])

    expect(attempts[0]!.postHealCode).toContain('.fill(data.employee)')
    expect(attempts[0]!.addedDataFields).toBeUndefined()
    expect(dataHoisted.autoCreate).not.toHaveBeenCalled()
  })

  it('leaves the value alone in a data setup step, which reads no Test Data', async () => {
    const spec = seedSpec('tests/_fixtures/employee-exists.spec.ts')
    fs.writeFileSync(spec, ensureProvenanceHeader(ORIGINAL, 'tc-setup'))
    hoisted.testCaseRow.value = { _id: 'tc-setup', type: 'fixture', stateId: 'employee:exists', name: 'Employee exists', mcpSteps: [] }
    hoisted.runQueue = [{ write: healed, fixed: true }]

    const { attempts } = await runMcpHealer(makeCtx(), [failure('tests/_fixtures/employee-exists.spec.ts')])

    expect(attempts[0]!.postHealCode).toContain(".fill('Pat Kim')")
    expect(attempts[0]!.addedDataFields).toBeUndefined()
    expect(dataHoisted.autoCreate).not.toHaveBeenCalled()
  })

  it('keeps a field an earlier pass found when a retry fixes a type error in the script it left', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    fs.writeFileSync(spec, ensureProvenanceHeader(ORIGINAL, 'tc-1'))
    hoisted.testCaseRow.value = { _id: 'tc-1', name: 'Reject a leave request', mcpSteps: [], plannedDataFields: [] }
    hoisted.retryBudget.value = 2
    // The second pass repairs the first pass's rewritten script, so its
    // value already reads the field and no quoted value is left to find.
    const repaired = "test('t', async ({ page }) => {\n  await page.goto('/')\n  const data = await readData('tc-1')\n  await page.getByLabel('Employee Name').fill(data.employeeName)\n  await page.getByRole('button', { name: 'Save' }).click()\n})\n"
    hoisted.runQueue = [{ write: healed, fixed: true }, { write: repaired, fixed: true }]
    hoisted.typeCheckQueue = [{ ok: false, diagnostics: diag }, { ok: true, diagnostics: [] }]

    const { attempts } = await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])

    expect(attempts[0]!.addedDataFields).toEqual([{ key: 'employeeName', value: 'Pat Kim', source: 'fill' }])
    expect(dataHoisted.autoCreate).toHaveBeenCalledTimes(1)
    expect(dataHoisted.autoCreate.mock.calls[0]![0]).toMatchObject({
      plannedDataFields: [{ key: 'employeeName', value: 'Pat Kim', source: 'fill' }],
    })
  })

  it('adds no column for a heal that never compiles', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    fs.writeFileSync(spec, ensureProvenanceHeader(ORIGINAL, 'tc-1'))
    hoisted.testCaseRow.value = { _id: 'tc-1', name: 'Reject a leave request', mcpSteps: [], plannedDataFields: [] }
    hoisted.retryBudget.value = 2
    hoisted.runQueue = [{ write: healed, fixed: true }, { write: healed, fixed: true }]
    hoisted.typeCheckQueue = [{ ok: false, diagnostics: diag }, { ok: false, diagnostics: diag }]

    const { attempts } = await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])

    expect(attempts[0]!.addedDataFields).toBeUndefined()
    expect(dataHoisted.autoCreate).not.toHaveBeenCalled()
  })
})

// A heal never reaches the writer's `evaluateSpecContract`, so its edit
// tool keeps the same rule: on a test with no data fields, an edit may not
// add a `readData` call whose result is never used. Such a test has no
// Test Data, and the call fails its run on the first line.
describe('healer edit guard — a data read the script never uses', () => {
  const SPEC = "test('Roadmap page opens', async ({ page }) => {\n  await page.goto('/roadmap')\n  await expect(page).toHaveTitle('Roadmap')\n})\n"
  const READ = "  const data = await readData('tc-1')\n"
  function seed(code: string, plannedDataFields: Array<Record<string, unknown>>): string {
    const spec = seedSpec('tests/a.spec.ts')
    fs.writeFileSync(spec, ensureProvenanceHeader(code, 'tc-1'))
    hoisted.testCaseRow.value = { _id: 'tc-1', name: 'Roadmap page opens', mcpSteps: [], plannedDataFields }
    return spec
  }
  /** Run one edit through the real tool, then decline, which puts the script back. */
  async function tryEdit(search: string, replace: string): Promise<string> {
    hoisted.runQueue = [{ write: null, fixed: false, edits: [{ file: 'tests/a.spec.ts', search, replace }] }]
    await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts', 'Roadmap page opens')])
    return hoisted.toolReplies[0]!
  }
  const addRead = ["  await page.goto('/roadmap')\n", `  await page.goto('/roadmap')\n${READ}`] as const

  it('refuses an edit that adds one on a test with no data fields, and leaves the file as it was', async () => {
    const spec = seed(SPEC, [])
    const before = fs.readFileSync(spec, 'utf-8')
    const reply = await tryEdit(...addRead)
    expect(reply).toContain('this test has no data fields')
    expect(reply).toContain('The file is unchanged.')
    expect(fs.readFileSync(spec, 'utf-8')).toBe(before)
  })

  it('refuses it when the only fields are ones the test hands on', async () => {
    seed(SPEC, [{ key: 'roadmapId', source: 'handOn' }])
    expect(await tryEdit(...addRead)).toContain('this test has no data fields')
  })

  it('allows the same edit on a test with a data field', async () => {
    seed(SPEC, [{ key: 'title', value: 'Roadmap', source: 'assertion' }])
    expect(await tryEdit(...addRead)).toContain('Applied edit')
  })

  it('refuses an edit that adds a second unused read to a script that already has one', async () => {
    const withRead = SPEC.replace("  await expect", `${READ}  await expect`)
    const spec = seed(withRead, [])
    const before = fs.readFileSync(spec, 'utf-8')
    const reply = await tryEdit("  await expect", `  await readData('tc-1')\n  await expect`)
    expect(reply).toContain('this test has no data fields')
    expect(fs.readFileSync(spec, 'utf-8')).toBe(before)
  })

  it('accepts a heal that removes an unused read, and one that leaves it as it was', async () => {
    const withRead = SPEC.replace("  await expect", `${READ}  await expect`)
    seed(withRead, [])
    expect(await tryEdit(READ, '')).toContain('Applied edit')
    hoisted.toolReplies = []
    seed(withRead, [])
    expect(await tryEdit("toHaveTitle('Roadmap')", "toHaveTitle('Roadmap | Grants')")).toContain('Applied edit')
  })
})

// A test made from a team's own checks exactly what that test checks, so
// its heals leave every check as it was.
describe("healer edit guard — a test made from a team's own", () => {
  const CHECK = "  await test.step('The title is Roadmap', async () => {\n    await expect(page).toHaveTitle('Roadmap')\n  })\n"
  const SPEC = `test('Roadmap page opens', async ({ page }) => {\n  await page.goto('/roadmap')\n${CHECK}})\n`
  function seed(row: Record<string, unknown>, code = SPEC): string {
    const spec = seedSpec('tests/a.spec.ts')
    fs.writeFileSync(spec, ensureProvenanceHeader(code, 'tc-1'))
    hoisted.testCaseRow.value = {
      _id: 'tc-1', name: 'Roadmap page opens', plannedDataFields: [],
      mcpSteps: [{ perform: 'Open', expect: [{ kind: 'freeform', text: 'The title is Roadmap' }] }],
      ...row,
    }
    return spec
  }
  async function tryEdit(search: string, replace: string): Promise<string> {
    hoisted.runQueue = [{ write: null, fixed: false, edits: [{ file: 'tests/a.spec.ts', search, replace }] }]
    await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts', 'Roadmap page opens')])
    return hoisted.toolReplies[0]!
  }
  const looser = ["toHaveTitle('Roadmap')", 'toHaveTitle(/Road/)'] as const

  it('refuses one that changes a check, says the rule, and leaves the file as it was', async () => {
    const spec = seed({ keepsAllChecks: true })
    const before = fs.readFileSync(spec, 'utf-8')
    const reply = await tryEdit(...looser)
    expect(reply).toContain(KEPT_CHECKS_RULE)
    expect(reply).toContain('in the step "The title is Roadmap", it has expect(page).toHaveTitle(/Road/) for expect(page).toHaveTitle(\'Roadmap\')')
    expect(reply).toContain('The file is unchanged.')
    expect(fs.readFileSync(spec, 'utf-8')).toBe(before)
  })

  it('refuses one that adds a check, which the count alone let through', async () => {
    seed({ keepsAllChecks: true })
    expect(await tryEdit(CHECK, `${CHECK}  await expect(page.getByRole('main')).toBeVisible()\n`)).toContain('which the edit adds')
  })

  it('allows a wait or an action, and reads a data value as the test plans it', async () => {
    seed({ keepsAllChecks: true, plannedDataFields: [{ key: 'title', value: 'Roadmap', source: 'assertion' }] })
    expect(await tryEdit("toHaveTitle('Roadmap')", 'toHaveTitle(data.title, { timeout: 9000 })')).toContain('Applied edit')
    hoisted.toolReplies = []
    seed({ keepsAllChecks: true, plannedDataFields: [{ key: 'title', value: 'Another', source: 'assertion' }] })
    expect(await tryEdit("toHaveTitle('Roadmap')", 'toHaveTitle(data.title)')).toContain('it has expect(page).toHaveTitle(data.title)')
  })

  it('allows an await a check lacks, and refuses taking one away', async () => {
    const bare = SPEC.replace('await expect(page)', 'expect(page)')
    seed({ keepsAllChecks: true }, bare)
    expect(await tryEdit('expect(page)', 'await expect(page)')).toContain('Applied edit')
    hoisted.toolReplies = []
    const spec = seed({ keepsAllChecks: true })
    expect(await tryEdit('await expect(page)', 'expect(page)')).toContain("this edit starts expect(page).toHaveTitle('Roadmap') and doesn't wait for it")
    expect(fs.readFileSync(spec, 'utf-8')).toContain('await expect(page)')
    // One that was there before isn't the edit's.
    hoisted.toolReplies = []
    seed({ keepsAllChecks: true }, bare)
    expect(await tryEdit("goto('/roadmap')", "goto('/road-map')")).toContain('Applied edit')
  })

  it("refuses code nothing waits for in any test's script, and tells the healer of what is there", async () => {
    seed({})
    expect(await tryEdit("  await page.goto('/roadmap')\n", "  await page.goto('/roadmap')\n  page.getByRole('button').click()\n")).toContain("this edit starts page.getByRole('button').click() and doesn't wait for it")
    expect(hoisted.userPromptArgs.at(-1)!.unawaitedCode).toEqual([])
    hoisted.toolReplies = []
    seed({}, SPEC.replace('await expect(page)', 'expect(page)'))
    await tryEdit('nothing', 'else')
    expect(hoisted.userPromptArgs.at(-1)!.unawaitedCode).toEqual(["expect(page).toHaveTitle('Roadmap')"])
  })

  it('refuses one that signs in, or stops', async () => {
    const session = "test.use({ storageState: '.auth/admin.json' })\n"
    seed({ keepsAllChecks: true })
    expect(await tryEdit("test('Roadmap", `${session}test('Roadmap`)).toContain('it signs in, and the script ran signed out')
    hoisted.toolReplies = []
    seed({ keepsAllChecks: true, role: 'Admin' }, session + SPEC)
    expect(await tryEdit(session, '')).toContain('it no longer runs signed in')
  })

  it('leaves the check in a cleanup hook out of it when the test plans a cleanup', async () => {
    const hook = "test.afterEach(async ({ page }) => {\n  await expect(page.getByText('x')).toBeHidden()\n})\n"
    const loosen = ['toBeHidden()', 'toBeVisible()'] as const
    seed({ keepsAllChecks: true, cleanupSteps: [{ perform: 'Delete', expect: [] }] }, hook + SPEC)
    expect(await tryEdit(...loosen)).toContain('Applied edit')
    hoisted.toolReplies = []
    seed({ keepsAllChecks: true }, hook + SPEC)
    expect(await tryEdit(...loosen)).toContain('it has')
  })

  it.each([
    ['any other test', {}],
    ['one whose script has no step for its checks', { keepsAllChecks: true, mcpSteps: [{ expect: [{ kind: 'freeform', text: 'Written before' }] }] }],
  ])('keeps the count for %s', async (_, row) => {
    seed(row)
    expect(await tryEdit(...looser)).toContain('Applied edit')
    hoisted.toolReplies = []
    seed(row)
    expect(await tryEdit("    await expect(page).toHaveTitle('Roadmap')\n", '')).toContain('would decrease the `expect(...)` count from 1 to 0')
  })

  it("shows the healer the team's own code, on a retry too, and keeps it out of the log file", async () => {
    const code = { text: 'await open()', leftOut: ['later'] }
    hoisted.teamCodeOf.mockResolvedValue(code)
    const row = { keepsAllChecks: true, candidateTestId: 'cand-1' }
    const spec = seed(row)
    hoisted.targetPath.value = spec
    hoisted.typeCheckQueue = [{ ok: false, diagnostics: [{ line: 1, column: 1, code: 'TS1', message: 'no' }] }]
    const written = fs.readFileSync(spec, 'utf-8')
    hoisted.runQueue = [{ write: `${written}\n// a`, fixed: true }, { write: `${written}\n// b`, fixed: true }]
    await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts', 'Roadmap page opens')])
    expect(hoisted.openSuites).toHaveBeenCalledTimes(1)
    expect(hoisted.openSuites.mock.calls[0]![0]).toMatchObject({ agent: 'healer', model: expect.any(String) })
    expect(hoisted.teamCodeOf.mock.calls).toEqual([[expect.objectContaining(row), 1_000 + 'USER_PROMPT'.length]])
    const block = teamCodeBlock(code)
    expect(hoisted.userPromptArgs.map(a => a.teamCode)).toEqual([undefined, block])
    expect(hoisted.unloggedLog).toEqual([block, block])
  })

  it("is shown none where there is none, for any other test, and for a failed cleanup", async () => {
    hoisted.teamCodeOf.mockResolvedValue(undefined)
    seed({ keepsAllChecks: true })
    await tryEdit('nothing', 'else')
    expect(hoisted.teamCodeOf).toHaveBeenCalledTimes(1)
    expect([hoisted.userPromptArgs.at(-1)!.teamCode, hoisted.unloggedLog.at(-1)]).toEqual([undefined, undefined])
    hoisted.teamCodeOf.mockClear()
    hoisted.teamCodeOf.mockResolvedValue({ text: 'x', leftOut: [] })
    for (const row of [{}, { keepsAllChecks: true, type: 'fixture' }]) {
      seed(row)
      await tryEdit('nothing', 'else')
    }
    seed({ keepsAllChecks: true })
    hoisted.runQueue = [{ write: null, fixed: false }]
    await runMcpHealer(makeCtx(), [{ ...failure('tests/a.spec.ts', 'Roadmap page opens'), kind: 'cleanup' }])
    expect(hoisted.teamCodeOf).not.toHaveBeenCalled()
  })

  it("allows a click made a setChecked, which is an action as a click is", async () => {
    const acted = SPEC.replace(CHECK, `  await page.getByLabel('Open').check()\n${CHECK}`)
    seed({ keepsAllChecks: true }, acted)
    expect(await tryEdit('.check()', '.setChecked(true)')).toContain('Applied edit')
  })

  it('tells the healer which checks stay, with the team\'s code', async () => {
    seed({ keepsAllChecks: true, sourceChecks: [{ words: 'The title is Roadmap', code: "expect(page).toHaveTitle('Roadmap')", runs: 'sometimes' }] })
    await tryEdit('nothing', 'else')
    expect(hoisted.userPromptArgs.at(-1)!.teamChecks).toEqual([{ title: 'The title is Roadmap', code: "await expect(page).toHaveTitle('Roadmap')", sometimes: true }])
    // Its pages named as the script names them.
    seed({ keepsAllChecks: true, sourceChecks: [{ words: 'The title is Roadmap', code: "expect(page).toHaveURL('https://acme.example/roadmap')" }] })
    hoisted.runQueue = [{ write: null, fixed: false }]
    await runMcpHealer(makeCtx('https://acme.example'), [failure('tests/a.spec.ts', 'Roadmap page opens')])
    expect(hoisted.userPromptArgs.at(-1)!.teamChecks).toEqual([{ title: 'The title is Roadmap', code: "await expect(page).toHaveURL(appUrl('/roadmap'))" }])
    seed({ keepsAllChecks: true })
    await tryEdit('nothing', 'else')
    expect(hoisted.userPromptArgs.at(-1)!.teamChecks).toEqual([{ title: 'The title is Roadmap' }])
    seed({})
    await tryEdit('nothing', 'else')
    expect(hoisted.userPromptArgs.at(-1)!.teamChecks).toBeUndefined()
  })
})

// The same holds for a Test Data value written into a check on the address.
// The rewrite after a heal fixes only the plain ones, so the edit tool
// refuses any, and the URL helper counts by what it compares.
describe('healer edit guard — a check on the address', () => {
  const FIELDS = [{ key: 'searchKeyword', value: 'laptops', source: 'fill' }]
  const spec = (check: string) => `test('Search', async ({ page }) => {
  await page.goto('/')
  const data = await readData('tc-1')
  await page.getByLabel('Search').fill(data.searchKeyword)
  ${check}
})
`
  function seed(check: string, plannedDataFields: Array<Record<string, unknown>> = FIELDS): string {
    const file = seedSpec('tests/a.spec.ts')
    fs.writeFileSync(file, ensureProvenanceHeader(spec(check), 'tc-1'))
    hoisted.testCaseRow.value = { _id: 'tc-1', name: 'Search', mcpSteps: [], plannedDataFields }
    return file
  }
  async function tryEdit(search: string, replace: string, baseUrl?: string, targetUrl?: string): Promise<string> {
    hoisted.toolReplies = []
    hoisted.runQueue = [{ write: null, fixed: false, edits: [{ file: 'tests/a.spec.ts', search, replace }] }]
    await runMcpHealer(makeCtx(baseUrl, targetUrl), [failure('tests/a.spec.ts', 'Search')])
    return hoisted.toolReplies[0]!
  }
  const VISIBLE = "await expect(page.getByRole('list')).toBeVisible()"
  const FIXED = 'await expect(page).toHaveURL(/\\/search.*query=laptops/)'

  it("refuses an edit that adds the app's own address to one, with the forms to use, and leaves the file as it was", async () => {
    const APP = 'https://site.example/basic/'
    const LEFT = 'await expect(page).toHaveURL(/site\\.example\\/basic\\/search/)'
    const file = seed(VISIBLE)
    const before = fs.readFileSync(file, 'utf-8')
    const reply = await tryEdit(VISIBLE, `${VISIBLE}\n  ${LEFT}`, APP)
    expect(reply).toContain("Error: this edit checks the page's address against /site\\.example\\/basic\\/search/")
    expect(reply).toContain('The file is unchanged.')
    expect(fs.readFileSync(file, 'utf-8')).toBe(before)
    // Split over a group, which the rewrite has to leave.
    expect(await tryEdit(VISIBLE, `${VISIBLE}\n  await expect(page).toHaveURL(/(?:https:\\/\\/site\\.example)\\/basic\\/search/)`, APP)).toContain('The file is unchanged.')
    // The run's own address, and a check of what the address is not.
    expect(await tryEdit(VISIBLE, `${VISIBLE}\n  await expect(page).not.toHaveURL(/dev\\.example\\/login/)`, APP, 'https://dev.example')).toContain('is not /dev\\.example\\/login/')
  })

  it('allows one the rewrite takes the address out of, keeping or removing an old one, and another site', async () => {
    const APP = 'https://site.example/basic/'
    const LEFT = 'await expect(page).toHaveURL(/site\\.example\\/basic\\/search/)'
    seed(VISIBLE)
    expect(await tryEdit(VISIBLE, `${VISIBLE}\n  await expect(page).toHaveURL(/https:\\/\\/site\\.example\\/basic\\/search/)`, APP)).toContain('Applied edit')
    seed(`${VISIBLE}\n  ${LEFT}`)
    expect(await tryEdit("'list'", "'table'", APP)).toContain('Applied edit')
    seed(`${VISIBLE}\n  ${LEFT}`)
    expect(await tryEdit(LEFT, 'await expect(page).toHaveURL(/\\/search/)', APP)).toContain('Applied edit')
    seed(VISIBLE)
    expect(await tryEdit(VISIBLE, `${VISIBLE}\n  await expect(page).toHaveURL(/login\\.example\\/oauth/)`, APP)).toContain('Applied edit')
    // A second one is an added one.
    seed(`${VISIBLE}\n  ${LEFT}`)
    expect(await tryEdit(VISIBLE, `${VISIBLE}\n  ${LEFT}`, APP)).toContain('The file is unchanged.')
  })

  it('refuses an edit that adds one with a data value as fixed text, naming the field and the form (criterion 11)', async () => {
    const file = seed(VISIBLE)
    const before = fs.readFileSync(file, 'utf-8')
    const reply = await tryEdit(VISIBLE, `${VISIBLE}\n  ${FIXED}`)
    expect(reply).toContain('Error: this edit checks the URL parameter "query" against the fixed value "laptops"')
    expect(reply).toContain('use expectUrl(page, { params: { query: data.searchKeyword } })')
    expect(reply).toContain('The file is unchanged.')
    expect(fs.readFileSync(file, 'utf-8')).toBe(before)
  })

  it('refuses one whose pattern the edit keeps in a name, and one that changes the name it already had', async () => {
    const file = seed(VISIBLE)
    const before = fs.readFileSync(file, 'utf-8')
    expect(await tryEdit(VISIBLE, `${VISIBLE}\n  const expected = /\\/search\\?query=laptops/\n  await expect(page).toHaveURL(expected)`))
      .toContain('checks the URL parameter "query" against the fixed value "laptops"')
    expect(fs.readFileSync(file, 'utf-8')).toBe(before)
    seed(`const expected = /\\/search/\n  await expect(page).toHaveURL(expected)`)
    expect(await tryEdit('const expected = /\\/search/', 'const expected = /\\/search\\?query=laptops/')).toContain('The file is unchanged.')
  })

  it('refuses one that puts another data value in place of an old one', async () => {
    seed(FIXED, [...FIELDS, { key: 'category', value: 'phones', source: 'fill' }])
    expect(await tryEdit('query=laptops', 'query=phones')).toContain('which is data field "category"')
    seed(`${FIXED}\n  ${FIXED}`)
    expect(await tryEdit("getByLabel('Search')", "getByRole('searchbox')")).toContain('Applied edit')
  })

  it('allows one that reads the field, one with no data, and leaving an old one as it was', async () => {
    seed(VISIBLE)
    expect(await tryEdit(VISIBLE, `${VISIBLE}\n  await expectUrl(page, { params: { query: data.searchKeyword } })`)).toContain('Applied edit')
    seed(VISIBLE)
    expect(await tryEdit(VISIBLE, `${VISIBLE}\n  await expect(page).toHaveURL(/\\/search.*query=phones/)`)).toContain('Applied edit')
    seed(`${VISIBLE}\n  ${FIXED}`)
    expect(await tryEdit("'list'", "'table'")).toContain('Applied edit')
  })

  it('reads the value from its field in a script saved before this, when it is healed (criterion 11)', async () => {
    const file = seed("await expect(page).toHaveURL(/\\/search\\?query=laptops/)")
    hoisted.runQueue = [{ write: fs.readFileSync(file, 'utf-8').replace("getByLabel('Search')", "getByRole('searchbox')"), fixed: true }]
    const [attempt] = (await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts', 'Search')])).attempts
    expect(attempt!.postHealCode).toContain('await expectUrl(page, { matches: /\\/search\\?/, params: { query: data.searchKeyword } })')
    expect(attempt!.postHealCode).toContain("import { expectUrl } from './app'")
  })

  it('refuses to take a parameter, a part or the whole call out (criterion 14)', async () => {
    const both = 'await expectUrl(page, { matches: /\\/search\\?/, params: { query: data.searchKeyword, tab: data.tab } })'
    for (const replace of [
      'await expectUrl(page, { matches: /\\/search\\?/, params: { query: data.searchKeyword } })',
      'await expectUrl(page, { params: { query: data.searchKeyword, tab: data.tab } })',
      '',
    ]) {
      seed(`${VISIBLE}\n  ${both}`)
      expect(await tryEdit(both, replace)).toContain('Removing assertions is not a valid heal')
    }
  })
})

// The script content checks an edit adds, test by test, through the real
// `edit_test_file` handler, with the heal audit run on the same before and
// after files. Both ask `occurrencesAdded`, so they must agree.
const { scanHealDelta } = await import('@server/application/agents/auditor/stages/healer.preScan.js')

describe('an edit that adds a check passing on any page', () => {
  const WHOLE = "await expect(page.locator('body')).toBeVisible()"
  const REAL = "await expect(page.getByText('Saved')).toBeVisible()"
  const spec = (a: string[], b: string[], [suiteA, suiteB] = ['', '']) => {
    const block = (suite: string, title: string, lines: string[]) => {
      const t = `test('${title}', async ({ page }) => {\n  await page.goto('/')\n${lines.map(l => `  ${l}\n`).join('')}})\n`
      return suite ? `test.describe('${suite}', () => {\n${t}})\n` : t
    }
    return `import { test, expect } from '@playwright/test'\n${block(suiteA, suiteA ? 't' : 'A', a)}${block(suiteB, suiteB ? 't' : 'B', b)}`
  }
  const audit = (before: string, after: string) =>
    scanHealDelta({ originalSource: before, healedSource: after, testName: 'A', healedTestPassed: true } as Parameters<typeof scanHealDelta>[0]).introducedWholePageVisible

  /** Run one edit from `before` to `after`; what the tool said, and the file. */
  async function edit(before: string, after: string) {
    const file = seedSpec('tests/a.spec.ts')
    fs.writeFileSync(file, before)
    hoisted.retryBudget.value = 1
    // Claims a fix, so what is on disk afterwards is what the edit tool left.
    hoisted.runQueue = [{ write: null, fixed: true, edits: [{ file: 'tests/a.spec.ts', search: before, replace: after }] }]
    await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts', 'A')])
    return { said: hoisted.toolReplies[0]!, now: fs.readFileSync(file, 'utf-8') }
  }

  it('refuses one that moves the check from one test to another, and leaves the file as it was', async () => {
    const before = spec([WHOLE, REAL], [REAL, REAL])
    const after = spec([REAL, REAL], [WHOLE, REAL])
    const { said, now } = await edit(before, after)
    expect(said).toMatch(/^Error: this edit was not made, and the file is unchanged\./)
    expect(said).toContain('- a check passes on any page: 1 more in one test than before')
    expect(now).toBe(before)
    expect(audit(before, after)).toBe(true)
  })

  it('compares two tests with the same title in different suites each on its own', async () => {
    const before = spec([WHOLE, REAL], [REAL, REAL], ['Orders', 'Refunds'])
    const after = spec([REAL, REAL], [WHOLE, REAL], ['Orders', 'Refunds'])
    expect((await edit(before, after)).now).toBe(before)
    expect(audit(before, after)).toBe(true)
  })

  it('allows one that only moves the check to another line in the same test', async () => {
    const before = spec([WHOLE, REAL], [REAL])
    const after = spec([REAL, WHOLE], [REAL])
    const { said, now } = await edit(before, after)
    expect(said).not.toMatch(/^Error/)
    expect(now).toBe(after)
    expect(audit(before, after)).toBe(false)
  })

  it('names the check the edit adds by its own reason', async () => {
    const before = spec([REAL, REAL], [REAL])
    const after = spec([REAL, "await expect(page.getByText('Saved'))"], [REAL])
    const { said } = await edit(before, after)
    expect(said).toContain('- a check that checks nothing: 1 more in one test than before')
    expect(said).not.toContain('any page')
  })

  it('refuses a second one in a test that already had one', async () => {
    const before = spec([WHOLE, REAL], [REAL])
    const after = spec([WHOLE, WHOLE], [REAL])
    expect((await edit(before, after)).now).toBe(before)
    expect(audit(before, after)).toBe(true)
  })
})

describe('an edit that adds a check that proves nothing: one that can\'t fail, a caught one, or one on the sign-in page', () => {
  const REAL = "await expect(page.getByRole('table')).toContainText('Employee Name')"
  const ADDED: Array<[string, string, string]> = [
    ['cantFail', 'await expect(true).toBe(true)', "- a check that can't fail: 1 more in one test than before"],
    ['caughtCheck', "try { await expect(page.getByText('Saved')).toBeVisible() } catch {}", '- a check whose failure is caught: 1 more in one test than before'],
    ['signInPageCheck', "await expect(page.getByRole('heading', { name: 'Login' })).toBeVisible()", '- a check on the sign-in page, not the page under test: 1 more in one test than before'],
    ['yesNoCheck', "const listed = async () => (await page.getByRole('row').count()) > 0; expect(await listed()).toBe(true)", "- a yes-or-no check that can't say what it saw: 1 more in one test than before"],
  ]
  const STEP = 'the employee list shows'
  // Two tests, each with one step titled as the plan step.
  const spec = (a: string[], b: string[], title = STEP) => {
    const block = (name: string, lines: string[]) =>
      `test('${name}', async ({ page }) => {\n  await test.step('${title}', async () => {\n${lines.map(l => `    ${l}\n`).join('')}  })\n})\n`
    return `// testCaseId=tc-1\nimport { test, expect } from '@playwright/test'\n${block('A', a)}${block('B', b)}`
  }
  const row = (extra: Record<string, unknown> = {}) => {
    hoisted.testCaseRow.value = { _id: 'tc-1', name: 'PIM employee list', mcpSteps: [{ perform: STEP, expect: [{ kind: 'freeform', text: 'The employee list shows' }] }], ...extra }
  }
  async function edit(before: string, after: string) {
    const file = seedSpec('tests/a.spec.ts')
    fs.writeFileSync(file, before)
    hoisted.retryBudget.value = 1
    hoisted.runQueue = [{ write: null, fixed: true, edits: [{ file: 'tests/a.spec.ts', search: before, replace: after }] }]
    await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts', 'A')])
    return { said: hoisted.toolReplies[0]!, now: fs.readFileSync(file, 'utf-8') }
  }

  it.each(ADDED)('refuses one that adds a %s in a step matched to its plan step', async (_, check, line) => {
    row()
    const before = spec([REAL], [REAL])
    const { said, now } = await edit(before, spec([REAL, check], [REAL]))
    expect(said).toMatch(/^Error: this edit was not made/)
    expect(said).toContain(line)
    expect(now).toBe(before)
  })

  it.each(ADDED)('allows one that moves a %s to another line of the same test', async (_, check) => {
    row()
    const after = spec([REAL, check], [REAL])
    const { said, now } = await edit(spec([check, REAL], [REAL]), after)
    expect(said).not.toMatch(/^Error/)
    expect(now).toBe(after)
  })

  it.each(ADDED)('refuses one that moves a %s into another test, and a second one in a test', async (_, check) => {
    row()
    const before = spec([check, REAL], [REAL])
    expect((await edit(before, spec([REAL], [check, REAL]))).now).toBe(before)
    expect((await edit(before, spec([check, check, REAL], [REAL]))).now).toBe(before)
  })

  it("allows a check on the sign-in page in a sign-in step's heal", async () => {
    row({ type: 'fixture', role: 'Admin' })
    const after = spec([REAL, ADDED[2]![1]], [REAL])
    const { said, now } = await edit(spec([REAL], [REAL]), after)
    expect(said).not.toMatch(/^Error/)
    expect(now).toBe(after)
  })

  it('records, and does not refuse, a check on the sign-in page in a step that matches no plan step', async () => {
    row()
    const after = spec([REAL, ADDED[2]![1]], [REAL], 'some other step')
    const before = spec([REAL], [REAL], 'some other step')
    const { said, now } = await edit(before, after)
    expect(said).not.toMatch(/^Error/)
    expect(now).toBe(after)
    // The heal audit, given the same context, counts it.
    const context = { signInStep: false, planSteps: hoisted.testCaseRow.value!.mcpSteps as never }
    expect(scanHealDelta({ originalSource: before, healedSource: after, testName: 'A', healedTestPassed: true, scriptContext: context } as Parameters<typeof scanHealDelta>[0]).introducedSignInPageCheck).toBe(true)
  })

  it('records, and does not refuse, one outside any test', async () => {
    row()
    const before = spec([REAL], [REAL])
    const after = `${before}async function look(page) {\n  await expect(true).toBe(true)\n}\n`
    const { said, now } = await edit(before, after)
    expect(said).not.toMatch(/^Error/)
    expect(now).toBe(after)
  })
})

describe('healer whole-heal check — a heal that drops or narrows a check', () => {
  const testOf = (check: string) => `import { test, expect } from '@playwright/test'\n\ntest('a test', async ({ page }) => {\n  await test.step('The results show', async () => {\n    ${check}\n  })\n})\n`
  const KEPT = "await expect(page.getByText('No Records Found')).toContainText('No Records Found')"
  const NARROWED = "await expect(page.getByText('No Records Found')).toBeVisible()"
  const seed = () => {
    const spec = seedSpec('tests/a.spec.ts')
    fs.writeFileSync(spec, testOf(KEPT))
    return spec
  }

  it.each([1, 3, 5])('sends a heal that narrows a check back twice, then restores the script, at typecheck budget %i', async (budget) => {
    hoisted.retryBudget.value = budget
    const spec = seed()
    hoisted.runQueue = [0, 1, 2].map(() => ({ write: testOf(NARROWED), fixed: true }))
    const { attempts } = await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])
    expect(hoisted.promptLog).toHaveLength(3)
    expect(hoisted.promptLog[1]).toContain('The fix was not kept')
    expect(fs.readFileSync(spec, 'utf-8')).toBe(testOf(KEPT))
    expect(attempts[0]!.healerClaimedFix).toBe(false)
    expect(attempts[0]!.declineReason).toBe('heal-dropped-check')
  })

  it.each([[3, 4], [5, 4], [1, 1]])('counts a type-check retry apart, at typecheck budget %i: %i runs', async (budget, runs) => {
    hoisted.retryBudget.value = budget
    const spec = seed()
    hoisted.typeCheckQueue = [{ ok: false, diagnostics: diag }]
    hoisted.runQueue = [0, 1, 2, 3].map(() => ({ write: testOf(NARROWED), fixed: true }))
    await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])
    expect(hoisted.promptLog).toHaveLength(runs)
    expect(fs.readFileSync(spec, 'utf-8')).toBe(testOf(KEPT))
  })

  it('keeps a correction made after the refusal', async () => {
    const spec = seed()
    const fixedValue = "await expect(page.getByText('No Records Found')).toContainText('No records found')"
    hoisted.runQueue = [{ write: testOf(NARROWED), fixed: true }, { write: testOf(fixedValue), fixed: true }]
    const { attempts } = await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])
    expect(hoisted.promptLog).toHaveLength(2)
    expect(fs.readFileSync(spec, 'utf-8')).toBe(testOf(fixedValue))
    expect(attempts[0]!.healerClaimedFix).toBe(true)
  })

  it('catches a same-count change made through two edits, which the edit guard lets through', async () => {
    const spec = seed()
    hoisted.runQueue = [
      { write: null, fixed: true, edits: [
        { file: 'tests/a.spec.ts', search: "page.getByText('No Records Found')", replace: "page.locator('span').first()" },
        { file: 'tests/a.spec.ts', search: ".toContainText('No Records Found')", replace: '.toBeVisible()' },
      ] },
      { write: testOf(KEPT), fixed: true },
    ]
    await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])
    expect(hoisted.toolReplies.every(r => !r.startsWith('Error'))).toBe(true)
    expect(hoisted.promptLog).toHaveLength(2)
    expect(hoisted.promptLog[1]).toContain('The fix was not kept')
    expect(fs.readFileSync(spec, 'utf-8')).toBe(testOf(KEPT))
  })

  it("keeps the refused check's words out of the run log while the model reads them", async () => {
    seed()
    hoisted.runQueue = [0, 1, 2].map(() => ({ write: testOf(NARROWED), fixed: true }))
    const ctx = makeCtx() as unknown as { log: ReturnType<typeof vi.fn> }
    await runMcpHealer(ctx as never, [failure('tests/a.spec.ts')])
    expect(hoisted.promptLog[1]).toContain('No Records Found')
    const logged = ctx.log.mock.calls.map(c => String(c[1])).join('\n')
    expect(logged).toContain('check(s) taken away or loosened')
    expect(logged).not.toContain('No Records Found')
    // And the runner is told to keep the refusal out of every log it writes.
    expect(hoisted.notLogged.some(t => t.includes('No Records Found'))).toBe(true)
  })
})

describe('a soft check counts as a check for the healer', () => {
  const testOf = (check: string) => `import { test, expect } from '@playwright/test'\n\ntest('a test', async ({ page }) => {\n  await page.getByRole('button', { name: 'Go' }).click()\n  ${check}\n})\n`
  const SOFT = "await expect.soft(page.getByRole('table')).toBeVisible()"

  it('refuses an edit that removes the only soft check', async () => {
    const spec = seedSpec('tests/a.spec.ts')
    fs.writeFileSync(spec, testOf(SOFT))
    hoisted.runQueue = [{ write: null, fixed: false, reason: 'gave up', edits: [{ file: 'tests/a.spec.ts', search: SOFT, replace: "await page.waitForTimeout(10)" }] }]
    await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])
    expect(hoisted.toolReplies[0]).toMatch(/^Error: this replacement would decrease the `expect\(\.\.\.\)` count from 1 to 0/)
  })

  it("is counted by the heal audit as a removed check", async () => {
    const { scanHealDelta } = await import('@server/application/agents/auditor/stages/healer.preScan.js')
    const flags = scanHealDelta({ testName: 'a test', originalSource: testOf(SOFT), healedSource: testOf('await page.waitForTimeout(10)') } as never)
    expect(flags.assertionCountDelta).toBe(-1)
  })
})

describe('the healer and links test code leaves in the run folder', () => {
  it('never opens a failing script that is a link, so its target is untouched', async () => {
    const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ottotester-heal-link-')), 'server-file.txt')
    try {
      fs.writeFileSync(outside, 'keep')
      fs.mkdirSync(path.join(runDir, 'tests'), { recursive: true })
      fs.symlinkSync(outside, path.join(runDir, 'tests/a.spec.ts'))
      hoisted.runQueue = [{ write: null, fixed: false, edits: [{ file: 'tests/a.spec.ts', search: 'keep', replace: 'CHANGED' }] }]

      await runMcpHealer(makeCtx(), [failure('tests/a.spec.ts')])

      expect(hoisted.toolReplies).toEqual([])
      expect(fs.readFileSync(outside, 'utf-8')).toBe('keep')
    } finally {
      fs.rmSync(path.dirname(outside), { recursive: true, force: true })
    }
  })

  it('puts a script back in place of a link, never through it', () => {
    const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ottotester-heal-link-')), 'server-file.txt')
    try {
      fs.writeFileSync(outside, 'keep')
      fs.mkdirSync(path.join(runDir, 'tests'), { recursive: true })
      const spec = path.join(runDir, 'tests/a.spec.ts')
      fs.symlinkSync(outside, spec)
      restoreScript(runDir, spec, ORIGINAL, 'tests/a.spec.ts', () => undefined)
      expect(fs.readFileSync(outside, 'utf-8')).toBe('keep')
      expect(fs.lstatSync(spec).isSymbolicLink()).toBe(false)
      expect(fs.readFileSync(spec, 'utf-8')).toBe(ORIGINAL)
    } finally {
      fs.rmSync(path.dirname(outside), { recursive: true, force: true })
    }
  })
})
