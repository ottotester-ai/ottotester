/**
 * A live message carries only the log lines its socket hasn't had. Each
 * socket ends up with every line of the run once, in order, however the
 * throttle holds messages back and whenever the socket joins.
 *
 * The real throttle (`createTrailingThrottle`, as the server's live view
 * uses it, on faked timers so its held-back sends fire) and the real sender
 * (`createLiveProgressSender`). Each fake socket rebuilds its list the way
 * the page does: keep the first `logsFrom` lines, put the new ones after.
 */
import { afterEach, describe, it, expect, vi } from 'vitest'
import { createLiveProgressSender, liveProgressFrom } from '@server/application/runs/customerRunView.js'
import { createTrailingThrottle } from '@server/infrastructure/web/trailingThrottle.js'
import type { TestRunProgress, TestLog } from '@server/types/index.js'

const line = (n: number): TestLog => ({ timestamp: new Date(0), level: 'info', message: `line ${n}` })
const progressWith = (count: number, status: TestRunProgress['status'] = 'running'): TestRunProgress =>
  ({ runId: 'r1', status, progress: 0, results: [], logs: Array.from({ length: count }, (_, i) => line(i)) })

/** A socket as the page reads it: the lines it holds after each message. */
class FakeSocket {
  lines: string[] = []
  /** Each message: where its lines started, and how many it carried. */
  received: Array<{ from: number; logs: number }> = []
  receive(text: string): void {
    const { data } = JSON.parse(text) as { data: TestRunProgress }
    if (data.logsFrom === undefined || data.logsFrom > this.lines.length) throw new Error(`gap: from ${data.logsFrom}, has ${this.lines.length}`)
    this.received.push({ from: data.logsFrom, logs: data.logs.length })
    this.lines = [...this.lines.slice(0, data.logsFrom), ...data.logs.map((l) => l.message)]
  }
}

/** A socket from a page opened before new-lines-only, which replaces its
 * whole list with each message. */
class OldSocket {
  lines: string[] = []
  withoutLogsFrom = 0
  receive(text: string): void {
    const { data } = JSON.parse(text) as { data: TestRunProgress }
    if (data.logsFrom === undefined) this.withoutLogsFrom += 1
    this.lines = data.logs.map((l) => l.message)
  }
}

describe('liveProgressFrom', () => {
  it('cuts the lines after the count, says where they start, and gives the new count', () => {
    const { data, sent } = liveProgressFrom(progressWith(5), 3)
    expect(data.logs.map((l) => l.message)).toEqual(['line 3', 'line 4'])
    expect(data.logsFrom).toBe(3)
    expect(sent).toBe(5)
  })

  it('sends every line to a new socket, and the whole log for a count past its end', () => {
    expect(liveProgressFrom(progressWith(2), 0).data.logs).toHaveLength(2)
    const past = liveProgressFrom(progressWith(2), 9)
    expect(past.data.logsFrom).toBe(0)
    expect(past.data.logs).toHaveLength(2)
  })
})

describe('the live view over a burst of lines', () => {
  afterEach(() => { vi.useRealTimers() })

  it('gives every socket each line once, in order, in small held-back messages, and a socket that joins halfway its catch-up first', () => {
    // Real timers faked, so the throttle's held-back sends fire as time moves.
    vi.useFakeTimers()
    const old = new OldSocket()
    const send = createLiveProgressSender<FakeSocket | OldSocket>((socket, text) => socket.receive(text), (socket) => socket instanceof FakeSocket)
    const early = new FakeSocket()
    const late = new FakeSocket()
    const sockets = new Set<FakeSocket | OldSocket>([early, old])
    const throttle = createTrailingThrottle<TestRunProgress>(500, (_key, progress) => send(sockets, progress), () => Date.now())

    // 1,000 lines, one every 3 ms: most pushes are held back by the throttle
    // and go out together when its 500 ms are up.
    const log: TestLog[] = []
    const progress: TestRunProgress = { runId: 'r1', status: 'running', progress: 0, results: [], logs: log }
    for (let i = 0; i < 1_000; i++) {
      log.push(line(i))
      if (i === 500) sockets.add(late)
      throttle.push('r1', progress)
      vi.advanceTimersByTime(3)
    }
    vi.advanceTimersByTime(500)
    // The run ends: its last message goes at once.
    log.push(line(1_000))
    throttle.push('r1', { ...progress, status: 'completed' }, { immediate: true })

    const all = Array.from({ length: 1_001 }, (_, i) => `line ${i}`)
    expect(early.lines).toEqual(all)
    expect(late.lines).toEqual(all)
    // Many messages went, each with only the lines that socket hadn't had.
    expect(early.received.length).toBeGreaterThan(5)
    expect(early.received.slice(1).every(m => m.logs < 200)).toBe(true)
    // The late socket's first message caught it up from line 0, then it got
    // only new lines, like the early one.
    expect(late.received[0]).toMatchObject({ from: 0 })
    expect(late.received[0]!.logs).toBeGreaterThan(500)
    expect(late.received.slice(1).every(m => m.from > 0 && m.logs < 200)).toBe(true)
    // A socket that didn't ask for new lines only gets the whole log each
    // time, with no logsFrom, so it never loses its earlier lines.
    expect(old.lines).toEqual(all)
    expect(old.withoutLogsFrom).toBe(early.received.length)
  })
})
