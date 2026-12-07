/**
 * SystemFixtureDetailPage — detail view.
 *
 * Asserts each section the issue spec calls out:
 *   - header carries the id, name, version
 *   - description renders
 *   - URL patterns and required fields show under their headings
 *   - lockoutSignals renders ONLY when populated
 *   - specTemplate renders as code (we mock MonacoCodePane so the
 *     pane appears as a plain element with the value as text — Monaco
 *     itself is lazy-loaded with a dynamic chunk; we don't need the
 *     real editor to validate that the page wires the spec into the
 *     pane)
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

vi.mock('@/lib/api', () => ({
  adminSystemFixturesAPI: { get: vi.fn() },
}))

// Stub the Monaco wrapper so the test environment doesn't have to
// import the real editor (which dynamic-imports a chunk + loads
// Monaco worker URLs in jsdom). The stub exposes the value as plain
// text so we can assert on its substring presence.
vi.mock('@/pages/Tests/components/MonacoCodePane', () => ({
  MonacoCodePane: ({ value, readOnly, language }: { value: string; readOnly?: boolean; language?: string }) => (
    <div
      data-testid="monaco-pane"
      data-readonly={readOnly ? 'true' : 'false'}
      data-language={language}
    >
      {value}
    </div>
  ),
}))

const { adminSystemFixturesAPI } = await import('@/lib/api')
const { SystemFixtureDetailPage } = await import('../Detail')
const getMock = adminSystemFixturesAPI.get as ReturnType<typeof vi.fn>

const SAMPLE = {
  id: 'loginGov',
  name: 'Login.gov',
  description: 'Login.gov OIDC IdP — multi-factor flow with TOTP.',
  urlPatterns: ['login.gov', 'identitysandbox.gov'],
  requiredFields: ['USERNAME', 'PASSWORD', 'TOTP_SECRET'],
  version: 3,
  lockoutSignals: {
    domPattern: 'too many attempts',
    statusCodes: [429],
  },
  specTemplate:
    "import { test } from '@playwright/test'\n" +
    "test('seed {{ROLE}} fixture', async ({ page }) => {\n" +
    "  await page.goto('https://login.gov')\n" +
    "})\n",
  createdAt: '2026-04-01T00:00:00Z',
  updatedAt: '2026-05-20T00:00:00Z',
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/admin/system-fixtures/:id" element={<SystemFixtureDetailPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  getMock.mockReset()
})

describe('SystemFixtureDetailPage', () => {
  it('renders the header (id, name, version), description, URL patterns and required fields', async () => {
    getMock.mockResolvedValueOnce(SAMPLE)
    renderAt('/admin/system-fixtures/loginGov')
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('loginGov')
    })
    expect(screen.getByText('Login.gov')).toBeInTheDocument()
    expect(screen.getByText('v3')).toBeInTheDocument()
    expect(screen.getByText(/multi-factor flow/i)).toBeInTheDocument()
    // URL pattern list items render in monospace; each pattern is its
    // own list entry, not a comma-joined string (unlike the table on
    // the list page).
    expect(screen.getByText('login.gov')).toBeInTheDocument()
    expect(screen.getByText('identitysandbox.gov')).toBeInTheDocument()
    // Required fields each render as their own pill.
    expect(screen.getByText('USERNAME')).toBeInTheDocument()
    expect(screen.getByText('PASSWORD')).toBeInTheDocument()
    expect(screen.getByText('TOTP_SECRET')).toBeInTheDocument()
  })

  it('passes the full spec template to the code viewer as read-only TypeScript', async () => {
    getMock.mockResolvedValueOnce(SAMPLE)
    renderAt('/admin/system-fixtures/loginGov')
    await waitFor(() => {
      expect(screen.getByTestId('monaco-pane')).toBeInTheDocument()
    })
    const pane = screen.getByTestId('monaco-pane')
    expect(pane).toHaveAttribute('data-readonly', 'true')
    expect(pane).toHaveAttribute('data-language', 'typescript')
    // The full spec text — including the {{ROLE}} placeholder — flows
    // through to the pane verbatim.
    expect(pane).toHaveTextContent("test('seed {{ROLE}} fixture'")
  })

  it('renders lockout signals when present (DOM pattern + status codes)', async () => {
    getMock.mockResolvedValueOnce(SAMPLE)
    renderAt('/admin/system-fixtures/loginGov')
    await waitFor(() => expect(screen.getByText('Lockout signals')).toBeInTheDocument())
    expect(screen.getByText('too many attempts')).toBeInTheDocument()
    expect(screen.getByText('429')).toBeInTheDocument()
  })

  it('omits the lockout-signals section when the fixture has no signals', async () => {
    getMock.mockResolvedValueOnce({
      ...SAMPLE,
      id: 'noopSmoke',
      name: 'Smoke check',
      lockoutSignals: undefined,
      urlPatterns: [],
      requiredFields: [],
    })
    renderAt('/admin/system-fixtures/noopSmoke')
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('noopSmoke'))
    expect(screen.queryByText('Lockout signals')).toBeNull()
  })

  it('copies the spec template with the shared copy icon, and says so', async () => {
    getMock.mockResolvedValueOnce(SAMPLE)
    renderAt('/admin/system-fixtures/loginGov')
    const user = userEvent.setup()
    // After userEvent's setup, which puts in its own clipboard.
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    await user.click(await screen.findByRole('button', { name: 'Copy spec template' }))
    expect(writeText).toHaveBeenCalledWith(SAMPLE.specTemplate)
    expect(await screen.findByRole('status')).toHaveTextContent('Copied')
  })

  it('says "Copy failed" when the clipboard refuses', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    getMock.mockResolvedValueOnce(SAMPLE)
    renderAt('/admin/system-fixtures/loginGov')
    const user = userEvent.setup()
    // After userEvent's setup, which puts in its own clipboard.
    const writeText = vi.fn().mockRejectedValue(new Error('denied'))
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    await user.click(await screen.findByRole('button', { name: 'Copy spec template' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Copy failed')
  })

  it('surfaces a load error through role=alert', async () => {
    getMock.mockRejectedValueOnce(new Error('forbidden'))
    renderAt('/admin/system-fixtures/loginGov')
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('forbidden')
    })
  })
})
