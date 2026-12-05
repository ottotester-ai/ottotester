/**
 * Which blocks a pass clears: all of them.
 *
 * An earlier version exempted sign-in blocks, on the grounds that
 * passing once says nothing about whether the credentials are still
 * wrong. That assumed a block must be defended until proven fixed, and it
 * does not work that way — the sign-in preflight re-raises these twice per
 * run, once before generating and once before executing. A block records
 * the last check, not a durable verdict.
 *
 * It also had a cost: a test whose credentials were fixed, and which
 * already had a script, never regenerated and so never cleared. It ran,
 * passed, and kept its badge.
 *
 * The sign-in reason below is built by the SAME producer the preflight
 * emits. It no longer changes the outcome, and it stays because it is the
 * case a future exemption would reach for first — if one is ever added,
 * this row is the one to think about.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { describeRoleSignInProblem } from '@server/application/fixtures/runtime.js'

const findBlockFieldsById = vi.fn()
const clearBlock = vi.fn()

vi.mock('@server/domain/testCases/index.js', () => ({
  testCaseRepo: {
    findBlockFieldsById: (id: string) => findBlockFieldsById(id),
    clearBlock: (id: string) => clearBlock(id),
    // Present and NOT stubbed on purpose: the guard must read the
    // projected fields, not the whole row, which carries `snapshots` and
    // the embedding `vector` and is read once per passing test.
    findById: () => { throw new Error('read the projected fields, not the full row') },
  },
}))
vi.mock('@server/domain/testPlans/index.js', () => ({ TestPlanRepository: class {} }))
vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({}))
vi.mock('@server/domain/testRuns/runRepository.js', () => ({}))

const { SharedRepos } = await import('../sharedRepos.js')

function row(over: Record<string, unknown> = {}) {
  return { _id: 'tc-1', status: 'blocked', ...over }
}

beforeEach(() => {
  findBlockFieldsById.mockReset()
  clearBlock.mockReset()
})

async function clear() {
  await new SharedRepos().plan.clearBlockAfterPass('tc-1')
}

describe('clearBlockAfterPass', () => {
  it('clears a block stamped generation', async () => {
    findBlockFieldsById.mockResolvedValue(row({ blockedKind: 'generation', blockedReason: 'Generator called done…' }))
    await clear()
    expect(clearBlock).toHaveBeenCalledWith('tc-1')
  })

  it('clears a legacy block with no kind and a generation reason', async () => {
    // The 20-of-24 case. Nothing identifies it as generation except that
    // its reason is not one of ours for sign-in.
    findBlockFieldsById.mockResolvedValue(row({ blockedReason: 'Fixture dependency unavailable: dep id abc' }))
    await clear()
    expect(clearBlock).toHaveBeenCalledWith('tc-1')
  })

  it('clears a block stamped sign-in', async () => {
    // The run signed in to get here, or the test never needed to. Either
    // way the block is not describing anything true — and if it is, the
    // preflight raises it again next run.
    findBlockFieldsById.mockResolvedValue(row({ blockedKind: 'sign-in', blockedReason: 'no sign-in details' }))
    await clear()
    expect(clearBlock).toHaveBeenCalledWith('tc-1')
  })

  it('clears a legacy sign-in block with no kind', async () => {
    findBlockFieldsById.mockResolvedValue(row({ blockedReason: describeRoleSignInProblem('Admin', 'no-credential') }))
    await clear()
    expect(clearBlock).toHaveBeenCalledWith('tc-1')
  })

  it('does nothing when the test is not blocked', async () => {
    findBlockFieldsById.mockResolvedValue(row({ status: 'scripted' }))
    await clear()
    expect(clearBlock).not.toHaveBeenCalled()
  })

  it('does nothing when the test is gone', async () => {
    findBlockFieldsById.mockResolvedValue(null)
    await clear()
    expect(clearBlock).not.toHaveBeenCalled()
  })
})
