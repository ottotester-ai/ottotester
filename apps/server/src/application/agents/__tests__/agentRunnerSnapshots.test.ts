/**
 * What the model receives of the page snapshots in tool replies: the
 * per-reply cut, the snapshot window and the soft trim all keep a snapshot
 * whole, and cut only the text around it.
 *
 * Everything is real but the model endpoint and the browser (`_fakeModel`):
 * the agent loop, the AI SDK and the model client. The browser is a stand-in
 * whose replies are written here, in the shapes the real tool sends: a
 * `### Snapshot` section (a `browser_snapshot` reply, or an action reply with
 * its snapshot put inline) and a setup page's `- Page Snapshot:` sections.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { trace as otelTrace } from '@opentelemetry/api'
import { TracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace'
import type { ChatCompletionTool } from 'openai/resources/chat/completions'

vi.hoisted(() => {
  process.env.API_CALL_DELAY_MS = '0'
  // The lowest each setting allows, so a test needs only a few steps.
  process.env.MAX_TOOL_RESPONSE = '1000'
  process.env.SNAPSHOT_WINDOW = '2'
  process.env.CONTEXT_SOFT_TRIM_CHARS = '1000'
})

vi.mock('@server/infrastructure/llm/modelClients.js', async () => (await import('./_fakeModel.js')).fakeModelClients())
const { fakeModel, fakeFetch, resetFakeModel, toolReply } = await import('./_fakeModel.js')

const spans = new InMemorySpanExporter()
otelTrace.setGlobalTracerProvider(new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: spans })] }))

const { AgentRunner, cutOutsideSnapshots } = await import('@server/application/agents/agentRunner.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')

/** A page snapshot of `lines` elements, each with a ref, the last one
 * `last`. */
function snapshotOf(lines: number, last = `button "Last" [ref=e${lines}]`): string {
  return [...Array.from({ length: lines - 1 }, (_, i) => `  - link "Item ${i + 1}" [ref=e${i + 1}]`), `  - ${last}`].join('\n')
}

/** An action reply with its snapshot inline, as our client gives it. */
const actionReply = (n: number, snapshot = snapshotOf(5), before = '') =>
  `### Ran Playwright code\n\`\`\`js\nawait page.click('#n${n}')\n\`\`\`\n${before}### Page\n- Page URL: https://app.test/p${n}\n- Page Title: Page ${n}\n### Snapshot\n\`\`\`yaml\n${snapshot}\n\`\`\``

/** A setup page's reply, which shows each open page in its own section. */
const setupReply = (a: string, b: string) =>
  `### Paused at end of test. ready for interaction\n\n### Page 1 of 2\n- Page URL: https://app.test/a\n- Page Title: A\n- Page Snapshot:\n\`\`\`yaml\n${a}\n\`\`\`\n\n### Page 2 of 2\n- Page URL: https://app.test/b\n- Page Title: B\n- Page Snapshot:\n\`\`\`yaml\n${b}\n\`\`\`\n`

const TOOLS: ChatCompletionTool[] = ['browser_click', 'browser_snapshot', 'planner_setup_page'].map((name) => ({
  type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } },
}))
const DONE: ChatCompletionTool = { type: 'function', function: { name: 'done', description: 'Finish.', parameters: { type: 'object', properties: {} } } }

let runDir: string
beforeEach(() => {
  resetFakeModel()
  spans.reset()
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-snapshots-'))
  vi.stubGlobal('fetch', fakeFetch)
})
afterEach(() => {
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
  vi.unstubAllGlobals()
})

/** Run the agent through one browser call per reply, then `done`. Returns
 * the tool messages of each request the model got, by request. */
async function runThrough(replies: Array<[tool: string, reply: string]>, opts: { hidden?: string[] } = {}) {
  const queue = [...replies]
  for (const [tool] of replies) fakeModel.replies.push(toolReply(tool))
  fakeModel.replies.push(toolReply('done'))
  const runner = new AgentRunner({
    tokenTracker: new TokenTracker(),
    systemPrompt: 'sys',
    agentName: 'generator',
    orgId: 'org-test',
    runDir,
    model: 'openrouter:qwen/qwen3-coder',
    maxIterations: replies.length + 5,
    mcpClient: {
      getSdkToolSchemas: () => TOOLS,
      isOwnTool: (name: string) => name !== 'done',
      callTool: vi.fn(async () => ({ content: queue.shift()![1], isError: false })),
    } as never,
    additionalTools: [DONE],
    ...(opts.hidden ? { hiddenValues: () => opts.hidden! } : {}),
    additionalToolHandler: async () => 'ok',
  })
  const result = await runner.run('go')
  const toolTexts = fakeModel.requests.map((r) => r.messages.filter((m) => m.role === 'tool').map((m) => String(m.content)))
  return { result, toolTexts }
}

describe('the per-reply cut', () => {
  it('leaves a reply just under the limit as it is, and cuts one just over it', async () => {
    const under = 'a'.repeat(1000)
    const over = 'b'.repeat(1001)
    const { toolTexts } = await runThrough([['browser_click', under], ['browser_click', over]])
    expect(toolTexts[1][0]).toBe(under)
    expect(toolTexts[2][1]).toBe(`${'b'.repeat(1000)}\n[truncated]`)
  })

  it('keeps a snapshot whole past the limit, cutting only the text before and after it', async () => {
    const snapshot = snapshotOf(400)
    const reply = `${'x'.repeat(1500)}\n### Snapshot\n\`\`\`yaml\n${snapshot}\n\`\`\`\nafter the snapshot`
    const { toolTexts } = await runThrough([['browser_click', reply]])
    const sent = toolTexts[1][0]
    expect(sent).toContain(`${'x'.repeat(1000)}\n[truncated]`)
    expect(sent).toContain(`### Snapshot\n\`\`\`yaml\n${snapshot}\n\`\`\``)
    expect(sent).toContain('[ref=e400]')
    expect(sent).not.toContain('after the snapshot')
  })

  it("keeps the last element's ref of the largest page the planner visited", async () => {
    // The largest page of run 99c72444's app, the employee list, measured on
    // the real tool against the demo app: 8,713 characters of snapshot, 157
    // refs. Before it, more than the limit of other text, so a cut that
    // counted the snapshot would drop its end.
    const snapshot = snapshotOf(157, 'link "OrangeHRM, Inc" [ref=f3e295] [cursor=pointer]').padStart(8713, ' ')
    const { toolTexts } = await runThrough([['browser_click', actionReply(1, snapshot, `${'r'.repeat(9000)}\n`)]])
    expect(toolTexts[1][0]).toContain('link "OrangeHRM, Inc" [ref=f3e295] [cursor=pointer]')
  })

  it('changes nothing when cut again, so repeated compaction adds no markers', () => {
    const reply = `${'x'.repeat(1500)}\n### Snapshot\n\`\`\`yaml\n${snapshotOf(3)}\n\`\`\`\ntail`
    const once = cutOutsideSnapshots(reply, 1000, '\n[truncated]')
    expect(cutOutsideSnapshots(once, 1000, '\n[truncated]')).toBe(once)
  })
})

describe('the snapshot window', () => {
  it('counts inlined action replies and setup pages, and stubs only the snapshot of those outside it', async () => {
    const { toolTexts } = await runThrough([
      ['planner_setup_page', setupReply(snapshotOf(3, 'button "A" [ref=a3]'), snapshotOf(3, 'button "B" [ref=b3]'))],
      ['browser_click', actionReply(1)],
      ['browser_snapshot', actionReply(2)],
    ])
    // The last request: three replies with snapshots, a window of two.
    const [setup, click, snap] = toolTexts.at(-1)!
    expect(setup).not.toContain('[ref=a3]')
    expect(setup).not.toContain('[ref=b3]')
    // Each stub names its own page's address.
    expect(setup).toMatch(/Page 1 of 2[\s\S]*\[snapshot trimmed — URL=https:\/\/app\.test\/a,[\s\S]*Page 2 of 2[\s\S]*\[snapshot trimmed — URL=https:\/\/app\.test\/b,/)
    expect(setup).toContain('### Page 2 of 2')
    expect(setup).toContain('- Page URL: https://app.test/b')
    expect(click).toContain('[ref=e5]')
    expect(snap).toContain('[ref=e5]')
  })

  it('stubs an inlined action reply outside the window, keeping what ran and the page address', async () => {
    const { toolTexts } = await runThrough([['browser_click', actionReply(1)], ['browser_click', actionReply(2)], ['browser_click', actionReply(3)]])
    const oldest = toolTexts.at(-1)![0]
    expect(oldest).toContain("await page.click('#n1')")
    expect(oldest).toContain('- Page URL: https://app.test/p1')
    expect(oldest).toMatch(/\[snapshot trimmed — URL=https:\/\/app\.test\/p1, was ~\d+KB, iter \d+\]/)
    expect(oldest).not.toContain('[ref=')
  })
})

describe('the soft trim', () => {
  it('keeps a snapshot in the window whole when it is older than the last ten messages, and the stubs stable', async () => {
    // One snapshot reply, then enough plain replies to push it past the
    // last ten messages and the context over the soft-trim size.
    const plain = Array.from({ length: 8 }, (_, i) => ['browser_click', `${'p'.repeat(300)} ${i}`] as [string, string])
    const { toolTexts } = await runThrough([['browser_snapshot', actionReply(1, snapshotOf(60))], ...plain])
    const last = toolTexts.at(-1)!
    // The snapshot reply is the only one with a snapshot, so in the window.
    expect(last[0]).toContain('[ref=e60]')
    expect(last[0]).toContain('### Snapshot')
    // Old plain replies are cut to 200 characters, once.
    expect(last[1]).toBe(`${'p'.repeat(200)}\n[trimmed for context limits]`)
    // Compacted again on later steps, a reply already cut doesn't change.
    const before = toolTexts.at(-2)!
    const cut = before.map((t, i) => [t, i] as const).filter(([t]) => t.endsWith('[trimmed for context limits]'))
    expect(cut.length).toBeGreaterThan(0)
    for (const [t, i] of cut) expect(last[i]).toBe(t)
  })
})

describe('a secret on the page', () => {
  it('reaches the model and the trace scrubbed in an inlined action reply', async () => {
    const SECRET = 'Private note from Casey'
    const snapshot = `  - textbox "Note" [ref=e15]: ${SECRET}\n  - button "Save" [ref=e16]`
    const { toolTexts } = await runThrough([['browser_click', actionReply(1, snapshot)]], { hidden: [SECRET] })
    expect(toolTexts[1][0]).toContain('textbox "Note" [ref=e15]: ***')
    expect(JSON.stringify(fakeModel.requests)).not.toContain(SECRET)
    const toolSpans = spans.getFinishedSpans().filter((s) => s.name === 'tool:browser_click')
    expect(toolSpans.length).toBeGreaterThan(0)
    expect(JSON.stringify(toolSpans.map((s) => s.attributes))).not.toContain(SECRET)
  })
})
