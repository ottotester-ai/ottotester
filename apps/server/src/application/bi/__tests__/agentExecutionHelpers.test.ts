/**
 * Unit tests for the AgentExecution helpers — hash composition
 * + the recordAgentExecution writer's invariant enforcement.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  writeAgentExecutionMock: vi.fn(),
}))

vi.mock('@server/infrastructure/bi/index.js', async () => {
  const actual = await vi.importActual<typeof import('@server/infrastructure/bi/index.js')>(
    '@server/infrastructure/bi/index.js',
  )
  return {
    ...actual,
    getMetricsRepository: () => ({
      writeAgentExecution: hoisted.writeAgentExecutionMock,
      findAgentExecutionsByRunId: vi.fn(),
      writeRunScore: vi.fn(),
      writeRunScores: vi.fn(),
      findRunScores: vi.fn(),
      findRunScoresByRunId: vi.fn(),
      writeRunPlanScore: vi.fn(),
      findRunPlanScoreByRunId: vi.fn(),
    }),
  }
})

import {
  hashContext,
  hashApplicationContext,
  hashRequestInputs,
  hashToolCatalog,
  recordAgentExecution,
} from '@server/application/bi/agentExecutionHelpers.js'

beforeEach(() => {
  hoisted.writeAgentExecutionMock.mockReset()
  hoisted.writeAgentExecutionMock.mockResolvedValue({ _id: 'exec-1', runId: 'r1', agent: 'planner' })
})

describe('hashContext', () => {
  it('produces a stable 16-char hex hash regardless of key declaration order', () => {
    const a = hashContext({ x: 'one', y: 'two' })
    const b = hashContext({ y: 'two', x: 'one' })
    expect(a).toBe(b)
    expect(a).toMatch(/^[0-9a-f]{16}$/)
  })

  it('returns undefined when every value is empty/null/undefined', () => {
    expect(hashContext({ a: '', b: undefined, c: null })).toBeUndefined()
  })

  it('treats explicit 0 / false as values (not empty)', () => {
    expect(hashContext({ a: 0, b: false })).toMatch(/^[0-9a-f]{16}$/)
  })

  it('produces different hashes for different content', () => {
    expect(hashContext({ a: 'one' })).not.toBe(hashContext({ a: 'two' }))
  })
})

describe('hashApplicationContext + hashRequestInputs + hashToolCatalog', () => {
  it('hashApplicationContext returns undefined when all fields are empty', () => {
    expect(hashApplicationContext({})).toBeUndefined()
  })

  it('hashApplicationContext hashes when any field is set', () => {
    expect(hashApplicationContext({ applicationDomain: 'banking' })).toMatch(/^[0-9a-f]{16}$/)
  })

  it('hashRequestInputs returns undefined when both inputs are empty', () => {
    expect(hashRequestInputs({})).toBeUndefined()
  })

  it('hashToolCatalog returns undefined when no allowlist (auditor case)', () => {
    expect(hashToolCatalog({ mcpServerVersion: '1.0' })).toBeUndefined()
  })

  it('hashToolCatalog is sort-stable across allowlist order', () => {
    const a = hashToolCatalog({ allowlist: ['b', 'a', 'c'] })
    const b = hashToolCatalog({ allowlist: ['a', 'b', 'c'] })
    expect(a).toBe(b)
  })
})

describe('recordAgentExecution — invariant enforcement', () => {
  const baseCtx = {
    runId: 'r1',
    workspaceId: 'ws1',
    runType: 'discovery' as const,
    isResume: false,
    startedAt: new Date('2026-01-01'),
    endedAt: new Date('2026-01-02'),
  }
  const basePayload = {
    agentModel: 'openai:gpt-4o-mini',
    temperature: 0 as number | null,
    promptName: 'planner.system',
    promptVersion: 1,
    promptVersionId: 'pv1',
    maxIterations: 10,
    iterationsConsumed: 5,
  }

  it('writes through to the repo on happy path', async () => {
    const result = await recordAgentExecution({
      ctx: baseCtx,
      agent: 'planner',
      payload: basePayload,
    })
    expect(hoisted.writeAgentExecutionMock).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ _id: 'exec-1', runId: 'r1', agent: 'planner' })
  })

  it('hashes applicationContext + request when supplied', async () => {
    await recordAgentExecution({
      ctx: { ...baseCtx, request: { aiInstructions: 'be thorough' } },
      agent: 'planner',
      payload: {
        ...basePayload,
        applicationContext: { applicationDomain: 'banking' },
      },
    })
    const call = hoisted.writeAgentExecutionMock.mock.calls[0][0]
    expect(call.applicationContextHash).toMatch(/^[0-9a-f]{16}$/)
    expect(call.requestInputsHash).toMatch(/^[0-9a-f]{16}$/)
  })

  it('returns null on repo failure (best-effort contract), with a fixed line for the tester and the raw error only in details', async () => {
    hoisted.writeAgentExecutionMock.mockRejectedValueOnce(new Error('E11000 mongo offline at db-host-7'))
    const logEntries: Array<{ level: string; msg: string; details?: string }> = []
    const result = await recordAgentExecution({
      ctx: baseCtx,
      agent: 'planner',
      payload: basePayload,
      log: (level, msg, details) => { logEntries.push({ level, msg, ...(details ? { details } : {}) }) },
    })
    expect(result).toBeNull()
    // The tester's line: fixed words, in the planner's stage.
    expect(logEntries.filter(e => e.level !== 'debug').map(e => e.msg)).toEqual([
      "plan · error · the record of this run's planner work couldn't be saved, so Reports won't count its cost or steps · the run's results are unchanged",
    ])
    // The database's own words go only in a debug row's details, which the
    // run log keeps in the server's debug file; no message carries them,
    // nor the run's id.
    expect(logEntries.map(e => e.msg).join('\n')).not.toMatch(/E11000|db-host-7|r1/)
    expect(logEntries.find(e => e.level === 'debug')?.details).toBe('E11000 mongo offline at db-host-7')
  })

  it('forwards stage when agent === auditor', async () => {
    await recordAgentExecution({
      ctx: baseCtx,
      agent: 'auditor',
      stage: 'planner',
      payload: basePayload,
    })
    const call = hoisted.writeAgentExecutionMock.mock.calls[0][0]
    expect(call.agent).toBe('auditor')
    expect(call.stage).toBe('planner')
  })

  it('omits toolCatalogHash when no allowlist supplied (auditor case)', async () => {
    await recordAgentExecution({
      ctx: baseCtx,
      agent: 'auditor',
      stage: 'planner',
      payload: basePayload, // no toolAllowlist
    })
    const call = hoisted.writeAgentExecutionMock.mock.calls[0][0]
    expect(call.toolCatalogHash).toBeUndefined()
  })
})
