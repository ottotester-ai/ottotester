/**
 * What a run log endpoint reads back for the AI's text. A new run saves what
 * the AI wrote as its own line, as written, with the run's hidden values
 * masked (ADR 0048). A run saved before that kept the AI's reasoning in a
 * line's details, which are dropped when read.
 *
 * Real Mongo, read through `testRunLogRepo.getByRun`, the reader both log
 * endpoints use. A new run's lines come from a real agent loop pointed at a
 * fake model, written through the repository as the run's log does.
 */
import mongoose from 'mongoose'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => { process.env.API_CALL_DELAY_MS = '0' })
vi.mock('@server/infrastructure/llm/modelClients.js', async () =>
  (await import('@server/application/agents/__tests__/_fakeModel.js')).fakeModelClients())
const { fakeModel: http, fakeFetch, resetFakeModel, toolReply } =
  await import('@server/application/agents/__tests__/_fakeModel.js')

/** Per-file database, outside `PROTECTED_DATABASES`, like its siblings. */
const TEST_DB = 'ottotester-run-log-reasoning-test'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}

const mongoReachable = await probeMongo()
const { testRunLogRepo } = await import('@server/domain/testRuns/runLogRepository.js')
const { AgentRunner } = await import('@server/application/agents/agentRunner.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')

afterAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
  await mongoose.disconnect()
})

const WORKSPACE = 'ws-run-log-reasoning'
const USERNAME = 'librarian@example.test'
const PASSWORD = 'Shelf-Key-2291'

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
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-log-reasoning-'))
  vi.stubGlobal('fetch', fakeFetch)
})
afterEach(() => {
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
  vi.unstubAllGlobals()
})

const savedText = (rows: Array<{ message: string; details?: string }>) =>
  rows.map((r) => `${r.message}\n${r.details ?? ''}`).join('\n')

describe.skipIf(!mongoReachable)('AI reasoning in a saved run log', () => {
  it("is saved for a new run as its own line, as written, with a hidden value masked", async () => {
    const runId = 'run-new'
    // One write at a time, so the lines keep their order.
    let writes: Promise<void> = Promise.resolve()
    http.replies.push(
      textAndToolReply(`Signing in as ${USERNAME} with ${PASSWORD}, then open Loans.`, 'look'),
      toolReply('done'),
    )
    const runner = new AgentRunner({
      tokenTracker: new TokenTracker(),
      systemPrompt: 'sys',
      agentName: 'generator',
      orgId: 'org-test',
      runDir,
      model: 'openrouter:qwen/qwen3-coder',
      maxIterations: 10,
      logLevel: 'trace',
      log: (level, message, details) => { writes = writes.then(() => testRunLogRepo.append(runId, WORKSPACE, level, message, details)) },
      additionalTools: [
        { type: 'function', function: { name: 'look', description: 'Look.', parameters: { type: 'object', properties: {} } } },
        { type: 'function', function: { name: 'done', description: 'Finish.', parameters: { type: 'object', properties: {} } } },
      ],
      hiddenValues: () => [PASSWORD],
      additionalToolHandler: async () => 'ok',
    })
    expect((await runner.run('go')).stopReason).toBe('done_called')
    await writes

    const rows = await testRunLogRepo.getByRun(runId)
    const turns = rows.filter((r) => /\] Iteration \d+ —/.test(r.message))
    expect(turns.map((r) => [r.level, r.message, r.details])).toEqual([
      ['debug', '[generator] Iteration 1 — 1 action', 'Actions:\n→ look'],
      ['debug', '[generator] Iteration 2 — 1 action', 'Actions:\n→ done'],
    ])
    // The AI's words, read back as saved: the username shown, the password masked.
    expect(rows.filter((r) => r.message.startsWith('write · said')).map((r) => r.message)).toEqual([
      `write · said\nSigning in as ${USERNAME} with ***, then open Loans.`,
    ])
    expect(savedText(rows)).not.toContain(PASSWORD)
  })

  it('is dropped from an older run\'s saved lines when read, keeping their Actions', async () => {
    const runId = 'run-old'
    await testRunLogRepo.append(runId, WORKSPACE, 'info', '[generator] Iteration 1 — 1 action',
      `Reasoning:\nI'll sign in as ${USERNAME}.\n\nActions:\n→ browser_click(Sign in)`)
    await testRunLogRepo.append(runId, WORKSPACE, 'info', '[generator] Iteration 2',
      `Reasoning:\nThe password is ${PASSWORD}.`)
    await testRunLogRepo.append(runId, WORKSPACE, 'info', 'Wrote 1 of 1 tests', 'Plain details')

    const rows = await testRunLogRepo.getByRun(runId)
    expect(rows.map((r) => r.details)).toEqual(['Actions:\n→ browser_click(Sign in)', undefined, 'Plain details'])
    expect(savedText(rows)).not.toContain('Reasoning')

    // The stored rows are left as they were.
    const { TestRunLog } = await import('@server/db/models/TestRunLog.js')
    const stored = await TestRunLog.find({ runId }).sort({ sequence: 1 }).lean()
    expect(stored[0]!.details).toContain(USERNAME)
  })
})

describe.skipIf(!mongoReachable)('a run log read with a level from a request', () => {
  it('matches the level as plain text, so a query object widens nothing', async () => {
    const runId = 'run-level'
    await testRunLogRepo.append(runId, WORKSPACE, 'info', 'an info line')
    await testRunLogRepo.append(runId, WORKSPACE, 'warn', 'a warn line')
    expect((await testRunLogRepo.getByRun(runId, { level: 'warn' })).map((r) => r.message)).toEqual(['a warn line'])
    const widened = { $ne: 'nothing' } as unknown as 'warn'
    expect(await testRunLogRepo.getByRun(runId, { level: widened })).toEqual([])
    expect(await testRunLogRepo.countByRun(runId, widened)).toBe(0)
    expect(await testRunLogRepo.countByRun(runId)).toBe(2)
  })
})
