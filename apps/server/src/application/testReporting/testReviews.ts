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
 * saved secret values now. A badge carries no review text, only scores,
 * so listing the badges reads no secret values.
 *
 * A review scores several things, and the badge's color comes from one of
 * them (`COLOR`). The badge and the drawer list every score, in the order
 * `SCORE_ORDER` gives, so a reader can see which one is low. The scores are
 * the badge's whole summary; the review's words are in the drawer. The
 * screen names each score; this module sends only its id.
 */
import { getMetricsRepository, type PlanReviewRow, type ScriptReviewGroup } from '@server/infrastructure/bi/index.js'
import { testCaseRepo } from '@server/domain/testCases/caseRepository.js'
import { fingerprintTestSteps } from '@server/domain/testCases/stepsFingerprint.js'
import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import { fingerprintScriptSource } from '@server/domain/testScripts/scriptFingerprint.js'
import { getCredentialSecretValues, maskSecretValues } from '@server/domain/credentials/index.js'
import { faultCheckSaysNoneCatches, healerCapReasons, planCheckMissReason } from '@server/application/agents/auditor/index.js'
import { SCRIPT_CHECKS, ANTI_PATTERN_IDS, type AntiPatternId } from '@server/application/scriptProcessing/antiPatterns.js'
import { scriptFindingsSaid } from '@server/application/scriptProcessing/outputChecks.js'

/** How a review reads at a glance. `good` is 3 or 4 out of 4, `fair` 2,
 * `poor` 0 or 1, and `none` means there is no current review. */
export type ReviewTone = 'good' | 'fair' | 'poor' | 'none'

/** Which review a badge or drawer is about. */
export type ReviewKind = 'plan' | 'written' | 'repair'

/** One score of a review, by the id the audit saves it under. */
export interface ReviewScore {
  id: string
  score: number
  /** True for the score the badge takes its color from. */
  setsColour?: true
}

export interface ReviewBadge {
  tone: ReviewTone
  /** The review's score out of 4, when it is current. */
  score?: number
  /** Which review it is, when there is one, current or not. */
  kind?: ReviewKind
  /** Why the badge is gray, in two sentences at most. Only a gray badge
   * has one: a current review's tooltip is its scores. */
  tip?: string
  /** Every score of the review, when it is current, all from the one test
   * block the badge's color comes from, in `SCORE_ORDER`. */
  scores?: ReviewScore[]
  /** How many test blocks of the script were reviewed, when it is current.
   * Plan reviews have none. */
  blocks?: number
}

/** The score each review's badge takes its color from. A plan review
 * scored before "Covers test objective" was per test has none for the
 * test, so it takes its color from "Strong checks" (`colourOf`). */
const COLOUR: Record<ReviewKind, string> = {
  plan: 'objectiveCompletion',
  written: 'behaviorCorrectness',
  repair: 'oraclePreservation',
}

/** The id of the score a row's badge takes its color from. */
function colourOf(kind: ReviewKind, row: Record<string, unknown>): string {
  const id = COLOUR[kind]
  const score = row[id]
  return kind === 'plan' && !(typeof score === 'number' && Number.isFinite(score)) ? 'oracleQuality' : id
}

/** Each review's scores, in the order the Tests page lists them. */
const SCORE_ORDER: Record<ReviewKind, readonly string[]> = {
  plan: ['objectiveCompletion', 'oracleQuality', 'stepExecutability'],
  written: ['behaviorCorrectness', 'assertionQuality', 'locatorStrategy', 'flakeResistance', 'maintainability'],
  repair: ['intentPreservation', 'patchMinimality', 'oraclePreservation', 'repairCorrectness'],
}

/** Each score's id with its saved value, in order, leaving out one that is
 * missing or not a number (an unreadable score shows nothing, rather than
 * a made-up one). */
function scoresOf(kind: ReviewKind, row: Record<string, unknown>): ReviewScore[] {
  const colour = colourOf(kind, row)
  return SCORE_ORDER[kind].flatMap(id => {
    const score = row[id]
    if (typeof score !== 'number' || !Number.isFinite(score)) return []
    return [{ id, score, ...(id === colour ? { setsColour: true as const } : {}) }]
  })
}

export interface TestReviewBadges {
  plan: ReviewBadge
  script: ReviewBadge
}

/** The tone for a score out of 4. */
export function toneOf(score: number): Exclude<ReviewTone, 'none'> {
  return score >= 3 ? 'good' : score === 2 ? 'fair' : 'poor'
}

const NOT_REVIEWED = {
  plan: "Plan not reviewed yet. OttoTester reviews a test's plan when it plans the test.",
  script: 'Script not reviewed yet. OttoTester reviews a script when it writes or repairs it.',
  noScript: 'No script yet. OttoTester reviews a script when it writes it.',
}
const CHANGED = {
  plan: "Plan changed since OttoTester's review. It is reviewed again when the test is next planned.",
  script: "Script changed since OttoTester's review. It is reviewed again when it is next written or repaired.",
}

/** One script review row's color score. */
function scriptRowScore(group: ScriptReviewGroup, i: number): { i: number; score: number } {
  return { i, score: group.source === 'written' ? group.rows[i]!.behaviorCorrectness : group.rows[i]!.oraclePreservation }
}

/** The row a script's badge is about: the one with the lowest color
 * score, the first of them on a tie. Every score the badge lists comes
 * from this one row, so the tooltip never mixes two blocks. */
function lowestRow(group: ScriptReviewGroup): ReturnType<typeof scriptRowScore> {
  return group.rows.map((_, i) => scriptRowScore(group, i)).sort((a, b) => a.score - b.score)[0]!
}

/** True while no row of the group has a fingerprint other than the code's.
 * A row without one, saved before reviews had them, doesn't count against
 * it; but one row that differs makes the whole group changed, so an older
 * row can never hide that the script changed. */
function groupMatches(group: ScriptReviewGroup, scriptCode: string): boolean {
  const fingerprint = fingerprintScriptSource(scriptCode)
  return group.rows.every(r => !r.scriptFingerprint || r.scriptFingerprint === fingerprint)
}

/** The script badge: the newest group, its lowest-scoring row, while no
 * row's fingerprint differs from the code. */
export function scriptBadge(group: ScriptReviewGroup | undefined, scriptCode: string | undefined): ReviewBadge {
  if (scriptCode === undefined) return { tone: 'none', tip: NOT_REVIEWED.noScript }
  if (!group) return { tone: 'none', tip: NOT_REVIEWED.script }
  const kind: ReviewKind = group.source
  if (!groupMatches(group, scriptCode)) return { tone: 'none', kind, tip: CHANGED.script }
  const lowest = lowestRow(group)
  return {
    tone: toneOf(lowest.score), score: lowest.score, kind,
    scores: scoresOf(kind, group.rows[lowest.i] as unknown as Record<string, unknown>),
    blocks: group.rows.length,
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

/** The score a plan row's badge is colored by: the test's "Covers test
 * objective", or "Strong checks" on a row saved before that was per test. */
function planColourScore(plan: PlanReviewRow): number {
  return colourOf('plan', planScores(plan)) === 'objectiveCompletion' ? plan.row.objectiveCompletion! : plan.row.oracleQuality
}

/** The plan badge: the newest plan row, while its fingerprint, if it has
 * one, matches the test's saved steps. Its color comes from the test's
 * "Covers test objective", or from "Strong checks" on a row saved before
 * that was scored per test. */
export function planBadge(plan: PlanReviewRow | undefined, steps: Steps): ReviewBadge {
  if (!plan) return { tone: 'none', tip: NOT_REVIEWED.plan }
  if (!planMatches(plan, steps)) return { tone: 'none', kind: 'plan', tip: CHANGED.plan }
  const score = planColourScore(plan)
  return {
    tone: toneOf(score), score, kind: 'plan',
    scores: scoresOf('plan', planScores(plan)),
  }
}

/** Every test's two badges in a variant of the workspace, by test id. */
export async function reviewBadgesFor(workspaceId: string, variantId: string): Promise<Record<string, TestReviewBadges>> {
  const tests = await testCaseRepo.findAllByVariant(variantId, workspaceId)
  if (tests.length === 0) return {}
  const scripts = (await testScriptRepo.findByTestCaseIds(tests.map(t => t._id)))
    .filter(s => s.workspaceId === workspaceId)
  const codeOf = new Map(scripts.map(s => [String(s.testCaseId), s.scriptCode ?? '']))
  const reviews = await getMetricsRepository().findReviewsForTests({ workspaceId, variantId, testCaseIds: tests.map(t => t._id) })
  const out: Record<string, TestReviewBadges> = {}
  for (const t of tests) {
    const r = reviews.get(t._id)
    out[t._id] = { plan: planBadge(r?.plan, t.mcpSteps ?? []), script: scriptBadge(r?.script, codeOf.get(t._id)) }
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
  /** The block's color score. */
  score: number
  /** Saved words that set the scene, scored by nothing: the plan step that
   * matters, or the failure a repair answered and why it still fails. */
  context: Record<string, string>
  scores: ReviewScoreDetail[]
  /** What OttoTester's fixed rules found in this block, in plain words. */
  rules: string[]
}

/** The drawer's content for one review of one test. */
export interface ReviewDetail {
  kind: ReviewKind
  testName: string
  /** The lowest score among its blocks. */
  score: number
  reviewedAt: string
  /** False when what it judged has changed since. */
  current: boolean
  blocks: ReviewBlock[]
  /** For a repair: the code before it, as saved, and the code now. Both
   * masked with the variant's saved credential values. */
  diff?: { before: string; after: string }
}

/** Each score's saved words, by the evidence field names the audits save. */
const FIELDS_OF: Record<string, readonly string[]> = {
  objectiveCompletion: ['objectiveEvidence'],
  oracleQuality: ['strongestExpect', 'faultCheck'],
  stepExecutability: [],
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
    score: row.behaviorCorrectness,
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
    score: row.oraclePreservation,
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
      score: planColourScore(plan),
      reviewedAt: new Date(plan.createdAt).toISOString(),
      current: planMatches(plan, test.mcpSteps ?? []),
      blocks: [{
        testName: name(plan.row.testName),
        score: planColourScore(plan),
        context: masked({ representativeStep: plan.row.evidence.representativeStep }),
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
    ? group.rows.map(r => writtenBlock(r, masked, name))
    : group.rows.map(r => repairBlock(r, masked, name))
  const detail: ReviewDetail = {
    kind: group.source,
    testName: name(test.name),
    score: Math.min(...blocks.map(b => b.score)),
    reviewedAt: new Date(group.createdAt).toISOString(),
    current: groupMatches(group, code),
    blocks,
  }
  if (group.source === 'repair') {
    const before = group.rows.find(r => r.sourceBeforeHeal !== undefined)?.sourceBeforeHeal
    if (before !== undefined) {
      detail.diff = { before: maskSecretValues(before, secrets), after: maskSecretValues(code, secrets) }
    }
  }
  return detail
}
