/**
 * Real-Mongoose integration test for the Application's per-app
 * `github` / `slack` integration bindings.
 *
 * **Why this exists.** Mongoose's enum / array / sub-schema
 * validators only fire against a real model, not against a mocked
 * one. The route-layer tests can pin the request/response wiring with
 * mocks, but the schema-level invariants (the enum on
 * `slack.defaultEventSubscriptions`, the optional-subdoc shape, the
 * absent-by-default field on existing rows) need a live model to
 * verify.
 *
 * What this test pins:
 *   - The `github` and `slack` subdocs round-trip via the repository
 *     update path (`updateOneByIdInWorkspace`) with every field set,
 *     and read back identically.
 *   - The schema accepts a partial binding (only `repoIdentifier` /
 *     only `defaultChannelId`) without forcing the other fields.
 *   - An invalid `defaultEventSubscriptions` value (a string outside
 *     the enum) is rejected by `runValidators: true` on the update.
 *   - Both fields are absent on a freshly-created Application (no
 *     migration; the additive-optional contract).
 *
 * **Skip-when-unreachable.** Mirrors the `slackChannelRoutingRule`
 * integration test pattern: probe Mongo at file load, skip the suite
 * if it isn't reachable on the conventional dev port (`27018`).
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const TEST_DB = 'ottotester-app-integrations-schema-integration-test'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}

const mongoReachable = await probeMongo()

beforeAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
})

afterAll(async () => {
  if (mongoReachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
})

describe.skipIf(!mongoReachable)(
  'Application schema — per-app integrations bindings',
  () => {
    beforeEach(async () => {
      const repo = await import('../applicationRepository.js')
      // Wipe the collection between cases so leftover state doesn't
      // cross-contaminate. Using the model directly here (not the
      // repo) — this is test-scaffolding cleanup, not domain code.
      const { Application } = await import('@server/db/models/Application.js')
      await Application.deleteMany({})
      // Acknowledge the variable to satisfy lint; the dynamic import
      // ensures the schema is registered against the current Mongoose
      // connection.
      void repo
    })

    it('round-trips a full github + slack binding via the repository', async () => {
      const repo = await import('../applicationRepository.js')

      const created = await repo.create({
        workspaceId: 'ws-int-1',
        name: 'Test app',
      })

      const updated = await repo.updateOneByIdInWorkspace(
        created._id,
        'ws-int-1',
        {
          github: {
            repoIdentifier: 'acme/webapp',
          },
          slack: {
            defaultChannelId: 'C0123ABC',
            defaultEventSubscriptions: ['run.failed', 'run.errored'],
          },
        },
      )

      expect(updated).not.toBeNull()
      expect(updated!.github).toMatchObject({
        repoIdentifier: 'acme/webapp',
      })
      expect(updated!.slack).toMatchObject({
        defaultChannelId: 'C0123ABC',
        defaultEventSubscriptions: ['run.failed', 'run.errored'],
      })

      // Read again — round-trip through Mongo, not just through the
      // in-memory document the update returned.
      const reread = await repo.findOneByIdInWorkspace(created._id, 'ws-int-1')
      expect(reread!.github?.repoIdentifier).toBe('acme/webapp')
      expect(reread!.slack?.defaultChannelId).toBe('C0123ABC')
      expect(reread!.slack?.defaultEventSubscriptions).toEqual([
        'run.failed',
        'run.errored',
      ])
    })

    it('accepts a partial github binding (only repoIdentifier)', async () => {
      const repo = await import('../applicationRepository.js')
      const created = await repo.create({
        workspaceId: 'ws-int-2',
        name: 'Test app 2',
      })
      const updated = await repo.updateOneByIdInWorkspace(
        created._id,
        'ws-int-2',
        { github: { repoIdentifier: 'acme/admin' } },
      )
      expect(updated!.github?.repoIdentifier).toBe('acme/admin')
    })

    it('accepts a partial slack binding (only defaultChannelId)', async () => {
      const repo = await import('../applicationRepository.js')
      const created = await repo.create({
        workspaceId: 'ws-int-3',
        name: 'Test app 3',
      })
      const updated = await repo.updateOneByIdInWorkspace(
        created._id,
        'ws-int-3',
        { slack: { defaultChannelId: 'C9876ZYX' } },
      )
      expect(updated!.slack?.defaultChannelId).toBe('C9876ZYX')
      // Mongoose stamps `[]` as the default for a sub-schema's array
      // field when the parent subdoc is created — that's the
      // round-trip shape, NOT a structural distinction from
      // "missing". The route's validator collapses absent / empty
      // identically on write.
      expect(updated!.slack?.defaultEventSubscriptions ?? []).toEqual([])
    })

    it('rejects a defaultEventSubscriptions value outside the canonical enum', async () => {
      const repo = await import('../applicationRepository.js')
      const created = await repo.create({
        workspaceId: 'ws-int-4',
        name: 'Test app 4',
      })
      // Cast through `unknown` — TypeScript would (correctly) refuse
      // 'run.bogus' at the type level; we're intentionally exercising
      // the runtime validator here.
      await expect(
        repo.updateOneByIdInWorkspace(created._id, 'ws-int-4', {
          slack: {
            defaultEventSubscriptions: ['run.bogus'] as unknown as string[],
          },
        }),
      ).rejects.toThrow(/run\.bogus|enum/i)
    })

    it('leaves both fields absent on a freshly-created Application (additive-optional contract)', async () => {
      const repo = await import('../applicationRepository.js')
      const created = await repo.create({
        workspaceId: 'ws-int-5',
        name: 'Fresh app',
      })
      // Re-read so we observe the actual persisted state, not the
      // in-memory shape the create call returned.
      const reread = await repo.findOneByIdInWorkspace(created._id, 'ws-int-5')
      expect(reread!.github).toBeUndefined()
      expect(reread!.slack).toBeUndefined()
      // issueSource is additive-optional too.
      expect(reread!.issueSource).toBeUndefined()
    })

    // ── issueSource binding ──────────────────────────────────────────────
    it('round-trips a full issueSource binding via the repository', async () => {
      const repo = await import('../applicationRepository.js')
      const created = await repo.create({ workspaceId: 'ws-int-6', name: 'IS app' })
      const updated = await repo.updateOneByIdInWorkspace(created._id, 'ws-int-6', {
        issueSource: {
          connectionId: 'conn-1',
          projectKeys: ['PROJ', 'PLAT'],
          classificationScheme: 'issueType',
          requirementIssueTypeIds: ['10', '11'],
          defectIssueTypeIds: ['20'],
          issueTypeNames: { '10': 'Story', '11': 'Task', '20': 'Bug' },
          requirementContentFields: ['summary', 'description'],
          defectContentFields: ['summary', 'description'],
        },
      })
      expect(updated!.issueSource).toMatchObject({
        connectionId: 'conn-1',
        projectKeys: ['PROJ', 'PLAT'],
        classificationScheme: 'issueType',
        requirementIssueTypeIds: ['10', '11'],
        defectIssueTypeIds: ['20'],
      })
      const reread = await repo.findOneByIdInWorkspace(created._id, 'ws-int-6')
      expect(reread!.issueSource?.issueTypeNames).toMatchObject({ '10': 'Story', '20': 'Bug' })
      expect(reread!.issueSource?.requirementContentFields).toEqual(['summary', 'description'])
    })

    it('rejects overlapping requirement/defect issue types on save (schema disjoint validator)', async () => {
      // Exercise the schema-level validator directly via `.save()` — it
      // fires against a live model on save (the PATCH route enforces the
      // same rule directly, because update-validators can't read a sibling
      // path). `10` is in both sets → must reject.
      const { Application } = await import('@server/db/models/Application.js')
      const doc = new Application({
        workspaceId: 'ws-int-7',
        name: 'Overlap app',
        issueSource: {
          connectionId: 'conn-1',
          projectKeys: ['PROJ'],
          classificationScheme: 'issueType',
          requirementIssueTypeIds: ['10', '11'],
          defectIssueTypeIds: ['10'],
        },
      })
      await expect(doc.save()).rejects.toThrow(/disjoint/i)
    })
  },
)

describe.skipIf(!mongoReachable)('Application schema — label sorting', () => {
  it('refuses on save a label that is both a requirement and a defect label', async () => {
    const { Application } = await import('@server/db/models/Application.js')
    const doc = new Application({
      workspaceId: 'ws-int-labels', name: 'labels',
      issueSource: {
        connectionId: 'c1', projectKeys: ['acme/web'], classificationScheme: 'label',
        requirementLabelIds: ['L1'], defectLabelIds: ['L1', 'L2'],
      },
    })
    await expect(doc.save()).rejects.toThrow(/requirement and defect labels must be disjoint/)
  })

  it('saves disjoint label lists', async () => {
    const { Application } = await import('@server/db/models/Application.js')
    const doc = new Application({
      workspaceId: 'ws-int-labels', name: 'labels-ok',
      issueSource: {
        connectionId: 'c1', projectKeys: ['acme/web'], classificationScheme: 'label',
        requirementLabelIds: ['L1'], defectLabelIds: ['L2'],
      },
    })
    await expect(doc.save()).resolves.toBeTruthy()
  })
})
