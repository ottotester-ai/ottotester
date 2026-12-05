/**
 * The heal-only resume finds its scripts with `findFailingForVariant`:
 * failing or blocked ones, and also passed ones whose cleanup
 * didn't confirm, which the heal phase repairs, when the run heals. A run that heals without
 * running first would otherwise never repair a cleanup.
 */
import { describe, it, expect } from 'vitest'
import * as fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { failingScriptsFilter } from '@server/domain/testScripts/scriptRepository.js'

describe('failingScriptsFilter', () => {
  it('finds failing scripts by default, as before', () => {
    expect(failingScriptsFilter({})).toEqual({ healthStatus: 'failing' })
    expect(failingScriptsFilter({ statuses: ['failing', 'blocked'] })).toEqual({ healthStatus: { $in: ['failing', 'blocked'] } })
  })

  it('also finds a script whose cleanup did not confirm, when asked', () => {
    expect(failingScriptsFilter({ statuses: ['failing', 'blocked'], cleanupNotConfirmed: true })).toEqual({
      $or: [{ healthStatus: { $in: ['failing', 'blocked'] } }, { cleanupStatus: 'not-confirmed' }],
    })
  })

  it('is asked to by the heal-only resume when the run heals', () => {
    const run = fs.readFileSync(fileURLToPath(new URL('../../../application/pipeline/orchestrator.ts', import.meta.url)), 'utf8')
    const at = run.indexOf('// Heal-only resume')
    expect(at).toBeGreaterThan(0)
    expect(run.slice(at, at + 700)).toMatch(/statuses: \['failing', 'blocked'\],\s*cleanupNotConfirmed: runHeals,/)
  })
})
