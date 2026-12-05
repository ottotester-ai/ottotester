/**
 * Tests for `admitRun` — the shared run admission
 * seam.
 *
 * `admitRun` composes the entitlement port and the per-org concurrency
 * gate behind one call. The port and the gate are mocked at module
 * boundaries — their own behavior is covered by the entitlement-impl and
 * concurrencyGate tests; here we pin the composition: the workspace→org
 * resolution, the order of the checks (writability → capacity →
 * concurrency → replay-credit probe), and the PlanError shapes the seam
 * emits.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const workspaceState = vi.hoisted(() => ({
  getWorkspaceByIdActive: vi.fn(),
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  getWorkspaceByIdActive: workspaceState.getWorkspaceByIdActive,
}))

const concurrencyState = vi.hoisted(() => ({
  checkConcurrencyCap: vi.fn(),
}))
vi.mock('../concurrencyGate.js', () => ({
  checkConcurrencyCap: concurrencyState.checkConcurrencyCap,
}))

// The entitlement port is the one seam admission asks about writability,
// capacity, and credit exhaustion. Its impls (openBacked / remoteBacked)
// have their own tests; here we control the port so these tests stay on the
// admission composition. `PlanError` stays real for `instanceof` checks.
const port = vi.hoisted(() => ({
  assertWritable: vi.fn(),
  requireCapacity: vi.fn(),
  creditsExhausted: vi.fn(),
}))
vi.mock('@server/application/entitlement/index.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/application/entitlement/index.js')
  >('@server/application/entitlement/index.js')
  return {
    ...actual,
    entitlement: () => port,
  }
})

import { admitRun, runKindFromTestCaseIds, PlanError } from '../admissionGate.js'

beforeEach(() => {
  workspaceState.getWorkspaceByIdActive.mockReset()
  concurrencyState.checkConcurrencyCap.mockReset().mockResolvedValue({ ok: true })
  port.assertWritable.mockReset().mockResolvedValue(undefined)
  port.requireCapacity.mockReset().mockResolvedValue(undefined)
  port.creditsExhausted.mockReset().mockResolvedValue(false)
})

describe('runKindFromTestCaseIds', () => {
  it('maps explicit testCaseIds to a replay run', () => {
    expect(runKindFromTestCaseIds(['tc-1'])).toBe('replay')
  })
  it('maps an empty / absent testCaseIds to an authoring run', () => {
    expect(runKindFromTestCaseIds([])).toBe('authoring')
    expect(runKindFromTestCaseIds(undefined)).toBe('authoring')
  })
})

describe('admitRun — workspace → org resolution', () => {
  it('admits (fail-open) when the workspace has no org', async () => {
    workspaceState.getWorkspaceByIdActive.mockResolvedValue({ _id: 'ws-1', orgId: null })
    await expect(admitRun('ws-1', 'authoring')).resolves.toEqual({ billableLlmDisabled: false })
    expect(port.requireCapacity).not.toHaveBeenCalled()
    expect(concurrencyState.checkConcurrencyCap).not.toHaveBeenCalled()
  })

  it('admits (fail-open) when the workspace is missing', async () => {
    workspaceState.getWorkspaceByIdActive.mockResolvedValue(null)
    await expect(admitRun('ws-missing', 'replay')).resolves.toEqual({ billableLlmDisabled: false })
  })
})

describe('admitRun — writability gate', () => {
  it('checks writability with the resolved orgId, BEFORE capacity', async () => {
    workspaceState.getWorkspaceByIdActive.mockResolvedValue({ _id: 'ws-1', orgId: 'org-1' })
    await admitRun('ws-1', 'authoring')
    expect(port.assertWritable).toHaveBeenCalledWith('org-1')
  })

  it('propagates a 402 block from the writability gate and short-circuits capacity/concurrency', async () => {
    workspaceState.getWorkspaceByIdActive.mockResolvedValue({ _id: 'ws-1', orgId: 'org-1' })
    port.assertWritable.mockRejectedValue(
      new PlanError({ status: 402, code: 'billing_read_only', message: 'past due' }),
    )
    await expect(admitRun('ws-1', 'authoring')).rejects.toMatchObject({ status: 402, code: 'billing_read_only' })
    expect(port.requireCapacity).not.toHaveBeenCalled()
    expect(concurrencyState.checkConcurrencyCap).not.toHaveBeenCalled()
  })
})

describe('admitRun — plan capacity', () => {
  it('asks the port for capacity with the resolved orgId and runKind', async () => {
    workspaceState.getWorkspaceByIdActive.mockResolvedValue({ _id: 'ws-1', orgId: 'org-1' })
    await admitRun('ws-1', 'authoring')
    expect(port.requireCapacity).toHaveBeenCalledWith('org-1', { kind: 'run', runKind: 'authoring' })
  })

  it('propagates a 402 PlanError from the capacity check', async () => {
    workspaceState.getWorkspaceByIdActive.mockResolvedValue({ _id: 'ws-1', orgId: 'org-1' })
    port.requireCapacity.mockRejectedValue(
      new PlanError({ status: 402, code: 'plan-script-cap-reached', message: 'over' }),
    )
    await expect(admitRun('ws-1', 'authoring')).rejects.toMatchObject({ status: 402 })
    // The capacity check runs first — concurrency is never reached.
    expect(concurrencyState.checkConcurrencyCap).not.toHaveBeenCalled()
  })
})

describe('admitRun — per-org concurrency', () => {
  it('admits when the concurrency gate is ok', async () => {
    workspaceState.getWorkspaceByIdActive.mockResolvedValue({ _id: 'ws-1', orgId: 'org-1' })
    concurrencyState.checkConcurrencyCap.mockResolvedValue({ ok: true })
    await expect(admitRun('ws-1', 'replay')).resolves.toEqual({ billableLlmDisabled: false })
  })

  it('throws a 429 PlanError carrying cap/running/retryAfter when the gate trips', async () => {
    workspaceState.getWorkspaceByIdActive.mockResolvedValue({ _id: 'ws-1', orgId: 'org-1' })
    concurrencyState.checkConcurrencyCap.mockResolvedValue({
      ok: false,
      cap: 3,
      running: 3,
      retryAfterSeconds: 30,
    })
    try {
      await admitRun('ws-1', 'replay')
      throw new Error('expected admitRun to throw')
    } catch (e) {
      expect(e).toBeInstanceOf(PlanError)
      const pe = e as PlanError
      expect(pe.status).toBe(429)
      expect(pe.code).toBe('concurrent-run-cap-reached')
      expect(pe.detail).toMatchObject({ cap: 3, running: 3, retryAfterSeconds: 30 })
    }
  })
})

describe('admitRun — AI-credit replay suppression', () => {
  it('flags an exhausted org\'s REPLAY with billableLlmDisabled (admitted, not refused)', async () => {
    workspaceState.getWorkspaceByIdActive.mockResolvedValue({ _id: 'ws-1', orgId: 'org-1' })
    port.creditsExhausted.mockResolvedValue(true)
    await expect(admitRun('ws-1', 'replay')).resolves.toEqual({ billableLlmDisabled: true })
    expect(port.creditsExhausted).toHaveBeenCalledWith('org-1')
  })

  it('does NOT flag a replay when the org has credits', async () => {
    workspaceState.getWorkspaceByIdActive.mockResolvedValue({ _id: 'ws-1', orgId: 'org-1' })
    port.creditsExhausted.mockResolvedValue(false)
    await expect(admitRun('ws-1', 'replay')).resolves.toEqual({ billableLlmDisabled: false })
  })

  it('never consults the credit-exhaustion check for an AUTHORING run', async () => {
    // Authoring credit refusal lives INSIDE the port's requireCapacity (which
    // is mocked here); the replay-only exhaustion probe must not also fire.
    workspaceState.getWorkspaceByIdActive.mockResolvedValue({ _id: 'ws-1', orgId: 'org-1' })
    await expect(admitRun('ws-1', 'authoring')).resolves.toEqual({ billableLlmDisabled: false })
    expect(port.creditsExhausted).not.toHaveBeenCalled()
  })
})
