/**
 * `callLlm` gate — single-shot prompt caching.
 *
 * The gate marks the system message cacheable for single-shot
 * (`system`/`prompt`-mode) callers whose provider needs an explicit
 * breakpoint — so the auditor/hints/scanner/proposer get the same caching
 * the agent loop already does, WITHOUT any of them referencing a provider.
 * The gate only emits the request shape; the provider does the caching.
 *
 * Stub `generateText` so no real call escapes and inspect exactly what the
 * gate forwarded: `instructions` as a system message carrying the
 * breakpoint, or as plain text. What reaches the supplier is checked in
 * `systemPromptOnTheWire.test.ts`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { stepResponse } from '@server/infrastructure/llm/__tests__/_mockModel.js'

/** The breakpoint shape the maker's adapter entry declares. It
 * moved out of `promptCache` when the shape became the supplier's. */
const EXPECTED_BREAKPOINT = { anthropic: { cacheControl: { type: 'ephemeral' } } }

const calls = { generateText: vi.fn() }

vi.mock('ai', async () => {
  const actual = await vi.importActual<typeof import('ai')>('ai')
  return { ...actual, generateText: calls.generateText }
})

const { callLlm } = await import('../index.js')

const originalFlag = process.env.LLM_PROMPT_CACHE_ENABLED

beforeEach(() => {
  calls.generateText.mockReset()
  calls.generateText.mockResolvedValue({
    toolCalls: [],
    text: 'ok',
    finishReason: 'stop',
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    ...stepResponse([]),
  })
  delete process.env.LLM_PROMPT_CACHE_ENABLED
})

afterEach(() => {
  if (originalFlag === undefined) delete process.env.LLM_PROMPT_CACHE_ENABLED
  else process.env.LLM_PROMPT_CACHE_ENABLED = originalFlag
})

/** What `generateText` received on the first call. */
function forwardedArg(): {
  system?: string
  instructions?: unknown
  prompt?: unknown
  messages?: Array<{ role: string; content: unknown; providerOptions?: unknown }>
} {
  return calls.generateText.mock.calls[0][0]
}

describe('callLlm gate — single-shot prompt caching', () => {
  it('marks the system message cacheable for a single-shot Anthropic call', async () => {
    await callLlm({
      billing: { orgId: 'org-test' },
      model: 'openrouter:anthropic/claude-haiku-4.5',
      systemPrompt: 'sys',
      userPrompt: 'go',
      tools: {},
    })
    const arg = forwardedArg()
    // The system prompt as a system message carrying the breakpoint, the
    // user prompt beside it, and nothing in the old fields.
    expect(arg.instructions).toEqual({ role: 'system', content: 'sys', providerOptions: EXPECTED_BREAKPOINT })
    expect(arg.prompt).toBe('go')
    expect(arg.system).toBeUndefined()
    expect(arg.messages).toBeUndefined()
  })

  it('leaves a non-Anthropic single-shot call as plain instructions+prompt (no marking)', async () => {
    await callLlm({ model: 'openai:gpt-5.4-mini', systemPrompt: 'sys', userPrompt: 'go', tools: {}, billing: { orgId: 'org-test' } })
    const arg = forwardedArg()
    expect(arg.instructions).toBe('sys')
    expect(arg.prompt).toBe('go')
    expect(arg.messages).toBeUndefined()
  })

  it('does not build a cached empty system message when systemPrompt is absent', async () => {
    // systemPrompt is optional in single-shot mode; with none there is
    // nothing to cache — fall through to the bare-prompt shape, no empty
    // cached system message (some providers reject one).
    await callLlm({ model: 'openrouter:anthropic/claude-haiku-4.5', userPrompt: 'go', tools: {}, billing: { orgId: 'org-test' } })
    const arg = forwardedArg()
    expect(arg.messages).toBeUndefined()
    expect(arg.instructions).toBeUndefined()
    expect(arg.prompt).toBe('go')
  })

  it('does not mark when the kill switch is off, even for Anthropic', async () => {
    process.env.LLM_PROMPT_CACHE_ENABLED = 'false'
    await callLlm({
      billing: { orgId: 'org-test' },
      model: 'openrouter:anthropic/claude-haiku-4.5',
      systemPrompt: 'sys',
      userPrompt: 'go',
      tools: {},
    })
    const arg = forwardedArg()
    expect(arg.instructions).toBe('sys')
    expect(arg.messages).toBeUndefined()
  })

  it('does not touch messages-mode callers — the loop owns its own boundary', async () => {
    const msgs = [
      { role: 'system' as const, content: 'sys' },
      { role: 'user' as const, content: 'task' },
    ]
    await callLlm({
      billing: { orgId: 'org-test' },
      model: 'openrouter:anthropic/claude-haiku-4.5',
      messages: msgs,
      tools: {},
    })
    // The gate adds no marking of its own (the loop already marked its
    // boundary before calling). It only moves the leading system message
    // to `instructions`, which AI SDK 7 requires.
    expect(forwardedArg().instructions).toEqual([{ role: 'system', content: 'sys' }])
    expect(forwardedArg().messages).toEqual([{ role: 'user', content: 'task' }])
  })
})
