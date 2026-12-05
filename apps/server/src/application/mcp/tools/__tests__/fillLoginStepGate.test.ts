/**
 * The hard gate on `fill_login_step` (ADR 0021).
 *
 * When a curated sign-in helper is installed for a role (a fixture plan
 * carrying a `sourceLibraryId`), hand-typing the sign-in form would
 * re-create the hand-recorded login this work exists to kill. The auth-tool
 * dispatcher REFUSES `fill_login_step` for that role by default, returning a
 * clear message that points at re-running the helper; the explicit
 * `allowManualLogin: true` flag is the documented escape hatch for a future
 * non-catalog provider.
 *
 * The domain repo (the fixture-plan lookup) and the infrastructure form-fill
 * are mocked so the gate logic is exercised in isolation.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { findFixturePlanByRole, fillLoginStep } = vi.hoisted(() => ({
  findFixturePlanByRole: vi.fn(),
  fillLoginStep: vi.fn(),
}))

vi.mock('@server/domain/testCases/caseRepository.js', () => ({
  testCaseRepo: { findFixturePlanByRole },
}))
vi.mock('@server/infrastructure/auth/index.js', () => ({ fillLoginStep }))

import {
  handleFillLoginStep,
  CURATED_HELPER_INSTALLED_REJECTION,
} from '../fillLoginStep.js'

const baseArgs = { role: 'Applicant', selectors: { username: 'role=textbox[name="Email"]' } }
const mcpClient = {} as never

beforeEach(() => {
  findFixturePlanByRole.mockReset()
  fillLoginStep.mockReset()
  fillLoginStep.mockResolvedValue({ ok: true, url: 'https://idp.example/mfa', pageTitle: 'MFA' })
})

describe('fill_login_step gate — curated helper installed', () => {
  it('REFUSES when a fixture plan with a sourceLibraryId exists for the role', async () => {
    findFixturePlanByRole.mockResolvedValue({ _id: 'fx-1', role: 'Applicant', sourceLibraryId: 'loginGov' })

    const out = JSON.parse(await handleFillLoginStep({ args: baseArgs, variantId: 'v1', mcpClient }))

    expect(out.ok).toBe(false)
    expect(out.error).toBe(CURATED_HELPER_INSTALLED_REJECTION)
    // The form was never filled — the whole point of the gate.
    expect(fillLoginStep).not.toHaveBeenCalled()
  })

  it('ALLOWS when allowManualLogin is set (documented escape hatch)', async () => {
    findFixturePlanByRole.mockResolvedValue({ _id: 'fx-1', role: 'Applicant', sourceLibraryId: 'loginGov' })

    const out = JSON.parse(
      await handleFillLoginStep({ args: { ...baseArgs, allowManualLogin: true }, variantId: 'v1', mcpClient }),
    )

    expect(out.ok).toBe(true)
    expect(fillLoginStep).toHaveBeenCalledTimes(1)
    // The override skips the lookup entirely.
    expect(findFixturePlanByRole).not.toHaveBeenCalled()
  })

  it('ALLOWS a planner hand-composed fixture (plan exists but no sourceLibraryId)', async () => {
    findFixturePlanByRole.mockResolvedValue({ _id: 'fx-1', role: 'Applicant' })

    const out = JSON.parse(await handleFillLoginStep({ args: baseArgs, variantId: 'v1', mcpClient }))

    expect(out.ok).toBe(true)
    expect(fillLoginStep).toHaveBeenCalledTimes(1)
  })

  it('ALLOWS when no fixture plan exists for the role (custom IdP, no helper)', async () => {
    findFixturePlanByRole.mockResolvedValue(null)

    const out = JSON.parse(await handleFillLoginStep({ args: baseArgs, variantId: 'v1', mcpClient }))

    expect(out.ok).toBe(true)
    expect(fillLoginStep).toHaveBeenCalledTimes(1)
  })

  it('still validates role + selectors before consulting the gate', async () => {
    const out = JSON.parse(await handleFillLoginStep({ args: { role: '', selectors: {} }, variantId: 'v1', mcpClient }))
    expect(out.ok).toBe(false)
    expect(out.error).toContain('requires role and at least one selector')
    expect(findFixturePlanByRole).not.toHaveBeenCalled()
    expect(fillLoginStep).not.toHaveBeenCalled()
  })
})
