/**
 * CiSettingsModal — superadmin-only CI tunables editor.
 * Covers the destructive-decrease guard (impact preview + confirm
 * checkbox) and the basic load/edit/save flow.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('@/lib/api', () => ({
  adminOrgsAPI: {
    getCiSettings: vi.fn(),
    updateCiSettings: vi.fn(),
    getRetentionImpact: vi.fn(),
  },
}))

const { adminOrgsAPI } = await import('@/lib/api')
const { CiSettingsModal } = await import('../CiSettingsModal')

const ORG = {
  id: 'org-1', name: 'Acme', slug: 'acme', createdAt: '2026-01-01T00:00:00Z',
  workspaceCount: 3,
}

const SETTINGS = {
  orgId: 'org-1',
  maxConcurrentRuns: 5,
  artifactRetentionDays: 30,
  envDefaults: { artifactRetentionDays: 7 },
}

const getCi = adminOrgsAPI.getCiSettings as ReturnType<typeof vi.fn>
const updateCi = adminOrgsAPI.updateCiSettings as ReturnType<typeof vi.fn>
const getImpact = adminOrgsAPI.getRetentionImpact as ReturnType<typeof vi.fn>

beforeEach(() => {
  getCi.mockReset().mockResolvedValue(SETTINGS)
  updateCi.mockReset().mockResolvedValue(SETTINGS)
  getImpact.mockReset()
})

describe('CiSettingsModal', () => {
  it('loads and pre-fills both fields from the API', async () => {
    render(<CiSettingsModal open onOpenChange={() => {}} org={ORG} />)
    await waitFor(() => {
      const concurrency = screen.getByLabelText(/Maximum concurrent runs/) as HTMLInputElement
      const retention = screen.getByLabelText(/Artifact retention/) as HTMLInputElement
      expect(concurrency.value).toBe('5')
      expect(retention.value).toBe('30')
    })
  })

  it('save is enabled by default after load and writes the patch', async () => {
    const user = userEvent.setup()
    render(<CiSettingsModal open onOpenChange={() => {}} org={ORG} />)
    await waitFor(() => expect(screen.getByLabelText(/Maximum concurrent runs/)).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(updateCi).toHaveBeenCalledWith('org-1', {
      maxConcurrentRuns: 5,
      artifactRetentionDays: 30,
    })
  })

  it('rejects non-integer concurrency input', async () => {
    const user = userEvent.setup()
    render(<CiSettingsModal open onOpenChange={() => {}} org={ORG} />)
    await waitFor(() => expect(screen.getByLabelText(/Maximum concurrent runs/)).toBeInTheDocument())
    const concurrency = screen.getByLabelText(/Maximum concurrent runs/)
    await user.clear(concurrency)
    await user.type(concurrency, '2.5')
    expect(screen.getByText(/Must be a non-negative integer/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  })

  it('shows impact + confirm checkbox when retention decreases and worktrees would be deleted', async () => {
    const user = userEvent.setup()
    getImpact.mockResolvedValueOnce({ days: 7, affected: 12 })
    render(<CiSettingsModal open onOpenChange={() => {}} org={ORG} />)
    await waitFor(() => expect(screen.getByLabelText(/Artifact retention/)).toBeInTheDocument())

    const retention = screen.getByLabelText(/Artifact retention/)
    await user.clear(retention)
    await user.type(retention, '7')

    await waitFor(() => {
      expect(screen.getByText(/12 existing worktrees will be deleted/)).toBeInTheDocument()
    }, { timeout: 2000 })

    // Save is blocked until the confirm checkbox is ticked.
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    await user.click(screen.getByRole('checkbox'))
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  })

  it('does NOT gate Save when the decrease impacts zero worktrees', async () => {
    const user = userEvent.setup()
    getImpact.mockResolvedValueOnce({ days: 7, affected: 0 })
    render(<CiSettingsModal open onOpenChange={() => {}} org={ORG} />)
    await waitFor(() => expect(screen.getByLabelText(/Artifact retention/)).toBeInTheDocument())

    const retention = screen.getByLabelText(/Artifact retention/)
    await user.clear(retention)
    await user.type(retention, '7')

    await waitFor(() => {
      expect(screen.getByText(/No existing worktrees would be affected/)).toBeInTheDocument()
    }, { timeout: 2000 })
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  })

  it('disables Save when the initial load fails (so empty form does not clear server-side values)', async () => {
    getCi.mockReset().mockRejectedValueOnce(new Error('network down'))
    render(<CiSettingsModal open onOpenChange={() => {}} org={ORG} />)
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('network down')
    })
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(updateCi).not.toHaveBeenCalled()
  })

  it('does NOT fetch impact when retention is unchanged or increased', async () => {
    const user = userEvent.setup()
    render(<CiSettingsModal open onOpenChange={() => {}} org={ORG} />)
    await waitFor(() => expect(screen.getByLabelText(/Artifact retention/)).toBeInTheDocument())

    const retention = screen.getByLabelText(/Artifact retention/)
    await user.clear(retention)
    await user.type(retention, '60') // increase
    // Wait for debounce window, then assert impact wasn't fetched.
    await new Promise(r => setTimeout(r, 700))
    expect(getImpact).not.toHaveBeenCalled()
  })
})
