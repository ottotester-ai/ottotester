/**
 * The truncation branch in the agent loop, driven end to end.
 *
 * `agentRunnerTruncation.test.ts` pins the predicate and the two message
 * constants. Those can all be correct while the loop never reaches them —
 * which is exactly the regression this file exists to catch. So this drives
 * a real `AgentRunner.run()` with a stubbed `generateText` and asserts on
 * the messages the SECOND call actually receives.
 *
 * Separate file rather than appended to the sibling because `vi.mock`
 * factories hoist above every import: a file that statically imports the
 * runner cannot also mock the SDK underneath it.
 *
 * Same hoisted-mocks pattern as `agentRunnerLlmGuards.test.ts`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { stepResponse } from '@server/infrastructure/llm/__tests__/_mockModel.js'

const calls = vi.hoisted(() => ({
  openaiChat: vi.fn((m: string) => `openai:${m}`),
  generateText: vi.fn(),
}))

// One mock where there were three. Only the client
// factory touches a provider SDK now.
vi.mock('@server/infrastructure/llm/modelClients.js', async () => {
  // Spread the real module and override only the client builder. The
  // rest of it — the metadata lookup `usage.ts` reads, the naming
  // helpers — has no side effects and no business being stubbed.
  const actual = await vi.importActual<Record<string, unknown>>(
    '@server/infrastructure/llm/modelClients.js',
  )
  return {
    ...actual,
  chatModel: (supplier: string, modelId: string) =>
    supplier === 'openai' ? calls.openaiChat(modelId) : `${supplier}:${modelId}`,
  }
})
vi.mock('ai', async () => {
  const actual = await vi.importActual<typeof import('ai')>('ai')
  return { ...actual, generateText: calls.generateText }
})

const { AgentRunner, GENERIC_NO_TOOL_CALL_NUDGE } = await import(
  '@server/application/agents/agentRunner.js'
)
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')

let runDir: string
beforeEach(() => {
  calls.generateText.mockReset()
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-trunc-'))
})
afterEach(() => {
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
})

const runner = () => new AgentRunner({
  tokenTracker: new TokenTracker(),
  systemPrompt: 'sys',
  agentName: 'planner',
  orgId: 'org-test',
  runDir,
  model: 'openai:gpt-4o-mini',
})

/** Same runner, with its log lines captured. */
function runnerWithLog(lines: string[]) {
  return new AgentRunner({
    tokenTracker: new TokenTracker(),
    systemPrompt: 'sys',
    agentName: 'planner',
    orgId: 'org-test',
    runDir,
    model: 'openai:gpt-4o-mini',
    log: (_level, message) => { lines.push(message) },
  })
}

/** An assistant turn carrying reasoning and NO tool call — what a model
 * returns when it was cut off mid-thought. */
const truncatedTurn = {
  toolCalls: [],
  text: '',
  finishReason: 'length',
  usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  ...stepResponse([{ role: 'assistant', content: [{ type: 'reasoning', text: 'weighing two locators' }] }]),
}

const finished = {
  toolCalls: [], text: 'done', finishReason: 'stop',
  usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  ...stepResponse([]),
}

function userTexts(params: { messages: Array<Record<string, unknown>> }): string {
  return params.messages
    .filter(m => m.role === 'user')
    .map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
    .join(' | ')
}

describe('AgentRunner — a truncated iteration', () => {
  it('tells the model it was cut off rather than just to continue', async () => {
    calls.generateText.mockResolvedValueOnce(truncatedTurn).mockResolvedValueOnce(finished)
    await runner().run('go')

    expect(calls.generateText.mock.calls.length).toBeGreaterThanOrEqual(2)
    const second = userTexts(calls.generateText.mock.calls[1]![0])
    expect(second).toMatch(/cut off/i)
    expect(second).toMatch(/output token limit/i)
    expect(second).not.toContain(GENERIC_NO_TOOL_CALL_NUDGE)
  })

  it('still carries the truncated reasoning into the next turn', async () => {
    // The SDK preserves reasoning and the loop appends every assistant
    // message. This change must not disturb that: the model should see its
    // own thinking AND learn that it was cut off.
    calls.generateText.mockResolvedValueOnce(truncatedTurn).mockResolvedValueOnce(finished)
    await runner().run('go')

    const second = JSON.stringify(calls.generateText.mock.calls[1]![0].messages)
    expect(second).toContain('weighing two locators')
  })

  it('leaves the ordinary empty-response path on the generic nudge', async () => {
    // A model that returned nothing for an unrelated reason must behave
    // exactly as it did before this change.
    calls.generateText
      .mockResolvedValueOnce({ ...truncatedTurn, finishReason: 'other', ...stepResponse([]) })
      .mockResolvedValueOnce(finished)
    await runner().run('go')

    const second = userTexts(calls.generateText.mock.calls[1]![0])
    expect(second).toContain(GENERIC_NO_TOOL_CALL_NUDGE)
    expect(second).not.toMatch(/cut off/i)
  })
})

/**
 * What the truncation warning says.
 *
 * A turn cut off at the ceiling looks the same whether the model thought
 * for the whole budget or wrote an enormous reply, and those two want
 * opposite fixes. The warning has to separate them, or the operator
 * reading it guesses — which is what happened on the run that prompted
 * this, where the answer came from querying the provider instead.
 */
describe('AgentRunner — what the truncation warning reports', () => {
  /** A cut-off turn that spent almost all of the ceiling thinking. */
  const thoughtItself = {
    ...truncatedTurn,
    usage: { inputTokens: 100, outputTokens: 32768, totalTokens: 32868, outputTokenDetails: { reasoningTokens: 31914 } },
  }

  it('names how many of the cut-off tokens were spent thinking', async () => {
    const lines: string[] = []
    calls.generateText.mockResolvedValueOnce(thoughtItself).mockResolvedValueOnce(finished)
    await runnerWithLog(lines).run('go')

    const warning = lines.find(l => /cut off at the output limit/.test(l))
    expect(warning).toBeDefined()
    expect(warning).toContain('31,914')
    expect(warning).toMatch(/thinking/i)
  })

  it('says so plainly when none of it was thinking', async () => {
    // The other half of the diagnosis. Silence here would read as "we
    // did not measure it", which is the ambiguity being removed.
    const lines: string[] = []
    calls.generateText
      .mockResolvedValueOnce({
        ...truncatedTurn,
        usage: { inputTokens: 100, outputTokens: 32768, totalTokens: 32868, outputTokenDetails: { reasoningTokens: 0 } },
      })
      .mockResolvedValueOnce(finished)
    await runnerWithLog(lines).run('go')

    const warning = lines.find(l => /cut off at the output limit/.test(l))
    expect(warning).toMatch(/none of them were spent thinking/i)
  })

  it('still reports the ceiling it hit', async () => {
    const lines: string[] = []
    calls.generateText.mockResolvedValueOnce(thoughtItself).mockResolvedValueOnce(finished)
    await runnerWithLog(lines).run('go')

    expect(lines.find(l => /cut off at the output limit/.test(l))).toContain('32768')
  })

  it('records the thinking count on the token usage, not only in the log', async () => {
    // The log line answers one truncation. The tracker is what makes a
    // whole run answerable afterwards.
    const tracker = new TokenTracker()
    calls.generateText.mockResolvedValueOnce(thoughtItself).mockResolvedValueOnce(finished)
    await new AgentRunner({
      tokenTracker: tracker,
      systemPrompt: 'sys',
      agentName: 'planner',
      orgId: 'org-test',
      runDir,
      model: 'openai:gpt-4o-mini',
    }).run('go')

    expect(tracker.getTotals().reasoningTokens).toBe(31914)
    expect(tracker.summary()).toMatch(/Thinking tokens:\s+31,914/)
  })
})
