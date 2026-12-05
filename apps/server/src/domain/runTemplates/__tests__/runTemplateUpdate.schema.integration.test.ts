/**
 * Real-Mongoose integration test for `updateOneByIdInWorkspace` on the
 * unified RunTemplate discriminator model.
 *
 * **Why this exists.** The unified update path used to run
 * `findOneAndUpdate` against the BASE `RunTemplate` model. Mongoose
 * casts an update against the schema of the model it's called on, and
 * under strict mode it silently strips every path absent from that
 * schema. The base schema has only the shared fields (name,
 * description, isDefault, …) — so every discriminator-specific field
 * (`aiInstructions`, `maxTestCases`, `phases`, `suiteId`,
 * `healOnFailure`, `captureTrace`, `playwrightTimeout`, …) was dropped
 * from the update. The write returned 200 but the substance of the
 * edit never persisted: editing any template — including the
 * auto-seeded defaults — looked like "Save does nothing."
 *
 * A MOCKED model can't catch this: a `vi.fn()` standing in for
 * `findOneAndUpdate` just records its args and never performs the
 * strict-mode strip. Only a live model casting against the real schema
 * reproduces it. Hence this integration test (sibling cascade.test.ts
 * stays mocked because it only asserts filter/mutation shape).
 *
 * **Skip-when-unreachable.** Mirrors the appIntegrations + routing-rule
 * integration tests: probe Mongo at file load on the conventional dev
 * port (27018) and skip the suite if it isn't reachable.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const TEST_DB = 'ottotester-runtemplate-update-schema-integration-test'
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
  'updateOneByIdInWorkspace — discriminator fields must persist',
  () => {
    beforeEach(async () => {
      const { RunTemplate } = await import('@server/db/models/RunTemplate.js')
      await RunTemplate.deleteMany({})
    })

    it('persists generation-specific fields (aiInstructions, maxTestCases, phases)', async () => {
      const repo = await import('../runTemplateRepository.js')
      const created = await repo.create({
        kind: 'generation',
        workspaceId: 'ws-1',
        variantId: 'v-1',
        applicationId: 'app-1',
        name: 'Default Generation',
        isDefault: true,
      })

      const updated = await repo.updateOneByIdInWorkspace(created._id, 'ws-1', {
        aiInstructions: 'Test the checkout flow with a declined card.',
        maxTestCases: 7,
        phases: ['plan', 'generate', 'execute'],
        captureTrace: 'always',
        playwrightTimeout: 30000,
      })

      expect(updated).not.toBeNull()
      const g = updated as unknown as {
        aiInstructions?: string
        maxTestCases?: number
        phases?: string[]
        captureTrace?: string
        playwrightTimeout?: number
      }
      expect(g.aiInstructions).toBe('Test the checkout flow with a declined card.')
      expect(g.maxTestCases).toBe(7)
      expect(g.phases).toEqual(['plan', 'generate', 'execute'])
      expect(g.captureTrace).toBe('always')
      expect(g.playwrightTimeout).toBe(30000)

      // Re-read straight from Mongo — guards against a fix that only
      // mutates the returned in-memory doc but doesn't write to disk.
      const reread = (await repo.findById(created._id)) as unknown as {
        aiInstructions?: string
        maxTestCases?: number
        phases?: string[]
      }
      expect(reread.aiInstructions).toBe('Test the checkout flow with a declined card.')
      expect(reread.maxTestCases).toBe(7)
      expect(reread.phases).toEqual(['plan', 'generate', 'execute'])
    })

    it('persists pickedCandidateIds on create + update, and an empty array clears a prior selection', async () => {
      const repo = await import('../runTemplateRepository.js')
      // Created WITH picks — the dialog's pick-and-go save path.
      const created = await repo.create({
        kind: 'generation',
        workspaceId: 'ws-1',
        variantId: 'v-1',
        applicationId: 'app-1',
        name: 'Picks Generation',
        pickedCandidateIds: ['cand-a', 'cand-b'],
      })
      expect((created as unknown as { pickedCandidateIds?: string[] }).pickedCandidateIds).toEqual(['cand-a', 'cand-b'])

      // Re-read from Mongo to prove it persisted (not just the in-memory doc).
      const reread = (await repo.findById(created._id)) as unknown as { pickedCandidateIds?: string[] }
      expect(reread.pickedCandidateIds).toEqual(['cand-a', 'cand-b'])

      // Update the selection.
      const updated = await repo.updateOneByIdInWorkspace(created._id, 'ws-1', {
        pickedCandidateIds: ['cand-c'],
      })
      expect((updated as unknown as { pickedCandidateIds?: string[] }).pickedCandidateIds).toEqual(['cand-c'])

      // Deselecting everything sends `[]` (NOT undefined — Mongoose would
      // ignore undefined and leave the old picks). The empty array must
      // clear the prior selection, both on the returned doc and on re-read.
      const cleared = await repo.updateOneByIdInWorkspace(created._id, 'ws-1', {
        pickedCandidateIds: [],
      })
      expect((cleared as unknown as { pickedCandidateIds?: string[] }).pickedCandidateIds).toEqual([])
      const rereadCleared = (await repo.findById(created._id)) as unknown as { pickedCandidateIds?: string[] }
      expect(rereadCleared.pickedCandidateIds ?? []).toEqual([])

      // A template created WITHOUT the field carries no array (default: undefined).
      const noPick = await repo.create({
        kind: 'generation',
        workspaceId: 'ws-1',
        variantId: 'v-1',
        applicationId: 'app-1',
        name: 'No-pick Generation',
      })
      expect((noPick as unknown as { pickedCandidateIds?: string[] }).pickedCandidateIds).toBeUndefined()
    })

    it('saves "Automatically plan prerequisite tests" selected by default, keeps it cleared, and leaves an older template without it', async () => {
      const repo = await import('../runTemplateRepository.js')
      const { RunTemplate } = await import('@server/db/models/RunTemplate.js')
      type WithSetting = { planPrerequisiteTests?: boolean }
      const created = await repo.create({
        kind: 'generation',
        workspaceId: 'ws-1',
        variantId: 'v-1',
        applicationId: 'app-1',
        name: 'Create Tests',
      })
      expect(((await repo.findById(created._id)) as unknown as WithSetting).planPrerequisiteTests).toBe(true)

      await repo.updateOneByIdInWorkspace(created._id, 'ws-1', { planPrerequisiteTests: false })
      expect(((await repo.findById(created._id)) as unknown as WithSetting).planPrerequisiteTests).toBe(false)
      // A later edit of something else leaves it cleared.
      await repo.updateOneByIdInWorkspace(created._id, 'ws-1', { maxTestCases: 4 })
      expect(((await repo.findById(created._id)) as unknown as WithSetting).planPrerequisiteTests).toBe(false)

      // A template saved before the setting existed: written straight to
      // the collection, so no schema default fills it in. Reads skip
      // defaults too, so it reads back absent, and the run request reads
      // absent as selected. Template ids are strings, as the schema makes them.
      await RunTemplate.collection.insertOne({
        _id: 'tpl-older', kind: 'generation', workspaceId: 'ws-1', variantId: 'v-1', applicationId: 'app-1', name: 'Older Create Tests',
      } as never)
      const older = (await repo.findById('tpl-older')) as unknown as WithSetting
      expect(older).not.toBeNull()
      expect('planPrerequisiteTests' in older).toBe(false)
    })

    it('saves "Automatically replace weak checks" cleared by default, and keeps it selected', async () => {
      const repo = await import('../runTemplateRepository.js')
      type WithSetting = { replaceWeakChecks?: boolean }
      const created = await repo.create({
        kind: 'generation', workspaceId: 'ws-1', variantId: 'v-1', applicationId: 'app-1', name: 'Create Tests',
      })
      expect(((await repo.findById(created._id)) as unknown as WithSetting).replaceWeakChecks).toBe(false)
      await repo.updateOneByIdInWorkspace(created._id, 'ws-1', { replaceWeakChecks: true })
      expect(((await repo.findById(created._id)) as unknown as WithSetting).replaceWeakChecks).toBe(true)
    })

    it('refuses "Automatically replace weak checks" sent as anything but a boolean, on create and on edit', async () => {
      const repo = await import('../runTemplateRepository.js')
      type WithSetting = { replaceWeakChecks?: boolean }
      const base = { kind: 'generation' as const, workspaceId: 'ws-1', variantId: 'v-1', applicationId: 'app-1', name: 'Create Tests' }
      for (const sent of ['true', 1, 'yes']) {
        await expect(repo.create({ ...base, replaceWeakChecks: sent } as never)).rejects.toMatchObject({ name: 'RunTemplateSettingFormError' })
      }
      const created = await repo.create(base)
      for (const sent of ['true', 1, null]) {
        await expect(repo.updateOneByIdInWorkspace(created._id, 'ws-1', { replaceWeakChecks: sent })).rejects.toMatchObject({ name: 'RunTemplateSettingFormError' })
      }
      expect(((await repo.findById(created._id)) as unknown as WithSetting).replaceWeakChecks).toBe(false)
    })

    it('persists replay-specific fields (healOnFailure, captureTrace, suiteId)', async () => {
      const repo = await import('../runTemplateRepository.js')
      const created = await repo.create({
        kind: 'replay',
        workspaceId: 'ws-1',
        variantId: 'v-1',
        applicationId: 'app-1',
        name: 'Default Replay',
        isDefault: true,
      })

      const updated = await repo.updateOneByIdInWorkspace(created._id, 'ws-1', {
        healOnFailure: true,
        captureTrace: 'always',
        suiteId: 'suite-42',
        playwrightTimeout: 25000,
      })

      const r = updated as unknown as {
        healOnFailure?: boolean
        captureTrace?: string
        suiteId?: string
        playwrightTimeout?: number
      }
      expect(r.healOnFailure).toBe(true)
      expect(r.captureTrace).toBe('always')
      expect(r.suiteId).toBe('suite-42')
      expect(r.playwrightTimeout).toBe(25000)
    })

    it('persists resume-specific fields (phaseFilter)', async () => {
      const repo = await import('../runTemplateRepository.js')
      const created = await repo.create({
        kind: 'resume',
        workspaceId: 'ws-1',
        variantId: 'v-1',
        applicationId: 'app-1',
        name: 'Default Resume Incomplete Work',
        isDefault: true,
      })

      const updated = await repo.updateOneByIdInWorkspace(created._id, 'ws-1', {
        phaseFilter: ['execute', 'heal'],
        logLevel: 'debug',
      })

      const r = updated as unknown as { phaseFilter?: string[]; logLevel?: string }
      expect(r.phaseFilter).toEqual(['execute', 'heal'])
      expect(r.logLevel).toBe('debug')
    })

    it('still updates shared base fields and re-stamps updatedAt', async () => {
      const repo = await import('../runTemplateRepository.js')
      const { RunTemplate } = await import('@server/db/models/RunTemplate.js')
      const created = await repo.create({
        kind: 'generation',
        workspaceId: 'ws-1',
        variantId: 'v-1',
        applicationId: 'app-1',
        name: 'Default Generation',
      })
      // Force a stale timestamp so we can prove the update RE-stamps it
      // rather than relying on sub-millisecond create→update timing.
      const stale = new Date('2000-01-01T00:00:00Z')
      await RunTemplate.updateOne({ _id: created._id }, { $set: { updatedAt: stale } })

      const updated = await repo.updateOneByIdInWorkspace(created._id, 'ws-1', {
        name: 'Renamed',
        description: 'A description',
      })
      expect((updated as unknown as { name: string }).name).toBe('Renamed')
      expect((updated as unknown as { description?: string }).description).toBe('A description')
      const stamped = new Date((updated as unknown as { updatedAt: Date }).updatedAt)
      expect(stamped.getTime()).toBeGreaterThan(stale.getTime())
    })

    it('rejects an invalid enum value on update (runValidators is on)', async () => {
      const repo = await import('../runTemplateRepository.js')
      const created = await repo.create({
        kind: 'generation',
        workspaceId: 'ws-1',
        variantId: 'v-1',
        applicationId: 'app-1',
        name: 'Default Generation',
      })
      // `captureTrace` is an enum (off | on-failure | always). Before the
      // fix the update path skipped validators, so garbage could persist;
      // now it must throw.
      await expect(
        repo.updateOneByIdInWorkspace(created._id, 'ws-1', {
          captureTrace: 'sometimes-maybe',
        }),
      ).rejects.toThrow()
    })

    it('returns null for a row in another workspace (scope guard intact)', async () => {
      const repo = await import('../runTemplateRepository.js')
      const created = await repo.create({
        kind: 'generation',
        workspaceId: 'ws-1',
        variantId: 'v-1',
        applicationId: 'app-1',
        name: 'Default Generation',
      })
      const updated = await repo.updateOneByIdInWorkspace(created._id, 'ws-OTHER', {
        maxTestCases: 9,
      })
      expect(updated).toBeNull()
    })
  },
)
