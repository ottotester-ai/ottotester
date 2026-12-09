/**
 * A tool call whose arguments aren't one JSON object.
 *
 * The AI SDK keeps arguments that don't parse as the model's raw text. The
 * agent loop used to run the call with that text and send it back in the
 * history, where the OpenRouter client writes it as a quoted string and the
 * model's maker refuses the whole next request, ending the run. Now such a
 * call is not run, the model is told in its result, and the history gets
 * `{}` in its place.
 *
 * Everything is real but the HTTP endpoint: the agent loop, the model
 * gate, the AI SDK, and the OpenRouter client as the model client factory
 * builds it. Only the key and address are the test's, pointed at a fake
 * fetch, so the tests read the requests a supplier would get.
 *
 * The same harness also checks that a tool precondition refuses only the
 * calls the model makes, never a tool handler's own browser calls.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import type { ChatCompletionTool } from 'openai/resources/chat/completions'

// No pause between steps, read when the runner loads.
vi.hoisted(() => { process.env.API_CALL_DELAY_MS = '0' })

vi.mock('@server/infrastructure/llm/modelClients.js', async () => (await import('./_fakeModel.js')).fakeModelClients())
const { fakeModel: http, fakeFetch, resetFakeModel } = await import('./_fakeModel.js')

const {
  AgentRunner, malformedToolCallNote, isMalformedToolCallRefusal,
  MALFORMED_TOOL_CALLS_STOP, MALFORMED_TOOL_CALL_REFUSED, LLM_CALL_FAILED,
  cutOffToolCallNote, cutOffToolCallsStop,
} = await import('@server/application/agents/agentRunner.js')
const { resolveMaxOutputTokens } = await import('@server/infrastructure/llm/index.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')

let runDir: string

beforeEach(() => {
  resetFakeModel()
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-malformed-'))
  process.env.MAX_AGENT_LLM_RETRIES = '2'
  vi.stubGlobal('fetch', fakeFetch)
})

afterEach(() => {
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
  delete process.env.MAX_AGENT_LLM_RETRIES
  vi.unstubAllGlobals()
})

const TOOLS: ChatCompletionTool[] = [
  { type: 'function', function: { name: 'look', description: 'Look at the page.', parameters: { type: 'object', properties: { text: { type: 'string' } } } } },
  { type: 'function', function: { name: 'done', description: 'Finish.', parameters: { type: 'object', properties: {} } } },
]

/** A chat completion holding these tool calls, each with its arguments as
 * the model wrote them. */
function toolReply(...toolCalls: Array<[name: string, args: string]>): () => Response {
  return () => new Response(JSON.stringify({
    id: `gen-${http.requests.length}`, object: 'chat.completion', created: 0, model: 'qwen/qwen3-coder',
    choices: [{
      index: 0, finish_reason: 'tool_calls',
      message: {
        role: 'assistant', content: null,
        tool_calls: toolCalls.map(([name, args], i) => ({
          id: `call_${http.requests.length}_${i}`, type: 'function', function: { name, arguments: args },
        })),
      },
    }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

/** A chat completion with text and no tool call. */
function textReply(): () => Response {
  return () => new Response(JSON.stringify({
    id: 'gen-text', object: 'chat.completion', created: 0, model: 'qwen/qwen3-coder',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Thinking it over.' } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

/** The aggregator's refusal from the live run: its own wrapper, with the
 * maker's reply forwarded in `metadata.raw`. */
function forwardedRefusal(): () => Response {
  const maker = {
    error: {
      code: 'invalid_parameter_error', param: null, type: 'invalid_request_error',
      message: 'The "function.arguments" parameter of the code model must be in JSON format.',
    },
  }
  return () => new Response(JSON.stringify({
    error: { message: 'Provider returned error', code: 400, metadata: { raw: `data: ${JSON.stringify(maker)}`, provider_name: 'Alibaba' } },
  }), { status: 400, headers: { 'content-type': 'application/json' } })
}

/** A chat completion cut off at the output limit, holding these tool calls.
 * Its arguments are whatever the limit left. */
function cutOffReply(...toolCalls: Array<[name: string, args: string]>): () => Response {
  return () => new Response(JSON.stringify({
    id: `gen-${http.requests.length}`, object: 'chat.completion', created: 0, model: 'qwen/qwen3-coder',
    choices: [{
      index: 0, finish_reason: 'length',
      message: {
        role: 'assistant', content: null,
        tool_calls: toolCalls.map(([name, args], i) => ({
          id: `call_${http.requests.length}_${i}`, type: 'function', function: { name, arguments: args },
        })),
      },
    }],
    usage: {
      prompt_tokens: 10, completion_tokens: 32768, total_tokens: 32778,
      completion_tokens_details: { reasoning_tokens: 1200 },
    },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

function makeRunner(opts: {
  tracker?: InstanceType<typeof TokenTracker>
  preconditions?: Record<string, (args: Record<string, unknown>) => string | null>
  lines?: string[]
  /** A stand-in browser client, for the precondition case. */
  mcpClient?: unknown
  /** Runs inside the tool handler, before it answers. */
  handle?: (name: string) => Promise<void>
} = {}) {
  const ran: Array<{ name: string; args: Record<string, unknown> }> = []
  const runner = new AgentRunner({
    tokenTracker: opts.tracker ?? new TokenTracker(),
    systemPrompt: 'sys',
    agentName: 'planner',
    orgId: 'org-test',
    runDir,
    model: 'openrouter:qwen/qwen3-coder',
    maxIterations: 10,
    additionalTools: TOOLS,
    additionalToolHandler: async (name, args) => { ran.push({ name, args }); await opts.handle?.(name); return 'ok' },
    ...(opts.preconditions ? { toolPreconditions: opts.preconditions } : {}),
    ...(opts.mcpClient ? { mcpClient: opts.mcpClient as never } : {}),
    ...(opts.lines ? { log: (level: string, message: string) => { opts.lines!.push(`${level} ${message}`) } } : {}),
  })
  return { runner, ran }
}

/** The warnings and errors a run logged. */
const alerts = (lines: string[]) => lines.filter(l => l.startsWith('warn ') || l.startsWith('error '))
/** The cut-off lines: token counts are internals, so they are at debug. */
const cutOffLines = (lines: string[]) => lines.filter(l => l.startsWith('debug ') && / was cut off at the output limit /.test(l))

/** The assistant tool calls and tool results in a request, in order. */
function toolTurns(request: { messages: Array<Record<string, any>> }) {
  return {
    calls: request.messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? []),
    results: request.messages.filter(m => m.role === 'tool'),
  }
}

describe('a reply with a malformed tool call', () => {
  it('is not run, the model is told, and the next request carries {} in its place', async () => {
    http.replies.push(toolReply(['look', '{"text": "Sign in']), toolReply(['done', '{}']))
    const { runner, ran } = makeRunner()

    const result = await runner.run('go')

    expect(result.stopReason).toBe('done_called')
    expect(ran.map(r => r.name)).toEqual(['done'])
    const { calls, results } = toolTurns(http.requests[1])
    expect(calls).toEqual([expect.objectContaining({ id: 'call_1_0', function: { name: 'look', arguments: '{}' } })])
    expect(results).toEqual([expect.objectContaining({ tool_call_id: 'call_1_0', content: malformedToolCallNote('look') })])
    expect(JSON.stringify(http.requests[1])).not.toContain('Sign in')
  })

  // Text, an array, a number or a boolean is malformed. Null or no
  // arguments mean none and run with {}, as they always have.
  it.each([
    ['text that does not parse', '{"text": "Sign in', false],
    ['a JSON string', '"Sign in"', false],
    ['an array', '["Sign in"]', false],
    ['a number', '5', false],
    ['a boolean', 'true', false],
    ['null', 'null', true],
    ['no arguments', '', true],
    ['an empty object', '{}', true],
  ])('with %s as its arguments, runs only when they are an object or none', async (_label, args, runs) => {
    http.replies.push(toolReply(['look', args]), toolReply(['done', '{}']))
    const { runner, ran } = makeRunner()

    await runner.run('go')

    expect(ran.filter(r => r.name === 'look')).toEqual(runs ? [{ name: 'look', args: {} }] : [])
    const { calls, results } = toolTurns(http.requests[1])
    expect(JSON.parse(calls[0].function.arguments)).toEqual({})
    expect(results[0].content === malformedToolCallNote('look')).toBe(!runs)
  })

  it('runs the good call in a reply that also has a malformed one', async () => {
    http.replies.push(toolReply(['look', '{"text'], ['look', '{"text":"Home"}']), toolReply(['done', '{}']))
    const { runner, ran } = makeRunner()

    await runner.run('go')

    expect(ran).toEqual([{ name: 'look', args: { text: 'Home' } }, { name: 'done', args: {} }])
    const { calls, results } = toolTurns(http.requests[1])
    expect(calls.map(c => c.function.arguments)).toEqual(['{}', '{"text":"Home"}'])
    expect(results.map(r => r.content)).toEqual([malformedToolCallNote('look'), 'ok'])
  })

  it('records its usage once, like any other call, and asks nothing extra', async () => {
    http.replies.push(toolReply(['look', '{"text']), toolReply(['done', '{}']))
    const tracker = new TokenTracker()
    const { runner } = makeRunner({ tracker })

    await runner.run('go')

    expect(http.requests).toHaveLength(2)
    expect(tracker.getCalls()).toHaveLength(2)
  })
})

describe('a model that keeps sending malformed tool calls', () => {
  it('stops after the third such reply when MAX_AGENT_LLM_RETRIES is 2', async () => {
    http.replies.push(toolReply(['look', '{']), toolReply(['look', '{']), toolReply(['look', '{']), toolReply(['done', '{}']))
    const { runner, ran } = makeRunner()

    const result = await runner.run('go')

    expect(result).toMatchObject({ stopReason: 'error', failure: 'malformedToolCall', error: MALFORMED_TOOL_CALLS_STOP, iterations: 3 })
    expect(http.requests).toHaveLength(3)
    expect(ran).toEqual([])
  })

  it('stops at the first such reply when MAX_AGENT_LLM_RETRIES is 0', async () => {
    process.env.MAX_AGENT_LLM_RETRIES = '0'
    http.replies.push(toolReply(['look', '{']), toolReply(['done', '{}']))
    const { runner } = makeRunner()

    const result = await runner.run('go')

    expect(result).toMatchObject({ failure: 'malformedToolCall', error: MALFORMED_TOOL_CALLS_STOP })
    expect(http.requests).toHaveLength(1)
  })

  it('still counts across a reply with no tool call', async () => {
    http.replies.push(toolReply(['look', '{']), textReply(), toolReply(['look', '{']), toolReply(['look', '{']), toolReply(['done', '{}']))
    const { runner } = makeRunner()

    const result = await runner.run('go')

    expect(result).toMatchObject({ failure: 'malformedToolCall' })
    expect(http.requests).toHaveLength(4)
  })

  it('starts counting again after a call with object arguments, even one a precondition rejects', async () => {
    http.replies.push(
      toolReply(['look', '{']), toolReply(['look', '{']),
      toolReply(['look', '{"text":"Home"}']),
      toolReply(['look', '{']), toolReply(['look', '{']),
      toolReply(['done', '{}']),
    )
    const { runner, ran } = makeRunner({ preconditions: { look: () => 'Not now.' } })

    const result = await runner.run('go')

    expect(result.stopReason).toBe('done_called')
    expect(ran.map(r => r.name)).toEqual(['done'])
  })
})

describe('a tool precondition', () => {
  it('refuses the model\'s own call, but not the same browser tool called from a tool handler', async () => {
    // On a sign-in provider's page the planner's guard refuses
    // browser_run_code_unsafe, while sign_in_resolver runs the curated
    // recipe through that same tool from its handler. The recipe must run.
    const browserCalls: string[] = []
    const mcpClient = {
      getSdkToolSchemas: (): ChatCompletionTool[] => [
        { type: 'function', function: { name: 'browser_run_code_unsafe', description: 'Run code in the page.', parameters: { type: 'object', properties: { code: { type: 'string' } } } } },
      ],
      isOwnTool: (name: string) => name === 'browser_run_code_unsafe',
      callTool: async (name: string) => { browserCalls.push(name); return { content: 'ran', isError: false } },
    }
    http.replies.push(
      toolReply(['look', '{}'], ['browser_run_code_unsafe', '{"code":"async (page) => page.url()"}']),
      toolReply(['done', '{}']),
    )
    const { runner, ran } = makeRunner({
      mcpClient,
      preconditions: { browser_run_code_unsafe: () => 'Not on this page.' },
      handle: async name => { if (name === 'look') await mcpClient.callTool('browser_run_code_unsafe') },
    })

    const result = await runner.run('go')

    expect(result.stopReason).toBe('done_called')
    expect(ran.map(r => r.name)).toEqual(['look', 'done'])
    // One browser call reached the client: the handler's.
    expect(browserCalls).toEqual(['browser_run_code_unsafe'])
    const { results } = toolTurns(http.requests[1])
    expect(results).toEqual([
      expect.objectContaining({ tool_call_id: 'call_1_0', content: 'ok' }),
      expect.objectContaining({ tool_call_id: 'call_1_1', content: 'Not on this page.' }),
    ])
  })
})

describe('a tool call cut off at the output limit', () => {
  it('is not run, and the model is told it was cut off and to write less, not to resend valid JSON', async () => {
    http.replies.push(cutOffReply(['look', '{"text": "Sign in']), toolReply(['done', '{}']))
    const { runner, ran } = makeRunner()

    const result = await runner.run('go')

    expect(result.stopReason).toBe('done_called')
    expect(ran.map(r => r.name)).toEqual(['done'])
    const { calls, results } = toolTurns(http.requests[1])
    expect(calls).toEqual([expect.objectContaining({ id: 'call_1_0', function: { name: 'look', arguments: '{}' } })])
    expect(results).toEqual([expect.objectContaining({ tool_call_id: 'call_1_0', content: cutOffToolCallNote('look', resolveMaxOutputTokens()) })])
    expect(results[0].content).toMatch(/output limit of [\d,]+ tokens before the call was complete\. Write less in one reply/)
    expect(results[0].content).not.toMatch(/valid JSON/)
  })

  it('logs one debug line naming the step, the tool, the limit and the thinking, with no model text', async () => {
    const lines: string[] = []
    http.replies.push(cutOffReply(['look', '{"text": "Sign in']), toolReply(['done', '{}']))
    const { runner } = makeRunner({ lines })

    await runner.run('go')

    expect(alerts(lines)).toEqual([])
    expect(cutOffLines(lines)).toEqual([
      `debug [planner] Iteration 1 was cut off at the output limit (${resolveMaxOutputTokens()} tokens) in the middle of a call to look, which was not run. 1,200 of them were spent thinking.`,
    ])
    expect(lines.join('\n')).not.toContain('Sign in')
  })

  it('names every cut-off tool in the reply in one debug line', async () => {
    const lines: string[] = []
    http.replies.push(cutOffReply(['look', '{"text'], ['done', '{"x']), toolReply(['done', '{}']))
    const { runner } = makeRunner({ lines })

    await runner.run('go')

    expect(cutOffLines(lines)).toEqual([expect.stringMatching(/in the middle of calls to look, done, which were not run\./)])
  })

  it('still runs a complete call in the same cut-off reply', async () => {
    http.replies.push(cutOffReply(['look', '{"text":"Home"}'], ['look', '{"text']), toolReply(['done', '{}']))
    const { runner, ran } = makeRunner()

    await runner.run('go')

    expect(ran).toEqual([{ name: 'look', args: { text: 'Home' } }, { name: 'done', args: {} }])
    const { results } = toolTurns(http.requests[1])
    expect(results.map(r => r.content)).toEqual(['ok', cutOffToolCallNote('look', resolveMaxOutputTokens())])
  })

  it('leaves a malformed call in a reply that was not cut off as it was', async () => {
    const lines: string[] = []
    http.replies.push(toolReply(['look', '{"text']), toolReply(['done', '{}']))
    const { runner } = makeRunner({ lines })

    await runner.run('go')

    expect(toolTurns(http.requests[1]).results[0].content).toBe(malformedToolCallNote('look'))
    expect(alerts(lines)).toEqual([])
  })

  it('logs nothing new for a reply that finishes normally', async () => {
    const lines: string[] = []
    http.replies.push(toolReply(['done', '{}']))
    const { runner } = makeRunner({ lines })

    await runner.run('go')

    expect(alerts(lines)).toEqual([])
  })
})

describe('stopping after malformed replies that were cut off', () => {
  it('names the output limit when every reply was cut off', async () => {
    http.replies.push(cutOffReply(['look', '{']), cutOffReply(['look', '{']), cutOffReply(['look', '{']), toolReply(['done', '{}']))
    const { runner } = makeRunner()

    const result = await runner.run('go')

    expect(result).toMatchObject({ stopReason: 'error', failure: 'malformedToolCall', error: cutOffToolCallsStop(resolveMaxOutputTokens()), iterations: 3 })
    expect(result.error).toMatch(/^The model kept sending incomplete or invalid tool calls\. Its last reply reached the output limit of [\d,]+ tokens\.$/)
  })

  it('names the last reply\'s cut-off after two ordinary malformed replies', async () => {
    http.replies.push(toolReply(['look', '{']), toolReply(['look', '{']), cutOffReply(['look', '{']), toolReply(['done', '{}']))
    const { runner } = makeRunner()

    const result = await runner.run('go')

    expect(result).toMatchObject({ failure: 'malformedToolCall', error: cutOffToolCallsStop(resolveMaxOutputTokens()) })
  })

  it('keeps today\'s reason when the last malformed reply was not cut off', async () => {
    http.replies.push(cutOffReply(['look', '{']), cutOffReply(['look', '{']), toolReply(['look', '{']), toolReply(['done', '{}']))
    const { runner } = makeRunner()

    const result = await runner.run('go')

    expect(result).toMatchObject({ failure: 'malformedToolCall', error: MALFORMED_TOOL_CALLS_STOP })
  })

  it('logs the warning for the reply that ends the run when retries are off', async () => {
    process.env.MAX_AGENT_LLM_RETRIES = '0'
    const lines: string[] = []
    http.replies.push(cutOffReply(['look', '{']), toolReply(['done', '{}']))
    const { runner } = makeRunner({ lines })

    const result = await runner.run('go')

    expect(result).toMatchObject({ failure: 'malformedToolCall', error: cutOffToolCallsStop(resolveMaxOutputTokens()) })
    expect(cutOffLines(lines)).toEqual([
      expect.stringMatching(/^debug \[planner\] Iteration 1 was cut off at the output limit \(\d+ tokens\) in the middle of a call to look, which was not run\./),
    ])
    expect(alerts(lines)).toEqual([
      expect.stringMatching(/^error plan · error · The model kept sending incomplete or invalid tool calls\. Its last reply reached the output limit of [\d,]+ tokens · stopped after 1 such replies$/),
    ])
  })
})

describe('a supplier refusal over a malformed tool call', () => {
  it('stops with the plain reason, without asking again', async () => {
    http.replies.push(forwardedRefusal(), toolReply(['done', '{}']))
    const { runner } = makeRunner()

    const result = await runner.run('go')

    expect(result).toMatchObject({ stopReason: 'error', failure: 'malformedToolCall', error: MALFORMED_TOOL_CALL_REFUSED })
    expect(http.requests).toHaveLength(1)
  })

  it('leaves any other 400 as a refusal, with a fixed error', async () => {
    http.replies.push(() => new Response(JSON.stringify({ error: { message: 'Invalid model id', code: 400 } }), {
      status: 400, headers: { 'content-type': 'application/json' },
    }))
    const { runner } = makeRunner()

    const result = await runner.run('go')

    // The supplier's words stay in the debug line; the result carries the fixed one.
    expect(result).toMatchObject({ failure: 'supplierRefused', error: LLM_CALL_FAILED })
  })
})

describe('isMalformedToolCallRefusal', () => {
  const said = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode })

  it('matches a 400 naming function.arguments and JSON', () => {
    expect(isMalformedToolCallRefusal(said(400, 'The "function.arguments" parameter must be in JSON format.'))).toBe(true)
  })

  it('does not match another 400, or the same words with another status', () => {
    expect(isMalformedToolCallRefusal(said(400, 'Invalid JSON in the request body.'))).toBe(false)
    expect(isMalformedToolCallRefusal(said(400, 'function.arguments is too long'))).toBe(false)
    expect(isMalformedToolCallRefusal(said(500, 'The "function.arguments" parameter must be in JSON format.'))).toBe(false)
    expect(isMalformedToolCallRefusal(null)).toBe(false)
  })
})
