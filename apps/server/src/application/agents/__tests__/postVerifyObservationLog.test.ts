/**
 * The run log reports offered-vs-kept even when the analyzer keeps
 * nothing.
 *
 * The whole point of the line is to answer "did the generator's
 * observations earn their place" without a database query, and the
 * answer that matters most is zero. An offer of twelve that produced no
 * lessons is the signal that the reporting is not worth its tokens; an
 * offer of twelve that produced three is the signal that it is.
 *
 * It shipped inside the `extracted.candidates.length > 0` branch, which
 * is the one branch that does not run when nothing survives the judge.
 * The comment above it claimed the opposite, so the code and its own
 * documentation disagreed and only a reader comparing them would have
 * noticed. Codex did, in review.
 *
 * The extractor and the repository are mocked: this is about which log
 * lines a given outcome produces, and standing up either would test
 * them instead.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  extractFromGenerationPlans: vi.fn(),
  upsertHints: vi.fn(),
  recordAgentExecution: vi.fn(),
}))

vi.mock('@server/domain/hints/index.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@server/domain/hints/index.js')
  return {
    ...actual,
    extractFromGenerationPlans: hoisted.extractFromGenerationPlans,
    upsertHints: hoisted.upsertHints,
  }
})

vi.mock('@server/application/agents/agentExecutions.js', () => ({
  recordAgentExecution: hoisted.recordAgentExecution,
}))

const { runPostVerifyGeneratorHintExtraction } = await import('@server/application/agents/generator.js')

/** The Playwright rows the verifier matches attempts against. The
 * attempt below already carries a canonical `plan`, so this only has to
 * exist for the name lookup. */
const results = [{ name: 'login', status: 'passed' }] as never

/** One attempt that passed, carrying observations the generator reported. */
const attempt = {
  file: 'tests/login.spec.ts',
  testName: 'login',
  observations: [
    { category: 'selector', description: 'the role dropdown is a custom component' },
    { category: 'selector', description: 'the username field is input[name=username]' },
  ],
  plan: {
    summary: 's',
    items: [{ id: '1', category: 'selector', status: 'verified', hypothesis: 'h', approach: 'a' }],
  },
}

function makeCtx() {
  const lines: string[] = []
  return {
    lines,
    ctx: {
      runId: 'r1',
      workspaceId: 'ws1',
      applicationId: 'app1',
      variantId: 'v1',
      applicationName: 'App',
      request: {} as never,
      orgAgentModels: undefined,
      log: (_level: string, msg: string) => lines.push(msg),
    } as never,
  }
}

beforeEach(() => {
  hoisted.extractFromGenerationPlans.mockReset()
  hoisted.upsertHints.mockReset()
  hoisted.recordAgentExecution.mockReset()
  hoisted.upsertHints.mockResolvedValue({
    inserted: 0, reinforced: 0, superseded: 0, gracedOut: 0,
    evicted: 0, validationRejected: 0, semanticDropped: 0,
  })
})

describe('the offered-vs-kept line', () => {
  it('is logged when the analyzer keeps nothing', async () => {
    // The case that was missing. The judge rejected everything, so no
    // candidate reaches persistence and the branch that used to hold
    // this log never runs.
    hoisted.extractFromGenerationPlans.mockResolvedValue({ candidates: [] })

    const { ctx, lines } = makeCtx()
    await runPostVerifyGeneratorHintExtraction([attempt] as never, results, ctx)

    const line = lines.find(l => l.includes('offered'))
    expect(line, 'expected an offered-vs-kept line with zero kept').toBeDefined()
    expect(line).toContain('offered 2 observation(s)')
    expect(line).toContain('kept 0')
  })

  it('counts a reinforced lesson as kept, not only a new one', async () => {
    // "Kept" is wider than "inserted". An accepted observation that
    // matched something already stored was still kept, and reporting
    // "kept 0" for that run would say the opposite of what happened.
    hoisted.extractFromGenerationPlans.mockResolvedValue({
      candidates: [{ candidate: { category: 'selector', pattern: 'p' }, sourceTestName: 'login' }],
    })
    hoisted.upsertHints.mockResolvedValue({
      inserted: 0, reinforced: 2, superseded: 1, gracedOut: 0,
      evicted: 0, validationRejected: 0, semanticDropped: 0,
    })

    const { ctx, lines } = makeCtx()
    await runPostVerifyGeneratorHintExtraction([attempt] as never, results, ctx)

    expect(lines.find(l => l.includes('offered'))).toContain('kept 3')
  })

  it('reports the kept count when some survive', async () => {
    hoisted.extractFromGenerationPlans.mockResolvedValue({
      candidates: [{ candidate: { category: 'selector', pattern: 'p' }, sourceTestName: 'login' }],
    })
    hoisted.upsertHints.mockResolvedValue({
      inserted: 1, reinforced: 0, superseded: 0, gracedOut: 0,
      evicted: 0, validationRejected: 0, semanticDropped: 0,
    })

    const { ctx, lines } = makeCtx()
    await runPostVerifyGeneratorHintExtraction([attempt] as never, results, ctx)

    expect(lines.find(l => l.includes('offered'))).toContain('kept 1')
  })

  it('says nothing when the generator reported nothing', async () => {
    // No offer, no line. The log answers a question nobody asked
    // otherwise, and every run that reports nothing would carry it.
    hoisted.extractFromGenerationPlans.mockResolvedValue({ candidates: [] })

    const { ctx, lines } = makeCtx()
    const noObservations = { ...attempt, observations: undefined }
    await runPostVerifyGeneratorHintExtraction([noObservations] as never, results, ctx)

    expect(lines.find(l => l.includes('offered'))).toBeUndefined()
  })
})
