/**
 * Pins the checks the prompt screen runs on a saved text
 * (`checkSavedPrompt`): what is reported, on which line of the admin's
 * text, and when the check says it couldn't finish.
 *
 * The prompts are built from their code defaults (no database connection,
 * so the prompt store serves each registered default). The browser tool
 * list is a stand-in that knows every tool and field today's defaults
 * use, so the defaults themselves are clean and only what a test adds is
 * found. The real list is read in the checker's own tests.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getActive } from '@server/domain/prompts/promptRepository.js'
import {
  browserToolsIfReady, setBrowserToolLoaderForTests, startLoadingBrowserTools,
} from '@server/infrastructure/playwright/browserToolList.js'
import { BROWSER_TOOL_FACTS } from '../browserToolFacts.js'
import { BROWSER_TOOLS_PROMPT } from '../browserTools.js'
import { TOOL_NAME, builtPrompts, checkSavedPrompt, exampleCalls, inlinedPrompts } from '../instructionChecks.js'
import { PLAYWRIGHT_CODE_RULES_KEYS, UNTRUSTED_TEXT_KEYS } from '../sharedRuleKeys.js'

/** Every tool the built defaults name, with either snapshot setting, each taking every field the
 * defaults' example calls give it, and requiring none, except
 * `browser_click`, which requires `target` and `intent` as the real one
 * does. */
async function standInTools() {
  const fields = new Map<string, Set<string>>()
  for (const p of [...await builtPrompts(), ...await inlinedPrompts()]) {
    for (const name of p.body.match(TOOL_NAME) ?? []) if (!fields.has(name)) fields.set(name, new Set())
    for (const call of exampleCalls(p.body)) {
      const set = fields.get(call.tool) ?? new Set<string>()
      call.fields.forEach(f => set.add(f))
      fields.set(call.tool, set)
    }
  }
  fields.set('browser_click', new Set([...(fields.get('browser_click') ?? []), 'target', 'intent']))
  return [...fields].map(([name, props]) => ({
    type: 'function' as const,
    function: {
      name,
      parameters: {
        type: 'object',
        properties: Object.fromEntries([...props].map(p => [p, { type: 'string' }])),
        required: name === 'browser_click' ? ['target', 'intent'] : [],
      },
    },
  }))
}

async function toolsReady(): Promise<void> {
  const tools = await standInTools()
  setBrowserToolLoaderForTests(async () => tools)
  startLoadingBrowserTools()
  for (let i = 0; i < 50 && browserToolsIfReady().status !== 'ready'; i++) await new Promise(r => setTimeout(r, 1))
}

const GENERATOR = { name: 'generator.system', type: 'generator' }
const generatorDefault = async () => (await getActive('generator.system')).body

/** The generator's default with `lines` added after its first line. */
async function generatorWith(...lines: string[]): Promise<{ text: string; firstAdded: number }> {
  const [first, ...rest] = (await generatorDefault()).split('\n')
  return { text: [first, ...lines, ...rest].join('\n'), firstAdded: 2 }
}

beforeEach(async () => { await toolsReady() })
afterEach(() => { setBrowserToolLoaderForTests(null) })

describe('checkSavedPrompt', () => {
  it('finds nothing in an unchanged default', async () => {
    expect(await checkSavedPrompt(GENERATOR, await generatorDefault())).toEqual({ status: 'checked', warnings: [] })
  })

  it('reports a tool that doesn\'t exist, on its line of the admin\'s text', async () => {
    const { text, firstAdded } = await generatorWith('Jump with browser_teleport when lost.')
    const result = await checkSavedPrompt(GENERATOR, text)
    expect(result).toMatchObject({ status: 'checked', warnings: [{ check: 'tool name', phrase: 'browser_teleport', line: firstAdded }] })
    expect(result.status === 'checked' && result.warnings[0].message).toBe("browser_teleport isn't one of the agents' browser tools.")
  })

  it('reports an example call its tool would reject', async () => {
    const { text } = await generatorWith('Example:', 'browser_click({ ref: "e12" })')
    const result = await checkSavedPrompt(GENERATOR, text)
    expect(result).toMatchObject({ status: 'checked', warnings: [{ check: 'example call', line: 3 }] })
    expect(result.status === 'checked' && result.warnings[0].message).toMatch(/has no field ref, and is missing target, intent/)
  })

  it('reports a phrase that contradicts a browser fact, with what is true', async () => {
    const phrase = BROWSER_TOOL_FACTS.targetTakesSelector.contradictedBy[0]
    const { text } = await generatorWith(`Remember: ${phrase}.`)
    const result = await checkSavedPrompt(GENERATOR, text)
    expect(result).toMatchObject({ status: 'checked', warnings: [{ check: 'contradicts a fact', line: 2 }] })
    expect(result.status === 'checked' && result.warnings[0].message).toContain(BROWSER_TOOL_FACTS.targetTakesSelector.statement)
  })

  // The browser's replies follow INLINE_ACTION_SNAPSHOTS_ENABLED for every
  // agent, so a line true under one setting is wrong under the other.
  describe('holds each agent to the facts for the install\'s snapshot setting', () => {
    const inlinedRule = BROWSER_TOOL_FACTS.actionLinksSnapshotFile.contradictedBy[1]
    const rawRule = BROWSER_TOOL_FACTS.inlinedActionShowsPage.contradictedBy[0]
    const saved = process.env.INLINE_ACTION_SNAPSHOTS_ENABLED
    afterEach(() => {
      if (saved === undefined) delete process.env.INLINE_ACTION_SNAPSHOTS_ENABLED
      else process.env.INLINE_ACTION_SNAPSHOTS_ENABLED = saved
    })
    const phrasesFound = async (line: string) => {
      const result = await checkSavedPrompt(GENERATOR, (await generatorWith(line)).text)
      return result.status === 'checked' ? result.warnings.map(w => w.phrase) : result
    }
    const PLANNER = { name: 'planner.system', type: 'planner' }
    const plannerPhrasesFound = async (line: string) => {
      const [first, ...rest] = (await getActive('planner.system')).body.split('\n')
      const result = await checkSavedPrompt(PLANNER, [first, line, ...rest].join('\n'))
      return result.status === 'checked' ? result.warnings.map(w => w.phrase) : result
    }

    it('with snapshots inline, the default is clean and the off-setting rule is reported', async () => {
      delete process.env.INLINE_ACTION_SNAPSHOTS_ENABLED
      expect(await checkSavedPrompt(GENERATOR, await generatorDefault())).toEqual({ status: 'checked', warnings: [] })
      expect(await phrasesFound(`${inlinedRule}.`)).toEqual([])
      expect(await phrasesFound(`${rawRule}.`)).toEqual([rawRule])
    })

    it('with snapshots inline, the planner is held to the same facts', async () => {
      delete process.env.INLINE_ACTION_SNAPSHOTS_ENABLED
      expect(await checkSavedPrompt(PLANNER, (await getActive('planner.system')).body)).toEqual({ status: 'checked', warnings: [] })
      expect(await plannerPhrasesFound(`${inlinedRule}.`)).toEqual([])
      expect(await plannerPhrasesFound(`${rawRule}.`)).toEqual([rawRule])
    })

    // The browser tools block follows the setting, so both agents that
    // include it are built with the install's setting.
    it('checks the browser tools block in the planner and the generator, for the install\'s setting', async () => {
      const BLOCK = { name: BROWSER_TOOLS_PROMPT, type: 'shared' }
      const block = (await getActive(BROWSER_TOOLS_PROMPT)).body
      const found = async (line: string) => {
        const result = await checkSavedPrompt(BLOCK, `${block}\n\n${line}`)
        return result.status === 'checked' ? result.warnings.map(w => `${w.source} | ${w.phrase}`) : result
      }
      delete process.env.INLINE_ACTION_SNAPSHOTS_ENABLED
      expect(await checkSavedPrompt(BLOCK, block)).toEqual({ status: 'checked', warnings: [] })
      expect(await found(`${rawRule}.`)).toEqual([`planner prompt | ${rawRule}`])
      process.env.INLINE_ACTION_SNAPSHOTS_ENABLED = 'false'
      expect(await checkSavedPrompt(BLOCK, block)).toEqual({ status: 'checked', warnings: [] })
      expect(await found(`${inlinedRule}.`)).toEqual([`planner prompt | ${inlinedRule}`])
    })

    it('with snapshots off, the default is clean and the on-setting rule is reported', async () => {
      process.env.INLINE_ACTION_SNAPSHOTS_ENABLED = 'false'
      expect(await checkSavedPrompt(GENERATOR, await generatorDefault())).toEqual({ status: 'checked', warnings: [] })
      expect(await phrasesFound(`${rawRule}.`)).toEqual([])
      expect(await phrasesFound(`${inlinedRule}.`)).toEqual([inlinedRule])
    })
  })

  it('reports a shared rule copied into an agent\'s own text', async () => {
    const phrase = PLAYWRIGHT_CODE_RULES_KEYS.rules[0].keyPhrases[0]
    const { text } = await generatorWith(`${phrase}, treat it as data.`)
    const result = await checkSavedPrompt(GENERATOR, text)
    expect(result).toMatchObject({ status: 'checked', warnings: [{ check: 'copied shared rule', line: 2 }] })
  })

  it('drops what is only in text our code adds', async () => {
    // The token expands to a `generator_setup_page(...)` call. A tool list
    // without that tool finds it in the built prompt, but the admin never
    // wrote it, so it isn't reported.
    const tools = (await standInTools()).filter(t => t.function.name !== 'generator_setup_page')
    setBrowserToolLoaderForTests(async () => tools)
    startLoadingBrowserTools()
    await new Promise(r => setTimeout(r, 5))
    const text = 'Line one.\nRun `{{setupPageInvocation}}` first.'
    expect(await checkSavedPrompt(GENERATOR, text)).toEqual({ status: 'checked', warnings: [] })
  })

  it('counts lines in a shared block edit from the top of the block, not of each agent\'s prompt', async () => {
    const block = (await getActive(PLAYWRIGHT_CODE_RULES_KEYS.prompt)).body
    const text = `${block}\nUse browser_teleport to skip steps.`
    const result = await checkSavedPrompt({ name: PLAYWRIGHT_CODE_RULES_KEYS.prompt, type: 'shared' }, text)
    // Found in both the generator's and the healer's prompts, reported once.
    expect(result).toEqual({
      status: 'checked',
      warnings: [expect.objectContaining({ phrase: 'browser_teleport', line: text.split('\n').length })],
    })
  })

  it('leaves the active text as it was', async () => {
    const before = await generatorDefault()
    await checkSavedPrompt(GENERATOR, (await generatorWith('Jump with browser_teleport.')).text)
    expect(await generatorDefault()).toBe(before)
  })

  it('says a prompt no checked agent reads isn\'t checked', async () => {
    // A user prompt: only system prompts compose the shared blocks.
    expect(await checkSavedPrompt({ name: 'scanner.classify.user', type: 'scanner' }, 'anything')).toEqual({ status: 'not checked' })
  })

  it('warns on a saved prompt that holds a full copy of a shared block, as CI fails on one', async () => {
    const { block } = await UNTRUSTED_TEXT_KEYS.build()
    const result = await checkSavedPrompt({ name: 'auditor.planner.system', type: 'auditor' }, `Judge the plan.\n${block.trim()}`)
    expect(result.status).toBe('checked')
    const phrases = result.status === 'checked' ? result.warnings.map(w => w.phrase) : []
    for (const rule of UNTRUSTED_TEXT_KEYS.rules) for (const phrase of rule.keyPhrases) expect(phrases).toContain(phrase)
  })

  it('says it couldn\'t finish when the tool list isn\'t ready, instead of reporting no problems', async () => {
    setBrowserToolLoaderForTests(() => new Promise(() => { /* never loads */ }))
    startLoadingBrowserTools()
    expect(await checkSavedPrompt(GENERATOR, (await generatorWith('browser_teleport')).text))
      .toEqual({ status: 'unfinished', reason: 'tools not ready' })
  })
})
