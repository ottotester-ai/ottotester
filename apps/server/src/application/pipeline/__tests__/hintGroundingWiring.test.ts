/**
 * Every place that grounds a failure for the healer or for hint
 * extraction passes the failing copy's own evidence when it has it (ADR
 * 0041), so a test with two failed copies is never grounded with one
 * copy's error and another copy's snapshot and trace. The call sites sit
 * inside the run and the generator, which need a browser and an app to
 * drive, so these read the source, in the style of
 * `plannedTestCountsWiring.test.ts`.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'

const here = dirname(fileURLToPath(import.meta.url))
const source = (rel: string) => readFileSync(resolve(here, rel), 'utf-8')

/** The argument text of every `loadFailureGrounding(` call in a file. */
function groundingCalls(text: string): string[] {
  const calls: string[] = []
  for (let i = text.indexOf('loadFailureGrounding('); i >= 0; i = text.indexOf('loadFailureGrounding(', i + 1)) {
    if (/function\s+$|import[^;]*$/.test(text.slice(Math.max(0, i - 40), i))) continue
    calls.push(text.slice(i, text.indexOf(')', text.indexOf('}', i)) + 1))
  }
  return calls
}

describe('failure grounding with own copies', () => {
  it.each([
    ['the run', '../orchestrator.ts'],
    ['the heal loop', '../healRunner.ts'],
    ['the generator', '../../agents/generator.ts'],
  ])('passes the failure\'s own evidence in %s', (_where, file) => {
    const calls = groundingCalls(source(file))
    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) expect(call).toMatch(/artifacts/)
  })

  it('records a copied execution failure for hints with that copy\'s evidence', () => {
    const run = source('../orchestrator.ts')
    const at = run.indexOf("phase: 'execution'")
    expect(at).toBeGreaterThan(-1)
    expect(run.slice(at, run.indexOf('})', at))).toMatch(/artifacts/)
  })
})
