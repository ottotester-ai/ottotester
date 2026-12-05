/**
 * Which tests a test needs to run first, and which tests need it (ADR 0041).
 *
 * The tests list and the test page both show these links, so both read
 * them from here and count the same way. The links are the `dependencies`
 * ids the planner saves. Both sides follow one rule: a link counts only when
 * the test it points at sets up data, one with a label. A sign-in step is
 * the one exception, and only on its own side: it still lists the tests
 * that need it, but they don't list it as a need, since every signed-in
 * test has one and the Auth line already names it.
 *
 * Built once for the whole list, so the sidebar doesn't scan every test
 * for every row.
 */
import type { PlanTestCase } from '@/types'

export interface PrerequisiteLinks {
  /** Tests this one needs that set up data, in the order of its links. */
  needs: PlanTestCase[]
  /** Links that point at no test in the list: the test was deleted. */
  missing: string[]
  /** The tests that link to this one, in list order: filled for a test with
   * a label, or a sign-in step. The pills and chips show it only for a test
   * with a label. A sign-in step shows it in Details alone, since nearly
   * every test would count. */
  neededBy: PlanTestCase[]
}

const NONE: PrerequisiteLinks = { needs: [], missing: [], neededBy: [] }

export function buildPrerequisiteLinks(cases: PlanTestCase[]): (id: string) => PrerequisiteLinks {
  const byId = new Map(cases.map((c) => [c.id, c]))
  const links = new Map<string, PrerequisiteLinks>()
  const entry = (id: string) => {
    let e = links.get(id)
    if (!e) {
      e = { needs: [], missing: [], neededBy: [] }
      links.set(id, e)
    }
    return e
  }
  for (const c of cases) {
    // A link saved twice is still one link.
    for (const id of new Set(c.dependencies ?? [])) {
      const target = byId.get(id)
      if (!target) {
        entry(c.id).missing.push(id)
        continue
      }
      if (target.stateId) entry(c.id).needs.push(target)
      if (target.stateId || target.type === 'fixture') entry(id).neededBy.push(c)
    }
  }
  return (id) => links.get(id) ?? NONE
}
