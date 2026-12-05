/**
 * TriggersSection — empty-rules state inside ReplayTemplateDialog.
 *
 * Covered:
 *   1. Renders the section header.
 *   2. Shows the dashed-border empty-state callout when no rules are
 *      returned (the most common initial state for a new template).
 *   3. Shows the "+ Add trigger rule" button in all states.
 *   4. When rules exist, renders each rule row with its event pill and
 *      repo identifier.
 *
 * We mock `@/lib/api` — no HTTP in unit tests.
 */
import { render as rtlRender, screen, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactElement } from 'react'
// The section now calls useConfirm() (delete-rule confirm), so it
// must render under a ConfirmProvider — same as in the real app.
import { ConfirmProvider } from '@/hooks/useConfirm'
// It also calls useToast() (delete-failure path) → needs ToastProvider.
import { ToastProvider } from '@/hooks/useToast'

/** Render the section under the confirm + toast providers the app mounts at root. */
function render(ui: ReactElement) {
  return rtlRender(
    <ConfirmProvider>
      <ToastProvider>{ui}</ToastProvider>
    </ConfirmProvider>,
  )
}

// ── Module mocks ──────────────────────────────────────────────────────────

const mockListForTemplate = vi.fn()

vi.mock('@/lib/api', () => ({
  triggerRulesAPI: {
    listForTemplate: (...args: unknown[]) => mockListForTemplate(...args),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    listForRepo: vi.fn().mockResolvedValue([]),
  },
}))

// ── Subject ───────────────────────────────────────────────────────────────

import { TriggersSection } from '../TriggersSection'

// ── Tests ─────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks()
})

describe('TriggersSection — empty state', () => {
  it('shows the "no triggers" callout when the template has no rules', async () => {
    mockListForTemplate.mockResolvedValue([])

    render(<TriggersSection templateId="tmpl-1" templateName="Smoke suite" />)

    await waitFor(() => {
      expect(
        screen.getByText(/No triggers configured/i),
      ).toBeTruthy()
    })
  })

  it('renders the section header', async () => {
    mockListForTemplate.mockResolvedValue([])

    render(<TriggersSection templateId="tmpl-1" templateName="Smoke suite" />)

    await waitFor(() => {
      expect(screen.getByText(/Triggers — when this template fires/i)).toBeTruthy()
    })
  })

  it('renders the hint for adding rules from the variant row on the Apps page', async () => {
    // New rules are added from the variant's trigger-rules drawer, opened
    // from its row on the Apps page. The component replaces the old
    // "+ Add trigger rule" button with a hint note.
    mockListForTemplate.mockResolvedValue([])

    render(<TriggersSection templateId="tmpl-1" templateName="Smoke suite" />)

    await waitFor(() => {
      expect(screen.getByText(/To add a rule/i)).toBeTruthy()
      expect(screen.getByText('Apps')).toBeTruthy()
      expect(screen.getByText(/click GitHub deployment rules on the variant/i)).toBeTruthy()
      expect(screen.queryByText(/Workspace Settings/i)).toBeNull()
    })
  })
})

describe('TriggersSection — with rules', () => {
  // Every rule is a deployment_status rule.
  // The fixtures below cover both the with-environment and the
  // any-environment shapes the row component branches on.
  const PREVIEW_RULE = {
    id: 'rule-preview',
    provider: 'github',
    workspaceId: 'ws-1',
    integrationId: 'integ-1',
    repoIdentifier: 'acme/checkout',
    templateId: 'tmpl-1',
    eventType: 'deployment_status',
    environment: 'Preview',
  }

  const ANY_ENV_RULE = {
    id: 'rule-any',
    provider: 'github',
    workspaceId: 'ws-1',
    integrationId: 'integ-1',
    repoIdentifier: 'acme/api',
    templateId: 'tmpl-1',
    eventType: 'deployment_status',
  }

  it('renders one row per rule', async () => {
    mockListForTemplate.mockResolvedValue([PREVIEW_RULE, ANY_ENV_RULE])

    render(<TriggersSection templateId="tmpl-1" templateName="Smoke suite" />)

    await waitFor(() => {
      expect(screen.getByText('acme/checkout')).toBeTruthy()
      expect(screen.getByText('acme/api')).toBeTruthy()
    })
  })

  it('renders the Deploy pill on every row', async () => {
    mockListForTemplate.mockResolvedValue([PREVIEW_RULE, ANY_ENV_RULE])

    render(<TriggersSection templateId="tmpl-1" templateName="Smoke suite" />)

    await waitFor(() => {
      expect(screen.getAllByText('Deploy')).toHaveLength(2)
    })
  })

  it('renders the environment in the row body when the rule has one', async () => {
    mockListForTemplate.mockResolvedValue([PREVIEW_RULE])

    render(<TriggersSection templateId="tmpl-1" templateName="Smoke suite" />)

    await waitFor(() => {
      // "On successful deployments to Preview" — the row body uses the
      // shared helper's prose. Match the canonical fragment rather than
      // the full string.
      expect(
        screen.getByText(/On successful deployments to Preview/),
      ).toBeTruthy()
    })
  })

  it('renders the any-environment row body when the rule has no environment filter', async () => {
    mockListForTemplate.mockResolvedValue([ANY_ENV_RULE])

    render(<TriggersSection templateId="tmpl-1" templateName="Smoke suite" />)

    await waitFor(() => {
      expect(
        screen.getByText(/On every successful deployment/),
      ).toBeTruthy()
    })
  })

  it('does NOT show the empty-state callout when rules exist', async () => {
    mockListForTemplate.mockResolvedValue([PREVIEW_RULE])

    render(<TriggersSection templateId="tmpl-1" templateName="Smoke suite" />)

    await waitFor(() => {
      expect(screen.queryByText(/No triggers configured/i)).toBeNull()
    })
  })
})
