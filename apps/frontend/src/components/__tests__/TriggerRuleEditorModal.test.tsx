/**
 * TriggerRuleEditorModal — render + save + close coverage.
 *
 * The modal is picker-free: every rule is a
 * `deployment_status` rule, so the editor surfaces only the optional
 * Environment filter, the Replay template picker, and the info callout
 * naming the deploy platforms this fires on. The tests below pin:
 *
 *   1. Modal renders with the new chrome (title, repo subtitle, info
 *      callout, environment field).
 *   2. No event-type picker / PR sub-events / branch-pattern field
 *      survive from the earlier shape.
 *   3. The templates fetch is wired to the workspace-scoped endpoint
 *      and Save stays disabled until a template is selected.
 *   4. Cancel calls onClose without creating anything.
 *   5. The Replay-templates empty state renders + the disabled-Save
 *      hint names the template gap.
 *   6. Non-GitHub providers fall through to the unsupported-provider
 *      placeholder.
 *
 * We mock `@/lib/api` so no HTTP is issued. The template fetch is also
 * mocked; the test exercises only the shape of the UI, not the real
 * workspace endpoint.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'

// ── Module mocks ──────────────────────────────────────────────────────────

const mockCreate = vi.fn()
const mockApiFetch = vi.fn()

vi.mock('@/lib/api', () => ({
  triggerRulesAPI: {
    create: (...args: unknown[]) => mockCreate(...args),
    update: vi.fn(),
    delete: vi.fn(),
    listForRepo: vi.fn().mockResolvedValue([]),
    listForTemplate: vi.fn().mockResolvedValue([]),
  },
  apiFetch: (...args: unknown[]) => mockApiFetch(...args),
  API_BASE: '/api',
}))

vi.mock('@/lib/workspace', () => ({
  requireActiveWorkspaceId: () => 'ws-test',
}))

// ── Subject ───────────────────────────────────────────────────────────────

import { TriggerRuleEditorModal } from '../TriggerRuleEditorModal'

// ── Tests ─────────────────────────────────────────────────────────────────

const PRESET_REPO = {
  provider: 'github' as const,
  integrationId: 'integ-1',
  repoIdentifier: 'acme/checkout',
}

const TEMPLATE_OPTIONS = [
  { id: 'tmpl-1', name: 'Smoke suite' },
  { id: 'tmpl-2', name: 'Full regression' },
]

function mockTemplatesFetch() {
  mockApiFetch.mockResolvedValue({
    ok: true,
    json: async () => TEMPLATE_OPTIONS,
  } as Response)
}

beforeEach(() => {
  vi.clearAllMocks()
  mockTemplatesFetch()
})

describe('TriggerRuleEditorModal — add flow', () => {
  it('renders the title and repo subtitle', async () => {
    const { unmount } = render(
      <TriggerRuleEditorModal
        presetRepo={PRESET_REPO}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    )
    expect(screen.getByText('Add trigger rule')).toBeTruthy()
    expect(screen.getByText('acme/checkout')).toBeTruthy()
    unmount()
  })

  it('renders the info callout naming the supported deploy platforms', async () => {
    render(
      <TriggerRuleEditorModal
        presetRepo={PRESET_REPO}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    )
    const callout = screen.getByTestId('trigger-info-callout')
    expect(callout).toBeTruthy()
    // The callout names the deploy platforms the customer can recognize
    // — the hook for "is OttoTester compatible with my setup?"
    expect(callout.textContent).toMatch(/Vercel/)
    expect(callout.textContent).toMatch(/Netlify/)
    expect(callout.textContent).toMatch(/GitHub Environments/i)
  })

  it('renders the Environment input as an optional field', async () => {
    render(
      <TriggerRuleEditorModal
        presetRepo={PRESET_REPO}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    )
    expect(screen.getByLabelText(/Environment/i)).toBeTruthy()
    // The placeholder shows the common values so the operator
    // doesn't have to read the help text to know what to type.
    const input = screen.getByLabelText(/Environment/i) as HTMLInputElement
    expect(input.placeholder).toMatch(/Preview/i)
    expect(input.placeholder).toMatch(/Production/i)
  })

  it('does not render the retired event-type picker, PR sub-events, or branch filter', async () => {
    render(
      <TriggerRuleEditorModal
        presetRepo={PRESET_REPO}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    )
    // Earlier shape: an "Event type" label sat above a Push / Pull
    // request radio group, a "PR sub-events" label above a checkbox
    // group, and a "Branch filter" label above a glob input. None of
    // those survive Slice 2.
    expect(screen.queryByText(/Event type/i)).toBeNull()
    expect(screen.queryByText(/PR sub-events/i)).toBeNull()
    expect(screen.queryByText(/Branch filter/i)).toBeNull()
    expect(screen.queryByRole('button', { name: /Pull request/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Push$/i })).toBeNull()
  })

  it('loads templates on mount and disables Save until a template is selected', async () => {
    // Note: a full save-path test would require interacting with SearchableSelect
    // (which uses a popover) — that's harder to drive in unit tests than in
    // integration/E2E tests. This test pins the mount + template-fetch contract
    // and confirms the Save button is correctly gated on template selection.
    render(
      <TriggerRuleEditorModal
        presetRepo={PRESET_REPO}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    )

    // Wait for the templates fetch to fire
    await waitFor(() => expect(mockApiFetch).toHaveBeenCalled())

    // The Save button should be disabled until a template is chosen
    const saveButton = screen.getByRole('button', { name: /Save trigger rule/i })
    expect(saveButton).toBeDisabled()

    // The correct workspace-scoped endpoint was called
    expect(mockApiFetch).toHaveBeenCalledWith(
      expect.stringContaining('/workspaces/ws-test/replay-templates'),
    )
  })

  it('calls onClose when Cancel is clicked', async () => {
    const onClose = vi.fn()
    render(
      <TriggerRuleEditorModal
        presetRepo={PRESET_REPO}
        onClose={onClose}
        onSaved={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /Cancel/i }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(mockCreate).not.toHaveBeenCalled()
  })
})

describe('TriggerRuleEditorModal — empty state + disabled-Save reason hint', () => {
  // When the workspace has no Replay templates, the template picker
  // renders an explanatory card instead of the dropdown. Pin: card
  // present, title visible. Locating via testid keeps the assertion
  // stable against future copy edits.
  it('renders the empty-state card when no Replay templates are returned', async () => {
    mockApiFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => [],
    } as Response)

    render(
      <TriggerRuleEditorModal
        presetRepo={PRESET_REPO}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    )

    // Wait for the templates fetch + the empty-state card to materialize.
    await waitFor(() => {
      expect(screen.getByTestId('trigger-empty-state')).toBeTruthy()
    })
    expect(screen.getByText(/No Replay templates yet/i)).toBeTruthy()

    // Save remains disabled — there's no template to pick.
    const saveButton = screen.getByRole('button', { name: /Save trigger rule/i })
    expect(saveButton).toBeDisabled()
  })

  // The disabled-Save hint surfaces the blocking field rather than
  // leaving the button silently gray. Template absence is the only
  // blocker now — Environment is optional, so the hint always
  // names the template gap when Save is disabled.
  it('surfaces a "Pick a Replay template" hint next to Save when no template is selected', async () => {
    mockApiFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => [],
    } as Response)

    render(
      <TriggerRuleEditorModal
        presetRepo={PRESET_REPO}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText(/Pick a Replay template to enable Save/i)).toBeTruthy()
    })
  })
})

describe('TriggerRuleEditorModal — non-GitHub provider placeholder', () => {
  it('shows the unsupported provider message for unknown providers', async () => {
    render(
      <TriggerRuleEditorModal
        presetRepo={{ provider: 'gitlab' as never, integrationId: 'x', repoIdentifier: 'a/b' }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    )
    expect(screen.getByText(/Only GitHub trigger rules can be added/i)).toBeTruthy()
    // Non-GitHub providers don't get the info callout or Environment field.
    expect(screen.queryByTestId('trigger-info-callout')).toBeNull()
    expect(screen.queryByLabelText(/Environment/i)).toBeNull()
  })

  // Save must stay disabled for an
  // unsupported provider even after templates load, so the user
  // doesn't click through to a confusing backend rejection.
  it('keeps Save disabled for an unsupported provider regardless of template state', async () => {
    render(
      <TriggerRuleEditorModal
        presetRepo={{ provider: 'gitlab' as never, integrationId: 'x', repoIdentifier: 'a/b' }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    )
    // Wait for the templates fetch to fire so we know the canSave
    // gate isn't just held by the loading state.
    await waitFor(() => expect(mockApiFetch).toHaveBeenCalled())
    const saveButton = screen.getByRole('button', { name: /Save trigger rule/i })
    expect(saveButton).toBeDisabled()
  })
})
