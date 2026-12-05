/**
 * The run log's tool-call labels read the argument names the tools really
 * take.
 *
 * The labels once read `selector` for clicks and typing, and `file` for a
 * tool named `generator_write_file`, none of which exist, so every one fell
 * to a guess. This reads the real names from the browser server's own tool
 * list, as the agents see it, and checks each label against a call made
 * with them. It only lists the tools, so no browser opens and it runs
 * without Chromium.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { openAgentBrowser, removeRunFolders } from '@server/infrastructure/playwright/__tests__/agentBrowserHarness.js'
import { summarizeToolArgs } from '../agentRunner.js'

afterAll(() => removeRunFolders())

const fields = new Map<string, Set<string>>()

beforeAll(async () => {
  const { client } = await openAgentBrowser('tool-arg-labels')
  try {
    for (const t of client.getSdkToolSchemas()) {
      if (!('function' in t)) continue
      const props = (t.function.parameters as { properties?: Record<string, unknown> } | undefined)?.properties ?? {}
      fields.set(t.function.name, new Set(Object.keys(props)))
    }
  } finally {
    await client.close()
  }
}, 120_000)

describe('the run log\'s tool-call labels', () => {
  it('reads the fields the real tools take', () => {
    expect(fields.get('browser_click')?.has('target')).toBe(true)
    expect(fields.get('browser_type')?.has('target')).toBe(true)
    expect(fields.get('generator_write_test')?.has('fileName')).toBe(true)
    expect(fields.has('generator_write_file')).toBe(false)
  })

  it('labels a click and a write by the target and file name they were given', () => {
    expect(summarizeToolArgs('browser_click', { element: 'Save button', target: 'e45', intent: 'Save' })).toBe('(e45)')
    expect(summarizeToolArgs('generator_write_test', { fileName: 'tests/add.spec.ts', code: 'test()' })).toBe('(tests/add.spec.ts)')
  })

  it('labels typing by its target only, never what was typed', () => {
    const typed = 'correct-horse-battery-staple-9'
    expect(typed.length).toBeGreaterThan(20)
    const label = summarizeToolArgs('browser_type', { element: 'Password', target: '#password', text: typed, intent: 'Type the password' })
    expect(label).toBe('(#password)')
    for (let i = 0; i + 4 <= typed.length; i++) expect(label, typed.slice(i, i + 4)).not.toContain(typed.slice(i, i + 4))
    // With no target, still no text.
    expect(summarizeToolArgs('browser_type', { text: typed, intent: 'Type' })).toBe('')
  })
})
