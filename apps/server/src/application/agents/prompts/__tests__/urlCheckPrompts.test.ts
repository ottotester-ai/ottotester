/**
 * What each agent is told about checks on the page's address: the planner
 * which kind says what, the two that write code the one helper they share,
 * and the existing-tests agent to say which check a team's test makes. The
 * lines they are given are the lines the rewrite writes, and the kinds are
 * the ones the plan can hold.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { buildGeneratorSystemPrompt } from '../generator.js'
import { buildHealerSystemPrompt } from '../healer.js'
import { buildPlannerSystemPrompt } from '../planner.js'
import { buildExistingTestsSystemPrompt } from '@server/application/candidateProposer/proposerPrompt.js'
import { countExpects } from '@server/application/scriptProcessing/index.js'
import { renderAssertion, typedAssertionSchema } from '@server/db/models/mcpStep.js'

describe('the planner', () => {
  it('is given the two kinds as a plan can hold them, and told what done refuses', async () => {
    const { body } = await buildPlannerSystemPrompt(undefined, 'Chromium')
    const shown = body.match(/\{ "kind": "url_param_equals", "param": "query", "value": "laptops" \}/)
    expect(typedAssertionSchema.safeParse(JSON.parse(shown![0])).success).toBe(true)
    expect(body).toContain('{ "kind": "url_equals", "value": "<whole address>" }')
    expect(body).toContain("`done` refuses a `url_matches` whose parameter value is one of the test's data values")
  })
})

describe('the agents that write code', () => {
  let generator = ''
  let healer = ''
  beforeAll(async () => {
    generator = (await buildGeneratorSystemPrompt(undefined, 'Chromium')).body
    healer = (await buildHealerSystemPrompt()).body
  })

  it('are both given the helper in the same four lines, each reading its data', () => {
    const lines = generator.split('\n').filter(l => l.startsWith('await expectUrl(page'))
    expect(lines.map(l => l.replace(/\s+\/\/.*$/, ''))).toEqual([
      'await expectUrl(page, { params: { query: data.searchKeyword } })',
      'await expectUrl(page, { matches: /\\/search\\?/, params: { query: data.searchKeyword } })',
      "await expectUrl(page, { exactly: appUrl('/search'), params: { query: data.searchKeyword } })",
      'await expectUrl(page, { exactly: appUrl(`/employees/${encodeURIComponent(data.employeeId)}`) })',
    ])
    for (const line of lines) expect(healer).toContain(line)
    expect(lines.map(countExpects)).toEqual([1, 2, 2, 1])
  })

  it("the generator reads a plan's URL checks in the words the plan is shown in, and writes a step's as one call", () => {
    for (const text of [
      renderAssertion({ kind: 'url_param_equals', param: '<name>', value: '<value>' }),
      renderAssertion({ kind: 'url_equals', value: '<address>' }),
      renderAssertion({ kind: 'url_matches', pattern: '<text>' }),
    ]) expect(generator).toContain(`- \`${text}\``)
    expect(generator).toContain('Write all the URL checks of one step as ONE `expectUrl` call')
    expect(generator).toContain('`url_param_equals`, `url_equals`)')
  })

  it('the healer is told what its failure means, and to keep the call', () => {
    expect(healer).toContain('| `The URL is not what the test expects` |')
    expect(healer).toContain('Keep every part of the call, and never replace it with `toHaveURL`.')
  })
})

describe('the agent that reads a team\'s existing tests', () => {
  it('says which check on the address a test makes, with its exact text (criterion 4)', async () => {
    const { body } = await buildExistingTestsSystemPrompt()
    for (const text of [
      'The address is exactly "/search?query=laptops"',
      'The address contains "/search"',
      'The address matches the pattern "/search$"',
      'The URL parameter "query" is "laptops"',
      'a check on the whole address is not a check on a part of it',
    ]) expect(body).toContain(text)
  })
})

describe("the app's own address", () => {
  it('is never in a pattern the agents are shown as an example', async () => {
    const planner = (await buildPlannerSystemPrompt(undefined, 'Chromium')).body
    expect(planner).toContain('{ "kind": "url_matches", "pattern": "/dashboard" }')
    expect(planner).not.toContain('app.com/dashboard')
  })

  it('is kept out of a regex, with the form to use, by both agents that write code', async () => {
    const generator = (await buildGeneratorSystemPrompt(undefined, 'Chromium')).body
    const healer = (await buildHealerSystemPrompt()).body
    for (const body of [generator, healer]) {
      expect(body).toContain("Never write the app's own address in a regex")
      expect(body).toContain(String.raw`await expect(page).toHaveURL(appUrl(/^\/employees(\?|$)/))`)
    }
    expect(generator).toContain(String.raw`\`^/search$\` is \`appUrl(/^\/search$/)\``.replace(/\\`/g, '`'))
  })
})
