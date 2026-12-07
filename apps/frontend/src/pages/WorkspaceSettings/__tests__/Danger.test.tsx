/**
 * Workspace Settings → Danger: a delete that fails shows why in its
 * dialog. The page behind an open dialog is hidden from screen readers,
 * so an error shown there would never be read out.
 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

const softDelete = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, workspacesAPI: { softDelete } }
})
vi.mock('@/hooks/useCanI', () => ({ useCanIWorkspace: () => true }))
vi.mock('@/hooks/useIdentity', () => ({
  useIdentity: () => ({ state: { status: 'ready', identity: { recoveryWindowDays: 30 } } }),
}))

const { WorkspaceDanger } = await import('../Danger')

describe('WorkspaceDanger — a failed delete', () => {
  it('shows why the delete failed in its dialog', async () => {
    softDelete.mockRejectedValue(new Error('Only an owner can delete this workspace'))
    render(
      <MemoryRouter>
        <WorkspaceDanger workspace={{ _id: 'ws-1', name: 'QA' } as never} />
      </MemoryRouter>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Delete workspace' }))
    const dialog = screen.getByRole('dialog', { name: 'Delete workspace' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete workspace' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Only an owner can delete this workspace')
  })
})
