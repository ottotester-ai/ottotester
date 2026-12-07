/**
 * NewAppWizard — the two-step New App dialog. Pins the saving rules in
 * its header: nothing saved before a finish button, the app then the
 * variant, a retry that never makes a second app, Back gone once the
 * app is saved, and nothing changeable or closable while saving.
 *
 * Renders the real `VariantFormFields` (not a stub), so the variant the
 * dialog saves is checked whole, browser overrides included.
 */
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { selectButtons, selectedValue } from '@/__tests__/chooseOption'

const mockAppCreate = vi.fn()
const mockVariantCreate = vi.fn()
vi.mock('@/lib/api', () => ({
  applicationsAPI: { create: mockAppCreate },
  variantsAPI: { create: mockVariantCreate },
}))

const { NewAppWizard, VARIANT_NOT_SAVED_MESSAGE, APP_NOT_SAVED_MESSAGE } = await import('../NewAppWizard.js')

const onCreated = vi.fn()
const onOpenChangeSpy = vi.fn()

/** The page owns `open`; this stands in for it. */
function Harness() {
  const [open, setOpen] = useState(true)
  return (
    <NewAppWizard
      open={open}
      onOpenChange={(next) => { onOpenChangeSpy(next); setOpen(next) }}
      onCreated={onCreated}
    />
  )
}

beforeEach(() => {
  mockAppCreate.mockReset().mockResolvedValue({ id: 'app-1', name: 'Acme Shop' })
  // The server picks the id; the wizard must use the one it returns.
  mockVariantCreate.mockReset().mockResolvedValue({ id: 'server-variant-1' })
  onCreated.mockReset()
  onOpenChangeSpy.mockReset()
})

async function fillStep1(user: ReturnType<typeof userEvent.setup>, name = 'Acme Shop') {
  await user.type(screen.getByPlaceholderText('My App'), name)
  await user.type(screen.getByPlaceholderText('Brief description of the application'), 'Outdoor gear')
  await user.click(screen.getByRole('button', { name: /Next/ }))
}

async function fillStep2(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByPlaceholderText('Production'), 'Production')
  await user.type(screen.getByPlaceholderText('https://app.example.com'), 'https://shop.acme.com')
}

describe('NewAppWizard — steps', () => {
  it('opens on step 1 of 2 with Name and Description', () => {
    render(<Harness />)
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByText('New Application')).toBeTruthy()
    expect(screen.getByRole('list', { name: 'Step 1 of 2' })).toBeTruthy()
    expect(screen.getByPlaceholderText('My App')).toBeTruthy()
    expect(screen.getByPlaceholderText('Brief description of the application')).toBeTruthy()
  })

  it('keeps Next disabled until the app has a name', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    const next = screen.getByRole('button', { name: /Next/ })
    expect((next as HTMLButtonElement).disabled).toBe(true)
    await user.type(screen.getByPlaceholderText('My App'), 'A')
    expect((next as HTMLButtonElement).disabled).toBe(false)
  })

  it('shows the New Variant fields on step 2 and saves nothing on Next', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await fillStep1(user)
    expect(screen.getByRole('list', { name: 'Step 2 of 2' })).toBeTruthy()
    expect(screen.getByPlaceholderText('Production')).toBeTruthy()
    expect(screen.getByPlaceholderText('https://app.example.com')).toBeTruthy()
    expect(selectedValue(selectButtons()[0]!)).toBe('development')
    expect(screen.getByRole('button', { name: /Browser overrides/ })).toBeTruthy()
    expect(mockAppCreate).not.toHaveBeenCalled()
  })

  it('keeps what was typed on both steps across Back and Next', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await fillStep1(user)
    await fillStep2(user)
    await user.click(screen.getByRole('button', { name: /Back/ }))
    expect((screen.getByPlaceholderText('My App') as HTMLInputElement).value).toBe('Acme Shop')
    expect((screen.getByPlaceholderText('Brief description of the application') as HTMLTextAreaElement).value).toBe('Outdoor gear')
    await user.click(screen.getByRole('button', { name: /Next/ }))
    expect((screen.getByPlaceholderText('Production') as HTMLInputElement).value).toBe('Production')
    expect((screen.getByPlaceholderText('https://app.example.com') as HTMLInputElement).value).toBe('https://shop.acme.com')
  })

  it('keeps both finish buttons disabled until the variant has a name and a base URL', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await fillStep1(user)
    const scan = screen.getByRole('button', { name: /Create & Scan/ }) as HTMLButtonElement
    const noScan = screen.getByRole('button', { name: /Create without scanning/ }) as HTMLButtonElement
    expect(scan.disabled).toBe(true)
    expect(noScan.disabled).toBe(true)
    await user.type(screen.getByPlaceholderText('Production'), 'Production')
    expect(scan.disabled).toBe(true)
    await user.type(screen.getByPlaceholderText('https://app.example.com'), 'https://shop.acme.com')
    expect(scan.disabled).toBe(false)
    expect(noScan.disabled).toBe(false)
  })
})

describe('NewAppWizard — closing before a finish button', () => {
  it('creates nothing when Cancel is pressed on step 1', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.type(screen.getByPlaceholderText('My App'), 'Acme Shop')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(mockAppCreate).not.toHaveBeenCalled()
    expect(onCreated).not.toHaveBeenCalled()
  })

  it('creates nothing when the dialog is closed on step 2', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await fillStep1(user)
    await fillStep2(user)
    await user.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(mockAppCreate).not.toHaveBeenCalled()
    expect(mockVariantCreate).not.toHaveBeenCalled()
    expect(onCreated).not.toHaveBeenCalled()
  })
})

describe('NewAppWizard — finishing', () => {
  it('Create & Scan saves the app, then its variant, and hands both to the page with a scan', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await fillStep1(user)
    await fillStep2(user)
    // A browser override, so the saved variant is checked whole.
    const overrides = screen.getByRole('button', { name: /Browser overrides/ })
    expect(overrides).toHaveAttribute('aria-expanded', 'false')
    await user.click(overrides)
    expect(overrides).toHaveAttribute('aria-expanded', 'true')
    await user.type(screen.getByPlaceholderText('en-US'), 'en-GB')
    await user.click(screen.getByRole('button', { name: /Create & Scan/ }))

    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1))
    expect(mockAppCreate).toHaveBeenCalledWith({ name: 'Acme Shop', description: 'Outdoor gear', templates: [] })
    expect(mockAppCreate.mock.invocationCallOrder[0]).toBeLessThan(mockVariantCreate.mock.invocationCallOrder[0])
    const saved = mockVariantCreate.mock.calls[0][0]
    expect(saved).toMatchObject({
      applicationId: 'app-1',
      name: 'Production',
      baseUrl: 'https://shop.acme.com',
      status: 'development',
      browser: { locale: 'en-GB' },
    })
    expect(saved).not.toHaveProperty('_id')
    expect(onCreated).toHaveBeenCalledWith({ appId: 'app-1', variantId: 'server-variant-1', scan: true })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('Create without scanning saves the same and asks for no scan', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await fillStep1(user)
    await fillStep2(user)
    await user.click(screen.getByRole('button', { name: /Create without scanning/ }))
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1))
    expect(mockVariantCreate).toHaveBeenCalledTimes(1)
    expect(onCreated.mock.calls[0][0]).toMatchObject({ appId: 'app-1', scan: false })
  })

  it('locks the buttons and ignores closing while the saves run, then allows closing after a failure', async () => {
    const user = userEvent.setup()
    let failApp!: (err: Error) => void
    mockAppCreate.mockReturnValue(new Promise((_, reject) => { failApp = reject }))
    render(<Harness />)
    await fillStep1(user)
    await fillStep2(user)
    await user.click(screen.getByRole('button', { name: /Create & Scan/ }))

    expect((screen.getByRole('button', { name: /Create & Scan/ }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: /Create without scanning/ }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: /Back/ }) as HTMLButtonElement).disabled).toBe(true)
    // A second press while saving does not start a second save.
    fireEvent.click(screen.getByRole('button', { name: /Create & Scan/ }))
    expect(mockAppCreate).toHaveBeenCalledTimes(1)
    // The form and the close button are locked; Escape is ignored.
    expect((screen.getByRole('button', { name: /Browser overrides/ }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByPlaceholderText('Production') as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Close' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    // Escape is pressed with focus in the dialog, where it would close it.
    act(() => screen.getByRole('dialog').focus())
    await user.keyboard('{Escape}')
    expect(screen.getByRole('dialog')).toBeTruthy()

    failApp(new Error('offline'))
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toBe(APP_NOT_SAVED_MESSAGE)
    expect(mockVariantCreate).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(onCreated).not.toHaveBeenCalled()
  })
})

describe('NewAppWizard — when the variant is not saved', () => {
  it('stays on step 2, hides Back, and a retry adds the variant to the same app', async () => {
    const user = userEvent.setup()
    mockVariantCreate.mockRejectedValueOnce(new Error('bad url'))
    render(<Harness />)
    await fillStep1(user)
    await fillStep2(user)
    await user.click(screen.getByRole('button', { name: /Create & Scan/ }))

    expect((await screen.findByRole('alert')).textContent).toBe(VARIANT_NOT_SAVED_MESSAGE)
    expect(screen.queryByRole('button', { name: /Back/ })).toBeNull()
    expect(screen.getByText('Acme Shop saved')).toBeTruthy()
    expect(onCreated).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: /Create & Scan/ }))
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1))
    expect(mockAppCreate).toHaveBeenCalledTimes(1)
    expect(mockVariantCreate).toHaveBeenCalledTimes(2)
    expect(mockVariantCreate.mock.calls[1][0].applicationId).toBe('app-1')
    expect(onCreated.mock.calls[0][0]).toMatchObject({ appId: 'app-1', scan: true })
  })

  it('closing after the failure keeps the app and hands it to the page with no variant', async () => {
    const user = userEvent.setup()
    mockVariantCreate.mockRejectedValueOnce(new Error('bad url'))
    render(<Harness />)
    await fillStep1(user)
    await fillStep2(user)
    await user.click(screen.getByRole('button', { name: /Create & Scan/ }))
    await screen.findByRole('alert')

    await user.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(onCreated).toHaveBeenCalledWith({ appId: 'app-1', variantId: null, scan: false })
  })

  it('opens fresh after a close, with no app carried over', async () => {
    const user = userEvent.setup()
    mockVariantCreate.mockRejectedValueOnce(new Error('bad url'))
    function Reopen() {
      const [open, setOpen] = useState(true)
      return (
        <>
          <button onClick={() => setOpen(true)}>reopen</button>
          <NewAppWizard open={open} onOpenChange={setOpen} onCreated={onCreated} />
        </>
      )
    }
    render(<Reopen />)
    await fillStep1(user)
    await fillStep2(user)
    await user.click(screen.getByRole('button', { name: /Create & Scan/ }))
    await screen.findByRole('alert')
    await user.click(screen.getByRole('button', { name: 'Close' }))
    await user.click(screen.getByRole('button', { name: 'reopen' }))

    expect(screen.getByRole('list', { name: 'Step 1 of 2' })).toBeTruthy()
    expect((screen.getByPlaceholderText('My App') as HTMLInputElement).value).toBe('')
    await fillStep1(user, 'Second App')
    await fillStep2(user)
    await user.click(screen.getByRole('button', { name: /Create without scanning/ }))
    await waitFor(() => expect(mockAppCreate).toHaveBeenCalledTimes(2))
  })
})
