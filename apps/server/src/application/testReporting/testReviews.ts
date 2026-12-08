/**
 * OttoTester's reviews of a test, for the Tests page: a Plan badge and a
 * Script badge per test, and the review behind each one.
 *
 * Here, in `testReporting/`, because a review says how well a test checks
 * what it should, which is this module's question, even though the scores
 * are saved in the analytics database. Nothing here scores anything: it
 * reads what the plan, generator and heal audits saved
 * (`findReviewsForTests`), decides whether each is still current, and
 * words it.
 *
 * A review is current only while what it judged is unchanged: the script's
 * code for a script review (`scriptFingerprint`), the test's steps for a
 * plan review (`stepsFingerprint`). A script's newest review wins, whether
 * it was made when the script was written or after its latest repair; a
 * newer review that no longer matches makes the badge gray, and never lets
 * an older one through.
 *
 * A review saved before reviews recorded a fingerprint has none, and is
 * shown like any other: it is the last review OttoTester made, and nothing
 * says it is out of date. Those reviews were also saved before their text
 * was masked, so every text the drawer shows is masked with the variant's
 * saved secret values now. A badge carries no review text, only scores and,
 * for a script with several tests, the first test's name, masked the same
 * way.
 *
 * A review scores several things. The badge's color comes from their
 * average (`averageTone`), across every test a script holds, and a repair
 * that failed is red whatever its scores (`failedRepairOf`). The badge and
 * the drawer list every score, in the order `SCORE_ORDER` gives, with none
 * singled out; a score the review didn't give is listed as missing. The
 * scores are the badge's whole summary; the review's words are in the
 * drawer. The screen names each score; this module sends only its id.
 */
import { getMetricsRepository, type PlanReviewRow, type ScriptReviewGroup } from '@server/infrastructure/bi/index.js'
import { testCaseRepo } from '@server/domain/testCases/caseRepository.js'
import { fingerprintTestSteps } from '@server/domain/testCases/stepsFingerprint.js'
import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import { fingerprintScriptSource } from '@server/domain/testScripts/scriptFingerprint.js'
import { getCredentialSecretValues, maskSecretValues } from '@server/domain/credentials/index.js'
import { faultCheckSaysNoneCatches, healerCapReasons, planCheckMissReason, testPositionIn } from '@server/application/agents/auditor/index.js'
import { SCRIPT_CHECKS, ANTI_PATTERN_IDS, type AntiPatternId } from '@server/application/scriptProcessing/antiPatterns.js'
import { scriptFindingsSaid } from '@server/application/scriptProcessing/outputChecks.js'

/** How a review reads at a glance. `good` is 3 or 4 out of 4, `fair` 2,
 * `poor` 0 or 1, and `none` means there is no current review. */
export type ReviewTone = 'good' | 'fair' | 'poor' | 'none'

/** Which review a badge or drawer is about. */
export type ReviewKind = 'plan' | 'written' | 'repair'

/** One score of a review, by the id the audit saves it under. `null` when
 * the review gave no readable score for it: the screen says "Not scored for
 * this test", and the average leaves it out. */
export interface ReviewScore {
  id: string
  score: number | null
}

export interface ReviewBadge {
  tone: ReviewTone
  /** Which review it is, when there is one, current or not. */
  kind?: ReviewKind
  /** Why the badge is gray, in two sentences at most. Only a badge with no
   * current review has one: a current review's tooltip is its scores. */
  tip?: string
  /** Every score of the review, when it is current, in `SCORE_ORDER`. For a
   * script with several tests, the first test's. */
  scores?: ReviewScore[]
  /** For a script with several tests, when it is current: how many, and the
   * first one's name, whose scores `scores` are. Absent for one test. */
  tests?: number
  testName?: string
  /** Why a failed repair's badge is red, when it is one. */
  failedRepair?: string
}

/** Each review's scores, in the order the Tests page lists them. */
const SCORE_ORDER: Record<ReviewKind, readonly string[]> = {
  plan: ['objectiveCompletion', 'oracleQuality', 'stepExecutability'],
  written: ['behaviorCorrectness', 'assertionQuality', 'locatorStrategy', 'flakeResistance', 'maintainability'],
  repair: ['intentPreservation', 'patchMinimality', 'oraclePreservation', 'repairCorrectness'],
}

/** Each score's id with its saved value, in order. One that is missing or
 * not a number is `null`, rather than a made-up score. */
function scoresOf(kind: ReviewKind, row: Record<string, unknown>): ReviewScore[] {
  return SCORE_ORDER[kind].map(id => {
    const score = row[id]
    return { id, score: typeof score === 'number' && Number.isFinite(score) ? score : null }
  })
}

/** The tone of a review from all its scores, across every test it holds:
 * their average, rounded to the nearest whole number, a half rounding up.
 * A missing score is left out; a 0 counts. With no score to average, the
 * review is gray (`none`) but still current. */
export function averageTone(scores: readonly ReviewScore[]): ReviewTone {
  const given = scores.flatMap(s => (s.score === null ? [] : [s.score]))
  if (given.length === 0) return 'none'
  return toneOf(Math.floor(given.reduce((a, b) => a + b, 0) / given.length + 0.5))
}

export interface TestReviewBadges {
  plan: ReviewBadge
  script: ReviewBadge
}

/** The tone for a score out of 4. */
export function toneOf(score: number): Exclude<ReviewTone, 'none'> {
  return score >= 3 ? 'good' : score === 2 ? 'fair' : 'poor'
}

/** The first test's label when its name can't be masked. */
export const FIRST_TEST = 'First test'

const NOT_REVIEWED = {
  plan: "Plan not reviewed yet. OttoTester reviews a test's plan when it plans the test.",
  script: 'Script not reviewed yet. OttoTester reviews a script when it writes or repairs it.',
  noScript: 'No script yet. OttoTester reviews a script when it writes it.',
}
const CHANGED = {
  plan: "Plan changed since OttoTester's review. It is reviewed again when the test is next planned.",
  script: "Script changed since OttoTester's review. It is reviewed again when it is next written or repaired.",
}

/** Why a repair failed, when it did: it removed or skipped a test, or the
 * test still failed after it. Such a review is red whatever its scores.
 * Read only from saved flags; a missing flag says nothing. */
export function failedRepairOf(group: ScriptReviewGroup): string | undefined {
  if (group.source !== 'repair') return undefined
  const flags = group.rows.map(r => r.deltaFlags as unknown as Record<string, unknown> | undefined)
  if (flags.some(f => f?.testRemovedOrSkipped === true)) return 'The latest repair removed or skipped a test.'
  if (flags.some(f => f?.healedTestPassed === false)) return 'The test still failed after the latest repair.'
  return undefined
}

/** True while no row of the group has a fingerprint other than the code's.
 * A row without one, saved before reviews had them, doesn't count against
 * it; but one row that differs makes the whole group changed, so an older
 * row can never hide that the script changed. */
function groupMatches(group: ScriptReviewGroup, scriptCode: string): boolean {
  const fingerprint = fingerprintScriptSource(scriptCode)
  return group.rows.every(r => !r.scriptFingerprint || r.scriptFingerprint === fingerprint)
}

/** A script's review rows in the script's order, the same on every read:
 * by each row's saved place (`testIndex`) when every row has one; else, for
 * older rows while the code is the code they judged, by where each test
 * sits in it; else by test name. A test whose place is unknown goes after
 * the rest, by name. */
export function orderedRows<G extends ScriptReviewGroup>(group: G, scriptCode: string): G['rows'] {
  const rows = [...group.rows] as Array<G['rows'][number]>
  const saved = rows.every(r => typeof r.testIndex === 'number')
  const fromCode = !saved && groupMatches(group, scriptCode)
  const placeOf = (r: G['rows'][number]) =>
    saved ? r.testIndex! : fromCode ? testPositionIn(scriptCode, r.testName) ?? Infinity : 0
  return rows.sort((a, b) => placeOf(a) - placeOf(b) || a.testName.localeCompare(b.testName)) as G['rows']
}

/** The script badge: the newest group, while no row's fingerprint differs
 * from the code. Its color is the average of every score of every test in
 * the script, or red for a failed repair. It lists the first test's scores;
 * with several tests, it names that test and says how many there are.
 * `name` masks the test's name. */
export function scriptBadge(group: ScriptReviewGroup | undefined, scriptCode: string | undefined, name: (text: string) => string = t => t): ReviewBadge {
  if (scriptCode === undefined) return { tone: 'none', tip: NOT_REVIEWED.noScript }
  if (!group) return { tone: 'none', tip: NOT_REVIEWED.script }
  const kind: ReviewKind = group.source
  if (!groupMatches(group, scriptCode)) return { tone: 'none', kind, tip: CHANGED.script }
  const rows = orderedRows(group, scriptCode)
  const perTest = rows.map(r => scoresOf(kind, r as unknown as Record<string, unknown>))
  const failedRepair = failedRepairOf(group)
  return {
    tone: failedRepair ? 'poor' : averageTone(perTest.flat()),
    kind,
    scores: perTest[0] ?? [],
    ...(rows.length > 1 ? { tests: rows.length, testName: name(rows[0]!.testName) } : {}),
    ...(failedRepair ? { failedRepair } : {}),
  }
}

type Steps = ReadonlyArray<{ perform?: string; expect?: readonly unknown[] }>

/** True unless the plan row has a fingerprint other than the steps'. */
function planMatches(plan: PlanReviewRow, steps: Steps): boolean {
  return !plan.row.stepsFingerprint || plan.row.stepsFingerprint === fingerprintTestSteps(steps)
}

/** A plan row's scores by id. Only the test's own: an older row's
 * plan-wide objective score says nothing about one test, so the Tests
 * page leaves it out. */
function planScores(plan: PlanReviewRow): Record<string, unknown> {
  return plan.row as unknown as Record<string, unknown>
}

/** The plan badge: the newest plan row, while its fingerprint, if it has
 * one, matches the test's saved steps. Its color is the average of its
 * scores. A row saved before "Covers test objective" was scored per test
 * lists it as missing. */
export function planBadge(plan: PlanReviewRow | undefined, steps: Steps): ReviewBadge {
  if (!plan) return { tone: 'none', tip: NOT_REVIEWED.plan }
  if (!planMatches(plan, steps)) return { tone: 'none', kind: 'plan', tip: CHANGED.plan }
  const scores = scoresOf('plan', planScores(plan))
  return { tone: averageTone(scores), kind: 'plan', scores }
}

/** Every test's two badges in a variant of the workspace, by test id. */
export async function reviewBadgesFor(workspaceId: string, variantId: string): Promise<Record<string, TestReviewBadges>> {
  const tests = await testCaseRepo.findAllByVariant(variantId, workspaceId)
  if (tests.length === 0) return {}
  const scripts = (await testScriptRepo.findByTestCaseIds(tests.map(t => t._id)))
    .filter(s => s.workspaceId === workspaceId)
  const codeOf = new Map(scripts.map(s => [String(s.testCaseId), s.scriptCode ?? '']))
  const reviews = await getMetricsRepository().findReviewsForTests({ workspaceId, variantId, testCaseIds: tests.map(t => t._id) })
  // Read only when a script holds several tests, whose first test's name
  // the badge shows. A saved sign-in that can't be read must not take
  // every badge with it: the name is then left out for a fixed label, and
  // the scores and the review stay.
  const severalTests = [...reviews.values()].some(r => (r.script?.rows.length ?? 0) > 1)
  let name: (text: string) => string = () => FIRST_TEST
  if (severalTests) {
    try {
      const secrets = await getCredentialSecretValues(variantId)
      name = text => maskSecretValues(text, secrets)
    } catch (err) {
      console.warn(`[testReviews] Showing "${FIRST_TEST}" for the first test's name: the variant's saved sign-in values couldn't be read. ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const out: Record<string, TestReviewBadges> = {}
  for (const t of tests) {
    const r = reviews.get(t._id)
    out[t._id] = { plan: planBadge(r?.plan, t.mcpSteps ?? []), script: scriptBadge(r?.script, codeOf.get(t._id), name) }
  }
  return out
}

/** One score in the drawer, with the review's saved words for it, by
 * field name, and the reason a fixed rule marked it down, if one did. */
export interface ReviewScoreDetail extends ReviewScore {
  fields: Record<string, string>
  capReason?: string
}

/** One test block's review in the drawer. */
export interface ReviewBlock {
  testName: string
  /** Saved words that set the scene, scored by nothing: the failure a
   * repair answered and why it still fails. */
  context: Record<string, string>
  scores: ReviewScoreDetail[]
  /** What OttoTester's fixed rules found in this block, in plain words. */
  rules: string[]
}

/** The drawer's content for one review of one test. */
export interface ReviewDetail {
  kind: ReviewKind
  testName: string
  reviewedAt: string
  /** False when what it judged has changed since. */
  current: boolean
  blocks: ReviewBlock[]
  /** Why a failed repair's review is red, when it is one. */
  failedRepair?: string
  /** For a repair: the code before it, as saved, and the code now. Both
   * masked with the variant's saved credential values. */
  diff?: { before: string; after: string }
}

/** Each score's saved words, by the evidence field names the audits save. */
const FIELDS_OF: Record<string, readonly string[]> = {
  objectiveCompletion: ['objectiveEvidence'],
  oracleQuality: ['strongestExpect', 'faultCheck'],
  stepExecutability: ['representativeStep'],
  behaviorCorrectness: ['actionPerformed', 'behaviorEvidence'],
  assertionQuality: ['strongestAssertion'],
  locatorStrategy: ['locatorEvidence'],
  flakeResistance: ['flakeEvidence'],
  maintainability: ['maintainabilityEvidence'],
  intentPreservation: ['intentEvidence'],
  patchMinimality: ['patchEvidence'],
  oraclePreservation: ['oracleEvidence'],
  repairCorrectness: ['repairEvidence'],
}

type Masked = (fields: Record<string, unknown>) => Record<string, string>
type WrittenRow = Extract<ScriptReviewGroup, { source: 'written' }>['rows'][number]
type RepairRow = Extract<ScriptReviewGroup, { source: 'repair' }>['rows'][number]

/** Every score of one row with its words and any cap's reason. */
function scoreDetails(kind: ReviewKind, row: Record<string, unknown>, evidence: Record<string, unknown>, masked: Masked, caps: Record<string, string | undefined>): ReviewScoreDetail[] {
  return scoresOf(kind, row).map(s => {
    const fields = masked(Object.fromEntries((FIELDS_OF[s.id] ?? []).map(k => [k, evidence[k]])))
    const capReason = caps[s.id]
    return { ...s, fields, ...(capReason ? { capReason } : {}) }
  })
}

/** A sentence from a check's lower-case reason. */
const sentence = (reason: string) => `${reason[0]!.toUpperCase()}${reason.slice(1)}.`

/** The script checks a written block's review found, in the shared
 * checks' words. A flag missing on an older row counts as not found. */
function writtenRules(row: WrittenRow): string[] {
  const found = ANTI_PATTERN_IDS.filter(id => (row.antiPatterns as unknown as Record<string, unknown> | undefined)?.[id] === true)
  return scriptFindingsSaid(found.map(id => ({ id }))).map(sentence)
}

/** The `deltaFlags` field naming a check a repair added. */
const introduced = (id: AntiPatternId) => `introduced${id[0]!.toUpperCase()}${id.slice(1)}`

/** What the repair audit's fixed rules found in one block. Each finding is
 * read only when saved: a missing value lists nothing. Where the repair's
 * first change sits (`upstreamEdit`) is a hint for the judge, not a
 * finding, so it is left out. */
function repairRules(row: RepairRow): string[] {
  const flags = row.deltaFlags as unknown as Record<string, unknown> | undefined
  if (!flags) return []
  const out = ANTI_PATTERN_IDS.filter(id => flags[introduced(id)] === true).map(id => `The repair added ${SCRIPT_CHECKS[id].reason}.`)
  if (flags.testRemovedOrSkipped === true) out.push('The repair removed or skipped the test.')
  if (flags.healedTestPassed === false) out.push('The test still failed after the repair.')
  const delta = flags.assertionCountDelta
  if (typeof delta === 'number' && delta < 0) out.push(`${-delta} ${delta === -1 ? 'check' : 'checks'} fewer than before the repair.`)
  if ((row.deltaFlags.oracleConformance?.missingKinds.length ?? 0) > 0) out.push(planCheckMissReason(row.schemaVersion))
  return out
}

/** One written block of a script's review. */
function writtenBlock(row: WrittenRow, masked: Masked, name: (t: string) => string): ReviewBlock {
  return {
    testName: name(row.testName),
    context: {},
    scores: scoreDetails('written', row as unknown as Record<string, unknown>, { ...row.evidence }, masked, {}),
    rules: writtenRules(row),
  }
}

/** One repaired block of a script's review. */
function repairBlock(row: RepairRow, masked: Masked, name: (t: string) => string): ReviewBlock {
  const caps = row.deltaFlags ? healerCapReasons(row.deltaFlags, row.schemaVersion) : {}
  return {
    testName: name(row.testName),
    context: masked({ failureContext: row.evidence.failureContext, postHealFailureDiagnosis: row.evidence.postHealFailureDiagnosis }),
    scores: scoreDetails('repair', row as unknown as Record<string, unknown>, { ...row.evidence }, masked, caps),
    rules: repairRules(row),
  }
}

/**
 * The review behind one badge of a test in the workspace, or null when the
 * test isn't in the workspace or has no such review. `which` is the badge:
 * `plan`, or `script` for the script's newest review.
 */
export async function reviewOf(workspaceId: string, testCaseId: string, which: 'plan' | 'script'): Promise<ReviewDetail | null> {
  const test = await testCaseRepo.findById(testCaseId)
  if (!test || test.workspaceId !== workspaceId || !test.variantId) return null
  const reviews = (await getMetricsRepository().findReviewsForTests({ workspaceId, variantId: test.variantId, testCaseIds: [testCaseId] })).get(testCaseId)

  // Every field shown is also masked with the variant's saved credential
  // values now, on top of the masking when it was saved. An empty or
  // missing field is left out.
  const secrets = await getCredentialSecretValues(test.variantId)
  const masked: Masked = fields =>
    Object.fromEntries(Object.entries(fields).flatMap(([k, v]) => (typeof v === 'string' && v.trim() ? [[k, maskSecretValues(v, secrets)]] : [])))

  const name = (text: string) => maskSecretValues(text, secrets)

  if (which === 'plan') {
    const plan = reviews?.plan
    if (!plan) return null
    const evidence = plan.row.evidence
    const caps = { oracleQuality: faultCheckSaysNoneCatches(plan.row.evidence.faultCheck) ? 'The fault check says no check would fail if the thing this test is about broke.' : undefined }
    return {
      kind: 'plan',
      testName: name(test.name),
      reviewedAt: new Date(plan.createdAt).toISOString(),
      current: planMatches(plan, test.mcpSteps ?? []),
      blocks: [{
        testName: name(plan.row.testName),
        context: {},
        scores: scoreDetails('plan', planScores(plan), evidence, masked, caps),
        rules: [],
      }],
    }
  }

  const group = reviews?.script
  const script = await testScriptRepo.findByTestCaseId(testCaseId)
  if (!group || !script || script.workspaceId !== workspaceId) return null
  const code = script.scriptCode ?? ''
  const blocks: ReviewBlock[] = group.source === 'written'
    ? orderedRows(group, code).map(r => writtenBlock(r, masked, name))
    : orderedRows(group, code).map(r => repairBlock(r, masked, name))
  const detail: ReviewDetail = {
    kind: group.source,
    testName: name(test.name),
    reviewedAt: new Date(group.createdAt).toISOString(),
    current: groupMatches(group, code),
    blocks,
  }
  const failedRepair = failedRepairOf(group)
  if (failedRepair) detail.failedRepair = failedRepair
  if (group.source === 'repair') {
    const before = group.rows.find(r => r.sourceBeforeHeal !== undefined)?.sourceBeforeHeal
    if (before !== undefined) {
      detail.diff = { before: maskSecretValues(before, secrets), after: maskSecretValues(code, secrets) }
    }
  }
  return detail
}
