/**
 * Reading a test's cleanup evidence: the file it writes in the run folder
 * when it notes a create, holding every name it typed, and adds each
 * cleanup's outcome to. The one reader, for the streaming path and for the
 * run's read after each pass, and the one rule for where the file lives,
 * which the helper and the streaming reporter paste in as text.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  CLEANUP_EVIDENCE_FILE_JS,
  cleanupEvidenceFile,
  cleanupEvidenceFileSource,
  cleanupListFile,
  cleanupListFileSource,
  cleanupPassDir,
  cleanupPassKeyFromEnv,
  parseCleanupEvidence,
  passCleanupFromEvidence,
  readPassCleanupEvidence,
} from '../cleanupOutcome.js'
import { STREAMING_REPORTER_CODE } from '../executor.js'
import { RUN_OUTPUT_FOLDER } from '../runFolderNames.js'
import { CLEANUP_HELPER_SOURCE } from '@server/application/fixtures/runtime.js'

const file = (records: unknown[]) => JSON.stringify({ testId: 't-1', title: 'Add a new employee', records })

describe('parseCleanupEvidence', () => {
  it('reads every record the test noted, with a reason only on "not confirmed"', () => {
    expect(parseCleanupEvidence(file([
      { record: 'Casey-1b534l', outcome: 'cleaned-up' },
      { record: 'Leave-1', outcome: 'already-gone', reason: 'error' },
      { record: 'Team-1', outcome: 'not-confirmed', reason: 'still-there' },
    ]))).toEqual([
      { testId: 't-1', title: 'Add a new employee', record: 'Casey-1b534l', outcome: 'cleaned-up' },
      { testId: 't-1', title: 'Add a new employee', record: 'Leave-1', outcome: 'already-gone' },
      { testId: 't-1', title: 'Add a new employee', record: 'Team-1', outcome: 'not-confirmed', reason: 'still-there' },
    ])
  })

  it('keeps the spec file the test names, and reads evidence without one as before', () => {
    const text = JSON.stringify({ testId: 't-1', title: 'Add a new employee', file: '/run/tests/add.spec.ts', records: [{ record: 'Casey-1', outcome: 'cleaned-up' }] })
    expect(parseCleanupEvidence(text)).toEqual([{ testId: 't-1', title: 'Add a new employee', file: '/run/tests/add.spec.ts', record: 'Casey-1', outcome: 'cleaned-up' }])
    expect(parseCleanupEvidence(file([{ record: 'Casey-1', outcome: 'cleaned-up' }]))[0]).not.toHaveProperty('file')
  })

  it('reads "couldn\'t find it" as a reason of its own', () => {
    expect(parseCleanupEvidence(file([{ record: 'Leave-1', outcome: 'not-confirmed', reason: 'not-found' }])))
      .toMatchObject([{ record: 'Leave-1', outcome: 'not-confirmed', reason: 'not-found' }])
  })

  it('reads a noted create with no outcome as "not confirmed", keeping the name', () => {
    expect(parseCleanupEvidence(file([{ record: 'Casey-1b534l' }])))
      .toMatchObject([{ record: 'Casey-1b534l', outcome: 'not-confirmed', reason: 'did-not-run' }])
  })

  it('never reads an outcome or reason outside the fixed lists as anything gentler, and keeps no text', () => {
    expect(parseCleanupEvidence(file([{ record: 'Casey', outcome: 'probably-fine' }]))).toMatchObject([{ outcome: 'not-confirmed', reason: 'error' }])
    const odd = parseCleanupEvidence(file([{ record: 'Casey', outcome: 'not-confirmed', reason: 'Error: token=abc at https://app.test/x' }]))
    expect(odd).toMatchObject([{ outcome: 'not-confirmed', reason: 'error' }])
    expect(JSON.stringify(odd)).not.toContain('token')
  })

  it('keeps the full name, up to a bound, and leaves cutting to the screen', () => {
    expect(parseCleanupEvidence(file([{ record: 'x'.repeat(80), outcome: 'cleaned-up' }]))[0]!.record).toHaveLength(80)
    expect(parseCleanupEvidence(file([{ record: 'x'.repeat(5000), outcome: 'cleaned-up' }]))[0]!.record).toHaveLength(500)
  })

  it('reads a record with no name, a broken file or no file as no evidence', () => {
    expect(parseCleanupEvidence(file([{ outcome: 'cleaned-up' }, { record: '  ' }]))).toEqual([])
    expect(parseCleanupEvidence('{not json')).toEqual([])
    expect(parseCleanupEvidence(JSON.stringify({ title: 'x', records: [] }))).toEqual([])
    expect(parseCleanupEvidence(undefined)).toEqual([])
  })
})

describe('a record whose cleanup waits for the pass\'s tests', () => {
  it('reads as "not confirmed" (didn\'t run) and waiting, until its cleanup ends', () => {
    expect(parseCleanupEvidence(file([{ record: 'Emp-1', later: true }]))).toEqual([
      { testId: 't-1', title: 'Add a new employee', record: 'Emp-1', outcome: 'not-confirmed', reason: 'did-not-run', waiting: true },
    ])
    expect(parseCleanupEvidence(file([{ record: 'Emp-1', later: true, outcome: 'cleaned-up' }]))).toEqual([
      { testId: 't-1', title: 'Add a new employee', record: 'Emp-1', outcome: 'cleaned-up' },
    ])
  })

  it('is left off the live card, which shows only cleanups that ended', () => {
    expect(passCleanupFromEvidence(file([{ record: 'Emp-1', later: true }]))).toBeUndefined()
    expect(passCleanupFromEvidence(file([{ record: 'Emp-1', later: true }, { record: 'Emp-2', later: true, outcome: 'not-confirmed', reason: 'error' }])))
      .toEqual({ expected: false, outcome: 'not-confirmed', unconfirmed: [{ record: 'Emp-2', reason: 'error' }] })
  })
})

describe('passCleanupFromEvidence', () => {
  it('gives the result one pass\'s cleanup: "not confirmed" if any record was, naming each', () => {
    expect(passCleanupFromEvidence(file([
      { record: 'Casey-1', outcome: 'cleaned-up' },
      { record: 'Casey-2', outcome: 'not-confirmed', reason: 'timed-out' },
    ]))).toEqual({ expected: false, outcome: 'not-confirmed', unconfirmed: [{ record: 'Casey-2', reason: 'timed-out' }] })
    expect(passCleanupFromEvidence(file([{ record: 'Casey', outcome: 'cleaned-up' }, { record: 'Gone', outcome: 'already-gone' }])))
      .toEqual({ expected: false, outcome: 'cleaned-up' })
    expect(passCleanupFromEvidence(undefined)).toBeUndefined()
  })
})

describe('where the evidence lives', () => {
  const run = { OTTOTESTER_RUN_ID: 'run-1' }
  const cases: Array<[string, Record<string, string>]> = [
    ['the run step', { ...run }],
    ['a heal check', { ...run, OTTOTESTER_RUN_PASS: 'heal-1' }],
    ['an all-rows run step, pinned to row 0', { ...run, OTTOTESTER_DATA_ROW_INDEX: '0' }],
    ['an all-rows heal check', { ...run, OTTOTESTER_RUN_PASS: 'heal-2', OTTOTESTER_DATA_ROW_INDEX: '0' }],
    ['a data row\'s pass', { ...run, OTTOTESTER_DATA_ROW_INDEX: '3' }],
    ['a run with no id', {}],
    ['a pass that could leave the folder', { ...run, OTTOTESTER_RUN_PASS: '../x' }],
    ['a row that isn\'t a number', { ...run, OTTOTESTER_DATA_ROW_INDEX: '1/..' }],
  ]

  it('names each pass\'s folder', () => {
    expect(cleanupPassKeyFromEnv({})).toBe('first')
    expect(cleanupPassKeyFromEnv({ OTTOTESTER_DATA_ROW_INDEX: '0' })).toBe('first-row-0')
    expect(cleanupPassKeyFromEnv({ OTTOTESTER_RUN_PASS: 'heal-1', OTTOTESTER_DATA_ROW_INDEX: '0' })).toBe('heal-1-row-0')
    expect(cleanupPassKeyFromEnv({ OTTOTESTER_RUN_PASS: 'heal-2', OTTOTESTER_DATA_ROW_INDEX: '' })).toBe('heal-2')
    expect(cleanupPassKeyFromEnv({ OTTOTESTER_RUN_PASS: 'x'.repeat(33) })).toBeNull()
  })

  // The pasted text is run here as the reporter runs it, against the rule
  // the run reads with.
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const pasted = new Function(`${CLEANUP_EVIDENCE_FILE_JS}; return cleanupEvidenceFile`)() as (join: typeof path.join, root: string, testId: string, env: Record<string, string>) => string | null

  it.each(cases)('the pasted rule agrees with the run\'s for %s', (_name, env) => {
    expect(pasted(path.join, '/runs/r', 'abc-1', env)).toBe(cleanupEvidenceFile('/runs/r', 'abc-1', env))
  })

  it('names the folder the run reads, for every pass', () => {
    for (const [, env] of cases) {
      const f = cleanupEvidenceFile('/runs/r', 'abc-1', env)
      if (f) expect(path.dirname(f)).toBe(cleanupPassDir('/runs/r', env.OTTOTESTER_RUN_ID!, cleanupPassKeyFromEnv(env)))
    }
  })

  it('is the one text both runtime files paste, typed for the helper', () => {
    expect(STREAMING_REPORTER_CODE).toContain(CLEANUP_EVIDENCE_FILE_JS)
    expect(CLEANUP_HELPER_SOURCE).toContain(cleanupEvidenceFileSource(true))
    expect(STREAMING_REPORTER_CODE.split('function cleanupEvidenceFile(').length).toBe(2)
    expect(CLEANUP_HELPER_SOURCE.split('function cleanupEvidenceFile(').length).toBe(2)
  })
})

describe('the run\'s list of the tests that may clean up', () => {
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const pasted = new Function(`${cleanupListFileSource(false)}; return cleanupListFile`)() as (join: typeof path.join, root: string, env: Record<string, string>) => string | null

  it.each([['run-1'], [''], ['../x'], ['a'.repeat(65)]])('the pasted rule agrees with the run\'s for run id %j', (runId) => {
    expect(pasted(path.join, '/runs/r', { OTTOTESTER_RUN_ID: runId })).toBe(cleanupListFile('/runs/r', runId))
  })

  it('sits outside the output folder, the one place test code can write, so a test can\'t leave a link where the server writes it', () => {
    const file = cleanupListFile('/runs/r', 'run-1')!
    expect(path.relative('/runs/r', file).split(path.sep)[0]).not.toBe(RUN_OUTPUT_FOLDER)
    expect(file.startsWith(cleanupPassDir('/runs/r', 'run-1', 'first')!)).toBe(false)
  })

  it('is pasted into the helper once', () => {
    expect(CLEANUP_HELPER_SOURCE).toContain(cleanupListFileSource(true))
    expect(CLEANUP_HELPER_SOURCE.split('function cleanupListFile(').length).toBe(2)
  })
})

describe('the evidence folder', () => {
  let runDir: string
  beforeEach(() => { runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-evidence-')) })
  afterEach(() => fs.rmSync(runDir, { recursive: true, force: true }))

  it('refuses a run id or pass that could point outside the run folder', () => {
    expect(cleanupPassDir(runDir, '../x', 'first')).toBeNull()
    expect(cleanupPassDir(runDir, 'run-1', '../../etc')).toBeNull()
    expect(cleanupPassDir(runDir, 'run-1', null)).toBeNull()
    expect(cleanupPassDir(runDir, 'run-1', 'heal-1-row-0')).toBe(path.join(runDir, 'out', '.artifacts', 'cleanup', 'run-1', 'heal-1-row-0'))
  })

  it('reads every record one pass left, and nothing from another pass or with an odd name', () => {
    const dir = cleanupPassDir(runDir, 'run-1', 'first')!
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'aaa-1.json'), JSON.stringify({ testId: 'aaa-1', title: 'Add a new employee', records: [{ record: 'Casey', outcome: 'cleaned-up' }] }))
    fs.writeFileSync(path.join(dir, 'bbb-2.json'), JSON.stringify({ testId: 'bbb-2', title: 'Add a leave type', records: [{ record: 'Leave-9' }, { record: 'Leave-10' }] }))
    fs.writeFileSync(path.join(dir, 'not a test.json'), '{}')
    fs.writeFileSync(path.join(dir, 'ccc-3.json'), '{broken')
    const other = cleanupPassDir(runDir, 'run-1', 'heal-1')!
    fs.mkdirSync(other, { recursive: true })
    fs.writeFileSync(path.join(other, 'aaa-1.json'), JSON.stringify({ testId: 'aaa-1', title: 'Add a new employee', records: [{ record: 'Casey-2' }] }))

    expect(readPassCleanupEvidence(runDir, 'run-1', 'first')).toEqual([
      { testId: 'aaa-1', title: 'Add a new employee', record: 'Casey', outcome: 'cleaned-up' },
      { testId: 'bbb-2', title: 'Add a leave type', record: 'Leave-9', outcome: 'not-confirmed', reason: 'did-not-run' },
      { testId: 'bbb-2', title: 'Add a leave type', record: 'Leave-10', outcome: 'not-confirmed', reason: 'did-not-run' },
    ])
    expect(readPassCleanupEvidence(runDir, 'run-1', 'heal-2')).toEqual([])
  })
})
