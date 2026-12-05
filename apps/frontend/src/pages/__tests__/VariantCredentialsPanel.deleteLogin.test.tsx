/**
 * VariantCredentialsPanel — the warning before deleting a saved login that
 * tests still sign in with.
 *
 * Renders the self-loading wrapper, so the whole path is covered: the use
 * count read with the logins, the dialog's text and button, and the save
 * that tells the server the person confirmed it. With nothing using the
 * login the dialog must stay exactly as it was.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { ConfirmProvider } from '@/hooks/useConfirm'
import { ToastProvider } from '@/hooks/useToast'
import { VariantCredentialsPanel, describeLoginUse } from '../VariantCredentialsPanel.js'

const api = vi.hoisted(() => {
  class LoginInUseError extends Error {}
  return {
    LoginInUseError,
    get: vi.fn(),
    setCredentials: vi.fn(async () => {}),
  }
})

vi.mock('@/lib/api', () => ({
  systemFixturesAPI: { list: async () => [] },
  testDataAPI: { get: api.get, setCredentials: api.setCredentials },
  variantsAPI: { clearAuthCandidate: vi.fn() },
  LoginInUseError: api.LoginInUseError,
}))

/** The variant on screen; a test switches it and re-renders. */
const ctx = vi.hoisted(() => ({ variantId: 'v1' }))
vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({ selectedVariantId: ctx.variantId, selectedVariant: { name: ctx.variantId, baseUrl: 'https://dev.example.com' } }),
}))

const step = { name: 'step-1', method: 'basic', username: 'admin@example.com' }
const admin = { id: 'cred-admin', role: 'Workspace Admin', key: 'Wrokspace Admin', steps: [step], usedBy: { tests: 6, signInSteps: 1 } }
const member = { id: 'cred-member', role: 'Member', key: 'Member', steps: [step], usedBy: { tests: 0, signInSteps: 0 } }
const other = { id: 'cred-other', role: 'Reviewer', key: 'Reviewer', steps: [step], usedBy: { tests: 0, signInSteps: 0 } }

const panel = () => (
  <ConfirmProvider>
    <ToastProvider>
      <VariantCredentialsPanel />
    </ToastProvider>
  </ConfirmProvider>
)

async function renderPanel() {
  const view = render(panel())
  await screen.findByText('Workspace Admin')
  return view
}

/** Press the bin on the row for `role` and return the dialog it opens. */
async function pressDelete(role: string) {
  const row = screen.getByText(role).closest('.border.rounded-lg') as HTMLElement
  fireEvent.click(within(row).getByTitle('Delete'))
  return screen.findByRole('dialog')
}

beforeEach(() => {
  cleanup()
  ctx.variantId = 'v1'
  api.get.mockReset()
  api.get.mockImplementation(async (variantId: string) => ({ credentials: variantId === 'v2' ? [other] : [admin, member] }))
  api.setCredentials.mockClear()
})

describe('deleting a saved login that tests still use', () => {
  it('says how many use it and what to add back, with Delete anyway', async () => {
    await renderPanel()
    const dialog = await pressDelete('Workspace Admin')
    expect(within(dialog).getByText('Delete credential "Workspace Admin"?')).toBeTruthy()
    expect(within(dialog).getByText(
      '6 tests and 1 sign-in step sign in with this login. Once it\'s deleted, they can\'t sign in until you add a login with the role "Wrokspace Admin" again, the name they were set up with. To use a different account, change this login\'s username and password instead.',
    )).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: 'Delete' })).toBeNull()
    expect(within(dialog).getByRole('button', { name: 'Delete anyway' })).toBeTruthy()
  })

  it('saves nothing on Cancel', async () => {
    await renderPanel()
    const dialog = await pressDelete('Workspace Admin')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.setCredentials).not.toHaveBeenCalled()
    expect(screen.getByText('Workspace Admin')).toBeTruthy()
  })

  it('tells the server the person confirmed it on Delete anyway', async () => {
    await renderPanel()
    const dialog = await pressDelete('Workspace Admin')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete anyway' }))
    await waitFor(() => expect(api.setCredentials).toHaveBeenCalledTimes(1))
    const [variantId, saved, confirmed] = api.setCredentials.mock.calls[0] as unknown as [string, Array<{ id: string }>, string[]]
    expect(variantId).toBe('v1')
    expect(saved.map(c => c.id)).toEqual(['cred-member'])
    expect(confirmed).toEqual(['cred-admin'])
  })

  it('reloads the list when the server refuses a delete nobody was warned about', async () => {
    api.setCredentials.mockRejectedValueOnce(new api.LoginInUseError('1 test still signs in with "Member", so nothing was saved.'))
    await renderPanel()
    const dialog = await pressDelete('Member')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('Member')).toBeTruthy()
  })
})

describe('switching variants while a save or read is still out', () => {
  it("keeps a delete refused after the switch from putting the old variant's logins on screen", async () => {
    let refuse!: (err: Error) => void
    api.setCredentials.mockImplementationOnce(() => new Promise<void>((_, reject) => { refuse = reject }))
    const view = await renderPanel()
    const dialog = await pressDelete('Member')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(api.setCredentials).toHaveBeenCalledTimes(1))

    ctx.variantId = 'v2'
    view.rerender(panel())
    await screen.findByText('Reviewer')

    refuse(new api.LoginInUseError('1 test still signs in with "Member", so nothing was saved.'))
    await new Promise(r => setTimeout(r, 20))
    expect(api.get.mock.calls.map(c => c[0])).toEqual(['v1', 'v2'])
    expect(screen.getByText('Reviewer')).toBeTruthy()
    expect(screen.queryByText('Workspace Admin')).toBeNull()
  })

  it('ignores a slow read for a variant no longer on screen', async () => {
    let finishV1!: (doc: unknown) => void
    api.get.mockImplementation((variantId: string) => variantId === 'v1'
      ? new Promise(resolve => { finishV1 = resolve })
      : Promise.resolve({ credentials: [other] }))
    const view = render(panel())
    ctx.variantId = 'v2'
    view.rerender(panel())
    await screen.findByText('Reviewer')

    finishV1({ credentials: [admin, member] })
    await new Promise(r => setTimeout(r, 20))
    expect(screen.getByText('Reviewer')).toBeTruthy()
    expect(screen.queryByText('Workspace Admin')).toBeNull()
  })
})

describe('deleting a saved login nothing uses', () => {
  it('shows the dialog as before, with Delete and no text, and sends no confirmation', async () => {
    await renderPanel()
    const dialog = await pressDelete('Member')
    expect(within(dialog).queryByText(/sign in with this login/)).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(api.setCredentials).toHaveBeenCalledTimes(1))
    expect((api.setCredentials.mock.calls[0] as unknown[])[2]).toEqual([])
  })
})

describe('describeLoginUse', () => {
  it('counts in the singular, and names the role when a login has no key yet', () => {
    expect(describeLoginUse({ roles: ['Admin'], usedBy: { tests: 1, signInSteps: 0 } }))
      .toMatch(/^1 test signs in with this login\. .*the role "Admin" again/)
    expect(describeLoginUse({ roles: ['Admin'], usedBy: { tests: 0, signInSteps: 2 } }))
      .toMatch(/^2 sign-in steps sign in with this login\./)
    expect(describeLoginUse({ roles: ['Admin'] })).toBeNull()
  })
})
