import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildJobs, mapResult, runSweep } from '../runner.js'
import type { BakeoffClient } from '../client.js'
import type { BakeoffConfig } from '../types.js'
import type { OperatorRunResultView } from '@ottotester/shared-types'

const baseConfig = (over: Partial<BakeoffConfig> = {}): BakeoffConfig => ({
  otto: { baseUrl: 'http://x', workspaceId: 'ws-1' },
  tests: [{ templateId: 'tA', label: 'A' }, { templateId: 'tB', label: 'B' }],
  sweep: { agents: ['generator'], models: ['m1', 'm2', 'm3'], repeats: 2 },
  run: { concurrency: 1 },
  output: { dir: '.' },
  ...over,
})

const view = (over: Partial<OperatorRunResultView['runMetrics']> = {}): OperatorRunResultView => ({
  runMetrics: {
    runId: 'r1',
    startedAt: '2026-06-20T14:00:00Z',
    pipelineWallMs: 83000,
    playwrightRuntimeMs: 58000,
    testsPassed: 11,
    testsFailed: 1,
    testsSkipped: 0,
    testsErrored: 0,
    totalCostCents: 118,
    totalTokens: 486210,
    ...over,
  },
  scoreSummary: { tqi: 86, testCount: 12 },
  planRadar: { pqi: 78 },
  healRadar: null,
  generatedCount: 12,
})

/** Structural mock — only launch/poll are exercised by runSweep. */
function mockClient(impl: Partial<Pick<BakeoffClient, 'launch' | 'poll'>>): BakeoffClient {
  let n = 0
  return {
    checkAuth: async () => {},
    launch: async () => ({ runId: `run-${n++}`, status: 'running' }),
    poll: async () => view(),
    ...impl,
  } as unknown as BakeoffClient
}

const noSleep = async (): Promise<void> => {}

let dir: string
let csvPath: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bakeoff-run-'))
  csvPath = join(dir, 'results.csv')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('buildJobs', () => {
  it('is the full tests × agents × models × repeats matrix, tagged by agent', () => {
    const cfg = baseConfig({
      sweep: { agents: ['planner', 'generator'], models: ['m1', 'm2', 'm3'], repeats: 2 },
    })
    const jobs = buildJobs(cfg)
    expect(jobs).toHaveLength(2 * 2 * 3 * 2) // tests × agents × models × repeats
    expect(jobs.filter((j) => j.agent === 'planner')).toHaveLength(2 * 3 * 2)
    expect(jobs.filter((j) => j.task === 'A' && j.agent === 'generator' && j.model === 'm2')).toHaveLength(2)
  })
})

describe('mapResult', () => {
  it('maps a terminal run to a row (fail outcome, scores, passRate)', () => {
    const job = { task: 'A', agent: 'generator' as const, templateId: 'tA', model: 'm1', repeat: 1 }
    const row = mapResult(job, view())
    expect(row.outcome).toBe('fail') // testsFailed = 1
    expect(row.tqi).toBe(86)
    expect(row.pqi).toBe(78)
    expect(row.hqi).toBeNull()
    expect(row.passRate).toBe(0.917)
    expect(row.costCents).toBe(118)
  })

  it('marks a clean run pass and nulls TQI when nothing was scored', () => {
    const job = { task: 'A', agent: 'generator' as const, templateId: 'tA', model: 'm1', repeat: 1 }
    const v = view({ testsFailed: 0, testsErrored: 0 })
    v.scoreSummary = { tqi: 0, testCount: 0 }
    const row = mapResult(job, v)
    expect(row.outcome).toBe('pass')
    expect(row.tqi).toBeNull()
  })
})

describe('runSweep', () => {
  it('runs every job and appends a row each', async () => {
    const jobs = buildJobs(baseConfig())
    const summary = await runSweep(baseConfig(), jobs, {
      client: mockClient({}),
      csvPath,
      sleep: noSleep,
    })
    expect(summary.completed).toBe(jobs.length)
    const lines = readFileSync(csvPath, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(jobs.length + 1) // + header
  })

  it('stops launching once the spend cap is reached', async () => {
    // Each run costs 118¢; cap 200¢ → run 1 (118) ok, run 2 (236) trips it.
    const config = baseConfig({ run: { concurrency: 1, maxSpendCents: 200 } })
    const summary = await runSweep(config, buildJobs(config), {
      client: mockClient({}),
      csvPath,
      sleep: noSleep,
    })
    expect(summary.completed).toBe(2)
    expect(summary.skippedForSpend).toBeGreaterThan(0)
    expect(summary.spentCents).toBe(236)
  })

  it('records a timeout when polling never returns a terminal run', async () => {
    const config = baseConfig({
      tests: [{ templateId: 'tA', label: 'A' }],
      sweep: { agents: ['generator'], models: ['m1'], repeats: 1 },
      run: { concurrency: 1, perRunTimeoutMin: 0 }, // 0 → first poll-null is terminal-timeout
    })
    const summary = await runSweep(config, buildJobs(config), {
      client: mockClient({ poll: async () => null }),
      csvPath,
      sleep: noSleep,
    })
    expect(summary.stalled).toBe(1)
    expect(readFileSync(csvPath, 'utf8')).toContain('timeout')
  })

  it('records an error row and continues when a launch throws', async () => {
    const config = baseConfig({
      tests: [{ templateId: 'tA', label: 'A' }],
      sweep: { agents: ['generator'], models: ['m1', 'm2'], repeats: 1 },
      run: { concurrency: 1 },
    })
    let calls = 0
    const client = mockClient({
      launch: async () => {
        calls++
        if (calls === 1) throw new Error('boom')
        return { runId: 'run-ok', status: 'running' }
      },
    })
    const summary = await runSweep(config, buildJobs(config), { client, csvPath, sleep: noSleep })
    expect(summary.stalled).toBe(1) // the thrown launch
    expect(summary.completed).toBe(1) // the second job still ran
    expect(readFileSync(csvPath, 'utf8')).toContain('error')
  })
})
