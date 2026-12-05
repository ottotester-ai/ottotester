/**
 * A test observed passing is no longer blocked.
 *
 * One rule with two enforcement points, because two paths observe a pass
 * and they do not meet: the execute pass checkpoints `executing`, and a
 * heal whose verify run passed checkpoints `healing`. `healRunner` never
 * emits an `executing` checkpoint, so a healed-green test reaches only the
 * second handler — which is why fixing one would have left the same bug on
 * the other.
 *
 * The bug: nothing else moved a case out of `blocked`. `clearBlock` had one
 * caller (the sign-in retry route, which refuses any other kind), only the
 * generating handler returned a case to `scripted`, and Run and fix runs
 * `['execute', 'heal']` so that handler never fires. A test whose write was
 * blocked, fixed by hand, then run green kept its blocked badge while its
 * script health said healthy, and the only way out was a regenerate that
 * discards the hand-written script.
 *
 * These are the first tests either handler has had.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SharedRepos } from '@server/application/checkpoint/sharedRepos.js'
import type { CheckpointParams } from '@server/application/checkpoint/types.js'

import { ExecutingHandler } from '../executing/handler.js'
import { HealingHandler } from '../healing/handler.js'

const clearBlockAfterPass = vi.fn()
const recordExecution = vi.fn()
const recordHealing = vi.fn()

/** Only the surface these two handlers touch. Typed through the real
 * `SharedRepos` so a rename there breaks this rather than passing on a
 * stale shape. */
function makeRepos(): SharedRepos {
  return {
    plan: { clearBlockAfterPass },
    script: { recordExecution, recordHealing, findByTestCaseId: vi.fn() },
  } as unknown as SharedRepos
}

const params: CheckpointParams = {
  runId: 'run-1',
  workspaceId: 'ws-1',
  applicationId: 'app-1',
  variantId: 'v-1',
  phase: 'executing',
  testCaseId: 'tc-1',
  status: 'completed',
} as CheckpointParams

beforeEach(() => {
  clearBlockAfterPass.mockReset()
  recordExecution.mockReset()
  recordHealing.mockReset().mockResolvedValue(true)
})

describe('the execute pass', () => {
  it('clears the block when the test passed', async () => {
    await new ExecutingHandler(makeRepos()).onCompleted(params, {
      result: { status: 'passed' },
    } as never)
    expect(clearBlockAfterPass).toHaveBeenCalledWith('tc-1')
  })

  it('leaves it alone when the test failed', async () => {
    // A failing run is no evidence either way, so a blocked test stays
    // blocked — the operator has not been shown that it works.
    await new ExecutingHandler(makeRepos()).onCompleted(params, {
      result: { status: 'failed', error: 'boom' },
    } as never)
    expect(recordExecution).toHaveBeenCalled()
    expect(clearBlockAfterPass).not.toHaveBeenCalled()
  })

  it('leaves it alone when the phase itself failed', async () => {
    await new ExecutingHandler(makeRepos()).onFailed(params, 'crashed')
    expect(clearBlockAfterPass).not.toHaveBeenCalled()
  })
})

describe('a heal whose verify passed', () => {
  it('clears the block', async () => {
    // `onCompleted` is reached only for a verified heal — the heal loop
    // sends `status: 'failed'` when the re-run did not pass — so arriving
    // here IS an observed pass.
    await new HealingHandler(makeRepos()).onCompleted(params, {
      healedCode: 'test("x", async () => {})',
      previousCode: 'old',
    } as never)
    expect(clearBlockAfterPass).toHaveBeenCalledWith('tc-1')
  })

  it('leaves it alone when the heal itself failed', async () => {
    await new HealingHandler(makeRepos()).onFailed(params, 'healer gave up')
    expect(clearBlockAfterPass).not.toHaveBeenCalled()
  })

  it('still succeeds when the fix was saved but clearing the block fails, so the save is not hidden', async () => {
    clearBlockAfterPass.mockRejectedValueOnce(new Error('plan store down'))
    await expect(new HealingHandler(makeRepos()).onCompleted(params, {
      healedCode: 'test("x", async () => {})',
      previousCode: 'old',
    } as never)).resolves.toBeUndefined()
    expect(recordHealing).toHaveBeenCalled()
  })

  it('fails, and clears nothing, when no script took the fix', async () => {
    // So `checkpoint()` reports the fix wasn't saved, and a cleanup repair
    // is never counted as saved without a written script.
    recordHealing.mockResolvedValue(false)
    await expect(new HealingHandler(makeRepos()).onCompleted(params, {
      healedCode: 'test("x", async () => {})',
      previousCode: 'old',
    } as never)).rejects.toThrow('No script to save the fix to')
    expect(clearBlockAfterPass).not.toHaveBeenCalled()
  })
})
