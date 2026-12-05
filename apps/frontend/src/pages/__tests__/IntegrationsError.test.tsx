/**
 * /integrations-error — workspace-less fallback landing.
 *
 * Verifies the code → headline mapping plus the "Go to your workspace"
 * CTA renders for every status the backend emits.
 */
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { describe, it, expect } from 'vitest'

import { IntegrationsError } from '@/pages/IntegrationsError'

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/integrations-error" element={<IntegrationsError />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('IntegrationsError', () => {
  // Headlines are asserted via `getByRole('heading')` so they're
  // unambiguous against the detail paragraph (which often paraphrases
  // the same words). Detail copy is asserted separately via plain
  // text where it's distinct enough not to collide.
  it('renders the not-configured headline + detail on ?code=error-not-configured', () => {
    renderAt('/integrations-error?code=error-not-configured')
    expect(
      screen.getByRole('heading', { name: /Integration not configured on this server/i }),
    ).toBeInTheDocument()
    expect(
      screen.getByText(/The integration isn't set up on this installation/i),
    ).toBeInTheDocument()
  })

  it('renders the expired-state headline on ?code=error-expired-state', () => {
    renderAt('/integrations-error?code=error-expired-state')
    expect(
      screen.getByRole('heading', { name: /Install link expired/i }),
    ).toBeInTheDocument()
  })

  it('renders the user-mismatch headline on ?code=error-user-mismatch', () => {
    renderAt('/integrations-error?code=error-user-mismatch')
    expect(
      screen.getByRole('heading', { name: /Wrong account for this install/i }),
    ).toBeInTheDocument()
  })

  it('renders the missing-permission headline on ?code=error-missing-permission', () => {
    renderAt('/integrations-error?code=error-missing-permission')
    expect(
      screen.getByRole('heading', { name: /You no longer have permission/i }),
    ).toBeInTheDocument()
  })

  it('renders the unknown headline on ?code=error-unknown', () => {
    renderAt('/integrations-error?code=error-unknown')
    expect(
      screen.getByRole('heading', { name: /Something went wrong/i }),
    ).toBeInTheDocument()
  })

  it('falls back to a generic headline on an unknown code', () => {
    renderAt('/integrations-error?code=error-future-thing')
    expect(
      screen.getByRole('heading', { name: /Couldn't complete the integration/i }),
    ).toBeInTheDocument()
  })

  it('falls back to a generic headline when no code is given', () => {
    renderAt('/integrations-error')
    expect(
      screen.getByRole('heading', { name: /Couldn't complete the integration/i }),
    ).toBeInTheDocument()
  })

  it('renders the "Go to your workspace" CTA pointing at /account', () => {
    renderAt('/integrations-error?code=error-unknown')
    const link = screen.getByRole('link', { name: /go to your workspace/i })
    expect(link).toHaveAttribute('href', '/account')
  })
})
