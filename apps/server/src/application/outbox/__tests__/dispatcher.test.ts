/**
 * Generic outbox dispatcher — channel-agnostic claim/dispatch/settle.
 *
 * Tests `dispatchOne` directly with a fake outbox repo + fake
 * transport registry. The notification dispatcher tests still cover
 * the notification-channel wiring; these focus on the generic
 * mechanics that every channel will share.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { dispatchOne, runTick, type Transport, type DispatchOutcome } from '@server/application/outbox/index.js'
import type { OutboxRow, OutboxRepository } from '@server/domain/outbox/index.js'

interface TestRow extends OutboxRow {
  ch?: string
}

function makeRepo(): OutboxRepository<TestRow> & {
  _calls: { method: string; args: unknown[] }[]
} {
  const calls: { method: string; args: unknown[] }[] = []
  const repo = {
    _calls: calls,
    enqueue: vi.fn(async (input: unknown) => {
      calls.push({ method: 'enqueue', args: [input] })
      return {} as TestRow
    }),
    claimOne: vi.fn(async () => null),
    findPending: vi.fn(async () => []),
    markSent: vi.fn(async (id: string) => { calls.push({ method: 'markSent', args: [id] }) }),
    markFailed: vi.fn(async (id: string, reason: string, backoff: number) => {
      calls.push({ method: 'markFailed', args: [id, reason, backoff] })
      return 'retrying' as const
    }),
    markDead: vi.fn(async (id: string, reason: string) => { calls.push({ method: 'markDead', args: [id, reason] }) }),
    markContinue: vi.fn(async (id: string) => { calls.push({ method: 'markContinue', args: [id] }) }),
    markDeferred: vi.fn(async (id: string, reason: string, at: Date, max: number) => {
      calls.push({ method: 'markDeferred', args: [id, reason, at, max] })
      return 'deferred' as const
    }),
    findById: vi.fn(async () => null),
  }
  return repo as unknown as OutboxRepository<TestRow> & { _calls: typeof calls }
}

const baseRow: TestRow = {
  _id: 'r1',
  transport: 'fake',
  payload: { x: 1 },
  status: 'inFlight',
  attempts: 0,
  createdAt: new Date(),
  updatedAt: new Date(),
}

const BACKOFF = [30, 120, 600, 1_800, 7_200] as const

beforeEach(() => {
  vi.restoreAllMocks()
})

describe('dispatchOne — sent outcome', () => {
  it('calls markSent and returns "sent"', async () => {
    const repo = makeRepo()
    const sentTransport: Transport<TestRow> = {
      name: 'fake',
      dispatch: async () => ({ kind: 'sent' }),
    }
    const result = await dispatchOne(baseRow, {
      outbox: repo,
      getTransport: () => sentTransport,
      backoffSeconds: BACKOFF,
    })
    expect(result).toBe('sent')
    expect(repo._calls).toEqual([{ method: 'markSent', args: ['r1'] }])
  })
})

describe('dispatchOne — failed outcome', () => {
  it('calls markFailed with the schedule-indexed backoff when transport omits its own', async () => {
    const repo = makeRepo()
    const transport: Transport<TestRow> = {
      name: 'fake',
      dispatch: async () => ({ kind: 'failed', reason: 'transient' }),
    }
    const result = await dispatchOne({ ...baseRow, attempts: 2 }, {
      outbox: repo,
      getTransport: () => transport,
      backoffSeconds: BACKOFF,
    })
    expect(result).toBe('retrying')
    expect(repo._calls).toEqual([{ method: 'markFailed', args: ['r1', 'transient', 600] }])
  })

  it('honors transport-supplied retryAfterSeconds when present', async () => {
    const repo = makeRepo()
    const transport: Transport<TestRow> = {
      name: 'fake',
      dispatch: async () => ({ kind: 'failed', reason: '429 rate-limited', retryAfterSeconds: 42 }),
    }
    await dispatchOne(baseRow, {
      outbox: repo,
      getTransport: () => transport,
      backoffSeconds: BACKOFF,
    })
    expect(repo._calls[0]).toEqual({ method: 'markFailed', args: ['r1', '429 rate-limited', 42] })
  })

  it('treats a thrown transport as transient failure with schedule backoff', async () => {
    const repo = makeRepo()
    const transport: Transport<TestRow> = {
      name: 'fake',
      dispatch: async () => { throw new Error('oops') },
    }
    await dispatchOne(baseRow, {
      outbox: repo,
      getTransport: () => transport,
      backoffSeconds: BACKOFF,
    })
    expect(repo._calls[0]).toEqual({ method: 'markFailed', args: ['r1', 'oops', 30] })
  })

  it('clamps backoff index to the last entry when attempts exceeds the schedule', async () => {
    const repo = makeRepo()
    const transport: Transport<TestRow> = {
      name: 'fake',
      dispatch: async () => ({ kind: 'failed', reason: 'transient' }),
    }
    await dispatchOne({ ...baseRow, attempts: 99 }, {
      outbox: repo,
      getTransport: () => transport,
      backoffSeconds: BACKOFF,
    })
    expect(repo._calls[0]).toEqual({ method: 'markFailed', args: ['r1', 'transient', 7_200] })
  })
})

describe('dispatchOne — dead outcome', () => {
  it('calls markDead and returns "dead"', async () => {
    const repo = makeRepo()
    const transport: Transport<TestRow> = {
      name: 'fake',
      dispatch: async () => ({ kind: 'dead', reason: 'user no longer exists' }),
    }
    const result = await dispatchOne(baseRow, {
      outbox: repo,
      getTransport: () => transport,
      backoffSeconds: BACKOFF,
    })
    expect(result).toBe('dead')
    expect(repo._calls[0]).toEqual({ method: 'markDead', args: ['r1', 'user no longer exists'] })
  })
})

describe('dispatchOne — continue outcome', () => {
  it('requeues the row as a fresh job and returns "continue"', async () => {
    const repo = makeRepo()
    const transport: Transport<TestRow> = { name: 'fake', dispatch: async () => ({ kind: 'continue' }) }
    const result = await dispatchOne(baseRow, { outbox: repo, getTransport: () => transport, backoffSeconds: BACKOFF })
    expect(result).toBe('continue')
    expect(repo._calls).toEqual([{ method: 'markContinue', args: ['r1'] }])
  })

  it('retries rather than drops the work on a channel that cannot continue', async () => {
    const repo = makeRepo()
    delete (repo as { markContinue?: unknown }).markContinue
    const transport: Transport<TestRow> = { name: 'fake', dispatch: async () => ({ kind: 'continue' }) }
    await dispatchOne(baseRow, { outbox: repo, getTransport: () => transport, backoffSeconds: BACKOFF })
    expect(repo._calls[0]!.method).toBe('markFailed')
  })
})

describe('dispatchOne — missing transport', () => {
  it('settles via markFailed when the transport is not registered', async () => {
    const repo = makeRepo()
    const result = await dispatchOne(baseRow, {
      outbox: repo,
      getTransport: () => undefined,
      backoffSeconds: BACKOFF,
    })
    expect(result).toBe('retrying')
    const [id, reason, backoff] = repo._calls[0].args as [string, string, number]
    expect(id).toBe('r1')
    expect(reason).toMatch(/no transport registered/)
    expect(backoff).toBe(30)
  })
})

describe('runTick — a hung transport wedges the channel', () => {
  /** A transport whose dispatch settles only when its budget elapses —
   * i.e. an LLM call that hangs until something bounds it. `boundedMs:
   * null` is how it used to be, when nothing ever did. */
  function hangingTransport(boundedMs: number | null): Transport<TestRow> {
    return {
      name: 'fake',
      dispatch: () =>
        new Promise<DispatchOutcome>(resolve => {
          if (boundedMs === null) return // never settles
          setTimeout(() => resolve({ kind: 'failed', reason: 'llm call exceeded its budget' }), boundedMs)
        }),
    }
  }

  function repoServingOneRow() {
    const repo = makeRepo()
    let served = 0
    ;(repo.claimOne as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      served += 1
      return served === 1 ? baseRow : null
    })
    return repo
  }

  it('an unbounded transport leaves the tick pending forever — the wedge', async () => {
    // Why the channel stops draining: the interval only re-arms in the
    // tick's `finally`, and a tick awaiting a promise that never settles
    // never reaches it. Every later tick then hits the reentrancy guard
    // and returns immediately. This is the mechanism the gate timeout
    // exists to defuse, pinned so a refactor can't quietly reintroduce it.
    vi.useFakeTimers()
    try {
      const repo = repoServingOneRow()
      let done = false
      void runTick({
        label: 'test-channel',
        outbox: repo,
        getTransport: () => hangingTransport(null),
        backoffSeconds: BACKOFF,
      }).then(() => { done = true })

      await vi.advanceTimersByTimeAsync(10 * 60 * 1_000)
      expect(done).toBe(false)
      expect(repo._calls).toEqual([]) // never settled the row either
    } finally {
      vi.useRealTimers()
    }
  })

  it('a bounded transport settles the row and lets the next tick claim again', async () => {
    // With the gate's budget in place the hung call gives up, the row
    // settles through the normal failure path, and the channel keeps
    // draining. The external-issue proposer shares this dispatcher and the
    // same proposeCandidates call, so it recovers by the same mechanism.
    vi.useFakeTimers()
    try {
      const repo = repoServingOneRow()
      const tick = runTick({
        label: 'test-channel',
        outbox: repo,
        getTransport: () => hangingTransport(30_000),
        backoffSeconds: BACKOFF,
      })

      await vi.advanceTimersByTimeAsync(30_000)
      const { claimed } = await tick

      expect(claimed).toBe(1)
      expect(repo._calls).toEqual([
        { method: 'markFailed', args: ['r1', 'llm call exceeded its budget', 30] },
      ])

      // The tick completed, so the interval's `finally` runs and polling
      // reopens — the next tick is free to claim.
      const next = await runTick({
        label: 'test-channel',
        outbox: makeRepo(),
        getTransport: () => hangingTransport(30_000),
        backoffSeconds: BACKOFF,
      })
      expect(next).toEqual({ claimed: 0 })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('dispatchOne — deferred outcome', () => {
  const transportFor = (outcome: DispatchOutcome): Transport<TestRow> => ({ name: 'fake', dispatch: async () => outcome })

  it('puts the row off until the given time, up to 24 hours in total, without an attempt', async () => {
    const repo = makeRepo()
    const at = new Date(Date.now() + 120_000)
    const out = await dispatchOne(baseRow, { outbox: repo, getTransport: () => transportFor({ kind: 'deferred', reason: 'slow down', retryAt: at }), backoffSeconds: BACKOFF })
    expect(out).toBe('deferred')
    expect(repo._calls).toEqual([{ method: 'markDeferred', args: ['r1', 'slow down', at, 86_400] }])
  })

  it('past the limit, counts as an ordinary failed attempt that waits for the reset', async () => {
    const repo = makeRepo()
    ;(repo.markDeferred as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce('exceeded')
    const at = new Date(Date.now() + 120_000)
    await dispatchOne(baseRow, { outbox: repo, getTransport: () => transportFor({ kind: 'deferred', reason: 'slow down', retryAt: at }), backoffSeconds: BACKOFF })
    const failed = repo._calls.find((c) => c.method === 'markFailed')!
    expect(failed.args[0]).toBe('r1')
    expect(failed.args[2]).toBeGreaterThanOrEqual(119)
  })

  it('on a channel without the ability, counts as a failed attempt', async () => {
    const repo = makeRepo()
    delete (repo as { markDeferred?: unknown }).markDeferred
    await dispatchOne(baseRow, { outbox: repo, getTransport: () => transportFor({ kind: 'deferred', reason: 'x', retryAt: new Date(Date.now() + 5_000) }), backoffSeconds: BACKOFF })
    expect(repo._calls.map((c) => c.method)).toEqual(['markFailed'])
  })
})
