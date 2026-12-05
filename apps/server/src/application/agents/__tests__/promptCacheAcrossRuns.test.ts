/**
 * The prompt cache is read, within a run and across runs of one agent.
 *
 * Two runs of the same agent share their tools and system prompt and
 * differ in their task, the way a healer takes on one failing test after
 * another. The supplier here is a stand-in that follows Anthropic's
 * caching rule in small: it reads a request in order (tools, system,
 * messages), every block marked `cache_control` ends a prefix it can
 * keep, and a later request whose marked prefix it already holds reads
 * it instead of paying for it again.
 *
 * Everything else is real: the agent loop, the gate, the AI SDK, the
 * supplier adapter, the usage normalizer and the token tracker. So this
 * fails when the loop marks the wrong place, when an adapter drops a
 * marker, or when the cache counts the supplier reports never reach the
 * run's totals.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import type { ChatCompletionTool } from 'openai/resources/chat/completions'

// The loop reads its pause between calls when it loads, so it is set
// before the import, not in `beforeEach`.
vi.hoisted(() => { process.env.API_CALL_DELAY_MS = '0' })

import { AgentRunner } from '@server/application/agents/agentRunner.js'
import { TokenTracker } from '@server/application/agents/tokenTracker.js'

type Block = { key: string; marked: boolean }
type Json = Record<string, unknown>

/** One block of a request: what it says, and whether a marker ends it. */
function block(role: string, part: Json): Block {
  const { cache_control: marker, ...rest } = part
  return { key: role + JSON.stringify(rest), marked: marker !== undefined }
}

/** An Anthropic request body, read in the order the cache reads it. */
function anthropicBlocks(body: Json): Block[] {
  const out: Block[] = []
  for (const t of (body.tools as Json[] | undefined) ?? []) out.push(block('tool', t))
  for (const s of (body.system as Json[] | undefined) ?? []) out.push(block('system', s))
  for (const m of body.messages as Array<{ role: string; content: Json[] }>) {
    for (const c of m.content) out.push(block(m.role, c))
  }
  return out
}

/** An OpenAI-style chat body (OttoCloud, OpenRouter), read the same way. */
function chatBlocks(body: Json): Block[] {
  const out: Block[] = []
  for (const t of (body.tools as Json[] | undefined) ?? []) out.push(block('tool', t))
  for (const m of body.messages as Array<Json & { role: string; content: unknown }>) {
    if (Array.isArray(m.content)) for (const c of m.content as Json[]) out.push(block(m.role, c))
    else out.push(block(m.role, m))
  }
  return out
}

/** The stand-in's cache. Sizes are in characters, which is all a
 * comparison needs. */
class StandInCache {
  private kept = new Set<string>()

  apply(blocks: Block[]): { total: number; read: number; write: number } {
    let prefix = ''
    const marked: string[] = []
    for (const b of blocks) {
      prefix += b.key
      if (b.marked) marked.push(prefix)
    }
    const read = Math.max(0, ...marked.filter((p) => this.kept.has(p)).map((p) => p.length))
    const write = Math.max(0, (marked.at(-1)?.length ?? 0) - read)
    for (const p of marked) this.kept.add(p)
    return { total: prefix.length, read, write }
  }
}

const SYSTEM = 'You heal failing Playwright tests. Read the failure, look at the page, then fix the script.'
const TOOLS: ChatCompletionTool[] = [
  { type: 'function', function: { name: 'look', description: 'Look at the page.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'done', description: 'Finish.', parameters: { type: 'object', properties: {} } } },
]

let cache: StandInCache
let calls: number
let runDir: string

/** The stand-in's answer: look at the page on a run's first call, then
 * finish, in the wire format of whichever supplier was called. */
function answer(url: string, body: Json): Response {
  const lastIsTool = JSON.stringify((body.messages as unknown[]).at(-1)).includes('saw the page')
  const tool = lastIsTool ? 'done' : 'look'
  calls++
  if (url.startsWith('https://anthropic.test')) {
    const { total, read, write } = cache.apply(anthropicBlocks(body))
    return Response.json({
      id: `msg_${calls}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
      content: [{ type: 'tool_use', id: `toolu_${calls}`, name: tool, input: {} }],
      stop_reason: 'tool_use', stop_sequence: null,
      usage: { input_tokens: total - read - write, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: 5 },
    })
  }
  const { total, read, write } = cache.apply(chatBlocks(body))
  return Response.json({
    id: `gen_${calls}`, object: 'chat.completion', created: 0, model: 'anthropic/claude-haiku-5-5',
    choices: [{
      index: 0,
      message: { role: 'assistant', content: null, tool_calls: [{ id: `call_${calls}`, type: 'function', function: { name: tool, arguments: '{}' } }] },
      finish_reason: 'tool_calls',
    }],
    usage: {
      prompt_tokens: total, completion_tokens: 5, total_tokens: total + 5,
      prompt_tokens_details: { cached_tokens: read, cache_write_tokens: write },
    },
  })
}

beforeEach(() => {
  cache = new StandInCache()
  calls = 0
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-across-runs-'))
  vi.stubEnv('MODEL_API_KEY_ANTHROPIC', 'test-key')
  vi.stubEnv('MODEL_BASE_URL_ANTHROPIC', 'https://anthropic.test/v1')
  vi.stubEnv('MODEL_API_KEY_OTTOCLOUD', 'test-key')
  vi.stubEnv('MODEL_BASE_URL_OTTOCLOUD', 'https://gateway.test/v1')
  vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) =>
    answer(String(url), JSON.parse(String(init?.body)) as Json)))
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
})

/** One healer run on `task`; the cache reads and writes of each call. */
async function heal(model: string, task: string): Promise<Array<{ read: number; write: number }>> {
  const tracker = new TokenTracker()
  const runner = new AgentRunner({
    tokenTracker: tracker, systemPrompt: SYSTEM, agentName: 'healer', orgId: 'org-test',
    runDir, model, maxIterations: 4,
    additionalTools: TOOLS, additionalToolHandler: async () => 'saw the page',
  })
  const result = await runner.run(task)
  expect(result.stopReason).toBe('done_called')
  return tracker.getCalls().map((c) => ({ read: c.cachedTokens, write: c.cacheWriteTokens }))
}

describe.each([
  ['Anthropic', 'anthropic:claude-sonnet-4-5'],
  ['OttoCloud', 'ottocloud:anthropic/claude-haiku-5-5'],
])('a healer on %s', (_supplier, model) => {
  it('reads the cache on its second call, and on the next run\'s first call', async () => {
    const first = await heal(model, 'Fix "checkout shows the total": the total was never shown.')
    const second = await heal(model, 'Fix "sign-in remembers me": the box was not ticked.')

    expect(first).toHaveLength(2)
    expect(second).toHaveLength(2)
    // A cold start writes and reads nothing.
    expect(first[0].read).toBe(0)
    expect(first[0].write).toBeGreaterThan(0)
    // The run's next call resends its start unchanged and reads it.
    expect(first[1].read).toBeGreaterThan(0)
    // A different task, the same tools and system prompt: the next run
    // reads what the first wrote for them, and writes only its own task.
    expect(second[0].read).toBeGreaterThan(0)
    expect(second[0].write).toBeLessThan(first[0].write)
  })
})
