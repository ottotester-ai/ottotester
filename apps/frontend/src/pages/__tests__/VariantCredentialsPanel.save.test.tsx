/**
 * VariantCredentialsPanel — save is blocked when a bound sign-in helper
 * still needs a login detail.
 *
 * The credential editor already surfaced a soft "missing fields" warning;
 * this locks the harder guarantee the issue adds — a `mode='library'`
 * credential can't be SAVED while a field its fixture lists in
 * `requiredFields` is blank. Verified with the sign-in address
 * (`LOGIN_URL`), and — critically — proven metadata-driven by a DIFFERENT
 * (Okta-shaped) fixture that also requires it, so the rule is not
 * Login.gov-special-cased. Auto-mode and fixtures that don't require the
 * address keep it optional (unchanged).
 *
 * Renders the exported `CredentialsEditor` directly (the self-loading
 * wrapper's API round-trip isn't under test) with a mocked catalog.
 */
import type { ComponentProps } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { ConfirmProvider } from '@/hooks/useConfirm'
import { ToastProvider } from '@/hooks/useToast'
import { CredentialsEditor } from '../VariantCredentialsPanel.js'
import type { SystemFixtureSummary } from '@/lib/api'

type EditorCredentials = ComponentProps<typeof CredentialsEditor>['credentials']

const loginGov: SystemFixtureSummary = {
  id: 'loginGov', name: 'Login.gov', urlPatterns: [],
  requiredFields: ['USERNAME', 'PASSWORD', 'LOGIN_URL'], version: 3,
}
// A DIFFERENT fixture that ALSO requires the sign-in address — proves the
// rule is driven by the fixture's metadata, not a hard-coded provider.
const oktaWithUrl: SystemFixtureSummary = {
  id: 'oktaWithUrl', name: 'Okta', urlPatterns: [],
  requiredFields: ['USERNAME', 'PASSWORD', 'LOGIN_URL'], version: 1,
}
// A fixture that does NOT require the sign-in address.
const basicIdp: SystemFixtureSummary = {
  id: 'basicIdp', name: 'Basic IdP', urlPatterns: [],
  requiredFields: ['USERNAME', 'PASSWORD'], version: 1,
}

const listMock = vi.fn(async () => [loginGov, oktaWithUrl, basicIdp])

vi.mock('@/lib/api', () => ({
  systemFixturesAPI: { list: () => listMock() },
  testDataAPI: { get: vi.fn(), setCredentials: vi.fn() },
  variantsAPI: { clearAuthCandidate: vi.fn() },
}))

interface Cred {
  id: string
  roles: string[]
  label?: string
  steps: Array<Record<string, unknown>>
  loginFixtureBinding?: { mode: string; libraryId?: string; libraryVersion?: number }
}

function renderEditor(cred: Cred | Cred[], onChange = vi.fn()) {
  // The internal Credential type isn't exported; the test's structural
  // Cred is compatible, cast through the component's own prop type.
  const credentials = (Array.isArray(cred) ? cred : [cred]) as unknown as EditorCredentials
  render(
    <ConfirmProvider>
      <ToastProvider>
        <CredentialsEditor credentials={credentials} onChange={onChange} variantId="v1" />
      </ToastProvider>
    </ConfirmProvider>,
  )
  return onChange
}

function libraryCred(libraryId: string, step: Record<string, unknown>): Cred {
  return {
    id: 'cred-1', roles: ['grantee'], label: '',
    steps: [{ name: 'step-1', method: 'basic', ...step }],
    loginFixtureBinding: { mode: 'library', libraryId, libraryVersion: 1 },
  }
}

/** Expand the (single) credential card and wait for the catalog fetch. */
async function expandAndLoad(requiredLabel: RegExp) {
  fireEvent.click(screen.getByLabelText(/^Show sign-in details for /))
  await screen.findByText(requiredLabel)
}

/** Make the open card dirty without touching a required field (edits the
 * display name), so the Save button's state reflects the requirement, not
 * the pristine `!dirty` guard. */
function makeDirty() {
  fireEvent.change(screen.getByPlaceholderText('A friendly name shown on screen'), {
    target: { value: 'Grantee' },
  })
}

beforeEach(() => {
  cleanup()
  listMock.mockClear()
})

describe('CredentialsEditor — save blocked while the sign-in address is required and blank', () => {
  it('marks the sign-in address required and disables Save until it is filled', async () => {
    const onChange = renderEditor(libraryCred('loginGov', { username: 'u', password: 'p' }))
    await expandAndLoad(/Sign-in address \(required\)/)
    makeDirty()

    const save = screen.getByRole('button', { name: 'Save' })
    expect(save).toBeDisabled()

    // Fill the required sign-in address → Save unblocks.
    fireEvent.change(screen.getByPlaceholderText('https://app.example.com/sign-in'), {
      target: { value: 'https://app.example.com/sign-in' },
    })
    await waitFor(() => expect(save).toBeEnabled())

    fireEvent.click(save)
    expect(onChange).toHaveBeenCalledTimes(1)
    const saved = onChange.mock.calls[0][0][0]
    expect(saved.steps[0].loginUrl).toBe('https://app.example.com/sign-in')
  })

  it('blocks a DIFFERENT fixture that also requires the sign-in address (metadata-driven)', async () => {
    renderEditor(libraryCred('oktaWithUrl', { username: 'u', password: 'p' }))
    await expandAndLoad(/Sign-in address \(required\)/)
    makeDirty()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  })

  it('keeps the sign-in address optional when the fixture does not require it', async () => {
    const onChange = renderEditor(libraryCred('basicIdp', { username: 'u', password: 'p' }))
    await expandAndLoad(/Sign-in address \(optional\)/)
    makeDirty()
    // No required address → Save is available with the address left blank.
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('leaves the address optional for auto-mode credentials (no fixture chosen)', async () => {
    const auto: Cred = {
      id: 'cred-auto', roles: ['r'], label: '',
      steps: [{ name: 'step-1', method: 'basic', username: 'u' }],
      loginFixtureBinding: { mode: 'auto' },
    }
    renderEditor(auto)
    await expandAndLoad(/Sign-in address \(optional\)/)
    makeDirty()
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  })
})

// ── the sign-in address must be the APP's page, not the provider's ──

describe("CredentialsEditor — warns when the sign-in address is the provider's own site", () => {
  /** Same catalog, but with the provider's real host patterns so recognition
   * has something to match. The seeded catalog carries these; the fixtures
   * above blank them because those tests don't exercise host matching. */
  const providerCatalog = [{ ...loginGov, urlPatterns: ['login.gov', 'identitysandbox.gov'] }]

  function autoCredWithAddress(loginUrl: string): Cred {
    return {
      id: 'cred-1', roles: ['grantee'], label: '',
      steps: [{ name: 'step-1', method: 'basic', username: 'u', password: 'p', loginUrl }],
      loginFixtureBinding: { mode: 'auto' },
    }
  }

  const WARNING = /Login\.gov's own website/

  it('warns the moment the editor opens on an already-saved provider address', async () => {
    // The value that motivated this warning was saved long before anyone looked at
    // this field again — so the warning must come from the rendered value,
    // not from an edit.
    listMock.mockResolvedValueOnce(providerCatalog)
    renderEditor(autoCredWithAddress('https://idp.int.identitysandbox.gov/'))
    fireEvent.click(screen.getByLabelText(/^Show sign-in details for /))

    const warning = await screen.findByText(WARNING)
    // Teaches the round trip, not just "wrong".
    expect(warning.textContent).toMatch(/hands off to Login\.gov and returns/i)
  })

  it('clears the warning when the address is replaced with an app address', async () => {
    listMock.mockResolvedValueOnce(providerCatalog)
    renderEditor(autoCredWithAddress('https://idp.int.identitysandbox.gov/'))
    fireEvent.click(screen.getByLabelText(/^Show sign-in details for /))
    await screen.findByText(WARNING)

    fireEvent.change(screen.getByPlaceholderText('https://app.example.com/sign-in'), {
      target: { value: 'https://staging.simpler.grants.gov/api/auth/login' },
    })
    expect(screen.queryByText(WARNING)).toBeNull()
  })

  it('clears the warning when the address is emptied', async () => {
    listMock.mockResolvedValueOnce(providerCatalog)
    renderEditor(autoCredWithAddress('https://idp.int.identitysandbox.gov/'))
    fireEvent.click(screen.getByLabelText(/^Show sign-in details for /))
    await screen.findByText(WARNING)

    fireEvent.change(screen.getByPlaceholderText('https://app.example.com/sign-in'), {
      target: { value: '' },
    })
    expect(screen.queryByText(WARNING)).toBeNull()
  })

  it('does not warn on an ordinary app address', async () => {
    listMock.mockResolvedValueOnce(providerCatalog)
    renderEditor(autoCredWithAddress('https://staging.simpler.grants.gov/api/auth/login'))
    fireEvent.click(screen.getByLabelText(/^Show sign-in details for /))
    await screen.findByPlaceholderText('https://app.example.com/sign-in')
    expect(screen.queryByText(WARNING)).toBeNull()
  })
})

describe('CredentialsEditor — one credential, several roles', () => {
  const basic = (over: Partial<Cred> = {}): Cred => ({
    id: 'cred-1', roles: [], label: '',
    steps: [{ name: 'step-1', method: 'basic', username: 'qa@example.com', password: 'p' }],
    loginFixtureBinding: { mode: 'auto' },
    ...over,
  })
  const rolesBox = () => screen.getByPlaceholderText('e.g. admin, editor, reviewer') as HTMLInputElement

  it('shows each role as its own label in the card title', () => {
    renderEditor(basic({ roles: ['Workspace Admin', 'Workspace Member'] }))
    expect(screen.getByText('Workspace Admin')).toBeInTheDocument()
    expect(screen.getByText('Workspace Member')).toBeInTheDocument()
  })

  it('takes a list separated by commas or semicolons, and keeps the text as typed while editing', async () => {
    renderEditor(basic())
    fireEvent.click(screen.getByLabelText(/^Show sign-in details for /))
    fireEvent.change(rolesBox(), { target: { value: 'Workspace Admin; Workspace Member, ' } })
    // The trailing separator being typed is kept, not swallowed.
    expect(rolesBox().value).toBe('Workspace Admin; Workspace Member, ')
    // Each parsed role shows as a label, in the title and under the box.
    expect(screen.getAllByText('Workspace Member').length).toBeGreaterThanOrEqual(1)
  })

  it('saves the parsed roles, not the typed text', async () => {
    const onChange = renderEditor(basic())
    fireEvent.click(screen.getByLabelText(/^Show sign-in details for /))
    fireEvent.change(rolesBox(), { target: { value: ' Admin ; Member ;' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    const saved = onChange.mock.calls[0]![0][0]
    expect(saved.roles).toEqual(['Admin', 'Member'])
    expect(saved).not.toHaveProperty('rolesText')
  })

  it('explains how to name roles, and when to list more than one', () => {
    renderEditor(basic())
    fireEvent.click(screen.getByLabelText(/^Show sign-in details for /))
    expect(screen.getByRole('button', { name: 'How should I name roles?' })).toBeInTheDocument()
    expect(screen.getByText(/Separate roles with a comma or semicolon\. List more than one only when this account can act as each of them\./)).toBeInTheDocument()
  })

  it('refuses a role already on another credential, naming that credential', async () => {
    const onChange = renderEditor([
      basic({ id: 'cred-1' }),
      basic({ id: 'cred-2', roles: ['Workspace Member'], label: 'Member account' }),
    ])
    fireEvent.click(screen.getAllByLabelText(/^Show sign-in details for /)[0]!)
    fireEvent.change(rolesBox(), { target: { value: 'Workspace Admin; workspace member' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/\u201cworkspace member\u201d is already a role on the credential \u201cMember account\u201d/)).toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('copies every role with -copy added', () => {
    const onChange = renderEditor(basic({ roles: ['Workspace Admin', 'Workspace Member'] }))
    fireEvent.click(screen.getByTitle('Duplicate'))
    const copy = onChange.mock.calls[0]![0][1]
    expect(copy.roles).toEqual(['Workspace Admin-copy', 'Workspace Member-copy'])
  })

  it('offers help on demand and adds a second login step', () => {
    renderEditor(basic({
      roles: ['Workspace Admin', 'Workspace Member'],
      steps: [{ name: 'step-1', method: 'basic' }],
    }))
    fireEvent.click(screen.getByLabelText(/^Show sign-in details for /))
    expect(screen.getByText('Saved for this variant and available to all its tests.')).toBeInTheDocument()
    expect(screen.queryByText(/Apply only to this variant/)).toBeNull()
    expect(screen.queryByText('Login details')).toBeNull()
    expect(screen.queryByText(/The page on your own app where signing in starts/)).toBeNull()
    expect(screen.queryByText(/We don't see a way to sign in/)).toBeNull()
    expect(screen.getByText('No sign-in set up yet')).toHaveClass('rounded-full', 'bg-amber-100')

    for (const [name, guidance] of [
      ['Which sign-in address should I enter?', 'Enter the URL of the app under test where OttoTester should start signing in.'],
      ['When should I add another step?', 'Add another login step if signing in requires more than one page.'],
    ] as const) {
      const trigger = screen.getByRole('button', { name })
      expect(screen.queryByText(guidance)).toBeNull()
      fireEvent.mouseEnter(trigger)
      expect(screen.getByRole('tooltip')).toHaveTextContent(guidance)
      fireEvent.mouseLeave(trigger)
      expect(screen.queryByRole('tooltip')).toBeNull()
      fireEvent.focus(trigger)
      expect(screen.getByRole('tooltip')).toHaveTextContent(guidance)
      fireEvent.blur(trigger)
    }

    fireEvent.click(screen.getByRole('button', { name: 'Add another step' }))
    expect(screen.getByText('Step 2')).toBeInTheDocument()
  })
})

describe('CredentialsEditor — the card chevron shows and hides the sign-in details', () => {
  it('names the role, says whether it is open, and points at the section it controls', async () => {
    renderEditor(libraryCred('basicIdp', { loginUrl: '' }))
    const show = screen.getByRole('button', { name: 'Show sign-in details for grantee' })
    expect(show).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(show)
    await screen.findByText(/Sign-in address \(optional\)/)
    const hide = screen.getByRole('button', { name: 'Hide sign-in details for grantee' })
    expect(hide).toHaveAttribute('aria-expanded', 'true')
    const panelId = hide.getAttribute('aria-controls')
    expect(panelId).toBeTruthy()
    const panel = document.getElementById(panelId!)
    expect(panel).not.toBeNull()
    expect(panel).toContainElement(screen.getByText(/Sign-in address \(optional\)/))
  })
})
