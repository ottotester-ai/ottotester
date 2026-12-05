/**
 * Reading results.json for a test that ran in more than one copy of a
 * chain (ADR 0041): the healer gets one failure per test, the first
 * failing copy in project order with that copy's own evidence, and
 * post-processing keeps one result per test. An interrupted test reads as
 * failed, with or without copies. The report shape is Playwright's JSON
 * reporter's, trimmed to what these readers use: each project's run of a
 * test is its own entry, as Playwright writes it. `ownCopies.realRun`
 * checks the same readers on a real report.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { parseFailuresFromResultsJson } from '../resultParser.js'
import { postProcess, readRunOutcomes, recordNotStartedCopies, skippedByPrerequisite } from '../postProcessor.js'
import { RUN_PROJECTS_FILE } from '@server/infrastructure/playwright/executor.js'
import { summarizeResults } from '../resultDedup.js'
import type { TestResult } from '@server/types/index.js'
import { runOutputDir } from '@server/infrastructure/playwright/runFolderNames.js'

let runDir = ''
beforeEach(() => {
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'results-json-copies-'))
  fs.mkdirSync(runOutputDir(runDir))
})
afterEach(() => fs.rmSync(runDir, { recursive: true, force: true }))

const meta = (copy: string, copyFor: string) => ({ copy, copyFor })
const projects = [
  { name: 'Provides employee:exists', metadata: {} },
  { name: 'Provides employee:exists (copy for Update an employee)', metadata: meta('tc-update', 'Update an employee') },
  { name: 'Provides employee:exists (copy for Terminate an employee)', metadata: meta('tc-terminate', 'Terminate an employee') },
]
const attempt = (status: string, dir: string, message = `failed in ${dir}`) => ({
  status, duration: 3, steps: [],
  ...(status === 'passed' ? {} : { error: { message } }),
  attachments: [
    { name: 'screenshot', path: path.join('/runs', 'r1', 'test-results', dir, 'test-failed-1.png'), contentType: 'image/png' },
    { name: 'trace', path: path.join('/runs', 'r1', 'test-results', dir, 'trace.zip'), contentType: 'application/zip' },
  ],
})
function writeReport(tests: Array<{ projectName: string; results: unknown[] }>, title = 'Create an employee') {
  fs.writeFileSync(path.join(runOutputDir(runDir), 'results.json'), JSON.stringify({
    config: { projects },
    suites: [{ title: 'create.spec.ts', file: 'create.spec.ts', specs: tests.map(t => ({ title, file: 'create.spec.ts', tests: [t] })) }],
  }))
}

describe('the healer\'s failures', () => {
  it('gives one failure for a test that failed in two copies: the first in project order, with that copy\'s evidence', () => {
    writeReport([
      { projectName: projects[2]!.name, results: [attempt('failed', 'terminate-copy')] },
      { projectName: projects[0]!.name, results: [attempt('passed', 'shared')] },
      { projectName: projects[1]!.name, results: [attempt('failed', 'update-copy')] },
    ])
    const failures = parseFailuresFromResultsJson(runDir)
    expect(failures).toHaveLength(1)
    expect(failures[0]).toMatchObject({
      testName: 'Create an employee',
      error: 'failed in update-copy',
      artifacts: {
        dir: path.join('/runs', 'r1', 'test-results', 'update-copy'),
        tracePath: path.join('/runs', 'r1', 'test-results', 'update-copy', 'trace.zip'),
      },
    })
  })

  it('reads a test with no copies as before, with no evidence paths', () => {
    fs.writeFileSync(path.join(runOutputDir(runDir), 'results.json'), JSON.stringify({
      config: { projects: [{ name: 'Chromium', metadata: {} }] },
      suites: [{ title: 's', file: 's.spec.ts', specs: [{ title: 'Search', file: 's.spec.ts', tests: [{ projectName: 'Chromium', results: [attempt('failed', 'search')] }] }] }],
    }))
    const [failure] = parseFailuresFromResultsJson(runDir)
    expect(failure).toEqual({ file: path.join('tests', 's.spec.ts'), testName: 'Search', error: 'failed in search', failedLine: undefined, failedSelector: undefined })
  })
})

describe('post-processing', () => {
  it('keeps one result per test, from the copy that speaks for it, and reads a copy that never started as skipped', () => {
    writeReport([
      { projectName: projects[0]!.name, results: [attempt('passed', 'shared')] },
      { projectName: projects[2]!.name, results: [] },
    ])
    const { results, summary } = postProcess(runDir, 'r1')
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      status: 'skipped',
      error: 'Didn\'t run in the copy for "Terminate an employee".',
      copies: [{ status: 'passed' }, { copy: 'tc-terminate', status: 'skipped' }],
    })
    expect(summary).toEqual({ total: 1, passed: 0, failed: 0, skipped: 1 })
  })

  it('reads an interrupted test as failed, with and without copies', () => {
    fs.writeFileSync(path.join(runOutputDir(runDir), 'results.json'), JSON.stringify({
      config: { projects: [{ name: 'Chromium', metadata: {} }] },
      suites: [{ title: 's', file: 's.spec.ts', specs: [{ title: 'Search', file: 's.spec.ts', tests: [{ projectName: 'Chromium', results: [attempt('interrupted', 'search')] }] }] }],
    }))
    expect(postProcess(runDir, 'r1').results[0]!.status).toBe('failed')

    writeReport([
      { projectName: projects[0]!.name, results: [attempt('passed', 'shared')] },
      { projectName: projects[2]!.name, results: [attempt('interrupted', 'terminate-copy')] },
    ])
    expect(postProcess(runDir, 'r1').results[0]).toMatchObject({ status: 'failed', interrupted: true, copies: [{ status: 'passed' }, { status: 'interrupted' }] })
  })
})

describe('readRunOutcomes', () => {
  it('gives each run that never started the tests that failed up its chain, from the saved project list, never a sign-in step', () => {
    fs.writeFileSync(path.join(runOutputDir(runDir), 'results.json'), JSON.stringify({
      config: { projects: [...projects, { name: 'Sign in as admin', metadata: { signIn: true } }] },
      suites: [{ title: 'all', specs: [
        { title: 'Log in', file: '_fixtures/sign-in.spec.ts', tests: [{ projectName: 'Sign in as admin', results: [attempt('failed', 'sign-in')] }] },
        { title: 'Open a leave period', file: 'leave.spec.ts', tests: [{ projectName: 'Provides leave:open', results: [attempt('failed', 'leave')] }] },
        { title: 'Create an employee', file: 'create.spec.ts', tests: [
          { projectName: projects[1]!.name, results: [] },
          { projectName: projects[2]!.name, results: [] },
        ] },
      ] }],
    }))
    // Update's copy also waits on the leave period; Terminate's only on sign-in.
    fs.writeFileSync(path.join(runOutputDir(runDir), RUN_PROJECTS_FILE), JSON.stringify([
      { name: 'Sign in as admin', dependencies: [] },
      { name: 'Provides leave:open', dependencies: ['Sign in as admin'] },
      { name: projects[1]!.name, dependencies: ['Sign in as admin', 'Provides leave:open'] },
      { name: projects[2]!.name, dependencies: ['Sign in as admin'] },
    ]))

    const { notRun, projectListRead } = readRunOutcomes(runDir)
    expect(projectListRead).toBe(true)
    expect(notRun).toEqual([
      { name: 'Create an employee', file: path.join(runDir, 'tests', 'create.spec.ts'), copy: 'tc-update', copyFor: 'Update an employee', order: 1, inCopies: true, blockedBy: [{ title: 'Open a leave period' }] },
      { name: 'Create an employee', file: path.join(runDir, 'tests', 'create.spec.ts'), copy: 'tc-terminate', copyFor: 'Terminate an employee', order: 2, inCopies: true, blockedBy: [] },
    ])
    // The leave period failed in the shared run, not in Update's copy, so the reason says where.
    expect(skippedByPrerequisite(notRun).map(s => s.reason)).toEqual([
      'Didn\'t run in the copy for "Update an employee" because "Open a leave period" failed in the shared copy, and this test needs it to pass first.',
    ])
  })

  it('names nothing without the saved project list, and says the list is missing', () => {
    writeReport([{ projectName: projects[0]!.name, results: [attempt('failed', 'shared')] }, { projectName: projects[1]!.name, results: [] }])
    const { notRun, projectListRead } = readRunOutcomes(runDir)
    expect(notRun.map(n => n.blockedBy)).toEqual([[]])
    expect(projectListRead).toBe(false)
  })
})

describe('a copy of an older data setup step that never started', () => {
  it('is kept apart from the tests, as a setup step, and out of the totals', () => {
    const title = 'Make a pending leave request'
    const file = '_fixtures/leave-pending.spec.ts'
    fs.writeFileSync(path.join(runOutputDir(runDir), 'results.json'), JSON.stringify({
      config: { projects },
      suites: [{ title: 'leave-pending.spec.ts', file, specs: [
        { title, file, tests: [{ projectName: projects[0]!.name, results: [attempt('passed', 'shared')] }] },
        { title, file, tests: [{ projectName: projects[2]!.name, results: [] }] },
      ] }],
    }))
    // The shared run, as the streaming reporter marks a step under _fixtures/,
    // with its spec file absolute, as the reporter gives it.
    const results: TestResult[] = [{ id: 's', runId: 'r1', category: 'crud', name: title, file: path.join(runDir, 'tests', file), status: 'passed', steps: [], duration: 1, setupStep: true }]

    recordNotStartedCopies(results, runDir, 'r1')

    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ setupStep: true, status: 'skipped', copies: [{ status: 'passed' }, { copy: 'tc-terminate', status: 'skipped' }] })
    expect(summarizeResults(results)).toEqual({ total: 0, passed: 0, failed: 0, skipped: 0 })
  })
})
