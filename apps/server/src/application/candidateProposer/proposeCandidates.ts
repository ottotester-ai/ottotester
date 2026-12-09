/**
 * One-shot candidate-test-case extraction over a reference doc.
 *
 * Goes through the single LLM gate (`callLlm`) in structured
 * mode — the gate wraps `generateObject` with a Zod schema so the
 * model's response is parsed + validated in one shot, and the call's
 * usage is normalized + emitted on its span like every other LLM call.
 * The proposer is out-of-run, so it never produces a `RunMetrics` row;
 * the transport injects a `usageSink` (a per-execution
 * `TokenTracker`) so the spend IS captured and rolled into `OrgUsage`
 * under the `'proposer'` source — the durable out-of-run accounting the
 * `usageSink` port was built for. A direct caller that omits the sink
 * still gets a normalized, traced call; the usage just isn't persisted.
 * (This used to call `generateObject` directly.)
 *
 * Model + temperature selection: routes through `resolveAgentConfig(
 * 'proposer', ...)` so the proposer participates in the standard
 * per-agent cascade — see `application/agents/resolveAgentConfig.ts`
 * for the authoritative chain spec (per-run override → AppSettings
 * doc → `CANDIDATE_PROPOSER_MODEL` env → `DEFAULT_MODEL` env →
 * deprecated `OPENAI_MODEL` env → hardcoded floor; temperature has
 * an analogous five-tier chain). Same surface every other agent
 * uses — the proposer appears in the Admin UI Models page alongside
 * planner/generator/healer/analyzer/auditor/scanner, and an
 * operator can tune it (or its temperature) without restarting the
 * server. Env-var names stay `CANDIDATE_PROPOSER_MODEL` /
 * `CANDIDATE_PROPOSER_TEMPERATURE` for back-compat with deploys
 * that already set them.
 *
 * Failure policy:
 *   - The Zod-validated parse failure (`NoObjectGeneratedError`)
 *     bubbles up as a thrown error. The outbox transport in
 *     `transport.ts` catches this and decides
 *     transient-retry vs. terminal-dead per the model's known
 *     failure modes (rate limit → transient, schema-validation
 *     after MAX_DELIVERY_ATTEMPTS retries → dead).
 *   - The call is not internally retried here — that's the
 *     dispatcher's job, with its claim/lease/backoff loop.
 */
import { TEST_INTENTS } from '@server/db/models/TestPlan.js'
// Plain constants, read from the model module the way `TEST_INTENTS` is
// above. Not through the application repository: every route test mocks
// that module whole and loads this file transitively, so a constant
// routed through it would have to be re-declared in each of those mocks.
import { DOCUMENT_KINDS, SUGGESTED_KIND_REASON_MAX, PART_QUOTE_MAX, normalizePartTitle } from '@server/db/models/Application.js'
import { z } from 'zod'
import { callLlm, type CallBilling } from '@server/infrastructure/llm/index.js'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'
import { resolveAgentConfig } from '@server/application/agents/resolveAgentConfig.js'
import type { IAgentModelDefaults } from '@server/db/models/AppSettings.js'
import {
  buildExistingTestsSystemPrompt,
  buildProposerSystemPrompt,
  buildProposerUserPrompt,
  buildProposerPartsPrompt,
  PROPOSER_VERSION,
  type PartRound,
} from './proposerPrompt.js'
// From its own file, not the barrel: it is pure, so tests that stand in
// for the repository still run the real rule.
import { foldStepsIntoChecks } from '@server/domain/candidateTests/candidateTestSteps.js'
import { renderAssertion, typedCheckOf } from '@server/db/models/mcpStep.js'
import type { ISourceCheck } from '@server/db/models/CandidateTest.js'
import { compareChecks } from '@server/application/scriptProcessing/keptChecks.js'
import type { PartChecks } from './existingTests.js'
import { refineCandidates, type RemovalLogEntry } from './refineCandidates.js'
import { applyTrivialFloor } from './trivialFloor.js'
import { sanitizeSelectors, selectorFindingsLog } from './sanitizeSelectors.js'
import { checkProposedSteps } from '@server/application/scriptProcessing/outputChecks.js'
import type { RemovedBeforeSaveBy } from '@server/db/biModels/CandidateScore.js'
import { quoteOutsideText } from '@server/application/agents/prompts/untrustedText.js'

// ── Zod output schema ─────────────────────────────────────────
// Shape mirrors `ProposedCandidateInput` + the doc-level
// `backgroundContext`. Kept here (next to the call site) so a
// prompt-edit + schema-edit is a single-file change. Each constraint
// here is also enforced by the proposer prompt above; duplicating
// shape between prompt and schema is the standard structured-output
// discipline (LLM sees the natural-language version; SDK enforces
// the machine-readable version).

const CandidateStepExpectSchema = z.object({
  kind: z.literal('freeform'),
  description: z.string().min(1, 'expect.description cannot be empty'),
})

const CandidateStepSchema = z.object({
  perform: z.string().optional(),
  expect: z.array(CandidateStepExpectSchema).min(1, 'every step needs at least one expect'),
})

const CandidateIntentSchema = z.enum([
  'happy-path',
  'negative',
  'edge-case',
])

const CandidateTagSchema = z.enum([
  'authentication',
  'search',
  'create',
  'read',
  'update',
  'delete',
  'validation',
  'navigation',
  'permissions',
])

const ProposedCandidateSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().min(1).max(1000),
  // REQUIRED: the three kinds are MECE, so there is no
  // ambiguity to be uncertain about — every candidate classifies as
  // exactly one. Making it required stops an untagged negative slipping
  // past a Positive-only filter (the old optional + keep-unstated leak).
  intent: CandidateIntentSchema,
  preconditions: z.array(z.string().min(1)).optional(),
  steps: z.array(CandidateStepSchema).optional(),
  tags: z.array(CandidateTagSchema),
  sourceSectionTitle: z.string().optional(),
  // Which part this candidate belongs to (0-based), in the fixed list the
  // user prompt gave. A bad value never fails the parse;
  // `countInvalidPartAssignments` rejects the answer and it is retried.
  partIndex: z.number().int().optional().catch(undefined),
})

/** One part of the document as the model names it. */
const ProposedPartSchema = z.object({ title: z.string() })

/** Char budget for the planner-context summary — kept tight so the
 * planner prompt stays lean. Enforced by TRUNCATION, not rejection
 * (see `backgroundContext` below). */
const BACKGROUND_CONTEXT_MAX = 500

/** Stands in for a reason that came back as something other than a
 * string, so `settleDocumentKind` can tell "malformed" from "left out".
 * Never stored: the transform removes it along with the kind. */
const MALFORMED_REASON = '\u0000malformed-reason'

/** One rule for the suggestion as a pair. A malformed reason drops the
 * kind too, so a broken answer leaves no suggestion rather than half of
 * one. An unknown kind drops its reason with it. A missing or blank
 * reason keeps the kind (the screen then says "Suggested by OttoTester.").
 * A reason is trimmed and cut to the stored cap. Fields with nothing to
 * say are left out rather than set to `undefined`, so a response without
 * them parses exactly as it did before they existed. */
function settleDocumentKind<
  T extends { documentKind?: (typeof DOCUMENT_KINDS)[number]; documentKindReason?: string },
>(out: T): T {
  const { documentKind, documentKindReason, ...rest } = out
  if (!documentKind || documentKindReason === MALFORMED_REASON) return rest as T
  const reason = documentKindReason?.trim().slice(0, SUGGESTED_KIND_REASON_MAX)
  return { ...rest, documentKind, ...(reason ? { documentKindReason: reason } : {}) } as T
}

export const ProposerOutputSchema = z.object({
  candidates: z.array(ProposedCandidateSchema),
  // `backgroundContext` is a NON-load-bearing planner-context summary,
  // so it must never be able to fail the whole proposal. The prior hard
  // `.max(500)` did exactly that: it rejected the ENTIRE `candidates`
  // array whenever the model's summary overshot 500 chars — which it
  // does reliably for content-dense docs. A USPTO patent-search QRG
  // produced ~1000-char summaries across three runs and discarded 37/32/41
  // perfectly valid candidates each time; the dispatcher, treating the
  // schema failure as retryable, then re-ran it on its backoff curve,
  // burning budget on a guaranteed-repeat failure.
  //
  // So we TRUNCATE to the budget instead of rejecting — the tail of a
  // glossary summary is the least-important part, the stored subdoc field
  // isn't hard-capped downstream, and no valid candidate is ever lost to a
  // summary overshoot again. Prompts can't reliably hold a model to an
  // exact char count, so truncation is the real safety net (the prompt
  // still asks for a concise summary).
  //
  // `.default('')` so a model that leaves the field out (or sends null,
  // which the gate reads as left out) doesn't error; the
  // transport translates '' to "no background captured" (`|| undefined`)
  // before persisting.
  backgroundContext: z
    .string()
    .transform((s) =>
      s.length > BACKGROUND_CONTEXT_MAX ? s.slice(0, BACKGROUND_CONTEXT_MAX) : s,
    )
    .default(''),
  // What the whole document counts as, and one line saying why. Like
  // `backgroundContext`, these are never allowed to fail a read: the
  // test ideas are the point of the call, and a deployment whose
  // published system prompt predates these fields won't ask for them.
  // `.catch` keeps a bad value from rejecting the response; the
  // transform below then decides what survives. The wire schema still
  // offers the model only the three kinds and a string.
  documentKind: z.enum(DOCUMENT_KINDS).optional().catch(undefined),
  documentKindReason: z.string().optional().catch(MALFORMED_REASON),
  // The document's parts, as the system prompt asks for them. A document
  // read always hands the model its parts, and an imported issue has none,
  // so this is ignored; like the fields above, it never fails a read.
  parts: z.array(ProposedPartSchema).optional().catch(undefined),
}).transform(settleDocumentKind)

export type ProposerOutput = z.infer<typeof ProposerOutputSchema>

/** A candidate written from an existing test. A step may only act, as the
 * test's own steps may, so its `expect` can be empty here: asking for a
 * check on every step made the model write checks the test never makes.
 * `foldStepsIntoChecks` gives every step a check before it is saved. */
const ExistingTestCandidateSchema = ProposedCandidateSchema.extend({
  steps: z.array(CandidateStepSchema.extend({
    expect: z.array(CandidateStepExpectSchema.extend({
      // Which numbered place in the code this is, and what only a reader of
      // the code can say about it. A bad one never fails the parse: the
      // answer is checked as a whole, and asked again.
      check: z.number().int().optional().catch(undefined),
      target: z.string().optional().catch(undefined),
      value: z.string().optional().catch(undefined),
    })),
  })).optional(),
  // "both" is never kept: one candidate can't be both, so it is asked again.
  signsIn: z.enum(['yes', 'no', 'both', 'unknown']).optional().catch(undefined),
})

type ExistingTestCandidate = z.infer<typeof ExistingTestCandidateSchema>

/** The reply for a document of existing tests: one candidate per part,
 * and the parts it couldn't read, each with a plain reason. Its own
 * schema rather than an extension of `ProposerOutputSchema`, which is
 * transformed and asks for things this kind has none of. */
export const ExistingTestsOutputSchema = z.object({
  candidates: z.array(ExistingTestCandidateSchema),
  unreadable: z.array(z.object({
    partIndex: z.number().int(),
    reason: z.string().min(1),
    needs: z.array(z.string()).default([]).catch([]),
  })).default([]).catch([]),
  backgroundContext: z.string().default('').catch(''),
})

/** A part of a document of existing tests the proposer couldn't read. */
export interface UnreadablePart {
  partIndex: number
  reason: string
  /** The files it lacked, as the code names them, when that is why. */
  needs?: string[]
}

/** What a part gets when the model, asked twice, still didn't give it
 * exactly one candidate or a reason. */
export const NOT_PROPOSED_REASON = "It couldn't be turned into a proposed test this time. Read the document again to try once more."

/**
 * Which parts of a round of existing tests may be split, and which are a half
 * of one already split, by part number. A part may be split the first time it
 * is read: while it has no proposed test, so no person's edit, no test made
 * from it and no choice of which half it becomes has to be dealt with.
 */
export interface RoundSplits {
  /** Each may be given two candidates: one signed in, one signed out. */
  mayBeTwo: ReadonlySet<number>
  /** Each is a half, and whether it is the signed-in one. */
  halves: ReadonlyMap<number, boolean>
}

const NO_SPLITS: RoundSplits = { mayBeTwo: new Set(), halves: new Map() }

/** The parts of a round that don't have exactly one candidate, or two where
 * they may, and aren't listed as unreadable. Pure. */
export function partsNotProposedOnce(
  candidates: ReadonlyArray<Pick<ProposedCandidateRaw, 'partIndex'>>,
  unreadable: ReadonlyArray<UnreadablePart>,
  round: PartRound,
  mayBeTwo: ReadonlySet<number> = NO_SPLITS.mayBeTwo,
): number[] {
  const out: number[] = []
  for (let i = round.start; i < round.end; i++) {
    const n = candidates.filter(c => c.partIndex === i).length
    const skipped = unreadable.some(u => u.partIndex === i)
    if (skipped ? n !== 0 : n !== 1 && !(n === 2 && mayBeTwo.has(i))) out.push(i)
  }
  return out
}
export type ProposedCandidateRaw = z.infer<typeof ProposedCandidateSchema>

/** What is wrong with the checks of one answer about an existing test. */
export interface CheckProblems {
  /** Numbers of the test's own checks that no result is. */
  missing: number[]
  /** Results that point at nothing in the test's code, as step and result. */
  added: Array<{ step: number; result: number; words: string }>
}

/**
 * What one answer about an existing test left out of its checks or made up,
 * by the one rule (`compareChecks`): every check of the test's own code is a
 * result, and every result is a numbered place in the code the test was read
 * with. A check in a helper may be left out, since a test doesn't run all of
 * every helper it reaches. `onlyLooped`, for one state of a test that runs
 * in two: of its own, only a check of a test in a loop must be there, since
 * the others may be its other state's. Pure.
 */
export function existingTestCheckProblems(
  candidate: Pick<ExistingTestCandidate, 'steps'>,
  checks: PartChecks,
  { onlyLooped = false }: { onlyLooped?: boolean } = {},
): CheckProblems {
  const kept = [
    ...[...checks.own].map(([n, c]) => ({ key: String(n), n, optional: c.optional || (onlyLooped && !checks.looped?.has(n)) })),
    ...[...checks.known.keys()].filter(n => !checks.own.has(n)).map(n => ({ key: String(n), n, optional: true })),
  ]
  const made = (candidate.steps ?? []).flatMap((s, step) => s.expect.map((e, result) => ({
    key: e.check === undefined ? '' : String(e.check), step, result, words: e.description,
  })))
  const { missing, added } = compareChecks(kept, made)
  return {
    missing: missing.map(c => c.n),
    added: added.map(({ step, result, words }) => ({ step, result, words })),
  }
}

/** One answer of a round about an existing test, by its place in the reply,
 * with what is wrong with its checks. `state` is the state it is about, for
 * one of two answers given for a part, or for a half of a split one. */
export interface AnswerChecks extends CheckProblems {
  answer: number
  partIndex: number
  state?: boolean
}

/** What a round's answers about existing tests get wrong beyond how many each
 * part has: each answer's checks, a part's two answers that aren't one signed
 * in and one signed out or that leave out one of its checks together, and an
 * answer in the wrong state. */
export interface AnswerProblems {
  /** Only the answers with something wrong. */
  checks: AnswerChecks[]
  /** By part; `states` is false when its two aren't one "yes" and one "no". */
  pairs: Array<{ partIndex: number; states: boolean; missing: number[] }>
  /** An answer about a half in the other state, or "both" for any one. */
  states: Array<{ answer: number; partIndex: number }>
}

/** A candidate's `signsIn` as a state, where it names one. */
const stateOf = (said: ExistingTestCandidate['signsIn']): boolean | undefined => (said === 'yes' ? true : said === 'no' ? false : undefined)

/**
 * What is wrong with a round's answers about existing tests, by the one rule
 * for each: an answer is held to every check its part's own tests make, as
 * today. Two answers for a part that may be split are one signed in and one
 * signed out, each held only to the checks of a test in a loop, and the two
 * together to all of them. An answer about a half is held to the same as one
 * of two, and must be in the half's state. Pure.
 */
export function existingTestAnswerProblems(
  candidates: readonly ExistingTestCandidate[],
  checksOf: (partIndex: number) => PartChecks | undefined,
  splits: RoundSplits = NO_SPLITS,
): AnswerProblems {
  const out: AnswerProblems = { checks: [], pairs: [], states: [] }
  const byPart = new Map<number, number[]>()
  candidates.forEach((c, answer) => {
    if (c.partIndex !== undefined) byPart.set(c.partIndex, [...(byPart.get(c.partIndex) ?? []), answer])
  })
  for (const [partIndex, answers] of byPart) {
    const checks = checksOf(partIndex)
    const half = splits.halves.get(partIndex)
    const pair = answers.length === 2 && splits.mayBeTwo.has(partIndex)
    for (const answer of answers) {
      const c = candidates[answer]!
      const said = stateOf(c.signsIn)
      if (c.signsIn === 'both' || (half !== undefined && said !== undefined && said !== half)) out.states.push({ answer, partIndex })
      const problems = checks && existingTestCheckProblems(c, checks, { onlyLooped: pair || half !== undefined })
      const state = half ?? (pair ? said : undefined)
      if (problems && (problems.missing.length > 0 || problems.added.length > 0)) {
        out.checks.push({ answer, partIndex, ...(state !== undefined ? { state } : {}), ...problems })
      }
    }
    if (!pair) continue
    const states = answers.map(a => stateOf(candidates[a]!.signsIn))
    const made = new Set(answers.flatMap(a => (candidates[a]!.steps ?? []).flatMap(s => s.expect.flatMap(e => (e.check === undefined ? [] : [e.check])))))
    const missing = checks ? [...checks.own].filter(([n, c]) => !c.optional && !made.has(n)).map(([n]) => n) : []
    const ok = states.includes(true) && states.includes(false)
    if (!ok || missing.length > 0) out.pairs.push({ partIndex, states: ok, missing })
  }
  return out
}

const signedWord = (state: boolean): string => `signed ${state ? 'in' : 'out'}`
const some = <T>(list: readonly T[], of: (t: T) => string) => list.slice(0, 20).map(of).join(', ')

/** What the one retry is told about one answer's checks, naming its part and
 * the state it is about. Pure. */
function checkProblemsNote(p: { partIndex: number; state?: boolean } & CheckProblems): string {
  return `Part ${p.partIndex}${p.state === undefined ? '' : `, ${signedWord(p.state)}`}:`
    + (p.missing.length > 0 ? ` check${p.missing.length === 1 ? '' : 's'} ${some(p.missing, String)} of its own code ${p.missing.length === 1 ? 'is' : 'are'} in no \`expect\` entry. Give each one its entry, at the step it follows.` : '')
    + (p.added.length > 0 ? ` ${some(p.added, a => JSON.stringify(a.words.slice(0, 100)))} ${p.added.length === 1 ? 'names' : 'name'} no numbered place in the code it runs. Give each its number, or leave it out.` : '')
}

/** What the one retry is told about the states of a round's answers. Pure. */
function stateNotes(problems: AnswerProblems, splits: RoundSplits): string[] {
  const parts = [...new Set(problems.states.map(s => s.partIndex))]
  return [
    ...problems.pairs.map(p => `Part ${p.partIndex} has two candidates: `
      + (p.states ? '' : 'give one `signsIn` "yes" and the other "no". ')
      + (p.missing.length > 0 ? `Check${p.missing.length === 1 ? '' : 's'} ${some(p.missing, String)} of its own code ${p.missing.length === 1 ? 'is' : 'are'} in neither: give each to the one whose tests make it.` : '')),
    ...parts.map(i => {
      const half = splits.halves.get(i)
      if (half !== undefined) return `Part ${i} is only as it runs ${signedWord(half)}: give it one candidate with \`signsIn\` "${half ? 'yes' : 'no'}".`
      return splits.mayBeTwo.has(i)
        ? `Part ${i}: one candidate can't be both signed in and signed out. Give it two, one with \`signsIn\` "yes" and one with "no".`
        : `Part ${i}: say whether this test is signed in with \`signsIn\` "yes", "no" or "unknown".`
    }),
  ].map(s => s.trimEnd())
}

/** The same as counts, for the log. */
const checkCounts = (problems: readonly CheckProblems[]): string =>
  `tests with wrong checks ${problems.length}, checks left out ${problems.reduce((n, p) => n + p.missing.length, 0)}, `
  + `results that are no check ${problems.reduce((n, p) => n + p.added.length, 0)}`

/** Words as the code has them: an answer in JSON often writes a pattern's
 * backslash twice. */
const asCodeHas = (words: string, code: string | undefined): string =>
  (code === undefined || code.includes('\\\\') ? words : words.replace(/\\{2,}/g, '\\'))

const sentenceOf = (words: string): string => words.charAt(0).toUpperCase() + words.slice(1)

/** What an answer about existing tests says, once its checks are settled. */
export interface ReadExistingTest {
  checks: ISourceCheck[]
  checksIncomplete: boolean
  signsIn?: boolean
  /** One of the two a part was split into this round: true for the signed-in
   * one, which keeps the part, false for the signed-out one, which gets a
   * part of its own. */
  split?: boolean
}

/** What the proposer decided of an answer it kept. `half`: the state of the
 * half of a split part it is about. */
interface KeptAnswer {
  incomplete: boolean
  split?: boolean
  half?: boolean
}

/**
 * The candidates as they are saved, and what is kept beside each: the code
 * of its results, and whether the test is signed in. A result whose code a
 * typed check says exactly gets that check's own words, so a proposed test
 * never reads looser or stricter than the code. Pure.
 */
function settleExistingTests(
  candidates: readonly ExistingTestCandidate[],
  checksOf: (c: ExistingTestCandidate) => PartChecks | undefined,
  kept: readonly KeptAnswer[],
  configRead: boolean,
): { candidates: ProposedCandidateRaw[]; read: ReadExistingTest[] } {
  const read: ReadExistingTest[] = []
  const out = candidates.map((c, k) => {
    const { incomplete, split, half } = kept[k] ?? { incomplete: false }
    const known = checksOf(c)?.known
    const checks: ISourceCheck[] = []
    const steps = c.steps?.map(s => ({
      ...(s.perform !== undefined ? { perform: s.perform } : {}),
      expect: s.expect.map((e) => {
        const code = e.check === undefined ? undefined : known?.get(e.check)
        const check = code?.assertion && typedCheckOf(code.assertion, {
          ...(e.target !== undefined ? { target: asCodeHas(e.target, code.code) } : {}),
          ...(e.value !== undefined ? { value: asCodeHas(e.value, code.code) } : {}),
        })
        const words = check ? sentenceOf(renderAssertion(check)) : asCodeHas(e.description, code?.code)
        if (code) checks.push({ words, code: code.code, ...(check ? { check } : {}), ...(code.runs ? { runs: code.runs } : {}), swallowed: code.swallowed })
        return { kind: 'freeform' as const, description: words }
      }),
    }))
    // "No" counts only beside the config: without it, every test of the
    // suite may start signed in and its code wouldn't say so. Not for one of
    // two, whose other says "yes", nor for a half, which is in its state.
    const signsIn = half ?? split ?? (c.signsIn === 'yes' ? true : c.signsIn === 'no' && configRead ? false : undefined)
    read.push({
      checks,
      checksIncomplete: incomplete,
      ...(signsIn !== undefined ? { signsIn } : {}),
      ...(split !== undefined ? { split } : {}),
    })
    const { signsIn: _signsIn, steps: _steps, ...rest } = c
    return { ...rest, ...(steps ? { steps } : {}) }
  })
  return { candidates: out, read }
}

/** How many candidates do not name a part in the round they were asked
 * for: no `partIndex`, or one outside `start..end-1`. Pure, so the rule is
 * pinned without a model call. */
export function countInvalidPartAssignments(
  candidates: ReadonlyArray<Pick<ProposedCandidateRaw, 'partIndex'>>,
  round: PartRound,
): number {
  return candidates.filter(c => c.partIndex === undefined || c.partIndex < round.start || c.partIndex >= round.end).length
}

/** The model twice put candidates on parts outside the fixed list. The
 * read saves nothing: creating parts would break the fixed count, and
 * dropping the candidates would lose work without saying so. The message
 * is shown on the document. */
export class PartAssignmentError extends Error {
  constructor() {
    super(
      "The AI model did not match its proposed tests to this document's requirements, so nothing was saved. "
        + 'Read the document again, or choose a different model.',
    )
    this.name = 'PartAssignmentError'
  }
}

// ── Public API ────────────────────────────────────────────────

export interface ProposeCandidatesInput {
  /** Who pays for these model calls: the proposal's organization, or the
   * install when the dispatcher found none on a server that signs no notes
   * (`billingFor`). Only a deployment that hosts customers and signs notes
   * does anything with the organization. */
  billing: CallBilling
  /** Used in the user prompt header so the LLM frames the content
   * type (a `.feature` file gets read as Gherkin; a PRD as prose). */
  filename: string
  /** UTF-8 text body of the reference doc — already passed through
   * `infrastructure/textExtraction/` so .docx is now Markdown,
   * .feature is the raw Gherkin source, etc. */
  extractedText: string
  /** Run id / trace id for telemetry. Optional; when supplied,
   * threaded into the gate's telemetry options so the tracing tool can
   * place this generation
   * under the parent operation (e.g. the outbox dispatch). */
  traceId?: string
  /** The target org's effective per-agent models — resolved by
   * the dispatcher transport from the outbox row's workspaceId and
   * injected so the proposer honors the `'org'` model tier. Omitted →
   * the chain falls through to AppSettings → env. */
  orgAgentModels?: IAgentModelDefaults
  /** Which kinds of test this application allows. Absent means
   * all five, which is what an application that has never touched the
   * control sends. Steers the user prompt AND is enforced by dropping
   * anything that comes back with a kind not on the list. */
  allowedIntents?: readonly string[]
  /** Out-of-run usage sink. When supplied, the proposer's
   * single `callLlm` call records its normalized usage into it so the
   * transport can summarize the spend and roll it into `OrgUsage` under
   * the `'proposer'` source. The proposer stays PURE — it records usage
   * but does NOT account; the transport owns the accounting call, same
   * split the scanner/route pair uses. Omitted → the call is still
   * normalized + traced, just not persisted. */
  usageSink?: LlmUsageSink
  /** Usage sink for the REFINER pass. Split from
   * `usageSink` so the refiner's generation spend rolls into `OrgUsage`
   * under its own `'refiner'` source instead of being lumped under
   * `'proposer'`. Falls back to `usageSink` when absent (a direct caller
   * that doesn't split the passes). */
  refinerUsageSink?: LlmUsageSink
  /** Scope stamped on the CQI score rows for filterable BI. When present
   * alongside `traceId`, the proposer scores both passes
   * and returns the records in `cqi`; absent → no scoring (direct callers
   * and tests that don't exercise CQI). */
  scope?: { workspaceId: string; applicationId?: string; variantId?: string }
  /** Logger for the CQI scoring path — threaded into the
   * judge so a scoring failure LOGS while staying best-effort. The
   * transports pass their console-backed logger; omitted → the judge's
   * failure warnings are silent. */
  log?: (level: 'info' | 'warn' | 'error' | 'debug', msg: string) => void
  /** Source lens for an imported issue. `'defect'` frames
   * the extraction as a regression-guard proposal; `'requirement'` /
   * omitted keep the neutral framing. Metadata only — the model, system
   * prompt, and schema are identical regardless (no proposer fork). The
   * reference-doc path omits it. */
  sourceDimension?: 'requirement' | 'defect'
  /** Image attachments — issue screenshots the proposer
   * transport routed and gated on the model's image capability. Threaded
   * straight to `callLlm`'s `userImageAttachments` (a multimodal user
   * message); absent for the reference-doc / text-only paths, which keeps
   * the request shape byte-identical for them. */
  userImageAttachments?: Array<{ image: Buffer | Uint8Array; mediaType?: string }>
  /** The document's parts when they are already decided, as titles in
   * order. The model then puts every candidate on one of them by
   * `partIndex` and its own `parts` list is ignored. An answer that leaves
   * a candidate off the list is retried once, then fails with
   * `PartAssignmentError`. Omitted when the model splits the document,
   * and for imported issues. */
  /** A document of existing tests: one candidate per part, every check
   * kept. Uses its own prompt and reply, and leaves out the kind filter,
   * the refiner and the one-step floor, which drop or reshape tests. */
  existingTests?: true
  /** With `existingTests`: the checks each of the round's tests can keep,
   * by its part's number, and whether the round holds the Playwright
   * config. Each result then names its check. */
  roundChecks?: ReadonlyMap<number, PartChecks>
  configRead?: boolean
  /** With `roundChecks`: the parts that may be split and the halves of ones
   * that were. Omitted: none. */
  splits?: RoundSplits
  fixedParts?: readonly string[]
  /** With `fixedParts`: the parts this call writes candidates for, when
   * the read is in rounds. The model still sees the whole list, and every
   * candidate must name a part inside the round. Omitted: every part. */
  partRound?: PartRound
  /** Ends every model call this proposal makes (the proposer, its one
   * retry, and the refiner) when the caller's time budget runs out. A
   * read in rounds passes one budget per round, so a round cannot outlive
   * its job's claim. */
  abortSignal?: AbortSignal
}

export interface ProposeCandidatesResult {
  output: ProposerOutput
  /** The model id actually used (post env resolution). Surfaced so
   * the transport can record it on the candidate write for future
   * model-swap audit. */
  modelId: string
  /** Version tag the proposer is operating at — stamped on every
   * candidate persisted from this output. Re-exported here so the
   * transport doesn't have to import the prompt module separately. */
  proposerVersion: string
  /** The refiner's resolved model id — stamped on the
   * refiner-pass CQI rows so the Model Leaderboard can group CQI by the
   * model that produced each pass. */
  refinerModelId: string
  /** What the grading job needs, for the transport to put on its queue
   * row once the upsert has yielded candidate ids.
   *
   * Grading used to happen right here, before the candidates were saved,
   * which meant the user waited on a spinner for tests that were already
   * written. It runs afterwards now, so a proposal hands over its inputs
   * instead of its scores. Absent when there is nothing to grade.
   *
   * `refined` is not repeated here: it is already `output.candidates`. */
  /** For a document of existing tests: the parts of the round that got no
   * proposed test, each with its reason. */
  unreadableParts?: UnreadablePart[]
  /** With `roundChecks`: what is kept beside each candidate, in the order
   * of `output.candidates`. */
  readExistingTests?: ReadExistingTest[]
  grading?: {
    kept: ProposedCandidateRaw[]
    refinedSourceOrdinals: number[]
    /** The tests this proposal removed before the save, and which step
     * removed each. The duplicate check runs later, in the
     * transport, so its removals are worked out at grading time. */
    removedBeforeSave: RemovedBeforeSave[]
    /** Whether a refiner read the tests: false for a source that skips it,
     * and when its call failed. */
    refinerUsed: boolean
  }
  /** How many candidates were discarded for having a kind the
   * application does not allow. Present only when a restriction
   * was in force — `undefined` means "not filtered", `0` means
   * "filtered, nothing dropped", and the two are worth telling apart on
   * the reference-doc row. */
  skippedByKindCount?: number
  /** How many proposed tests were left out because they still couldn't
   * fail after the one retry, or after the refiner (`checkProposedSteps`).
   * Omitted for a team's existing tests, which are never left out for it. */
  stepCheckDroppedCount?: number
}

/** A test removed before the save, and the step that did it. The proposal
 * records the refiner and the one-step rule. The transport adds
 * `partExcluded` for a test it leaves out because a person unticked its
 * part after the read began. The duplicate check is never listed: a test
 * the refiner kept that is in no list and was not saved went to it. */
export interface RemovedBeforeSave {
  /** Index into `kept`, the ordinal both score passes pair on. */
  ordinal: number
  by: RemovedBeforeSaveBy
  /** The refiner's one-line reason, when it gave one. */
  reason?: string
}

/** Longest refiner reason kept. The schema asks for one line; a model that
 * writes a paragraph should not fill an analytics row with it. */
const REMOVAL_REASON_MAX = 500

/**
 * Which step removed each test that did not make it past the refiner and
 * the one-step rule. Pure, exported for its own test.
 *
 * The step is read from WHICH ordinals survived each one, not from the
 * refiner's edit list. That list also holds the steps and checks it cut
 * from tests it kept, and a kept test that the duplicate check removes
 * later must not be blamed on the refiner. So the refiner owns a test only
 * when its whole candidate is gone, and the reason comes from that
 * candidate's `kind: 'candidate'` entry. A test the refiner kept and the
 * one-step rule dropped belongs to the one-step rule.
 */
export function listRemovedBeforeSave(input: {
  keptCount: number
  /** Ordinals the refiner kept (`refineCandidates`' alignment list). */
  afterRefiner: readonly number[]
  /** Ordinals still there after the one-step rule. */
  afterOneStepRule: readonly number[]
  /** Ordinals still there after the last step checks. Omitted: the same as
   * `afterOneStepRule`. */
  afterStepChecks?: readonly number[]
  refinerRemovals: readonly RemovalLogEntry[]
}): RemovedBeforeSave[] {
  const keptByRefiner = new Set(input.afterRefiner)
  const keptByRule = new Set(input.afterOneStepRule)
  const keptByChecks = new Set(input.afterStepChecks ?? input.afterOneStepRule)
  const reasonByOrdinal = new Map<number, string>()
  for (const r of input.refinerRemovals) {
    if (r.kind !== 'candidate' || reasonByOrdinal.has(r.candidateIndex)) continue
    const reason = r.reason.trim()
    if (reason) reasonByOrdinal.set(r.candidateIndex, reason.slice(0, REMOVAL_REASON_MAX))
  }
  const removed: RemovedBeforeSave[] = []
  for (let ordinal = 0; ordinal < input.keptCount; ordinal++) {
    if (!keptByRefiner.has(ordinal)) {
      const reason = reasonByOrdinal.get(ordinal)
      removed.push({ ordinal, by: 'refiner', ...(reason ? { reason } : {}) })
    } else if (!keptByRule.has(ordinal)) {
      removed.push({ ordinal, by: 'oneStep' })
    } else if (!keptByChecks.has(ordinal)) {
      removed.push({ ordinal, by: 'stepCheck' })
    }
  }
  return removed
}

/** Run one extraction call. Throws on LLM failure or schema-
 * validation failure; the outbox transport catches both and decides
 * transient vs. terminal disposition. */
export async function proposeCandidates(
  input: ProposeCandidatesInput,
): Promise<ProposeCandidatesResult> {
  // Resolve through the standard per-agent cascade. No per-run override
  // is available here — the proposer runs out-of-band via the outbox
  // dispatcher when a reference doc is uploaded, not inside a
  // TestRunRequest — so we hand an empty `agentConfig`. The `'org'` tier
  // IS available: the dispatcher resolves it from the row's
  // workspaceId and injects it here, so the chain walks per-org/plan →
  // AppSettings → CANDIDATE_PROPOSER_MODEL → DEFAULT_MODEL → OPENAI_MODEL
  // (deprecated) → hardcoded floor. Full chain spec lives in
  // `resolveAgentConfig`'s docstring.
  const resolved = resolveAgentConfig('proposer', { agentConfig: undefined }, input.orgAgentModels)
  const modelId = resolved.model

  // Fetch the active `proposer.system` body (admin-editable;
  // falls back to the registered code-bundled default when no
  // version exists in Mongo). The ComposedPrompt carries the
  // version metadata used below to compose the final stamped
  // `proposerVersion`.
  const composedSystem = input.existingTests ? await buildExistingTestsSystemPrompt() : await buildProposerSystemPrompt()

  // Through the single LLM gate in structured mode: `callLlm`
  // resolves the model, wraps `generateObject` with the Zod schema, emits
  // the OTel/Langfuse span (`agent` → `functionId`; `traceId`,
  // the outbox row `_id`, anchors it under the row-level trace),
  // and normalizes the usage. The proposer is out-of-run, so it never
  // produces a `RunMetrics` row — but the transport injects a
  // `usageSink`, so the usage IS recorded into a per-execution
  // `TokenTracker` and rolled into `OrgUsage` (under the `'proposer'`
  // source) by the transport after this returns. When no sink is injected
  // (a direct caller / test) the usage is still normalized + on the span,
  // just not persisted. A schema-validation failure
  // (`NoObjectGeneratedError`) is NOT caught by the gate; it propagates
  // here and on to the transport, preserving the failure policy documented
  // above.
  const fixedParts = input.fixedParts?.length ? input.fixedParts : undefined
  const round: PartRound | undefined = fixedParts
    ? input.partRound ?? { start: 0, end: fixedParts.length }
    : undefined
  // What both kinds of call send. The schema and agent name are given at
  // each call by name, so the strict-schema check can find them.
  const common = (retryNote?: string) => ({
    billing: input.billing,
    model: modelId,
    // The gate reports what it did about thinking. Threaded here
    // so a caller that reaches the gate directly, without an
    // `AgentRunner`, still tells the operator rather than only telemetry.
    ...(input.log ? { log: (message: string) => input.log!('info', message) } : {}),
    systemPrompt: composedSystem.body,
    userPrompt: buildProposerUserPrompt({
      filename: input.filename,
      extractedText: input.extractedText,
      ...(input.sourceDimension ? { sourceDimension: input.sourceDimension } : {}),
      ...(input.allowedIntents && !input.existingTests ? { allowedIntents: input.allowedIntents } : {}),
      ...(fixedParts ? { fixedParts } : {}),
      ...(retryNote ? { retryNote } : {}),
      ...(input.partRound ? { partRound: input.partRound } : {}),
      ...(input.existingTests ? { existingTests: true as const } : {}),
      ...(input.userImageAttachments?.length ? { hasImages: true } : {}),
    }),
    // Multimodal issue attachments (screenshots). Absent for
    // text-only sources → callLlm keeps its bare-string prompt shape.
    ...(input.userImageAttachments && input.userImageAttachments.length > 0
      ? { userImageAttachments: input.userImageAttachments }
      : {}),
    traceId: input.traceId,
    ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
    // Record this call's usage into the transport's tracker (when
    // injected) so the proposal's spend lands in `OrgUsage`.
    ...(input.usageSink ? { usageSink: input.usageSink } : {}),
    // Spread the resolved temperature only when set. The cascade returns
    // `undefined` on its lowest tier, in which case we omit it so the SDK
    // falls through to the provider's own default.
    ...(resolved.temperature !== undefined ? { temperature: resolved.temperature } : {}),
  })
  const callOnce = (retryNote?: string) => input.existingTests
    ? callLlm({ ...common(retryNote), schema: ExistingTestsOutputSchema, agent: 'agent:candidate-proposer:existing-tests' })
    : callLlm({ ...common(retryNote), schema: ProposerOutputSchema, agent: 'agent:candidate-proposer' })
  let result = await callOnce()

  // With a fixed list, every candidate must name one of its parts. One
  // retry, told what was wrong; then the read fails rather than invent a
  // part or drop the candidates. Checked on the full answer, before any
  // filter drops a candidate, so a bad answer cannot hide behind one.
  // A document of existing tests also needs exactly one candidate, or a
  // reason, for every part of the round. Checked with the part numbers, in
  // the same one retry.
  // A part that may be split may have two.
  const splits = input.splits ?? NO_SPLITS
  const notOnce = (r: typeof result): number[] => input.existingTests && round
    ? partsNotProposedOnce((r.object as ProposerOutput).candidates, (r.object as { unreadable?: UnreadablePart[] }).unreadable ?? [], round, splits.mayBeTwo)
    : []
  // And each of its results must be a numbered check of the test's code,
  // with none of the test's own left out, and each answer in its state.
  // Asked in the same one retry.
  const answerProblems = (r: typeof result): AnswerProblems => (input.existingTests
    ? existingTestAnswerProblems((r.object as { candidates: ExistingTestCandidate[] }).candidates, i => input.roundChecks?.get(i), splits)
    : { checks: [], pairs: [], states: [] })
  // And each proposed test must be able to fail: the shared step checks
  // (`checkProposedSteps`), read on the wording the read returns, after the
  // selector asides are cleaned off. Not a team's existing tests, whose
  // checks are the team's own: those are counted after settling, below.
  const stepCheck = (r: typeof result) => (input.existingTests
    ? undefined
    : checkProposedSteps(sanitizeSelectors((r.object as ProposerOutput).candidates).candidates))
  const firstSteps = stepCheck(result)
  let askedAgain = ''
  const bad = round ? countInvalidPartAssignments((result.object as ProposerOutput).candidates, round) : 0
  const missed = round ? notOnce(result) : []
  const wrong: AnswerProblems = round ? answerProblems(result) : { checks: [], pairs: [], states: [] }
  // One retry for every kind of problem, told all of them at once.
  if (bad > 0 || missed.length > 0 || wrong.checks.length > 0 || wrong.pairs.length > 0 || wrong.states.length > 0 || firstSteps?.note) {
    if (round) {
      askedAgain = `asked again (no part ${bad}, not one test ${missed.length}, ${checkCounts(wrong.checks)}, `
        + `two that aren't both ways ${wrong.pairs.length}, in the wrong state ${wrong.states.length})`
    }
    result = await callOnce([
      ...(bad > 0
        ? [`Your previous answer gave ${bad} candidate(s) no \`partIndex\` or one outside the list. `
          + `Answer again, giving every candidate a \`partIndex\` from ${round!.start} to ${round!.end - 1}.`]
        : []),
      ...(missed.length > 0
        ? [`Parts ${missed.join(', ')} did not get exactly one candidate${splits.mayBeTwo.size > 0 ? ', or two where a part may be two' : ''}. `
          + 'Give every part exactly one candidate, or list it in `unreadable` with its reason.']
        : []),
      ...wrong.checks.map(checkProblemsNote),
      ...stateNotes(wrong, splits),
      ...(firstSteps?.note ? [firstSteps.note] : []),
    ].join(' '))
    if (round && countInvalidPartAssignments((result.object as ProposerOutput).candidates, round) > 0) {
      throw new PartAssignmentError()
    }
  }
  // A proposed test that still can't fail after the retry is left out,
  // before any filter, so the refiner never sees it and the grading list
  // never holds it.
  const afterRetry = stepCheck(result)
  let stepCheckDropped = afterRetry?.failing.size ?? 0

  // Compose the two-axis version stamp:
  //   - PROGRAM:  `PROPOSER_VERSION` — bumps when this file's
  //               schema / output processing changes.
  //   - PROMPT:   active `proposer.system` PromptVersion id —
  //               bumps when an operator publishes a new version
  //               via the admin UI.
  // Both dimensions matter for "find candidates to re-extract":
  // a future cleanup job can target either a code-version bump or
  // a prompt-version bump independently. On the fallback path
  // (Mongo unreachable, prompt not seeded yet) `versionId` is
  // null — we emit just the program tag so legacy candidates +
  // first-boot candidates share the same `propose-candidates@1`
  // identity until a prompt row exists.
  const proposerVersion = composedSystem.versionId
    ? `${PROPOSER_VERSION}+prompt:${composedSystem.versionId}`
    : PROPOSER_VERSION

  // The gate types structured output as `unknown`; the cast is sound —
  // `ProposerOutputSchema` already validated it at runtime inside the
  // gate (it would have thrown otherwise).
  // A fixed list replaces the model's own: whatever `parts` it returned
  // anyway is dropped so nothing downstream can save it.
  // A document of existing tests: any part still without exactly one
  // candidate after the retry is listed with a plain reason, and its
  // candidates are not saved, so every test is accounted for.
  let unreadableParts: UnreadablePart[] | undefined
  let existingCandidates: ExistingTestCandidate[] | undefined
  let keptAnswers: KeptAnswer[] = []
  let stillWrong = ''
  if (input.existingTests && round) {
    const reply = result.object as { candidates: ExistingTestCandidate[]; unreadable?: UnreadablePart[] }
    const stillMissed = new Set(partsNotProposedOnce(reply.candidates, reply.unreadable ?? [], round, splits.mayBeTwo))
    // What the answer still gets wrong, by answer. A half still answered in
    // the other state gets no proposed test this time. A part's two that still
    // aren't one signed in and one signed out with every check between them
    // aren't split: the part keeps the first, which may be missing checks.
    // Two that only leave out a check of a test in a loop are both kept.
    const wrong = answerProblems(result)
    const wrongHalf = new Set(wrong.states
      .filter(s => splits.halves.has(s.partIndex) && stateOf(reply.candidates[s.answer]!.signsIn) !== undefined)
      .map(s => s.partIndex))
    const unsplit = new Set(wrong.pairs.map(p => p.partIndex))
    unreadableParts = [
      ...(reply.unreadable ?? []).filter(u => u.partIndex >= round.start && u.partIndex < round.end && !stillMissed.has(u.partIndex)),
      ...[...stillMissed, ...wrongHalf].map(partIndex => ({ partIndex, reason: NOT_PROPOSED_REASON })),
    ]
    const firstOf = new Set<number>()
    const keep = reply.candidates.map((c, answer) => ({ c, answer })).filter(({ c }) => {
      const i = c.partIndex
      if (i === undefined || stillMissed.has(i) || wrongHalf.has(i)) return false
      if (!unsplit.has(i)) return true
      if (firstOf.has(i)) return false
      firstOf.add(i)
      return true
    })
    const twoKept = (i: number) => splits.mayBeTwo.has(i) && !unsplit.has(i) && keep.filter(k => k.c.partIndex === i).length === 2
    // A result that is no check of the test is left out, since nothing says
    // the test makes it, and the proposed test says it may be missing some.
    const shown = keep.map(({ c, answer }) => ({ c, answer, problems: wrong.checks.find(w => w.answer === answer) }))
    stillWrong = checkCounts(shown.flatMap(s => (s.problems ? [s.problems] : [])))
    keptAnswers = shown.map(({ c, problems }) => {
      const half = splits.halves.get(c.partIndex!)
      const split = twoKept(c.partIndex!) ? stateOf(c.signsIn) : undefined
      return {
        incomplete: problems !== undefined || unsplit.has(c.partIndex!),
        ...(split !== undefined ? { split } : {}),
        ...(half !== undefined ? { half } : {}),
      }
    })
    existingCandidates = shown
      .map(({ c, problems }) => {
        const added = new Set(problems?.added.map(a => `${a.step}:${a.result}`) ?? [])
        return c.steps && added.size > 0
          ? { ...c, steps: c.steps.map((s, i) => ({ ...s, expect: s.expect.filter((_, j) => !added.has(`${i}:${j}`)) })) }
          : c
      })
      // A step that only acts joins the next one that checks something, so
      // each step has a check and none is made up.
      .map(c => (c.steps ? { ...c, steps: foldStepsIntoChecks(c.steps) } : c))
  }
  const answered = existingCandidates
    ? { candidates: existingCandidates, backgroundContext: '' } as ProposerOutput
    : fixedParts
      ? { ...(result.object as ProposerOutput), parts: undefined }
      : result.object as ProposerOutput
  const output = afterRetry && afterRetry.failing.size > 0
    ? { ...answered, candidates: answered.candidates.filter((_, i) => !afterRetry.failing.has(i)) }
    : answered

  // The discard half of the filter. The prompt asks; this
  // enforces, because a model does not reliably obey "do not produce X"
  // and a control that silently fails to hold reads as broken.
  // Not for a document of existing tests: every test it holds is kept.
  const { kept, skipped } = input.existingTests
    ? { kept: output.candidates, skipped: 0 }
    : applyIntentFilter(output.candidates, input.allowedIntents)

  // The refiner: remove what a browser test cannot run,
  // before persistence. Best-effort (a failure returns `kept` unrefined),
  // and run here so both the reference-doc and imported-issue transports get
  // refined output.
  //
  // The refiner resolves through its OWN per-agent cascade
  // (Admin → AI Models). When it has no override of its own it inherits the
  // proposer's resolved model + temperature, so this preserves the prior
  // behavior while letting an operator point the refiner at a cheaper model.
  const refinerConfig = resolveAgentConfig('refiner', { agentConfig: undefined }, input.orgAgentModels)
  // Refiner generation spend goes to its OWN sink so it
  // accounts under `'refiner'`; fall back to the proposer sink for a direct
  // caller that doesn't split.
  const refinerSink = input.refinerUsageSink ?? input.usageSink
  // A document of existing tests skips the refiner: it reshapes and drops
  // tests, and each existing test must arrive whole.
  const refineResult = input.existingTests
    ? { refined: kept, refinedSourceOrdinals: kept.map((_, i) => i), removals: [], used: false }
    : await refineCandidates({
    billing: input.billing,
    candidates: kept,
    model: refinerConfig.model,
    ...(refinerConfig.temperature !== undefined ? { temperature: refinerConfig.temperature } : {}),
    ...(input.traceId ? { traceId: input.traceId } : {}),
    ...(refinerSink ? { usageSink: refinerSink } : {}),
    ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
    // The source, so the refiner can drop a candidate it gives no basis
    // for. Images go to the proposer only; the refiner is told they
    // existed so it does not drop what they supported.
    documentText: input.extractedText,
    ...(input.userImageAttachments?.length ? { sourceHadImages: true } : {}),
  })

  // The floor under the prompt's guidance. A single action with a
  // single assertion cannot fail in an interesting way, and the prompt
  // alone does not stop it: a hard ban shipped as v7 and a document read
  // under it still produced five, each scored a perfect CQI by the judge.
  //
  // Applied HERE, to the refiner's result, rather than inside it.
  // `refineCandidates` returns every candidate unrefined from its catch
  // block, so a floor within `applyRefinerEdits` would be skipped exactly
  // when the refiner fails — which it does; it failed with an unparseable
  // response on the run that measured this. This position covers both of
  // its paths. It also puts the floor where `sourceDimension` already is,
  // so the defect exemption needs nothing threaded into the refiner.
  // Nor the one-step floor: a one-step existing test is still a test.
  const floored = input.existingTests
    ? { candidates: refineResult.refined, sourceOrdinals: refineResult.refinedSourceOrdinals, droppedCount: 0 }
    : applyTrivialFloor({
      candidates: refineResult.refined,
      sourceOrdinals: refineResult.refinedSourceOrdinals,
      ...(input.sourceDimension ? { sourceDimension: input.sourceDimension } : {}),
    })
  if (floored.droppedCount > 0) {
    // Count only. Candidate names are written from the customer's document
    // text, and this line reaches the server console.
    const msg = `[candidate-floor] dropped ${floored.droppedCount} single-step candidate(s)`
    if (input.log) input.log('info', msg)
    else console.log(msg)
  }
  // Strip page selectors the wording carries as an aside: the prompt
  // forbids them and the refiner can't remove them (`sanitizeSelectors`).
  // Here, after the refiner and the floor and before the result is built,
  // because both transports save `output.candidates` and hand that same
  // list to the grade queued after the save, so the saved text and the
  // after-refiner grade agree. It never removes a test, so the ordinals
  // the floor produced still line up.
  const cleaned = sanitizeSelectors(floored.candidates)
  // Once more on what the read returns: the refiner can cut a final check
  // and leave "The steps finish without an error" last. What fails here is
  // left out with no second retry, and its grading position with it, as
  // the floor does, so the positions stay paired.
  const lastSteps = input.existingTests ? undefined : checkProposedSteps(cleaned.candidates)
  stepCheckDropped += lastSteps?.failing.size ?? 0
  const sanitized = lastSteps && lastSteps.failing.size > 0
    ? { ...cleaned, candidates: cleaned.candidates.filter((_, i) => !lastSteps.failing.has(i)) }
    : cleaned
  const checkedSourceOrdinals = lastSteps && lastSteps.failing.size > 0
    ? floored.sourceOrdinals.filter((_, i) => !lastSteps.failing.has(i))
    : floored.sourceOrdinals
  if (stepCheckDropped > 0) {
    // Count only, like the floor: names and checks are the document's words.
    const msg = `[candidate-step-checks] dropped ${stepCheckDropped} candidate(s) that still couldn't fail after the retry`
    if (input.log) input.log('info', msg)
    else console.log(msg)
  }
  const selectorLog = selectorFindingsLog(sanitized.findings)
  if (selectorLog) {
    if (input.log) input.log('info', selectorLog)
    else console.log(selectorLog)
  }
  // A document of existing tests: each result's code, and the words of the
  // typed check that says the same.
  const settled = existingCandidates
    ? settleExistingTests(
      sanitized.candidates as ExistingTestCandidate[],
      c => (c.partIndex === undefined ? undefined : input.roundChecks?.get(c.partIndex)),
      keptAnswers,
      input.configRead === true,
    )
    : undefined
  if (settled && input.roundChecks && round) {
    // Counts only: names and words come from the customer's own code.
    const checks = settled.read.flatMap(t => t.checks)
    const msg = `[existing-tests] tests ${round.start + 1} to ${round.end}: ${askedAgain || 'asked once'}; `
      + `kept ${settled.read.length}, results with code ${checks.length}, typed ${checks.filter(c => c.check).length}; `
      + `still wrong: ${stillWrong}; may be missing checks ${settled.read.filter(t => t.checksIncomplete).length}, `
      + `signed in ${settled.read.filter(t => t.signsIn === true).length}, signed out ${settled.read.filter(t => t.signsIn === false).length}, `
      + `split in two ${settled.read.filter(t => t.split === false).length}, `
      // The team's own checks: counted on what is saved, never sent back or dropped.
      + `that couldn't fail ${checkProposedSteps(settled.candidates).failing.size}`
    if (input.log) input.log('info', msg)
    else console.log(msg)
  }
  const refined = settled?.candidates ?? sanitized.candidates
  const refinedSourceOrdinals = checkedSourceOrdinals
  const removedBeforeSave = listRemovedBeforeSave({
    keptCount: kept.length,
    afterRefiner: refineResult.refinedSourceOrdinals,
    afterOneStepRule: floored.sourceOrdinals,
    afterStepChecks: checkedSourceOrdinals,
    refinerRemovals: refineResult.removals,
  })

  // The proposal ends here. Grading used to run at this point,
  // before the candidates were saved, and it is the slowest and most
  // expensive stage while changing nothing about what gets written. So a
  // proposal now hands its inputs back and the transport queues the grade
  // for after the save. `kept` is the pre-refine set the proposer pass
  // grades and the ordinal source both passes pair on, so it travels with
  // the alignment `refineCandidates` produced.
  return {
    output: { ...output, candidates: refined },
    modelId,
    refinerModelId: refinerConfig.model,
    proposerVersion,
    ...(kept.length > 0
      ? { grading: { kept: [...(settled?.candidates ?? kept)], refinedSourceOrdinals: [...refinedSourceOrdinals], removedBeforeSave, refinerUsed: refineResult.used } }
      : {}),
    // Length, not truthiness — an empty list means no restriction, so
    // it must not report a count and claim the read was filtered.
    ...(input.allowedIntents?.length && !input.existingTests ? { skippedByKindCount: skipped } : {}),
    ...(input.existingTests ? {} : { stepCheckDroppedCount: stepCheckDropped }),
    ...(unreadableParts ? { unreadableParts } : {}),
    ...(settled && input.roundChecks ? { readExistingTests: settled.read } : {}),
  }
}

/** The reply of the titles-only parts call. */
export const DocumentPartsOutputSchema = z.object({
  parts: z.array(z.object({ title: z.string(), quote: z.string() })),
})

/** One part found in a document, with the passage it rests on. */
export interface FoundPart {
  title: string
  quote: string
}

/** The form a quote and the text are compared in: whitespace collapsed,
 * curly quote marks and dashes made plain. A model copying a passage
 * often changes nothing but these, and that is still the document's own
 * wording; anything more is a paraphrase and does not match. */
function comparable(s: string): string {
  return s
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Keep only the parts whose whole quote really is in the text, then cut
 * the saved quote to `PART_QUOTE_MAX` characters (a prefix of a passage
 * is still in the text). Checking before cutting matters: a copied start
 * followed by made-up words must not pass because the cut removed them. Blank and repeated titles are dropped. Pure, so the rule is
 * pinned without a model call. */
export function keepQuotedParts(
  parts: ReadonlyArray<{ title: string; quote: string }>,
  text: string,
): FoundPart[] {
  const haystack = comparable(text)
  const seen = new Set<string>()
  const kept: FoundPart[] = []
  for (const part of parts) {
    const key = normalizePartTitle(part.title)
    if (!key || seen.has(key)) continue
    const whole = comparable(part.quote)
    if (!whole || !haystack.includes(whole)) continue
    const quote = whole.slice(0, PART_QUOTE_MAX).trim()
    seen.add(key)
    kept.push({ title: part.title.trim(), quote })
  }
  return kept
}

/** Find a document's parts. One call that reads the whole document and
 * returns each part's title and the passage it rests on, in document
 * order. Quotes are short (at most two sentences, cut to
 * `PART_QUOTE_MAX`), so the reply stays small for a long document; the
 * tests are then written in rounds over the saved parts. A part whose
 * quote is not in the text is dropped (`keepQuotedParts`), so every
 * saved part's passage exists in the document. Throws on a failed call,
 * like `proposeCandidates`. */
export async function proposeDocumentParts(input: {
  billing: CallBilling
  filename: string
  extractedText: string
  traceId?: string
  orgAgentModels?: IAgentModelDefaults
  usageSink?: LlmUsageSink
  log?: (level: 'info' | 'warn' | 'error' | 'debug', msg: string) => void
  abortSignal?: AbortSignal
}): Promise<FoundPart[]> {
  const resolved = resolveAgentConfig('proposer', { agentConfig: undefined }, input.orgAgentModels)
  const composed = await buildProposerPartsPrompt()
  const result = await callLlm({
    billing: input.billing,
    model: resolved.model,
    ...(input.log ? { log: (message: string) => input.log!('info', message) } : {}),
    systemPrompt: composed.body,
    userPrompt: [`# Reference document: ${input.filename}`, '', quoteOutsideText(`reference document: ${input.filename}`, input.extractedText)].join('\n'),
    schema: DocumentPartsOutputSchema,
    agent: 'agent:candidate-proposer:parts',
    traceId: input.traceId,
    ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
    ...(input.usageSink ? { usageSink: input.usageSink } : {}),
    ...(resolved.temperature !== undefined ? { temperature: resolved.temperature } : {}),
  })
  const found = keepQuotedParts((result.object as z.infer<typeof DocumentPartsOutputSchema>).parts, input.extractedText)
  const offered = (result.object as z.infer<typeof DocumentPartsOutputSchema>).parts.length
  if (found.length < offered && input.log) {
    // A count only: titles are written from the customer's document.
    input.log('info', `[candidate-proposer] dropped ${offered - found.length} part(s) whose quote is not in the document`)
  }
  return found
}

/** Drop candidates whose kind the application does not allow.
 *
 * A candidate with NO stated kind is KEPT. `intent` is optional in the
 * schema — the system prompt tells the model to omit it when uncertain —
 * so discarding unstated ones would empty the results whenever the model
 * stayed quiet, turning a narrowing filter into a blanket refusal. The
 * user prompt asks for the kind explicitly while a restriction is in
 * force, which is what keeps this leak rare rather than routine.
 *
 * No filter, or one naming every kind, keeps everything and reports zero
 * — same shape, no special case at the call site.
 *
 * Exported for unit tests: this is the half of the feature that actually
 * holds, so it is worth pinning directly rather than through a mocked
 * LLM round trip. */
export function applyIntentFilter(
  candidates: ProposerOutput['candidates'],
  allowedIntents: readonly string[] | undefined,
): { kept: ProposerOutput['candidates']; skipped: number } {
  if (!allowedIntents || allowedIntents.length === 0) {
    return { kept: candidates, skipped: 0 }
  }
  if (allowedIntents.length >= TEST_INTENTS.length) {
    return { kept: candidates, skipped: 0 }
  }
  const allowed = new Set(allowedIntents)
  const kept = candidates.filter(c => c.intent === undefined || allowed.has(c.intent))
  return { kept, skipped: candidates.length - kept.length }
}
