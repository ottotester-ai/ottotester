/**
 * TriggerRule schema round-trip tests.
 *
 * Exercises the post-reshape Mongoose schema against the real driver
 * (no DB connection needed — `new Model({...})` runs validateSync()
 * against the schema in-memory). Pins:
 *
 *   - The base schema declares `environment` as a String field
 *   - The base schema NO LONGER declares `branchPattern` (retired)
 *   - The GitHub discriminator's `eventType` enum is exactly
 *     `['deployment_status']` — push and pull_request rejected
 *   - The GitHub discriminator NO LONGER declares `prSubEvents` (retired)
 *   - A minimal valid GitHub rule round-trips without validation errors
 *
 * CLAUDE.md note: schema-level constraints are tested against real
 * Mongoose, not mocked models — Mongoose's runtime validators only fire
 * against the real schema.
 */
import { describe, it, expect } from 'vitest'
import { GitHubTriggerRule, TriggerRule } from '@server/db/models/TriggerRule.js'

describe('TriggerRule base schema', () => {
  it('declares `environment` as a String field on the base schema', () => {
    const path = TriggerRule.schema.path('environment')
    expect(path).toBeDefined()
    expect(path.instance).toBe('String')
    // `environment` is OPTIONAL — empty / absent means "match any".
    expect(path.isRequired).toBeFalsy()
  })

  it('NO LONGER declares `branchPattern` on the base schema (retired)', () => {
    expect(TriggerRule.schema.path('branchPattern')).toBeUndefined()
  })

  it('declares `repoIdentifier` as required', () => {
    const path = TriggerRule.schema.path('repoIdentifier')
    expect(path).toBeDefined()
    expect(path.isRequired).toBeTruthy()
  })

  it('declares `templateId` as required', () => {
    const path = TriggerRule.schema.path('templateId')
    expect(path).toBeDefined()
    expect(path.isRequired).toBeTruthy()
  })
})

describe('GitHubTriggerRule discriminator schema', () => {
  it('locks `eventType` to the single literal `deployment_status`', () => {
    const path = GitHubTriggerRule.schema.path('eventType')
    expect(path).toBeDefined()
    expect(path.instance).toBe('String')
    // Required because the GitHub sub-schema must always carry an
    // event type even when only one literal is allowed.
    expect(path.isRequired).toBeTruthy()
  })

  it('NO LONGER declares `prSubEvents` on the GitHub sub-schema (retired)', () => {
    expect(GitHubTriggerRule.schema.path('prSubEvents')).toBeUndefined()
  })

  it("rejects eventType: 'push' (legacy value)", () => {
    const doc = new GitHubTriggerRule({
      workspaceId: 'ws-1',
      integrationId: 'int-1',
      repoIdentifier: 'acme/checkout',
      templateId: 'tpl-1',
      eventType: 'push',
    } as unknown as Record<string, unknown>)
    const validation = doc.validateSync()
    expect(validation?.errors?.eventType).toBeDefined()
  })

  it("rejects eventType: 'pull_request' (legacy value)", () => {
    const doc = new GitHubTriggerRule({
      workspaceId: 'ws-1',
      integrationId: 'int-1',
      repoIdentifier: 'acme/checkout',
      templateId: 'tpl-1',
      eventType: 'pull_request',
    } as unknown as Record<string, unknown>)
    const validation = doc.validateSync()
    expect(validation?.errors?.eventType).toBeDefined()
  })

  it("accepts eventType: 'deployment_status'", () => {
    const doc = new GitHubTriggerRule({
      workspaceId: 'ws-1',
      integrationId: 'int-1',
      repoIdentifier: 'acme/checkout',
      templateId: 'tpl-1',
      eventType: 'deployment_status',
    })
    expect(doc.validateSync()?.errors?.eventType).toBeUndefined()
  })

  it('accepts an optional `environment` field (case-sensitive string)', () => {
    const doc = new GitHubTriggerRule({
      workspaceId: 'ws-1',
      integrationId: 'int-1',
      repoIdentifier: 'acme/checkout',
      templateId: 'tpl-1',
      eventType: 'deployment_status',
      environment: 'Preview',
    })
    expect(doc.validateSync()?.errors).toBeUndefined()
    expect(doc.environment).toBe('Preview')
  })

  it('round-trips a minimal valid rule without an environment filter', () => {
    const doc = new GitHubTriggerRule({
      workspaceId: 'ws-1',
      integrationId: 'int-1',
      repoIdentifier: 'acme/checkout',
      templateId: 'tpl-1',
      eventType: 'deployment_status',
    })
    expect(doc.validateSync()).toBeUndefined()
    expect(doc.provider).toBe('github')
    expect(doc.eventType).toBe('deployment_status')
    expect(doc.environment).toBeUndefined()
  })
})
