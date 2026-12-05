/**
 * OAuthError screen — render coverage for the friendly /auth/error
 * page. Pin:
 *   - Known error codes get their friendly headline/copy
 *   - Unknown codes fall through to the generic message (page never
 *     regresses to "unknown error")
 *   - The technical-details disclosure carries the raw code +
 *     description verbatim for support context
 *   - The "Back to sign in" affordance points at /auth/login
 *
 * MemoryRouter seeds the URL with the query params better-auth
 * appends when it redirects on failure; useSearchParams reads them.
 */
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { describe, expect, it } from 'vitest'

const { OAuthError } = await import('../OAuthError.js')

function renderAt(search: string) {
  return render(
    <MemoryRouter initialEntries={[`/auth/error${search}`]}>
      <Routes>
        <Route path="/auth/error" element={<OAuthError />} />
        <Route path="/auth/login" element={<div>login page</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('OAuthError', () => {
  it('renders the friendly headline for consent_required (most common — user declined consent)', () => {
    renderAt('?error=consent_required&error_description=AADSTS65004%3A+User+declined+to+consent')
    expect(screen.getByRole('heading', { name: /Consent required/i })).toBeInTheDocument()
    expect(screen.getByText(/declined to grant the permissions/i)).toBeInTheDocument()
  })

  it('renders the friendly headline for access_denied (user canceled consent screen)', () => {
    renderAt('?error=access_denied')
    expect(screen.getByRole('heading', { name: /Sign-in canceled/i })).toBeInTheDocument()
    expect(screen.getByText(/closed the consent screen/i)).toBeInTheDocument()
  })

  it('renders the misconfiguration copy for redirect_uri_mismatch (operator-fixable)', () => {
    renderAt('?error=redirect_uri_mismatch&error_description=AADSTS50011')
    expect(screen.getByRole('heading', { name: /misconfigured/i })).toBeInTheDocument()
    expect(screen.getByText(/setup problem with this installation/i)).toBeInTheDocument()
  })

  it('falls through to the generic message for an unknown error code (never says "unknown error")', () => {
    renderAt('?error=something_new_microsoft_invented')
    expect(screen.getByRole('heading', { name: /Sign-in didn't complete/i })).toBeInTheDocument()
    expect(screen.getByText(/Something went wrong on the way back/i)).toBeInTheDocument()
  })

  it('renders the generic message when the URL carries no error params at all', () => {
    renderAt('')
    expect(screen.getByRole('heading', { name: /Sign-in didn't complete/i })).toBeInTheDocument()
  })

  it('exposes the raw code + description inside a Technical details disclosure for support', async () => {
    renderAt('?error=consent_required&error_description=AADSTS65004%3A+User+declined+to+consent')
    // The disclosure is collapsed by default — the trigger is the
    // <summary> element labeled "Technical details (for support)".
    const trigger = screen.getByText(/Technical details/i)
    expect(trigger).toBeInTheDocument()
    // Open the disclosure to expose the inner content. <details> is
    // a native HTML element; user-event clicks toggle it.
    await userEvent.click(trigger)
    // Code: line surfaces the machine-readable code verbatim.
    expect(screen.getByText('consent_required')).toBeInTheDocument()
    // Description carries the AADSTS trace-bearing string.
    expect(screen.getByText(/AADSTS65004/i)).toBeInTheDocument()
  })

  it('omits the Technical details disclosure when neither code nor description is in the URL', () => {
    // No params → nothing useful to put behind the disclosure; we
    // skip the affordance entirely rather than show an empty
    // expandable card.
    renderAt('')
    expect(screen.queryByText(/Technical details/i)).toBeNull()
  })

  it('renders a "Back to sign in" link/button targeting /auth/login', () => {
    renderAt('?error=consent_required')
    const back = screen.getByRole('link', { name: /Back to sign in/i })
    expect(back).toHaveAttribute('href', '/auth/login')
  })
})
