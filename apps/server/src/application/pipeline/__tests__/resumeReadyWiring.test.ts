/**
 * Source guard: the run step asks `decideRunStep` whether to start the
 * final Playwright run, after every source of scripts, and takes the exit
 * for "no scripts to run" on its answer before `runPlaywright`. The
 * decision itself is tested with real inputs in `resumeRetryPass.test.ts`.
 * Nothing drives the whole orchestrator yet, so this reads the source, in
 * the style of `setupBlockedResumeWiring.test.ts`.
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

describe('the run step', () => {
  it('takes the exit on the decision, after every source of scripts and before the runner', () => {
    const decided = at('const runStep = decideRunStep({')
    for (const source of [
      'await runGeneratorPhase(',
      'const retries = await writeResumeRetries(',
      'const loaded = (await testScriptRepo.findFailingForVariant({',
      'const allScripts = await testScriptRepo.findByTestCaseIds(allIds)',
    ]) expect(decided).toBeGreaterThan(at(source))
    const exit = at('if (!runStep.run) {')
    expect(exit).toBeGreaterThan(decided)
    const leaves = orchestrator.indexOf('\n      return\n    }', exit)
    expect(leaves).toBeGreaterThan(exit)
    expect(leaves).toBeLessThan(at('executeResult = await runPlaywright({'))
    expect(orchestrator.slice(exit, leaves)).toContain("logRunLine(sayLine, 'warn', { stage: 'run', result: 'skipped', said: ['no test this Resume picked was ready to run, so nothing ran'] })")
    expect([...orchestrator.matchAll(/decideRunStep\(/g)]).toHaveLength(1)
  })
})
