/**
 * The agent instructions checker, the part that needs no browser.
 *
 * Builds every prompt that includes a shared block from its code default
 * (`_agentTexts.ts`) and checks two things:
 *
 *  - Each agent names only browser tools it is given: the planner's and
 *    generator's prompts against their allowlists, and the healer, which
 *    has no browser, none at all.
 *  - No shared rule is written again in one agent's own text. Each rule's
 *    key phrases (`sharedRuleKeys.ts`) are looked for in every prompt that
 *    includes its block, with the block taken out. A pointer that names a
 *    rule passes, because a key phrase is never a rule's name.
 *
 * Known false lines are listed one per line in `KNOWN_EXCEPTIONS`; any
 * other finding fails, and so does a listed one that is gone. The checks
 * that need the real browser server are in `agentInstructions.realRun.test.ts`.
 */
import { describe, expect, it } from 'vitest'
import { GENERATOR_MCP_ALLOWLIST } from '../../generator.js'
import { PLANNER_MCP_ALLOWLIST } from '../../planner.js'
import { BROWSER_OBSERVABILITY_KEYS, BROWSER_TOOLS_KEYS, PLAYWRIGHT_CODE_RULES_KEYS, SHARED_BLOCK_KEYS, UNTRUSTED_TEXT_KEYS } from '../sharedRuleKeys.js'
import { KNOWN_EXCEPTIONS, builtPrompts, contradictedFacts, copiedSharedRules, exampleCalls, namesOffAllowlist, unexplained } from './_agentTexts.js'
import { BROWSER_TOOL_FACTS, CHECKED_REPLY_TOOLS } from '../browserToolFacts.js'
import { BROWSER_TOOLS_PROMPT, FILL_TOOL_LOCATOR_FIELDS, browserToolFactLines, buildBrowserToolsBlock, locatorFieldsOf } from '../browserTools.js'
import { getFillFromTestDataTool } from '../../../mcp/tools/fillFromTestData.js'
import { APP_UNAVAILABLE_RULE, getReportAppUnavailableTool } from '../../../mcp/tools/reportAppUnavailable.js'
import { GENERATED_ID_EXCEPTION, GENERATED_ID_RULE, buildPlaywrightCodeRulesBlock } from '../playwrightCodeRules.js'
import { buildGeneratorSystemPrompt } from '../generator.js'
import { buildPlannerSystemPrompt } from '../planner.js'

const prompts = await builtPrompts()

describe('the agent instructions checker, without a browser', () => {
  it('builds every live system prompt, each with its blocks, the rule about outside text in all of them', () => {
    const blocksOf = Object.fromEntries(prompts.map(p => [p.name, p.sharedBlocks]))
    const U = UNTRUSTED_TEXT_KEYS.prompt
    expect(blocksOf).toEqual({
      'planner.system': [BROWSER_OBSERVABILITY_KEYS.prompt, BROWSER_TOOLS_KEYS.prompt, U],
      'generator.system': [PLAYWRIGHT_CODE_RULES_KEYS.prompt, BROWSER_TOOLS_KEYS.prompt, U],
      'healer.system': [PLAYWRIGHT_CODE_RULES_KEYS.prompt, U],
      'proposer.system': [BROWSER_OBSERVABILITY_KEYS.prompt, U],
      'proposer.existingTests': [U],
      'proposer.parts': [U],
      'refiner.system': [BROWSER_OBSERVABILITY_KEYS.prompt, U],
      'analyzer.failure_extraction.system': [U],
      'analyzer.generation_plan_extraction.system': [U],
      'analyzer.heal_extraction.system': [U],
      'hints.actionability_judge.system': [U],
      'scanner.classify.system': [U],
      'scanner.classify_with_search.system': [U],
      'scanner.usage_context.system': [U],
      'auditor.planner.system': [U],
      'auditor.generator.system': [U],
      'auditor.healer.system': [U],
      'auditor.hintAdoption.system': [U],
      'auditor.generatorHintAdoption.system': [U],
      'auditor.candidate.system': [U],
      'dedup.judge': [U],
    })
  })

  it('finds every browser tool each agent names among the tools it is given, and none in the healer', () => {
    // An empty list for the healer: it has no browser, so any name fails.
    const found = namesOffAllowlist(prompts, { planner: PLANNER_MCP_ALLOWLIST, generator: GENERATOR_MCP_ALLOWLIST, healer: new Set() })
    expect(unexplained('allowlist', found)).toEqual({ unexpected: [], gone: [] })
  })

  it('finds no shared rule written again in an agent\'s own text', () => {
    expect(unexplained('copied shared rule', copiedSharedRules(prompts, SHARED_BLOCK_KEYS))).toEqual({ unexpected: [], gone: [] })
  })

  it('lets a pointer that names a shared rule pass', () => {
    // The generator points at a shared rule by its name on purpose.
    const generator = prompts.find(p => p.agent === 'generator')!
    expect(generator.ownText).toContain('see "Assert what the next step needs" in the shared')
    expect(copiedSharedRules([generator], SHARED_BLOCK_KEYS)).toEqual([])
  })

  it('catches a rule copied into an agent\'s own text', () => {
    const healer = prompts.find(p => p.agent === 'healer')!
    const phrase = PLAYWRIGHT_CODE_RULES_KEYS.rules[0].keyPhrases[0]
    const copied = { ...healer, ownText: `${healer.ownText}\n${phrase.toUpperCase()}, as the rules say.` }
    expect(copiedSharedRules([copied], SHARED_BLOCK_KEYS).map(f => f.phrase)).toEqual([phrase])
  })
})

describe('the browser facts, without a browser', () => {
  it('checks the replies of every browser tool the planner or the generator is given', () => {
    const given = [...PLANNER_MCP_ALLOWLIST, ...GENERATOR_MCP_ALLOWLIST].filter(t => t.startsWith('browser_'))
    expect([...CHECKED_REPLY_TOOLS].sort()).toEqual([...new Set(given)].sort())
  })

  // Our browser client hands an image to the agent only as the text
  // "[image captured]", so a screenshot costs the agent a step and shows it
  // nothing. The tool comes back only together with a way for the agent to
  // see the image, and that change updates this test.
  it('gives neither the planner nor the generator the screenshot tool, whose image they cannot see', () => {
    expect(PLANNER_MCP_ALLOWLIST.has('browser_take_screenshot')).toBe(false)
    expect(GENERATOR_MCP_ALLOWLIST.has('browser_take_screenshot')).toBe(false)
  })

  it.each(Object.keys(BROWSER_TOOL_FACTS))('%s names the phrases that contradict it, and each one is caught', (id) => {
    const fact = BROWSER_TOOL_FACTS[id as keyof typeof BROWSER_TOOL_FACTS]
    expect(fact.contradictedBy.length).toBeGreaterThan(0)
    for (const phrase of fact.contradictedBy) {
      const found = contradictedFacts([{ source: 'planner prompt', text: `Note: ${phrase.toUpperCase()}.` }], BROWSER_TOOL_FACTS)
      expect(found.map(f => f.phrase)).toContain(phrase)
    }
  })
})

describe('reading example calls', () => {
  it('reads a call with a brace or parenthesis inside a string, and a space before its close', () => {
    expect(exampleCalls("Type it: browser_type({ text: '}' }) then browser_click({ target: '#go' } ) and browser_evaluate({ function: '() => (1)' })")).toEqual([
      { call: "browser_type({ text: '}' })", tool: 'browser_type', fields: ['text'] },
      { call: "browser_click({ target: '#go' } )", tool: 'browser_click', fields: ['target'] },
      { call: "browser_evaluate({ function: '() => (1)' })", tool: 'browser_evaluate', fields: ['function'] },
    ])
  })
})

describe('the known exceptions', () => {
  it('fails on a listed exception that is no longer found, so it is removed when the text is fixed', () => {
    const listed = [{ finding: 'F0', check: 'allowlist' as const, source: 'planner prompt', phrase: 'browser_gone' }]
    expect(unexplained('allowlist', [], listed).gone).toEqual([
      'F0: allowlist | planner prompt | browser_gone is no longer found; remove it from KNOWN_EXCEPTIONS',
    ])
  })

  it('lists each exception once, one name, call or phrase per line', () => {
    const keys = KNOWN_EXCEPTIONS.map(k => `${k.check} | ${k.source} | ${k.phrase}`)
    expect(new Set(keys).size).toBe(keys.length)
  })
})

describe('the browser tools block', () => {
  // Each agent's prompt, built with the setting off and on.
  const built = Promise.all([false, true].flatMap(inline => [
    buildPlannerSystemPrompt(undefined, 'Chromium', { inlineActionSnapshots: inline }).then(p => ({ agent: 'planner', inline, p })),
    buildGeneratorSystemPrompt(undefined, 'Chromium', { inlineActionSnapshots: inline }).then(p => ({ agent: 'generator', inline, p })),
  ]))

  it('is in the planner\'s and the generator\'s prompts exactly once, word for word, with the setting off and on', async () => {
    for (const { agent, inline, p } of await built) {
      const block = (await buildBrowserToolsBlock(inline)).block.trim()
      expect(p.body.split(block), `${agent}, inline ${inline}`).toHaveLength(2)
      expect(p.additionalSources?.map(s => s.name), agent).toContain(BROWSER_TOOLS_PROMPT)
    }
  })

  // The stop rule is one sentence, shared with the tool's description, so
  // the two never disagree. Removing the section or rewording it by hand
  // fails here, in both prompts.
  it('holds the stop rule for a setup page once in each prompt, the words the tool\'s description uses', async () => {
    const count = (text: string) => text.split(APP_UNAVAILABLE_RULE).length - 1
    expect(getReportAppUnavailableTool().function.description).toContain(APP_UNAVAILABLE_RULE)
    for (const { agent, inline, p } of await built) {
      expect(count(p.body), `${agent}, inline ${inline}`).toBe(1)
      const block = (await buildBrowserToolsBlock(inline)).block
      expect(count(p.body.replace(block.trim(), '')), `${agent} own text`).toBe(0)
    }
    const { block } = await buildBrowserToolsBlock(false)
    expect(count(block.replace(APP_UNAVAILABLE_RULE, ''))).toBe(0)
  })

  it('catches the stop rule copied into the planner\'s or the generator\'s own text', () => {
    const phrase = BROWSER_TOOLS_KEYS.rules.find(r => r.name === "When the page isn't the app")!.keyPhrases[0]
    expect(APP_UNAVAILABLE_RULE).toContain(phrase)
    for (const agent of ['planner', 'generator'] as const) {
      const p = prompts.find(b => b.agent === agent)!
      const copied = { ...p, ownText: `${p.ownText}\n${phrase}.` }
      expect(copiedSharedRules([copied], SHARED_BLOCK_KEYS).map(f => f.phrase), agent).toEqual([phrase])
    }
  })

  it('holds every line rendered from the browser facts, with the setting off and on', async () => {
    for (const inline of [false, true]) {
      const { block } = await buildBrowserToolsBlock(inline)
      for (const line of browserToolFactLines(inline)) expect(block, line).toContain(line)
    }
  })

  it('fails on a fact line deleted or changed in the block', async () => {
    const { block } = await buildBrowserToolsBlock(false)
    const [line] = browserToolFactLines(false)
    const missing = (text: string) => browserToolFactLines(false).filter(l => !text.includes(l))
    expect(missing(block)).toEqual([])
    expect(missing(block.replace(line, ''))).toEqual([line])
    expect(missing(block.replace(line, line.replace('`browser_click`', 'clicking')))).toEqual([line])
  })

  it('gives each setting its own reply rule, and none of the other\'s', async () => {
    const [off, on] = await Promise.all([buildBrowserToolsBlock(false), buildBrowserToolsBlock(true)])
    expect(off.block).toContain("No action's reply carries the page's element tree")
    expect(off.block).not.toContain('shows you the page in its reply')
    expect(on.block).toContain('shows you the page in its reply')
    expect(on.block).not.toContain("No action's reply carries")
  })

  it('builds both blocks\' id exception on one phrase, and gives the generator the full id rule once', async () => {
    const count = (text: string, part: string) => text.split(part).length - 1
    expect(count((await buildBrowserToolsBlock(false)).block, GENERATED_ID_EXCEPTION)).toBe(1)
    expect(count((await buildPlaywrightCodeRulesBlock()).block, GENERATED_ID_EXCEPTION)).toBe(1)
    for (const { agent, inline, p } of await built) {
      expect(count(p.body, GENERATED_ID_RULE), `${agent}, inline ${inline}`).toBe(agent === 'generator' ? 1 : 0)
      expect(count(p.body, GENERATED_ID_EXCEPTION), `${agent}, inline ${inline}`).toBe(agent === 'generator' ? 2 : 1)
    }
  })

  // The sentence names each fill tool's locator fields from its schema, so
  // a field that leaves the schema leaves the sentence, and this fails.
  it('names the fill tools\' locator fields from their schemas', async () => {
    expect(FILL_TOOL_LOCATOR_FIELDS).toEqual([
      { tool: 'fill_login_step', fields: ['selectors', 'submit'] },
      { tool: 'fill_from_test_data', fields: ['selector'] },
    ])
    const tool = getFillFromTestDataTool()
    const { selector: _gone, ...rest } = tool.function.parameters.properties
    expect(locatorFieldsOf({ function: { ...tool.function, parameters: { properties: rest } } }).fields).toEqual([])
    const { block } = await buildBrowserToolsBlock(false)
    expect(block).toContain('`fill_from_test_data` in `selector`')
    expect(block).toContain('A ref such as `e12` matches nothing there.')
  })

  // A results list that was showing before the search passes when the
  // search does nothing, so neither agent is told to check one.
  it('tells both agents a check must change with the action', async () => {
    for (const { agent, inline, p } of await built) {
      expect(p.body, `${agent}, inline ${inline}`).toContain('already showing before the search')
      expect(p.body, `${agent}, inline ${inline}`).not.toMatch(/results container is visible/i)
    }
  })

  it('reads an id only with one browser_evaluate call, and the generator is told no other way', async () => {
    const generator = (await built).find(b => b.agent === 'generator' && !b.inline)!.p.body
    expect(generator.match(/browser_evaluate\(/g)).toHaveLength(1)
    expect(generator).not.toMatch(/confirmed the id|an id you have confirmed|snapshot shows an element with an/i)
  })
})

describe('the shared rules and their key phrases', () => {
  it.each(SHARED_BLOCK_KEYS.map(k => [k.prompt, k] as const))('%s: every key phrase is in its block', async (_name, keys) => {
    const { block } = await keys.build()
    for (const rule of keys.rules) {
      expect(rule.keyPhrases.length, rule.name).toBeGreaterThanOrEqual(1)
      expect(rule.keyPhrases.length, rule.name).toBeLessThanOrEqual(2)
      for (const phrase of rule.keyPhrases) expect(block.toLowerCase(), `${rule.name}: ${phrase}`).toContain(phrase.toLowerCase())
    }
  })

  it('never uses a rule\'s name as one of its key phrases, so a pointer to a rule never reads as a copy', () => {
    const names = SHARED_BLOCK_KEYS.flatMap(k => k.rules.map(r => r.name.toLowerCase()))
    for (const keys of SHARED_BLOCK_KEYS) {
      for (const rule of keys.rules) {
        for (const phrase of rule.keyPhrases.map(p => p.toLowerCase())) {
          for (const name of names) {
            expect(name.includes(phrase) || phrase.includes(name), `"${phrase}" and the rule name "${name}"`).toBe(false)
          }
        }
      }
    }
  })

  it('names a rule for every section heading in each block', async () => {
    // A new section with no entry here would go unchecked.
    for (const keys of SHARED_BLOCK_KEYS) {
      const { block } = await keys.build()
      const outsideCode = block.split(/```[\s\S]*?```/).join('')
      const headings = [...outsideCode.matchAll(/^#{1,3} (.+?)(?: \(Critical\))?$/gm)].map(m => m[1].toLowerCase())
      const names = keys.rules.map(r => r.name.toLowerCase())
      const groups = keys.groups.map(g => g.toLowerCase())
      for (const heading of headings) {
        expect(groups.includes(heading) || names.some(n => heading.startsWith(n)), `${keys.prompt}: no rule for "${heading}"`).toBe(true)
      }
    }
  })
})
