/**
 * Cycle detection + topological sort tests for the state-fixture
 * dependency graph.
 *
 * Pins:
 *   - Linear chains topo-sort with deps before dependents.
 *   - Diamond fan-in/fan-out works.
 *   - Self-loop is a cycle (degenerate but the operator can author it).
 *   - Two-node cycle is detected and reported.
 *   - Longer chain cycle is detected with the full path.
 *   - Two disjoint cycles are both reported (operator fixes once).
 *   - External edges (referencing a stateId outside the input set)
 *     are silently skipped — resolver layer surfaces those.
 *   - Cycle diagnostic message is operator-readable.
 */
import { describe, it, expect } from 'vitest'
import {
  detectCycles,
  topologicalSort,
  type StateFixtureNode,
} from '@server/domain/testCases/stateFixtureGraph.js'

describe('detectCycles', () => {
  it('returns no cycle for an empty graph', () => {
    expect(detectCycles([])).toEqual({ hasCycle: false, cycles: [], message: '' })
  })

  it('returns no cycle for a linear chain', () => {
    const nodes: StateFixtureNode[] = [
      { stateId: 'order:submitted', stateRequires: [] },
      { stateId: 'order:paid', stateRequires: ['order:submitted'] },
      { stateId: 'order:shipped', stateRequires: ['order:paid'] },
    ]
    expect(detectCycles(nodes).hasCycle).toBe(false)
  })

  it('returns no cycle for a diamond (fan-out + fan-in)', () => {
    const nodes: StateFixtureNode[] = [
      { stateId: 'a:root', stateRequires: [] },
      { stateId: 'b:left', stateRequires: ['a:root'] },
      { stateId: 'c:right', stateRequires: ['a:root'] },
      { stateId: 'd:leaf', stateRequires: ['b:left', 'c:right'] },
    ]
    expect(detectCycles(nodes).hasCycle).toBe(false)
  })

  it('detects a self-loop (degenerate cycle)', () => {
    const nodes: StateFixtureNode[] = [
      { stateId: 'a:self', stateRequires: ['a:self'] },
    ]
    const report = detectCycles(nodes)
    expect(report.hasCycle).toBe(true)
    expect(report.cycles).toHaveLength(1)
    expect(report.cycles[0]).toEqual(['a:self', 'a:self'])
  })

  it('detects a two-node cycle and reports the path', () => {
    const nodes: StateFixtureNode[] = [
      { stateId: 'order:paid', stateRequires: ['order:submitted'] },
      { stateId: 'order:submitted', stateRequires: ['order:paid'] },
    ]
    const report = detectCycles(nodes)
    expect(report.hasCycle).toBe(true)
    expect(report.cycles).toHaveLength(1)
    // The detected cycle path includes both stateIds + a duplicated
    // start node. Exact rotation depends on traversal entry; assert
    // shape rather than specific rotation.
    const cycle = report.cycles[0]!
    expect(cycle).toHaveLength(3)
    expect(cycle[0]).toBe(cycle[2])
    expect(new Set(cycle)).toEqual(new Set(['order:paid', 'order:submitted']))
  })

  it('detects a three-node cycle with the full path', () => {
    const nodes: StateFixtureNode[] = [
      { stateId: 'order:paid', stateRequires: ['order:submitted'] },
      { stateId: 'order:submitted', stateRequires: ['order:approved'] },
      { stateId: 'order:approved', stateRequires: ['order:paid'] },
    ]
    const report = detectCycles(nodes)
    expect(report.hasCycle).toBe(true)
    expect(report.cycles).toHaveLength(1)
    const cycle = report.cycles[0]!
    expect(cycle).toHaveLength(4) // 3 unique + duplicated start
    expect(cycle[0]).toBe(cycle[cycle.length - 1])
    expect(new Set(cycle)).toEqual(new Set(['order:approved', 'order:paid', 'order:submitted']))
  })

  it('detects two disjoint cycles in one report', () => {
    const nodes: StateFixtureNode[] = [
      { stateId: 'order:paid', stateRequires: ['order:submitted'] },
      { stateId: 'order:submitted', stateRequires: ['order:paid'] },
      { stateId: 'cart:closed', stateRequires: ['cart:reopened'] },
      { stateId: 'cart:reopened', stateRequires: ['cart:closed'] },
    ]
    const report = detectCycles(nodes)
    expect(report.hasCycle).toBe(true)
    expect(report.cycles).toHaveLength(2)
  })

  it('skips edges to stateIds not in the input graph (external deps)', () => {
    const nodes: StateFixtureNode[] = [
      { stateId: 'order:paid', stateRequires: ['newsletter:subscribed'] },
    ]
    expect(detectCycles(nodes).hasCycle).toBe(false)
  })

  it('produces an operator-readable diagnostic message naming the cycle path', () => {
    const nodes: StateFixtureNode[] = [
      { stateId: 'order:paid', stateRequires: ['order:submitted'] },
      { stateId: 'order:submitted', stateRequires: ['order:paid'] },
    ]
    const report = detectCycles(nodes)
    expect(report.message).toMatch(/Cycle\(s\) detected/)
    expect(report.message).toMatch(/order:paid.*→.*order:submitted.*→.*order:paid|order:submitted.*→.*order:paid.*→.*order:submitted/)
    expect(report.message).toMatch(/Plan rejected/)
  })

  it('does NOT report the same cycle twice when reached from different starting nodes', () => {
    const nodes: StateFixtureNode[] = [
      { stateId: 'b:two', stateRequires: ['a:one'] },
      { stateId: 'a:one', stateRequires: ['c:three'] },
      { stateId: 'c:three', stateRequires: ['b:two'] },
    ]
    const report = detectCycles(nodes)
    expect(report.hasCycle).toBe(true)
    expect(report.cycles).toHaveLength(1)
  })
})

describe('topologicalSort', () => {
  it('returns an empty array for an empty graph', () => {
    expect(topologicalSort([])).toEqual([])
  })

  it('sorts a linear chain with deps before dependents', () => {
    const nodes: StateFixtureNode[] = [
      { stateId: 'order:shipped', stateRequires: ['order:paid'] },
      { stateId: 'order:submitted', stateRequires: [] },
      { stateId: 'order:paid', stateRequires: ['order:submitted'] },
    ]
    const sorted = topologicalSort(nodes)
    expect(sorted.indexOf('order:submitted')).toBeLessThan(sorted.indexOf('order:paid'))
    expect(sorted.indexOf('order:paid')).toBeLessThan(sorted.indexOf('order:shipped'))
  })

  it('handles a diamond — both forks before the leaf', () => {
    const nodes: StateFixtureNode[] = [
      { stateId: 'a:root', stateRequires: [] },
      { stateId: 'b:left', stateRequires: ['a:root'] },
      { stateId: 'c:right', stateRequires: ['a:root'] },
      { stateId: 'd:leaf', stateRequires: ['b:left', 'c:right'] },
    ]
    const sorted = topologicalSort(nodes)
    expect(sorted[0]).toBe('a:root')
    expect(sorted[sorted.length - 1]).toBe('d:leaf')
    expect(sorted.indexOf('b:left')).toBeLessThan(sorted.indexOf('d:leaf'))
    expect(sorted.indexOf('c:right')).toBeLessThan(sorted.indexOf('d:leaf'))
  })

  it('throws with the cycle path when the graph has a cycle', () => {
    const nodes: StateFixtureNode[] = [
      { stateId: 'order:paid', stateRequires: ['order:submitted'] },
      { stateId: 'order:submitted', stateRequires: ['order:paid'] },
    ]
    expect(() => topologicalSort(nodes)).toThrowError(/Cycle\(s\) detected/)
  })

  it('skips external references in the sort (treats them as already-satisfied)', () => {
    const nodes: StateFixtureNode[] = [
      { stateId: 'order:paid', stateRequires: ['external:thing'] },
    ]
    expect(topologicalSort(nodes)).toEqual(['order:paid'])
  })

  it('is deterministic — same input produces same output across runs', () => {
    const nodes: StateFixtureNode[] = [
      { stateId: 'a:root', stateRequires: [] },
      { stateId: 'b:fork', stateRequires: ['a:root'] },
      { stateId: 'c:fork', stateRequires: ['a:root'] },
      { stateId: 'd:leaf', stateRequires: ['b:fork', 'c:fork'] },
    ]
    const run1 = topologicalSort(nodes)
    const run2 = topologicalSort([...nodes])
    expect(run1).toEqual(run2)
  })
})
