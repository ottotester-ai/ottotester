/**
 * Each copy's outcome survives both result stores' schemas (ADR 0041).
 *
 * Real Mongoose, per the test-depth rule: a key a schema does not list is
 * dropped without a word. The run page reads the run's embedded results
 * after a reload, and the detailed results read the execution documents,
 * so a missing path would lose which copy failed with nothing failing.
 */
import { describe, it, expect } from 'vitest'
import { TestRun } from '@server/db/models/TestRun.js'
import { TestExecution } from '@server/db/models/TestExecution.js'

const run = { _id: 'run-copies-1', workspaceId: 'ws-1', applicationId: 'app-1', variantId: 'v-1', templateId: 'tpl-1' }
const result = { id: 'r-1', runId: 'run-copies-1', category: 'crud', name: 'Create an employee', status: 'failed', steps: [], duration: 7 }

describe('the run\'s embedded results', () => {
  it('keep each copy\'s outcome, with its detailed status, and drop the working order', () => {
    const doc = new TestRun({
      ...run,
      results: [{
        ...result,
        copies: [
          { status: 'passed', duration: 1, order: -1 },
          { copy: 'tc-terminate', copyFor: 'Terminate an employee', status: 'timedOut', duration: 7, error: 'Timed out', order: 3 },
        ],
      }],
    }).toObject()
    expect(doc.results[0]!.copies).toEqual([
      { status: 'passed', duration: 1 },
      { copy: 'tc-terminate', copyFor: 'Terminate an employee', status: 'timedOut', duration: 7, error: 'Timed out' },
    ])
  })

  it('leave copies off a test that has none', () => {
    expect(new TestRun({ ...run, results: [result] }).toObject().results[0]).not.toHaveProperty('copies')
  })
})

describe('the execution documents', () => {
  const execution = {
    _id: 'e-1', workspaceId: 'ws-1', variantId: 'v-1', runId: 'run-copies-1', testName: 'Create an employee',
    status: 'failed', durationMs: 7, retryCount: 0, steps: [], runType: 'replay',
  }

  it('keep each copy\'s outcome and evidence, and pass validation', async () => {
    const doc = new TestExecution({
      ...execution,
      copies: [
        { project: 'Provides employee:exists', status: 'passed' },
        {
          copy: 'tc-terminate', copyFor: 'Terminate an employee', project: 'Provides employee:exists (copy for Terminate an employee)',
          status: 'interrupted', errorMessage: 'stopped', attachments: [{ name: 'trace', path: '/r/trace.zip', contentType: 'application/zip' }],
        },
      ],
    })
    await expect(doc.validate()).resolves.toBeUndefined()
    const copies = doc.toObject().copies!
    expect(copies[1]).toEqual({
      copy: 'tc-terminate', copyFor: 'Terminate an employee', project: 'Provides employee:exists (copy for Terminate an employee)',
      status: 'interrupted', errorMessage: 'stopped', attachments: [{ name: 'trace', path: '/r/trace.zip', contentType: 'application/zip' }],
    })
  })

  it('leave copies off a test that has none', () => {
    expect(new TestExecution(execution).toObject()).not.toHaveProperty('copies')
  })
})
