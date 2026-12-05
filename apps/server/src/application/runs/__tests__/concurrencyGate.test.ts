/**
 * concurrencyGate body — locks the lookup chain that PR 2 wires in.
 * Mocks at module boundaries for fast, deterministic checks.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  getWorkspace: vi.fn<(...a: unknown[]) => unknown>(),
  listInOrg: vi.fn<(...a: unknown[]) => unknown>(),
  findSettings: vi.fn<(...a: unknown[]) => unknown>(),
  countRunning: vi.fn<(...a: unknown[]) => Promise<number>>(),
}))

vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  getWorkspaceByIdActive: (...a: unknown[]) => hoisted.getWorkspace(...a),
  listWorkspacesInOrg: (...a: unknown[]) => hoisted.listInOrg(...a),
}))
vi.mock('@server/domain/orgs/settings/orgSettingsRepository.js', () => ({
  findByOrgId: (...a: unknown[]) => hoisted.findSettings(...a),
}))
vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  countRunningByWorkspaces: (...a: unknown[]) => hoisted.countRunning(...a),
}))

import { checkConcurrencyCap } from '@server/application/runs/concurrencyGate.js'

beforeEach(() => {
  hoisted.getWorkspace.mockReset()
  hoisted.listInOrg.mockReset()
  hoisted.findSettings.mockReset()
  hoisted.countRunning.mockReset().mockResolvedValue(0)
})

describe('checkConcurrencyCap', () => {
  it('allows when workspace has no org (defense-in-depth fallthrough)', async () => {
    hoisted.getWorkspace.mockResolvedValueOnce({ _id: 'ws-1', orgId: null })
    const r = await checkConcurrencyCap('ws-1')
    expect(r).toEqual({ ok: true })
    expect(hoisted.findSettings).not.toHaveBeenCalled()
    expect(hoisted.countRunning).not.toHaveBeenCalled()
  })

  it('allows when workspace is missing entirely', async () => {
    hoisted.getWorkspace.mockResolvedValueOnce(null)
    const r = await checkConcurrencyCap('ws-missing')
    expect(r).toEqual({ ok: true })
  })

  it('allows when org has no settings doc (no enforcement)', async () => {
    hoisted.getWorkspace.mockResolvedValueOnce({ _id: 'ws-1', orgId: 'org-1' })
    hoisted.findSettings.mockResolvedValueOnce(null)
    const r = await checkConcurrencyCap('ws-1')
    expect(r).toEqual({ ok: true })
    expect(hoisted.countRunning).not.toHaveBeenCalled()
  })

  it('allows when maxConcurrentRuns is unset', async () => {
    hoisted.getWorkspace.mockResolvedValueOnce({ _id: 'ws-1', orgId: 'org-1' })
    hoisted.findSettings.mockResolvedValueOnce({ orgId: 'org-1' })
    const r = await checkConcurrencyCap('ws-1')
    expect(r).toEqual({ ok: true })
    expect(hoisted.countRunning).not.toHaveBeenCalled()
  })

  it('allows when maxConcurrentRuns is 0 (no enforcement, not "deny all")', async () => {
    hoisted.getWorkspace.mockResolvedValueOnce({ _id: 'ws-1', orgId: 'org-1' })
    hoisted.findSettings.mockResolvedValueOnce({ orgId: 'org-1', maxConcurrentRuns: 0 })
    const r = await checkConcurrencyCap('ws-1')
    expect(r).toEqual({ ok: true })
  })

  it('allows when running < cap', async () => {
    hoisted.getWorkspace.mockResolvedValueOnce({ _id: 'ws-1', orgId: 'org-1' })
    hoisted.findSettings.mockResolvedValueOnce({ orgId: 'org-1', maxConcurrentRuns: 3 })
    hoisted.listInOrg.mockResolvedValueOnce([{ _id: 'ws-1' }, { _id: 'ws-2' }])
    hoisted.countRunning.mockResolvedValueOnce(2)
    const r = await checkConcurrencyCap('ws-1')
    expect(r).toEqual({ ok: true })
    expect(hoisted.countRunning).toHaveBeenCalledWith(['ws-1', 'ws-2'])
  })

  it('rejects with cap + running + retryAfter when running >= cap', async () => {
    hoisted.getWorkspace.mockResolvedValueOnce({ _id: 'ws-1', orgId: 'org-1' })
    hoisted.findSettings.mockResolvedValueOnce({ orgId: 'org-1', maxConcurrentRuns: 3 })
    hoisted.listInOrg.mockResolvedValueOnce([{ _id: 'ws-1' }, { _id: 'ws-2' }])
    hoisted.countRunning.mockResolvedValueOnce(3)
    const r = await checkConcurrencyCap('ws-1')
    expect(r).toEqual({ ok: false, cap: 3, running: 3, retryAfterSeconds: 30 })
  })

  it('rejects when running exceeds cap (defensive — e.g. cap was lowered after these started)', async () => {
    hoisted.getWorkspace.mockResolvedValueOnce({ _id: 'ws-1', orgId: 'org-1' })
    hoisted.findSettings.mockResolvedValueOnce({ orgId: 'org-1', maxConcurrentRuns: 2 })
    hoisted.listInOrg.mockResolvedValueOnce([{ _id: 'ws-1' }])
    hoisted.countRunning.mockResolvedValueOnce(5)
    const r = await checkConcurrencyCap('ws-1')
    expect(r).toMatchObject({ ok: false, cap: 2, running: 5 })
  })
})
