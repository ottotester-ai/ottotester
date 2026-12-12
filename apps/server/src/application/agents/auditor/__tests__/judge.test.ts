/**
 * Locks the auditor judge plumbing's reliability/visibility behavior:
 *   - `runJudge` re-validates the model's tool args against the
 *     schema and WARNS (naming the offending path) on a malformed result,
 *     while still returning it (downstream guards degrade
 *     gracefully) — no behavior change to the score itself.
 *   - Numbers and lists the model sent as text are read before that
 *     check, and an answer with no usable top-level list or group is
 *     dropped (null) instead of returned. Neither path re-asks the model.
 *   - `recordCanonicalWriteFailure` emits a distinct OTel span
 *     event so a dropped canonical write is visible in dashboards.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { z } from 'zod'
import { trace, type Span } from '@opentelemetry/api'

// `vi.hoisted` so the mock fn is initialized before Vitest's hoisted
// `vi.mock` factory closes over it — matches the established auditor-test
// pattern (generator.test.ts) and avoids the TDZ / order-dependence a
// plain closure over a `const` mock can hit.
const hoisted = vi.hoisted(() => ({ callLlmMock: vi.fn() }))
vi.mock('@server/infrastructure/llm/index.js', async importActual => {
  const actual = await importActual<typeof import('@server/infrastructure/llm/index.js')>()
  return { ...actual, callLlm: hoisted.callLlmMock }
})

import { runJudge, recordCanonicalWriteFailure } from '@server/application/agents/auditor/judge.js'

const schema = z.object({ score: z.number().int(), label: z.string() })

function req() {
  return {
    systemPrompt: 's',
    userPrompt: 'u',
    schema,
    ctx: { runId: 'r1', kind: 'gen-quality' },
    model: 'openrouter:test',
    temperature: 0,
    billing: { orgId: 'org-test' },
  }
}

beforeEach(() => hoisted.callLlmMock.mockReset())

describe('runJudge — defensive re-validation', () => {
  it('warns (naming the missing path) on a malformed result but still returns it', async () => {
    // `score` omitted — a missing required score, as seen in a real failure.
    hoisted.callLlmMock.mockResolvedValue({ toolCalls: [{ toolName: 'submitAudit', args: { label: 'x' } }] })
    const logs: Array<{ level: string; msg: string }> = []
    const result = await runJudge(req(), (level, msg) => logs.push({ level, msg }))

    // Returned anyway — downstream guards degrade gracefully, not skipped.
    expect(result).toEqual({ label: 'x' })
    const warn = logs.find(l => l.level === 'debug' && l.msg.includes('failed schema validation'))
    expect(warn).toBeDefined()
    expect(warn?.msg).toContain('score')
  })

  it('does not warn for a well-formed result', async () => {
    hoisted.callLlmMock.mockResolvedValue({
      toolCalls: [{ toolName: 'submitAudit', args: { score: 3, label: 'x' } }],
    })
    const logs: Array<{ level: string; msg: string }> = []
    const result = await runJudge(req(), (level, msg) => logs.push({ level, msg }))

    expect(result).toEqual({ score: 3, label: 'x' })
    expect(logs.some(l => l.msg.includes('failed schema validation'))).toBe(false)
  })

  it('returns null (existing contract) when the model emits no tool call', async () => {
    hoisted.callLlmMock.mockResolvedValue({ toolCalls: [] })
    const result = await runJudge(req())
    expect(result).toBeNull()
  })
})

describe('runJudge — values sent as text, and answers with nothing usable', () => {
  // The generation grader's shape: one top-level list of per-test grades.
  const listSchema = z.object({
    tests: z.array(z.object({ testName: z.string(), score: z.number().int().min(0).max(4) })),
  })
  const listReq = () => ({ ...req(), schema: listSchema, model: 'ottocloud:anthropic/claude-haiku-5-5' })
  const answer = (args: unknown) => ({ toolCalls: [{ toolName: 'submitAudit', args }] })
  const run = async (args: unknown) => {
    hoisted.callLlmMock.mockResolvedValue(answer(args))
    const logs: Array<{ level: string; msg: string }> = []
    const result = await runJudge(listReq(), (level, msg) => logs.push({ level, msg }))
    return { result, logs, warns: logs.filter(l => l.level === 'warn'), debugs: logs.filter(l => l.level === 'debug') }
  }

  it('reads a list sent as JSON text and passes the answer', async () => {
    const { result, warns, logs } = await run({ tests: JSON.stringify([{ testName: 'a', score: 3 }]) })
    expect(result).toEqual({ tests: [{ testName: 'a', score: 3 }] })
    expect(warns).toEqual([])
    expect(logs.some(l => l.level === 'debug' && l.msg.includes('tests'))).toBe(true)
    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
  })

  it('reads a number inside a list that was itself sent as text', async () => {
    const { result, warns } = await run({ tests: JSON.stringify([{ testName: 'a', score: ' 3 ' }]) })
    expect(result).toEqual({ tests: [{ testName: 'a', score: 3 }] })
    expect(warns).toEqual([])
    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
  })

  it('reads a whole number sent as text, ignoring spaces around it', async () => {
    const { result, warns } = await run({ tests: [{ testName: 'a', score: ' 3 ' }] })
    expect(result).toEqual({ tests: [{ testName: 'a', score: 3 }] })
    expect(warns).toEqual([])
  })

  it.each(['', '   ', 'three', '2.5'])('does not read %j as a number, and returns the answer with a warning', async text => {
    const { result, warns, debugs } = await run({ tests: [{ testName: 'a', score: text }] })
    expect(result).toEqual({ tests: [{ testName: 'a', score: text }] })
    expect(warns).toEqual([])
    expect(debugs).toHaveLength(1)
    expect(debugs[0]!.msg).toContain('failed schema validation')
    expect(debugs[0]!.msg).toContain('tests.0.score (text)')
  })

  it('keeps "7" as text, because 7 fails the 0 to 4 check', async () => {
    const { result, warns, debugs } = await run({ tests: [{ testName: 'a', score: '7' }] })
    expect(result).toEqual({ tests: [{ testName: 'a', score: '7' }] })
    expect(warns).toEqual([])
    expect(debugs).toHaveLength(1)
    expect(debugs[0]!.msg).toContain('tests.0.score (text)')
  })

  it('keeps a valid read next to one that went back to text', async () => {
    const { result } = await run({
      tests: [
        { testName: 'a', score: '2' },
        { testName: 'b', score: '9' },
      ],
    })
    expect(result).toEqual({
      tests: [
        { testName: 'a', score: 2 },
        { testName: 'b', score: '9' },
      ],
    })
  })

  it.each([
    ['a group of fields', { a: 1 }, 'group'],
    ['a number', 3, 'number'],
    ['text that is not a list', 'not a list', 'text'],
    ['null', null, 'null'],
    ['missing', undefined, 'missing'],
  ])('returns null when tests is %s, with one warning naming the grader, model, field and kind', async (_label, tests, kind) => {
    const { result, warns, debugs } = await run(tests === undefined ? {} : { tests })
    expect(result).toBeNull()
    // The review didn't run, and the tester reads that in fixed words.
    expect(warns.map(w => w.msg)).toEqual([expect.stringMatching(/^review · skipped · the script review didn't run: its AI model sent no usable answer/)])
    expect(debugs).toHaveLength(1)
    expect(debugs[0]!.msg).toContain('agent:auditor:gen-quality')
    expect(debugs[0]!.msg).toContain('ottocloud:anthropic/claude-haiku-5-5')
    expect(debugs[0]!.msg).toContain(`tests (${kind})`)
    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
  })

  it.each([['text', 'x'], ['a list', [1]], ['null', null]])('returns null when the whole answer is %s', async (_label, args) => {
    const { result, warns, debugs } = await run(args)
    expect(result).toBeNull()
    // The review didn't run, and the tester reads that in fixed words.
    expect(warns.map(w => w.msg)).toEqual([expect.stringMatching(/^review · skipped · the script review didn't run: its AI model sent no usable answer/)])
    expect(debugs).toHaveLength(1)
    expect(debugs[0]!.msg).toContain('(root)')
  })

  // The heal grader's shape: a required top-level group next to plain scores.
  it.each([
    ['null', null, 'null'],
    ['missing', undefined, 'missing'],
    ['text', 'all good', 'text'],
    ['a list', ['x'], 'list'],
  ])('returns null when a required top-level group is %s', async (_label, evidence, kind) => {
    const grouped = z.object({ evidence: z.object({ note: z.string() }), score: z.number().int() })
    hoisted.callLlmMock.mockResolvedValue(answer(evidence === undefined ? { score: 2 } : { evidence, score: 2 }))
    const logs: Array<{ level: string; msg: string }> = []
    const result = await runJudge({ ...req(), schema: grouped }, (level, msg) => logs.push({ level, msg }))
    expect(result).toBeNull()
    expect(logs.filter(l => l.level === 'debug').map(l => l.msg).join()).toContain(`evidence (${kind})`)
  })

  it('returns the answer when a field inside a top-level group has the wrong type', async () => {
    const grouped = z.object({ evidence: z.object({ note: z.string() }), score: z.number().int() })
    hoisted.callLlmMock.mockResolvedValue(answer({ evidence: { note: 5 }, score: 2 }))
    const logs: Array<{ level: string; msg: string }> = []
    const result = await runJudge({ ...req(), schema: grouped }, (level, msg) => logs.push({ level, msg }))
    expect(result).toEqual({ evidence: { note: 5 }, score: 2 })
    expect(logs.find(l => l.level === 'debug')?.msg).toContain('evidence.note (number)')
  })

  it('returns the answer when a list below the top level has the wrong type', async () => {
    const nested = z.object({ tests: z.array(z.object({ steps: z.array(z.string()) })) })
    hoisted.callLlmMock.mockResolvedValue(answer({ tests: [{ steps: { a: 1 } }] }))
    const logs: Array<{ level: string; msg: string }> = []
    const result = await runJudge({ ...req(), schema: nested }, (level, msg) => logs.push({ level, msg }))
    expect(result).toEqual({ tests: [{ steps: { a: 1 } }] })
    expect(logs.find(l => l.level === 'debug')?.msg).toContain('tests.0.steps (group)')
  })

  it('never puts a value in the warning, and stops it at 500 characters', async () => {
    const quote = 'Confidential: Acme customer record'
    const tests = Array.from({ length: 80 }, (_, i) => ({ testName: `t${i}`, score: quote }))
    const { warns, debugs } = await run({ tests })
    expect(warns).toEqual([])
    expect(debugs).toHaveLength(1)
    expect(debugs[0]!.msg).not.toContain('Acme')
    expect(debugs[0]!.msg.length).toBeLessThanOrEqual(500)
  })

  it('does not change the tool call object it was handed', async () => {
    const args = { tests: JSON.stringify([{ testName: 'a', score: 3 }]) }
    await run(args)
    expect(typeof args.tests).toBe('string')
  })
})

describe('runJudge — bounded retry on missing tool call', () => {
  const orig = process.env.JUDGE_TOOL_CALL_RETRIES
  beforeEach(() => {
    process.env.JUDGE_TOOL_CALL_RETRIES = '2' // → 3 total attempts
  })
  afterEach(() => {
    if (orig === undefined) delete process.env.JUDGE_TOOL_CALL_RETRIES
    else process.env.JUDGE_TOOL_CALL_RETRIES = orig
  })

  it('retries a missing tool call and returns the args once one arrives', async () => {
    hoisted.callLlmMock
      .mockResolvedValueOnce({ toolCalls: [] })
      .mockResolvedValueOnce({ toolCalls: [{ toolName: 'submitAudit', args: { score: 5, label: 'ok' } }] })
    const result = await runJudge(req())
    expect(result).toEqual({ score: 5, label: 'ok' })
    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(2) // 1 miss + 1 success; no 3rd call
  })

  it('returns null after exhausting retries (retries + 1 attempts)', async () => {
    hoisted.callLlmMock.mockResolvedValue({ toolCalls: [] })
    const result = await runJudge(req())
    expect(result).toBeNull()
    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(3)
  })

  it('makes exactly one call when the first response already has the tool call', async () => {
    hoisted.callLlmMock.mockResolvedValue({ toolCalls: [{ toolName: 'submitAudit', args: { score: 3, label: 'x' } }] })
    const result = await runJudge(req())
    expect(result).toEqual({ score: 3, label: 'x' })
    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
  })

  it('does NOT retry a thrown callLlm error — surfaces null via the existing catch', async () => {
    // A rejected (not returned-empty) call: the existing catch swallows it and
    // returns null WITHOUT looping — a thrown error is not the transient
    // missing-tool-call case the retry targets.
    hoisted.callLlmMock.mockRejectedValueOnce(new Error('boom'))
    const logs: Array<{ level: string; msg: string }> = []
    await expect(runJudge(req(), (level, msg) => logs.push({ level, msg }))).resolves.toBeNull()
    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1) // thrown error is not looped
    // One line, with what the supplier said under it.
    expect(logs).toEqual([{ level: 'warn', msg: "review · skipped · the script review didn't run: its AI call failed · this run's new scripts weren't reviewed\nThe AI supplier said: boom" }])
  })

  it('says a review whose every call fails once', async () => {
    hoisted.callLlmMock.mockRejectedValueOnce(new Error('the request timed out')).mockRejectedValueOnce(new Error('the request timed out'))
    const logs: Array<{ level: string; msg: string }> = []
    const log = (level: string, msg: string) => { logs.push({ level, msg }) }
    await runJudge(req(), log)
    await runJudge(req(), log)
    // Read by the error's type: a supplier's words about a time-out are a failed call.
    expect(logs).toEqual([{ level: 'warn', msg: "review · skipped · the script review didn't run: its AI call failed · this run's new scripts weren't reviewed\nThe AI supplier said: the request timed out" }])
  })

  it('says a review was skipped when every try came back without its answer', async () => {
    hoisted.callLlmMock.mockResolvedValue({ toolCalls: [] })
    const logs: Array<{ level: string; msg: string }> = []
    await expect(runJudge(req(), (level, msg) => { logs.push({ level, msg }) })).resolves.toBeNull()
    expect(logs.filter(l => l.msg.startsWith('review ·'))).toEqual([{ level: 'warn', msg: "review · skipped · the script review didn't run: its AI model sent no usable answer · this run's new scripts weren't reviewed" }])
  })

  it('selects submitAudit among multiple returned tool calls without retrying', async () => {
    hoisted.callLlmMock.mockResolvedValue({
      toolCalls: [
        { toolName: 'logReasoning', args: { note: 'thinking' } },
        { toolName: 'submitAudit', args: { score: 4, label: 'y' } },
      ],
    })
    const result = await runJudge(req())
    expect(result).toEqual({ score: 4, label: 'y' })
    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
  })

  it('honors JUDGE_TOOL_CALL_RETRIES=0 (single attempt, no retry)', async () => {
    process.env.JUDGE_TOOL_CALL_RETRIES = '0'
    hoisted.callLlmMock.mockResolvedValue({ toolCalls: [] })
    const result = await runJudge(req())
    expect(result).toBeNull()
    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
  })
})

describe('recordCanonicalWriteFailure', () => {
  it('emits an auditor.canonicalWriteFailed span event named by stage + run', () => {
    const addEvent = vi.fn()
    const spy = vi
      .spyOn(trace, 'getActiveSpan')
      .mockReturnValue({ addEvent } as unknown as Span)

    recordCanonicalWriteFailure('planner', 'run-1', new Error('boom'))

    // The error's name, never its message: a write error can quote the
    // review's text.
    expect(addEvent).toHaveBeenCalledWith('auditor.canonicalWriteFailed', {
      stage: 'planner',
      runId: 'run-1',
      error: 'Error',
    })
    spy.mockRestore()
  })

  it('is a no-op (does not throw) when there is no active span', () => {
    const spy = vi.spyOn(trace, 'getActiveSpan').mockReturnValue(undefined)
    expect(() => recordCanonicalWriteFailure('healer', 'run-2', 'oops')).not.toThrow()
    spy.mockRestore()
  })
})
