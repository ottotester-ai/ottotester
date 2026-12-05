/**
 * The rule a proposed test's steps follow: every step carries at least one
 * check. The update route refuses a step without one, and the edit dialog
 * drops it on save, so any path that makes steps from a test's own actions
 * shapes them here first: "Add as a suggestion" on a test, and the proposer
 * reading a team's existing tests.
 *
 * In the domain module, beside the entity whose rule it is. It used to
 * live inside a route, where the proposer, in `application/`, couldn't
 * reach it, and a second copy would drift from the first. Pure.
 */
import type { CandidateStepExpect } from '@server/db/models/CandidateTest.js'

/** The one check a step gets when nothing after its actions checks them.
 * It is what Playwright checks for any action: a click or fill that
 * can't be done fails the test. */
export const STEPS_FINISH_CHECK = 'The steps finish without an error'

/** A proposed test's check as a plan check reads it: its words, trimmed, as
 * free text. The one conversion: `keptTestOfProposed` uses it where the
 * team's code gives no typed check, and the proposer's step checks read
 * every check through it. */
export function planCheckOfProposed(e: Pick<CandidateStepExpect, 'description'>): { kind: 'freeform'; text: string } {
  return { kind: 'freeform', text: e.description.trim() }
}

/**
 * Shape steps so each one carries a check, keeping every action and check
 * in its order and adding nothing but `STEPS_FINISH_CHECK`:
 *
 * - An action with no check joins the next step that checks something
 *   ("A, then B"), before that step's checks.
 * - Actions after the last check become a final step of their own, whose
 *   check is `STEPS_FINISH_CHECK`. Joining them to the last step instead
 *   would move them ahead of its check. A test with no checks at all is
 *   that one step.
 * - A step with nothing to do and nothing to check is dropped, and so is
 *   a check with no words.
 * - What else a check carries stays with it.
 */
export function foldStepsIntoChecks<E extends CandidateStepExpect>(
  steps: ReadonlyArray<{ perform?: string; expect: readonly E[] }>,
): Array<{ perform?: string; expect: Array<E | CandidateStepExpect> }> {
  // Read as one sentence: "Scroll to the bottom, then click Save." Each
  // joined action loses its own end mark, and each one after the first
  // starts in lower case, unless its first word is in capitals ("OK").
  const join = (parts: string[]) => parts
    .map((part, i) => {
      const ended = i < parts.length - 1 ? part.replace(/[.,;:!]+$/, '') : part
      return i > 0 && /^[A-Z][a-z]/.test(ended) ? ended[0]!.toLowerCase() + ended.slice(1) : ended
    })
    .join(', then ')
  const out: Array<{ perform?: string; expect: Array<E | CandidateStepExpect> }> = []
  let pending: string[] = []
  for (const step of steps) {
    const perform = step.perform?.trim() || undefined
    const expect = step.expect
      .map(e => ({ ...e, description: e.description.trim() }))
      .filter(e => e.description.length > 0)
    if (expect.length === 0) {
      if (perform) pending.push(perform)
      continue
    }
    const performs = perform ? [...pending, perform] : pending
    pending = []
    out.push(performs.length > 0 ? { perform: join(performs), expect } : { expect })
  }
  if (pending.length > 0) {
    out.push({ perform: join(pending), expect: [{ kind: 'freeform', description: STEPS_FINISH_CHECK }] })
  }
  return out
}
