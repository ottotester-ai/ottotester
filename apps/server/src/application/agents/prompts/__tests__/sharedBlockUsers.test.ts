/**
 * Pins which agents use each shared block, the list the prompt screens
 * show as "Used by".
 *
 * The list is read from what each agent's prompt builder reports it
 * mixed in (`sharedBlockUsers`). These tests check it three ways, each
 * independent of the others: against exact names, against the built
 * prompt text, and against the source code, so a function that calls a
 * shared block's builder without being in the builder list fails here.
 *
 * The builders read the prompt store, which serves each registered code
 * default when there is no database connection, as the agent
 * instructions checker relies on too.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ComposedPrompt } from '../promptComposer.js'
import {
  BROWSER_OBSERVABILITY_KEYS,
  BROWSER_TOOLS_KEYS,
  PLAYWRIGHT_CODE_RULES_KEYS,
  SHARED_BLOCK_AGENT_BUILDERS,
  SHARED_BLOCK_KEYS,
  UNTRUSTED_TEXT_KEYS,
  sharedBlockUsers,
} from '../sharedRuleKeys.js'
import { builtPrompts } from './_agentTexts.js'

// The real healer builder, unless a test swaps in its own.
const healerOverride = vi.hoisted(() => ({ build: null as null | (() => Promise<ComposedPrompt>) }))
vi.mock('../healer.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../healer.js')>()
  return {
    ...real,
    buildHealerSystemPrompt: (...args: Parameters<typeof real.buildHealerSystemPrompt>) =>
      healerOverride.build ? healerOverride.build() : real.buildHealerSystemPrompt(...args),
  }
})

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')

/** Every source file outside tests, relative to `src/`. */
function sourceFiles(dir = SRC): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === '__tests__' || entry.name === 'node_modules' ? [] : sourceFiles(full)
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path.relative(SRC, full)] : []
  })
}

describe('sharedBlockUsers', () => {
  it('names the agents that use each shared block', async () => {
    const { users, unread } = await sharedBlockUsers()
    expect(users.get(BROWSER_OBSERVABILITY_KEYS.prompt)).toEqual(['planner', 'proposer', 'refiner'])
    expect(users.get(PLAYWRIGHT_CODE_RULES_KEYS.prompt)).toEqual(['generator', 'healer'])
    expect(users.get(BROWSER_TOOLS_KEYS.prompt)).toEqual(['planner', 'generator'])
    // Every agent, each once, though several build more than one prompt.
    expect(users.get(UNTRUSTED_TEXT_KEYS.prompt)).toEqual(['planner', 'generator', 'healer', 'proposer', 'refiner', 'analyzer', 'scanner', 'auditor', 'dedupJudge'])
    expect(unread).toEqual([])
  })

  it('lists every shared block, even one no agent uses', async () => {
    const { users } = await sharedBlockUsers()
    for (const keys of SHARED_BLOCK_KEYS) expect(users.has(keys.prompt)).toBe(true)
  })

  it('agrees with the text of every built prompt', async () => {
    const { users } = await sharedBlockUsers()
    const prompts = await builtPrompts()
    for (const keys of SHARED_BLOCK_KEYS) {
      const inText = [...new Set(prompts.filter(p => p.sharedBlocks.includes(keys.prompt)).map(p => p.agent))]
      expect(users.get(keys.prompt), keys.prompt).toEqual(inText)
    }
  })

  it('has every function that calls a shared block\'s builder in the builder list', () => {
    const builders = new Set(SHARED_BLOCK_AGENT_BUILDERS.map(b => b.builder.name))
    for (const keys of SHARED_BLOCK_KEYS) {
      // Read from the block's own entry, so a block added later is covered.
      const callers = callersOf(keys.build.name)
      expect(callers.length, `${keys.build.name} is called nowhere`).toBeGreaterThan(0)
      for (const { file, fn } of callers) {
        expect(builders, `${fn} in ${file} calls ${keys.build.name}, so it belongs in SHARED_BLOCK_AGENT_BUILDERS`).toContain(fn)
      }
    }
  })
})

/** Every call to the function `name` in the source, with the function it
 * is made from: a declared function, a method, or a function assigned to
 * a name. A call made outside any function is reported as `(top level)`. */
function callersOf(name: string): Array<{ file: string; fn: string }> {
  const out: Array<{ file: string; fn: string }> = []
  for (const file of sourceFiles()) {
    const text = fs.readFileSync(path.join(SRC, file), 'utf8')
    if (!text.includes(name)) continue
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) {
        out.push({ file, fn: enclosingFunction(node) })
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return out
}

function enclosingFunction(node: ts.Node): string {
  for (let n = node.parent; n; n = n.parent) {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) return n.name.getText()
    if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && ts.isVariableDeclaration(n.parent)) return n.parent.name.getText()
  }
  return '(top level)'
}

describe('sharedBlockUsers, when an agent\'s prompt can\'t be built', () => {
  afterEach(() => { healerOverride.build = null })

  it('lists the others, and names that agent as unread', async () => {
    healerOverride.build = async () => { throw new Error('the healer prompt has a broken {{token}}') }
    const { users, unread } = await sharedBlockUsers()
    expect(users.get(PLAYWRIGHT_CODE_RULES_KEYS.prompt)).toEqual(['generator'])
    expect(users.get(BROWSER_OBSERVABILITY_KEYS.prompt)).toEqual(['planner', 'proposer', 'refiner'])
    expect(unread).toEqual(['healer'])
  })
})

describe('sharedBlockUsers, for an agent whose own text copies a block', () => {
  afterEach(() => { healerOverride.build = null })

  it('doesn\'t count the copy as using the block', async () => {
    const { block } = await PLAYWRIGHT_CODE_RULES_KEYS.build()
    // A healer prompt that carries the block's words but didn't mix the
    // block in, so it reports no extra source.
    healerOverride.build = async () => ({ name: 'healer.system', version: 1, versionId: null, body: `Healer.\n${block}` })
    const { users } = await sharedBlockUsers()
    expect(users.get(PLAYWRIGHT_CODE_RULES_KEYS.prompt)).toEqual(['generator'])
  })
})
