import { describe, it, expect, vi, afterEach } from 'vitest'
import { triggerRun } from '@/lib/api'

/** What a refusal to start a run puts in front of the tester. */
function refuseWith(status: number, body: Record<string, unknown>) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })))
}

afterEach(() => vi.unstubAllGlobals())

describe('triggerRun refusals', () => {
  it('shows the sentence, not the machine code, when a refusal sends both', async () => {
    refuseWith(400, { error: 'aiInstructions-required', message: 'This run has no tests selected and no Agent Prompt.' })
    await expect(triggerRun('tpl-1')).rejects.toThrow('This run has no tests selected and no Agent Prompt.')
  })

  it('shows the sentence when a refusal sends it alone', async () => {
    refuseWith(409, { error: 'None of the selected tests can be created now.' })
    await expect(triggerRun('tpl-1', { pickedCandidateIds: ['gone'] })).rejects.toThrow('None of the selected tests can be created now.')
  })
})
