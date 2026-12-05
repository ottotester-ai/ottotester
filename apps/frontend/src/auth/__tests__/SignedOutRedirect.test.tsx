/**
 * Where a signed-out visitor lands: Create account on a new install with no
 * accounts yet, Sign in otherwise, and the page they were after carried as
 * the `returnTo` query parameter both screens read.
 */
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'

const NO_ACCOUNTS = { email: { enabled: false }, firstAccount: { becomesAdmin: true, supplierName: 'OpenAI' } }
const HAS_ACCOUNTS = { email: { enabled: false } }

const mockPublicSettingsGet = vi.fn()
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  publicSettingsAPI: { get: mockPublicSettingsGet },
}))

const { SignedOutRedirect } = await import('../SignedOutRedirect.js')
const { invalidatePublicSettings } = await import('@/hooks/usePublicSettings')

afterEach(() => {
  mockPublicSettingsGet.mockReset()
  invalidatePublicSettings()
})

function Landed() {
  const location = useLocation()
  return <p data-testid="landed">{location.pathname + location.search}</p>
}

/** Visit `entry` with no session, the way `IdentityGate` hands it over. */
function visit(entry: string) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/auth/login" element={<Landed />} />
        <Route path="/auth/signup" element={<Landed />} />
        <Route path="*" element={<SignedOutRedirect />} />
      </Routes>
    </MemoryRouter>,
  )
}

async function landedOn() {
  return (await screen.findByTestId('landed')).textContent
}

describe('SignedOutRedirect', () => {
  it('opens Create account on an install with no accounts', async () => {
    mockPublicSettingsGet.mockResolvedValue(NO_ACCOUNTS)
    visit('/')
    expect(await landedOn()).toBe('/auth/signup')
  })

  it('opens Sign in once the install has an account', async () => {
    mockPublicSettingsGet.mockResolvedValue(HAS_ACCOUNTS)
    visit('/')
    expect(await landedOn()).toBe('/auth/login')
  })

  it('opens Sign in when the server cannot be asked', async () => {
    mockPublicSettingsGet.mockRejectedValue(new Error('offline'))
    visit('/')
    expect(await landedOn()).toBe('/auth/login')
  })

  it('carries the page the visitor was after as returnTo, query string included', async () => {
    mockPublicSettingsGet.mockResolvedValue(HAS_ACCOUNTS)
    visit('/workspaces/w1?tab=runs')
    expect(await landedOn()).toBe('/auth/login?returnTo=%2Fworkspaces%2Fw1%3Ftab%3Druns')
  })

  it('carries returnTo to Create account too', async () => {
    mockPublicSettingsGet.mockResolvedValue(NO_ACCOUNTS)
    visit('/workspaces/w1')
    expect(await landedOn()).toBe('/auth/signup?returnTo=%2Fworkspaces%2Fw1')
  })

  it('asks again on every visit, so an account made since sends the next one to Sign in', async () => {
    mockPublicSettingsGet.mockResolvedValue(NO_ACCOUNTS)
    const first = visit('/')
    expect(await landedOn()).toBe('/auth/signup')
    first.unmount()

    // The first account is made, here or in another tab.
    mockPublicSettingsGet.mockResolvedValue(HAS_ACCOUNTS)
    visit('/')
    expect(await landedOn()).toBe('/auth/login')
    expect(mockPublicSettingsGet).toHaveBeenCalledTimes(2)
  })
})
