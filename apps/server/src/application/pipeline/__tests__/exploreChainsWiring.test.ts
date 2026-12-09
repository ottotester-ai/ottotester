/**
 * The generator's exploration setup runs under one of the run's Playwright
 * projects, so it must use the run groups the run's config was written
 * from (ADR 0041). A second read could disagree: with own copies expanded
 * for the run's tests, a test's file is only in its copy's project, and a
 * read without them names a project that holds no such test. The writes
 * sit inside the run, which needs a browser and an app to drive, so these
 * read the source, in the style of \`plannedTestCountsWiring.test.ts\`.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'

const here = dirname(fileURLToPath(import.meta.url))
const source = (rel: string) => readFileSync(resolve(here, rel), 'utf-8')

describe('the chains an exploration setup runs under', () => {
  it('are the ones each config write used', () => {
    const run = source('../orchestrator.ts')
    // Every config an exploration runs under goes through one function,
    // which keeps the chains it wrote.
    expect(run).not.toContain('generatePlaywrightConfig(')
    const write = /const writeExploringConfig = async [\s\S]*?\n {6}\}\n/.exec(run)![0]
    expect(write).toMatch(/const chains = await readRunChains\([^\n]*copiesFor, runDir\)/)
    expect(write).toContain('writeRunConfig(runDir, request, browserConfig, chains)')
    expect(write).toContain('configChains = chains')
    expect(run.match(/writeRunConfig\(/g)).toHaveLength(1)
  })

  it('are written again before a setup when a script written since opens another session', () => {
    const run = source('../orchestrator.ts')
    expect(run).toMatch(/runChains: async \(\) => \{[\s\S]*?return sessionsInRunFolder\(runDir\) === exploringSessions \? configChains : writeExploringConfig\(exploringCopiesFor\)/)
    const generator = source('../../agents/generator.ts')
    // Read again for each test the chains hold, before its group is chosen.
    const again = generator.indexOf('runChains = await exploreSetup.runChains()', generator.indexOf('const testFile = specFileFor('))
    expect(again).toBeGreaterThan(-1)
    expect(again).toBeLessThan(generator.indexOf('setupGroupFor(runChains?.groups'))
  })

  it('give a Resume copies only for the batch it picked, written once the batch is picked', () => {
    const run = source('../orchestrator.ts')
    // After planning, a Resume expands no copy yet: it hasn't picked.
    expect(run).toMatch(/await writeExploringConfig\(isResumeMode \? \[\] : mcpTestCases\.map\(tc => tc\._id\)\)/)
    const picked = run.indexOf('const resumePass = isResumeMode')
    const rewrite = run.indexOf('await writeExploringConfig(resumePass.picked.map(tc => tc._id))')
    const generate = run.indexOf('await runGeneratorPhase(')
    expect(picked).toBeGreaterThan(-1)
    expect(rewrite).toBeGreaterThan(picked)
    expect(rewrite).toBeLessThan(generate)
  })

  it('warn when the skip records can\'t tell what a test waited for', () => {
    const run = source('../orchestrator.ts')
    expect(run).toMatch(/if \(notRun\.length > 0 && !projectListRead\) \{\s*logRunLine\([^\n]*, 'warn', \{ stage: 'run', result: 'skipped'/)
  })

  it('are never read again by the generator', () => {
    const generator = source('../../agents/generator.ts')
    expect(generator).not.toMatch(/readRunChains\(/)
    expect(generator).toMatch(/await exploreSetup\.runChains\(\)/)
  })
})
