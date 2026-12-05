/**
 * The detailed results PDF for a run that used every row of its Set: each
 * row is its own entry, with that row's own steps, status, times and
 * error, never another row's.
 *
 * The documents are the ones the run's reporter builds for each row's
 * pass (`buildTestExecutionDoc`, with the row from
 * `OTTOTESTER_DATA_ROW_INDEX`), so the test covers the path from a row's
 * result to the PDF's entries. `getDetailedRunTests` is what the PDF reads.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { TestCase, TestResult } from '@playwright/test/reporter'

const saved = vi.hoisted(() => ({ docs: [] as Array<Record<string, unknown>> }))

vi.mock('@server/db/models/TestExecution.js', () => ({
  TestExecution: { find: () => ({ lean: async () => saved.docs }) },
}))
vi.mock('@server/db/models/RunExecutionSummary.js', () => ({
  RunExecutionSummary: { findOne: () => ({ lean: async () => ({ runType: 'replay' }) }) },
}))
vi.mock('@server/db/models/TestScript.js', () => ({
  TestScript: { find: () => ({ lean: async () => [{ _id: 's-patent', testCaseId: 'tc-patent' }] }) },
}))

const { buildTestExecutionDoc, dataRowIndexFromEnv } = await import('@server/infrastructure/playwright/resultsReporter.js')
const { getDetailedRunTests } = await import('../detailedRun.js')
const { resultKeyOf } = await import('@server/infrastructure/playwright/resultKey.js')

const patent = {
  title: 'Download A Patent PDF',
  location: { file: '/runs/r1/tests/patent.spec.ts', line: 1, column: 1 },
} as unknown as TestCase

/** One Playwright step, `ms` long, starting `at` seconds into the hour. */
const step = (title: string, ms: number, at: number, error?: string) => ({
  title, category: 'pw:api', duration: ms, startTime: new Date(Date.UTC(2026, 10, 12, 9, 0, at)), steps: [],
  ...(error ? { error: { message: error } } : {}),
})

/** The document a row's pass saves, as the reporter builds it. */
function rowDoc(rowIndexEnv: string | undefined, id: string, result: Record<string, unknown>) {
  const doc = buildTestExecutionDoc(patent, { retry: 0, attachments: [], errors: [], ...result } as unknown as TestResult, {
    workspaceId: 'ws-1', variantId: 'v-1', runId: 'r1', runType: 'replay',
    // Keyed by the test's file and title, as the run writes it.
    testScriptManifest: { [resultKeyOf('tests/patent.spec.ts', 'Download A Patent PDF')]: 's-patent' },
    runDir: '/runs/r1',
    dataRowIndex: dataRowIndexFromEnv(rowIndexEnv),
  })
  return { ...doc, _id: id }
}

beforeEach(() => {
  saved.docs = [
    // Row 1: US-0174465-B2, passed.
    rowDoc('0', 'exec-row-1', {
      status: 'passed', duration: 20_000,
      steps: [step('Search for US-0174465-B2', 1_200, 1), step('Download the PDF', 3_400, 3)],
    }),
    // Row 2: US-6285999-B1, failed on the result's text.
    rowDoc('1', 'exec-row-2', {
      status: 'failed', duration: 31_000,
      error: { message: "Error: expect(locator).toBeVisible() failed\nLocator: getByText('US-6285999-B1')" },
      steps: [step('Search for US-6285999-B1', 1_500, 20), step('Expect the result to show', 10_000, 22, "getByText('US-6285999-B1') not visible")],
    }),
    // Row 3: failed waiting for the download.
    rowDoc('2', 'exec-row-3', {
      status: 'failed', duration: 41_000,
      error: { message: 'TimeoutError: page.waitForEvent: Timeout 30000ms exceeded while waiting for event "download"' },
      steps: [step('Search for the patent', 900, 40), step('Wait for the download', 30_000, 41, 'Timeout 30000ms exceeded')],
    }),
  ]
})

describe('the detailed results PDF for a run that used every row', () => {
  it('lists the test once per row, by its row', async () => {
    const out = await getDetailedRunTests({ workspaceId: 'ws-1', runId: 'r1' })
    expect(out.tests.map(t => t.testName)).toEqual([
      'Download A Patent PDF [row 2]',
      'Download A Patent PDF [row 3]',
      'Download A Patent PDF',
    ])
    // Every row belongs to the same test, and says which row it is, so a
    // view showing one result per test can keep to the first.
    expect(new Set(out.tests.map(t => t.testCaseId))).toEqual(new Set(['tc-patent']))
    expect(out.tests.map(t => t.dataRowIndex)).toEqual([1, 2, undefined])
  })

  it("gives each row's entry that row's own steps, pass or fail, and times", async () => {
    const out = await getDetailedRunTests({ workspaceId: 'ws-1', runId: 'r1' })
    const byName = new Map(out.tests.map(t => [t.testName, t]))
    const steps = (name: string) => byName.get(name)!.steps.map(s => ({ name: s.name, status: s.status, durationMs: s.durationMs, startedAt: s.startedAt }))

    expect(steps('Download A Patent PDF')).toEqual([
      { name: 'Search for US-0174465-B2', status: 'passed', durationMs: 1_200, startedAt: '2026-11-12T09:00:01.000Z' },
      { name: 'Download the PDF', status: 'passed', durationMs: 3_400, startedAt: '2026-11-12T09:00:03.000Z' },
    ])
    expect(steps('Download A Patent PDF [row 2]')).toEqual([
      { name: 'Search for US-6285999-B1', status: 'passed', durationMs: 1_500, startedAt: '2026-11-12T09:00:20.000Z' },
      { name: 'Expect the result to show', status: 'failed', durationMs: 10_000, startedAt: '2026-11-12T09:00:22.000Z' },
    ])
    expect(steps('Download A Patent PDF [row 3]')).toEqual([
      { name: 'Search for the patent', status: 'passed', durationMs: 900, startedAt: '2026-11-12T09:00:40.000Z' },
      { name: 'Wait for the download', status: 'failed', durationMs: 30_000, startedAt: '2026-11-12T09:00:41.000Z' },
    ])
  })

  it("gives each row's entry that row's own status, time and error", async () => {
    const out = await getDetailedRunTests({ workspaceId: 'ws-1', runId: 'r1' })
    const byName = new Map(out.tests.map(t => [t.testName, t]))
    expect(byName.get('Download A Patent PDF')).toMatchObject({ status: 'passed', durationMs: 20_000 })
    expect(byName.get('Download A Patent PDF')!.errorMessage).toBeUndefined()
    expect(byName.get('Download A Patent PDF [row 2]')).toMatchObject({ status: 'failed', durationMs: 31_000 })
    expect(byName.get('Download A Patent PDF [row 2]')!.errorMessage).toContain("getByText('US-6285999-B1')")
    expect(byName.get('Download A Patent PDF [row 3]')).toMatchObject({ status: 'failed', durationMs: 41_000 })
    expect(byName.get('Download A Patent PDF [row 3]')!.errorMessage).toContain('waiting for event "download"')
  })

  it('orders rows by number, so row 2 comes before row 10', async () => {
    saved.docs = ['1', '9', '2'].map((i, n) => rowDoc(i, `exec-${n}`, { status: 'failed', duration: 1, steps: [] }))
    const out = await getDetailedRunTests({ workspaceId: 'ws-1', runId: 'r1' })
    expect(out.tests.map(t => t.testName)).toEqual([
      'Download A Patent PDF [row 2]',
      'Download A Patent PDF [row 3]',
      'Download A Patent PDF [row 10]',
    ])
  })
})
