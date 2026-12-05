/**
 * A tool named in `unloggedToolResults` gives its answer to the model and
 * to nobody else: not the agent's debug file, not its run log, even at the
 * most detailed log level.
 *
 * Everything is real but the HTTP endpoint, as in
 * `agentRunnerMalformedToolCall.test.ts`: the agent loop, the AI SDK and
 * the OpenRouter client, pointed at a fake fetch, so the test reads the
 * request the model would get.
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

const SECRET = 'Reset here: https://app.test/reset?t=SECRET-TOKEN, code 482913'

const TOOLS: ChatCompletionTool[] = [
  { type: 'function', function: { name: 'read_test_mailbox', description: 'Read an email.', parameters: { type: 'object', properties: { to: { type: 'string' } } } } },
  { type: 'function', function: { name: 'look', description: 'Look.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'done', description: 'Finish.', parameters: { type: 'object', properties: {} } } },
]

let runDir: string
beforeEach(() => {
  resetFakeModel()
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-unlogged-'))
  vi.stubGlobal('fetch', fakeFetch)
})
afterEach(() => {
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
  vi.unstubAllGlobals()
})

async function runWith(unlogged: string[] | undefined) {
  const logLines: string[] = []
  http.replies.push(toolReply('read_test_mailbox', '{"to":"casey+a1@acme.test"}'), toolReply('look', '{}'), toolReply('done', '{}'))
  const runner = new AgentRunner({
    tokenTracker: new TokenTracker(),
    systemPrompt: 'sys',
    agentName: 'planner',
    orgId: 'org-test',
    runDir,
    model: 'openrouter:qwen/qwen3-coder',
    maxIterations: 10,
    logLevel: 'trace',
    log: (_level, message, details) => { logLines.push(`${message} ${details ?? ''}`) },
    additionalTools: TOOLS,
    ...(unlogged ? { unloggedToolResults: unlogged } : {}),
    additionalToolHandler: async (name) => (name === 'read_test_mailbox' ? SECRET : 'looked'),
  })
  const result = await runner.run('go')
  const debugFile = fs.readFileSync(path.join(runDir, 'planner-agent.log'), 'utf-8')
  return { result, logLines, debugFile }
}

describe('unloggedToolResults', () => {
  it("gives the model the tool's answer but keeps it out of the debug file and the run log", async () => {
    const { result, logLines, debugFile } = await runWith(['read_test_mailbox'])
    expect(result.stopReason).toBe('done_called')
    const toolMessage = http.requests[1].messages.find((m) => m.role === 'tool')
    expect(toolMessage?.content).toBe(SECRET)
    expect(debugFile).toContain('TOOL RESULT (read_test_mailbox)')
    expect(debugFile).not.toContain('SECRET-TOKEN')
    expect(debugFile).not.toContain('482913')
    expect(logLines.join('\n')).toContain('read_test_mailbox')
    expect(logLines.join('\n')).not.toMatch(/SECRET-TOKEN|482913/)
    // Other tools are logged as before.
    expect(debugFile).toContain('looked')
  })

  it("keeps a text of the prompt out of both too, and says how long it was, on each run", async () => {
    const code = `open('${'x'.repeat(1_500)}', 'Eligibility')`
    const logLines: string[] = []
    for (const prompt of [`Write it.\n\n${code}\n\nNow.`, `The last one was refused.\n\nWrite it.\n\n${code}\n\nNow.`]) {
      http.replies.push(toolReply('look', '{}'), toolReply('done', '{}'))
      const runner = new AgentRunner({
        tokenTracker: new TokenTracker(), systemPrompt: 's'.repeat(5_000), agentName: 'planner', orgId: 'org-test', runDir,
        model: 'openrouter:qwen/qwen3-coder', maxIterations: 10, logLevel: 'trace',
        log: (_level, message, details) => { logLines.push(`${message} ${details ?? ''}`) },
        additionalTools: TOOLS, additionalToolHandler: async () => 'looked',
      })
      await runner.run(prompt, { unlogged: code })
      const sent = http.requests.at(-1)!.messages.find((m) => m.role === 'user')
      expect(JSON.stringify(sent)).toContain('Eligibility')
      // What it sends beside the prompt, with room for later turns.
      expect(runner.charsBeside()).toBeGreaterThan(105_000 + TOOLS.length * 50)
      expect(runner.charsBeside()).toBeLessThan(107_000)
    }
    const debugFile = fs.readFileSync(path.join(runDir, 'planner-agent.log'), 'utf-8')
    expect(debugFile).toContain('Write it.\n\n[1,523 characters, not logged]\n\nNow.')
    expect(debugFile).toContain('The last one was refused.')
    expect(`${debugFile}${logLines.join('\n')}`).not.toContain('Eligibility')
  })

  it("logs the answer as before for a tool that isn't named", async () => {
    const { debugFile } = await runWith(undefined)
    expect(debugFile).toContain('SECRET-TOKEN')
  })
})

// `report_app_unavailable` describes the page, which may hold a token no
// one listed as hidden. Its arguments reach its handler, which logs a
// cleaned copy, and no log.
describe('unloggedToolArgs', () => {
  const REPORT = '{"pageShows":"Installer at /setup?token=UNKNOWN-TOKEN-77"}'
  async function reportWith(unloggedArgs: string[] | undefined) {
    const logLines: string[] = []
    const seen: unknown[] = []
    http.replies.push(toolReply('report_app_unavailable', REPORT), toolReply('done', '{}'))
    const runner = new AgentRunner({
      tokenTracker: new TokenTracker(), systemPrompt: 'sys', agentName: 'planner', orgId: 'org-test', runDir,
      model: 'openrouter:qwen/qwen3-coder', maxIterations: 10, logLevel: 'trace',
      log: (_level, message, details) => { logLines.push(`${message} ${details ?? ''}`) },
      additionalTools: [...TOOLS, { type: 'function', function: { name: 'report_app_unavailable', description: 'Stop.', parameters: { type: 'object', properties: { pageShows: { type: 'string' } } } } }],
      ...(unloggedArgs ? { unloggedToolArgs: unloggedArgs } : {}),
      additionalToolHandler: async (name, args) => { seen.push(args); return 'Stopped.' },
    })
    await runner.run('go')
    const debugFile = fs.readFileSync(path.join(runDir, 'planner-agent.log'), 'utf-8')
    return { all: `${debugFile}\n${logLines.join('\n')}`, seen }
  }

  it("keeps the tool's arguments out of the debug file and the run log, at trace level, and still hands them to the handler", async () => {
    const { all, seen } = await reportWith(['report_app_unavailable'])
    expect(seen).toContainEqual({ pageShows: 'Installer at /setup?token=UNKNOWN-TOKEN-77' })
    expect(all).toContain('report_app_unavailable')
    expect(all).not.toContain('UNKNOWN-TOKEN-77')
  })

  it("logs the arguments as before for a tool that isn't named", async () => {
    const { all } = await reportWith(undefined)
    expect(all).toContain('UNKNOWN-TOKEN-77')
  })
})

// A refusal of a script quotes its lines in backticks. A model that repeats
// one line, in its tool call or its text, must not log it either.
describe('doNotLog', () => {
  const LINE = "await expect(page.locator('body')).toBeVisible()"
  it('keeps a line quoted in backticks out of every log, when the model repeats only that line', async () => {
    const logLines: string[] = []
    http.replies.push(toolReply('look', JSON.stringify({ note: LINE })), toolReply('done', '{}'))
    const runner = new AgentRunner({
      tokenTracker: new TokenTracker(), systemPrompt: 'sys', agentName: 'generator', orgId: 'org-test', runDir,
      model: 'openrouter:qwen/qwen3-coder', maxIterations: 10, logLevel: 'trace',
      log: (_level, message, details) => { logLines.push(`${message} ${details ?? ''}`) },
      additionalTools: [...TOOLS, { type: 'function', function: { name: 'look', description: 'Look.', parameters: { type: 'object', properties: { note: { type: 'string' } } } } }],
      additionalToolHandler: async () => 'looked',
    })
    runner.doNotLog(`ATTEMPT 2 OF 3 — the spec was rejected:\n\nscript-check: line 6: \`${LINE}\` passes on any page that loads.`)
    await runner.run('Write it.')
    const debugFile = fs.readFileSync(path.join(runDir, 'generator-agent.log'), 'utf-8')
    expect(`${debugFile}\n${logLines.join('\n')}`).not.toContain("locator('body')")
    expect(debugFile).toContain('look')
  })
})

describe("doNotLog with the healer's whole-heal refusal", () => {
  it('keeps the refusal out of the debug file, the run log and trace output, in the next prompt and when the model repeats a check, while the model reads it', async () => {
    const { healChecksLost, fixProblemsMessage } = await import('@server/application/scriptProcessing/index.js')
    const testOf = (check: string) => `import { test, expect } from '@playwright/test'\ntest('t', async ({ page }) => {\n  await test.step('The results show', async () => {\n    ${check}\n  })\n})\n`
    const KEPT = "await expect(page.getByText('Zanzibar ledger')).toContainText('Zanzibar ledger')"
    const lost = healChecksLost(testOf(KEPT), testOf("await expect(page.getByText('Zanzibar ledger')).toBeVisible()"))
    expect(lost).toHaveLength(1)
    const refusal = fixProblemsMessage({ what: 'The fix was not kept', fix: 'Put each check below back', nextStep: 'call `done` again', problems: lost.map(p => `- ${p}`) })
    const logLines: string[] = []
    http.replies.push(toolReply('look', JSON.stringify({ note: KEPT })), toolReply('done', '{}'))
    const runner = new AgentRunner({
      tokenTracker: new TokenTracker(), systemPrompt: 'sys', agentName: 'healer', orgId: 'org-test', runDir,
      model: 'openrouter:qwen/qwen3-coder', maxIterations: 10, logLevel: 'trace',
      log: (_level, message, details) => { logLines.push(`${message} ${details ?? ''}`) },
      additionalTools: [...TOOLS, { type: 'function', function: { name: 'look', description: 'Look.', parameters: { type: 'object', properties: { note: { type: 'string' } } } } }],
      additionalToolHandler: async () => 'looked',
    })
    runner.doNotLog(refusal)
    await runner.run(`Fix the test.\n\n${refusal}`)
    const debugFile = fs.readFileSync(path.join(runDir, 'healer-agent.log'), 'utf-8')
    expect(`${debugFile}\n${logLines.join('\n')}`).not.toContain('Zanzibar')
    expect(JSON.stringify(http.requests ?? http)).toContain('Zanzibar ledger')
  })
})
