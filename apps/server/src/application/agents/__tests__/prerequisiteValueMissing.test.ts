/**
 * The healer's check for a prerequisite test that didn't hand on a value
 * (ADR 0041): the run's missing-value error, naming a test anywhere up the
 * failing test's chain.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

const hoisted = vi.hoisted(() => ({ loadChainRows: vi.fn() }))
vi.mock('@server/application/pipeline/runArtifacts.js', () => ({ loadChainRows: hoisted.loadChainRows }))

const {
  matchPrerequisiteValueMissing,
  findPrerequisiteValueMissing,
  executionFailuresForHints,
  prerequisiteValueMissingReason,
} = await import('../prerequisiteValueMissing.js')
const { handedOnValueMissingMessage } = await import('@server/application/runs/runtimeDataResolver.js')
const { postProcess } = await import('@server/application/pipeline/postProcessor.js')
const { ensureProvenanceHeader } = await import('@server/domain/testScripts/provenanceHeader.js')
const { runOutputDir } = await import('@server/infrastructure/playwright/runFolderNames.js')

type Row = { name: string; dependencies?: string[] }

/** "Create an employee" → "Make the employee active" → "Terminate an employee". */
const chain = new Map<string, Row>([
  ['terminate', { name: 'Terminate an employee', dependencies: ['active'] }],
  ['active', { name: 'Make the employee active', dependencies: ['create'] }],
  ['create', { name: 'Create an employee', dependencies: [] }],
])
const missingFrom = (name: string, key = 'employeeId') => `Error: ${handedOnValueMissingMessage(name, key)}`

beforeEach(() => {
  hoisted.loadChainRows.mockReset()
  hoisted.loadChainRows.mockResolvedValue(chain)
})

describe('matchPrerequisiteValueMissing', () => {
  it('finds a test up the whole chain, not only a direct link', () => {
    expect(matchPrerequisiteValueMissing(missingFrom('Create an employee'), 'terminate', chain))
      .toEqual({ providerName: 'Create an employee', key: 'employeeId' })
  })

  it('needs every row the chain reaches: with only the direct links loaded, the oldest link is missed', () => {
    const directOnly = new Map([...chain].filter(([id]) => id !== 'active'))
    expect(matchPrerequisiteValueMissing(missingFrom('Create an employee'), 'terminate', directOnly)).toBeNull()
  })

  it('ignores the error when the test it names is not in the chain', () => {
    expect(matchPrerequisiteValueMissing(missingFrom('Delete an employee'), 'terminate', chain)).toBeNull()
  })

  it('ignores the failing test naming itself', () => {
    expect(matchPrerequisiteValueMissing(missingFrom('Terminate an employee'), 'terminate', chain)).toBeNull()
  })

  it('ignores any other error', () => {
    expect(matchPrerequisiteValueMissing('Error: locator not found', 'terminate', chain)).toBeNull()
    expect(matchPrerequisiteValueMissing(undefined, 'terminate', chain)).toBeNull()
  })
})

describe('findPrerequisiteValueMissing', () => {
  it('loads the chain of the failing test and checks it', async () => {
    await expect(findPrerequisiteValueMissing(missingFrom('Make the employee active', 'status'), 'terminate'))
      .resolves.toEqual({ providerName: 'Make the employee active', key: 'status' })
    expect(hoisted.loadChainRows).toHaveBeenCalledWith(['terminate'])
  })

  it('reads nothing from the database for any other error, or with no test id', async () => {
    await expect(findPrerequisiteValueMissing('Error: locator not found', 'terminate')).resolves.toBeNull()
    await expect(findPrerequisiteValueMissing(missingFrom('Create an employee'), undefined)).resolves.toBeNull()
    expect(hoisted.loadChainRows).not.toHaveBeenCalled()
  })
})

describe('executionFailuresForHints, for a finished run', () => {
  let runDir = ''
  beforeEach(() => { runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-value-missing-')) })
  afterEach(() => { fs.rmSync(runDir, { recursive: true, force: true }) })

  /** A finished run's results through the real post-processor, one spec per
   * test. Each spec's header names its saved test by id, but no title is
   * that test's saved name, as happens on a generation run. */
  function finishedRun(tests: Array<{ id: string; title: string; status: 'passed' | 'failed'; error?: string }>) {
    fs.mkdirSync(path.join(runDir, 'tests'), { recursive: true })
    const suites = tests.map(t => {
      const file = `${t.id}.spec.ts`
      fs.writeFileSync(path.join(runDir, 'tests', file), ensureProvenanceHeader('test()\n', t.id))
      const result = { status: t.status, duration: 1, ...(t.error ? { error: { message: t.error } } : {}) }
      return { file, specs: [{ title: t.title, file, tests: [{ results: [result] }] }] }
    })
    fs.mkdirSync(runOutputDir(runDir), { recursive: true })
    fs.writeFileSync(path.join(runOutputDir(runDir), 'results.json'), JSON.stringify({ suites }))
    return postProcess(runDir, 'run-1').results
  }

  it('keeps every failure but one whose prerequisite test, up its own chain, did not hand on a value', async () => {
    const results = finishedRun([
      { id: 'terminate', title: 'Terminate the employee from the menu', status: 'failed', error: missingFrom('Create an employee') },
      // The same error, from a test with no link to "Create an employee".
      { id: 'search', title: 'Search for the new employee', status: 'failed', error: missingFrom('Create an employee') },
      { id: 'edit', title: 'Edit the employee', status: 'failed', error: 'Error: locator not found' },
      { id: 'list', title: 'List employees', status: 'passed' },
    ])

    const kept = await executionFailuresForHints(results, runDir, new Map(), new Map())

    expect(kept.map(r => r.name)).toEqual(['Search for the new employee', 'Edit the employee'])
    // Each test found from its spec, and nothing read for the other error.
    expect(hoisted.loadChainRows.mock.calls).toEqual([[['terminate']], [['search']]])
  })
})

describe('prerequisiteValueMissingReason', () => {
  it('names both tests and the key, in plain words', () => {
    expect(prerequisiteValueMissingReason({ providerName: 'Create an employee', key: 'employeeId' }, 'Terminate an employee'))
      .toBe(`The prerequisite test "Create an employee" didn't hand on employeeId in this run, so "Terminate an employee"'s script was left as it is.`)
  })
})

describe('findPrerequisiteValueMissing when the lookup fails', () => {
  it('counts as no match and says so, rather than throwing', async () => {
    hoisted.loadChainRows.mockRejectedValue(new Error('database unreachable'))
    const warnings: string[] = []

    await expect(findPrerequisiteValueMissing(missingFrom('Create an employee'), 'terminate', m => warnings.push(m)))
      .resolves.toBeNull()
    expect(warnings[0]).toContain('database unreachable')
  })
})
