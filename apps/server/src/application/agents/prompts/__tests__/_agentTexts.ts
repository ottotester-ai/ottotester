/**
 * Every text the agents are given about the browser, as the agent
 * instructions checker reads it. A test helper, not a test.
 *
 * The prompts come from the existing builders, from their code defaults:
 * with no database connection the prompt repository serves each
 * registered default (`promptRepository.ts`, the `readyState !== 1`
 * fallback), which is also what a fresh install starts with. Our tool
 * descriptions come from each tool's own `getXxxTool()` getter, found by
 * name in `application/mcp/tools/`, so a new tool is read without being
 * added here. The hint text comes from `getPatternRules()`.
 *
 * Two test files read these, the one that needs a browser and the one
 * that doesn't, so they are built here once, and so are the checks and
 * the list of known exceptions both of them compare against.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildGeneratorUserPrompt } from '../generator.js'
import { getPatternRules } from '@server/domain/hints/patternMatcher.js'
import ts from 'typescript'
import {
  DRIVES_THE_BROWSER, TOOL_NAME, builtPrompts, inlinedPrompts, type AgentName, type BuiltPrompt, type CheckName, type CheckedText, type Finding,
} from '../instructionChecks.js'

// The checks themselves live outside the tests, because the prompt screen
// runs them too. Re-exported so the checker's tests read one module.
export {
  builtPrompts, callsOffSchema, contradictedFacts, copiedSharedRules, exampleCalls, schemasOf, unknownToolNames,
  type AgentName, type BuiltPrompt, type CheckName, type CheckedText, type Finding, type ToolSchema,
} from '../instructionChecks.js'

/** The generator's per-test prompt, in both its branches: a test whose
 * page the generator sets up itself, so its setup call is shown, and one
 * whose page is already set up, which forbids that call. A minimal test
 * with one step; other branches (sign-in, cleanup) aren't built here. */
export function perTestPrompts(): CheckedText[] {
  const ctx = {
    appName: 'app',
    baseUrl: 'https://example.test',
    projectName: 'Chromium',
    hints: [],
    verifiedExamples: [],
  }
  const testCase = { name: 'Add a job title', file: 'tests/add-job-title.spec.ts', mcpSteps: [{ perform: 'Open Job Titles', expect: [] }] }
  return [
    { source: 'generator per-test prompt', text: buildGeneratorUserPrompt({ ...ctx, testCase }) },
    { source: 'generator per-test prompt, already set up', text: buildGeneratorUserPrompt({ ...ctx, testCase: { ...testCase, setUp: true } }) },
  ]
}

/** The prompts that follow `INLINE_ACTION_SNAPSHOTS_ENABLED` (the planner's
 * and the generator's), built with action snapshots inline. The other
 * texts are read with it off. */
export async function inlinedPromptTexts(): Promise<CheckedText[]> {
  return (await inlinedPrompts()).map(p => ({ source: `${p.agent} prompt, action snapshots inline`, text: p.body }))
}

/** Our own tools' descriptions, parameter descriptions included. */
export async function toolDescriptions(): Promise<CheckedText[]> {
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../mcp/tools')
  const out: CheckedText[] = []
  // Not `index.ts`, which exports the same getters again.
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.ts') && f !== 'index.ts').sort()) {
    const mod = await import(path.join(dir, file)) as Record<string, unknown>
    for (const [name, value] of Object.entries(mod)) {
      if (!/^get\w+Tool$/.test(name) || typeof value !== 'function') continue
      const tool = (value as () => { function: { name: string } })()
      out.push({ source: `tool ${tool.function.name}`, text: JSON.stringify(tool.function) })
    }
  }
  return out
}

/** The hint text the hint matcher hands the agents. */
export function hintTexts(): CheckedText[] {
  return getPatternRules().map((rule, i) => ({ source: `hint ${i + 1} (${rule.category})`, text: rule.hint }))
}

// ── The checks ─────────────────────────────────────────────────────────
//
// Each check returns what it found, one entry per wrong name, call or
// phrase, and `unexplained` compares that with the known exceptions below.
// Pure functions of the texts, so a test can add a wrong line to a copy
// of a prompt and see it caught while the known exceptions remain.

/** Texts checked by name, call and fact: the three agents that drive or
 * write for the browser, our tools and the hints. */
export function checkedTexts(prompts: BuiltPrompt[], tools: CheckedText[], hints: CheckedText[]): CheckedText[] {
  return [
    ...prompts.filter(p => DRIVES_THE_BROWSER.includes(p.agent))
      .map(p => ({ source: `${p.agent} prompt`, text: p.body })),
    ...perTestPrompts(),
    ...tools,
    ...hints,
  ]
}

/** Criterion 2: each agent names only browser tools it is given. */
export function namesOffAllowlist(prompts: BuiltPrompt[], allowlists: Partial<Record<AgentName, ReadonlySet<string>>>): Finding[] {
  const found: Finding[] = []
  for (const p of prompts) {
    if (!(p.agent in allowlists)) continue
    const allowed = allowlists[p.agent]!
    for (const name of new Set(p.body.match(TOOL_NAME) ?? [])) {
      if (!allowed.has(name)) found.push({ check: 'allowlist', source: `${p.agent} prompt`, phrase: name, detail: `not one of the ${p.agent}'s tools` })
    }
  }
  return found
}

// ── Known exceptions ───────────────────────────────────────────────────
//
// Known false lines, one per line: the finding, where it is, and the exact
// name, call or phrase. Each must still be found; one that is gone fails,
// so it is removed here when its text is fixed. Anything found and not
// listed fails. Empty: every line the checker first found is fixed. Browser
// startup and the fact tests never have exceptions.

export interface KnownException {
  finding: string
  check: CheckName
  source: string
  phrase: string
}

export const KNOWN_EXCEPTIONS: readonly KnownException[] = []

const keyOf = (f: { check: CheckName; source: string; phrase: string }) => `${f.check} | ${f.source} | ${f.phrase}`

/** What one check found that is not a known exception, and the known
 * exceptions for that check that it no longer finds. Both must be empty. */
export function unexplained(check: CheckName, found: Finding[], known: readonly KnownException[] = KNOWN_EXCEPTIONS): { unexpected: string[]; gone: string[] } {
  const expected = known.filter(k => k.check === check)
  const foundKeys = new Set(found.map(keyOf))
  const expectedKeys = new Set(expected.map(keyOf))
  return {
    unexpected: found.filter(f => !expectedKeys.has(keyOf(f))).map(f => `${keyOf(f)}${f.detail ? ` (${f.detail})` : ''}`),
    gone: expected.filter(k => !foundKeys.has(keyOf(k))).map(k => `${k.finding}: ${keyOf(k)} is no longer found; remove it from KNOWN_EXCEPTIONS`),
  }
}
