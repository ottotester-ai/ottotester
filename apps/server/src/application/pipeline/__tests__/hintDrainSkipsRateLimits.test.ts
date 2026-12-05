/**
 * Code-inspection guard: the end-of-run hint drain skips rate-limited
 * failures, after their evidence loads.
 *
 * The generator's mid-run drain is driven by a real test
 * (`generatorRetry.test.ts`). The end-of-run drain sits deep inside the
 * orchestrator's run, which no test drives, so this pins its shape: the
 * failures are drained, their evidence loaded, then filtered by
 * `dropRateLimitedFailures`, and only that filtered batch reaches
 * `extractFromFailures`. Filtering before the evidence loads would miss a
 * limit shown only in the page snapshot or the network log.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'

const here = dirname(fileURLToPath(import.meta.url))
const orchestrator = readFileSync(resolve(here, '../orchestrator.ts'), 'utf-8')

describe('end-of-run hint drain', () => {
  it('filters rate-limited failures around the drain and evidence load', () => {
    expect(orchestrator).toMatch(
      /const pending = dropRateLimitedFailures\(\s*hintTracker\.drainPending\(\)\.map\(f => \(\{[\s\S]{0,40}\.\.\.playwright\.loadFailureGrounding\(/,
    )
  })

  it('hands only that filtered batch to the extractor', () => {
    expect(orchestrator).toMatch(/const failureResult = await extractFromFailures\(pending, extractionContext\)/)
    expect(orchestrator.match(/hintTracker\.drainPending\(\)/g)).toHaveLength(1)
  })
})
