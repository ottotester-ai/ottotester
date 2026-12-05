/**
 * Every deletion from agent memory explains itself.
 *
 * `deactivateHint` used to write `active: false` and nothing else. On
 * one app that left 45 of 145 notes switched off with no record of why,
 * including one adopted 4 times out of 4 with zero failures. The
 * `deactivationReason` field existed and the UI already rendered it —
 * nothing ever wrote it.
 *
 * The reason is a required argument rather than an optional one, and
 * these tests pin that at each of the three call sites. An optional
 * reason is a reason that gets omitted, which is how the field came to
 * be empty on every row in the first place.
 *
 * The Mongoose model is mocked: every assertion here is about which
 * update each path issues, and a real collection would add a database
 * dependency without testing anything extra.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const updateOne = vi.fn(async () => ({ matchedCount: 1, modifiedCount: 1 }))
const updateMany = vi.fn(async () => ({ matchedCount: 3, modifiedCount: 3 }))

vi.mock('@server/db/models/Hint.js', () => ({
  Hint: { updateOne, updateMany },
}))

const {
  deactivateHint,
  reactivateHint,
  reactivateAllForVariant,
  deleteAllForVariant,
} = await import('@server/domain/hints/hintRepository.js')

/** The `$set` the last call issued. */
function lastSet(): Record<string, unknown> {
  const call = updateOne.mock.calls.at(-1) as unknown as [unknown, { $set?: Record<string, unknown> }]
  return call[1].$set ?? {}
}
function lastUnset(): Record<string, unknown> {
  const call = updateOne.mock.calls.at(-1) as unknown as [unknown, { $unset?: Record<string, unknown> }]
  return call[1].$unset ?? {}
}
/** Filter, `$set` and `$unset` of the last bulk call. */
function lastMany(): {
  filter: Record<string, unknown>
  set: Record<string, unknown>
  unset: Record<string, unknown>
} {
  const call = updateMany.mock.calls.at(-1) as unknown as [
    Record<string, unknown>,
    { $set?: Record<string, unknown>; $unset?: Record<string, unknown> },
  ]
  return { filter: call[0], set: call[1].$set ?? {}, unset: call[1].$unset ?? {} }
}

beforeEach(() => {
  updateOne.mockClear()
  updateMany.mockClear()
})

describe('deactivating a note', () => {
  it('records the reason alongside the flag', async () => {
    await deactivateHint('h1', 'Removed to make room at the 100-note limit.')
    expect(lastSet()).toEqual({
      active: false,
      deactivationReason: 'Removed to make room at the 100-note limit.',
    })
  })

  it('cannot be called without one', () => {
    // Type-level, and deliberately not a call. The guarantee is that the
    // compiler rejects a one-argument call, which no runtime assertion
    // can observe — the previous version of this test wrapped the call
    // in a closure it never invoked and asserted the closure was truthy,
    // which passes whatever the signature says.
    //
    // The suppression below is the guard. If the reason went back to
    // optional, this tuple would become assignable, the suppression
    // would be unused, and `pnpm typecheck` fails on the unused
    // directive. Verified by deleting the directive and watching
    // typecheck report the error it was covering.
    // @ts-expect-error the reason is required on purpose
    const missingReason: Parameters<typeof deactivateHint> = ['h1']
    expect(missingReason).toHaveLength(1)
  })
})

describe('reactivating a note', () => {
  it('clears the reason in the same write', async () => {
    // A stale explanation outliving the state it described is worse than
    // none: it would read as "deleted because X" on a live note.
    await reactivateHint('h1')
    expect(lastSet()).toEqual({ active: true })
    expect(lastUnset()).toHaveProperty('deactivationReason')
  })
})

/**
 * Each path says something different.
 *
 * The compiler guarantees a reason is passed; it cannot guarantee the
 * reason is useful. "removed to make room" and "turned off by a person"
 * want different responses from whoever reads them later, so a shared
 * placeholder would satisfy the type and lose the point.
 *
 * A source assertion, which is normally the wrong tool. It earns its
 * place because the thing being protected is that three independent
 * call sites stay distinguishable, which no single unit test observes.
 */
describe('each caller states its own reason', () => {
  const read = async (rel: string) => {
    const { readFileSync } = await import('node:fs')
    const { fileURLToPath } = await import('node:url')
    const { dirname, resolve } = await import('node:path')
    const here = dirname(fileURLToPath(import.meta.url))
    return readFileSync(resolve(here, '..', '..', '..', rel), 'utf8')
  }

  it('cap eviction names the score that decided it', async () => {
    const src = await read('domain/hints/hintUpsert.ts')
    expect(src).toMatch(/deactivateHint\(/)
    expect(src).toMatch(/Removed to make room at the/)
    expect(src).toMatch(/evictionScore\(victim\)/)
  })

  it('the manual toggle names the person', async () => {
    const src = await read('routes/hints.ts')
    expect(src).toMatch(/Turned off from the Agent Memory screen/)
  })

  it('the duplicate sweep says the note repeated another', async () => {
    const src = await read('scripts/cleanupHints.ts')
    expect(src).toMatch(/said the same thing as another note/)
  })
})

/**
 * The bulk paths obey the same contract as the single-note ones.
 *
 * Reactivation had two implementations — this one and a `Hint.updateMany`
 * written inline in the route — and only the single-note one cleared the
 * reason. These pin the bulk path to the same rule, so a note brought
 * back by "Reactivate all" cannot show a deletion explanation while live.
 */
describe('reactivating every note for a variant', () => {
  it('clears the reason as it flips the flag', async () => {
    await reactivateAllForVariant('v1', 'ws1')
    expect(lastMany().set).toEqual({ active: true })
    expect(lastMany().unset).toHaveProperty('deactivationReason')
  })

  it('is workspace-scoped and touches only switched-off notes', async () => {
    await reactivateAllForVariant('v1', 'ws1')
    expect(lastMany().filter).toMatchObject({ variantId: 'v1', workspaceId: 'ws1', active: false })
  })

  it('leaves wiped notes wiped', async () => {
    // "Delete Agent Memory" is not undone by "Reactivate all". Retrieval
    // filters on `active` and not on `deletedAt`, so without this the
    // deleted corpus would return to the agents while staying invisible
    // on the page.
    await reactivateAllForVariant('v1', 'ws1')
    expect(lastMany().filter.deletedAt).toEqual({ $exists: false })
  })

  it('reports how many came back', async () => {
    await expect(reactivateAllForVariant('v1', 'ws1')).resolves.toBe(3)
  })
})

describe('clearing all memory for a variant', () => {
  it('says so on every note it switches off', async () => {
    await deleteAllForVariant('v1', 'ws1')
    expect(lastMany().set).toMatchObject({
      active: false,
      deactivationReason: 'Removed when Agent Memory was cleared for this variant.',
    })
  })
})
