/**
 * Real-Mongoose test for `differingDefault`: when the prompt screen offers
 * an edited prompt's current default.
 *
 * Against a live model because the rule rests on query details a mock can
 * get wrong: a version a person saved that was never made active must not
 * count (`activatedAt: { $ne: null }` leaves out both `null` and a missing
 * field), and the check reads the whole history, not the active version.
 *
 * Skips when Mongo isn't reachable on the dev port, like the other
 * integration tests; CI runs it.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import * as promptRepo from '@server/domain/prompts/promptRepository.js'

const TEST_DB = 'ottotester-differing-default-integration-test'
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

const NAME = 'generator.system'
const DEFAULT = 'The current default text.'

/** A prompt seeded from the default, as startup does: v1, by the system. */
async function seeded(defaultBody = DEFAULT): Promise<string> {
  promptRepo.registerPromptDefault(NAME, 'generator', defaultBody)
  await promptRepo.seedDefaults()
  const prompt = await promptRepo.findByName(NAME)
  return prompt!._id
}

async function save(promptId: string, body: string, opts: { by?: string; activate?: boolean } = {}): Promise<string> {
  const v = await promptRepo.createVersion({ promptId, body, authorUserId: opts.by ?? 'user-1', commitMessage: 'edit' })
  if (opts.activate !== false) await promptRepo.publishVersion({ promptId, versionId: v._id })
  return v._id
}

async function differs(promptId: string): Promise<string | null> {
  return promptRepo.differingDefault((await promptRepo.findById(promptId))!)
}

describe.skipIf(!mongoReachable)('differingDefault (real Mongo)', () => {
  beforeAll(async () => {
    await mongoose.connection.db!.dropDatabase()
  })

  beforeEach(async () => {
    await mongoose.connection.db!.dropDatabase()
    promptRepo.clearAllDefaults()
  })

  afterAll(async () => {
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.db!.dropDatabase()
      await mongoose.disconnect()
    }
  })

  it('returns the default when a person\'s active edit differs from it', async () => {
    const id = await seeded()
    await save(id, 'An edited text.')
    expect(await differs(id)).toBe(DEFAULT)
  })

  it('is null when the active text matches the default', async () => {
    const id = await seeded()
    await save(id, DEFAULT)
    expect(await differs(id)).toBeNull()
  })

  it('is null when nobody edited the prompt, even if the default changed', async () => {
    const id = await seeded('An older default.')
    promptRepo.registerPromptDefault(NAME, 'generator', DEFAULT)
    expect(await differs(id)).toBeNull()
  })

  it('is null for a prompt with no registered default', async () => {
    const { _id: id } = await promptRepo.create({ name: 'shared.madeByHand', type: 'shared' })
    await save(id, 'Some text.')
    await save(id, 'An edited text.')
    expect(await differs(id)).toBeNull()
  })

  it('is null when the prompt has no active version', async () => {
    promptRepo.registerPromptDefault(NAME, 'generator', DEFAULT)
    const { _id: id } = await promptRepo.create({ name: NAME, type: 'generator' })
    await save(id, 'A draft.', { activate: false })
    expect(await differs(id)).toBeNull()
  })

  it('is null when the only edit is a draft nobody made active', async () => {
    const id = await seeded('An older default.')
    promptRepo.registerPromptDefault(NAME, 'generator', DEFAULT)
    await save(id, 'A draft.', { activate: false })
    expect(await differs(id)).toBeNull()
  })

  it('is null after rolling back to a system version whose text matches the default', async () => {
    const id = await seeded()
    const v1 = (await promptRepo.findById(id))!.activeVersionId!
    await save(id, 'An edited text.')
    await promptRepo.publishVersion({ promptId: id, versionId: v1 })
    expect(await differs(id)).toBeNull()
  })

  it('still returns the default after rolling back to an old system version that differs', async () => {
    const id = await seeded('An older default.')
    const v1 = (await promptRepo.findById(id))!.activeVersionId!
    await save(id, 'An edited text.')
    await promptRepo.publishVersion({ promptId: id, versionId: v1 })
    promptRepo.registerPromptDefault(NAME, 'generator', DEFAULT)
    expect(await differs(id)).toBe(DEFAULT)
  })
})
