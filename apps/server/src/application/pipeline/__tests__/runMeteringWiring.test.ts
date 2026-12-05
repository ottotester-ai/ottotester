/**
 * Source guard: the scanner's app-context backfill during a run is metered
 * to the run. Driving the whole pipeline needs a browser and an app, so
 * this reads the source, in the style of `runTypeWiring.test.ts`. That the
 * backfill records its call through the sink it is given, through the real
 * model gate, is tested in `scannerBackfillUsage.test.ts`.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'

const here = dirname(fileURLToPath(import.meta.url))
const orchestrator = readFileSync(resolve(here, '..', 'orchestrator.ts'), 'utf-8')

describe("the scanner's backfill during a run", () => {
  it("passes the run's tracker, so its call is in the run's cost", () => {
    const calls = orchestrator.split('inferUsageContextFromScan(').slice(1)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.slice(0, calls[0]!.indexOf(')'))).toContain('tokenTracker.asUsageSink(')
  })
})

