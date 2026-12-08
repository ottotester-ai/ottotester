/**
 * /admin/audit — audit-log reader page tests.
 *
 * Mock pattern mirrors `Pricing.test.tsx` — the API client is mocked
 * at module scope so no network harness is needed.
 *
 * Coverage:
 *   - Page renders the heading + filter bar (no Actor id input — only
 *     email is surfaced after the polish pass).
 *   - Initial fetch defaults to last-7-days window (sends a `since`).
 *   - Action / target-type Combobox populated from the catalog.
 *   - Result badge picks the right variant for success vs failure.
 *   - Org/workspace/app/variant columns render from the server
 *     `contexts` map (server-resolved chain).
 *   - Timestamp column header toggles sortDir (asc ↔ desc) and round-
 *     trips through the URL.
 *   - "N new events" badge appears when the poller returns a non-zero
 *     count, and clicking it triggers a fresh fetch from offset 0.
 *   - Filter input change reflects into the URL on the next render.
 *   - "Load more" calls the API with an incremented offset.
 *   - "Load more" is disabled when the last response was short.
 *   - Meta column expand/collapse toggles the JSON viewer.
 *   - Every action key in `AUDIT_ACTION_KEYS` matches a known
 *     resource.verb shape (drift guard with the server catalog).
 */
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter, useLocation } from 'react-router-dom'

/** Test-only helper that mirrors the current router location into a
 * data attribute so assertions can read the in-memory URL state
 * without needing `window.location`. */
function LocationProbe() {
  const loc = useLocation()
  return <div data-testid="location-probe" data-search={loc.search} />
}

const apiState = vi.hoisted(() => ({
  list: vi.fn(),
  countNew: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    adminAuditAPI: { list: apiState.list, countNew: apiState.countNew },
  }
})

const { AuditPage } = await import('../index')
const { AUDIT_ACTION_KEYS, AUDIT_TARGET_TYPE_KEYS } = await import('@/lib/auditCatalog')

function makeEvent(
  partial: Partial<import('@/lib/api').AuditEventRow> & { _id: string },
): import('@/lib/api').AuditEventRow {
  return {
    ts: '2026-05-15T10:00:00.000Z',
    actorUserId: 'u-actor',
    action: 'org.created',
    targetType: 'org',
    targetId: 'org-1',
    result: 'success',
    createdAt: '2026-05-15T10:00:00.000Z',
    updatedAt: '2026-05-15T10:00:00.000Z',
    ...partial,
  } as import('@/lib/api').AuditEventRow
}

beforeEach(() => {
  apiState.list.mockReset()
  apiState.list.mockResolvedValue({ events: [], actors: {}, contexts: {}, limit: 100, offset: 0 })
  apiState.countNew.mockReset()
  // Default the poller to "no new events" so tests that don't care
  // about the badge don't have to think about it.
  apiState.countNew.mockResolvedValue({ count: 0 })
})

function renderAt(path = '/admin/audit') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AuditPage />
      <LocationProbe />
    </MemoryRouter>,
  )
}

// ── Render contract ────────────────────────────────────────────────────

describe('AuditPage — render contract', () => {
  it('renders the heading + filter bar with email (no actor id input)', async () => {
    renderAt()
    expect(await screen.findByRole('heading', { level: 1, name: /Audit Log/i })).toBeInTheDocument()
    // Email is the only actor-side filter now — the previous "Actor
    // id (prefix)" input was retired in the polish pass.
    expect(screen.getByLabelText(/Actor email/i)).toBeInTheDocument()
    expect(screen.queryByLabelText(/^Actor id/i)).toBeNull()
    expect(screen.getByLabelText(/^Action$/i)).toBeInTheDocument()
    expect(screen.getByLabelText(/Target type/i)).toBeInTheDocument()
    expect(screen.getByLabelText(/Time window/i)).toBeInTheDocument()
  })

  it('triggers an initial fetch with a 7-day default since window and sortDir=desc', async () => {
    renderAt()
    await waitFor(() => expect(apiState.list).toHaveBeenCalledTimes(1))
    const arg = apiState.list.mock.calls[0][0] as import('@/lib/api').AuditFilter
    expect(arg.limit).toBe(100)
    expect(arg.offset).toBe(0)
    expect(arg.sortDir).toBe('desc')
    expect(typeof arg.since).toBe('string')
    // The default is "last 7 days" — `since` ≈ now - 7d.
    const sinceMs = new Date(arg.since!).getTime()
    const expected = Date.now() - 7 * 24 * 60 * 60 * 1000
    expect(Math.abs(sinceMs - expected)).toBeLessThan(60_000)
  })

  it('renders "No events match the filter" when the API returns an empty list', async () => {
    renderAt()
    expect(await screen.findByText(/No events match the filter/i)).toBeInTheDocument()
  })

  it('"Load more" is disabled when the initial response was short', async () => {
    apiState.list.mockResolvedValueOnce({
      events: [makeEvent({ _id: 'e1' })],
      actors: {},
      contexts: {},
      limit: 100,
      offset: 0,
    })
    renderAt()
    await screen.findByText('u-actor')
    const loadMore = screen.getByRole('button', { name: /no more events/i })
    expect(loadMore).toBeDisabled()
  })

  it('"Load more" is enabled when the initial response is full', async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) =>
      makeEvent({ _id: `e${i}`, actorUserId: `u-${i}` }),
    )
    apiState.list.mockResolvedValueOnce({ events: fullPage, actors: {}, contexts: {}, limit: 100, offset: 0 })
    renderAt()
    await screen.findByText('u-0')
    const loadMore = await screen.findByRole('button', { name: /load more/i })
    expect(loadMore).not.toBeDisabled()
  })
})

// ── Combobox suggestions ──────────────────────────────────────────────

describe('AuditPage — action / target-type Combobox suggestions', () => {
  it('Action input shows all catalog options on focus (Combobox suggestion list)', async () => {
    const user = userEvent.setup()
    renderAt()
    const input = await screen.findByLabelText(/^Action$/i)
    // Focus opens the suggestion list; every catalog action should be
    // a clickable option in the listbox.
    await user.click(input)
    const listbox = await screen.findByRole('listbox')
    const options = within(listbox).getAllByRole('option')
    // The Combobox caps at maxOptions (default 50); AUDIT_ACTION_KEYS
    // is currently well under that, so the count should match.
    expect(options.length).toBe(AUDIT_ACTION_KEYS.length)
    const values = Array.from(options).map((o) => o.textContent)
    expect(values).toContain('member.invited')
    expect(values).toContain('pricing.updated')
    expect(values).toContain('superadmin.access')
  })

  it('Action Combobox filters case-insensitively as the user types', async () => {
    const user = userEvent.setup()
    renderAt()
    const input = await screen.findByLabelText(/^Action$/i)
    await user.click(input)
    await user.type(input, 'CRED')
    const listbox = await screen.findByRole('listbox')
    const values = Array.from(within(listbox).getAllByRole('option')).map(
      (o) => o.textContent,
    )
    // Only `credential.*` entries match.
    expect(values).toEqual(expect.arrayContaining(['credential.read', 'credential.written']))
    expect(values).not.toContain('member.invited')
  })

  it('clicking a Combobox suggestion fills the input and closes the dropdown', async () => {
    const user = userEvent.setup()
    renderAt()
    const input = await screen.findByLabelText(/^Action$/i)
    await user.click(input)
    const listbox = await screen.findByRole('listbox')
    const choice = Array.from(within(listbox).getAllByRole('option')).find(
      (o) => o.textContent === 'org.created',
    ) as HTMLElement
    expect(choice).toBeTruthy()
    await user.click(choice)
    expect((input as HTMLInputElement).value).toBe('org.created')
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
  })

  it('Target type Combobox shows all catalog options on focus', async () => {
    const user = userEvent.setup()
    renderAt()
    const input = await screen.findByLabelText(/Target type/i)
    await user.click(input)
    const listbox = await screen.findByRole('listbox')
    const options = within(listbox).getAllByRole('option')
    expect(options.length).toBe(AUDIT_TARGET_TYPE_KEYS.length)
    const values = Array.from(options).map((o) => o.textContent)
    expect(values).toContain('org')
    expect(values).toContain('model_pricing')
  })

  it('every action key is a non-empty resource.verb string (catalog shape sanity)', () => {
    // Defensive shape check — server-side `actions.test.ts` enforces
    // PARITY between this mirror and AUDIT_ACTIONS via a text-grep
    // test. This case just guards against an unmatched typo in the
    // local mirror.
    for (const k of AUDIT_ACTION_KEYS) {
      expect(k.length).toBeGreaterThan(0)
      expect(k).toMatch(/^[a-z]+(?:[A-Z][a-z]+)*\.[a-z_]+$/)
    }
  })
})

// ── Result badges ──────────────────────────────────────────────────────

describe('AuditPage — result badges', () => {
  it('renders a success result as a soft green status', async () => {
    apiState.list.mockResolvedValueOnce({
      events: [makeEvent({ _id: 'e1', result: 'success' })],
      actors: {},
      contexts: {},
      limit: 100,
      offset: 0,
    })
    renderAt()
    const badge = await screen.findByText('● success')
    expect(badge).toHaveClass('rounded-full', 'bg-green-100')
  })

  it('renders a failure result as a soft red status', async () => {
    apiState.list.mockResolvedValueOnce({
      events: [
        makeEvent({
          _id: 'e1',
          result: 'failure',
          failureReason: 'permission denied',
        }),
      ],
      actors: {},
      contexts: {},
      limit: 100,
      offset: 0,
    })
    renderAt()
    const badge = await screen.findByText('● failure')
    expect(badge).toHaveClass('rounded-full', 'bg-red-100')
  })
})

// ── URL-backed filters ─────────────────────────────────────────────────

describe('AuditPage — URL filter round-trip', () => {
  it('preloads the actor email from the URL on first render', async () => {
    renderAt('/admin/audit?actorEmail=alice%40x.io')
    await waitFor(() => expect(apiState.list).toHaveBeenCalledTimes(1))
    const arg = apiState.list.mock.calls[0][0] as import('@/lib/api').AuditFilter
    expect(arg.actorEmail).toBe('alice@x.io')
    expect((screen.getByLabelText(/Actor email/i) as HTMLInputElement).value).toBe('alice@x.io')
  })

  it('typing into the actor-email filter triggers a re-fetch with the new value', async () => {
    const user = userEvent.setup()
    renderAt()
    await waitFor(() => expect(apiState.list).toHaveBeenCalledTimes(1))

    apiState.list.mockClear()
    const input = screen.getByLabelText(/Actor email/i)
    await user.type(input, 'a@b.io')

    await waitFor(() => {
      const lastCall = apiState.list.mock.calls.at(-1)
      expect(lastCall?.[0]?.actorEmail).toBe('a@b.io')
    })
  })

  it('"all time" preset omits the since filter', async () => {
    renderAt('/admin/audit?window=all')
    await waitFor(() => expect(apiState.list).toHaveBeenCalledTimes(1))
    const arg = apiState.list.mock.calls[0][0] as import('@/lib/api').AuditFilter
    expect(arg.since).toBeUndefined()
  })
})

// ── Pagination ─────────────────────────────────────────────────────────

describe('AuditPage — pagination', () => {
  it('"Load more" calls the API with an offset of the prior page length', async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) =>
      makeEvent({ _id: `e${i}`, actorUserId: `u-${i}` }),
    )
    apiState.list.mockResolvedValueOnce({ events: fullPage, actors: {}, contexts: {}, limit: 100, offset: 0 })
    apiState.list.mockResolvedValueOnce({
      events: [makeEvent({ _id: 'page2-1', actorUserId: 'u-200' })],
      actors: {},
      contexts: {},
      limit: 100,
      offset: 100,
    })

    const user = userEvent.setup()
    renderAt()
    await screen.findByText('u-0')

    const loadMore = await screen.findByRole('button', { name: /load more/i })
    await user.click(loadMore)

    await waitFor(() => expect(apiState.list).toHaveBeenCalledTimes(2))
    const secondCall = apiState.list.mock.calls[1][0] as import('@/lib/api').AuditFilter
    expect(secondCall.offset).toBe(100)
    expect(secondCall.limit).toBe(100)

    // The page-2 row joined the list.
    await screen.findByText('u-200')
    // hasMore flips false because page 2 returned < limit.
    expect(await screen.findByRole('button', { name: /no more events/i })).toBeDisabled()
  })
})

// ── Meta expand/collapse ───────────────────────────────────────────────

describe('AuditPage — meta expand/collapse', () => {
  it('expands and collapses the meta JSON viewer when the toggle is clicked', async () => {
    apiState.list.mockResolvedValueOnce({
      events: [
        makeEvent({
          _id: 'e1',
          meta: { fieldGroups: ['features'], via: '/api/admin/appSettings' },
        }),
      ],
      actors: {},
      contexts: {},
      limit: 100,
      offset: 0,
    })
    const user = userEvent.setup()
    renderAt()
    await screen.findByText('u-actor')

    // Collapsed by default — the JSON content is not yet in the DOM.
    expect(screen.queryByText(/fieldGroups/)).toBeNull()

    const toggle = screen.getByRole('button', { name: /^show$/i })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    // Closed, it names no panel, so it never points at something missing.
    expect(toggle).not.toHaveAttribute('aria-controls')
    await user.click(toggle)

    // After expand, the formatted JSON is visible inside a <pre>.
    await waitFor(() => {
      expect(screen.getByText(/fieldGroups/)).toBeInTheDocument()
    })
    const hide = screen.getByRole('button', { name: /^hide$/i })
    expect(hide).toHaveAttribute('aria-expanded', 'true')
    // Open, it names the panel that holds the details.
    const panel = document.getElementById(hide.getAttribute('aria-controls')!)
    expect(panel).not.toBeNull()
    expect(panel).toHaveTextContent('fieldGroups')

    // Toggle back hides it.
    await user.click(screen.getByRole('button', { name: /^hide$/i }))
    await waitFor(() => {
      expect(screen.queryByText(/fieldGroups/)).toBeNull()
    })
  })

  it('renders meta JSON as text inside a <pre>, never as raw HTML (operator-supplied values are inert)', async () => {
    apiState.list.mockResolvedValueOnce({
      events: [
        makeEvent({
          _id: 'e1',
          // An operator-supplied value that LOOKS like HTML. The page
          // MUST render it as text — never parse it as markup.
          meta: { orgName: '<img src=x onerror=alert(1)>' },
        }),
      ],
      actors: {},
      contexts: {},
      limit: 100,
      offset: 0,
    })
    const user = userEvent.setup()
    const row = renderAt()
    await screen.findByText('u-actor')

    await user.click(screen.getByRole('button', { name: /^show$/i }))

    // The literal string appears in the DOM (escaped by React).
    await waitFor(() => {
      const pre = row.container.querySelector('pre')
      expect(pre?.textContent).toContain('<img')
      // There should be NO actual <img> element rendered from that
      // string — confirming React text-escaping kept it inert.
      expect(row.container.querySelector('img')).toBeNull()
    })
  })

  it('does not render a Show toggle when the event has no meta/before/after/failureReason', async () => {
    apiState.list.mockResolvedValueOnce({
      events: [makeEvent({ _id: 'e1' })], // no meta, no before/after
      actors: {},
      contexts: {},
      limit: 100,
      offset: 0,
    })
    renderAt()
    await screen.findByText('u-actor')
    expect(screen.queryByRole('button', { name: /^show$/i })).toBeNull()
  })
})

// ── Context columns (org / workspace / app / variant) ──────────────────

describe('AuditPage — context columns', () => {
  it('renders org/workspace/app/variant names from the server contexts map', async () => {
    apiState.list.mockResolvedValueOnce({
      events: [
        makeEvent({
          _id: 'e1',
          actorUserId: 'u-1',
          action: 'variantData.updated',
          targetType: 'variant_test_data',
          targetId: 'var-9',
        }),
      ],
      actors: {},
      contexts: {
        e1: {
          org: { id: 'org-1', name: 'Acme Corp' },
          workspace: { id: 'ws-1', name: 'QA Workspace' },
          app: { id: 'app-1', name: 'Checkout App' },
          variant: { id: 'var-9', name: 'Staging Chrome' },
        },
      },
      limit: 100,
      offset: 0,
    })
    renderAt()
    const row = (await screen.findByText('u-1')).closest('tr')!
    expect(within(row).getByText('Acme Corp')).toBeInTheDocument()
    expect(within(row).getByText('QA Workspace')).toBeInTheDocument()
    expect(within(row).getByText('Checkout App')).toBeInTheDocument()
    expect(within(row).getByText('Staging Chrome')).toBeInTheDocument()
    // Carries the id in the title for copy-paste cross-reference.
    expect(within(row).getByText('Acme Corp').getAttribute('title')).toBe('org-1')
  })

  it('falls back to em-dash for workspace/app/variant when the server resolved no context (no row-side bare id available)', async () => {
    apiState.list.mockResolvedValueOnce({
      events: [
        makeEvent({
          _id: 'e1',
          actorUserId: 'u-1',
          targetType: 'model_pricing', // system-level — no chain
          targetId: 'gpt-4',
          // no actorOrgId either — every layer dashed
        }),
      ],
      actors: {},
      contexts: {}, // server returned no context for this event
      limit: 100,
      offset: 0,
    })
    renderAt()
    const row = (await screen.findByText('u-1')).closest('tr')!
    // All four context cells render '—'.
    expect(within(row).getAllByText('—').length).toBeGreaterThanOrEqual(4)
  })

  it('Org cell falls back to bare actorOrgId when the chain resolver missed (defense-in-depth)', async () => {
    // When context.org is absent but the
    // event carries an actorOrgId, the Org column renders the bare
    // id rather than `—`. Keeps investigator-visible org context
    // intact on resolver misses / DB blips / system-level targets.
    apiState.list.mockResolvedValueOnce({
      events: [
        makeEvent({
          _id: 'e1',
          actorUserId: 'u-1',
          actorOrgId: 'org-actor-99',
          targetType: 'model_pricing',
          targetId: 'gpt-4',
        }),
      ],
      actors: {},
      contexts: {}, // resolver returned nothing
      limit: 100,
      offset: 0,
    })
    renderAt()
    const row = (await screen.findByText('u-1')).closest('tr')!
    // Bare actor-org id is in the Org cell (mono-spaced, with id
    // also in the title for copy-paste).
    const orgCell = within(row).getByText('org-actor-99')
    expect(orgCell).toBeInTheDocument()
    expect(orgCell.getAttribute('title')).toBe('org-actor-99')
    // Workspace / app / variant still dashed — no row-side fallback.
    expect(within(row).getAllByText('—').length).toBeGreaterThanOrEqual(3)
  })
})

// ── Sort toggle ────────────────────────────────────────────────────────

describe('AuditPage — Timestamp sort toggle', () => {
  it('defaults to desc and toggles to asc when the header is clicked', async () => {
    const user = userEvent.setup()
    renderAt()
    await waitFor(() => expect(apiState.list).toHaveBeenCalledTimes(1))

    // The column head itself sorts, and says which way.
    const header = screen.getByRole('columnheader', { name: /Timestamp/ })
    expect(header).toHaveAttribute('aria-sort', 'descending')

    apiState.list.mockClear()
    await user.click(header)

    await waitFor(() => expect(apiState.list).toHaveBeenCalledTimes(1))
    const arg = apiState.list.mock.calls[0][0] as import('@/lib/api').AuditFilter
    expect(arg.sortDir).toBe('asc')
    expect(screen.getByRole('columnheader', { name: /Timestamp/ })).toHaveAttribute('aria-sort', 'ascending')
  })

  it('sorts from the keyboard, even when no event matches', async () => {
    const user = userEvent.setup()
    renderAt()
    await screen.findByText('No events match the filter.')
    // Tab reaches the table, and the arrow keys reach the Timestamp head.
    const header = screen.getByRole('columnheader', { name: /Timestamp/ })
    for (let i = 0; i < 25 && !header.contains(document.activeElement); i++) {
      if (document.activeElement?.closest('[role=grid]')) await user.keyboard('{ArrowUp}')
      else await user.tab()
    }
    expect(header).toHaveFocus()
    apiState.list.mockClear()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(apiState.list).toHaveBeenCalledTimes(1))
    expect((apiState.list.mock.calls[0][0] as import('@/lib/api').AuditFilter).sortDir).toBe('asc')
    expect(screen.getByRole('columnheader', { name: /Timestamp/ })).toHaveAttribute('aria-sort', 'ascending')
  })

  it('preloads sortDir=asc from the URL', async () => {
    renderAt('/admin/audit?sortDir=asc')
    await waitFor(() => expect(apiState.list).toHaveBeenCalledTimes(1))
    const arg = apiState.list.mock.calls[0][0] as import('@/lib/api').AuditFilter
    expect(arg.sortDir).toBe('asc')
  })
})

// ── Stale URL param cleanup ────────────────────────────────────────────

describe('AuditPage — stale actorUserId URL param', () => {
  it('drops a pre-existing ?actorUserId= from the URL when the filter updates', async () => {
    // The retired `actorUserId` UI input
    // could leave a stale visible param in shared/hand-edited URLs.
    // `applyFilterToSearchParams` now explicitly deletes it so the
    // shareable URL matches the actually-applied filter. The
    // backend still ACCEPTS the param for direct-URL queries — only
    // the bookmarkable URL drops it.
    const user = userEvent.setup()
    renderAt('/admin/audit?actorUserId=user-1234')
    await waitFor(() => expect(apiState.list).toHaveBeenCalledTimes(1))

    // Initial load: URL still carries the stale param until the
    // first user edit triggers applyFilterToSearchParams.
    expect(screen.getByTestId('location-probe').getAttribute('data-search')).toContain('actorUserId')

    apiState.list.mockClear()
    const input = screen.getByLabelText(/Actor email/i)
    await user.type(input, 'a@b.io')

    await waitFor(() => {
      const lastCall = apiState.list.mock.calls.at(-1)
      expect(lastCall?.[0]?.actorEmail).toBe('a@b.io')
    })
    // URL no longer carries actorUserId after applyFilterToSearchParams.
    expect(screen.getByTestId('location-probe').getAttribute('data-search')).not.toContain('actorUserId')
    expect(screen.getByTestId('location-probe').getAttribute('data-search')).toContain('actorEmail')
  })
})

// ── New-events badge ───────────────────────────────────────────────────

describe('AuditPage — "N new events" badge', () => {
  it('polls the count endpoint with since=topRowTs after the initial load', async () => {
    apiState.list.mockResolvedValueOnce({
      events: [makeEvent({ _id: 'e1', ts: '2026-05-15T10:00:00.000Z' })],
      actors: {},
      contexts: {},
      limit: 100,
      offset: 0,
    })
    renderAt()
    await screen.findByText('u-actor')
    // The poller fires immediately on mount (no 10s wait for first
    // tick) — see Audit page for rationale.
    await waitFor(() => expect(apiState.countNew).toHaveBeenCalled())
    const arg = apiState.countNew.mock.calls.at(-1)?.[0] as import('@/lib/api').AuditFilter
    expect(arg.since).toBe('2026-05-15T10:00:00.000Z')
    // Pagination knobs are intentionally stripped on the count call.
    expect(arg.limit).toBeUndefined()
    expect(arg.offset).toBeUndefined()
    expect(arg.sortDir).toBeUndefined()
  })

  it('shows a badge with the new-event count when the poller returns >1', async () => {
    apiState.list.mockResolvedValueOnce({
      events: [makeEvent({ _id: 'e1' })],
      actors: {},
      contexts: {},
      limit: 100,
      offset: 0,
    })
    // Server returns count=4 (includes the top row, which the page
    // subtracts → badge shows 3).
    apiState.countNew.mockResolvedValueOnce({ count: 4 })
    renderAt()
    await screen.findByText('u-actor')
    expect(await screen.findByRole('button', { name: /3 new events/i })).toBeInTheDocument()
  })

  it('does not show a badge when the poller returns 0 or 1 (only the top row itself matches)', async () => {
    apiState.list.mockResolvedValueOnce({
      events: [makeEvent({ _id: 'e1' })],
      actors: {},
      contexts: {},
      limit: 100,
      offset: 0,
    })
    apiState.countNew.mockResolvedValueOnce({ count: 1 })
    renderAt()
    await screen.findByText('u-actor')
    // Give the poller a tick to settle.
    await waitFor(() => expect(apiState.countNew).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: /new events?/i })).toBeNull()
  })

  it('does not poll when sortDir=asc (live indicator doesn\'t apply to oldest-first historical exploration)', async () => {
    // When sortDir=asc, the loaded page is
    // the OLDEST rows and the "newest event the user has seen"
    // anchor doesn't exist. Polling with `max(ts)` of a partial
    // page would count every newer row as "new" and surface a
    // misleadingly large badge. We disable polling entirely on asc.
    apiState.list.mockResolvedValueOnce({
      events: [makeEvent({ _id: 'e1' })],
      actors: {},
      contexts: {},
      limit: 100,
      offset: 0,
    })
    renderAt('/admin/audit?sortDir=asc')
    await screen.findByText('u-actor')
    // Give the would-be poller a chance to settle. It MUST NOT fire.
    await new Promise((r) => setTimeout(r, 50))
    expect(apiState.countNew).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: /new events?/i })).toBeNull()
  })

  it('subtracts the number of rows at the anchor ts (handles ties correctly)', async () => {
    // The inclusive `$gte` count includes
    // every loaded row whose ts == anchor. With ties (batched writes
    // or millisecond-coarse timestamps), the prior `count - 1` would
    // surface false-positive "new event" badges. We now subtract the
    // exact count of rows-at-max-ts.
    const sameTs = '2026-05-15T10:00:00.000Z'
    apiState.list.mockResolvedValueOnce({
      // Three rows share the same ts (batched write).
      events: [
        makeEvent({ _id: 'e1', ts: sameTs, actorUserId: 'u-1' }),
        makeEvent({ _id: 'e2', ts: sameTs, actorUserId: 'u-2' }),
        makeEvent({ _id: 'e3', ts: sameTs, actorUserId: 'u-3' }),
      ],
      actors: {},
      contexts: {},
      limit: 100,
      offset: 0,
    })
    // Server count returns 5 (3 ties + 2 truly new). Badge should
    // show 2, NOT 4 (the broken `count - 1` arithmetic).
    apiState.countNew.mockResolvedValueOnce({ count: 5 })
    renderAt()
    await screen.findByText('u-1')
    expect(await screen.findByRole('button', { name: /2 new events/i })).toBeInTheDocument()
  })

  it('clicking the badge triggers a fresh fetch from offset 0', async () => {
    apiState.list.mockResolvedValueOnce({
      events: [makeEvent({ _id: 'e1' })],
      actors: {},
      contexts: {},
      limit: 100,
      offset: 0,
    })
    apiState.countNew.mockResolvedValueOnce({ count: 5 })
    apiState.list.mockResolvedValueOnce({
      events: [makeEvent({ _id: 'e2', actorUserId: 'u-fresh' })],
      actors: {},
      contexts: {},
      limit: 100,
      offset: 0,
    })

    const user = userEvent.setup()
    renderAt()
    await screen.findByText('u-actor')
    const badge = await screen.findByRole('button', { name: /4 new events/i })
    await user.click(badge)

    await waitFor(() => expect(apiState.list).toHaveBeenCalledTimes(2))
    const refetchArg = apiState.list.mock.calls[1][0] as import('@/lib/api').AuditFilter
    expect(refetchArg.offset).toBe(0)
    await screen.findByText('u-fresh')
  })
})

// ── Actor enrichment (id + email display rule) ─────────────────────────

describe('AuditPage — actor cell enrichment', () => {
  // The server's `actors` map is display-only; the audit row stores
  // actorUserId only (AU-3 minimization). The frontend renders
  // `email · id-truncated` when an actor is resolvable, falls back
  // to bare id otherwise.
  it('renders `email · id-truncated` when the server resolved the actor', async () => {
    apiState.list.mockResolvedValueOnce({
      events: [
        makeEvent({
          _id: 'e1',
          actorUserId: '69fddd739b270d0b42c24c1b',
        }),
      ],
      actors: {
        '69fddd739b270d0b42c24c1b': { email: 'jane@x.io', name: 'Jane' },
      },
      contexts: {},
      limit: 100,
      offset: 0,
    })
    renderAt()
    // Email leads, truncated id follows. Full id is in the title
    // attribute for copy-paste — covered by the spread assertion
    // below.
    const cell = await screen.findByText(/jane@x\.io/)
    expect(cell.textContent).toContain('69fddd73')
    expect(cell.getAttribute('title')).toBe('69fddd739b270d0b42c24c1b')
  })

  it('falls back to bare id when the actor is not in the response map (deleted user, legacy row)', async () => {
    apiState.list.mockResolvedValueOnce({
      events: [
        makeEvent({
          _id: 'e1',
          actorUserId: '69fddd739b270d0b42c24c1b',
        }),
      ],
      actors: {}, // Server returned no resolution for this id.
      contexts: {},
      limit: 100,
      offset: 0,
    })
    renderAt()
    // Bare id (untruncated, mono-spaced) — no email prefix.
    expect(await screen.findByText('69fddd739b270d0b42c24c1b')).toBeInTheDocument()
  })
})

// ── Error surface ──────────────────────────────────────────────────────

describe('AuditPage — error surface', () => {
  it('renders an inline alert when the API rejects', async () => {
    apiState.list.mockReset()
    apiState.list.mockRejectedValueOnce(new Error('forbidden'))
    renderAt()
    expect(await screen.findByRole('alert')).toHaveTextContent('forbidden')
  })
})

// Make TS happy about `fireEvent` import even though we don't use it in
// the trimmed-down test list.
void fireEvent

// ── Custom window typed with the shared date field ─────────────────────

describe('AuditPage — custom window', () => {
  it('filters by a Since date once it is typed in full, and not before', async () => {
    const user = userEvent.setup()
    renderAt('/admin/audit?window=custom')
    await waitFor(() => expect(apiState.list).toHaveBeenCalled())
    const since = screen.getAllByRole('group', { name: 'Since' })[0]!
    await user.click(within(since).getByRole('spinbutton', { name: /^month/ }))
    await user.keyboard('1115202')
    expect(screen.getByTestId('location-probe').dataset.search).not.toContain('since=')
    await user.keyboard('6')
    await waitFor(() => expect(screen.getByTestId('location-probe').dataset.search).toContain('since=2026-11-15'))
    await waitFor(() => expect(apiState.list.mock.calls.at(-1)?.[0]?.since).toEqual(expect.any(String)))
  })
})
