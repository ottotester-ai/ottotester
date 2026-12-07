/**
 * CredentialsEditor — "Add credential" opens an unsaved card. Nothing is
 * saved until Save, or until the card is collapsed after something was
 * typed into it (the same rule every card follows). Cancel or the bin
 * drops it, and switching variants drops it too.
 *
 * Before, Add saved an empty "no role" login straight away, and Cancel
 * did not remove it.
 *
 * "Saved" here means `onChange` was called: the panel that owns the
 * editor writes every `onChange` to the server.
 */
import { StrictMode, useState, type ComponentProps } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { ConfirmProvider } from '@/hooks/useConfirm'
import { ToastProvider } from '@/hooks/useToast'
import { CredentialsEditor } from '../VariantCredentialsPanel.js'

type EditorProps = ComponentProps<typeof CredentialsEditor>
type EditorCredentials = EditorProps['credentials']

vi.mock('@/lib/api', () => ({
  systemFixturesAPI: { list: vi.fn(async () => []) },
  testDataAPI: { get: vi.fn(), setCredentials: vi.fn() },
  variantsAPI: { clearAuthCandidate: vi.fn() },
}))

const SAVED = [
  {
    id: 'cred-admin',
    roles: ['admin'],
    label: '',
    steps: [{ name: 'step-1', method: 'basic', username: 'admin@example.com', password: 'p' }],
    loginFixtureBinding: { mode: 'auto' },
  },
] as unknown as EditorCredentials

function editor(props: Partial<EditorProps> & { onChange: EditorProps['onChange'] }) {
  return (
    <ConfirmProvider>
      <ToastProvider>
        <CredentialsEditor credentials={SAVED} variantId="v1" {...props} />
      </ToastProvider>
    </ConfirmProvider>
  )
}

/** The cards on screen, by their show/hide chevrons. */
function cardCount(): number {
  return screen.queryAllByRole('button', { name: /^(Show|Hide) sign-in details for / }).length
}

function addCredential() {
  fireEvent.click(screen.getByRole('button', { name: /Add credential/ }))
}

beforeEach(() => {
  cleanup()
})

describe('CredentialsEditor — Add credential', () => {
  it('saves nothing on Add, and Cancel before typing removes the new card', () => {
    const onChange = vi.fn()
    render(editor({ onChange }))
    expect(cardCount()).toBe(1)

    addCredential()
    expect(cardCount()).toBe(2)
    expect(screen.getByText('no role')).toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalled()

    const cancel = screen.getByRole('button', { name: 'Cancel' })
    expect(cancel).toBeEnabled()
    fireEvent.click(cancel)

    expect(cardCount()).toBe(1)
    expect(screen.queryByText('no role')).not.toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('saves what was typed when Save is selected, after the saved logins', async () => {
    const onChange = vi.fn()
    render(editor({ onChange }))
    addCredential()

    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.change(screen.getByPlaceholderText('e.g. admin, editor, reviewer'), {
      target: { value: 'reviewer' },
    })
    fireEvent.change(screen.getByPlaceholderText('e.g. jane@example.gov'), {
      target: { value: 'rita@example.com' },
    })
    const save = screen.getByRole('button', { name: 'Save' })
    await waitFor(() => expect(save).toBeEnabled())
    fireEvent.click(save)

    expect(onChange).toHaveBeenCalledTimes(1)
    const saved = onChange.mock.calls[0][0] as EditorCredentials
    expect(saved).toHaveLength(2)
    expect(saved[0].id).toBe('cred-admin')
    expect(saved[1].roles).toEqual(['reviewer'])
    expect(saved[1].steps[0].username).toBe('rita@example.com')
    expect(saved[1]).not.toHaveProperty('rolesText')
  })

  it('collapsing an untouched new card saves nothing, and a reload no longer shows it', () => {
    const onChange = vi.fn()
    const { unmount } = render(editor({ onChange }))
    addCredential()

    // The new card is the second one, and open.
    fireEvent.click(screen.getByRole('button', { name: /^Hide sign-in details for / }))
    expect(onChange).not.toHaveBeenCalled()
    expect(cardCount()).toBe(2)
    expect(screen.getByText('· unsaved')).toBeInTheDocument()

    // A reload mounts the editor again from what was saved.
    unmount()
    render(editor({ onChange }))
    expect(cardCount()).toBe(1)
    expect(screen.queryByText('no role')).not.toBeInTheDocument()
  })

  it('collapsing a new card after typing saves it, like any card', () => {
    const onChange = vi.fn()
    render(editor({ onChange }))
    addCredential()
    fireEvent.change(screen.getByPlaceholderText('e.g. admin, editor, reviewer'), {
      target: { value: 'reviewer' },
    })

    fireEvent.click(screen.getByRole('button', { name: /^Hide sign-in details for / }))

    expect(onChange).toHaveBeenCalledTimes(1)
    const saved = onChange.mock.calls[0][0] as EditorCredentials
    expect(saved.map(c => c.roles)).toEqual([['admin'], ['reviewer']])
  })

  it('collapsing a typed new card saves once under StrictMode, which runs state updaters twice', () => {
    const onChange = vi.fn()
    render(<StrictMode>{editor({ onChange })}</StrictMode>)
    addCredential()
    fireEvent.change(screen.getByPlaceholderText('e.g. admin, editor, reviewer'), {
      target: { value: 'reviewer' },
    })

    fireEvent.click(screen.getByRole('button', { name: /^Hide sign-in details for / }))

    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('a saved new card stays on screen, no longer unsaved, once the saved list comes back', async () => {
    // Stands in for the panel: keeps the saved list and hands it back.
    function Owner() {
      const [credentials, setCredentials] = useState<EditorCredentials>(SAVED)
      return editor({ onChange: (next) => setCredentials(next), credentials })
    }
    render(<Owner />)
    addCredential()
    fireEvent.change(screen.getByPlaceholderText('e.g. admin, editor, reviewer'), {
      target: { value: 'reviewer' },
    })
    const save = screen.getByRole('button', { name: 'Save' })
    await waitFor(() => expect(save).toBeEnabled())
    fireEvent.click(save)

    expect(cardCount()).toBe(2)
    expect(screen.getAllByText('reviewer').length).toBeGreaterThan(0)
    expect(screen.queryByText('· unsaved')).not.toBeInTheDocument()
    expect(screen.queryByText('no role')).not.toBeInTheDocument()
  })

  it('the bin removes an unsaved new card without asking', () => {
    const onChange = vi.fn()
    render(editor({ onChange }))
    addCredential()

    const bins = screen.getAllByTitle('Delete')
    fireEvent.click(bins[bins.length - 1])

    expect(cardCount()).toBe(1)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('drops an unsaved new card when the variant changes, so it is never saved to the next variant', () => {
    const onChange = vi.fn()
    const { rerender } = render(editor({ onChange }))
    addCredential()
    fireEvent.change(screen.getByPlaceholderText('e.g. admin, editor, reviewer'), {
      target: { value: 'reviewer' },
    })
    expect(cardCount()).toBe(2)

    rerender(editor({ onChange, variantId: 'v2', credentials: [] as unknown as EditorCredentials }))

    expect(cardCount()).toBe(0)
    expect(screen.queryByDisplayValue('reviewer')).not.toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalled()
  })
})
