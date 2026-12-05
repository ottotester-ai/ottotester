/**
 * OperatorTokensPage — frontend wiring.
 *
 * The full mint / gate / confinement round-trip is covered by the
 * server-side `operatorTokens.integration.test.ts`; this pins the UI
 * wiring: the list fetches on mount, the create form posts the right
 * shape and surfaces the one-time key, the fixed scope statement (no
 * workspace picker) renders, and Revoke confirms before calling the API.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockList = vi.fn()
const mockCreate = vi.fn()
const mockRevoke = vi.fn()

vi.mock('@/lib/api', () => ({
  adminOperatorTokensAPI: {
    list: (...a: unknown[]) => mockList(...a),
    create: (...a: unknown[]) => mockCreate(...a),
    revoke: (...a: unknown[]) => mockRevoke(...a),
  },
}))
vi.mock('@/hooks/useUserTimezone', () => ({ useUserTimezone: () => 'UTC' }))

const { OperatorTokensPage } = await import('../OperatorTokens')
const { ConfirmProvider } = await import('@/hooks/useConfirm')

function renderPage() {
  return render(
    <MemoryRouter>
      <ConfirmProvider>
        <OperatorTokensPage />
      </ConfirmProvider>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  mockList.mockReset().mockResolvedValue([])
  mockCreate.mockReset()
  mockRevoke.mockReset().mockResolvedValue(undefined)
})

describe('OperatorTokensPage', () => {
  it('lists automation tokens on mount with the automation badge', async () => {
    mockList.mockResolvedValue([
      { id: 't1', name: 'nightly-runs', start: 'otto_op_ab', createdAt: '2026-06-19T00:00:00Z', expiresAt: '2026-07-19T00:00:00Z' },
    ])
    renderPage()
    expect(await screen.findByText('nightly-runs')).toBeInTheDocument()
    expect(screen.getByText('automation')).toBeInTheDocument()
  })

  it('generate flow shows the fixed scope statement and the one-time token', async () => {
    mockCreate.mockResolvedValue({ id: 't2', name: 'ci', key: 'otto_op_PLAINTEXT', createdAt: null, expiresAt: null })
    renderPage()
    await screen.findByText(/No automation tokens yet/i)

    fireEvent.click(screen.getByRole('button', { name: /create automation token/i }))
    // Fixed scope statement (no workspace picker).
    expect(screen.getByText(/Run tests from outside the app/i)).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'ci' } })
    fireEvent.click(screen.getByRole('button', { name: /^create token$/i }))

    // One-time reveal shows the plaintext (rendered into a readonly input).
    expect(await screen.findByDisplayValue('otto_op_PLAINTEXT')).toBeInTheDocument()
    expect(mockCreate).toHaveBeenCalledWith({ name: 'ci', expiresInDays: 30 })
  })

  it('revoke confirms before calling the API', async () => {
    mockList.mockResolvedValue([
      { id: 't1', name: 'nightly-runs', start: null, createdAt: null, expiresAt: null },
    ])
    renderPage()
    await screen.findByText('nightly-runs')

    fireEvent.click(screen.getByRole('button', { name: /^revoke$/i }))
    // The themed confirm dialog — its primary action is "Revoke token".
    const confirmBtn = await screen.findByRole('button', { name: /revoke token/i })
    fireEvent.click(confirmBtn)
    await waitFor(() => expect(mockRevoke).toHaveBeenCalledWith('t1'))
  })
})
