/**
 * The test-reviews route: a test's reviews are read only within the
 * caller's workspace, and a repair's diff is masked on both sides.
 *
 * The membership gate is a stand-in that sets the workspace from the URL,
 * as the real gate does once membership is checked. The route, its use
 * case (`testReviews.ts`) and the masking are real; the repositories are
 * stand-ins holding one test in workspace A.
 */
import express, { type Request, type Response, type NextFunction, type Express } from 'express'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const SECRET = 'hunter2-acme-password'
const CODE = `test('Pay', async ({ page }) => { await page.fill('#pw', '${SECRET}') })`
const EDITED = `${CODE}\n// edited after the review`

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireWorkspaceMember: (req: Request, _res: Response, next: NextFunction) => {
    (req as unknown as Record<string, unknown>).workspaceId = req.params.workspaceId
    next()
  },
}))
vi.mock('@server/domain/testCases/caseRepository.js', () => ({
  testCaseRepo: {
    findById: async (id: string) => (['tc-1', 'tc-2', 'tc-3', 'tc-4', 'tc-5', 'tc-6', 'tc-7'].includes(id) ? { _id: id, workspaceId: 'ws-a', variantId: 'var-1', name: 'Pay', mcpSteps: [] } : null),
    findAllByVariant: async (_variantId: string, workspaceId: string) => (workspaceId === 'ws-a' ? ['tc-1', 'tc-2', 'tc-3', 'tc-4', 'tc-5'].map(id => ({ _id: id, workspaceId: 'ws-a', variantId: 'var-1', name: 'Pay', mcpSteps: [] })) : []),
  },
}))
vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  // tc-3's script was edited after its review.
  findByTestCaseId: async (id: string) => ({ testCaseId: id, workspaceId: 'ws-a', scriptCode: id === 'tc-3' ? EDITED : CODE }),
  findByTestCaseIds: async () => [{ testCaseId: 'tc-1', workspaceId: 'ws-a', scriptCode: CODE }, { testCaseId: 'tc-2', workspaceId: 'ws-a', scriptCode: CODE }, { testCaseId: 'tc-3', workspaceId: 'ws-a', scriptCode: EDITED }, { testCaseId: 'tc-4', workspaceId: 'ws-a', scriptCode: CODE }, { testCaseId: 'tc-5', workspaceId: 'ws-a', scriptCode: CODE }],
}))
const secretLookup = vi.hoisted(() => vi.fn(async () => ['hunter2-acme-password']))
vi.mock('@server/domain/credentials/index.js', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@server/domain/credentials/index.js')),
  getCredentialSecretValues: secretLookup,
}))
const { fingerprintScriptSource } = await import('@server/domain/testScripts/scriptFingerprint.js')
const { fingerprintTestSteps } = await import('@server/domain/testCases/stepsFingerprint.js')
/** Reviews one test adds for itself, in place of the shared ones. */
let extraReviews: Array<[string, unknown]> = []
vi.mock('@server/infrastructure/bi/index.js', () => ({
  getMetricsRepository: () => ({
    // Ignores the workspace, as a repository that forgot to scope would: the
    // use case's own check must still keep the review in its workspace.
    findReviewsForTests: async () => new Map([['tc-1', {
      plan: { runId: 'run-0', createdAt: new Date('2026-11-28T10:00:00Z'), row: { testName: 'Pay', oracleQuality: 3, stepExecutability: 3, testCaseId: 'tc-1', stepsFingerprint: fingerprintTestSteps([]), evidence: { representativeStep: `types ${SECRET}`, strongestExpect: 'e' } } },
      script: {
        source: 'repair', runId: 'run-1', createdAt: new Date('2026-11-30T10:00:00Z'),
        rows: [{ testName: 'Pay', oraclePreservation: 1, scriptFingerprint: fingerprintScriptSource(CODE), sourceBeforeHeal: `old ${SECRET}`, evidence: { oracleEvidence: `The repair dropped a check. It typed ${SECRET}.` } }],
      },
    }], ['tc-3', {
      script: {
        source: 'written', runId: 'run-3', createdAt: new Date('2026-11-29T10:00:00Z'),
        rows: [{ testName: 'Pay', behaviorCorrectness: 4, scriptFingerprint: fingerprintScriptSource(CODE), evidence: { actionPerformed: 'a', strongestAssertion: 'b', behaviorEvidence: 'Checks the total.' } }],
      },
    }], ['tc-2', {
      // Reviews saved before reviews were fingerprinted, and unmasked.
      plan: { runId: 'run-0', createdAt: new Date('2026-07-28T10:00:00Z'), row: { testName: `Pay as ${SECRET}`, oracleQuality: 3, stepExecutability: 3, testCaseId: 'tc-2', evidence: { representativeStep: 'r', strongestExpect: `Types ${SECRET}. Then pays.` } } },
      script: {
        source: 'written', runId: 'run-old', createdAt: new Date('2026-07-29T10:00:00Z'),
        rows: [{ testName: `Pay as ${SECRET}`, behaviorCorrectness: 2, assertionQuality: 1, locatorStrategy: 3, flakeResistance: 2, maintainability: 4, evidence: { actionPerformed: `fills ${SECRET}`, strongestAssertion: 'b', behaviorEvidence: `Types ${SECRET}. Checks little.`, locatorEvidence: `finds ${SECRET}`, flakeEvidence: `waits on ${SECRET}`, maintainabilityEvidence: `names ${SECRET}` } }],
      },
    }], ['tc-4', {
      script: {
        source: 'repair', runId: 'run-old-heal', createdAt: new Date('2026-07-30T10:00:00Z'),
        rows: [{ testName: 'Pay', oraclePreservation: 1, schemaVersion: 3, deltaFlags: { assertionCountDelta: 0, oracleConformance: { missingKinds: ['text_contains'], checkedKinds: ['text_contains'] } }, sourceBeforeHeal: `old ${SECRET}`, evidence: { oracleEvidence: `Kept the check on ${SECRET}.` } }],
      },
    }], ['tc-5', {
      // A secret in every field the drawer shows, the objective's words too.
      plan: { runId: 'run-5', createdAt: new Date('2026-11-30T09:00:00Z'), row: { testName: 'Pay', objectiveCompletion: 3, oracleQuality: 1, stepExecutability: 4, testCaseId: 'tc-5', evidence: { objectiveEvidence: `Covers it, using ${SECRET}.`, representativeStep: `types ${SECRET}`, strongestExpect: `sees ${SECRET}`, faultCheck: `none: ${SECRET} is never read` } } },
      script: {
        source: 'repair', runId: 'run-5h', createdAt: new Date('2026-11-30T11:00:00Z'),
        rows: [{
          testName: 'Pay', intentPreservation: 2, repairCorrectness: 0, oraclePreservation: 3, patchMinimality: 4, schemaVersion: 4,
          scriptFingerprint: fingerprintScriptSource(CODE),
          deltaFlags: { introducedEmptyAssertion: false, introducedUrlRegexOr: true, introducedSilentSkipGuard: false, testRemovedOrSkipped: false, assertionCountDelta: -2, healedTestPassed: false },
          evidence: {
            failureContext: `failed on ${SECRET}`, repairEvidence: `fixed ${SECRET}`, intentEvidence: `kept ${SECRET}`,
            oracleEvidence: `checks ${SECRET}`, patchEvidence: `one line with ${SECRET}`, postHealFailureDiagnosis: `still fails on ${SECRET}`,
          },
        }],
      },
    }], ['tc-6', {
      // A plan review whose quoted step is only spaces.
      plan: { runId: 'run-6', createdAt: new Date('2026-11-30T09:00:00Z'), row: { testName: 'Pay', oracleQuality: 3, stepExecutability: 3, testCaseId: 'tc-6', evidence: { representativeStep: '   ', strongestExpect: 'e' } } },
    }], ['tc-7', {
      // A plan review saved with no quoted step.
      plan: { runId: 'run-7', createdAt: new Date('2026-11-30T09:00:00Z'), row: { testName: 'Pay', oracleQuality: 3, stepExecutability: 3, testCaseId: 'tc-7', evidence: { strongestExpect: 'e' } } },
    }], ...extraReviews]),
  }),
}))

const { requireWorkspaceMember } = await import('@server/infrastructure/auth/middleware.js')
const { default: router } = await import('../testReviews.js')

let server: Server | null = null
let root = ''
beforeEach(async () => {
  const app: Express = express()
  app.use('/api/workspaces/:workspaceId/test-reviews', requireWorkspaceMember, router)
  server = createServer(app)
  await new Promise<void>((r) => server!.listen(0, r))
  root = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/workspaces`
})
afterEach(async () => {
  if (server) await new Promise<void>((r) => server!.close(() => r()))
  server = null
})

describe('the test-reviews route', () => {
  it("serves a test's repair review within its workspace, with both diff sides masked", async () => {
    const res = await fetch(`${root}/ws-a/test-reviews/tc-1/script`)
    expect(res.status).toBe(200)
    const body = await res.json() as { kind: string; current: boolean; diff: { before: string; after: string } }
    expect(body).toMatchObject({ kind: 'repair', current: true })
    expect(body.diff.before).toBe('old [redacted]')
    expect(body.diff.after).not.toContain(SECRET)
    // The review's own text is masked with today's saved values too.
    expect(JSON.stringify(body)).not.toContain(SECRET)
  })

  it('grays a review once the script is edited, and says in the drawer it no longer describes it', async () => {
    const badges = await (await fetch(`${root}/ws-a/test-reviews?variantId=var-1`)).json() as Record<string, { script: { tone: string; kind?: string; tip: string } }>
    expect(badges['tc-3']!.script).toEqual({ tone: 'none', kind: 'written', tip: "Script changed since OttoTester's review. It is reviewed again when it is next written or repaired." })
    const detail = await (await fetch(`${root}/ws-a/test-reviews/tc-3/script`)).json() as { current: boolean }
    expect(detail).toMatchObject({ current: false })
  })

  it('shows a review saved before reviews were fingerprinted, masked with today\'s saved values', async () => {
    const badges = await (await fetch(`${root}/ws-a/test-reviews?variantId=var-1`)).json() as Record<string, { plan: unknown; script: unknown }>
    expect(badges['tc-2']!.plan).toMatchObject({ tone: 'good', kind: 'plan' })
    expect(badges['tc-2']!.script).toMatchObject({ tone: 'fair', kind: 'written' })
    expect(badges['tc-4']!.script).toMatchObject({ tone: 'poor', kind: 'repair' })
    // A current badge carries scores, never a sentence: not the review's,
    // and not a cap's reason, which is in the drawer.
    for (const b of [badges['tc-2']!.plan, badges['tc-2']!.script, badges['tc-4']!.script]) expect(b).not.toHaveProperty('tip')
    // In the drawer the cap's reason sits under the score it marked down.
    const capped = await (await fetch(`${root}/ws-a/test-reviews/tc-4/script`)).json() as { blocks: Array<{ rules: string[]; scores: Array<{ id: string; capReason?: string }> }> }
    expect(capped.blocks[0]!.scores.find(s => s.id === 'oraclePreservation')?.capReason).toBe('The script has no check of a kind its plan asks for.')
    // An older row that never saved the re-run's result, with no fewer
    // checks, lists only what it did save.
    expect(capped.blocks[0]!.rules).toEqual(['The script has no check of a kind its plan asks for.'])
    for (const [id, which, kind] of [['tc-2', 'plan', 'plan'], ['tc-2', 'script', 'written'], ['tc-4', 'script', 'repair']] as const) {
      const res = await fetch(`${root}/ws-a/test-reviews/${id}/${which}`)
      expect(res.status).toBe(200)
      const text = await res.text()
      expect(JSON.parse(text)).toMatchObject({ kind, current: true })
      // Evidence, names and a repair's code alike.
      expect(text).not.toContain(SECRET)
    }
    expect(JSON.stringify(badges)).not.toContain(SECRET)
  })

  it("serves every score of a repair with its words, the rules' findings and the cap reasons, all masked", async () => {
    const text = await (await fetch(`${root}/ws-a/test-reviews/tc-5/script`)).text()
    expect(text).not.toContain(SECRET)
    const body = JSON.parse(text) as { failedRepair?: string; blocks: Array<{ context: Record<string, string>; rules: string[]; scores: Array<{ id: string; score: number | null; fields: Record<string, string>; capReason?: string }> }> }
    const [block] = body.blocks
    // No headline score, and none marked as setting the color.
    expect(body).not.toHaveProperty('score')
    expect(block).not.toHaveProperty('score')
    expect(body.failedRepair).toBe('The test still failed after the latest repair.')
    expect(block!.scores.map(s => Object.keys(s).filter(k => k !== 'fields' && k !== 'capReason'))).toEqual([['id', 'score'], ['id', 'score'], ['id', 'score'], ['id', 'score']])
    expect(block!.scores.map(s => [s.id, s.score])).toEqual([
      ['intentPreservation', 2], ['patchMinimality', 4], ['oraclePreservation', 3], ['repairCorrectness', 0],
    ])
    expect(block!.scores.find(s => s.id === 'repairCorrectness')).toMatchObject({ fields: { repairEvidence: 'fixed [redacted]' }, capReason: 'The test still failed after the repair.' })
    expect(block!.scores.find(s => s.id === 'intentPreservation')?.capReason).toBe('The repair added a URL check that accepts other addresses.')
    expect(block!.scores.find(s => s.id === 'oraclePreservation')?.capReason).toBeUndefined()
    expect(block!.context).toEqual({ failureContext: 'failed on [redacted]', postHealFailureDiagnosis: 'still fails on [redacted]' })
    expect(block!.rules).toEqual(['The repair added a URL check that accepts other addresses.', 'The test still failed after the repair.', '2 checks fewer than before the repair.'])
  })

  it('serves the plan\'s three scores with their words, and the fault-check cap, all masked', async () => {
    const text = await (await fetch(`${root}/ws-a/test-reviews/tc-5/plan`)).text()
    expect(text).not.toContain(SECRET)
    const { blocks: [block] } = JSON.parse(text) as { blocks: Array<{ context: Record<string, string>; scores: Array<{ id: string; score: number; fields: Record<string, string>; capReason?: string }> }> }
    // The quoted step is the words for "Steps can run", not the scene.
    expect(block!.context).toEqual({})
    expect(block!.scores.map(s => [s.id, s.score])).toEqual([['objectiveCompletion', 3], ['oracleQuality', 1], ['stepExecutability', 4]])
    expect(block!.scores[0]!.fields).toEqual({ objectiveEvidence: 'Covers it, using [redacted].' })
    expect(block!.scores[1]).toMatchObject({ fields: { strongestExpect: 'sees [redacted]', faultCheck: 'none: [redacted] is never read' }, capReason: expect.stringContaining('no check would fail') })
    expect(block!.scores[2]!.fields).toEqual({ representativeStep: 'types [redacted]' })
    // A plan whose fault check doesn't say "none" names no rule.
    const plain = await (await fetch(`${root}/ws-a/test-reviews/tc-1/plan`)).json() as { blocks: Array<{ scores: Array<{ id: string; capReason?: string }> }> }
    expect(plain.blocks[0]!.scores.find(s => s.id === 'oracleQuality')).not.toHaveProperty('capReason')
    const badges = await (await fetch(`${root}/ws-a/test-reviews?variantId=var-1`)).json() as Record<string, { plan: { tone: string; scores: unknown }; script: { tone: string; tests?: number; failedRepair?: string } }>
    // The plan's average, (3 + 1 + 4) / 3, rounds to 3.
    expect(badges['tc-5']!.plan).toEqual({ tone: 'good', kind: 'plan', scores: [{ id: 'objectiveCompletion', score: 3 }, { id: 'oracleQuality', score: 1 }, { id: 'stepExecutability', score: 4 }] })
    // A repair whose test still failed is red whatever its average.
    expect(badges['tc-5']!.script).toMatchObject({ tone: 'poor', failedRepair: 'The test still failed after the latest repair.' })
    expect(badges['tc-5']!.script).not.toHaveProperty('tests')
  })

  it('gives "Steps can run" no words when the saved step is blank or missing', async () => {
    for (const id of ['tc-6', 'tc-7']) {
      const { blocks: [block] } = await (await fetch(`${root}/ws-a/test-reviews/${id}/plan`)).json() as { blocks: Array<{ context: Record<string, string>; scores: Array<{ id: string; fields: Record<string, string> }> }> }
      expect(block!.scores.find(s => s.id === 'stepExecutability')!.fields).toEqual({})
      expect(block!.context).toEqual({})
    }
  })

  it('masks the words of every script score, each under its own score', async () => {
    const text = await (await fetch(`${root}/ws-a/test-reviews/tc-2/script`)).text()
    expect(text).not.toContain(SECRET)
    const { blocks: [block] } = JSON.parse(text) as { blocks: Array<{ scores: Array<{ id: string; score: number; fields: Record<string, string> }> }> }
    expect(block!.scores.map(s => [s.id, s.score, s.fields])).toEqual([
      ['behaviorCorrectness', 2, { actionPerformed: 'fills [redacted]', behaviorEvidence: 'Types [redacted]. Checks little.' }],
      ['assertionQuality', 1, { strongestAssertion: 'b' }],
      ['locatorStrategy', 3, { locatorEvidence: 'finds [redacted]' }],
      ['flakeResistance', 2, { flakeEvidence: 'waits on [redacted]' }],
      ['maintainability', 4, { maintainabilityEvidence: 'names [redacted]' }],
    ])
  })

  it('serves nothing of that test to another workspace', async () => {
    expect((await fetch(`${root}/ws-b/test-reviews/tc-1/script`)).status).toBe(404)
    expect((await fetch(`${root}/ws-b/test-reviews/tc-1/plan`)).status).toBe(404)
    expect((await fetch(`${root}/ws-a/test-reviews/tc-1/plan`)).status).toBe(200)
    expect(await (await fetch(`${root}/ws-b/test-reviews?variantId=var-1`)).json()).toEqual({})
  })

  it("serves each test's two badges for a variant, without reading the secret values", async () => {
    secretLookup.mockClear()
    const body = await (await fetch(`${root}/ws-a/test-reviews?variantId=var-1`)).json() as Record<string, { plan: { tone: string }; script: { tone: string; tip?: string } }>
    expect(body['tc-1']!.script).toMatchObject({ tone: 'poor', kind: 'repair' })
    expect(body['tc-1']!.script).not.toHaveProperty('tip')
    expect(JSON.stringify(body)).not.toContain(SECRET)
    // Several current reviews listed, and no secret value read for them.
    expect(Object.keys(body).length).toBeGreaterThan(1)
    expect(secretLookup).not.toHaveBeenCalled()
    // The drawer still reads them to mask what it shows.
    await fetch(`${root}/ws-a/test-reviews/tc-1/script`)
    expect(secretLookup).toHaveBeenCalled()
    expect(body['tc-1']!.plan.tone).toBe('good')
  })

  it("names a script's first test, masked, when it holds several, and colors it by the average of all their scores", async () => {
    const row = (testName: string, s: number[]) => ({
      testName, behaviorCorrectness: s[0], assertionQuality: s[1], locatorStrategy: s[2], flakeResistance: s[3], maintainability: s[4],
      scriptFingerprint: fingerprintScriptSource(CODE), evidence: { behaviorEvidence: 'x' },
    })
    extraReviews = [['tc-1', { script: { source: 'written', runId: 'run-8', createdAt: new Date(), rows: [{ ...row(`Filter as ${SECRET}`, [3, 0, 0, 0, 0]), testIndex: 0 }, { ...row('Approve', [1, 4, 4, 4, 4]), testIndex: 1 }] } }]]
    try {
      const text = await (await fetch(`${root}/ws-a/test-reviews?variantId=var-1`)).text()
      expect(text).not.toContain(SECRET)
      const body = JSON.parse(text) as Record<string, { script: { tone: string; tests?: number; testName?: string; scores?: Array<{ score: number | null }> } }>
      // (3 + 0 + 0 + 0 + 0 + 1 + 4 + 4 + 4 + 4) / 10 is 2: amber.
      expect(body['tc-1']!.script).toMatchObject({ tone: 'fair', tests: 2, testName: 'Filter as [redacted]' })
      expect(body['tc-1']!.script.scores!.map(s => s.score)).toEqual([3, 0, 0, 0, 0])
      const detail = await (await fetch(`${root}/ws-a/test-reviews/tc-1/script`)).json() as { blocks: Array<{ testName: string }> }
      expect(detail.blocks.map(b => b.testName)).toEqual(['Filter as [redacted]', 'Approve'])
    } finally {
      extraReviews = []
    }
  })

  it("keeps every badge when the saved sign-in can't be decrypted, naming the first test with a fixed label", async () => {
    const row = (testName: string, s: number[]) => ({
      testName, behaviorCorrectness: s[0], assertionQuality: s[1], locatorStrategy: s[2], flakeResistance: s[3], maintainability: s[4],
      scriptFingerprint: fingerprintScriptSource(CODE), evidence: { behaviorEvidence: 'x' },
    })
    extraReviews = [['tc-1', { script: { source: 'written', runId: 'run-9', createdAt: new Date(), rows: [row(`Filter as ${SECRET}`, [3, 0, 0, 0, 0]), row('Approve', [1, 4, 4, 4, 4])] } }]]
    secretLookup.mockRejectedValueOnce(new Error('Unsupported state or unable to authenticate data'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const res = await fetch(`${root}/ws-a/test-reviews?variantId=var-1`)
      expect(res.status).toBe(200)
      const text = await res.text()
      expect(text).not.toContain(SECRET)
      const body = JSON.parse(text) as Record<string, { plan: { tone: string }; script: { tone: string; tests?: number; testName?: string; scores?: unknown[] } }>
      expect(body['tc-1']!.script).toMatchObject({ tone: 'fair', tests: 2, testName: 'First test' })
      expect(body['tc-1']!.script.scores).toHaveLength(5)
      // The other tests' badges are all still there.
      expect(Object.keys(body).length).toBeGreaterThan(1)
      expect(body['tc-5']!.plan.tone).toBe('good')
    } finally {
      extraReviews = []
      warn.mockRestore()
    }
  })
})
