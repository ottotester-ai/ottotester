/**
 * Org Settings → Run budgets tab tests.
 *
 * Coverage:
 *   - Each "Default N" and each unset input show the server's
 *     `defaults`, the numbers runs use, not a copy kept in the page.
 *   - Saving an untouched form sends those same numbers back, so it
 *     cannot lower a run's limit.
 *   - A failed read leaves the inputs empty, so it cannot be saved as
 *     if it were the defaults.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import userEvent from '@testing-library/user-event'
import { setNumber } from '@/__tests__/numberBox'
import type { OrgSettings, OrgWithRole } from '@/lib/api'

const apiState = vi.hoisted(() => ({
  getSettings: vi.fn(),
  updateRunBudgets: vi.fn(),
}))
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    orgsAPI: {
      ...actual.orgsAPI,
      getSettings: apiState.getSettings,
      updateRunBudgets: apiState.updateRunBudgets,
    },
  }
})

const canRead = vi.hoisted(() => ({ value: true }))
vi.mock('@/hooks/useCanI', () => ({
  useCanI: () => canRead.value,
}))

const { OrgRunBudgets } = await import('../RunBudgets')

const ACME: OrgWithRole = {
  _id: 'org-acme',
  name: 'Acme Corp',
  slug: 'acme',
  role: 'owner',
  createdAt: '2026-01-01T00:00:00Z',
}

/** What the server sends for an org that set nothing, on an install
 * whose server settings are 10 per test and 25 per script or heal. */
const SERVER_DEFAULTS = { iterationsPerTestCase: 10, iterationsPerScript: 25, iterationsPerHeal: 25 }

function settings(partial: Partial<OrgSettings> = {}): OrgSettings {
  return {
    orgId: 'org-acme',
    runBudgets: SERVER_DEFAULTS,
    defaults: SERVER_DEFAULTS,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...partial,
  }
}

beforeEach(() => {
  apiState.getSettings.mockReset()
  apiState.updateRunBudgets.mockReset()
  canRead.value = true
})

describe('OrgRunBudgets', () => {
  it("shows the server's defaults in the inputs and after each Default", async () => {
    apiState.getSettings.mockResolvedValue(settings())
    render(<OrgRunBudgets org={ACME} />)

    await waitFor(() => expect(screen.getByLabelText('Planner iterations per test case')).toHaveValue('10'))
    expect(screen.getByText(/test cases requested, or twice that when a Create Tests template plans prerequisite tests automatically. Default 10./)).toBeInTheDocument()
    expect(screen.getByLabelText('Generator iterations per script')).toHaveValue('25')
    expect(screen.getByText(/generated test script\. Default 25\./)).toBeInTheDocument()
    expect(screen.getByLabelText('Healer iterations per heal attempt')).toHaveValue('25')
    expect(screen.getByText(/per heal attempt\. Default 25\./)).toBeInTheDocument()
  })

  it("keeps the org's own value in the input, with the default beside it", async () => {
    apiState.getSettings.mockResolvedValue(
      settings({ runBudgets: { ...SERVER_DEFAULTS, iterationsPerTestCase: 8 } }),
    )
    render(<OrgRunBudgets org={ACME} />)

    await waitFor(() => expect(screen.getByLabelText('Planner iterations per test case')).toHaveValue('8'))
    expect(screen.getByText(/test cases requested, or twice that when a Create Tests template plans prerequisite tests automatically. Default 10./)).toBeInTheDocument()
  })

  it('saves the numbers runs use when the form is saved untouched', async () => {
    apiState.getSettings.mockResolvedValue(settings())
    apiState.updateRunBudgets.mockResolvedValue(settings())
    render(<OrgRunBudgets org={ACME} />)

    await waitFor(() => expect(screen.getByLabelText('Planner iterations per test case')).toHaveValue('10'))
    fireEvent.submit(screen.getByLabelText('Planner iterations per test case').closest('form')!)

    await waitFor(() => expect(apiState.updateRunBudgets).toHaveBeenCalledWith('org-acme', SERVER_DEFAULTS))
  })

  it('leaves the inputs empty and shows no default when the read fails', async () => {
    apiState.getSettings.mockRejectedValue(new Error('network down'))
    render(<OrgRunBudgets org={ACME} />)

    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
    expect(screen.getByLabelText('Planner iterations per test case')).toHaveValue('')
    expect(screen.queryByText(/Default \d+/)).toBeNull()
  })

  it("says plainly when the org's plan doesn't include Run budgets, with no form and no code", async () => {
    apiState.getSettings.mockRejectedValue(
      Object.assign(new Error('plan-feature-not-entitled'), {
        code: 'plan-feature-not-entitled',
        upgradeHint: 'Upgrade the plan to unlock this feature.',
      }),
    )
    render(<OrgRunBudgets org={ACME} />)

    expect(await screen.findByText("Run budgets aren't part of your organization's plan.")).toBeInTheDocument()
    expect(screen.queryByLabelText('Planner iterations per test case')).toBeNull()
    expect(screen.queryByRole('button', { name: /save/i })).toBeNull()
    expect(screen.queryByText(/plan-feature-not-entitled/)).toBeNull()
  })

  it('gives the same plain sentence, with no form and no code, when a save is refused for the plan', async () => {
    apiState.getSettings.mockResolvedValue(settings())
    apiState.updateRunBudgets.mockRejectedValue(
      Object.assign(new Error('plan-feature-not-entitled'), {
        code: 'plan-feature-not-entitled',
        upgradeHint: 'Upgrade the plan to unlock this feature.',
      }),
    )
    render(<OrgRunBudgets org={ACME} />)
    await waitFor(() => expect(screen.getByLabelText('Planner iterations per test case')).toHaveValue(String(SERVER_DEFAULTS.iterationsPerTestCase)))

    fireEvent.submit(screen.getByLabelText('Planner iterations per test case').closest('form')!)

    expect(await screen.findByText("Run budgets aren't part of your organization's plan.")).toBeInTheDocument()
    expect(screen.queryByLabelText('Planner iterations per test case')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText(/plan-feature-not-entitled/)).toBeNull()
  })

  it('keeps the form and says why for any other failed save', async () => {
    apiState.getSettings.mockResolvedValue(settings())
    apiState.updateRunBudgets.mockRejectedValue(
      Object.assign(new Error('iterationsPerHeal must be a positive integer'), { code: 'other' }),
    )
    render(<OrgRunBudgets org={ACME} />)
    await waitFor(() => expect(screen.getByLabelText('Planner iterations per test case')).toHaveValue(String(SERVER_DEFAULTS.iterationsPerTestCase)))

    fireEvent.submit(screen.getByLabelText('Planner iterations per test case').closest('form')!)

    expect(await screen.findByRole('alert')).toHaveTextContent('iterationsPerHeal must be a positive integer')
    expect(screen.getByLabelText('Planner iterations per test case')).toBeInTheDocument()
  })

  it('gives the permission message, not the plan one, after switching to an org the person cannot read', async () => {
    apiState.getSettings.mockRejectedValue(Object.assign(new Error('x'), { code: 'plan-feature-not-entitled' }))
    const { rerender } = render(<OrgRunBudgets org={ACME} />)
    await screen.findByText("Run budgets aren't part of your organization's plan.")

    canRead.value = false
    rerender(<OrgRunBudgets org={{ ...ACME, _id: 'org-other', name: 'Other' }} />)
    expect(await screen.findByText('Only owners and admins can view run budgets.')).toBeInTheDocument()
    expect(screen.queryByText("Run budgets aren't part of your organization's plan.")).toBeNull()
  })

  it('keeps the usual message for any other failed read', async () => {
    apiState.getSettings.mockRejectedValue(Object.assign(new Error('Failed to read org settings'), { code: 'other' }))
    render(<OrgRunBudgets org={ACME} />)

    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to read org settings')
    expect(screen.getByLabelText('Planner iterations per test case')).toBeInTheDocument()
  })

  it("clears the previous org's numbers when the read for another org fails", async () => {
    apiState.getSettings.mockResolvedValueOnce(settings())
    const { rerender } = render(<OrgRunBudgets org={ACME} />)
    await waitFor(() => expect(screen.getByLabelText('Planner iterations per test case')).toHaveValue('10'))

    apiState.getSettings.mockRejectedValueOnce(new Error('network down'))
    rerender(<OrgRunBudgets org={{ ...ACME, _id: 'org-other', name: 'Other' }} />)

    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
    expect(screen.getByLabelText('Planner iterations per test case')).toHaveValue('')
    expect(screen.queryByText(/Default \d+/)).toBeNull()
  })
})

describe('RunBudgets — whole numbers only', () => {
  const HEAL = 'Healer iterations per heal attempt'

  it('refuses 2.5 under its own box, by its label, and saves nothing', async () => {
    apiState.getSettings.mockResolvedValue(settings())
    render(<OrgRunBudgets org={ACME} />)
    const box = screen.getByLabelText(HEAL)
    await waitFor(() => expect(box).not.toHaveValue(''))
    setNumber(box, '2.5')
    fireEvent.submit(box.closest('form')!)
    await waitFor(() => expect(box).toHaveAccessibleDescription(`${HEAL} must be a whole number above 0`))
    expect(box).toHaveAttribute('aria-invalid', 'true')
    expect(document.activeElement).toBe(box)
    expect(apiState.updateRunBudgets).not.toHaveBeenCalled()
  })

  it('never saves the old number after the box is left with unfinished text', async () => {
    apiState.getSettings.mockResolvedValue(settings())
    render(<OrgRunBudgets org={ACME} />)
    const box = screen.getByLabelText(HEAL)
    await waitFor(() => expect(box).toHaveValue('25'))
    await userEvent.clear(box)
    await userEvent.type(box, '-')
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    expect(box).toHaveValue('')
    expect(box).toHaveAccessibleDescription(`${HEAL} must be a whole number above 0`)
    expect(apiState.updateRunBudgets).not.toHaveBeenCalled()
  })

  it('clears the message once the box is changed', async () => {
    apiState.getSettings.mockResolvedValue(settings())
    render(<OrgRunBudgets org={ACME} />)
    const box = screen.getByLabelText(HEAL)
    await waitFor(() => expect(box).not.toHaveValue(''))
    setNumber(box, '2.5')
    fireEvent.submit(box.closest('form')!)
    await waitFor(() => expect(box).toHaveAttribute('aria-invalid', 'true'))
    setNumber(box, '30')
    expect(box).not.toHaveAttribute('aria-invalid')
  })
})
