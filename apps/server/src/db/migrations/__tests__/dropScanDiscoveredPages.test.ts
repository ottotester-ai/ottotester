/**
 * Clearing `scan.discoveredPages` from variants.
 *
 * The field fed the "Areas to test" chips, whose data came from a regex over
 * every anchor on the landing page. Chips and extraction are both gone; this
 * removes what was already stored so no row carries data nothing reads.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const state = vi.hoisted(() => ({
  filter: null as unknown,
  update: null as unknown,
  options: null as unknown,
  modifiedCount: 0,
  shouldThrow: false,
}))

vi.mock('@server/db/models/Variant.js', () => ({
  Variant: {
    updateMany: async (f: unknown, u: unknown, o: unknown) => {
      if (state.shouldThrow) throw new Error('mongo down')
      state.filter = f
      state.update = u
      state.options = o
      return { modifiedCount: state.modifiedCount }
    },
  },
}))

const { dropScanDiscoveredPages } = await import('@server/db/migrations/dropScanDiscoveredPages.js')

beforeEach(() => {
  state.filter = null
  state.update = null
  state.options = null
  state.modifiedCount = 0
  state.shouldThrow = false
})

describe('dropScanDiscoveredPages', () => {
  it('unsets the field only on rows that still carry it', async () => {
    state.modifiedCount = 9
    const res = await dropScanDiscoveredPages()

    // `$exists` is what makes a second boot a no-op.
    expect(state.filter).toEqual({ 'scan.discoveredPages': { $exists: true } })
    expect(state.update).toEqual({ $unset: { 'scan.discoveredPages': '' } })
    expect(res).toEqual({ cleared: 9 })
  })

  it('passes strict:false, without which the update is silently stripped', async () => {
    // The field was removed from the schema in this same change, so Mongoose's
    // strict mode drops the `$unset` as an unknown path — the call then reports
    // zero modified while every row keeps its data. A mock cannot reproduce
    // that (it never sees the schema), so this asserts the option is passed;
    // the behavior itself was verified against the dev database, where the
    // first attempt cleared 0 of 9 rows and reported success.
    await dropScanDiscoveredPages()
    expect(state.options).toEqual({ strict: false })
  })

  it('is idempotent — a second pass matches nothing', async () => {
    state.modifiedCount = 9
    const first = await dropScanDiscoveredPages()
    state.modifiedCount = 0
    const second = await dropScanDiscoveredPages()
    expect(first.cleared).toBe(9)
    expect(second.cleared).toBe(0)
  })

  it('logs a count and never the page names', async () => {
    // The names are page text from a customer's site; the count is all an
    // operator needs and all this is allowed to say.
    state.modifiedCount = 3
    const lines: string[] = []
    await dropScanDiscoveredPages((_l, m) => lines.push(m))
    expect(lines.join('\n')).toBe('cleared scan.discoveredPages on 3 variant(s)')
  })

  it('says nothing when there was nothing to clear', async () => {
    const lines: string[] = []
    await dropScanDiscoveredPages((_l, m) => lines.push(m))
    expect(lines).toEqual([])
  })

  it('never prevents startup — a failure is reported and swallowed', async () => {
    // The leftover field is inert, so failing to remove it is not worth
    // taking the service down for.
    state.shouldThrow = true
    const lines: string[] = []
    await expect(dropScanDiscoveredPages((_l, m) => lines.push(m))).resolves.toEqual({ cleared: 0 })
    expect(lines.join('\n')).toMatch(/skipped: mongo down/)
  })
})
