/**
 * Whether a check expects the opposite outcome of what its source says, on
 * a fixed list of clear cases: a search's results shown, against an
 * empty-results message.
 *
 * The planner's `done` asks it of a plan step's checks against the proposed
 * test the step came from, and the generator's contract check asks it of a
 * script's check against its plan step. One predicate, so the two judge
 * the same words. Anything outside the two lists is left unjudged: a phrase
 * joins a list only by an edit here, never by a model's judgment.
 *
 * Here, beside the other plan step checks, because it reads only words that
 * have already been read. Pure.
 */

/** The outcome a sentence states, when it states one of the two. */
export type StatedOutcome = 'empty' | 'shown'

/** An empty-results message, matched case-blind on whole words. */
export const EMPTY_RESULTS_PHRASES: readonly string[] = [
  'no records found',
  'no results found',
  'no results',
  'no matches',
  'no matching',
  'nothing found',
  'no data',
  'no items',
  'no entries',
  '0 results',
]

const EMPTY = new RegExp(`(?:^|[^a-z0-9])(?:${EMPTY_RESULTS_PHRASES.map(p => p.replace(/\s+/g, '\\s+')).join('|')})(?:$|[^a-z0-9])`, 'i')

/** Nouns that name a search's results. An explicit set: any other plural
 * stays unjudged, because "Errors are shown" or "The filter options are
 * shown" can stand beside an empty search. Each is a regex fragment, read
 * on whole words. */
export const RESULT_NOUNS: readonly string[] = [
  'results?',
  'records?',
  'rows?',
  'items?',
  'matches',
  'entries',
  'list',
  'employees',
]

/** Results that show: a noun for them, then a verb that says they are there. */
const SHOWN = new RegExp(`\\b(?:${RESULT_NOUNS.join('|')})\\b[^.!?]*?\\b(?:show|shows|shown|appear|appears|displayed|listed|returned)\\b`, 'i')

/** Words in a sentence that turn "results show" around. */
const NEGATION = /\b(?:no|not|none|zero|0|never|isn't|aren't|doesn't|don't)\b|n't\b/i

/** Words after an empty-results message that say it is not there: "No
 * Records Found is not visible", as `renderAssertion` writes a negated
 * check. Such a mention is left unjudged. */
const ABSENT = /\b(?:is\s+not|isn't|are\s+not|aren't|is\s+hidden|are\s+hidden|does\s+not|doesn't|do\s+not|don't|no\s+longer|disappears?|goes\s+away|hidden)\b/i

/** Words before an empty-results message that say it is not there:
 * "doesn't show No Records Found". */
const ABSENT_BEFORE = /\b(?:not|never|no\s+longer|without)\b[^.!?]*$|n't\b[^.!?]*$/i

/** One sentence's stated outcome, or undefined: neither list, both, or a
 * negated mention. A sentence that states both, "the results show, or No
 * Records Found when none match", is left unjudged too. */
export function outcomeOfSentence(sentence: string): StatedOutcome | undefined {
  const empty = EMPTY.exec(sentence)
  // What is left once the message is taken out, so its own "no" doesn't
  // read as turning "results show" around.
  const rest = empty ? sentence.slice(0, empty.index) + ' ' + sentence.slice(empty.index + empty[0].length) : sentence
  if (empty) {
    const absent = ABSENT.test(sentence.slice(empty.index + empty[0].length)) || ABSENT_BEFORE.test(sentence.slice(0, empty.index))
    // Any "results show" beside the message, turned around or not, makes it
    // a sentence about both.
    if (absent || SHOWN.test(rest)) return undefined
    return 'empty'
  }
  return SHOWN.test(rest) && !NEGATION.test(rest) ? 'shown' : undefined
}

/** Some words split into sentences: after `.`, `!`, `?` or `;`, and at line
 * breaks. The one split the plan checks read free text by, so this and the
 * typed-check finder (`findWeakRequestChecks`) cut text the same way. */
export function sentencesOf(text: string): string[] {
  return text.split(/(?<=[.!?;])\s+|\n+/).filter(s => s.trim() !== '')
}

/** Every outcome some words state, sentence by sentence. */
export function outcomesOf(words: readonly string[]): Set<StatedOutcome> {
  const out = new Set<StatedOutcome>()
  for (const text of words) {
    for (const sentence of sentencesOf(text)) {
      const o = outcomeOfSentence(sentence)
      if (o) out.add(o)
    }
  }
  return out
}

/**
 * Whether `check` expects the opposite of what `source` says. Opposite only
 * when the source states exactly one of the two outcomes and the check
 * states the other. A source that says both, or neither, is never opposite.
 */
export function oppositeOutcome(source: readonly string[], check: StatedOutcome | undefined): boolean {
  if (check === undefined) return false
  const said = outcomesOf(source)
  return said.size === 1 && !said.has(check)
}
