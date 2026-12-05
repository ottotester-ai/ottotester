/**
 * `TestRun.summary.setupFailed` survives the schema.
 *
 * Real Mongoose, per the test-depth rule: `summary` is a nested path, and a
 * key the schema does not list is dropped without a word when the run is
 * saved. The summary builder counts failed sign-in and setup steps there,
 * and the CI status, the run-failed alert and the run's badges read it, so
 * a run whose sign-in failed would be stored as a passing run if the
 * schema lost it.
 */
import { describe, it, expect } from 'vitest'
import { TestRun } from '@server/db/models/TestRun.js'

const base = {
  _id: 'run-setup-1',
  workspaceId: 'ws-1',
  applicationId: 'app-1',
  variantId: 'v-1',
  templateId: 'tpl-1',
}

describe('TestRun.summary.setupFailed', () => {
  it('keeps a failed setup step count beside the test counts', () => {
    const doc = new TestRun({ ...base, summary: { total: 4, passed: 0, failed: 0, skipped: 4, setupFailed: 1 } })
    expect(doc.toObject().summary).toEqual({ total: 4, passed: 0, failed: 0, skipped: 4, setupFailed: 1 })
  })

  it('leaves it absent on a summary that has none, as runs saved before it do', () => {
    const doc = new TestRun({ ...base, summary: { total: 2, passed: 2, failed: 0, skipped: 0 } })
    expect(doc.toObject().summary).toEqual({ total: 2, passed: 2, failed: 0, skipped: 0 })
  })
})

// The same for tests that were not written. They never ran, so they are
// not in `total`; dropped by the schema, a run that lost tests would be
// saved as "4 of 4 passed".
describe('TestRun.summary.generationFailed', () => {
  it('keeps the count of tests that were not written, apart from total', () => {
    const doc = new TestRun({ ...base, summary: { total: 4, passed: 4, failed: 0, skipped: 0, generationFailed: 2 } })
    expect(doc.toObject().summary).toEqual({ total: 4, passed: 4, failed: 0, skipped: 0, generationFailed: 2 })
  })

  it('leaves it absent on a summary that has none, as runs saved before it do', () => {
    const doc = new TestRun({ ...base, summary: { total: 4, passed: 4, failed: 0, skipped: 0 } })
    expect(doc.toObject().summary).not.toHaveProperty('generationFailed')
  })
})
