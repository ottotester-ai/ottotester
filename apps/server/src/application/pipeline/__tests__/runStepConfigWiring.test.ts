/**
 * Pipeline ordering: every path that runs tests signs in only for them.
 *
 * A run that writes tests, each kind of Resume, a replay, a suite, a
 * scheduled run and a CI run all reach one run step, which writes its
 * config from the run folder right before Playwright starts. A heal check
 * and a later data row write it again when what they run changed. What the
 * config then holds is tested on its own (`runStepProjects.test.ts`) and in
 * real Playwright (`signInOnlyWhenNeeded.realRun.test.ts`). Driving the
 * whole run needs a browser and an app, so the wiring is read from the
 * source, in the style of `runAddressOrdering.test.ts`.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'

const here = dirname(fileURLToPath(import.meta.url))
const read = (rel: string) => readFileSync(resolve(here, rel), 'utf-8').replace(/\r\n/g, '\n')
const orchestrator = read('../orchestrator.ts')
const runArtifacts = read('../runArtifacts.ts')

/** Each of `parts` found in `source`, in this order. */
function expectInOrder(source: string, parts: string[]) {
  let at = -1
  for (const part of parts) {
    const next = source.indexOf(part, at + 1)
    expect(next, part).toBeGreaterThan(at)
    at = next
  }
}

describe('the run step\'s config', () => {
  it('is written from the folder right before the one run step every path reaches, with no seed left in it', () => {
    expect(orchestrator.match(/executeResult = await runPlaywright\(/g)).toHaveLength(1)
    expectInOrder(orchestrator, [
      // Every path that puts scripts in the folder.
      'await runGeneratorPhase(',
      'await writeResumeRetries(',
      'const healResult = await writeScriptsToDisk(failingScripts',
      'const result = await writeScriptsToDisk(scripts',
      'const suiteModeResult = await runSuiteMode(',
      // Then, once, for all of them.
      'removeSeed(runDir)',
      'removeLeftoverSetupSeeds(runDir)',
      'await writeRunStepConfig(runDir, request, browserConfig',
      'log(progress, \'info\', signsInFirstMessage(use))',
      'executeResult = await runPlaywright(',
    ])
    expect(runArtifacts.slice(runArtifacts.indexOf('export async function writeScriptsToDisk('))).not.toContain('writeRunConfig(')
  })

  it('is written again before a heal check only when a heal changed the sessions the scripts open', () => {
    const check = orchestrator.slice(orchestrator.indexOf('beforeCheck: async () => {'))
    expectInOrder(check, ['const sessions = sessionsInRunFolder(runDir)', 'if (sessions === runStepSessions) return', 'await writeRunStepConfig(', 'runStepSessions = sessions'])
    expect(orchestrator).toContain('let runStepSessions = sessionsInRunFolder(runDir)')
  })

  it('knows what each path runs for its own sake', () => {
    for (const set of [
      'runTestCaseIds = [...generatorResult.writtenTestCaseIds ?? []]',
      "runTestCaseIds = [...runTestCaseIds, ...resumeRetryCases.filter(tc => tc.type === 'fixture' || retriedWithScript.has(tc._id)).map(tc => tc._id)]",
      'runTestCaseIds = healResult.testCaseIds',
      'runTestCaseIds = result.testCaseIds',
      'runTestCaseIds = suiteModeResult.testCaseIds',
    ]) expect(orchestrator).toContain(set)
    expect(orchestrator.match(/writeRunStepConfig\(runDir, request, browserConfig, runStepOptions\)/g)).toHaveLength(2)
  })

  it('says nothing about signing in when nothing signs in', () => {
    expect(orchestrator).toContain('for (const use of signsInFor) log(progress, \'info\', signsInFirstMessage(use))')
    expect(orchestrator).not.toContain('Multi-project config')
  })
})

describe('a test saved with a file outside the run folder or where test code may write', () => {
  it('stops every kind of run before any setup, bundle or spec is written, and its reason is shown', () => {
    expectInOrder(orchestrator, [
      'await testCaseRepo.findWithUnsafeSpecFile(variantId)',
      'throw new UnsafeSpecFileError(unsafe.name)',
      'if (isAiMode) {',
      "fs.mkdirSync(path.join(runDir, 'tests'), { recursive: true })",
      'await writeSpecFiles(scripts, runDir, fileByTestCaseId)',
      'await writeScriptsToDisk(failingScripts, runDir, request, browserConfig)',
    ])
    expect(orchestrator).toContain('if (err instanceof UnsafeSpecFileError) return err.message')
  })
})

describe('a test saved with the file OttoTester keeps for itself', () => {
  it('stops a run that plans or writes before it writes anything, and its reason is shown', () => {
    expectInOrder(orchestrator, [
      'await testCaseRepo.findWithReservedSpecFile(variantId)',
      'throw new ReservedSpecFileError(reserved.name)',
      "fs.mkdirSync(path.join(runDir, 'tests'), { recursive: true })",
      'await resolveRunStartFixtures(',
      'writeSeed(runDir, runAddresses.run!)',
    ])
    expect(orchestrator).toContain('if (err instanceof ReservedSpecFileError) return err.message')
  })
})
