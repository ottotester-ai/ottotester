/**
 * Candidate-quality auditor stage — the judge behind the Candidate
 * Quality Index (CQI).
 *
 * Grades a set of candidates (one proposal pass — raw proposer output OR
 * refined output) on two dimensions via the shared `runJudge`, computes the
 * 0–100 CQI server-side, and RETURNS the scores. It does NOT persist them:
 * the caller (the proposer transport) knows each candidate's persisted id
 * only after its upsert, so it maps ordinal → `candidateTestId` and writes
 * the rows itself (via `persistCandidateScores`). This "compute here,
 * persist there" split keeps the LLM call in one place and the id-linking
 * in the one place that has the ids, with a single Mongo write.
 *
 * Best-effort, like every auditor stage: a judge failure returns `[]` and
 * the proposal proceeds unscored. Gated on `AUDITOR_ENABLED` — the CQI
 * scorer is the auditor grading proposal-time output, so the same switch
 * that governs in-run auditing governs it.
 *
 * File named `proposer.ts` to mirror the graded agent (like `generator.ts`
 * grades the generator); the rubric it runs grades BOTH the proposer and
 * the refiner pass, so its prompt chunk is `auditor.candidate.system`.
 */
import { z } from 'zod'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'
import type { CallBilling } from '@server/infrastructure/llm/index.js'
import { AUDIT_SCORE_SCHEMA, isReadableScore } from '../schemas.js'
import { runJudge } from '../judge.js'
import { fetchAuditorPrompt } from '../promptFallback.js'
import { parseAuditorEnabled } from '../config.js'
import {
  buildCandidateJudgeSystemPrompt,
  buildCandidateJudgeUserPrompt,
  DEFAULT_AUDITOR_CANDIDATE_SYSTEM_PROMPT,
  type CandidateJudgeItem,
} from './proposer.prompt.js'
import type { CandidateScorePass } from '@server/db/biModels/CandidateScore.js'

/** Per-candidate audit record. The judge echoes the `ordinal` it was given
 * so scores map back to candidates without name matching. Evidence is
 * written before the scores (the evidence-first discipline every stage
 * uses). The composite CQI is NOT in this schema — it is computed
 * server-side from the two leaves. */
export const candidateAuditItemSchema = z.object({
  ordinal: z.number().int().min(0),
  evidence: z.object({
    requestSummary: z.string(),
    fidelityEvidence: z.string(),
    testabilityEvidence: z.string(),
  }),
  requirementsFidelity: AUDIT_SCORE_SCHEMA,
  testability: AUDIT_SCORE_SCHEMA,
})

export const candidateAuditSchema = z.object({
  candidates: z.array(candidateAuditItemSchema),
})

export type CandidateAuditItem = z.infer<typeof candidateAuditItemSchema>
export type CandidateAuditResult = z.infer<typeof candidateAuditSchema>

/** CQI weight table — validation (60%) + verification (40%). Integer
 * percentages so `computeCqi` does integer math end-to-end (no float drift
 * across runtimes). Exported so the test asserts the constants directly. */
export const CQI_WEIGHTS = {
  requirementsFidelity: 60,
  testability: 40,
} as const

/** Rubric-schema version stamped on every CandidateScore row. Bump when
 * the dimension set, ranges, or composite formula changes. */
export const CANDIDATE_AUDIT_SCHEMA_VERSION = 1

/** Compute the Candidate Quality Index from a per-candidate result.
 * Weighted sum of the two leaves, integer math throughout: weights are
 * integer percentages, inputs are integers 0–4, so the numerator is an
 * integer in [0, 400] and dividing by 4 (the per-leaf max) lands the result
 * in [0, 100] exactly before rounding. No floating-point drift. */
export function computeCqi(item: { requirementsFidelity: number; testability: number }): number {
  const numerator =
    CQI_WEIGHTS.requirementsFidelity * item.requirementsFidelity +
    CQI_WEIGHTS.testability * item.testability
  return Math.round(numerator / 4)
}

/** A scored candidate the caller persists. Carries only what the judge
 * produced (dimensions + evidence + composite) keyed by ordinal; the caller
 * attaches identity (name, intent, model, scope) from its own data.
 *
 * Either graded, with both scores and the CQI, or `notGraded`, with neither:
 * the judge replied but its two scores were not both readable. A not-graded
 * score keeps the judge's evidence, because the notes are often fine when the
 * numbers are not, and the report shows them. */
export type CandidatePassScore =
  | {
      ordinal: number
      requirementsFidelity: number
      testability: number
      cqi: number
      notGraded?: undefined
      evidence: CandidatePassEvidence
    }
  | {
      ordinal: number
      notGraded: true
      evidence: CandidatePassEvidence
    }

export interface CandidatePassEvidence {
  requestSummary: string
  fidelityEvidence: string
  testabilityEvidence: string
}

/** The kind of unreadable value, for the warning. Never the value itself: a
 * judge's answer can quote customer documents. */
function unreadableKind(value: unknown): string {
  if (value === undefined) return 'missing'
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'list'
  if (typeof value === 'string') return 'text'
  if (typeof value === 'boolean') return 'true/false'
  if (typeof value === 'number') return Number.isInteger(value) ? 'out of range' : 'not a whole number'
  return 'group'
}

/** The judge's notes, each coerced to text. The notes sit below the answer's
 * top level, so the shared judge passes a malformed one through. */
function readEvidence(evidence: unknown): CandidatePassEvidence {
  const e = (evidence !== null && typeof evidence === 'object' ? evidence : {}) as Record<string, unknown>
  const text = (v: unknown): string => (typeof v === 'string' ? v : '')
  return {
    requestSummary: text(e.requestSummary),
    fidelityEvidence: text(e.fidelityEvidence),
    testabilityEvidence: text(e.testabilityEvidence),
  }
}

export interface AuditCandidatesInput {
  /** The candidates in this pass, each carrying its ordinal (index within
   * the proposal's pre-refine set). */
  candidates: readonly CandidateJudgeItem[]
  /** Which pass — used only for the telemetry label so proposer-pass and
   * refiner-pass judge calls are distinguishable in Phoenix. */
  pass: CandidateScorePass
  /** Source-document context for the fidelity judgment. */
  filename: string
  extractedText: string
  /** The most characters of the source the judge is shown. One number for
   * both passes of a proposal, so their grades rest on the same text. */
  sourceMaxChars: number
  /** Trace id (the proposal id) — used as the judge's `runId` for Phoenix
   * correlation. */
  traceId: string
  /** Who pays for the scorer's calls: the proposal's organization. */
  billing: CallBilling
  /** The auditor's resolved model + temperature (from the caller's
   * `resolveAgentConfig('auditor', …)`). */
  model: string
  temperature: number
  /** Usage sink for the scorer's LLM spend — the caller's scorer
   * `TokenTracker`, accounted under the `'auditor'` source. Omitted → the
   * call is still traced, just not accounted. */
  usageSink?: LlmUsageSink
  log?: (level: 'info' | 'warn' | 'error' | 'debug', msg: string, details?: string) => void
}

/** One graded pass: the scores, and the version of the judge prompt that
 * produced them. The version is absent when no prompt was used (nothing to
 * grade, or the auditor is off). Returned with the scores because a score
 * means nothing apart from the rubric that gave it, and the telemetry
 * record has to say which one that was. */
export interface CandidatePassAudit {
  scores: CandidatePassScore[]
  promptVersion?: number
}

function fetchCandidateJudgePrompt(log: AuditCandidatesInput['log']) {
  return fetchAuditorPrompt(
    buildCandidateJudgeSystemPrompt,
    'auditor.candidate.system',
    DEFAULT_AUDITOR_CANDIDATE_SYSTEM_PROMPT,
    'candidate',
    log,
  )
}

/**
 * How long everything a pass sends is, apart from the source's text: the
 * system prompt, the file's name and the tests. Built by the same functions
 * as the call, so it can't fall behind what they send.
 */
export async function candidateJudgePromptLength(
  input: Pick<AuditCandidatesInput, 'filename' | 'candidates' | 'log'>,
): Promise<number> {
  const prompt = await fetchCandidateJudgePrompt(input.log)
  const { filename, candidates } = input
  return prompt.body.length + buildCandidateJudgeUserPrompt({ filename, candidates, extractedText: '', sourceMaxChars: 0 }).length
}

/**
 * Score one proposal pass. Returns one `CandidatePassScore` per candidate
 * the judge answered for with a valid, known ordinal, graded or not graded.
 * No scores on empty input, when `AUDITOR_ENABLED=false`, or on judge
 * failure (best-effort).
 */
export async function auditCandidates(input: AuditCandidatesInput): Promise<CandidatePassAudit> {
  const log = input.log
  if (!parseAuditorEnabled(process.env.AUDITOR_ENABLED)) return { scores: [] }
  if (input.candidates.length === 0) return { scores: [] }

  const validOrdinals = new Set(input.candidates.map(c => c.ordinal))

  const prompt = await fetchCandidateJudgePrompt(log)

  const result = await runJudge<CandidateAuditResult>(
    {
      systemPrompt: prompt.body,
      userPrompt: buildCandidateJudgeUserPrompt({
        filename: input.filename,
        extractedText: input.extractedText,
        sourceMaxChars: input.sourceMaxChars,
        candidates: input.candidates,
      }),
      schema: candidateAuditSchema,
      // `agent:auditor:candidate-<pass>` — one label per pass so proposer-
      // and refiner-pass scoring are separable in Phoenix.
      billing: input.billing,
      ctx: { runId: input.traceId, kind: `candidate-${input.pass}` },
      model: input.model,
      temperature: input.temperature,
      ...(input.usageSink ? { usageSink: input.usageSink } : {}),
    },
    log,
  )
  if (!result) return { scores: [], promptVersion: prompt.version }

  // One score per ordinal, in first-seen order. When the judge lists a
  // candidate twice, the first readable entry wins; when none is readable,
  // the first entry is kept with its evidence.
  const byOrdinal = new Map<number, CandidatePassScore>()
  for (const item of result.candidates) {
    if (!validOrdinals.has(item.ordinal)) {
      log?.('warn', `[auditor:candidate] judge returned unknown ordinal ${item.ordinal} — skipped`)
      continue
    }
    const score = toPassScore(item)
    const earlier = byOrdinal.get(item.ordinal)
    if (earlier) {
      const replace = earlier.notGraded && !score.notGraded
      const outcome = replace
        ? 'this readable entry replaces an unreadable earlier one'
        : earlier.notGraded
          ? 'no readable entry so far; first entry kept'
          : 'first readable entry kept'
      log?.('warn', `[auditor:candidate] judge returned duplicate ordinal ${item.ordinal} — ${outcome}`)
      if (replace) byOrdinal.set(item.ordinal, score)
      continue
    }
    byOrdinal.set(item.ordinal, score)
  }

  const names = new Map(input.candidates.map(c => [c.ordinal, c.name]))
  const scores = [...byOrdinal.values()]
  for (const s of scores) {
    if (!s.notGraded) continue
    const item = result.candidates.find(c => c.ordinal === s.ordinal)
    log?.(
      'warn',
      `[auditor:candidate] candidate #${s.ordinal} "${names.get(s.ordinal) ?? ''}" not graded on the ${input.pass} pass: ` +
        `requirementsFidelity ${scoreState(item?.requirementsFidelity)}, testability ${scoreState(item?.testability)}`,
    )
  }
  return { scores, promptVersion: prompt.version }
}

/** Graded when both scores are readable, otherwise not graded. Either way
 * the judge's evidence is kept. */
function toPassScore(item: CandidateAuditItem): CandidatePassScore {
  const evidence = readEvidence(item.evidence)
  const rf: unknown = item.requirementsFidelity
  const ts: unknown = item.testability
  if (isReadableScore(rf) && isReadableScore(ts)) {
    return {
      ordinal: item.ordinal,
      requirementsFidelity: rf,
      testability: ts,
      cqi: computeCqi({ requirementsFidelity: rf, testability: ts }),
      evidence,
    }
  }
  return { ordinal: item.ordinal, notGraded: true, evidence }
}

function scoreState(value: unknown): string {
  return isReadableScore(value) ? 'readable' : unreadableKind(value)
}
