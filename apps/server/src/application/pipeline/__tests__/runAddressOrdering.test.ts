/**
 * Pipeline ordering: the run's address (`runAppAddress`, a CI deployment's
 * `targetUrl` when one was sent) reaches every place a run opens the app
 * (criterion 9): the Playwright config, the seed, `OTTOTESTER_APP_URL` on
 * every Playwright process, the sign-in addresses, and what the agents are
 * shown and rewrite against.
 *
 * Driving the full run needs a browser and an app, so the wiring is read
 * from the source, in the style of `loginRefusedStopsRun.test.ts`. What
 * each piece does with the address is tested on its own:
 * `appAddress.realRun.test.ts` runs the config, the env and `tests/app.ts`
 * in a real browser on a deployment's address.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'

const here = dirname(fileURLToPath(import.meta.url))
const read = (rel: string) => readFileSync(resolve(here, rel), 'utf-8')
const orchestrator = read('../orchestrator.ts')
const runArtifacts = read('../runArtifacts.ts')
const generator = read('../../agents/generator.ts')
const healer = read('../../agents/healer.ts')
const planner = read('../../agents/planner.ts')

/** Every call of `fn(` in `source`, through its closing bracket. */
function calls(source: string, fn: string): string[] {
  const out: string[] = []
  let at = source.indexOf(`${fn}(`)
  while (at >= 0) {
    let depth = 0
    let end = at + fn.length
    for (; end < source.length; end++) {
      if (source[end] === '(') depth++
      else if (source[end] === ')' && --depth === 0) break
    }
    out.push(source.slice(at, end + 1))
    at = source.indexOf(`${fn}(`, end)
  }
  return out
}

describe("the run's address in a run", () => {
  it('is taken once, from the run request, beside the variant address', () => {
    expect(orchestrator).toContain('const runAddresses: RunAddresses = { variant: request.variant.baseUrl, run: runAppAddress(request) }')
  })

  it('is what every Playwright config the run writes opens', () => {
    const configs = [...calls(orchestrator, 'generatePlaywrightConfig'), ...calls(runArtifacts, 'generatePlaywrightConfig')]
    expect(configs.length).toBeGreaterThanOrEqual(1)
    for (const c of configs) {
      expect(c).not.toContain('request.variant.baseUrl')
      expect(c).toMatch(/baseUrl: (runAddresses\.run!|runAppAddress\(request\))/)
    }
  })

  it('is what the seed opens', () => {
    expect(calls(orchestrator, 'writeSeed')).toEqual(['writeSeed(runDir, runAddresses.run!)'])
  })

  it("reaches the agents' browser and every run step's env as OTTOTESTER_APP_URL, sign-in addresses moved onto it", () => {
    expect(orchestrator).toContain('const agentAuthEnv = { ...composeCredentialEnv(credentials, runAddresses), [APP_URL_ENV]: runAddresses.run! }')
    const builds = calls(orchestrator, 'buildRunDataEnv').filter(c => c.includes('agentAuthEnv, credentials'))
    expect(builds).toHaveLength(2)
    for (const b of builds) expect(b).toContain('addresses: runAddresses')
    expect(orchestrator).toContain('applyFixtureLoginUrls(env, fixturePlans, opts.addresses)')
    expect(orchestrator).toContain('applySignInRoutePlans(env, opts.credentials, fixturePlans, opts.logPlans, opts.addresses)')
    expect(orchestrator).toContain('if (opts.addresses.run) env[APP_URL_ENV] = opts.addresses.run')
  })

  it('is written beside the specs as tests/app.ts by both run-folder writers', () => {
    expect(orchestrator).toContain("fs.writeFileSync(path.join(runDir, 'tests', 'app.ts'), APP_URL_HELPER_SOURCE)")
    expect(runArtifacts).toContain("fs.writeFileSync(path.join(runDir, 'tests', 'app.ts'), APP_URL_HELPER_SOURCE)")
  })
})

describe("the run's address in what the agents see and save", () => {
  it('is the address the planner explores and the two addresses its steps are saved under', () => {
    expect(planner).toContain('baseUrl: runAppAddress(request),')
    for (const c of calls(planner, 'shredPlan')) expect(c).toContain('appAddressesOf(request)')
  })

  it('is shown to the generator, with every step path joined to it, and both addresses reach its rewrite', () => {
    expect(generator).toContain('const runAddress = runAppAddress(request)')
    expect(generator).toContain('mcpSteps: stepsWithFullAddresses(testCase.mcpSteps, runAddress),')
    const rewrite = calls(generator, 'applySourceRewrites')[0]
    expect(rewrite).toContain('baseUrl: runAddress')
    expect(rewrite).toContain('variantAddress: request.variant.baseUrl')
    expect(rewrite).toContain('planStartUrl(testCase.mcpSteps, runAddress)')
  })

  it("is shown to the healer the same way, and both addresses reach the healer's rewrite", () => {
    expect(healer).toContain('mcpSteps: stepsWithFullAddresses(failure.plan.mcpSteps, runAddress)')
    const rewrite = calls(healer, 'applySourceRewrites')[0]
    expect(rewrite).toContain('baseUrl: runAddress')
    expect(rewrite).toContain('variantAddress: request.variant.baseUrl')
  })

  it('never reaches the linter, whose added goto is appUrl', () => {
    expect(orchestrator).toContain('lintScripts(runDir)')
  })
})
