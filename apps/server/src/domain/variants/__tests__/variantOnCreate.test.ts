/**
 * variantOnCreate — unit tests for the per-variant RunTemplate
 * auto-creation hook.
 *
 * Mocks the runTemplateRepository.create seam so no real Mongo
 * connection is needed. Verifies:
 *   - Three templates are created (one per kind)
 *   - Each template gets the correct kind, workspaceId, variantId,
 *     applicationId, isDefault, and name
 *   - Partial failures are tolerated (best-effort: returns the count
 *     of successfully created templates, logs the error, does not throw)
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  create: vi.fn<(...a: unknown[]) => unknown>(),
}))

vi.mock('@server/domain/runTemplates/runTemplateRepository.js', () => ({
  create: (...args: unknown[]) => hoisted.create(...args),
  findById: vi.fn(),
  listByWorkspace: vi.fn(),
  updateOneByIdInWorkspace: vi.fn(),
  deleteOneByIdInWorkspace: vi.fn(),
  findOneByIdInWorkspace: vi.fn(),
}))

import { createDefaultRunTemplates } from '@server/domain/variants/variantOnCreate.js'

const VARIANT = {
  _id: 'v-new',
  workspaceId: 'ws-1',
  applicationId: 'app-1',
  name: 'Staging',
  baseUrl: 'https://staging.example.com',
  status: 'staging' as const,
}

beforeEach(() => {
  hoisted.create.mockReset()
})

describe('createDefaultRunTemplates', () => {
  it('stores the test count it is given on the default Resume template only', async () => {
    // The variants route passes the per-run ceiling, so a new variant's
    // Resume writes up to that many tests a run.
    hoisted.create.mockResolvedValue({ _id: 'tpl-ok' })
    await createDefaultRunTemplates(VARIANT as any, { resumeMaxTestCases: 5 })
    const byKind = Object.fromEntries(
      hoisted.create.mock.calls.map((c) => {
        const input = c[0] as Record<string, unknown>
        return [input.kind as string, input]
      }),
    )
    expect(byKind.resume).toMatchObject({ maxTestCases: 5 })
    expect(byKind.generation).not.toHaveProperty('maxTestCases')
    expect(byKind.replay).not.toHaveProperty('maxTestCases')
  })

  it('leaves the default Resume template to the schema default when no count is given', async () => {
    hoisted.create.mockResolvedValue({ _id: 'tpl-ok' })
    await createDefaultRunTemplates(VARIANT as any)
    const resume = hoisted.create.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .find((input) => input.kind === 'resume')
    expect(resume).not.toHaveProperty('maxTestCases')
  })

  it('creates exactly three RunTemplates and returns 3', async () => {
    hoisted.create.mockResolvedValue({ _id: 'tpl-ok', kind: 'replay' })
    const count = await createDefaultRunTemplates(VARIANT as any)
    expect(count).toBe(3)
    expect(hoisted.create).toHaveBeenCalledTimes(3)
  })

  it('creates one of each kind (generation, resume, replay)', async () => {
    hoisted.create.mockResolvedValue({ _id: 'tpl-ok' })
    await createDefaultRunTemplates(VARIANT as any)
    const calls = hoisted.create.mock.calls.map((c) => (c[0] as Record<string, unknown>).kind)
    expect(calls).toContain('generation')
    expect(calls).toContain('resume')
    expect(calls).toContain('replay')
  })

  it('stamps workspaceId, variantId, applicationId, isDefault=true on each', async () => {
    hoisted.create.mockResolvedValue({ _id: 'tpl-ok' })
    await createDefaultRunTemplates(VARIANT as any)
    for (const [args] of hoisted.create.mock.calls) {
      const tpl = args as Record<string, unknown>
      expect(tpl.workspaceId).toBe('ws-1')
      expect(tpl.variantId).toBe('v-new')
      expect(tpl.applicationId).toBe('app-1')
      expect(tpl.isDefault).toBe(true)
    }
  })

  it('starts each template with a 1s pause between steps and a 2s pause between tests', async () => {
    hoisted.create.mockResolvedValue({ _id: 'tpl-ok' })
    await createDefaultRunTemplates(VARIANT as any)
    for (const [args] of hoisted.create.mock.calls) {
      const tpl = args as Record<string, unknown>
      expect(tpl.slowMotionMs).toBe(1000)
      expect(tpl.interTestDelayMs).toBe(2000)
    }
  })

  it('tolerates a partial failure — returns count of succeeded and does not throw', async () => {
    // First call (generation) succeeds; second (resume) fails; third (replay) succeeds.
    hoisted.create
      .mockResolvedValueOnce({ _id: 'tpl-gen' })
      .mockRejectedValueOnce(new Error('Mongo write failed'))
      .mockResolvedValueOnce({ _id: 'tpl-replay' })
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const count = await createDefaultRunTemplates(VARIANT as any)
    consoleSpy.mockRestore()
    // Two succeeded.
    expect(count).toBe(2)
  })

  it('tolerates all failures and returns 0 without throwing', async () => {
    hoisted.create.mockRejectedValue(new Error('Mongo down'))
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const count = await createDefaultRunTemplates(VARIANT as any)
    consoleSpy.mockRestore()
    expect(count).toBe(0)
  })
})
