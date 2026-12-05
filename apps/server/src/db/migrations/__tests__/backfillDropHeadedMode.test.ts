/**
 * Tests for the headed-mode drop migration.
 *
 * Same hand-rolled `mongoose.connection.db` mocking pattern as the
 * other backfill tests in this directory (e.g. `relocateRunTags`,
 * `backfillCandidateTestId`). Exercises the single `updateMany`
 * surface — the migration is intentionally bulk-shaped because the
 * dataset is small and the operation is atomic per-doc.
 *
 * The migration targets `runtemplates` (the unified discriminator
 * collection) with a `kind: 'replay'` filter. The mock matches that
 * collection name and filter shape.
 *
 * What's pinned:
 *   - Docs that have the field get it `$unset` and the cleared count
 *     equals modifiedCount
 *   - The filter targets only docs with `headedMode` present AND
 *     `kind === 'replay'` (non-replay docs are excluded)
 *   - The full first-then-second-run sequence is idempotent
 *   - Unrelated fields aren't touched
 *   - The summary log fires only when something was cleared (so
 *     subsequent boots are silent)
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

interface RunTemplateDoc {
  _id: string
  kind: 'replay' | 'generation' | 'resume'
  name: string
  headedMode?: boolean
}

/** runtemplates collection spy. `updateMany` honors the
 * `kind: 'replay', headedMode: { $exists: true }` filter — only
 * replay docs with the field present get the `$unset` applied.
 * Returns a Mongo-shaped `{ acknowledged, matchedCount, modifiedCount }`. */
function makeCollection(docs: RunTemplateDoc[]) {
  return {
    docs,
    async updateMany(
      filter: { kind?: string; headedMode?: { $exists: boolean } },
      update: { $unset: Record<string, ''> },
    ) {
      const wantsKind = filter.kind
      const wantsExists = filter.headedMode?.$exists === true
      const matched = docs.filter(d => {
        const kindMatch = wantsKind === undefined || d.kind === wantsKind
        const existsMatch = !wantsExists || Object.prototype.hasOwnProperty.call(d, 'headedMode')
        return kindMatch && existsMatch
      })
      for (const d of matched) {
        for (const key of Object.keys(update.$unset)) {
          delete (d as unknown as Record<string, unknown>)[key]
        }
      }
      return {
        acknowledged: true,
        matchedCount: matched.length,
        modifiedCount: matched.length,
      }
    },
  }
}

const dbMock = { runTemplates: makeCollection([]) }

vi.mock('mongoose', () => ({
  default: {
    connection: {
      db: {
        collection: (name: string) => {
          if (name === 'runtemplates') return dbMock.runTemplates
          throw new Error(`unexpected collection: ${name}`)
        },
      },
    },
  },
}))

const { backfillDropHeadedMode } = await import('@server/db/migrations/backfillDropHeadedMode.js')

beforeEach(() => {
  dbMock.runTemplates = makeCollection([])
})

describe('backfillDropHeadedMode', () => {
  it('strips `headedMode` from every replay doc that has it', async () => {
    dbMock.runTemplates.docs.push(
      { _id: 't-1', kind: 'replay', name: 'Nightly', headedMode: false },
      { _id: 't-2', kind: 'replay', name: 'Smoke', headedMode: true },
    )
    const result = await backfillDropHeadedMode()
    expect(result.cleared).toBe(2)
    expect(dbMock.runTemplates.docs[0]).not.toHaveProperty('headedMode')
    expect(dbMock.runTemplates.docs[1]).not.toHaveProperty('headedMode')
  })

  it('reports `cleared: 0` when no docs carry the field (idempotent post-first-run)', async () => {
    dbMock.runTemplates.docs.push(
      { _id: 't-1', kind: 'replay', name: 'Already clean' },
      { _id: 't-2', kind: 'replay', name: 'Also clean' },
    )
    const result = await backfillDropHeadedMode()
    expect(result.cleared).toBe(0)
  })

  it('first run + second run — second run is a no-op (idempotent)', async () => {
    dbMock.runTemplates.docs.push({ _id: 't-1', kind: 'replay', name: 'Nightly', headedMode: false })
    const first = await backfillDropHeadedMode()
    expect(first.cleared).toBe(1)
    const second = await backfillDropHeadedMode()
    expect(second.cleared).toBe(0)
  })

  it('does not touch unrelated fields', async () => {
    dbMock.runTemplates.docs.push({
      _id: 't-1',
      kind: 'replay',
      name: 'Nightly',
      headedMode: true,
    })
    await backfillDropHeadedMode()
    expect(dbMock.runTemplates.docs[0]).toEqual({ _id: 't-1', kind: 'replay', name: 'Nightly' })
  })

  it('does NOT touch generation or resume docs, even if they somehow have headedMode', async () => {
    // Defensive: generation + resume templates never carried headedMode.
    // Confirm the kind filter isolates the sweep to replay only.
    dbMock.runTemplates.docs.push(
      { _id: 'g-1', kind: 'generation', name: 'Gen', headedMode: true } as unknown as RunTemplateDoc,
      { _id: 'r-1', kind: 'resume', name: 'Resume', headedMode: false } as unknown as RunTemplateDoc,
    )
    const result = await backfillDropHeadedMode()
    expect(result.cleared).toBe(0)
    // Fields untouched on non-replay docs
    expect((dbMock.runTemplates.docs[0] as unknown as Record<string, unknown>).headedMode).toBe(true)
  })

  it('logs the cleared count when the operation modified any docs', async () => {
    dbMock.runTemplates.docs.push({ _id: 't-1', kind: 'replay', name: 'Nightly', headedMode: false })
    const log = vi.fn()
    await backfillDropHeadedMode(log)
    expect(log).toHaveBeenCalledWith('info', expect.stringMatching(/cleared headedMode from 1 replay RunTemplate doc/))
  })

  it('emits no log lines when nothing was cleared (quiet on every subsequent boot)', async () => {
    const log = vi.fn()
    await backfillDropHeadedMode(log)
    expect(log).not.toHaveBeenCalled()
  })
})
