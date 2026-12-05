/**
 * PromptsPage — per-agent collapsible rows, search, and the
 * refiner-visibility regression guard.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    // Keep the REAL `ADMIN_PROMPT_TYPES` (do not hardcode a copy): the page
    // groups rows by that list, so a type the backend seeds but this list
    // omits is filtered out and invisible. A hardcoded mock list would hide
    // exactly that regression — it is what hid `refiner.system`.
    // Override only the network clients below.
    adminPromptsAPI: { ...actual.adminPromptsAPI, list: vi.fn() },
    adminModelVerificationAPI: {
      list: vi.fn().mockResolvedValue({ targets: [], anyNotWorking: false }),
      verify: vi.fn(),
      runAllNow: vi.fn(),
    },
  }
})

const { adminPromptsAPI } = await import('@/lib/api')
const { PromptsPage } = await import('../index')
const listMock = adminPromptsAPI.list as ReturnType<typeof vi.fn>

// Mirrors AdminPromptListRow — the lightweight shape the list endpoint
// returns (no `comments` array; has `commentCount` + `activeVersion`).
const SAMPLE = [
  {
    _id: 'p-1', name: 'planner.system', type: 'planner', tags: ['stable'],
    activeVersionId: 'v-1', activeVersion: 8, nextVersion: 9, commentCount: 1,
    createdAt: '2026-04-20T00:00:00Z', updatedAt: '2026-05-17T18:00:00Z',
  },
  {
    _id: 'p-2', name: 'generator.system', type: 'generator', tags: [],
    activeVersionId: 'v-2', activeVersion: 12, nextVersion: 13, commentCount: 0,
    createdAt: '2026-04-20T00:00:00Z', updatedAt: '2026-05-16T18:00:00Z',
  },
  {
    _id: 'p-3', name: 'healer.system', type: 'healer', tags: ['stable'],
    // Rollback case: activeVersion < nextVersion - 1 (rolled back v6 → v3).
    activeVersionId: 'v-3', activeVersion: 3, nextVersion: 7, commentCount: 0,
    createdAt: '2026-04-20T00:00:00Z', updatedAt: '2026-05-15T18:00:00Z',
  },
  {
    // A refiner-type row. Its group renders only if 'refiner' is in
    // the real ADMIN_PROMPT_TYPES; drop it and the regression test fails.
    _id: 'p-4', name: 'refiner.system', type: 'refiner', tags: [],
    activeVersionId: 'v-4', activeVersion: 1, nextVersion: 2, commentCount: 0,
    createdAt: '2026-08-01T00:00:00Z', updatedAt: '2026-08-01T00:00:00Z',
  },
  {
    // A shared-type row, expected in its own "Shared rules" group.
    _id: 'p-5', name: 'shared.playwrightCodeRules', type: 'shared', tags: ['stable'],
    activeVersionId: 'v-5', activeVersion: 7, nextVersion: 8, commentCount: 0,
    usedBy: ['generator', 'healer'],
    createdAt: '2026-04-20T00:00:00Z', updatedAt: '2026-07-30T18:00:00Z',
  },
  {
    // A dedupJudge-type row, expected in its own "Deduper" group.
    _id: 'p-6', name: 'dedup.judge', type: 'dedupJudge', tags: [],
    activeVersionId: 'v-6', activeVersion: 1, nextVersion: 2, commentCount: 0,
    createdAt: '2026-08-27T00:00:00Z', updatedAt: '2026-08-27T00:00:00Z',
  },
]

function renderPage() {
  return render(<MemoryRouter><PromptsPage /></MemoryRouter>)
}

beforeEach(() => {
  listMock.mockReset()
})

describe('PromptsPage', () => {
  it('shows one collapsed row per agent group, prompts hidden until expanded', async () => {
    listMock.mockResolvedValueOnce(SAMPLE)
    renderPage()
    await waitFor(() => expect(screen.getByText('Planner')).toBeInTheDocument())
    expect(screen.getByText('Generator')).toBeInTheDocument()
    expect(screen.getByText('Healer')).toBeInTheDocument()
    // Collapsed by default — the prompt names aren't rendered yet.
    expect(screen.queryByText('planner.system')).not.toBeInTheDocument()
  })

  it('shows the advanced-settings caution note', async () => {
    listMock.mockResolvedValueOnce(SAMPLE)
    renderPage()
    await waitFor(() => expect(screen.getByText('Planner')).toBeInTheDocument())
    expect(screen.getByText(/These are advanced settings/i)).toBeInTheDocument()
  })

  it('expanding an agent row reveals its prompts', async () => {
    const user = userEvent.setup()
    listMock.mockResolvedValueOnce(SAMPLE)
    renderPage()
    await waitFor(() => expect(screen.getByText('Planner')).toBeInTheDocument())
    expect(screen.queryByText('planner.system')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Planner/ }))
    expect(screen.getByText('planner.system')).toBeInTheDocument()
  })

  it('renders a Refiner group (regression: ADMIN_PROMPT_TYPES must include refiner)', async () => {
    listMock.mockResolvedValueOnce(SAMPLE)
    renderPage()
    // The Refiner group only renders if 'refiner' is in the real
    // ADMIN_PROMPT_TYPES the page groups by — that was a past bug.
    await waitFor(() => expect(screen.getByText('Refiner')).toBeInTheDocument())
  })

  it('puts shared prompts in their own Shared rules group', async () => {
    listMock.mockResolvedValueOnce(SAMPLE)
    renderPage()
    await waitFor(() => expect(screen.getByText('Shared rules')).toBeInTheDocument())
  })

  it('names the agents each shared block is used by, and "No agents" when none', async () => {
    const user = userEvent.setup()
    listMock.mockResolvedValueOnce([...SAMPLE, {
      _id: 'p-7', name: 'shared.madeByHand', type: 'shared', tags: [],
      activeVersionId: 'v-7', activeVersion: 1, nextVersion: 2, commentCount: 0, usedBy: [],
      createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
    }])
    renderPage()
    await waitFor(() => expect(screen.getByText('Shared rules')).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: /Shared rules/ }))
    expect(screen.getByText('Used by')).toBeInTheDocument()
    const codeRules = screen.getByText('shared.playwrightCodeRules').closest('a')!
    expect(codeRules).toHaveTextContent('Generator')
    expect(codeRules).toHaveTextContent('Healer')
    expect(screen.getByText('shared.madeByHand').closest('a')).toHaveTextContent('No agents')
  })

  it('says which agents couldn\'t be read, when one\'s prompt can\'t be built', async () => {
    const user = userEvent.setup()
    listMock.mockResolvedValueOnce(SAMPLE.map(r => (r.type === 'shared' ? { ...r, usedBy: ['generator'], usedByUnread: ['healer'] } : r)))
    renderPage()
    await waitFor(() => expect(screen.getByText('Shared rules')).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: /Shared rules/ }))
    expect(screen.getByText('shared.playwrightCodeRules').closest('a')).toHaveTextContent("Couldn't read: Healer")
  })

  it('adds no Used by column to an agent\'s own group', async () => {
    const user = userEvent.setup()
    listMock.mockResolvedValueOnce(SAMPLE)
    renderPage()
    await waitFor(() => expect(screen.getByText('Planner')).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: /Planner/ }))
    expect(screen.getByText('planner.system')).toBeInTheDocument()
    expect(screen.queryByText('Used by')).not.toBeInTheDocument()
  })

  it('renders a Deduper group for the dedup.judge prompt, not under Planner', async () => {
    listMock.mockResolvedValueOnce(SAMPLE)
    renderPage()
    // Renders only if 'dedupJudge' is in ADMIN_PROMPT_TYPES + TYPE_LABEL — i.e.
    // the prompt moved off the Planner group into its own Deduper group.
    await waitFor(() => expect(screen.getByText('Deduper')).toBeInTheDocument())
  })

  it('search narrows to matching groups and auto-expands them', async () => {
    const user = userEvent.setup()
    listMock.mockResolvedValueOnce(SAMPLE)
    renderPage()
    await waitFor(() => expect(screen.getByText('Planner')).toBeInTheDocument())
    await user.type(screen.getByLabelText('Search'), 'planner')
    // A matching group auto-expands so the result shows without a click.
    expect(screen.getByText('planner.system')).toBeInTheDocument()
    // Non-matching groups drop out entirely.
    expect(screen.queryByText('Generator')).not.toBeInTheDocument()
    expect(screen.queryByText('generator.system')).not.toBeInTheDocument()
  })

  it('renders empty state when API returns no prompts', async () => {
    listMock.mockResolvedValueOnce([])
    renderPage()
    await waitFor(() => {
      expect(screen.getByText(/No prompts yet/)).toBeInTheDocument()
    })
  })

  it('renders the active version from the API field, not nextVersion - 1 (rollback regression)', async () => {
    const user = userEvent.setup()
    listMock.mockResolvedValueOnce(SAMPLE)
    renderPage()
    await waitFor(() => expect(screen.getByText('Healer')).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: /Healer/ }))
    // healer.system rolled back: active=v3, nextVersion=7. The OLD
    // `nextVersion - 1` formula would render "v6" — wrong; active is v3.
    expect(screen.getByText('v3')).toBeInTheDocument()
    expect(screen.queryByText('v6')).not.toBeInTheDocument()
  })

  it('surfaces load error', async () => {
    listMock.mockRejectedValueOnce(new Error('boom'))
    renderPage()
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('boom')
    })
  })
})
