/**
 * Writer unit tests.
 *
 * Pin the CSV column order, per-trial file layout, and the writer's
 * graceful handling of partial results (missing fields, empty scripts).
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { ScriptRow } from '../../src/study/apiClient.js'
import {
  buildSummaryCsv,
  SUMMARY_COLUMNS,
  writeSummaryCsv,
  writeTrialArtifacts,
} from '../../src/study/writer.js'
import type { Trial, TrialResult } from '../../src/study/types.js'

let TMP_ROOT: string

beforeAll(() => {
  TMP_ROOT = mkdtempSync(join(tmpdir(), 'study-writer-test-'))
})

afterAll(() => {
  rmSync(TMP_ROOT, { recursive: true, force: true })
})

const baseTrial = (overrides: Partial<Trial['cell']> = {}): Trial => ({
  cell: {
    scenarioId: 'search',
    configId: 'sonnet-haiku',
    expectedTestCases: 3,
    models: { planner: 'p', generator: 'g', healer: 'h', auditor: 'a' },
    scenarioRef: {
      id: 'search',
      intent: 'i',
      variantName: 'v',
      siteUrl: 'https://x',
    },
    configRef: {
      id: 'sonnet-haiku',
      models: { planner: 'p', generator: 'g', healer: 'h', auditor: 'a' },
    },
    ...overrides,
  },
  sample: 1,
  slug: 'search__sonnet-haiku__sample-1',
})

const completedResult: TrialResult = {
  scenarioId: 'search',
  configId: 'sonnet-haiku',
  sample: 1,
  status: 'completed',
  runId: 'run-uuid',
  testCount: 3,
  passed: 3,
  passRate: 1.0,
  costCents: 80,
  auditScore: 0.92,
  composite: 0.0345,
  wallClockSeconds: 124.6,
}

const failedResult: TrialResult = {
  scenarioId: 'checkout',
  configId: 'opus-haiku',
  sample: 1,
  status: 'failed',
  wallClockSeconds: 5.2,
  errorMessage: 'POST /api/runs failed: 500 internal',
}

describe('buildSummaryCsv', () => {
  it('emits one header row + one row per trial in declared column order', () => {
    const csv = buildSummaryCsv([completedResult])
    const lines = csv.trim().split('\n')
    expect(lines[0]).toBe(SUMMARY_COLUMNS.join(','))
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain('search,sonnet-haiku,1,completed,run-uuid')
  })

  it('renders missing numeric fields as empty strings', () => {
    const csv = buildSummaryCsv([failedResult])
    const row = csv.trim().split('\n')[1]
    // status=failed, runId='', testCount/passed/passRate/cost/audit/composite all empty
    expect(row).toMatch(/^checkout,opus-haiku,1,failed,,,,,,,,/)
  })

  it('csv-escapes error messages that contain commas', () => {
    const csv = buildSummaryCsv([{
      ...failedResult,
      errorMessage: 'GET /api/runs/x, oops, very bad',
    }])
    const row = csv.trim().split('\n')[1]
    expect(row).toContain('"GET /api/runs/x, oops, very bad"')
  })

  it('csv-escapes every string cell, not just errorMessage', () => {
    // Pathological but technically allowed: a scenarioId containing
    // a comma. Without escaping every string cell the CSV would
    // split mid-id. (Commas + quotes here; the newline case is in
    // the next test because an embedded newline mangles a simple
    // line-split assertion.)
    const csv = buildSummaryCsv([{
      ...completedResult,
      scenarioId: 'evil,id',
      configId: 'has"quote',
    }])
    const row = csv.trim().split('\n')[1]
    expect(row).toContain('"evil,id"')
    expect(row).toContain('"has""quote"')
  })

  it('csv-escapes embedded newlines in string cells', () => {
    // A newline in a cell becomes part of a CSV-quoted field — the
    // full CSV body should still be parseable by a quote-aware reader.
    const csv = buildSummaryCsv([{
      ...completedResult,
      runId: 'run-with\nnewline',
    }])
    // The escaped value is `"run-with\nnewline"` — a literal newline
    // INSIDE a quoted CSV field. Check by string-containment on the
    // whole CSV body, not on a naive split-by-newline row.
    expect(csv).toContain('"run-with\nnewline"')
  })

  it('formats passRate to 4 decimals and composite to 6', () => {
    const csv = buildSummaryCsv([{ ...completedResult, passRate: 0.6666666, composite: 0.1234567 }])
    const row = csv.trim().split('\n')[1]
    expect(row).toContain('0.6667')
    expect(row).toContain('0.123457')
  })
})

describe('writeTrialArtifacts', () => {
  it('writes run.json + numbered .spec.ts files under <studyDir>/<scenario>/<config>/sample-N/', () => {
    const studyDir = join(TMP_ROOT, 'happy-path')
    const trial = baseTrial()
    const scripts: ScriptRow[] = [
      { _id: '1', applicationId: 'a', variantId: 'v', workspaceId: 'w', fileName: 'login.spec.ts', code: '// login\n' },
      { _id: '2', applicationId: 'a', variantId: 'v', workspaceId: 'w', name: 'Logout & cleanup', code: '// logout\n' },
    ]
    writeTrialArtifacts(studyDir, trial, completedResult, scripts)
    const dir = join(studyDir, 'search', 'sonnet-haiku', 'sample-1')
    expect(existsSync(dir)).toBe(true)
    const files = readdirSync(dir).sort()
    expect(files).toContain('run.json')
    expect(files).toContain('01-login.spec.ts')
    expect(files).toContain('02-logout-cleanup.spec.ts')
    const runJson = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'))
    expect(runJson.status).toBe('completed')
    expect(runJson.composite).toBe(0.0345)
  })

  it('tolerates an empty scripts array (preflight-blocked / early-failure)', () => {
    const studyDir = join(TMP_ROOT, 'empty-scripts')
    writeTrialArtifacts(
      studyDir,
      baseTrial({ scenarioId: 'checkout', configId: 'opus-haiku' }),
      { ...failedResult, scenarioId: 'checkout', configId: 'opus-haiku' },
      [],
    )
    const dir = join(studyDir, 'checkout', 'opus-haiku', 'sample-1')
    expect(readdirSync(dir)).toEqual(['run.json'])
  })

  it('skips scripts whose `code` is empty / undefined', () => {
    const studyDir = join(TMP_ROOT, 'no-code')
    const trial = baseTrial()
    writeTrialArtifacts(studyDir, trial, completedResult, [
      { _id: '1', applicationId: 'a', variantId: 'v', workspaceId: 'w', fileName: 'noop.spec.ts' /* no code */ },
    ])
    const dir = join(studyDir, 'search', 'sonnet-haiku', 'sample-1')
    expect(readdirSync(dir)).toEqual(['run.json'])
  })
})

describe('writeSummaryCsv', () => {
  it('creates the studyDir if it does not exist and writes summary.csv', () => {
    const studyDir = join(TMP_ROOT, 'new-dir')
    writeSummaryCsv(studyDir, [completedResult, failedResult])
    const csv = readFileSync(join(studyDir, 'summary.csv'), 'utf8')
    expect(csv).toContain(SUMMARY_COLUMNS.join(','))
    expect(csv.trim().split('\n')).toHaveLength(3) // header + 2 rows
  })
})
