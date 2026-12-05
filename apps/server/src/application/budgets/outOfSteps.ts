/**
 * The sentence a run gives when an agent used every step it had.
 *
 * The planner, the generator and the healer each stop when they run out of
 * steps, and each said so in its own words: the planner with its step
 * breakdown, the generator with the field to raise, and the healer with
 * the runner's bare stop word, `max_iterations`, which tells a tester
 * nothing. One helper, so all three say what ran out, how many steps it
 * had, and which field on the Run budgets page raises the limit.
 *
 * Here, in the budgets module, because the limits it names are resolved
 * here; the field names come from the shared package the page reads, so a
 * renamed field moves the sentence with it.
 */
import { RUN_BUDGETS_PAGE_NAME } from '@ottotester/shared-types'

export interface OutOfStepsWords {
  /** The agent, as the sentence names it: "planner", "generator", "healer". */
  agent: string
  /** How many steps it had. */
  steps: number
  /** What it hadn't done yet, after "before it": "wrote the test". */
  before: string
  /** The Run budgets field that raises the limit. */
  label: string
  /** More on how the steps were worked out, as a sentence. */
  detail?: string
  /** Something else the tester can do instead of raising the limit, in
   * words that start a sentence: "Ask for fewer tests". */
  alternative?: string
  /** False when whoever reads it can't change budgets: the sentence then
   * names no field, since advice to open a page nobody can find is worse
   * than none, and gives `alternative` alone. Defaults to true. */
  canChangeBudgets?: boolean
}

/** "The generator used all 50 of its steps before it wrote the test. An
 * owner or admin can raise "…" under Settings, Run budgets." */
export function outOfStepsSentence(w: OutOfStepsWords): string {
  const ran = `The ${w.agent} used all ${w.steps} of its steps before it ${w.before}.`
  const raise = `"${w.label}" under Settings, ${RUN_BUDGETS_PAGE_NAME}.`
  const advice = w.canChangeBudgets === false
    ? (w.alternative ? `${w.alternative}.` : '')
    : w.alternative
      ? `${w.alternative}, or have an owner or admin raise ${raise}`
      : `An owner or admin can raise ${raise}`
  return [ran, w.detail, advice].filter(Boolean).join(' ')
}
