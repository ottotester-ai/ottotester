/**
 * The agent instructions checks: what our checker finds wrong in what an
 * agent is told about the browser tools.
 *
 * Two places run them. CI runs them on the code defaults of every agent
 * prompt, our tool descriptions and the hint text, and fails on anything
 * not listed as a known exception (the checker's tests). The prompt screen
 * runs them on a text an admin saves, and shows what they find as
 * warnings. So they live here, outside the tests, and the tests import
 * them; a second copy would drift from this one.
 *
 * Each check is a pure function of the texts it is given, returning one
 * finding per wrong name, call or phrase. `checkSavedPrompt`, at the end,
 * runs them on one saved text, as the agents would get it. Lives beside `sharedRuleKeys.ts`
 * rather than in it: that file says what each shared block holds and who
 * uses it, and this one says what is wrong with a text.
 */
import ts from 'typescript'
import { withPromptOverride } from '@server/domain/prompts/promptRepository.js'
import { browserToolsIfReady } from '@server/infrastructure/playwright/browserToolList.js'
import type { PlaywrightMcpClient } from '@server/infrastructure/playwright/mcpClient.js'
import { resolveInlineActionSnapshots } from '../resolveAgentConfig.js'
import { BROWSER_TOOL_FACTS, factsFor, type BrowserToolFactId } from './browserToolFacts.js'
import { buildGeneratorSystemPrompt } from './generator.js'
import { buildPlannerSystemPrompt } from './planner.js'
import {
  SHARED_BLOCK_AGENT_BUILDERS, SHARED_BLOCK_KEYS, sharedBlockUsers, type SharedBlockAgent, type SharedBlockKeys,
} from './sharedRuleKeys.js'

export type AgentName = SharedBlockAgent

export interface BuiltPrompt {
  agent: AgentName
  /** The agent's own prompt, by registered name (`generator.system`). */
  name: string
  /** The full system prompt, as the agent is given it. */
  body: string
  /** The shared blocks it includes, by registered prompt name. */
  sharedBlocks: string[]
  /** The prompt with each shared block it includes taken out: the text
   * written for this agent alone. */
  ownText: string
}

/** A text the checker reads, with where it came from for the failure
 * message. */
export interface CheckedText {
  source: string
  text: string
}

/** Every prompt that includes a shared block, fully built, from the one
 * list of their builders (`SHARED_BLOCK_AGENT_BUILDERS`). */
export async function builtPrompts(): Promise<BuiltPrompt[]> {
  const blocks = new Map<string, string>()
  for (const keys of SHARED_BLOCK_KEYS) blocks.set(keys.prompt, (await keys.build()).block.trim())
  const built: Array<[AgentName, string, string]> = []
  for (const b of SHARED_BLOCK_AGENT_BUILDERS) {
    const composed = await b.build()
    built.push([b.agent, composed.name, composed.body])
  }
  return built.map(([agent, name, body]) => {
    const sharedBlocks = [...blocks].filter(([, text]) => body.includes(text)).map(([block]) => block)
    // Only the copy the builder added comes out. The builders add each
    // block after the agent's own words, so that is the last one; a second,
    // full copy written into the agent's own text stays, and the copy check
    // finds it.
    let ownText = body
    for (const block of sharedBlocks) {
      const text = blocks.get(block)!
      const at = ownText.lastIndexOf(text)
      ownText = ownText.slice(0, at) + ownText.slice(at + text.length)
    }
    return { agent, name, body, sharedBlocks, ownText }
  })
}

export type CheckName = 'tool name' | 'allowlist' | 'example call' | 'contradicts a fact' | 'copied shared rule'

export interface Finding {
  check: CheckName
  /** Where: `generator prompt`, `tool make_sample_file`, `hint 1 (syntax)`. */
  source: string
  /** The exact name, call or phrase found. */
  phrase: string
  /** Why it is wrong, for the failure message. */
  detail?: string
}


/** A tool name as prompts write it: one of the browser server's prefixes
 * and at least one letter, so a bare `browser_` mention doesn't count. */
export const TOOL_NAME = /\b(?:browser|planner|generator)_[a-z][a-z_]*/g

/** Criterion 1: every tool name is on the running server's list. */
export function unknownToolNames(texts: CheckedText[], serverTools: ReadonlySet<string>): Finding[] {
  const found: Finding[] = []
  for (const { source, text } of texts) {
    for (const name of new Set(text.match(TOOL_NAME) ?? [])) {
      if (!serverTools.has(name)) found.push({ check: 'tool name', source, phrase: name, detail: 'the browser server has no tool by this name' })
    }
  }
  return found
}

export interface ToolSchema {
  properties: ReadonlySet<string>
  required: ReadonlySet<string>
}

/** The schemas the agents are shown, by tool name. */
export function schemasOf(sdkTools: ReturnType<PlaywrightMcpClient['getSdkToolSchemas']>): Map<string, ToolSchema> {
  const out = new Map<string, ToolSchema>()
  for (const t of sdkTools) {
    if (!('function' in t)) continue
    const p = (t.function.parameters ?? {}) as { properties?: Record<string, unknown>; required?: string[] }
    out.set(t.function.name, { properties: new Set(Object.keys(p.properties ?? {})), required: new Set(p.required ?? []) })
  }
  return out
}

/** The example calls written as `name({ ... })` in a text, each with the
 * field names its object holds. The TypeScript scanner finds where each
 * call ends, so a brace or bracket inside a string, or a space before the
 * closing parenthesis, reads right, and the parser reads the fields, as the
 * auditor's script scan does. */
export function exampleCalls(text: string): Array<{ call: string; tool: string; fields: string[] }> {
  const out: Array<{ call: string; tool: string; fields: string[] }> = []
  const start = /\b((?:browser|planner|generator)_[a-z][a-z_]*)\(\s*\{/g
  for (let m = start.exec(text); m; m = start.exec(text)) {
    const open = m.index + m[1].length
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text.slice(open))
    let depth = 0
    let close = -1
    for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
      if (token === ts.SyntaxKind.OpenParenToken) depth++
      else if (token === ts.SyntaxKind.CloseParenToken && --depth === 0) { close = open + scanner.getTokenEnd(); break }
    }
    if (close < 0) continue
    const call = text.slice(m.index, close)
    const file = ts.createSourceFile('call.ts', call, ts.ScriptTarget.Latest)
    const expr = (file.statements[0] as ts.ExpressionStatement | undefined)?.expression
    const obj = expr && ts.isCallExpression(expr) ? expr.arguments[0] : undefined
    if (!obj || !ts.isObjectLiteralExpression(obj)) continue
    const fields = obj.properties.map(p => (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : '')).filter(Boolean)
    out.push({ call, tool: m[1], fields })
  }
  return out
}

/** Criterion 3: every example call matches the schema the agent is shown,
 * required fields included. A call to an unknown tool is criterion 1's. */
export function callsOffSchema(texts: CheckedText[], schemas: ReadonlyMap<string, ToolSchema>): Finding[] {
  const found: Finding[] = []
  for (const { source, text } of texts) {
    for (const { call, tool, fields } of exampleCalls(text)) {
      const schema = schemas.get(tool)
      if (!schema) continue
      const unknown = fields.filter(f => !schema.properties.has(f))
      const missing = [...schema.required].filter(f => !fields.includes(f))
      if (unknown.length || missing.length) {
        const detail = [unknown.length ? `no field ${unknown.join(', ')}` : '', missing.length ? `missing ${missing.join(', ')}` : ''].filter(Boolean).join('; ')
        found.push({ check: 'example call', source, phrase: call, detail })
      }
    }
  }
  return found
}

/** Criterion 5: no text says the opposite of a fact. */
export function contradictedFacts(texts: CheckedText[], facts: Record<string, { contradictedBy: readonly string[] }>): Finding[] {
  const found: Finding[] = []
  for (const { source, text } of texts) {
    const lower = text.toLowerCase()
    for (const [id, fact] of Object.entries(facts)) {
      for (const phrase of fact.contradictedBy) {
        if (lower.includes(phrase.toLowerCase())) found.push({ check: 'contradicts a fact', source, phrase, detail: `says the opposite of the fact ${id}` })
      }
    }
  }
  return found
}

/** Criterion 6: no shared rule's key phrase in the own text of a prompt
 * that includes its block. A pointer that names the rule passes, because
 * a key phrase is never a rule's name. */
export function copiedSharedRules(prompts: BuiltPrompt[], blocks: readonly SharedBlockKeys[]): Finding[] {
  const found: Finding[] = []
  for (const p of prompts) {
    const own = p.ownText.toLowerCase()
    for (const block of blocks) {
      if (!p.sharedBlocks.includes(block.prompt)) continue
      for (const rule of block.rules) {
        for (const phrase of rule.keyPhrases) {
          if (own.includes(phrase.toLowerCase())) found.push({ check: 'copied shared rule', source: `${p.agent} prompt`, phrase, detail: `a copy of "${rule.name}" from ${block.prompt}` })
        }
      }
    }
  }
  return found
}

/** The agents whose instructions follow `INLINE_ACTION_SNAPSHOTS_ENABLED`:
 * the generator's own reply rules, and the browser tools block the planner
 * and the generator both include. `SHARED_BLOCK_AGENT_BUILDERS` builds them
 * with it off, so the list doesn't change with the environment; this builds
 * them with it on. One list, so the checker and the prompt screen check the
 * same prompts. */
const FOLLOWS_INLINE_SETTING = { planner: buildPlannerSystemPrompt, generator: buildGeneratorSystemPrompt } as const

/** The prompts that follow the setting, built with action snapshots inline. */
export async function inlinedPrompts(): Promise<Array<{ agent: AgentName; body: string }>> {
  const out: Array<{ agent: AgentName; body: string }> = []
  for (const [agent, build] of Object.entries(FOLLOWS_INLINE_SETTING) as Array<[AgentName, typeof buildPlannerSystemPrompt]>) {
    out.push({ agent, body: (await build(undefined, 'Chromium', { inlineActionSnapshots: true })).body })
  }
  return out
}

// ── A saved prompt ─────────────────────────────────────────────────────

/** A finding in a text an admin saved, with the line of that text it is
 * on. */
export interface PromptWarning extends Finding {
  /** 1-based line of the saved text. */
  line: number
  /** What is wrong, in plain words, for the prompt screen. */
  message: string
}

export type SavedPromptCheck =
  /** Checked. No warnings means no problems were found. */
  | { status: 'checked'; warnings: PromptWarning[] }
  /** No agent the checker covers reads this prompt. */
  | { status: 'not checked' }
  /** The check couldn't finish, so it can't say there are no problems. */
  | { status: 'unfinished'; reason: 'tools not ready' | 'error' }

/** The agents whose name, call and fact checks CI runs; the others are
 * checked for copied shared rules only. Same split as the checker's. */
export const DRIVES_THE_BROWSER: readonly AgentName[] = ['planner', 'generator', 'healer']

/**
 * Check a prompt text an admin just saved, as the agents would be given it.
 *
 * Every agent prompt that includes the text is built through the agents'
 * own builders with the saved text standing in for the active one
 * (`withPromptOverride`), so tokens are expanded and shared blocks are
 * added exactly as at run time, and nothing in the store or its cache
 * changes. For an agent's own prompt that is the agent; for a shared block
 * it is every agent `sharedBlockUsers` names.
 *
 * Only what the admin wrote is reported: a finding counts when its name,
 * call or phrase is in the saved text, and its line is the first line it
 * is on. Anything found only in text our code adds, or in another block,
 * is left to the checker's own tests, which run on every change to it.
 *
 * Needs the browser tool list (`browserToolsIfReady`). When it isn't
 * loaded, or building fails, the result says the check couldn't finish
 * rather than reporting no problems.
 */
export async function checkSavedPrompt(prompt: { name: string; type: string }, text: string): Promise<SavedPromptCheck> {
  try {
    const agents = prompt.type === 'shared'
      ? (await sharedBlockUsers()).users.get(prompt.name) ?? []
      : SHARED_BLOCK_AGENT_BUILDERS.map(b => b.agent)
    const built = (await withPromptOverride(prompt.name, text, () => builtPrompts()))
      .filter(p => agents.includes(p.agent) && (prompt.type === 'shared' || p.name === prompt.name))
    if (built.length === 0) return { status: 'not checked' }

    const tools = browserToolsIfReady()
    if (tools.status !== 'ready') return { status: 'unfinished', reason: 'tools not ready' }
    const serverTools = new Set(tools.tools.flatMap(t => ('function' in t ? [t.function.name] : [])))
    // The browser client puts action snapshots inline for every agent when
    // the install's setting is on (`createAgentMcpClient`), so every text is
    // held to the facts for that setting, and the prompts that follow it
    // are rebuilt with it (`inlinedPrompts`); `builtPrompts` builds them
    // with it off. The shared blocks hold the same rules either way, so the
    // copied-rule check reads that build.
    const inline = resolveInlineActionSnapshots()
    const rebuilt = inline ? await withPromptOverride(prompt.name, text, () => inlinedPrompts()) : []
    const texts: CheckedText[] = built.filter(b => DRIVES_THE_BROWSER.includes(b.agent)).map(p => ({
      source: `${p.agent} prompt`,
      text: rebuilt.find(r => r.agent === p.agent)?.body ?? p.body,
    }))
    const found = [
      ...unknownToolNames(texts, serverTools),
      ...callsOffSchema(texts, schemasOf(tools.tools)),
      ...contradictedFacts(texts, factsFor(inline ? 'inlined' : 'raw')),
      ...copiedSharedRules(built, SHARED_BLOCK_KEYS),
    ]
    return { status: 'checked', warnings: warningsInText(found, text) }
  } catch (err) {
    console.warn(`[checkSavedPrompt] could not check '${prompt.name}':`, err instanceof Error ? err.message : err)
    return { status: 'unfinished', reason: 'error' }
  }
}

/** The findings whose phrase is in `text`, once each, on the line where
 * it first starts, in line order. Names and calls match exactly; phrases
 * match case-blind, as the checks find them. A call written over several
 * lines is on the line it starts on. */
function warningsInText(found: Finding[], text: string): PromptWarning[] {
  const lower = text.toLowerCase()
  const seen = new Set<string>()
  const out: PromptWarning[] = []
  for (const f of found) {
    const caseBlind = f.check === 'contradicts a fact' || f.check === 'copied shared rule'
    const at = caseBlind ? lower.indexOf(f.phrase.toLowerCase()) : text.indexOf(f.phrase)
    const key = `${f.check} | ${f.phrase}`
    if (at < 0 || seen.has(key)) continue
    seen.add(key)
    const line = text.slice(0, at).split('\n').length
    out.push({ ...f, line, message: plainMessage(f) })
  }
  return out.sort((a, b) => a.line - b.line)
}

/** What a finding means, in words an admin reads on the prompt screen. */
function plainMessage(f: Finding): string {
  switch (f.check) {
    case 'tool name':
      return `${f.phrase} isn't one of the agents' browser tools.`
    case 'example call':
      return `This example call doesn't match its tool: it ${(f.detail ?? '').replace(/^no field /, 'has no field ').replace(/; missing /, ', and is missing ').replace(/^missing /, 'is missing ')}.`
    case 'contradicts a fact': {
      const id = /fact (\w+)$/.exec(f.detail ?? '')?.[1] as BrowserToolFactId | undefined
      const fact = id ? BROWSER_TOOL_FACTS[id] : undefined
      return fact ? `This says the opposite of how the browser tools work. ${fact.statement}` : 'This says the opposite of how the browser tools work.'
    }
    case 'copied shared rule':
      return `This repeats ${(f.detail ?? 'a shared rule').replace(/^a copy of /, '')}. Change it there instead, so every agent reads the same words.`
    case 'allowlist':
      return `${f.phrase} isn't one of this agent's tools.`
  }
}
