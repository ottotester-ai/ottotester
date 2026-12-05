/**
 * Why a proposed test was not saved is stored on its score row, and a
 * regrade that saves it, or no longer knows why, clears it.
 *
 * The write is an upsert that lists each optional field by hand. A field
 * missing from that list is silently never written, and the overwrite
 * branch reads a live row, which a mocked model cannot reach. So this
 * writes through the real repository and reads the row back.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { probeBiMongo } from '@server/db/__tests__/_biMongo.js'

/** Per-file database, outside `PROTECTED_DATABASES`, like its siblings. */
const TEST_DB = 'ottotester-candidate-not-saved-integration'
const TEST_BI_URI = `mongodb://localhost:27018/${TEST_DB}`

const { connectBiDB, disconnectBiDB } = await import('@server/db/biConnection.js')
const { getCandidateScoreModel } = await import('@server/db/biModels/CandidateScore.js')
const { getMetricsRepository } = await import('@server/infrastructure/bi/index.js')
type CandidateScoreInput = import('@server/infrastructure/bi/index.js').CandidateScoreInput

const mongoReachable = await probeBiMongo(TEST_BI_URI)

const PROPOSAL_ID = 'proposal-not-saved'

const base: CandidateScoreInput = {
  proposalId: PROPOSAL_ID,
  candidateOrdinal: 0,
  pass: 'proposer',
  workspaceId: 'ws-1',
  candidateName: 'Upload a CSV file',
  intent: 'happy-path',
  evidence: { requestSummary: 'rs', fidelityEvidence: 'fe', testabilityEvidence: 'te' },
  requirementsFidelity: 4,
  testability: 2,
  cqi: 80,
  schemaVersion: 1,
}

async function readRow() {
  return getCandidateScoreModel()
    .findOne({ proposalId: PROPOSAL_ID, candidateOrdinal: 0, pass: 'proposer' })
    .lean()
}

afterAll(async () => {
  if (!mongoReachable) return
  await getCandidateScoreModel().deleteMany({ proposalId: PROPOSAL_ID })
  await disconnectBiDB()
})

describe.skipIf(!mongoReachable)('why a proposed test was not saved', () => {
  it('is stored with the step and the refiner reason', async () => {
    await getMetricsRepository().writeCandidateScores([
      { ...base, candidateTestId: null, notSavedBy: 'refiner', notSavedReason: 'needs the file system' },
    ])
    expect(await readRow()).toMatchObject({
      candidateTestId: null,
      notSavedBy: 'refiner',
      notSavedReason: 'needs the file system',
    })
  })

  it('drops the old reason when a regrade names a different step without one', async () => {
    await getMetricsRepository().writeCandidateScores([{ ...base, candidateTestId: null, notSavedBy: 'duplicate' }])
    const row = await readRow()
    expect(row?.notSavedBy).toBe('duplicate')
    expect(row).not.toHaveProperty('notSavedReason')
  })

  it('stores a test left out because its part was cleared', async () => {
    // The stored step is an enum, so a step missing from it fails the write.
    await getMetricsRepository().writeCandidateScores([{ ...base, candidateTestId: null, notSavedBy: 'partExcluded' }])
    expect((await readRow())?.notSavedBy).toBe('partExcluded')
  })

  it('clears both when a regrade finds the test saved', async () => {
    await getMetricsRepository().writeCandidateScores([{ ...base, candidateTestId: 'cand-1' }])
    const row = await readRow()
    expect(row?.candidateTestId).toBe('cand-1')
    expect(row).not.toHaveProperty('notSavedBy')
    expect(row).not.toHaveProperty('notSavedReason')
    expect(await getCandidateScoreModel().countDocuments({ proposalId: PROPOSAL_ID })).toBe(1)
  })
})
