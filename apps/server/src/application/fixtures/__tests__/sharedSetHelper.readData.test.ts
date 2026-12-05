/**
 * The `readData` helper generated specs import from `tests/shared-set.ts`,
 * tested as emitted: `SHARED_SET_HELPER_SOURCE` is written to a file and
 * imported, as the number helper's test does, so the request the helper
 * really builds is what is checked.
 *
 * What this pins is the pass name: a heal check pass sets
 * `OTTOTESTER_RUN_PASS`, and the helper must send it to the data route,
 * or the check reads the first pass's "new value each run" values and
 * collides with what the first pass created. Nothing fails when the hop
 * is missing; the value is just the same.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { SHARED_SET_HELPER_SOURCE, RUN_PASS_ENV } from '../runtime.js'

/** Playwright's test, reduced to the `info().testId` the helper caches
 * by and the project the test runs in. Each call gets a new id, so no read
 * is served from the cache. */
const playwright = vi.hoisted(() => ({ testId: 0, metadata: {} as Record<string, unknown> }))
vi.mock('@playwright/test', () => ({
  test: { info: () => ({ testId: `t-${++playwright.testId}`, project: { metadata: playwright.metadata } }) },
}))

const here = path.dirname(fileURLToPath(import.meta.url))
const generatedPath = path.join(here, '__generated_shared_set_helper.ts')

let helper: { readData(testCaseId: string): Promise<Record<string, unknown>> }
const fetchMock = vi.fn(async (_url: string, _init?: unknown) => ({
  ok: true,
  status: 200,
  json: async () => ({ values: { username: 'testuser123-a1f3' } }),
}))

const ENV_KEYS = ['OTTOTESTER_BACKEND_URL', 'OTTOTESTER_RUN_ID', 'OTTOTESTER_RUN_TOKEN', 'OTTOTESTER_DATA_ROW_INDEX', RUN_PASS_ENV]
const savedEnv: Record<string, string | undefined> = {}

beforeAll(async () => {
  fs.writeFileSync(generatedPath, SHARED_SET_HELPER_SOURCE, 'utf-8')
  helper = await import(pathToFileURL(generatedPath).href)
})

afterAll(() => {
  fs.rmSync(generatedPath, { force: true })
})

beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
  process.env.OTTOTESTER_BACKEND_URL = 'http://backend.test/'
  process.env.OTTOTESTER_RUN_ID = 'run-1'
  process.env.OTTOTESTER_RUN_TOKEN = 'tok'
  delete process.env.OTTOTESTER_DATA_ROW_INDEX
  delete process.env[RUN_PASS_ENV]
  fetchMock.mockClear()
  vi.stubGlobal('fetch', fetchMock)
  playwright.metadata = {}
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  vi.unstubAllGlobals()
})

function requestedUrl(): URL {
  expect(fetchMock).toHaveBeenCalledTimes(1)
  return new URL(fetchMock.mock.calls[0]![0])
}

describe('readData', () => {
  it('sends the pass name when a heal check pass sets it', async () => {
    process.env[RUN_PASS_ENV] = 'heal-1'
    await helper.readData('tc-1')
    const url = requestedUrl()
    expect(url.pathname).toBe('/api/runtime/runs/run-1/data')
    expect(url.searchParams.get('testCaseId')).toBe('tc-1')
    expect(url.searchParams.getAll('pass')).toEqual(['heal-1'])
  })

  it('sends no pass name on the first pass', async () => {
    await helper.readData('tc-1')
    expect(requestedUrl().searchParams.has('pass')).toBe(false)
  })

  it('sends no pass name when the variable is set but empty', async () => {
    process.env[RUN_PASS_ENV] = ''
    await helper.readData('tc-1')
    expect(requestedUrl().searchParams.has('pass')).toBe(false)
  })

  it('sends both the pinned row and the pass name when both are set', async () => {
    process.env.OTTOTESTER_DATA_ROW_INDEX = '2'
    process.env[RUN_PASS_ENV] = 'heal-2'
    await helper.readData('tc-1')
    const url = requestedUrl()
    expect(url.searchParams.get('rowIndex')).toBe('2')
    expect(url.searchParams.get('pass')).toBe('heal-2')
  })

  it('sends the own copy its project names, and none in the shared run', async () => {
    playwright.metadata = { copy: '7d4c2a10-0b6e-4f3a-8c21-5e9f1d3b7a64', copyFor: 'Terminate an employee' }
    process.env[RUN_PASS_ENV] = 'heal-1'
    await helper.readData('tc-1')
    expect(requestedUrl().searchParams.getAll('copy')).toEqual(['7d4c2a10-0b6e-4f3a-8c21-5e9f1d3b7a64'])

    fetchMock.mockClear()
    playwright.metadata = {}
    await helper.readData('tc-1')
    expect(requestedUrl().searchParams.has('copy')).toBe(false)
  })
})
