/**
 * The system prompt, as it reaches the supplier.
 *
 * AI SDK 7 refuses a system message inside `messages`, and takes the
 * system prompt as `instructions`. These run an agent and the gate's
 * single-shot calls through the real Anthropic adapter, with `fetch`
 * answering, and read the request body the supplier would receive: the
 * system prompt is there, and the prompt-cache marker sits where the
 * caching decision put it.
 *
 * Nothing is stubbed between the caller and `fetch`: the agent loop, the
 * gate, the AI SDK and the supplier adapter all run.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import type { ChatCompletionTool } from 'openai/resources/chat/completions'
import { AgentRunner } from '@server/application/agents/agentRunner.js'
import { TokenTracker } from '@server/application/agents/tokenTracker.js'
import { callLlm } from '@server/infrastructure/llm/index.js'

const MODEL = 'anthropic:claude-sonnet-4-5'
const EPHEMERAL = { type: 'ephemeral' }

let bodies: Array<{ system?: Array<{ type: string; text: string; cache_control?: unknown }>; messages: Array<{ role: string; content: Array<Record<string, unknown>> }> }>
let runDir: string

/** An Anthropic reply: a call to `done`, or text. */
function reply(kind: 'done' | 'text') {
  return {
    id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
    content: kind === 'done'
      ? [{ type: 'tool_use', id: 'toolu_1', name: 'done', input: {} }]
      : [{ type: 'text', text: 'Graded.' }],
    stop_reason: kind === 'done' ? 'tool_use' : 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5 },
  }
}

beforeEach(() => {
  bodies = []
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'system-on-the-wire-'))
  vi.stubEnv('MODEL_API_KEY_ANTHROPIC', 'test-key')
  vi.stubEnv('MODEL_BASE_URL_ANTHROPIC', 'https://anthropic.test/v1')
  vi.stubEnv('API_CALL_DELAY_MS', '0')
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    bodies.push(body)
    return Response.json(reply(body.tools ? 'done' : 'text'))
  }))
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
})

const DONE: ChatCompletionTool[] = [
  { type: 'function', function: { name: 'done', description: 'Finish.', parameters: { type: 'object', properties: {} } } },
]

describe('an agent run', () => {
  it('sends the agent\'s system prompt as the system block, with cache markers on it and on the first user message', async () => {
    const runner = new AgentRunner({
      tokenTracker: new TokenTracker(),
      systemPrompt: 'You plan tests for the checkout page.',
      agentName: 'planner',
      orgId: 'org-test',
      runDir,
      model: MODEL,
      maxIterations: 2,
      additionalTools: DONE,
      additionalToolHandler: async () => 'ok',
    })

    const result = await runner.run('Plan the checkout tests.')

    expect(result.stopReason).toBe('done_called')
    // The loop marks the end of the system prompt, so the next run of the
    // agent reads tools and system from the cache, and the end of its
    // first user message, so this run's later turns read that too. The
    // adapter joins that message and the loop's next note into one user
    // turn, and the marker stays on the first message's block.
    expect(bodies[0].system).toEqual([{ type: 'text', text: 'You plan tests for the checkout page.', cache_control: EPHEMERAL }])
    expect(bodies[0].messages[0].role).toBe('user')
    expect(bodies[0].messages[0].content[0]).toEqual({ type: 'text', text: 'Plan the checkout tests.', cache_control: EPHEMERAL })
  })

  it('leaves the marker off when caching is turned off, and still sends the system prompt', async () => {
    vi.stubEnv('LLM_PROMPT_CACHE_ENABLED', 'false')
    const runner = new AgentRunner({
      tokenTracker: new TokenTracker(), systemPrompt: 'You plan tests.', agentName: 'planner',
      orgId: 'org-test', runDir, model: MODEL, maxIterations: 2,
      additionalTools: DONE, additionalToolHandler: async () => 'ok',
    })
    await runner.run('Plan.')
    expect(bodies[0].system).toEqual([{ type: 'text', text: 'You plan tests.' }])
    expect(JSON.stringify(bodies[0])).not.toContain('cache_control')
  })
})

describe('a single-shot call through the gate', () => {
  it('sends the system prompt with the cache marker on it', async () => {
    await callLlm({ billing: { orgId: 'org-test' }, model: MODEL, systemPrompt: 'You grade tests.', userPrompt: 'Grade this one.' })
    expect(bodies[0].system).toEqual([{ type: 'text', text: 'You grade tests.', cache_control: EPHEMERAL }])
    expect(bodies[0].messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Grade this one.' }] }])
  })

  it('sends the system prompt without the marker when caching is off', async () => {
    vi.stubEnv('LLM_PROMPT_CACHE_ENABLED', 'false')
    await callLlm({ billing: { orgId: 'org-test' }, model: MODEL, systemPrompt: 'You grade tests.', userPrompt: 'Grade this one.' })
    expect(bodies[0].system).toEqual([{ type: 'text', text: 'You grade tests.' }])
  })

  it('sends no system block when there is no system prompt', async () => {
    await callLlm({ billing: { orgId: 'org-test' }, model: MODEL, userPrompt: 'Grade this one.' })
    expect(bodies[0].system).toBeUndefined()
  })
})
