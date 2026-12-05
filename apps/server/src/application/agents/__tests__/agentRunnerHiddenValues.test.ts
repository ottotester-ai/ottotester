/**
 * A value on the run's hidden list never reaches the model, the agent's
 * debug file, its run log or a tool's trace span: not in a page snapshot
 * taken after OttoTester typed it, and not in the prompt.
 *
 * The case it guards: `fill_from_test_data` types a secret Test Data Set
 * value into a plain text field, and the next `browser_snapshot` shows the
 * field with the value in it (`textbox "Note" [ref=e15]: <value>`).
 *
 * Everything is real but the HTTP endpoint and the browser, as in
 * `agentRunnerUnloggedToolResults.test.ts`: the agent loop, the AI SDK and
 * the model client, pointed at a fake fetch, so the test reads the request
 * the model would get. Spans go to an in-memory exporter.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { trace as otelTrace } from '@opentelemetry/api'
import { TracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace'
import type { ChatCompletionTool } from 'openai/resources/chat/completions'

vi.hoisted(() => { process.env.API_CALL_DELAY_MS = '0' })

vi.mock('@server/infrastructure/llm/modelClients.js', async () => (await import('./_fakeModel.js')).fakeModelClients())
const { fakeModel: http, fakeFetch, resetFakeModel, toolReply } = await import('./_fakeModel.js')

const spans = new InMemorySpanExporter()
otelTrace.setGlobalTracerProvider(new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: spans })] }))

const { AgentRunner } = await import('@server/application/agents/agentRunner.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')

const SECRET = 'Private note from Casey'
const SNAPSHOT = `- textbox "Textarea" [ref=e15]: ${SECRET}\n- button "Submit" [ref=e16]`

const SNAPSHOT_TOOL: ChatCompletionTool = {
  type: 'function',
  function: { name: 'browser_snapshot', description: 'Read the page.', parameters: { type: 'object', properties: {} } },
}
const OWN_TOOLS: ChatCompletionTool[] = [
  { type: 'function', function: { name: 'fill_from_test_data', description: 'Type a secret.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'done', description: 'Finish.', parameters: { type: 'object', properties: {} } } },
]

/** A browser whose snapshot shows the field with the typed value. */
function fakeBrowser() {
  return {
    getSdkToolSchemas: () => [SNAPSHOT_TOOL],
    isOwnTool: (name: string) => name === 'browser_snapshot',
    callTool: vi.fn(async () => ({ content: SNAPSHOT, isError: false })),
  }
}

let runDir: string
beforeEach(() => {
  resetFakeModel()
  spans.reset()
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hidden-'))
  vi.stubGlobal('fetch', fakeFetch)
})
afterEach(() => {
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
  vi.unstubAllGlobals()
})

/** Type the secret, read the page, finish. The hidden list starts as
 * `startWith`, and the fill tool adds the value it types, as
 * `AgentContext.hideValues` does. */
async function typeThenSnapshot(options: { hidden?: boolean; startWith?: string[]; prompt?: string } = {}) {
  const hiddenList = [...(options.startWith ?? [])]
  const logLines: string[] = []
  http.replies.push(toolReply('fill_from_test_data'), toolReply('browser_snapshot'), toolReply('done'))
  const runner = new AgentRunner({
    tokenTracker: new TokenTracker(),
    systemPrompt: 'sys',
    agentName: 'generator',
    orgId: 'org-test',
    runDir,
    model: 'openrouter:qwen/qwen3-coder',
    maxIterations: 10,
    logLevel: 'trace',
    log: (_level, message, details) => { logLines.push(`${message} ${details ?? ''}`) },
    mcpClient: fakeBrowser() as never,
    additionalTools: OWN_TOOLS,
    ...(options.hidden === false ? {} : { hiddenValues: () => hiddenList }),
    additionalToolHandler: async (name) => {
      if (name === 'fill_from_test_data') {
        hiddenList.push(SECRET)
        return '{"ok":true,"filled":"note"}'
      }
      return 'ok'
    },
  })
  const result = await runner.run(options.prompt ?? 'go')
  const debugFile = fs.readFileSync(path.join(runDir, 'generator-agent.log'), 'utf-8')
  const toolSpans = spans.getFinishedSpans().filter((s) => s.name === 'tool:browser_snapshot')
  return { result, logLines, debugFile, toolSpans }
}

const everything = (r: Awaited<ReturnType<typeof typeThenSnapshot>>) =>
  [JSON.stringify(http.requests), r.logLines.join('\n'), r.debugFile, JSON.stringify(r.toolSpans.map((s) => s.attributes))].join('\n')

describe('hiddenValues', () => {
  it('shows the model a snapshot taken after the secret was typed with only the placeholder in its place', async () => {
    const r = await typeThenSnapshot()
    expect(r.result.stopReason).toBe('done_called')
    const snapshotResult = http.requests[2].messages.filter((m) => m.role === 'tool').at(-1)
    expect(JSON.stringify(snapshotResult)).toContain('textbox \\"Textarea\\" [ref=e15]: ***')
    expect(JSON.stringify(snapshotResult)).toContain('[ref=e16]')
    expect(r.toolSpans).toHaveLength(1)
    expect(String(r.toolSpans[0].attributes['tool.result'])).toContain('[ref=e15]: ***')
    expect(everything(r)).not.toContain(SECRET)
  })

  it('scrubs a hidden value from the prompt, as a failure in a healer\'s prompt can carry one', async () => {
    const r = await typeThenSnapshot({ startWith: [SECRET], prompt: `The test failed: expected "${SECRET}" in the summary.` })
    expect(http.requests[0].messages.find((m) => m.role === 'user')?.content).toContain('expected "***" in the summary')
    expect(everything(r)).not.toContain(SECRET)
  })

  it('leaves a value shorter than four characters, which would match element refs', async () => {
    await typeThenSnapshot({ startWith: ['e15'] })
    expect(JSON.stringify(http.requests[2].messages)).toContain('[ref=e15]')
  })

  it('shows the value as before for an agent with no hidden list', async () => {
    const r = await typeThenSnapshot({ hidden: false })
    expect(JSON.stringify(http.requests[2].messages)).toContain(SECRET)
    expect(r.result.stopReason).toBe('done_called')
  })
})
