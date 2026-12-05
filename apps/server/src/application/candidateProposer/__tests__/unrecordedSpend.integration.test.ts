/**
 * Spend that a failing step once dropped reaches the organization's
 * monthly spend and the out-of-run ledger, through the real accounting
 * helpers, `recordOutOfRunSpend` and real Mongoose. A grading job whose
 * judge throws still has its spend saved, and the proposer's and the
 * duplicate check's trackers land under their own sources and the user who
 * started them. The transports' own tests check each failure path calls
 * these helpers once; this checks what the helpers then save.
 *
 * Mocked: the BI seam, for a known price; the judge, which records a known
 * spend and then throws; and the grading job's lookups. The accounting
 * chain is real.
 *
 * Skips when Mongo isn't reachable on the dev port; CI runs it.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IModelPricing } from '@server/db/biModels/ModelPricing.js'
import type { CandidateGradingOutboxRow } from '@server/db/models/CandidateGradingOutbox.js'

const biState = vi.hoisted(() => ({ listModelPricing: vi.fn() }))
vi.mock('@server/infrastructure/bi/index.js', () => ({
  getMetricsRepository: () => ({ listModelPricing: biState.listModelPricing }),
}))

const judge = vi.hoisted(() => ({ scoreCandidatePasses: vi.fn() }))
vi.mock('../proposalScoring.js', async importActual => ({
  ...(await importActual<typeof import('../proposalScoring.js')>()),
  scoreCandidatePasses: (input: unknown) => judge.scoreCandidatePasses(input),
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({ getOrgIdForWorkspace: async () => 'org-1' }))
vi.mock('@server/infrastructure/auth/deploymentNote.js', () => ({ canSignNotes: async () => false }))
// The credit check and the model list are stubbed; recording spend, which
// goes through the same port, stays real.
vi.mock('@server/application/entitlement/index.js', async importActual => {
  const actual = await importActual<typeof import('@server/application/entitlement/index.js')>()
  return {
    ...actual,
    entitlement: () => ({ ...actual.entitlement(), requireCredits: async () => {}, allowedModelsForWorkspace: async () => ({}) }),
  }
})
vi.mock('@server/domain/candidateTests/candidateGradingOutboxRepository.js', () => ({
  CANDIDATE_GRADING_TRANSPORT_NAME: 'candidate-grading',
}))
vi.mock('@server/application/telemetry/collect.js', () => ({ collectProposalRecords: async () => ({ queued: 0, skipped: {} }) }))

const { OrgUsage } = await import('@server/db/models/OrgUsage.js')
const { OutOfRunSpend } = await import('@server/db/models/OutOfRunSpend.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')
const { candidateGradingTransport } = await import('../gradingTransport.js')
const { accountProposalTrackers, accountDedupTracker } = await import('../proposalScoring.js')
const { periodForDate } = await import('@server/application/spend/usagePeriod.js')

const TEST_URI = 'mongodb://localhost:27018/ottotester-unrecorded-spend-integration'
const MODEL = 'anthropic:claude-haiku-4-5'
const CANDIDATE = { name: 'c1', description: 'd', intent: 'happy-path', tags: [] }

/** 100¢ per million input tokens, 500¢ per million output tokens. */
function pricingRow(): IModelPricing {
  return {
    _id: 'test', namePattern: MODEL, provider: null, inputCentsPer1M: 100, outputCentsPer1M: 500,
    effectiveFrom: new Date(0), createdAt: new Date(0), updatedAt: new Date(0),
  } as unknown as IModelPricing
}

/** Usage worth exactly 100¢ at that price: a million input tokens. */
const HUNDRED_CENTS = {
  usage: { promptTokens: 1_000_000, completionTokens: 0, totalTokens: 1_000_000, inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
  modelSpec: MODEL,
}

async function reachable(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    await mongoose.disconnect().catch(() => {})
    return false
  }
}
const suite = (await reachable()) ? describe : describe.skip

suite('spend a failing step once dropped (real Mongoose)', () => {
  const period = periodForDate(new Date())

  beforeAll(async () => {
    await OrgUsage.init()
    await OutOfRunSpend.init()
  })
  afterAll(async () => {
    await mongoose.connection.dropDatabase()
    await mongoose.disconnect()
  })
  beforeEach(async () => {
    await OrgUsage.deleteMany({})
    await OutOfRunSpend.deleteMany({})
    biState.listModelPricing.mockResolvedValue([pricingRow()])
  })

  it('saves what the grading judge spent before it threw, once, under the grading source and its user', async () => {
    judge.scoreCandidatePasses.mockImplementation(async (input: { scorerUsageSink: { record: (e: unknown) => void } }) => {
      input.scorerUsageSink.record({ ...HUNDRED_CENTS, agent: 'auditor' })
      throw new Error('judge down')
    })
    const row = {
      _id: 'grading-1', transport: 'candidate-grading', workspaceId: 'ws-1', applicationId: 'app-1', proposalId: 'p-1',
      triggeredByUserId: 'user-7', status: 'inFlight', attempts: 1, createdAt: new Date(), updatedAt: new Date(),
      payload: {
        filename: 'spec.pdf', extractedText: 'text', kept: [CANDIDATE], refined: [CANDIDATE], refinedSourceOrdinals: [0], candidateIds: ['cand-1'],
        proposerModel: MODEL, refinerModel: MODEL, passUsage: { proposer: { costCents: 2 }, refiner: { costCents: 1 } },
      },
    } as unknown as CandidateGradingOutboxRow

    const out = await candidateGradingTransport.dispatch(row)
    expect(out).toMatchObject({ kind: 'failed', reason: 'judge down' })
    const ledger = await OutOfRunSpend.find({ orgId: 'org-1' }).lean()
    expect(ledger).toHaveLength(1)
    expect(ledger[0]).toMatchObject({ source: 'auditor', userId: 'user-7', costCents: 100, period })
    const usage = await OrgUsage.findOne({ orgId: 'org-1', period }).lean()
    expect(usage).toMatchObject({ agentCostCents: 100, bySource: { auditor: { costCents: 100 } } })
  })

  it("saves the proposer's and the duplicate check's spend under their own sources", async () => {
    const proposer = new TokenTracker()
    proposer.asUsageSink().record({ ...HUNDRED_CENTS, agent: 'proposer' })
    const dedupJudge = new TokenTracker()
    dedupJudge.asUsageSink().record({ ...HUNDRED_CENTS, agent: 'dedupJudge' })
    dedupJudge.asUsageSink().record({ ...HUNDRED_CENTS, agent: 'dedupJudge' })

    await accountProposalTrackers({ orgId: 'org-1', userId: 'user-7', proposer, refiner: new TokenTracker() })
    await accountDedupTracker({ orgId: 'org-1', userId: 'user-7', dedupJudge })

    const bySource = Object.fromEntries((await OutOfRunSpend.find({ orgId: 'org-1' }).lean()).map(r => [r.source, r.costCents]))
    expect(bySource).toEqual({ proposer: 100, dedupJudge: 200 })
    const usage = await OrgUsage.findOne({ orgId: 'org-1', period }).lean()
    expect(usage).toMatchObject({ agentCostCents: 300, bySource: { proposer: { costCents: 100 }, dedupJudge: { costCents: 200 } } })
  })
})
