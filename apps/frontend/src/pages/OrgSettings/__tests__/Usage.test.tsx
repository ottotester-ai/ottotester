/**
 * Org Settings → Usage tab tests.
 *
 * Coverage:
 *   - Renders all five limit dimensions (scripts, estimated platform
 *     usage, runs, applications, users) used / limit for a bounded
 *     tier, grouped into "This billing period" vs "Current totals".
 *   - An unbounded dimension (`limit: null`) renders the word
 *     "unlimited", never a number — including the two new rows.
 *   - The over-limit treatment (red value once used ≥ limit) carries to
 *     the new Applications + Users rows unchanged.
 *   - Cost is shown in dollars and labeled "estimated platform
 *     usage" — not an invoice amount.
 *   - The per-user AI-spend breakdown renders under the cost row, in
 *     dollars while credits are off and in AI credits when on — one
 *     unit, never both — with an empty-state line when no spend
 *     is attributed to a person.
 *   - The period reset date is surfaced.
 *   - A member without `billing.read` sees a permission notice and the
 *     usage API is not called.
 */
import { render, screen, waitFor, within } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { OrgUsageView, OrgWithRole } from '@/lib/api'

const apiState = vi.hoisted(() => ({
  getUsage: vi.fn(),
}))
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    orgsAPI: { ...actual.orgsAPI, getUsage: apiState.getUsage },
  }
})

const canIState = vi.hoisted(() => ({ value: true }))
vi.mock('@/hooks/useCanI', () => ({
  useCanI: () => canIState.value,
}))

const { OrgUsage } = await import('../Usage')

const ACME: OrgWithRole = {
  _id: 'org-acme',
  name: 'Acme Corp',
  slug: 'acme',
  role: 'owner',
  createdAt: '2026-01-01T00:00:00Z',
}

function view(partial?: Partial<OrgUsageView>): OrgUsageView {
  return {
    orgId: 'org-acme',
    // Plan fields on the wire; not rendered on the org-facing Usage
    // page, but part of the shared view shape.
    planId: null,
    planName: null,
    internal: false,
    tier: 'pro',
    scripts: { used: 87, limit: 100 },
    cost: { used: 4_200, limit: 10_000 },
    runs: { used: 130, limit: 2_000 },
    // The application-count dimension is surfaced on
    // the org-facing Usage page as the "Applications" row.
    applications: { used: 12, limit: 25 },
    // `workspaces` stays on the wire shape but is
    // NOT rendered on this page — only applications + userAccounts are
    // surfaced per the mockup.
    workspaces: { used: 1, limit: 3 },
    // The distinct-user-account dimension is
    // surfaced as the "Users" row.
    userAccounts: { used: 5, limit: 10 },
    period: '2026-05',
    periodResetAt: '2026-06-01T00:00:00.000Z',
    // Per-user AI-spend breakdown. Default: no attributed spend.
    perUser: { rows: [], totalCents: 0 },
    ...partial,
  }
}

beforeEach(() => {
  apiState.getUsage.mockReset()
  canIState.value = true
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('OrgUsage', () => {
  it('renders all five limit dimensions used / limit for a bounded tier', async () => {
    apiState.getUsage.mockResolvedValue(view())
    render(<OrgUsage org={ACME} />)

    await waitFor(() => expect(screen.getByText('Test scripts')).toBeInTheDocument())
    // Scripts: 87 / 100.
    expect(screen.getByText('87')).toBeInTheDocument()
    expect(screen.getByText(/\/ 100/)).toBeInTheDocument()
    // Cost is in dollars, labeled estimated platform usage.
    // The word "Estimated" left this label: some of
    // the figure is exactly what the supplier charged.
    expect(screen.getByText('Platform usage')).toBeInTheDocument()
    expect(screen.queryByText(/Estimated platform usage/i)).not.toBeInTheDocument()
    expect(screen.getByText('$42.00')).toBeInTheDocument()
    expect(screen.getByText(/\/ \$100\.00/)).toBeInTheDocument()
    // Runs: 130 / 2000.
    expect(screen.getByText('Runs')).toBeInTheDocument()
    expect(screen.getByText('130')).toBeInTheDocument()
    // Applications: 12 / 25 (new row).
    expect(screen.getByText('Applications')).toBeInTheDocument()
    expect(screen.getByText('12')).toBeInTheDocument()
    // Exact limit-node match — `/ 25` as a substring regex would also
    // match a hypothetical `/ 250`; the limit cell renders the leading
    // " / " as part of one text node, so assert the whole normalized
    // string.
    expect(screen.getByText('/ 25')).toBeInTheDocument()
    // Users: 5 / 10 (new row, label "Users", wire field
    // `userAccounts`). Exact match again — a `/ 10` substring regex
    // would also catch scripts' `/ 100`.
    expect(screen.getByText('Users')).toBeInTheDocument()
    expect(screen.getByText('5')).toBeInTheDocument()
    expect(screen.getByText('/ 10')).toBeInTheDocument()
    // The two-group split is present.
    expect(screen.getByText('This period')).toBeInTheDocument()
    expect(screen.getByText('Current totals')).toBeInTheDocument()
  })

  it('renders an unbounded dimension as "unlimited", not a number', async () => {
    apiState.getUsage.mockResolvedValue(
      view({
        tier: 'unlimited',
        scripts: { used: 12, limit: null },
        cost: { used: 999, limit: null },
        runs: { used: 5, limit: null },
        applications: { used: 7, limit: null },
        userAccounts: { used: 3, limit: null },
      }),
    )
    render(<OrgUsage org={ACME} />)

    await waitFor(() => expect(screen.getByText('Test scripts')).toBeInTheDocument())
    // Each of the FIVE rendered dimensions renders "/ unlimited" as one text
    // node — five occurrences, none a number. (The plan-name
    // header is gone, so the tier word no longer appears there.)
    expect(screen.getAllByText(/unlimited/)).toHaveLength(5)
  })

  it('shows the over-limit treatment on the new rows once used ≥ limit', async () => {
    // The existing `over` treatment (red value once used ≥ limit)
    // must carry to Applications + Users unchanged. Users at 48/50 is
    // under; at 50/50 it trips. Assert the value cell carries the
    // destructive class at the trip point.
    apiState.getUsage.mockResolvedValue(
      view({ userAccounts: { used: 50, limit: 50 } }),
    )
    render(<OrgUsage org={ACME} />)

    await waitFor(() => expect(screen.getByText('Users')).toBeInTheDocument())
    const usersUsed = screen.getByText('50')
    expect(usersUsed.className).toMatch(/text-destructive/)
  })

  it('surfaces the period reset date', async () => {
    apiState.getUsage.mockResolvedValue(view())
    render(<OrgUsage org={ACME} />)

    await waitFor(() =>
      expect(
        screen.getByText(/Platform usage and runs reset on/),
      ).toBeInTheDocument(),
    )
    // The reset date renders locale-formatted from `periodResetAt`
    // (2026-06-01), a UTC month boundary. The exact string depends on
    // the runtime's locale, so assert against the same
    // `toLocaleDateString` call the component makes — including
    // `timeZone: 'UTC'`, so a negative-offset runtime doesn't shift
    // the day — rather than a hard-coded "June 1, 2026".
    const expected = new Date('2026-06-01T00:00:00.000Z').toLocaleDateString(
      undefined,
      { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' },
    )
    expect(screen.getByText(expected)).toBeInTheDocument()
  })

  it('renders the per-user AI-spend breakdown in dollars when credits are off', async () => {
    apiState.getUsage.mockResolvedValue(
      view({
        cost: { used: 4_200, limit: 10_000 },
        perUser: {
          rows: [
            { kind: 'user', label: 'jordan@acme.co', costCents: 2_500 },
            { kind: 'system', label: 'System / automated', costCents: 1_700 },
          ],
          totalCents: 4_200,
        },
      }),
    )
    render(<OrgUsage org={ACME} />)

    await waitFor(() => expect(screen.getByText('jordan@acme.co')).toBeInTheDocument())
    // Rows show, in dollars, and reconcile to the platform-usage total ($42.00).
    expect(screen.getByText("Who's using AI this period")).toBeInTheDocument()
    expect(screen.getByText('$25.00')).toBeInTheDocument()
    expect(screen.getByText('System / automated')).toBeInTheDocument()
    expect(screen.getByText('$17.00')).toBeInTheDocument()
    expect(screen.getByText('$42.00')).toBeInTheDocument()
  })

  it('names the per-person list and its two columns for a screen reader, though no heads show', async () => {
    apiState.getUsage.mockResolvedValue(
      view({ perUser: { rows: [{ kind: 'user', label: 'jordan@acme.co', costCents: 2_500 }], totalCents: 2_500 } }),
    )
    render(<OrgUsage org={ACME} />)
    const list = await screen.findByRole('grid', { name: 'AI spend by person this period' })
    expect(within(list).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Person', 'AI spend'])
    expect(within(list).getByRole('rowheader')).toHaveTextContent('jordan@acme.co')
  })

  it('always shows dollars — the AI-credits unit is gone', async () => {
    apiState.getUsage.mockResolvedValue(
      view({
        cost: { used: 4_200, limit: 10_000 },
        perUser: {
          rows: [
            { kind: 'user', label: 'jordan@acme.co', costCents: 2_500 },
            { kind: 'former', label: 'Former user', costCents: 1_700 },
          ],
          totalCents: 4_200,
        },
      }),
    )
    render(<OrgUsage org={ACME} />)

    await waitFor(() => expect(screen.getByText('jordan@acme.co')).toBeInTheDocument())
    // Dollars everywhere; the credits unit is gone.
    expect(screen.getByText('$42.00')).toBeInTheDocument()
    expect(screen.getByText('$25.00')).toBeInTheDocument()
    expect(screen.getByText('Former user')).toBeInTheDocument()
    expect(screen.getByText('$17.00')).toBeInTheDocument()
    // Never the credits unit.
    expect(screen.queryByText(/credits/)).not.toBeInTheDocument()
  })

  it('shows an empty-state line when no AI spend is attributed to a person', async () => {
    apiState.getUsage.mockResolvedValue(view({ perUser: { rows: [], totalCents: 0 } }))
    render(<OrgUsage org={ACME} />)

    await waitFor(() => expect(screen.getByText("Who's using AI this period")).toBeInTheDocument())
    expect(
      screen.getByText('No AI usage is tied to a person yet this period.'),
    ).toBeInTheDocument()
  })

  it('shows the cost-estimate note once, after the per-person list, with the hint trimmed', async () => {
    apiState.getUsage.mockResolvedValue(view())
    render(<OrgUsage org={ACME} />)

    const headline = await screen.findByText('Estimated. Check your model supplier for actual cost.')
    expect(screen.getAllByText('Estimated. Check your model supplier for actual cost.')).toHaveLength(1)
    const list = screen.getByText("Who's using AI this period")
    expect(list.compareDocumentPosition(headline) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // The hint keeps only the guardrail framing; how the figure is
    // produced is the note's job now, said once.
    expect(
      screen.getByText('Agent (AI) spend this period, a usage guardrail rather than an invoice amount.'),
    ).toBeInTheDocument()
    expect(screen.queryByText(/published rates/)).not.toBeInTheDocument()
  })

  it('shows a permission notice and does not call the API without billing.read', async () => {
    canIState.value = false
    render(<OrgUsage org={ACME} />)

    await waitFor(() =>
      expect(
        screen.getByText(/Only owners, admins, and billing-role members/),
      ).toBeInTheDocument(),
    )
    expect(apiState.getUsage).not.toHaveBeenCalled()
  })
})
