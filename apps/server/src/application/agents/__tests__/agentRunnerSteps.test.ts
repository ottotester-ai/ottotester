/**
 * An agent's browser steps and its own words in the run log, live: the
 * AI's text for a turn as soon as its call returns, before its steps run,
 * then one line per browser step as it finishes. A step that only looks
 * (a snapshot) gets none. Every line is cleaned by the agent before the
 * run masks it again: a hidden value typed or written shows as `***`, and
 * a text the agent keeps out of every log is left out.
 *
 * Everything is real but the HTTP endpoint and the browser, as in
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

const { AgentRunner } = await import('@server/application/agents/agentRunner.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')

// Joined at run time, so the secret scan never sees a value shaped like one.
const PASSWORD = ['Shelf', 'Key', 'not', 'real'].join('-')
const BROWSER_TOOLS = ['browser_click', 'browser_type', 'browser_snapshot', 'browser_verify_text_visible']

const DONE: ChatCompletionTool = { type: 'function', function: { name: 'done', description: 'Finish.', parameters: { type: 'object', properties: {} } } }

/** A model reply with `text` beside one tool call with `args`. */
function reply(text: string | null, name: string, args: Record<string, unknown>): () => Response {
  return () => new Response(JSON.stringify({
    id: `gen-${http.requests.length}`, object: 'chat.completion', created: 0, model: 'qwen/qwen3-coder',
    choices: [{
      index: 0, finish_reason: 'tool_calls',
      message: { role: 'assistant', content: text, tool_calls: [{ id: `call_${http.requests.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
    }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

/** A browser whose check of "Overdue" fails and whose other steps work. */
function fakeBrowser() {
  return {
    getSdkToolSchemas: () => BROWSER_TOOLS.map((name) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } })),
    isOwnTool: (name: string) => BROWSER_TOOLS.includes(name),
    callTool: vi.fn(async (name: string, args: Record<string, unknown>) =>
      name === 'browser_verify_text_visible' && args.text === 'Overdue'
        ? { content: 'Text not found', isError: true }
        : { content: name === 'browser_snapshot' ? '- button "Save" [ref=e1]' : 'Done', isError: false }),
  }
}

let runDir: string
beforeEach(() => {
  resetFakeModel()
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-steps-'))
  vi.stubGlobal('fetch', fakeFetch)
})
afterEach(() => {
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
  vi.unstubAllGlobals()
})

async function run(agentName: ConstructorParameters<typeof AgentRunner>[0]['agentName'], testName?: string) {
  const lines: Array<{ level: string; message: string }> = []
  http.replies.push(
    reply(`Signing in with ${PASSWORD}, then saving. NOT-FOR-LOGS`, 'browser_type', { element: 'Password', target: 'e2', text: PASSWORD, intent: 'Sign in' }),
    reply(null, 'browser_snapshot', {}),
    reply('Saving now.', 'browser_click', { element: 'Save button', target: 'e1', intent: 'Save the loan' }),
    reply(null, 'browser_verify_text_visible', { text: 'Overdue' }),
    toolReply('done'),
  )
  const runner = new AgentRunner({
    tokenTracker: new TokenTracker(),
    systemPrompt: 'sys',
    agentName,
    orgId: 'org-test',
    runDir,
    model: 'openrouter:qwen/qwen3-coder',
    maxIterations: 10,
    log: (level, message) => { if (level !== 'debug') lines.push({ level, message }) },
    mcpClient: fakeBrowser() as never,
    additionalTools: [DONE],
    additionalToolHandler: async () => 'ok',
    hiddenValues: () => [PASSWORD],
    ...(testName ? { testName } : {}),
  })
  runner.doNotLog('NOT-FOR-LOGS')
  await runner.run('go')
  return lines
}

describe("an agent's steps and words in the run log", () => {
  it('says each turn before its step, one line per step, masked, with no line for a look', async () => {
    expect(await run('generator', 'Sign in and save')).toEqual([
      { level: 'info', message: 'write · said · test: Sign in and save\nSigning in with ***, then saving. [12 characters, not logged]' },
      { level: 'info', message: 'write · did · test: Sign in and save · typed "***" into "Password" — Sign in' },
      { level: 'info', message: 'write · said · test: Sign in and save\nSaving now.' },
      { level: 'info', message: 'write · did · test: Sign in and save · clicked "Save button" — Save the loan' },
      { level: 'warn', message: 'write · did · test: Sign in and save · checked that "Overdue" is shown · it didn\'t hold' },
    ])
  })

  it("names no test for the planner, which works on the whole app, and says nothing for an agent with no stage", async () => {
    const planner = await run('planner')
    expect(planner[0]!.message).toMatch(/^plan · said\n/)
    expect(planner.every((l) => !l.message.includes('test:'))).toBe(true)
    resetFakeModel()
    expect(await run('extractor')).toEqual([])
  })
})

describe('the agents that work on one test name it', () => {
  it('the writer and the repairer pass their test\'s name to the runner', () => {
    const here = path.dirname(new URL(import.meta.url).pathname)
    const source = (file: string) => fs.readFileSync(path.resolve(here, '..', file), 'utf-8')
    expect(source('generator.ts')).toMatch(/new AgentRunner\(\{[\s\S]{0,1500}testName: testCase\.name,/)
    expect(source('healer.ts')).toMatch(/new AgentRunner\(\{[\s\S]{0,300}testName: failure\.testName,/)
  })
})

describe('a step that runs out of time or throws', () => {
  async function runOne(callTool: () => Promise<unknown>) {
    const lines: Array<{ level: string; message: string }> = []
    http.replies.push(reply(null, 'browser_click', { element: 'Save button', target: 'e1' }), toolReply('done'))
    const runner = new AgentRunner({
      tokenTracker: new TokenTracker(), systemPrompt: 'sys', agentName: 'generator', orgId: 'org-test', runDir,
      model: 'openrouter:qwen/qwen3-coder', maxIterations: 10,
      log: (level, message) => { if (level !== 'debug') lines.push({ level, message }) },
      mcpClient: { ...fakeBrowser(), callTool: vi.fn(callTool), takeTimedOutCall: vi.fn() } as never,
      additionalTools: [DONE], additionalToolHandler: async () => 'ok', testName: 'Save a loan',
    })
    await runner.run('go').catch(() => undefined)
    return lines
  }

  it('still gets its own failed line, before the agent stops', async () => {
    const timedOut = await runOne(async () => ({ content: 'MCP tool timed out', isError: true, isTimeout: true }))
    expect(timedOut[0]).toEqual({ level: 'warn', message: 'write · did · test: Save a loan · clicked "Save button" · it failed' })
    resetFakeModel()
    const threw = await runOne(async () => { throw new Error('browser closed') })
    expect(threw[0]).toEqual({ level: 'warn', message: 'write · did · test: Save a loan · clicked "Save button" · it failed' })
  })
})

describe('one of our own tools that runs out of time in the browser', () => {
  it('gets its own failed line, never its inner calls', async () => {
    const lines: Array<{ level: string; message: string }> = []
    http.replies.push(reply(null, 'sign_in_resolver', { role: 'admin' }), toolReply('done'))
    const runner = new AgentRunner({
      tokenTracker: new TokenTracker(), systemPrompt: 'sys', agentName: 'planner', orgId: 'org-test', runDir,
      model: 'openrouter:qwen/qwen3-coder', maxIterations: 10,
      log: (level, message) => { if (level !== 'debug') lines.push({ level, message }) },
      mcpClient: { ...fakeBrowser(), takeTimedOutCall: vi.fn(() => 'browser_click') } as never,
      additionalTools: [DONE, { type: 'function', function: { name: 'sign_in_resolver', description: 'Sign in.', parameters: { type: 'object', properties: {} } } }],
      additionalToolHandler: async () => 'ok',
    })
    await runner.run('go').catch(() => undefined)
    expect(lines[0]).toEqual({ level: 'warn', message: 'plan · did · signed in as "admin" with its sign-in helper · it failed' })
    expect(lines.some((l) => l.message.includes('clicked'))).toBe(false)
  })
})
