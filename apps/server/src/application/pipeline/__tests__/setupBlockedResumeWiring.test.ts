/**
 * Source guards: a test the generator blocked because its setup failed
 * (ADR 0041) is left out of a Resume's reload of saved scripts.
 *
 * When a Resume's generation writes nothing, the orchestrator loads saved
 * scripts to run or heal, and blocked tests are among them by design. A
 * test whose setup just failed would then run its earlier script, and the
 * failed setup with it. The generator reports those tests
 * (`setupBlockedTestCaseIds`, pinned in `generatorRetry.test.ts`); these
 * pin that the orchestrator adds them to the one set both reloads already
 * leave out. Driving the whole pipeline needs a browser and an app, so
 * these read the source, in the style of `plannedTestCountsWiring.test.ts`.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'

const here = dirname(fileURLToPath(import.meta.url))
const orchestrator = readFileSync(resolve(here, '..', 'orchestrator.ts'), 'utf-8')

describe('a test blocked for its setup, on a Resume', () => {
  const generatorCall = orchestrator.indexOf('await runGeneratorPhase(')
  const added = orchestrator.indexOf('for (const id of generatorResult.setupBlockedTestCaseIds ?? []) leftOutOfExecuteIds.add(id)')
  const healReload = orchestrator.indexOf('const loaded = (await testScriptRepo.findFailingForVariant({')
  const executeReload = orchestrator.indexOf('allScripts.filter(s => !leftOutOfExecuteIds.has(s.testCaseId))')

  it('is added to the left-out set right after the generator', () => {
    expect(generatorCall).toBeGreaterThan(-1)
    expect(added).toBeGreaterThan(generatorCall)
    expect(added).toBeLessThan(healReload)
  })

  it('is left out of the heal-only reload', () => {
    expect(healReload).toBeGreaterThan(-1)
    expect(orchestrator.slice(healReload, healReload + 500)).toContain('.filter(s => !leftOutOfExecuteIds.has(s.testCaseId))')
  })

  it('is left out of the execute reload', () => {
    expect(executeReload).toBeGreaterThan(added)
  })

  it('shares one set with the tests passed over for sign-in', () => {
    expect([...orchestrator.matchAll(/const leftOutOfExecuteIds = /g)]).toHaveLength(1)
    expect(orchestrator).toContain('for (const c of pick.passedOver) leftOutOfExecuteIds.add(c.testCaseId)')
  })
})
