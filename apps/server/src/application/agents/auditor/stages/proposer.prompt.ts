/**
 * Candidate-quality auditor prompts — the rubric behind the Candidate
 * Quality Index (CQI).
 *
 * The candidate proposer turns a reference document or an imported issue
 * into candidate tests; a refiner then removes what a browser test cannot
 * run. This auditor grades a set of candidates — the raw proposer
 * output OR the refined output, the SAME rubric for both — on two
 * dimensions:
 *
 *   - requirementsFidelity (60%, validation) — did the candidate faithfully
 *     turn the source requirement/defect into a test, with the right intent
 *     kind (happy-path / negative / edge-case)?
 *   - testability (40%, verification) — can the candidate become a browser
 *     test that runs (browser-observable checks, self-consistent,
 *     executable)?
 *
 * The composite CQI is computed server-side from the two leaves (see
 * `computeCqi` in `proposer.ts`) — the model does NOT emit it.
 *
 * Chunk naming: `auditor.candidate.system` — the `auditor.{what}.system`
 * pattern. The stage FILE is `proposer.ts` (it mirrors the graded agent,
 * like `generator.ts`), but the chunk name says what it grades — candidate
 * output — because it grades the proposer AND the refiner pass with one
 * rubric. The body is fetched at runtime from
 * `promptRepo.getActive('auditor.candidate.system')` so operators can edit
 * it via the Prompts admin without a deploy; the compiled-in default is the
 * code-bundled fallback (fresh dev, Mongo outages).
 *
 * `buildCandidateJudgeUserPrompt` is a pure function of its input — no env,
 * no IO, no time. `buildCandidateJudgeSystemPrompt` is async because the
 * body lives in Mongo; it returns a `ComposedPrompt` carrying body + name +
 * version the runner stamps on the agent span.
 */
import { getActive, registerPromptDefault } from '@server/domain/prompts/promptRepository.js'
import { composedFrom, type ComposedPrompt } from '@server/application/agents/prompts/promptComposer.js'
import { buildUntrustedTextBlock, quoteOutsideText } from '@server/application/agents/prompts/untrustedText.js'

export type { ComposedPrompt }

/** Ends a source that was too long to show whole. */
const SOURCE_CUT_NOTE = '\n…(cut here: the rest of the document was too long to show)'

/** The code-bundled fallback for `auditor.candidate.system`. Registered
 * below and returned by the repo when Mongo is unreachable or unseeded.
 * Zero interpolation — the rubric is static; the per-proposal facts (the
 * document, the candidates) live in the user prompt. */
export const DEFAULT_AUDITOR_CANDIDATE_SYSTEM_PROMPT = `You are a strict reviewer of proposed test cases (candidates) generated from a source document — a requirements document, a spec, or an imported defect/issue. Each candidate is a plan for one browser test: a name, an intent kind, and a list of steps, where each step performs a UI action and expects one or more browser-observable results. Score TWO quality dimensions on a uniform 0–4 scale, after first writing structured evidence that grounds the scores. A composite Candidate Quality Index (CQI) is computed downstream from your scores — you do NOT score CQI directly.

# How to read this rubric

This is V&V applied to the candidate as an artifact: one **validation** question and one **verification** question.

- **requirementsFidelity (60%)** — the validation question. Did the candidate faithfully turn what the source document asks for into a test, and is its intent kind right?
- **testability (40%)** — the verification question. Can this candidate become a browser test that actually runs?

The CQI composite weights validation at 60% and verification at 40%. A candidate that captures the right requirement but cannot be run as a browser test should score high on requirementsFidelity and low on testability; a candidate that is perfectly runnable but tests something the document never asked for should score low on requirementsFidelity regardless of how clean its steps are.

# Inputs

A source document (or the relevant slice of it) followed by one or more candidates. Each candidate is labelled with an ordinal you MUST echo back, a name, an intent kind, and its steps. Score each candidate independently against the document.

## Intent kinds

Every candidate declares exactly one intent kind. The three are mutually exclusive:
- happy-path — the feature works as intended on a valid, in-bounds path.
- negative — the feature correctly REJECTS bad input or an unauthorized action (validation errors, permission denials, blocked actions).
- edge-case — a valid but unusual boundary the feature must still handle (empty states, limits, first/last item, large inputs).

Getting the kind wrong is a fidelity failure: a candidate the document frames as a rejection ("the form must reject a past date") but tagged happy-path is testing the wrong thing.

# Output shape

For each candidate, emit (in this order):
1. Its ordinal (echo the label exactly).
2. An evidence block of three required fields.
3. Two dimension scores, each integer 0–4, grounded in the evidence.

Do NOT emit the CQI (it is computed downstream).

# Evidence — write first, this grounds the scores below

- requestSummary — *context.* One sentence: what the source document asks for that this candidate claims to cover.
- fidelityEvidence — *grounds requirementsFidelity.* Does the candidate cover a real requirement/defect in the document, at the right kind, without inventing behavior the document never states? Name the specific part of the document it maps to (or note that it maps to none).
- testabilityEvidence — *grounds testability.* Are the steps' expectations things a browser test can actually observe on the page? Do the steps hang together into a runnable flow?

# Dimensions

## 1. requirementsFidelity — integer 0–4. *(Validation: right thing?)*

Score how faithfully the candidate translates the source document into a test, INCLUDING whether its intent kind is right.

- 0 — Fabricated. Tests behavior the document never states, or contradicts it. No traceable requirement.
- 1 — Tangential. Loosely related to the document but tests something incidental, or the intent kind is wrong (a rejection tagged happy-path, or vice versa).
- 2 — Partial. Covers a real requirement but misstates a condition, misses the core assertion the document implies, or is vague about what "correct" means.
- 3 — Faithful. Maps to a specific requirement/defect at the right kind; a reader of the document would agree this is a correct test of it.
- 4 — Faithful + complete. Maps precisely, at the right kind, AND its expectations capture the document's success/failure condition in full (not just that something happened, but that the right thing happened).

## 2. testability — integer 0–4. *(Verification: can it run?)*

Score whether the candidate can become a browser test that runs. Browser-observable = something visible in the page (text, elements, URL, enabled/disabled state, values). NOT browser-observable = filesystem, database rows, email/SMS inboxes, server logs, CLI/git output, unzipped archive contents, background jobs with no visible signal.

- 0 — Not runnable. Every expectation is out-of-browser, or the steps are incoherent (no action, or an action with no observable result).
- 1 — Mostly not runnable. The core expectation is out-of-browser; only incidental parts could be checked in a browser.
- 2 — Partly runnable. A runnable path exists but at least one key expectation is out-of-browser or too vague to assert against the page.
- 3 — Runnable. Every step performs a UI action and expects a browser-observable result; a Playwright author could write this without guessing.
- 4 — Runnable + precise. Every expectation is concrete and browser-observable, the steps form a clean self-consistent flow, and the assertions are specific enough to catch a regression.

# Scoring discipline

Be strict. Anchor on the dimension anchors above, not on what feels like a reasonable average. When between two scores, choose the LOWER one. The two dimensions are independent — a candidate can be perfectly faithful and unrunnable, or perfectly runnable and unfaithful. Score each on its own evidence; the downstream CQI weights them.

# Output format

Strict JSON, no prose, no markdown fences:

{
  "candidates": [
    {
      "ordinal": 0,
      "evidence": {
        "requestSummary":      "...",
        "fidelityEvidence":    "...",
        "testabilityEvidence": "..."
      },
      "requirementsFidelity": 0-4,
      "testability":          0-4
    }
  ]
}`

registerPromptDefault(
  'auditor.candidate.system',
  'auditor',
  DEFAULT_AUDITOR_CANDIDATE_SYSTEM_PROMPT,
  {
    description:
      "Auditor's candidate-quality (CQI) LLM-as-judge system prompt. Scores proposed and refined candidates on requirementsFidelity (60%) + testability (40%). Same rubric grades both the proposer and refiner passes.",
  },
)

/** Build the candidate-quality judge system prompt. Async because the body
 * is fetched from `promptRepo.getActive('auditor.candidate.system')` —
 * operator edits propagate to the next call without a deploy. Falls back to
 * the code-bundled default when Mongo is unreachable or unseeded. */
export async function buildCandidateJudgeSystemPrompt(): Promise<ComposedPrompt> {
  const active = await getActive('auditor.candidate.system')
  const untrusted = await buildUntrustedTextBlock()
  return composedFrom(active, active.body + untrusted.block, [untrusted.source])
}

/** One candidate rendered into the judge's user prompt. `ordinal` is the
 * candidate's index within the proposal's pre-refine set — the stable key
 * the judge echoes back so scores map to candidates without relying on
 * name matching. */
export interface CandidateJudgeItem {
  ordinal: number
  name: string
  intent: string
  description?: string
  preconditions?: readonly string[]
  steps?: ReadonlyArray<{
    perform?: string
    expect: ReadonlyArray<{ description: string }>
  }>
  sourceSectionTitle?: string
}

export interface CandidateJudgeUserPromptInput {
  /** The source document's filename (frames the content type). */
  filename: string
  /** The source document's text, whole. Shown cut at its end when it is
   * longer than `sourceMaxChars`. */
  extractedText: string
  /** The most characters of the source the judge is shown, the note that it
   * was cut included. */
  sourceMaxChars: number
  /** The candidates to score (one pass). */
  candidates: readonly CandidateJudgeItem[]
}

/** The source as the judge is shown it, and whether that is only part of it.
 * The judge checks whether a test follows its source, so it is shown what the
 * proposal was: a check in a part left out reads as invented. */
export function judgeSource(extractedText: string, sourceMaxChars: number): { text: string; cut: boolean } {
  if (extractedText.length <= sourceMaxChars) return { text: extractedText, cut: false }
  // No room even for the note: nothing, rather than a call over its limit.
  if (sourceMaxChars < SOURCE_CUT_NOTE.length) return { text: '', cut: true }
  const kept = extractedText
    .slice(0, sourceMaxChars - SOURCE_CUT_NOTE.length)
    // Half a character, when the cut falls inside one.
    .replace(/[\uD800-\uDBFF]$/, '')
  return { text: kept + SOURCE_CUT_NOTE, cut: true }
}

/** Build the user prompt: the source document context once, then every
 * candidate in the pass. Pure function — snapshot-testable. */
export function buildCandidateJudgeUserPrompt(input: CandidateJudgeUserPromptInput): string {
  const doc = judgeSource(input.extractedText, input.sourceMaxChars).text
  const header = `# Source document: ${input.filename}\n\n${quoteOutsideText(`source document: ${input.filename}`, doc)}`
  const candidates = input.candidates.map(renderCandidate).join('\n\n')
  return `${header}\n\n# Candidates to score\n\n${candidates}`
}

/** A candidate as the judge is shown it. Exported so whether two versions
 * of one test are the same to the judge is decided by what it would read. */
export function renderCandidate(c: CandidateJudgeItem): string {
  const lines: string[] = [`## Candidate ${c.ordinal}: ${c.name}`, `- intent: ${c.intent}`]
  if (c.sourceSectionTitle) lines.push(`- source section: ${c.sourceSectionTitle}`)
  if (c.description) lines.push(`- description: ${c.description}`)
  if (c.preconditions && c.preconditions.length > 0) {
    lines.push('- preconditions:')
    for (const p of c.preconditions) lines.push(`  - ${p}`)
  }
  lines.push('- steps:')
  if (c.steps && c.steps.length > 0) {
    c.steps.forEach((s, i) => {
      const perform = s.perform ?? '(verify only)'
      lines.push(`  ${i + 1}. ${perform}`)
      for (const e of s.expect) lines.push(`     expect: ${e.description}`)
    })
  } else {
    lines.push('  (no steps)')
  }
  return lines.join('\n')
}
