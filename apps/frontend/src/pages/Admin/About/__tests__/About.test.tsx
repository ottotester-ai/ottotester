/**
 * About page — /admin/about.
 *
 * Pins what the page promises: the version panel moved here under a
 * "Version" heading, a License section that names the license and links to
 * it without restating the terms, and a Support section with the support
 * address. The version panel has its own tests, so it is stubbed here.
 */
import { render, screen, within } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/components/settings/VersionInfo', () => ({
  VersionInfo: () => <div data-testid="version-info" />,
}))

import { AboutPage } from '../index'
import { DOCS_BASE_URL } from '@/help/HelpPanel'

function section(name: string) {
  const heading = screen.getByRole('heading', { level: 2, name })
  return heading.closest('section') as HTMLElement
}

describe('AboutPage', () => {
  it('shows the version panel under Version', () => {
    render(<AboutPage />)
    expect(screen.getByRole('heading', { level: 1, name: 'About' })).toBeInTheDocument()
    expect(within(section('Version')).getByTestId('version-info')).toBeInTheDocument()
  })

  it('names the license and links to it and to sales', () => {
    render(<AboutPage />)
    const license = section('License')
    expect(
      within(license).getByText('OttoTester is licensed under the Business Source License 1.1.'),
    ).toBeInTheDocument()
    const read = within(license).getByRole('link', { name: 'Read the license' })
    expect(read).toHaveAttribute('href', `${DOCS_BASE_URL}/license/`)
    expect(read).toHaveAttribute('target', '_blank')
    expect(within(license).getByRole('link', { name: 'Ask about a license' })).toHaveAttribute(
      'href',
      'mailto:sales@ottotester.ai',
    )
    expect(within(license).getByText(/in a file named/)).toBeInTheDocument()
  })

  it('does not restate the license terms', () => {
    // The terms live in LICENSE and on the docs page built from it. A copy
    // here could drift from them.
    render(<AboutPage />)
    expect(section('License').textContent).not.toMatch(/\$500,000|10 people|30-day/)
  })

  it('gives the support address', () => {
    render(<AboutPage />)
    const support = section('Support')
    expect(within(support).getByText(/Questions, or a problem with this copy\?/)).toBeInTheDocument()
    expect(within(support).getByRole('link', { name: 'support@ottotester.ai' })).toHaveAttribute(
      'href',
      'mailto:support@ottotester.ai',
    )
  })
})
