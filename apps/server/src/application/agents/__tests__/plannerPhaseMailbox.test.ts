/**
 * The planner and the test mailbox: its prompt says whether there is one
 * and gives its address, it has the `read_test_mailbox` tool, and a call
 * reaches `findEmail` with the planner's own workspace and start time.
 *
 * The real planner phase and agent loop run; the model's replies and the
 * mail reader are stand-ins (`_plannerPhase.ts`).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { planner, plannerContext } from './_plannerPhase.js'
import { stepResponse } from '@server/infrastructure/llm/__tests__/_mockModel.js'

const { runPlannerPhase } = await import('../planner.js')

planner.budget = { steps: 5, perTest: 5, tests: 1, prerequisiteRoom: 0, source: 'server' }

let runDir: string
beforeEach(() => {
  planner.generateText.mockReset()
  planner.findEmail.mockReset()
  planner.findEmail.mockResolvedValue({ status: 'none' })
  planner.realUserPrompt = true
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'planner-mailbox-'))
})
afterEach(() => {
  planner.realUserPrompt = false
  planner.mailboxAddress = null
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
})

const mcpClient = {
  getSdkToolSchemas: () => [],
  isOwnTool: (name: string) => name.startsWith('browser_'),
  callTool: async () => ({ content: 'ok', isError: false }),
} as never

function step(toolName: string, input: Record<string, unknown>, id: string) {
  return {
    toolCalls: [{ toolCallId: id, toolName, input }],
    text: '',
    finishReason: 'tool-calls',
    usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
    ...stepResponse([{ role: 'assistant', content: [{ type: 'tool-call', toolCallId: id, toolName, input }] }]),
  }
}

const context = () => plannerContext({ runDir, maxTestCases: 3, aiInstructions: 'Test the password reset.' })

/** Everything the model was sent on its nth call, as text. */
const sent = (n: number) => JSON.stringify(planner.generateText.mock.calls[n]?.[0] ?? {})

describe('the planner and the test mailbox', () => {
  it('names the mailbox, offers the tool, and reads mail with its own workspace and start time', async () => {
    planner.mailboxAddress = 'casey@acme.test'
    planner.findEmail.mockResolvedValue({
      status: 'found',
      email: {
        id: '7:1', from: 'no-reply@app.test', subject: 'Reset your password', shownSubject: 'Reset your password',
        receivedAt: new Date('2026-01-31T09:00:12Z'), text: 'Reset it.', links: ['https://app.test/reset?t=abc'], code: null, attachments: [],
      },
    })
    planner.generateText
      .mockResolvedValueOnce(step('read_test_mailbox', { to: 'casey+plan1@acme.test' }, 'call-1'))
      .mockResolvedValue(step('done', { plan: { suites: [] } }, 'call-2'))
    const before = Date.now()

    await runPlannerPhase(context(), mcpClient)

    expect(sent(0)).toContain('## Test mailbox')
    expect(sent(0)).toContain('casey@acme.test')
    expect(Object.keys((planner.generateText.mock.calls[0][0] as { tools: Record<string, unknown> }).tools)).toContain('read_test_mailbox')
    const [workspaceId, query] = planner.findEmail.mock.calls[0] as [string, { to: string; since: Date; skip: string[] }]
    expect(workspaceId).toBe('ws-1')
    expect(query.to).toBe('casey+plan1@acme.test')
    expect(query.skip).toEqual([])
    expect(query.since.getTime()).toBeLessThanOrEqual(before)
    expect(query.since.getTime()).toBeGreaterThan(before - 60_000)
    expect(sent(1)).toContain('Subject: Reset your password')
  })

  it('says when no mailbox is connected', async () => {
    planner.mailboxAddress = null
    planner.generateText.mockResolvedValue(step('done', { plan: { suites: [] } }, 'call-1'))
    await runPlannerPhase(context(), mcpClient)
    expect(sent(0)).toContain('No test mailbox is connected')
  })
})
