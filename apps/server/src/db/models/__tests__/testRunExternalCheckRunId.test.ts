/**
 * Schema-level verification for `TestRun.externalCheckRunId`.
 *
 * No live Mongo connection — Mongoose's schema validation can be
 * exercised in-memory by instantiating a document and inspecting its
 * shape. The acceptance criteria are:
 *   1. The field exists on the schema as a sub-document path.
 *   2. It is `undefined` (genuinely absent — not a sentinel) on a
 *      newly-instantiated document without an explicit value.
 *      The `check_run.requested_action` resolver and the terminal
 *      PATCH both gate on "absent" semantics; a default of `{}` or
 *      `null` would silently change branch behavior.
 *   3. A document instantiated with `{ provider: 'github', id: N }`
 *      round-trips both fields through `toObject()`.
 *   4. The `provider` enum rejects an unknown value at validation
 *      time — a typo at the call site is a validation error rather
 *      than silent drift.
 *
 * Per CLAUDE.md "Test depth" guidance: schema-level constraints use
 * REAL Mongoose, not a mocked model — Mongoose's runtime validators
 * only fire against real schemas.
 */
import { describe, it, expect } from 'vitest'

import { TestRun } from '@server/db/models/TestRun.js'

describe('TestRun.externalCheckRunId', () => {
  it('declares externalCheckRunId on the schema', () => {
    const path = TestRun.schema.path('externalCheckRunId')
    expect(path).toBeDefined()
  })

  it('is absent (not a default sentinel) on a fresh document', () => {
    const doc = new TestRun({
      _id: 'run-test-cr-1',
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      variantId: 'v-1',
      templateId: 'tpl-1',
    })
    // Genuinely absent — not `null`, not `{}`. The webhook resolver
    // and the terminal PATCH both branch on the existence semantics.
    expect(doc.externalCheckRunId).toBeUndefined()
  })

  it('round-trips a github / numeric-id pair through toObject', () => {
    const doc = new TestRun({
      _id: 'run-test-cr-2',
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      variantId: 'v-1',
      templateId: 'tpl-1',
      externalCheckRunId: { provider: 'github', id: 12345678 },
    })
    expect(doc.externalCheckRunId?.provider).toBe('github')
    expect(doc.externalCheckRunId?.id).toBe(12345678)
    const obj = doc.toObject() as { externalCheckRunId?: { provider: string; id: number } }
    expect(obj.externalCheckRunId).toEqual({ provider: 'github', id: 12345678 })
  })

  it('rejects an unsupported provider at validation time', async () => {
    const doc = new TestRun({
      _id: 'run-test-cr-3',
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      variantId: 'v-1',
      templateId: 'tpl-1',
      externalCheckRunId: { provider: 'gitlab' as unknown as 'github', id: 1 },
    })
    // `validate` returns a promise that rejects with a ValidationError
    // when an enum constraint is violated. Asserting the rejection
    // (rather than `.errors`) makes the test resilient to Mongoose's
    // exact error-shape changes across versions.
    await expect(doc.validate()).rejects.toThrow()
  })

  it('rejects a non-numeric id at validation time', async () => {
    const doc = new TestRun({
      _id: 'run-test-cr-4',
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      variantId: 'v-1',
      templateId: 'tpl-1',
      externalCheckRunId: { provider: 'github', id: 'not-a-number' as unknown as number },
    })
    await expect(doc.validate()).rejects.toThrow()
  })
})

/**
 * Schema-level verification for `TestRun.buildMetadata`. The re-run path
 * (`dispatchRerunFromCheckRun`) reads this field off the originating
 * run to recover the commit SHA + repo and pass them forward to the
 * new run's Check Run reporter. Without persistence the re-run
 * dispatches but no Check Run posts.
 *
 * Acceptance criteria mirror the externalCheckRunId block above:
 *   1. The field is `undefined` (genuinely absent — not `{}` /
 *      `null`) on a fresh document. The re-run path branches on
 *      presence semantics; a default sentinel would silently
 *      change behavior.
 *   2. A document instantiated with the canonical CI shape
 *      (`{ repo, commitSha, pullRequestNumber }`) round-trips
 *      every key through `toObject()`.
 *   3. The field accepts extension keys that future providers /
 *      re-run attribution might stamp (e.g. `rerunOf`, `extras`)
 *      since the schema type is `Mixed`.
 */
describe('TestRun.buildMetadata', () => {
  it('declares buildMetadata on the schema', () => {
    const path = TestRun.schema.path('buildMetadata')
    expect(path).toBeDefined()
  })

  it('is absent (not a default sentinel) on a fresh document', () => {
    const doc = new TestRun({
      _id: 'run-test-bm-1',
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      variantId: 'v-1',
      templateId: 'tpl-1',
    })
    expect(doc.buildMetadata).toBeUndefined()
  })

  it('round-trips repo + commitSha + pullRequestNumber through toObject', () => {
    const doc = new TestRun({
      _id: 'run-test-bm-2',
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      variantId: 'v-1',
      templateId: 'tpl-1',
      buildMetadata: {
        repo: 'acme/checkout',
        commitSha: 'abc123def456',
        pullRequestNumber: 42,
        pullRequestUrl: 'https://github.com/acme/checkout/pull/42',
      },
    })
    expect(doc.buildMetadata?.repo).toBe('acme/checkout')
    expect(doc.buildMetadata?.commitSha).toBe('abc123def456')
    expect(doc.buildMetadata?.pullRequestNumber).toBe(42)
    const obj = doc.toObject() as { buildMetadata?: Record<string, unknown> }
    expect(obj.buildMetadata).toEqual({
      repo: 'acme/checkout',
      commitSha: 'abc123def456',
      pullRequestNumber: 42,
      pullRequestUrl: 'https://github.com/acme/checkout/pull/42',
    })
  })

  it('preserves extension keys (rerunOf, extras) on Mixed-typed shape', () => {
    // Mixed is intentionally permissive — re-run attribution + future
    // provider fields ride here without a schema change. This test
    // guards against an over-eager future tightening to a typed
    // sub-schema that would silently strip unknown keys.
    const doc = new TestRun({
      _id: 'run-test-bm-3',
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      variantId: 'v-1',
      templateId: 'tpl-1',
      buildMetadata: {
        repo: 'org/repo',
        commitSha: 'sha-1',
        rerunOf: 'originating-run-id',
        rerunMode: 'all',
        extras: 'arbitrary',
      },
    })
    const obj = doc.toObject() as { buildMetadata?: Record<string, unknown> }
    expect(obj.buildMetadata?.rerunOf).toBe('originating-run-id')
    expect(obj.buildMetadata?.rerunMode).toBe('all')
    expect(obj.buildMetadata?.extras).toBe('arbitrary')
  })
})
