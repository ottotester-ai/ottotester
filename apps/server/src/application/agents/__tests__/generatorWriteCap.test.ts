/**
 * The per-pass write cap.
 *
 * The operator's "Max test cases (this pass)" used to bound only the batch
 * the orchestrator picked. The generator then swept the plan for every case
 * still awaiting a script and appended it, so a cap of 2 against a 30-case
 * plan wrote 30. The setting looked like a spend control and was not one.
 *
 * Two rules are pinned here, and the second is the subtle one:
 *   - the cap counts TESTS, matching what the same number means during
 *     planning (the planner emits N tests and adds helpers on top);
 *   - a sign-in helper a retained test depends on rides along rather than
 *     consuming budget. Before the cap existed, the plan sweep silently
 *     rescued a batch that had been sliced mid-dependency; capping removes
 *     that rescue, so a test whose helper got cut would fail at preflight.
 */
import { describe, it, expect } from 'vitest'
import { capTestsKeepingDependencies } from '@server/application/agents/generator.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'

const fixture = (id: string): TestCaseRow =>
  ({ _id: id, name: `helper ${id}`, type: 'fixture' }) as unknown as TestCaseRow

const test_ = (id: string, deps: string[] = []): TestCaseRow =>
  ({ _id: id, name: `test ${id}`, type: 'test', dependencies: deps }) as unknown as TestCaseRow

const noop = () => {}

describe('capTestsKeepingDependencies', () => {
  it('returns the list untouched when it is already within the cap', () => {
    const cases = [fixture('f1'), test_('t1', ['f1'])]
    expect(capTestsKeepingDependencies(cases, 2, noop)).toEqual(cases)
  })

  it('counts tests, not rows — a helper does not consume budget', () => {
    // The model-comparison case: a cap of 2 against one helper + two tests should
    // write both tests, not one test plus the helper.
    const cases = [fixture('f1'), test_('t1', ['f1']), test_('t2', ['f1'])]
    const kept = capTestsKeepingDependencies(cases, 2, noop)
    expect(kept.filter(c => c.type === 'test')).toHaveLength(2)
    expect(kept.map(c => c._id)).toEqual(['f1', 't1', 't2'])
  })

  it('drops tests beyond the cap and keeps the helper the survivors need', () => {
    const cases = [fixture('f1'), test_('t1', ['f1']), test_('t2', ['f1']), test_('t3', ['f1'])]
    const kept = capTestsKeepingDependencies(cases, 2, noop)
    expect(kept.map(c => c._id)).toEqual(['f1', 't1', 't2'])
  })

  it('keeps a helper even when the test needing it is last within the cap', () => {
    // The stranding case this rule exists for: slicing by position alone
    // would keep t2 and drop f2, and t2 would then fail preflight.
    const cases = [test_('t1', ['f1']), fixture('f1'), test_('t2', ['f2']), fixture('f2'), test_('t3')]
    const kept = capTestsKeepingDependencies(cases, 2, noop)
    expect(kept.map(c => c._id).sort()).toEqual(['f1', 'f2', 't1', 't2'])
  })

  it('drops a helper nothing retained depends on', () => {
    // Writing it would be work the operator did not ask for and that
    // nothing in this pass can use.
    const cases = [fixture('f1'), fixture('f2'), test_('t1', ['f1']), test_('t2', ['f2'])]
    const kept = capTestsKeepingDependencies(cases, 1, noop)
    expect(kept.map(c => c._id)).toEqual(['f1', 't1'])
    expect(kept.map(c => c._id)).not.toContain('f2')
  })

  it('preserves input order, because the caller sorts fixtures-first afterwards', () => {
    const cases = [test_('t1'), fixture('f1'), test_('t2')]
    expect(capTestsKeepingDependencies(cases, 2, noop).map(c => c._id)).toEqual(['t1', 'f1', 't2'])
  })

  it('reports how much work it deferred, so a short pass is never silent', () => {
    const lines: string[] = []
    capTestsKeepingDependencies(
      [fixture('f1'), test_('t1', ['f1']), test_('t2', ['f1']), test_('t3', ['f1'])],
      1,
      (_l, m) => lines.push(m),
    )
    expect(lines.join(' ')).toMatch(/1 test\(s\) this pass \(limit 1\)/)
    expect(lines.join(' ')).toMatch(/2 still need a script/)
  })

  it('keeps every test when the cap exceeds what is available', () => {
    const cases = [fixture('f1'), test_('t1', ['f1'])]
    expect(capTestsKeepingDependencies(cases, 99, noop)).toEqual(cases)
  })
})

describe('capTestsKeepingDependencies with prerequisite tests (ADR 0041)', () => {
  // A prerequisite test is a normal test with a Provides label.
  const prereq = (id: string, deps: string[] = []): TestCaseRow =>
    ({ _id: id, name: `prereq ${id}`, type: 'test', stateId: `thing:${id}`, dependencies: deps }) as unknown as TestCaseRow

  it('counts only tests nothing in the pass requires, and writes their whole chains', () => {
    // 3 asked-for tests, each with its own chain of 2 prerequisite tests.
    const cases = ['a', 'b', 'c'].flatMap(k => [
      prereq(`${k}1`),
      prereq(`${k}2`, [`${k}1`]),
      test_(k, [`${k}2`]),
    ])
    const kept = capTestsKeepingDependencies(cases, 2, noop)
    expect(kept.map(c => c._id)).toEqual(['a1', 'a2', 'a', 'b1', 'b2', 'b'])
  })

  it('never spends the limit on a prerequisite test', () => {
    const cases = [prereq('p1'), prereq('p2', ['p1']), test_('t1', ['p2']), test_('t2')]
    const kept = capTestsKeepingDependencies(cases, 1, noop)
    expect(kept.map(c => c._id)).toEqual(['p1', 'p2', 't1'])
  })
})
