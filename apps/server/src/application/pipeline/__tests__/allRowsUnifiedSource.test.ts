/**
 * Code-inspection guard: the run paths that handle
 * test data resolve it ONLY through the unified `readData(rowIndex)`
 * contract, never through the retired `substituteTestData` /
 * `sharedSets` / legacy `getRowCounts` sources.
 *
 * The acceptance criterion asks for a grep proving the legacy
 * substitution is gone from every `testDataMode` path; this pins it so a
 * future edit that re-introduces the legacy fuel fails loudly here
 * rather than silently shipping a spec that reads the retired store.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'

const here = dirname(fileURLToPath(import.meta.url))
const src = (rel: string) => readFileSync(resolve(here, rel), 'utf-8')

const orchestrator = src('../orchestrator.ts')
const multiRowRunner = src('../multiRowRunner.ts')

describe('all-rows resolves through the unified readData path only', () => {
  it('the orchestrator no longer calls substituteTestData', () => {
    expect(orchestrator).not.toMatch(/\bsubstituteTestData\s*\(/)
    expect(orchestrator).not.toMatch(/from '@server\/domain\/testScripts\/substituter\.js'/)
  })

  it('the all-rows loop no longer calls substituteTestData or the legacy getRowCounts', () => {
    expect(multiRowRunner).not.toMatch(/\bsubstituteTestData\s*\(/)
    // Legacy per-variant TestData row counts are retired — N now comes
    // from the unified set via resolveRowCount.
    expect(multiRowRunner).not.toMatch(/\bgetRowCounts\s*\(/)
  })

  it('the all-rows loop references no /sharedSets/ endpoint', () => {
    // The all-rows path resolves data only through readData. (The
    // orchestrator still COMMENTS on the legacy pool-CLAIM endpoint
    // `/sharedSets/:setId/claim` — a separate mechanism the run uses for
    // single-use claims, retired in Slice 5, not on the all-rows path —
    // so that file isn't grep-clean of the string yet, by design.)
    expect(multiRowRunner).not.toMatch(/\/sharedSets\//)
    expect(multiRowRunner).not.toMatch(/sharedSets\[/)
  })

  it('the all-rows loop pins the row via OTTOTESTER_DATA_ROW_INDEX and sources N from the unified resolver', () => {
    expect(multiRowRunner).toContain('OTTOTESTER_DATA_ROW_INDEX')
    // N is derived from the unified resolver — resolveRowLabels' array length
    // (it superseded resolveRowCount here so the loop also gets the
    // per-row class labels for result tagging in one resolution).
    expect(multiRowRunner).toMatch(/resolveRowLabels\s*\(/)
  })

  it('the orchestrator pins row 0 for all-rows mode (no consumption on the main + heal passes)', () => {
    expect(orchestrator).toContain('OTTOTESTER_DATA_ROW_INDEX')
    expect(orchestrator).toMatch(/testDataMode === 'all-rows'/)
  })
})
