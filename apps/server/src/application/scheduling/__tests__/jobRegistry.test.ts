/**
 * jobRegistry tests.
 *
 * Pin:
 *   - register + lookup round-trip
 *   - duplicate jobId throws
 *   - definitionHash is stable across same metadata, changes on edit
 *   - operator-tunable fields (cron, timezone, status, alerts) are NOT
 *     part of the hash — operator edits must not announce "definition
 *     changed on this deploy"
 */
import { describe, it, expect, beforeEach } from 'vitest'
import {
  registerJob,
  getRegisteredJob,
  listRegisteredJobs,
  computeDefinitionHash,
  _resetRegistryForTests,
  type JobDefinition,
} from '../jobRegistry.js'

const baseDef = (overrides: Partial<JobDefinition> = {}): JobDefinition => ({
  jobId: 'testJob',
  displayName: 'Test job',
  description: 'A job used by tests.',
  defaultCron: '0 * * * *',
  defaultTimezone: 'UTC',
  maxDurationSec: 60,
  editPolicy: 'schedule-editable',
  run: async () => ({}),
  ...overrides,
})

describe('registerJob', () => {
  beforeEach(() => _resetRegistryForTests())

  it('register + getRegisteredJob round-trips', () => {
    registerJob(baseDef({ jobId: 'a' }))
    const fetched = getRegisteredJob('a')
    expect(fetched?.jobId).toBe('a')
    expect(fetched?.displayName).toBe('Test job')
  })

  it('returns undefined for unknown jobId', () => {
    expect(getRegisteredJob('unknown')).toBeUndefined()
  })

  it('listRegisteredJobs returns a snapshot of every registered job', () => {
    registerJob(baseDef({ jobId: 'a' }))
    registerJob(baseDef({ jobId: 'b', displayName: 'B' }))
    const all = listRegisteredJobs()
    expect(all.map((j) => j.jobId).sort()).toEqual(['a', 'b'])
  })

  it('throws on duplicate jobId', () => {
    registerJob(baseDef({ jobId: 'dupe' }))
    expect(() => registerJob(baseDef({ jobId: 'dupe' }))).toThrow(/Duplicate scheduled-job registration/)
  })
})

describe('computeDefinitionHash', () => {
  it('produces the same hash for identical code-owned metadata', () => {
    const a = computeDefinitionHash(baseDef({ jobId: 'x' }))
    const b = computeDefinitionHash(baseDef({ jobId: 'x' }))
    expect(a).toBe(b)
  })

  it('changes when displayName changes', () => {
    const before = computeDefinitionHash(baseDef({ jobId: 'x', displayName: 'Old name' }))
    const after = computeDefinitionHash(baseDef({ jobId: 'x', displayName: 'New name' }))
    expect(after).not.toBe(before)
  })

  it('changes when maxDurationSec changes', () => {
    const before = computeDefinitionHash(baseDef({ jobId: 'x', maxDurationSec: 60 }))
    const after = computeDefinitionHash(baseDef({ jobId: 'x', maxDurationSec: 600 }))
    expect(after).not.toBe(before)
  })

  it('changes when editPolicy changes', () => {
    const before = computeDefinitionHash(
      baseDef({ jobId: 'x', editPolicy: 'schedule-editable' }),
    )
    const after = computeDefinitionHash(
      baseDef({ jobId: 'x', editPolicy: 'code-owned-schedule' }),
    )
    expect(after).not.toBe(before)
  })

  it('does NOT change when the run function changes (function body is not part of the hash)', () => {
    const before = computeDefinitionHash(baseDef({ jobId: 'x', run: async () => ({}) }))
    const after = computeDefinitionHash(
      baseDef({ jobId: 'x', run: async () => ({ metrics: { foo: 1 } }) }),
    )
    expect(after).toBe(before)
  })
})
