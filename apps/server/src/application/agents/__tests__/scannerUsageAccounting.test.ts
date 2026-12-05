/**
 * Scan-path usage-accounting test.
 *
 * Proves the end-to-end out-of-run accounting contract for a scan:
 *
 *   1. `scanVariantUrl` THREADS the injected `usageSink` into its
 *      `callLlm` calls — verified by a `callLlm` mock that records into
 *      whatever sink it was handed (the production gate does exactly
 *      this via `opts.usageSink?.record(...)`).
 *   2. The collected spend, summarized against the pricing catalog and
 *      handed to `recordOutOfRunSpend`, fires ONE `orgUsageRepo.incrementUsage`
 *      carrying both the summary total (`agentCostCents`) and the
 *      per-source breakdown (`bySource.scanner.costCents`), and NEVER
 *      `runCount`.
 *
 * The seams mocked: `callLlm` (so no real LLM/network), the metrics
 * repo (the pricing catalog), and `orgUsageRepo` (the `$inc`, captured).
 * A REAL `TokenTracker` + REAL scanner + REAL `recordOutOfRunSpend` run
 * — so the sink-threading and the cost rollup are the production code,
 * not stubs. (The route wrapper itself is a four-line shim over exactly
 * this sequence — `new TokenTracker()` → sink into `scanVariantUrl` →
 * `recordOutOfRunSpend` — so exercising the sequence here is the
 * load-bearing coverage; the route's `getOrgIdForWorkspace` resolution
 * is a thin Mongo read covered elsewhere.)
 *
 * The regression this guards: if the scanner stops threading the sink
 * (or the accounting stops emitting `bySource`), the `bySource.scanner`
 * assertion goes red.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { IModelPricing } from '@server/db/biModels/ModelPricing.js'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'

// Mock `callLlm` BEFORE importing the scanner (ESM-namespace mocking via
// `vi.hoisted` + factory — see `scannerSearchEscalation.test.ts`). The
// mock simulates the gate's usage-sink behavior: it records a fixed,
// priced usage into whatever sink the caller threaded in, then returns a
// minimal `submitScan` / `submitContext` tool-call response so the
// scanner's field extraction proceeds.
const hoisted = vi.hoisted(() => ({
  callLlmMock: vi.fn(),
}))
// Override ONLY `callLlm`; keep every other real export (notably
// `parseModelSpec`, which `TokenTracker.summarize` calls to attribute
// cost — a bare `{ callLlm }` mock would make summarize fail to parse
// the model spec and drop the cost to 0).
vi.mock('@server/infrastructure/llm/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/infrastructure/llm/index.js')>()
  return { ...actual, callLlm: hoisted.callLlmMock }
})

// Pricing catalog + `$inc` seam.
const metricsState = vi.hoisted(() => ({
  listModelPricing: vi.fn(),
}))
vi.mock('@server/infrastructure/bi/index.js', () => ({
  getMetricsRepository: () => ({
    listModelPricing: metricsState.listModelPricing,
  }),
}))

// `resolveAgentConfig` fires a fire-and-forget `ensureModelPriced(...)`
// (a "have we priced this model?" backfill) that reaches into a real
// Mongo collection. In this unit test there is no DB, so the dangling
// promise would hang the run. Stub it to a no-op — it's orthogonal to
// the accounting contract under test. (The cost rollup uses the pricing
// rows we hand `recordOutOfRunSpend` via the mocked metrics repo.)
vi.mock('@server/infrastructure/bi/pricing.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/infrastructure/bi/pricing.js')>()
  return { ...actual, ensureModelPriced: vi.fn(async () => {}) }
})
const orgUsageState = vi.hoisted(() => ({
  incrementUsage: vi.fn().mockResolvedValue(undefined),
}))
// Spread the REAL module and override only the DB-touching `incrementUsage`
// so `resolveByUserKey` runs its real coercion logic.
vi.mock('@server/domain/spend/orgUsageRepository.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/domain/spend/orgUsageRepository.js')
  >('@server/domain/spend/orgUsageRepository.js')
  return { ...actual, incrementUsage: orgUsageState.incrementUsage }
})

const download = vi.hoisted(() => ({ fetchRemoteDocument: vi.fn() }))
vi.mock('@server/infrastructure/urlFetch/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/infrastructure/urlFetch/index.js')>()),
  fetchRemoteDocument: download.fetchRemoteDocument,
}))

import { scanVariantUrl } from '@server/application/agents/scanner.js'
import { answerEveryDownload } from './_scanDownload.js'
import { recordOutOfRunSpend } from '@server/application/spend/recordOutOfRunSpend.js'
import { TokenTracker } from '@server/application/agents/tokenTracker.js'

const STUB_HTML = '<html><head><title>test</title></head><body>some text here</body></html>'

function row(
  namePattern: string,
  inputCentsPer1M: number,
  outputCentsPer1M: number,
): IModelPricing {
  return {
    _id: 'test',
    namePattern,
    provider: null,
    inputCentsPer1M,
    outputCentsPer1M,
    effectiveFrom: new Date(0),
    createdAt: new Date(0),
    updatedAt: new Date(0),
  } as unknown as IModelPricing
}

// Haiku: 100¢/M input, 500¢/M output. Each modeled call below records
// 1,000,000 prompt + 200,000 completion = 100¢ + 100¢ = 200¢ per call.
const PRICING_ROWS: IModelPricing[] = [row('anthropic:claude-haiku-4-5', 100, 500)]
const PER_CALL_CENTS = 200

/** Make `callLlm` record a fixed priced usage into the handed sink (as
 * the real gate does), then return the right tool-call response shape. */
function wireCallLlm(): void {
  hoisted.callLlmMock.mockImplementation(async (opts: {
    usageSink?: LlmUsageSink
    tools?: Record<string, unknown>
  }) => {
    // Simulate the gate: persist this call's normalized usage through
    // the injected sink exactly once. Full `NormalizedUsage` shape —
    // `promptTokens === inputTokens`, `completionTokens === outputTokens`
    // by construction.
    opts.usageSink?.record({
      usage: {
        promptTokens: 1_000_000,
        completionTokens: 200_000,
        totalTokens: 1_200_000,
        inputTokens: 1_000_000,
        outputTokens: 200_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      },
      agent: 'agent:scanner:call1',
      modelSpec: 'anthropic:claude-haiku-4-5',
    })
    // Return whichever forced tool the call asked for.
    if (opts.tools && 'submitContext' in opts.tools) {
      return {
        toolCalls: [{ toolName: 'submitContext', args: { applicationUsageContext: 'It is a test app.' } }],
        text: '',
        usage: {},
      }
    }
    return {
      toolCalls: [{ toolName: 'submitScan', args: { applicationSummary: 'A test app.', applicationDomain: 'testing' } }],
      text: '',
      usage: {},
    }
  })
}

beforeEach(() => {
  answerEveryDownload(download.fetchRemoteDocument, { html: STUB_HTML })
  hoisted.callLlmMock.mockReset()
  metricsState.listModelPricing.mockReset()
  metricsState.listModelPricing.mockResolvedValue(PRICING_ROWS)
  orgUsageState.incrementUsage.mockClear()
  wireCallLlm()
})


describe('scan path → OrgUsage accounting', () => {
  it('threads the sink through the scan and accounts under bySource.scanner', { timeout: 20_000 }, async () => {
    // This mirrors the route: a tracker, its sink into the scan, then
    // recordOutOfRunSpend after. Capture the exact sink instance so we
    // can assert every call received THAT one (not just "some sink").
    const tracker = new TokenTracker()
    const sink = tracker.asUsageSink()
    const result = await scanVariantUrl('https://example.com', {
      billing: { orgId: 'org-test' },
      usageSink: sink,
    })
    // The scan completed and produced fields (proves the calls ran).
    expect(result.applicationSummary).toBe('A test app.')

    // The non-login-walled happy path makes 2 LLM calls (Call 1 +
    // usage-context Call 2), each recording 200¢ → 400¢ collected.
    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(2)
    // Every call received the SAME sink instance — strict equality, so the
    // test fails if the scanner ever created a fresh sink per call instead
    // of threading the one it was handed (caught in review).
    for (const call of hoisted.callLlmMock.mock.calls) {
      expect(call[0].usageSink).toBe(sink)
    }

    const accountResult = await recordOutOfRunSpend({
      orgId: 'org-9',
      source: 'scanner',
      tokenTracker: tracker,
      timestamp: new Date(Date.UTC(2026, 4, 20)),
      log: () => {},
    })
    expect(accountResult.accounted).toBe(true)
    expect(accountResult.agentCostCents).toBe(2 * PER_CALL_CENTS)

    expect(orgUsageState.incrementUsage).toHaveBeenCalledTimes(1)
    const [orgId, period, inc] = orgUsageState.incrementUsage.mock.calls[0]!
    expect(orgId).toBe('org-9')
    expect(period).toBe('2026-05')
    expect(inc.agentCostCents).toBe(2 * PER_CALL_CENTS)
    expect(inc.bySource).toEqual({ scanner: { costCents: 2 * PER_CALL_CENTS } })
    // Never a run.
    expect(inc.runCount).toBeUndefined()
  })
})
