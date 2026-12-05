/**
 * Raising run-template timeouts left on a shipped default.
 *
 * The predicate is the whole point of these tests: a value below the new
 * default is either a stale default nobody chose or a number an operator
 * deliberately set, and only the first is ours to change. Matching the exact
 * values this codebase shipped is what separates them.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const state = vi.hoisted(() => ({
  countArgs: null as unknown,
  updateFilter: null as unknown,
  updateDoc: null as unknown,
  countResult: 0,
  modifiedCount: 0,
  throwOn: null as null | 'count' | 'update',
}))

vi.mock('@server/db/models/RunTemplate.js', () => ({
  RunTemplate: {
    countDocuments: async (q: unknown) => {
      if (state.throwOn === 'count') throw new Error('mongo down')
      state.countArgs = q
      return state.countResult
    },
    updateMany: async (f: unknown, d: unknown) => {
      if (state.throwOn === 'update') throw new Error('mongo down')
      state.updateFilter = f
      state.updateDoc = d
      return { modifiedCount: state.modifiedCount }
    },
  },
}))

const { raiseLegacyTemplateTimeouts } = await import('@server/db/migrations/raiseLegacyTemplateTimeouts.js')
const { DEFAULT_PLAYWRIGHT_TIMEOUT_MS, SHIPPED_DEFAULT_TIMEOUTS_MS } =
  await import('@server/domain/runTemplates/timeoutDefaults.js')

beforeEach(() => {
  state.countArgs = null
  state.updateFilter = null
  state.updateDoc = null
  state.countResult = 0
  state.modifiedCount = 0
  state.throwOn = null
})

describe('raiseLegacyTemplateTimeouts', () => {
  it('raises only rows sitting on a value we shipped as a default', () => {
    return raiseLegacyTemplateTimeouts().then(() => {
      // Exact-match on the shipped values, NOT "anything below the floor" —
      // that would sweep up numbers an operator chose on purpose.
      expect(state.updateFilter).toEqual({
        playwrightTimeout: { $in: SHIPPED_DEFAULT_TIMEOUTS_MS },
      })
      expect(state.updateDoc).toEqual({
        $set: { playwrightTimeout: DEFAULT_PLAYWRIGHT_TIMEOUT_MS },
      })
    })
  })

  it('treats the old 30-second default as one nobody chose, and moves it to three minutes', () => {
    expect(SHIPPED_DEFAULT_TIMEOUTS_MS).toContain(30_000)
    expect(DEFAULT_PLAYWRIGHT_TIMEOUT_MS).toBe(180_000)
  })

  it('counts operator-set values separately instead of touching them', async () => {
    state.countResult = 3
    state.modifiedCount = 12
    const res = await raiseLegacyTemplateTimeouts()

    // A short value that is NOT one we shipped — the 15000 found in the
    // field is the real example — is reported, never modified.
    expect(state.countArgs).toEqual({
      playwrightTimeout: {
        $lt: DEFAULT_PLAYWRIGHT_TIMEOUT_MS,
        $nin: SHIPPED_DEFAULT_TIMEOUTS_MS,
      },
    })
    expect(res).toEqual({ raised: 12, keptOperatorValue: 3 })
  })

  it('is idempotent: a second pass matches nothing because the first raised them', async () => {
    state.modifiedCount = 5
    const first = await raiseLegacyTemplateTimeouts()
    state.modifiedCount = 0
    const second = await raiseLegacyTemplateTimeouts()
    expect(first.raised).toBe(5)
    expect(second.raised).toBe(0)
    // The new default must not itself be a shipped-default value, or the
    // migration would rewrite its own output forever.
    expect(SHIPPED_DEFAULT_TIMEOUTS_MS).not.toContain(DEFAULT_PLAYWRIGHT_TIMEOUT_MS)
  })

  it('logs counts, never per-row values', async () => {
    state.modifiedCount = 2
    state.countResult = 1
    const lines: string[] = []
    await raiseLegacyTemplateTimeouts((_l, m) => lines.push(m))
    expect(lines.join('\n')).toMatch(/raised 2 template\(s\)/)
    expect(lines.join('\n')).toMatch(/left 1 operator-set value\(s\) alone/)
  })

  it('never prevents startup — a failure is reported and swallowed', async () => {
    state.throwOn = 'update'
    const lines: string[] = []
    // A too-short timeout degrades sign-in; a failed boot takes the whole
    // service down. The first is recoverable by hand, the second is not.
    await expect(raiseLegacyTemplateTimeouts((_l, m) => lines.push(m))).resolves.toEqual({
      raised: 0,
      keptOperatorValue: 0,
    })
    expect(lines.join('\n')).toMatch(/skipped: mongo down/)
  })
})
