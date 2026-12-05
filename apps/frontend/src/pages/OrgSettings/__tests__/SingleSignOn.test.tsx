/**
 * Org Settings → Single sign-on tab tests.
 *
 * The connection list is mocked in the shape the sign-on plugin really
 * answers with, `{ data: { providers: [...] } }`. The page once read
 * `data` as the list itself and showed a load error on every visit.
 *
 * Coverage:
 *   - No connection: the setup form shows, with no error.
 *   - A connection for this organization: it is shown, even when a
 *     connection for another organization comes first in the list.
 *   - A refused list: the load error shows.
 */
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { OrgSsoSettings, OrgWithRole } from '@/lib/api'

const ssoState = vi.hoisted(() => ({ providers: vi.fn(), requestDomainVerification: vi.fn() }))
vi.mock('@/auth/authClient', () => ({
  authClient: {
    sso: { providers: ssoState.providers, requestDomainVerification: ssoState.requestDomainVerification },
  },
}))

const apiState = vi.hoisted(() => ({ getSsoSettings: vi.fn() }))
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    orgsAPI: { ...actual.orgsAPI, getSsoSettings: apiState.getSsoSettings },
  }
})

vi.mock('@/hooks/useCanI', () => ({ useCanI: () => true }))

const { OrgSingleSignOn } = await import('../SingleSignOn')

const ACME: OrgWithRole = {
  _id: 'org-acme',
  name: 'Acme Corp',
  slug: 'acme',
  role: 'owner',
  createdAt: '2026-01-01T00:00:00Z',
}

const SSO_SETTINGS: OrgSsoSettings = {
  orgId: 'org-acme',
  workspaces: [{ _id: 'ws-1', name: 'Main' }],
  defaultWorkspaceIds: [],
}

/** One connection as the plugin lists it. */
function provider(orgId: string, domain: string, domainVerified: boolean) {
  return {
    providerId: `org-${orgId}`,
    type: 'oidc',
    issuer: `https://login.${domain}`,
    domain,
    organizationId: orgId,
    domainVerified,
  }
}

const LOAD_ERROR = "We couldn't load your single sign-on settings."

/** The record the plugin checks for ACME's connection (id `org-org-acme`).
 * Written out, not built with the shared helper, so this test pins what
 * the screen shows; the server test pins that the plugin agrees. */
const RECORD_NAME = '_ottotester-sso-org-org-acme.acme.example'
const RECORD_LABEL = '_ottotester-sso-org-org-acme'
const VALUE = 'k3Q8vT2mZp9xLr5sWn1yHd7c'
const VALUE_ERROR = "We couldn't get the value for this record."

beforeEach(() => {
  ssoState.providers.mockReset()
  ssoState.requestDomainVerification.mockReset()
  ssoState.requestDomainVerification.mockResolvedValue({ data: { domainVerificationToken: VALUE }, error: null })
  apiState.getSsoSettings.mockReset()
  apiState.getSsoSettings.mockResolvedValue(SSO_SETTINGS)
})

describe('OrgSingleSignOn', () => {
  it('shows the setup form and no error when nothing is connected', async () => {
    ssoState.providers.mockResolvedValue({ data: { providers: [] }, error: null })
    render(<OrgSingleSignOn org={ACME} />)

    expect(await screen.findByText('Your company sign-in')).toBeInTheDocument()
    expect(screen.getByLabelText('Company email domain')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText(LOAD_ERROR)).not.toBeInTheDocument()
  })

  it("shows this organization's connection, not another organization's listed before it", async () => {
    ssoState.providers.mockResolvedValue({
      data: {
        providers: [
          provider('org-other', 'other.example', false),
          provider('org-acme', 'acme.example', true),
        ],
      },
      error: null,
    })
    render(<OrgSingleSignOn org={ACME} />)

    expect(await screen.findByText('Connected · acme.example')).toBeInTheDocument()
    expect(screen.getByText('● Working')).toHaveClass('rounded-full', 'bg-green-100')
    expect(screen.queryByText(/other\.example/)).not.toBeInTheDocument()
    expect(screen.queryByText('Your company sign-in')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows the unconfirmed-domain step for a connection whose domain is not proven yet', async () => {
    ssoState.providers.mockResolvedValue({
      data: { providers: [provider('org-acme', 'acme.example', false)] },
      error: null,
    })
    render(<OrgSingleSignOn org={ACME} />)

    expect(await screen.findByText('Prove you own acme.example')).toBeInTheDocument()
    // Amber: someone needs to add the record.
    expect(screen.getByText('Not confirmed yet')).toHaveClass('rounded-full', 'bg-amber-100')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows only the load error when the list is refused, not the setup form', async () => {
    ssoState.providers.mockResolvedValue({ data: null, error: { status: 500, statusText: 'Internal Server Error' } })
    render(<OrgSingleSignOn org={ACME} />)

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(LOAD_ERROR))
    expect(screen.queryByText('Your company sign-in')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Company email domain')).not.toBeInTheDocument()
    expect(screen.queryByText('What new people can see')).not.toBeInTheDocument()
  })

  it("shows the refusal's own message when it is plain words", async () => {
    const message = "Your organization's plan doesn't include single sign-on."
    ssoState.providers.mockResolvedValue({ data: null, error: { status: 403, statusText: 'Forbidden', message } })
    render(<OrgSingleSignOn org={ACME} />)

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(message))
    expect(screen.queryByText('Your company sign-in')).not.toBeInTheDocument()
  })

  it('shows only the load error when the settings read fails', async () => {
    ssoState.providers.mockResolvedValue({ data: { providers: [] }, error: null })
    apiState.getSsoSettings.mockRejectedValue(new Error('Failed to read single sign-on settings'))
    render(<OrgSingleSignOn org={ACME} />)

    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
    expect(screen.queryByText('Your company sign-in')).not.toBeInTheDocument()
  })
})

describe('OrgSingleSignOn — the record that proves the domain', () => {
  function unconfirmed() {
    ssoState.providers.mockResolvedValue({
      data: { providers: [provider('org-acme', 'acme.example', false)] },
      error: null,
    })
  }
  const checkNow = () => screen.getByRole('button', { name: 'Check now' })

  it('shows the record name the plugin checks, and the value it handed out', async () => {
    unconfirmed()
    render(<OrgSingleSignOn org={ACME} />)

    expect(await screen.findByText(VALUE)).toBeInTheDocument()
    expect(screen.getByText(RECORD_NAME)).toBeInTheDocument()
    expect(ssoState.requestDomainVerification).toHaveBeenCalledWith({ providerId: 'org-org-acme' })
    expect(checkNow()).toBeEnabled()
    expect(screen.queryByText('Reload to see the value')).not.toBeInTheDocument()
  })

  it('names the short form for DNS providers that add the domain themselves', async () => {
    unconfirmed()
    render(<OrgSingleSignOn org={ACME} />)

    expect(await screen.findByText(RECORD_LABEL)).toBeInTheDocument()
    expect(screen.getByText(/Some DNS providers add the domain for you/)).toBeInTheDocument()
  })

  it('says the value is on its way, with Check now off, while it loads', async () => {
    unconfirmed()
    ssoState.requestDomainVerification.mockReturnValue(new Promise(() => {}))
    render(<OrgSingleSignOn org={ACME} />)

    expect(await screen.findByText('Getting the value…')).toBeInTheDocument()
    expect(checkNow()).toBeDisabled()
  })

  it.each([
    ['refused', () => ssoState.requestDomainVerification.mockResolvedValue({ data: null, error: { status: 403, statusText: 'Forbidden' } })],
    ['unreachable', () => ssoState.requestDomainVerification.mockRejectedValue(new TypeError('Failed to fetch'))],
  ])('says so, offers Try again and keeps Check now off when the value request is %s', async (_how, fail) => {
    unconfirmed()
    fail()
    render(<OrgSingleSignOn org={ACME} />)

    expect(await screen.findByText(VALUE_ERROR)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    expect(checkNow()).toBeDisabled()
  })

  it('shows the value and turns Check now on once Try again succeeds', async () => {
    unconfirmed()
    ssoState.requestDomainVerification
      .mockResolvedValueOnce({ data: null, error: { status: 500, statusText: 'Internal Server Error' } })
      .mockResolvedValueOnce({ data: { domainVerificationToken: VALUE }, error: null })
    render(<OrgSingleSignOn org={ACME} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))

    expect(await screen.findByText(VALUE)).toBeInTheDocument()
    expect(screen.queryByText(VALUE_ERROR)).not.toBeInTheDocument()
    expect(checkNow()).toBeEnabled()
    expect(ssoState.requestDomainVerification).toHaveBeenCalledTimes(2)
  })

  it('shows the fresh value the plugin hands out when the page is opened again after the old one expired', async () => {
    unconfirmed()
    render(<OrgSingleSignOn org={ACME} />)
    expect(await screen.findByText(VALUE)).toBeInTheDocument()
    cleanup()

    ssoState.requestDomainVerification.mockResolvedValue({ data: { domainVerificationToken: 'fresh-after-expiry-value' }, error: null })
    render(<OrgSingleSignOn org={ACME} />)

    expect(await screen.findByText('fresh-after-expiry-value')).toBeInTheDocument()
    expect(screen.queryByText(VALUE)).not.toBeInTheDocument()
  })

  it('asks for no value once the domain is confirmed', async () => {
    ssoState.providers.mockResolvedValue({
      data: { providers: [provider('org-acme', 'acme.example', true)] },
      error: null,
    })
    render(<OrgSingleSignOn org={ACME} />)

    expect(await screen.findByText('Connected · acme.example')).toBeInTheDocument()
    expect(ssoState.requestDomainVerification).not.toHaveBeenCalled()
  })
})
