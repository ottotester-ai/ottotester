/**
 * A note that is switched off explains itself on screen.
 *
 * The server now records why every note was removed, but the panel only
 * rendered that text when it was present and labeled all of it
 * "Auto-deactivated". Two things were wrong with that. A note switched
 * off before the server started recording reasons showed nothing at all,
 * which reads as "no explanation needed" rather than "we do not know".
 * And a person can turn a note off from this very panel, so the
 * automatic label was a claim the page could not support.
 *
 * This is a page test rather than a component test because the branch
 * being protected — show the block for any inactive note, not only the
 * ones carrying text — is a fact about this panel. The API, the toast,
 * the confirm dialog and the app context are stubbed; none of them are
 * the subject.
 */
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import type { Hint } from '@/lib/api'

const api = vi.hoisted(() => ({ getByVariant: vi.fn() }))

vi.mock('@/lib/api', async () => {
  // Spread the real module: replacing it outright drops the exports the
  // page's other imports need and the failure surfaces far from here.
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return {
    ...actual,
    hintsAPI: {
      getByVariant: api.getByVariant,
      create: vi.fn(),
      update: vi.fn(),
      deactivate: vi.fn(),
      reactivate: vi.fn(),
      reactivateAll: vi.fn(),
      deletePermanently: vi.fn(),
      deleteAllByVariant: vi.fn(),
    },
  }
})

vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({ selectedVariantId: 'v-1' }),
}))
vi.mock('@/hooks/useToast', () => ({ useToast: () => vi.fn() }))
vi.mock('@/hooks/useConfirm', () => ({ useConfirm: () => async () => true }))
vi.mock('@/hooks/useUserTimezone', () => ({ useUserTimezone: () => 'UTC' }))

const { default: Hints } = await import('@/pages/Hints')

/** A hint row with only the fields this panel reads set meaningfully. */
function hint(over: Partial<Hint>): Hint {
  return {
    id: 'h1',
    variantId: 'v-1',
    category: 'selector',
    source: 'analyzer',
    pattern: 'Wait for the results table before asserting',
    confirmationCount: 1,
    failureCount: 0,
    injectedCount: 0,
    adoptedCount: 0,
    effectiveCount: 0,
    efficacyRate: 0,
    bucket: 'unrated',
    adoptionRate: null,
    healAdoptionRate: null,
    generatorAdoptionRate: null,
    active: false,
    createdAt: new Date('2026-01-01T00:00:00Z').toISOString(),
    ...over,
  } as Hint
}

async function open(h: Hint): Promise<void> {
  // The status filter persists and defaults to active, which would hide
  // every note this suite is about.
  localStorage.setItem('hints-filter-status', JSON.stringify('all'))
  api.getByVariant.mockResolvedValue([h])
  render(<MemoryRouter><Hints /></MemoryRouter>)
  await userEvent.click(await screen.findByText(h.pattern as string))
}

beforeEach(() => {
  localStorage.clear()
  api.getByVariant.mockReset()
})

describe('a note that is switched off', () => {
  it('shows the recorded reason', async () => {
    await open(hint({ deactivationReason: 'Removed to make room at the 100-note limit. It scored 0.42, among the lowest of the notes on file.' }))
    expect(screen.getByText('Why it was turned off')).toBeInTheDocument()
    expect(
      screen.getByText('Removed to make room at the 100-note limit. It scored 0.42, among the lowest of the notes on file.'),
    ).toBeInTheDocument()
  })

  it('says the reason is unknown when none was recorded', async () => {
    // The 45 notes already switched off with nothing stored. Before this
    // change the panel rendered no block at all for them.
    await open(hint({ deactivationReason: undefined }))
    expect(screen.getByText('Why it was turned off')).toBeInTheDocument()
    expect(screen.getByText(/Unknown\./)).toBeInTheDocument()
  })

  it('does not call every removal automatic', async () => {
    await open(hint({ deactivationReason: 'Turned off from the Agent Memory screen by alice@example.com' }))
    expect(screen.queryByText('Auto-deactivated')).not.toBeInTheDocument()
  })
})

describe('a note that is on', () => {
  it('shows no removal reason at all', async () => {
    // Including one carrying a stale reason from a previous removal:
    // the block keys off the flag, so a live note never claims to have
    // been removed even if the text outlives its state.
    await open(hint({ active: true, deactivationReason: 'Removed to make room at the 100-note limit.' }))
    expect(screen.queryByText('Why it was turned off')).not.toBeInTheDocument()
    // Asserted on the text as well as the label, so the guarantee holds
    // however the block is titled.
    expect(screen.queryByText('Removed to make room at the 100-note limit.')).not.toBeInTheDocument()
  })
})

describe('the list of entries', () => {
  it('marks the entry shown on the right as pressed', async () => {
    const h = hint({ deactivationReason: 'x' })
    await open(h)
    const entry = screen.getAllByText(h.pattern as string).map((e) => e.closest('[aria-pressed]')).find(Boolean)!
    expect(entry).toHaveAttribute('aria-pressed', 'true')
  })
})
