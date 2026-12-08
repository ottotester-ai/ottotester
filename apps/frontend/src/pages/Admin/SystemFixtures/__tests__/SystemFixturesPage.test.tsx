/**
 * SystemFixturesPage — list view.
 *
 * Asserts the list renders rows from the public catalog API with the
 * five columns the operator scans (id, name, version, URL patterns,
 * required fields), the empty state copy, and the load-error path.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect } from 'react'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'

vi.mock('@/lib/api', () => ({
  systemFixturesAPI: { list: vi.fn() },
}))

const { systemFixturesAPI } = await import('@/lib/api')
const { SystemFixturesPage } = await import('../index')
const listMock = systemFixturesAPI.list as ReturnType<typeof vi.fn>

// Matches the public `GET /api/system-fixtures` shape — this list
// view shares that endpoint with the variant credential picker
// (the trust-boundary reason for not introducing a separate admin
// list endpoint).
const SAMPLE = [
  {
    id: 'loginGov',
    name: 'Login.gov',
    description: 'Login.gov OIDC IdP',
    urlPatterns: ['login.gov', 'identitysandbox.gov'],
    requiredFields: ['USERNAME', 'PASSWORD', 'TOTP_SECRET'],
    version: 3,
  },
  {
    id: 'noopSmoke',
    name: 'Smoke check',
    description: 'Diagnostic no-op fixture',
    urlPatterns: [],
    requiredFields: [],
    version: 1,
  },
]

function renderPage() {
  return render(
    <MemoryRouter>
      <SystemFixturesPage />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  listMock.mockReset()
})

/** Steps back one entry in the history, as the browser's Back does. */
let goBack: () => void = () => {}

/** Records each move to a new page, so a test can count them. */
function LocationLog({ log }: { log: string[] }) {
  const location = useLocation()
  const navigate = useNavigate()
  goBack = () => navigate(-1)
  useEffect(() => {
    log.push(location.pathname)
  }, [location.key, location.pathname, log])
  return null
}

function renderWithLog(log: string[]) {
  return render(
    <MemoryRouter initialEntries={['/admin/system-fixtures']}>
      <LocationLog log={log} />
      <SystemFixturesPage />
    </MemoryRouter>,
  )
}

describe('SystemFixturesPage', () => {
  it('renders catalog rows returned by the API with id, name, version, URL patterns and required fields', async () => {
    listMock.mockResolvedValueOnce(SAMPLE)
    renderPage()
    await waitFor(() => {
      expect(screen.getByText('loginGov')).toBeInTheDocument()
    })
    expect(screen.getByText('Login.gov')).toBeInTheDocument()
    expect(screen.getByText('noopSmoke')).toBeInTheDocument()
    expect(screen.getByText('Smoke check')).toBeInTheDocument()
    // Version pill renders with "v" prefix; both entries should be present.
    expect(screen.getByText('v3')).toBeInTheDocument()
    expect(screen.getByText('v1')).toBeInTheDocument()
    // URL patterns shown as comma-joined.
    expect(screen.getByText('login.gov, identitysandbox.gov')).toBeInTheDocument()
    // Required fields rendered comma-joined as well.
    expect(screen.getByText('USERNAME, PASSWORD, TOTP_SECRET')).toBeInTheDocument()
  })

  it('renders an empty-state hint when the catalog has no entries', async () => {
    listMock.mockResolvedValueOnce([])
    renderPage()
    await waitFor(() => {
      // Copy mentions the seeder so an operator knows the next debugging step.
      expect(screen.getByText(/No system fixtures registered/i)).toBeInTheDocument()
    })
  })

  it('surfaces a load error through role=alert', async () => {
    listMock.mockRejectedValueOnce(new Error('boom'))
    renderPage()
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('boom')
    })
  })

  it('places a header row in the catalog table with the column labels the operator scans', async () => {
    listMock.mockResolvedValueOnce(SAMPLE)
    renderPage()
    await waitFor(() => expect(screen.getByText('loginGov')).toBeInTheDocument())
    expect(screen.getByRole('columnheader', { name: 'ID' })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'Name' })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'Version' })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'URL patterns' })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'Required fields' })).toBeInTheDocument()
  })

  it('makes each id a link to its fixture page', async () => {
    listMock.mockResolvedValueOnce(SAMPLE)
    renderPage()
    const link = await screen.findByRole('link', { name: 'View Login.gov fixture (id loginGov)' })
    expect(link).toHaveAttribute('href', '/admin/system-fixtures/loginGov')
    // The row is a grid row, not a link: the link is the id inside it.
    expect(link.closest('tr')).toHaveAttribute('role', 'row')
  })

  it('opens the fixture page once when the id link is pressed', async () => {
    listMock.mockResolvedValueOnce(SAMPLE)
    const log: string[] = []
    renderWithLog(log)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('link', { name: 'View Login.gov fixture (id loginGov)' }))
    expect(log).toEqual(['/admin/system-fixtures', '/admin/system-fixtures/loginGov'])
    // React draws two quick moves as one, so the log can't tell one from
    // two. One Back must land on the list: a second history entry from
    // the row's own click would leave it on the fixture.
    act(() => goBack())
    expect(log.at(-1)).toBe('/admin/system-fixtures')
  })

  it('opens the fixture page from the keyboard: Tab reaches the row, Enter opens it once', async () => {
    listMock.mockResolvedValueOnce(SAMPLE)
    const log: string[] = []
    renderWithLog(log)
    const user = userEvent.setup()
    const row = (await screen.findByText('Login.gov')).closest('tr')!
    expect(row).toHaveAttribute('role', 'row')
    // Other links (the page's header) come first in the tab order.
    for (let i = 0; i < 10 && document.activeElement !== row; i++) await user.tab()
    expect(row).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(log).toEqual(['/admin/system-fixtures', '/admin/system-fixtures/loginGov'])
    // One Back lands on the list, so Enter made one move, not two.
    act(() => goBack())
    expect(log.at(-1)).toBe('/admin/system-fixtures')
  })

  it('still opens the fixture page on a click elsewhere in the row', async () => {
    listMock.mockResolvedValueOnce(SAMPLE)
    const log: string[] = []
    renderWithLog(log)
    const user = userEvent.setup()
    await user.click(await screen.findByText('Login.gov'))
    expect(log).toEqual(['/admin/system-fixtures', '/admin/system-fixtures/loginGov'])
    act(() => goBack())
    expect(log.at(-1)).toBe('/admin/system-fixtures')
  })
})
