/**
 * Shared setup for the planner-phase tests: the real planner phase and
 * the real agent loop, with only the SDK call and the planner's data loads
 * stood in for.
 *
 * Three test files (`plannerPhaseLoginRefused`, `plannerPhaseStepLimit`,
 * `plannerPhaseSupplierFailure`) carried the same dozen stand-ins and the
 * same run context, and a stand-in fixed in one stayed broken in the
 * others. Each file imports this one first, before it loads the planner,
 * so the stand-ins below are in place when the planner's own imports run.
 * A file adds its own for what only it needs.
 *
 * Named with a leading underscore, like the other shared test helpers, so
 * vitest never collects it as a test file.
 */
import { vi } from 'vitest'
import { TokenTracker } from '../tokenTracker.js'

/** What the stand-ins read. `generateText` is the SDK call, whose
 * answers each test sets up; `budget` is the run's planner limit, which a
 * file sets to what it needs before the planner runs, or null for the real
 * resolver. `realUserPrompt` swaps the stand-in prompt for the real one, so
 * a file can read what the run told the planner. */
const planner = vi.hoisted(() => ({
  generateText: vi.fn(),
  budget: { steps: 3, perTest: 3, tests: 1, prerequisiteRoom: 0, source: 'server' } as {
    steps: number
    perTest: number
    tests: number
    prerequisiteRoom: number
    source: 'org' | 'globalAdmin' | 'server' | 'builtIn'
  } | null,
  realUserPrompt: false,
  /** Whether the near-duplicate judge is on. Off unless a file turns it on. */
  dedupJudgeEnabled: false,
  /** The roles of the variant's saved logins. */
  credentialRoles: [] as string[],
  /** The variant's saved sign-in and setup steps. */
  fixturePlans: [] as Array<{ role?: string; stateId?: string; type: 'fixture'; name?: string }>,
  /** The workspace's test mailbox address, or null for none connected. */
  mailboxAddress: null as string | null,
  /** Stands in for `findEmail`, the one mail reader. */
  findEmail: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ status: 'none' })),
}))
export { planner }

vi.mock('@server/infrastructure/llm/modelClients.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@server/infrastructure/llm/modelClients.js')
  return { ...actual, chatModel: (_supplier: string, modelId: string) => `model:${modelId}` }
})
vi.mock('ai', async () => {
  const actual = await vi.importActual<typeof import('ai')>('ai')
  return { ...actual, generateText: (...args: unknown[]) => planner.generateText(...args) }
})
vi.mock('../prompts/planner.js', async () => {
  const actual = await vi.importActual<typeof import('../prompts/planner.js')>('../prompts/planner.js')
  return {
    buildPlannerSystemPrompt: async () => ({ body: 'sys', name: 'planner.system', version: 1, versionId: null }),
    buildPlannerUserPrompt: (ctx: Parameters<typeof actual.buildPlannerUserPrompt>[0]) =>
      (planner.realUserPrompt ? actual.buildPlannerUserPrompt(ctx) : 'plan the app'),
  }
})
vi.mock('../mcp/catalogTrimmer.js', () => ({ trimMcpCatalog: () => {} }))
vi.mock('../resolveAgentConfig.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../resolveAgentConfig.js')
  return { ...actual, resolveAgentConfig: () => ({ model: 'openrouter:anthropic/claude-sonnet-5' }) }
})
vi.mock('../agentCapabilityRequirements.js', () => ({
  checkAgentModelCapabilities: async (_agent: string, modelSpec: string) => ({ outcome: 'allowed', modelSpec }),
  capabilityBlockedMessage: () => '',
  capabilityOverrideInUseMessage: () => '',
}))
vi.mock('@server/domain/credentials/index.js', () => ({
  getCredentials: async () => planner.credentialRoles.map(role => ({ id: `login-${role}`, roles: [role], steps: [] })),
}))
vi.mock('@server/application/mailboxes/index.js', () => ({
  getMailbox: async () => (planner.mailboxAddress ? { address: planner.mailboxAddress } : null),
  findEmail: (...args: unknown[]) => planner.findEmail(...args),
}))
vi.mock('@server/application/fixtures/service.js', () => ({ getFixturePlans: async () => planner.fixturePlans }))
vi.mock('@server/application/budgets/index.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@server/application/budgets/index.js')
  const real = actual.resolvePlannerBudget as typeof import('@server/application/budgets/index.js').resolvePlannerBudget
  return {
    ...actual,
    resolvePlannerBudget: async (...args: Parameters<typeof real>) => (planner.budget ? { ...planner.budget } : real(...args)),
  }
})
vi.mock('@server/domain/testPlans/index.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@server/domain/testPlans/index.js')
  return {
    ...actual,
    TestPlanRepository: class {
      async find() { return null }
      async ensure() { return { _id: 'plan-1' } }
    },
  }
})
vi.mock('@server/domain/testCases/index.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@server/domain/testCases/index.js')
  return {
    ...actual,
    testCaseRepo: {
      findByPlan: async () => [],
      findProvidersForVariant: async () => [],
      // The save step's relink for deleted prerequisite tests: none here.
      relinkDeletedPrerequisites: async () => ({ relinked: [], unblocked: [] }),
    },
  }
})
vi.mock('@server/db/models/AppSettings.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@server/db/models/AppSettings.js')
  return { ...actual, resolveInputClassesCap: () => ({ value: 6 }), resolveDedupJudgeEnabled: () => planner.dedupJudgeEnabled }
})

/** The run context the planner phase is given. `maxTestCases` and the
 * instructions are the request's; `isCancelled` and `log` are the file's
 * own, so it can cancel mid-run or read what was logged. */
export function plannerContext(opts: {
  runDir: string
  maxTestCases: number
  aiInstructions: string
  /** The template's "Automatically plan prerequisite tests", as the run
   * request carries it. On unless a file says otherwise. */
  planPrerequisiteTests?: boolean
  isCancelled?: () => boolean
  log?: (level: string, msg: string) => void
}): never {
  return {
    runId: 'run-1',
    runDir: opts.runDir,
    workspaceId: 'ws-1',
    orgId: 'org-1',
    request: {
      applicationId: 'app-1',
      variant: { id: 'var-1', baseUrl: 'https://example.com' },
      aiInstructions: opts.aiInstructions,
      maxTestCases: opts.maxTestCases,
      planPrerequisiteTests: opts.planPrerequisiteTests ?? true,
    },
    browserConfig: { type: 'chromium' },
    progress: { status: 'running' },
    tokenTracker: new TokenTracker(),
    isCancelled: opts.isCancelled ?? (() => false),
    onProgress: () => {},
    log: opts.log ?? (() => {}),
  } as never
}
