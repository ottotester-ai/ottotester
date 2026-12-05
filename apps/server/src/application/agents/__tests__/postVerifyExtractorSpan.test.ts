/**
 * The post-run gen-hints extractor opens its span under the run.
 *
 * It runs after generation, outside every phase, and the run's top span
 * is never the active context, so a span opened with no parent starts a
 * trace of its own. On a live Langfuse run that is what happened: the
 * run's trace held everything except this extractor, which sat alone.
 * The orchestrator now passes the run's trace and the extractor hands it
 * on as `parent`.
 *
 * The extractor, the repository and the provider are stand-ins: this is
 * about which parent the span is opened with.
 */
import { describe, it, expect, vi } from 'vitest'

const hoisted = vi.hoisted(() => ({
  extractFromGenerationPlans: vi.fn(async () => ({ candidates: [], considered: 0 })),
  upsertHints: vi.fn(),
  recordAgentExecution: vi.fn(),
  startAgentSpan: vi.fn(() => ({ span: { end: () => {} }, ctx: {}, startedAtMs: 0 })),
}))

vi.mock('@server/domain/hints/index.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@server/domain/hints/index.js')
  return { ...actual, extractFromGenerationPlans: hoisted.extractFromGenerationPlans, upsertHints: hoisted.upsertHints }
})

vi.mock('@server/application/agents/agentExecutions.js', () => ({
  recordAgentExecution: hoisted.recordAgentExecution,
}))

vi.mock('@server/infrastructure/observability/index.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@server/infrastructure/observability/index.js')
  return {
    ...actual,
    getProvider: () => ({
      startAgentSpan: hoisted.startAgentSpan,
      endAgentSpan: () => 0,
      buildTelemetryOptions: () => ({ isEnabled: false }),
    }),
  }
})

const { runPostVerifyGeneratorHintExtraction } = await import('@server/application/agents/generator.js')

const attempt = {
  file: 'tests/login.spec.ts',
  testName: 'login',
  observations: [{ category: 'selector', description: 'the username field is input[name=username]' }],
  plan: { summary: 's', items: [{ id: '1', category: 'selector', status: 'verified', hypothesis: 'h', approach: 'a' }] },
}

describe('the post-run gen-hints extractor span', () => {
  it('opens under the run it was given', async () => {
    const runTrace = { run: 'handle' } as never
    await runPostVerifyGeneratorHintExtraction([attempt] as never, [{ name: 'login', status: 'passed' }] as never, {
      runId: 'r1', workspaceId: 'ws1', orgId: 'org1', applicationId: 'app1', variantId: 'v1',
      request: {} as never, runTrace, log: () => {},
    } as never)
    expect(hoisted.startAgentSpan).toHaveBeenCalledWith(
      expect.objectContaining({ agent: 'extractor', parent: runTrace }),
    )
  })
})
