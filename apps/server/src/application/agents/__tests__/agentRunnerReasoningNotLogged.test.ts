/**
 * The model's own text reaches the run log as written, in one line per turn,
 * with the run's hidden values masked. A value the model rewords can't be
 * caught by masking; the maintainer chose to show the AI's words anyway
 * (ADR 0048). Each turn also gets a debug line with its number and the
 * names of the tools it called, and its text goes to the agent's debug file.
 *
 * Everything is real but the HTTP endpoint, as in
 * `agentRunnerHiddenValues.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import type { ChatCompletionTool } from 'openai/resources/chat/completions'

vi.hoisted(() => { process.env.API_CALL_DELAY_MS = '0' })

vi.mock('@server/infrastructure/llm/modelClients.js', async () => (await import('./_fakeModel.js')).fakeModelClients())
const { fakeModel: http, fakeFetch, resetFakeModel, toolReply } = await import('./_fakeModel.js')

const { AgentRunner, LLM_CALL_FAILED } = await import('@server/application/agents/agentRunner.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')

const USERNAME = 'librarian@example.test'
const PASSWORD = 'Shelf-Key-2291'
const REASONING = `I'll sign in as ${USERNAME} with ${PASSWORD}, or rather s-h-e-l-f key 2291, then open Loans.`

const TOOLS: ChatCompletionTool[] = [
  { type: 'function', function: { name: 'look', description: 'Look.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'done', description: 'Finish.', parameters: { type: 'object', properties: {} } } },
]

/** A model reply with text beside one tool call. */
function textAndToolReply(text: string, name: string): () => Response {
  return () => new Response(JSON.stringify({
    id: `gen-${http.requests.length}`, object: 'chat.completion', created: 0, model: 'qwen/qwen3-coder',
    choices: [{
      index: 0, finish_reason: 'tool_calls',
      message: { role: 'assistant', content: text, tool_calls: [{ id: `call_${http.requests.length}`, type: 'function', function: { name, arguments: '{}' } }] },
    }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

let runDir: string
beforeEach(() => {
  resetFakeModel()
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-reasoning-'))
  vi.stubGlobal('fetch', fakeFetch)
})
afterEach(() => {
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
  vi.unstubAllGlobals()
})

async function run(opts: { hidden?: string[]; replies?: Array<() => Response> } = {}) {
  const lines: Array<{ level: string; message: string; details?: string }> = []
  http.replies.push(...(opts.replies ?? [textAndToolReply(REASONING, 'look'), toolReply('done')]))
  const runner = new AgentRunner({
    tokenTracker: new TokenTracker(),
    systemPrompt: 'sys',
    agentName: 'generator',
    orgId: 'org-test',
    runDir,
    model: 'openrouter:qwen/qwen3-coder',
    maxIterations: 10,
    logLevel: 'trace',
    log: (level, message, details) => { lines.push({ level, message, ...(details === undefined ? {} : { details }) }) },
    additionalTools: TOOLS,
    hiddenValues: () => opts.hidden ?? [PASSWORD],
    additionalToolHandler: async () => 'ok',
  })
  const result = await runner.run('go')
  const debugFile = fs.readFileSync(path.join(runDir, 'generator-agent.log'), 'utf-8')
  return { result, lines, debugFile }
}

describe('the model\'s text in the run log', () => {
  it("shows what the AI wrote as written, in one line before its steps, with a hidden value masked", async () => {
    const r = await run()
    expect(r.result.stopReason).toBe('done_called')
    const said = r.lines.filter((l) => l.message.startsWith('write · said'))
    // The username is shown, the password masked; a reworded value can't be caught.
    expect(said).toEqual([{ level: 'info', message: `write · said\nI'll sign in as ${USERNAME} with ***, or rather s-h-e-l-f key 2291, then open Loans.` }])
    const saved = r.lines.map((l) => `${l.message}\n${l.details ?? ''}`).join('\n')
    expect(saved).not.toContain(PASSWORD)
  })

  it('logs each turn at debug level with its number and tool names only', async () => {
    const r = await run()
    const turns = r.lines.filter((l) => /\] Iteration \d+ —/.test(l.message))
    expect(turns).toEqual([
      { level: 'debug', message: '[generator] Iteration 1 — 1 action', details: 'Actions:\n→ look' },
      { level: 'debug', message: '[generator] Iteration 2 — 1 action', details: 'Actions:\n→ done' },
    ])
  })

  it('keeps the reasoning in the agent\'s debug file, with hidden values masked', async () => {
    const r = await run()
    expect(r.debugFile).toContain('REASONING (iteration 1)')
    expect(r.debugFile).toContain('then open Loans.')
    expect(r.debugFile).not.toContain(PASSWORD)
  })

  it('masks a hidden value with a quote in it before the debug file cuts or encodes it', async () => {
    const quoted = 'Shelf "Key" 2291'
    const r = await run({
      hidden: [quoted],
      replies: [
        textAndToolReply(`Typing ${quoted} now.`, 'look'),
        toolReply('look', JSON.stringify({ note: quoted })),
        toolReply('done'),
      ],
    })
    expect(r.result.stopReason).toBe('done_called')
    expect(r.debugFile).not.toContain('Shelf \\"Key\\" 2291')
    expect(r.debugFile).not.toContain(quoted)
    expect(r.debugFile).toContain('Typing *** now.')
  })

  it("keeps a supplier's retried error at debug, and shows a failed call's text under its fixed line", async () => {
    const supplierError = (status: number) => () => new Response(
      JSON.stringify({ error: { message: `upstream said: user ${USERNAME} is over quota` } }),
      { status, headers: { 'content-type': 'application/json' } },
    )
    // A reply the client can't read: the runner asks again.
    const unreadable = () => new Response(`upstream said: user ${USERNAME} is over quota`, { status: 200, headers: { 'content-type': 'application/json' } })
    const r = await run({ replies: [unreadable, toolReply('done')] })
    expect(r.result.stopReason).toBe('done_called')
    const retried = r.lines.filter((l) => l.message.includes('re-asking'))
    expect(retried.length).toBeGreaterThan(0)
    for (const l of retried) expect(l.level).toBe('debug')
    const saved = r.lines.map((l) => `${l.message}\n${l.details ?? ''}`).join('\n')
    expect(saved).not.toContain('upstream said')
    expect(saved).not.toContain(USERNAME)
    expect(r.debugFile).toContain('LLM ERROR, ASKING AGAIN')

    resetFakeModel()
    const failed = await run({ replies: [supplierError(400)] })
    const errors = failed.lines.filter((l) => l.level === 'error').map((l) => l.message)
    // The fixed words first, then what the supplier said, as it said it.
    expect(errors).toContain(`write · error · ${LLM_CALL_FAILED.replace(/\.$/, '')}\nThe AI supplier said: upstream said: user ${USERNAME} is over quota`)
    expect(failed.debugFile).toContain('upstream said')
  }, 20_000)
})
