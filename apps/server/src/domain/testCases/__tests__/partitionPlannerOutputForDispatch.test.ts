/**
 * `partitionPlannerOutputForDispatch` — defense-in-depth dedup at the
 * planner-output dispatch layer. The planner prompt
 * tells the LLM the existing-cases list is out of bounds, but LLMs
 * sometimes ignore prompt directives. Without this partition step,
 * `upsertByName` silently merges any planner-emitted case whose
 * name matches an existing case into the existing record — re-using
 * its testCaseId, including the passing TestScript attached to it —
 * and the generator then skips the case as "non-failing." This
 * tests the partition contract that prevents that silent merge.
 */
import { describe, it, expect } from 'vitest'
import { partitionPlannerOutputForDispatch } from '@server/domain/testCases/dispatcher.js'
import type { ShreddedTestCase } from '@server/domain/testCases/dispatcher.js'

function makeCase(name: string, type: 'test' | 'fixture' = 'test'): ShreddedTestCase {
  return {
    name,
    description: '',
    workflow: '',
    intent: 'verify' as ShreddedTestCase['intent'],
    categories: [] as ShreddedTestCase['categories'],
    priority: 'P2' as ShreddedTestCase['priority'],
    status: 'planned' as ShreddedTestCase['status'],
    mcpSteps: [],
    suite: 'default',
    type,
    file: `tests/${name.toLowerCase().replace(/\s+/g, '-')}.spec.ts`,
    snapshots: [],
  }
}

describe('partitionPlannerOutputForDispatch', () => {
  it('drops cases whose name exactly matches an existing case', () => {
    const shredded = [
      makeCase('Search by keyword returns relevant opportunities'),
      makeCase('Pagination and sort controls change the visible results order'),
      makeCase('Filter results by status changes the visible opportunity list'),
    ]
    const existing = new Set([
      'Search by keyword returns relevant opportunities',
      'Pagination and sort controls change the visible results order',
    ])
    const { toDispatch, duplicates } = partitionPlannerOutputForDispatch(shredded, existing)
    expect(toDispatch).toHaveLength(1)
    expect(toDispatch[0].name).toBe('Filter results by status changes the visible opportunity list')
    expect(duplicates).toHaveLength(2)
    expect(duplicates.map(d => d.name)).toEqual([
      'Search by keyword returns relevant opportunities',
      'Pagination and sort controls change the visible results order',
    ])
  })

  it('passes everything through when the existing set is empty (greenfield run)', () => {
    const shredded = [makeCase('A'), makeCase('B'), makeCase('C')]
    const { toDispatch, duplicates } = partitionPlannerOutputForDispatch(shredded, new Set())
    expect(toDispatch).toHaveLength(3)
    expect(duplicates).toHaveLength(0)
  })

  it('passes fixtures through unchanged (they dedup on role, not name)', () => {
    // A fixture's name might collide with an existing fixture's name,
    // but fixture-level dedup by role happens in upsertFixturePlanByRole
    // downstream. Skipping fixtures here keeps the responsibility
    // boundary clean.
    const shredded = [
      makeCase('Login as Admin', 'fixture'),
      makeCase('Login as User', 'fixture'),
      makeCase('Some regular test'),
    ]
    const existing = new Set(['Login as Admin', 'Some regular test'])
    const { toDispatch, duplicates } = partitionPlannerOutputForDispatch(shredded, existing)
    // Both fixtures pass through; only the regular case is dedup'd.
    expect(toDispatch.map(t => t.name)).toEqual(['Login as Admin', 'Login as User'])
    expect(duplicates.map(d => d.name)).toEqual(['Some regular test'])
  })

  it('uses exact-name match (not fuzzy) — a near-match is treated as new', () => {
    // Fuzzy matching would risk collapsing distinct cases like
    // "Login as Admin" vs "Login as Manager". Exact-name match
    // keeps the partition tight.
    const shredded = [
      makeCase('Search returns relevant results'),       // near-match, NOT a duplicate
      makeCase('Pagination changes results order'),      // near-match, NOT a duplicate
    ]
    const existing = new Set([
      'Search by keyword returns relevant opportunities',
      'Pagination and sort controls change the visible results order',
    ])
    const { toDispatch, duplicates } = partitionPlannerOutputForDispatch(shredded, existing)
    expect(toDispatch).toHaveLength(2)
    expect(duplicates).toHaveLength(0)
  })

  it('preserves order of the original shredded list', () => {
    const shredded = [
      makeCase('Z'),
      makeCase('Y'),
      makeCase('X'),
      makeCase('W'),
    ]
    const existing = new Set(['Y'])
    const { toDispatch, duplicates } = partitionPlannerOutputForDispatch(shredded, existing)
    expect(toDispatch.map(t => t.name)).toEqual(['Z', 'X', 'W'])
    expect(duplicates.map(d => d.name)).toEqual(['Y'])
  })
})
