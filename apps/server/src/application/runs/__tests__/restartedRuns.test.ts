/**
 * Runs the server restart cut off: each gets its reason saved by the reaper
 * and a last line in its run log, and one whose line can't be written still
 * counts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  reap: vi.fn(),
  append: vi.fn(),
}))

vi.mock('@server/domain/testRuns/runRepository.js', () => ({ reapOrphanedRunningRuns: hoisted.reap }))
vi.mock('@server/domain/testRuns/runLogRepository.js', () => ({ testRunLogRepo: { append: hoisted.append } }))

const { reapRunsCutOffByRestart } = await import('../restartedRuns.js')

beforeEach(() => {
  hoisted.reap.mockReset()
  hoisted.append.mockReset()
})

describe('reapRunsCutOffByRestart', () => {
  it("saves each run's reason for its phase and writes its last line, with its words", async () => {
    hoisted.reap.mockImplementation(async (reasonFor: (phase?: string) => string) => {
      expect(reasonFor('generating')).toBe('The server restarted while it was writing tests, so this run stopped. Run it again.')
      return [{ runId: 'run-1', workspaceId: 'ws-1', currentPhase: 'generating' }, { runId: 'run-2', workspaceId: 'ws-2' }]
    })
    hoisted.append.mockResolvedValue(undefined)

    await expect(reapRunsCutOffByRestart()).resolves.toBe(2)

    expect(hoisted.append.mock.calls.map(c => [c[0], c[1], c[2], c[3], c[5]])).toEqual([
      ['run-1', 'ws-1', 'warn', 'finish · stopped · the server restarted while this run was writing tests · run it again', 'system'],
      ['run-2', 'ws-2', 'warn', 'finish · stopped · the server restarted · run it again', 'system'],
    ])
    expect(hoisted.append.mock.calls[0]![7]).toEqual({ stage: 'finish', result: 'stopped' })
  })

  it("still counts a run whose line couldn't be written, and says so", async () => {
    hoisted.reap.mockResolvedValue([{ runId: 'run-1', workspaceId: 'ws-1' }, { runId: 'run-2', workspaceId: 'ws-2' }])
    hoisted.append.mockRejectedValueOnce(new Error('db down')).mockResolvedValueOnce(undefined)
    const warn = vi.fn()

    await expect(reapRunsCutOffByRestart(warn)).resolves.toBe(2)

    expect(warn).toHaveBeenCalledWith("Couldn't write the last line of run run-1: db down")
    expect(hoisted.append).toHaveBeenCalledTimes(2)
  })
})
