/**
 * What `checkpoint()` resolves to: whether the phase's handler did its
 * work. A cleanup repair counts as saved only on `true`, so a
 * failure after the script was written must not turn it into `false`, and
 * a write that found no script must.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const repos = vi.hoisted(() => ({
  recordHealing: vi.fn(),
  clearBlockAfterPass: vi.fn(),
  updateCheckpoint: vi.fn(),
}))

vi.mock('../sharedRepos.js', () => ({
  SharedRepos: class {
    script = { recordHealing: repos.recordHealing, findByTestCaseId: vi.fn() }
    plan = { clearBlockAfterPass: repos.clearBlockAfterPass }
    run = { updateCheckpoint: repos.updateCheckpoint }
  },
}))

const { createCheckpointService, resetCheckpointService } = await import('../checkpointService.js')

const healed = {
  runId: 'run-1', workspaceId: 'ws-1', applicationId: 'app-1', variantId: 'v-1',
  testCaseId: 'tc-1', phase: 'healing' as const, status: 'completed' as const,
  data: { healedCode: 'test("x", async () => {})', previousCode: 'old' },
}

beforeEach(() => {
  resetCheckpointService()
  repos.recordHealing.mockReset().mockResolvedValue(true)
  repos.clearBlockAfterPass.mockReset().mockResolvedValue(undefined)
  repos.updateCheckpoint.mockReset().mockResolvedValue(undefined)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('checkpoint() and a saved heal', () => {
  it('is true when the script was written', async () => {
    expect(await createCheckpointService().checkpoint(healed as never)).toBe(true)
  })

  it('stays true when the run-level stamp after it fails', async () => {
    repos.updateCheckpoint.mockRejectedValue(new Error('run store down'))
    expect(await createCheckpointService().checkpoint(healed as never)).toBe(true)
  })

  it('stays true when clearing the block after it fails', async () => {
    repos.clearBlockAfterPass.mockRejectedValue(new Error('plan store down'))
    expect(await createCheckpointService().checkpoint(healed as never)).toBe(true)
  })

  it('is false, without throwing, when no script took the fix', async () => {
    repos.recordHealing.mockResolvedValue(false)
    expect(await createCheckpointService().checkpoint(healed as never)).toBe(false)
  })
})
