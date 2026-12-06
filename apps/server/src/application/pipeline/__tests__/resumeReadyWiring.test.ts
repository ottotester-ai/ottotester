/**
 * Source guards: a Resume that picked a batch to write runs only when a
 * test it aimed at is ready (`resumeTestsReadyToRun`, tested in
 * `resumeBatch.test.ts`).
 *
 * A sign-in setup step reaches the run folder three ways: written for a
 * test that then failed, carried by a retry, or brought back by the
 * saved-script reload. These pin that the check sits at the run step,
 * after all three, and takes the existing exit for "no scripts to run".
 * Driving the whole pipeline needs a browser and an app, so these read the
 * source, in the style of `setupBlockedResumeWiring.test.ts`.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'

const here = dirname(fileURLToPath(import.meta.url))
const orchestrator = readFileSync(resolve(here, '..', 'orchestrator.ts'), 'utf-8')

const at = (text: string) => {
  const i = orchestrator.indexOf(text)
  expect(i, text).toBeGreaterThan(-1)
  return i
}

describe('a Resume with no test ready to run', () => {
  it('is checked after the generator, the retries and both reloads', () => {
    const check = at('const resumeReady = resumeTargetedIds && runsTests && scriptCount > 0')
    expect(check).toBeGreaterThan(at('await runGeneratorPhase('))
    expect(check).toBeGreaterThan(at('const retries = await writeResumeRetries('))
    expect(check).toBeGreaterThan(at('const loaded = (await testScriptRepo.findFailingForVariant({'))
    expect(check).toBeGreaterThan(at('const allScripts = await testScriptRepo.findByTestCaseIds(allIds)'))
    expect(check).toBeLessThan(at('const lintResult = lintScripts(runDir)'))
  })

  it('takes the exit for no scripts, and says why', () => {
    const exit = at('if (scriptCount === 0 || noResumeTestReady) {')
    const said = at("'Resume: no test in this batch was ready to run, so nothing ran.'")
    expect(said).toBeGreaterThan(exit)
    // The summary keeps the tests that couldn't be written.
    expect(orchestrator.slice(exit, exit + 4000)).toContain('generationFailed: generationFailures.length')
  })

  it('aims at the batch and its retries, then what the generator wrote', () => {
    const picked = at('resumeTargetedIds = new Set([...resumePass.picked, ...resumePass.toRetry].map(tc => tc._id))')
    expect(picked).toBeGreaterThan(at('if (resumePass) {'))
    expect(at('for (const id of runTestCaseIds) resumeTargetedIds?.add(id)')).toBeGreaterThan(picked)
    // Set nowhere else, so a Resume that skips writing tests is never checked.
    expect([...orchestrator.matchAll(/resumeTargetedIds = /g)]).toHaveLength(1)
  })

  it('reads the scope a Run and Fix carries, so a sign-in step it asked for still runs', () => {
    const check = at('const resumeReady = resumeTargetedIds')
    expect(orchestrator.slice(check, check + 400)).toContain('new Set(request.resumeTestCaseIds ?? [])')
  })

  it('counts a retried test only when its saved script was written', () => {
    expect(orchestrator).toContain("resumeRetryCases.filter(tc => tc.type === 'fixture' || retriedWithScript.has(tc._id))")
  })
})
