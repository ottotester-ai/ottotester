/**
 * A proposal score whose grade could not be read is stored as "not graded",
 * with its evidence and no scores, and a regrade can flip the same row back
 * and forth.
 *
 * The write is an upsert that sets or unsets each field one at a time. The
 * overwrite branch reads a live row, which a mocked model cannot reach, so
 * this writes through the real repository and reads the row back.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { probeBiMongo } from '@server/db/__tests__/_biMongo.js'

/** Per-file database, outside `PROTECTED_DATABASES`, like its siblings. */
const TEST_DB = 'ottotester-candidate-not-graded-integration'
const TEST_BI_URI = `mongodb://localhost:27018/${TEST_DB}`

const { connectBiDB, disconnectBiDB } = await import('@server/db/biConnection.js')
const { getCandidateScoreModel } = await import('@server/db/biModels/CandidateScore.js')
const { getMetricsRepository } = await import('@server/infrastructure/bi/index.js')
type CandidateScoreInput = import('@server/infrastructure/bi/index.js').CandidateScoreInput

const mongoReachable = await probeBiMongo(TEST_BI_URI)

const PROPOSAL_ID = 'proposal-not-graded'
const EVIDENCE = { requestSummary: 'rs', fidelityEvidence: 'fe', testabilityEvidence: 'te' }

const base: CandidateScoreInput = {
  proposalId: PROPOSAL_ID,
  candidateOrdinal: 0,
  pass: 'refiner',
  workspaceId: 'ws-1',
  candidateName: 'Search Titles for Radar',
  intent: 'happy-path',
  evidence: EVIDENCE,
  schemaVersion: 1,
}

async function readRow() {
  return getCandidateScoreModel()
    .findOne({ proposalId: PROPOSAL_ID, candidateOrdinal: 0, pass: 'refiner' })
    .lean()
}

afterAll(async () => {
  if (!mongoReachable) return
  await getCandidateScoreModel().deleteMany({ proposalId: PROPOSAL_ID })
  await disconnectBiDB()
})

describe.skipIf(!mongoReachable)('a proposal score that is not graded', () => {
  it('is stored with its evidence and no scores, never as 0', async () => {
    await getMetricsRepository().writeCandidateScores([{ ...base, notGraded: true }])
    const row = await readRow()
    expect(row?.notGraded).toBe(true)
    expect(row?.evidence).toEqual(EVIDENCE)
    expect(row).not.toHaveProperty('cqi')
    expect(row).not.toHaveProperty('requirementsFidelity')
    expect(row).not.toHaveProperty('testability')
  })

  it('becomes graded when a regrade reads its scores, losing the mark', async () => {
    await getMetricsRepository().writeCandidateScores([
      { ...base, requirementsFidelity: 3, testability: 4, cqi: 85 },
    ])
    const row = await readRow()
    expect(row).not.toHaveProperty('notGraded')
    expect(row).toMatchObject({ requirementsFidelity: 3, testability: 4, cqi: 85 })
  })

  it('goes back to not graded, losing its old scores, when a later regrade cannot be read', async () => {
    await getMetricsRepository().writeCandidateScores([{ ...base, notGraded: true }])
    const row = await readRow()
    expect(row?.notGraded).toBe(true)
    expect(row).not.toHaveProperty('cqi')
    expect(await getCandidateScoreModel().countDocuments({ proposalId: PROPOSAL_ID })).toBe(1)
  })
})

describe.skipIf(!mongoReachable)('a proposal score graded on part of its source', () => {
  const scores = { requirementsFidelity: 3, testability: 4, cqi: 85 }

  it('keeps its mark, and loses it when a regrade had room for all of it', async () => {
    const write = (over: Partial<CandidateScoreInput>) => getMetricsRepository().writeCandidateScores([{ ...base, ...scores, ...over }])
    await write({ sourceTooLong: true })
    expect(await readRow()).toMatchObject({ sourceTooLong: true, ...scores })
    await write({})
    expect(await readRow()).not.toHaveProperty('sourceTooLong')
    await write({ sourceTooLong: true, sameGrade: true })
    expect(await readRow()).toMatchObject({ sourceTooLong: true, sameGrade: true })
  })
})

describe.skipIf(!mongoReachable)('a proposal score shared by both passes', () => {
  const scores = { requirementsFidelity: 3, testability: 4, cqi: 85 }

  it('keeps its mark and its model, and loses both when a regrade says otherwise', async () => {
    const write = (over: Partial<CandidateScoreInput>) => getMetricsRepository().writeCandidateScores([{ ...base, ...scores, ...over }])
    await write({ sameGrade: true, producedByModel: 'openrouter:r' })
    expect(await readRow()).toMatchObject({ sameGrade: true, producedByModel: 'openrouter:r', ...scores })

    await write({ sameGrade: true })
    const noRefiner = await readRow()
    expect(noRefiner).toMatchObject({ sameGrade: true })
    expect(noRefiner).not.toHaveProperty('producedByModel')

    await write({ producedByModel: 'openrouter:r' })
    const changed = await readRow()
    expect(changed).not.toHaveProperty('sameGrade')
    expect(changed).toMatchObject({ producedByModel: 'openrouter:r', ...scores })
  })

  it('is marked on a row first saved without it', async () => {
    await getMetricsRepository().writeCandidateScores([{ ...base, ...scores, sameGrade: true }])
    expect(await readRow()).toMatchObject({ sameGrade: true })
    await getMetricsRepository().writeCandidateScores([{ ...base, notGraded: true, sameGrade: true }])
    const row = await readRow()
    expect(row).toMatchObject({ sameGrade: true, notGraded: true })
    expect(row).not.toHaveProperty('cqi')
  })
})

describe.skipIf(!mongoReachable)('a proposal score whose scores cannot be saved, sent without the mark', () => {
  const write = (over: Partial<CandidateScoreInput>) => getMetricsRepository().writeCandidateScores([{ ...base, ...over }])

  it('is stored as not graded, never as 0, and flips back when a regrade can be read', async () => {
    await write({ requirementsFidelity: 3, testability: 4, cqi: 85 })
    expect(await readRow()).toMatchObject({ requirementsFidelity: 3, testability: 4, cqi: 85 })

    await write({ requirementsFidelity: undefined, testability: 7 as never, cqi: 50 })
    const unreadable = await readRow()
    expect(unreadable?.notGraded).toBe(true)
    expect(unreadable).not.toHaveProperty('requirementsFidelity')
    expect(unreadable).not.toHaveProperty('testability')
    expect(unreadable).not.toHaveProperty('cqi')

    // Readable scores with an unreadable total are not graded either.
    for (const cqi of [undefined, NaN, -5, 140]) {
      await write({ requirementsFidelity: 3, testability: 4, cqi: cqi as never })
      const row = await readRow()
      expect(row?.notGraded).toBe(true)
      expect(row).not.toHaveProperty('cqi')
    }

    await write({ requirementsFidelity: 0, testability: 2, cqi: 25 })
    const back = await readRow()
    expect(back).not.toHaveProperty('notGraded')
    expect(back).toMatchObject({ requirementsFidelity: 0, testability: 2, cqi: 25 })
  })
})
