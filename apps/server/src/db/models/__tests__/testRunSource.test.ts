/**
 * Schema-level verification for `TestRun.source`.
 *
 * Per CLAUDE.md "Test depth" guidance: schema-level constraints use
 * REAL Mongoose, not a mocked model — Mongoose's runtime validators
 * only fire against real schemas.
 *
 * The acceptance criteria:
 *   1. The field exists on the schema.
 *   2. The schema default `'manual'` applies to newly-instantiated
 *      documents that don't pass an explicit value (so the in-app
 *      run-spawn paths don't have to stamp it manually).
 *   3. An explicit value (`'pipeline'` or `'github_deployment_status'`)
 *      survives `toObject()` round-trip.
 *   4. The enum rejects unknown values at validation time — a typo at
 *      the call site is a validation error rather than silent drift.
 */
import { describe, it, expect } from 'vitest'
import { TestRun } from '@server/db/models/TestRun.js'

describe('TestRun.source', () => {
  it('declares source on the schema', () => {
    const path = TestRun.schema.path('source')
    expect(path).toBeDefined()
  })

  it("defaults to 'manual' when not explicitly set", () => {
    const doc = new TestRun({
      _id: 'run-source-1',
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      variantId: 'v-1',
      templateId: 'tpl-1',
    })
    expect(doc.source).toBe('manual')
  })

  it("round-trips an explicit 'pipeline' value", () => {
    const doc = new TestRun({
      _id: 'run-source-2',
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      variantId: 'v-1',
      templateId: 'tpl-1',
      source: 'pipeline',
    })
    expect(doc.source).toBe('pipeline')
    const obj = doc.toObject() as { source?: string }
    expect(obj.source).toBe('pipeline')
  })

  it("round-trips an explicit 'github_deployment_status' value", () => {
    const doc = new TestRun({
      _id: 'run-source-3',
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      variantId: 'v-1',
      templateId: 'tpl-1',
      source: 'github_deployment_status',
    })
    expect(doc.source).toBe('github_deployment_status')
  })

  it('rejects an unknown enum value at validation time', async () => {
    const doc = new TestRun({
      _id: 'run-source-4',
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      variantId: 'v-1',
      templateId: 'tpl-1',
      // Typo: 'pipline' instead of 'pipeline'. The enum constraint
      // should reject this at .validate() time so a bad call site
      // surfaces as a validation error rather than silently writing
      // a value the reporting filters can't recognize.
      source: 'pipline' as unknown as 'pipeline',
    })
    await expect(doc.validate()).rejects.toThrowError(/source/)
  })
})
