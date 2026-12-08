/**
 * The Plan and Script review badges (`ReviewBadge`) and the drawer they
 * open (`ReviewDrawer`): the color each tone takes, with no dot, the
 * tooltip's words (every score alike, a missing one as "Not scored for this
 * test", a failed repair's reason, and a script with several tests shown by
 * its first), that pressing a badge in a row opens the review and not the
 * row, and what the drawer shows for the plan, the script as written, a
 * repair, and a script with several tests.
 */
import userEvent from '@testing-library/user-event'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { ReviewBadge } from '../ReviewBadge'
import { TestsSidebar } from '../TestsSidebar'
import { PREREQUISITE_CASES } from '../../__tests__/prerequisiteCases'
import type { ReviewBlock, ReviewDetail, TestReviewBadges } from '@/lib/api'
import { closeLayerWithEscape, waitForLayerFocus } from '@/__tests__/popupLayer'

vi.mock('../DiffPane', () => ({
  DiffPane: (p: { original: string; modified: string; originalLabel: string; modifiedLabel: string }) => (
    <div data-testid="diff">{`${p.originalLabel}: ${p.original} | ${p.modifiedLabel}: ${p.modified}`}</div>
  ),
}))
const api = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock('@/lib/api', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@/lib/api')),
  testReviewsAPI: { get: api.get, badges: vi.fn() },
}))
const { ReviewDrawer } = await import('../ReviewDrawer')

describe('ReviewBadge', () => {
  it('takes the shared status tone for each band, with no dot', () => {
    const tones = { good: 'bg-green-100', fair: 'bg-amber-100', poor: 'bg-red-100', none: 'bg-muted' } as const
    for (const [tone, cls] of Object.entries(tones)) {
      const { unmount } = render(<ReviewBadge label="Script" badge={{ tone: tone as never, tip: 'x' }} />)
      const badge = screen.getByText('Script')
      expect(badge.className).toContain(cls)
      expect(badge.textContent).toBe('Script')
      unmount()
    }
  })

  it('carries its tooltip, and opens only when there is a review behind it', () => {
    const onOpen = vi.fn()
    const { rerender } = render(<ReviewBadge label="Plan" badge={{ tone: 'none', tip: 'Plan not reviewed yet.' }} onOpen={onOpen} />)
    expect(screen.queryByRole('button', { name: /Plan:/ })).toBeNull()
    rerender(<ReviewBadge label="Plan" badge={{ tone: 'fair', kind: 'plan', scores: [{ id: 'oracleQuality', score: 2 }] }} onOpen={onOpen} />)
    fireEvent.click(screen.getByRole('button', { name: 'Plan: Plan review. Strong checks 2 out of 4.' }))
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it('opens a review with no usable scores, gray', () => {
    const onOpen = vi.fn()
    render(<ReviewBadge label="Plan" badge={{ tone: 'none', kind: 'plan', scores: [{ id: 'objectiveCompletion', score: null }, { id: 'oracleQuality', score: null }] }} onOpen={onOpen} />)
    const badge = screen.getByRole('button', { name: 'Plan: Plan review. Covers test objective, not scored for this test, Strong checks, not scored for this test.' })
    expect(badge.className).toContain('bg-muted')
    fireEvent.click(badge)
    expect(onOpen).toHaveBeenCalledTimes(1)
  })
})

describe("ReviewBadge's tooltip", () => {
  const scores = [
    { id: 'behaviorCorrectness', score: 1 },
    { id: 'assertionQuality', score: 1 }, { id: 'locatorStrategy', score: 4 }, { id: 'flakeResistance', score: 3 }, { id: 'maintainability', score: 3 },
  ]

  /** The open tooltip's box, found by its title. */
  async function tipBox(title: string) {
    return (await screen.findByText(title)).parentElement!
  }
  const rows = (box: HTMLElement) => [...box.querySelectorAll('dt')].map((d, i) => `${d.textContent}: ${box.querySelectorAll('dd')[i]!.textContent}`)

  it('titles a script review plainly and lists every score by its Analytics name, none in bold', async () => {
    render(<ReviewBadge label="Script" badge={{ tone: 'fair', kind: 'written', scores }} />)
    fireEvent.focus(screen.getByText('Script'))
    const box = await tipBox('Script review')
    expect(rows(box)).toEqual(['Covers test objective: 1 out of 4', 'Strong checks: 1 out of 4', 'Finds elements reliably: 4 out of 4', 'Reliable on re-runs: 3 out of 4', 'Easy to maintain: 3 out of 4'])
    expect(box.querySelectorAll('.font-bold')).toHaveLength(0)
    // The title and the rows, and no line under them.
    expect([...box.children].map(c => c.tagName)).toEqual(['DIV', 'DL'])
    expect(screen.getByLabelText('Script: Script review. Covers test objective 1 out of 4, Strong checks 1 out of 4, Finds elements reliably 4 out of 4, Reliable on re-runs 3 out of 4, Easy to maintain 3 out of 4.')).toBeTruthy()
  })

  it('shows a missing score as not scored, in the tooltip and to a screen reader, and a 0 as 0 out of 4', async () => {
    render(<ReviewBadge label="Plan" badge={{ tone: 'fair', kind: 'plan', scores: [{ id: 'objectiveCompletion', score: null }, { id: 'oracleQuality', score: 0 }, { id: 'stepExecutability', score: 4 }] }} />)
    fireEvent.focus(screen.getByText('Plan'))
    const box = await tipBox('Plan review')
    expect(rows(box)).toEqual(['Covers test objective: Not scored for this test', 'Strong checks: 0 out of 4', 'Steps can run: 4 out of 4'])
    expect(within(box).queryByText(/whole plan/i)).toBeNull()
    expect(screen.getByLabelText('Plan: Plan review. Covers test objective, not scored for this test, Strong checks 0 out of 4, Steps can run 4 out of 4.')).toBeTruthy()
  })

  it("says why a failed repair is red, under the plain title", async () => {
    render(<ReviewBadge label="Script" badge={{ tone: 'poor', kind: 'repair', failedRepair: 'The latest repair removed or skipped a test.', scores: [{ id: 'intentPreservation', score: 4 }, { id: 'patchMinimality', score: 3 }, { id: 'oraclePreservation', score: 3 }, { id: 'repairCorrectness', score: 4 }] }} />)
    fireEvent.focus(screen.getByText('Script'))
    const box = await tipBox('Script review')
    expect(within(box).getByText('The latest repair removed or skipped a test.')).toBeTruthy()
    expect(rows(box)).toEqual(['Covers test objective: 4 out of 4', 'Makes the smallest needed change: 3 out of 4', 'Checks not weakened: 3 out of 4', 'Fixes the real cause: 4 out of 4'])
    expect(screen.getByLabelText(/^Script: Script review\. The latest repair removed or skipped a test\. Covers test objective 4 out of 4/)).toBeTruthy()
  })

  it("shows only a script's first test, under its name, then how many there are", async () => {
    render(<ReviewBadge label="Script" badge={{ tone: 'fair', kind: 'written', scores, tests: 12, testName: 'Filter by status' }} />)
    fireEvent.focus(screen.getByText('Script'))
    const box = await tipBox('Script review')
    expect(within(box).getByText('Filter by status')).toBeTruthy()
    expect(box.querySelectorAll('dt')).toHaveLength(5)
    expect(within(box).getByText('This script has 12 tests. Open the review to see them all.')).toBeTruthy()
    expect(screen.getByLabelText(/^Script: Script review\. Filter by status: Covers test objective 1 out of 4, .* Easy to maintain 3 out of 4\. This script has 12 tests\. Open the review to see them all\.$/)).toBeTruthy()
  })

  it('names no test and gives no count for a script with one test', async () => {
    render(<ReviewBadge label="Script" badge={{ tone: 'fair', kind: 'written', scores }} />)
    fireEvent.focus(screen.getByText('Script'))
    const box = await tipBox('Script review')
    expect(within(box).queryByText(/This script has/)).toBeNull()
  })

  it('shows only the sentence when there is no current review', async () => {
    render(<ReviewBadge label="Plan" badge={{ tone: 'none', kind: 'plan', tip: "Plan changed since OttoTester's review." }} />)
    fireEvent.focus(screen.getByText('Plan'))
    expect(await screen.findByText("Plan changed since OttoTester's review.")).toBeTruthy()
    expect(screen.queryByText('Plan review')).toBeNull()
  })
})

describe("the badges on a test's row", () => {
  const reviewsFor = (id: string): Record<string, TestReviewBadges> => ({
    [id]: { plan: { tone: 'good', kind: 'plan', scores: [{ id: 'oracleQuality', score: 4 }] }, script: { tone: 'poor', kind: 'written', scores: [{ id: 'behaviorCorrectness', score: 1 }] } },
  })

  it('shows Plan and Script on every row, with no dot, and pressing one opens the review, not the test', () => {
    const onSelect = vi.fn()
    const onOpenReview = vi.fn()
    const first = PREREQUISITE_CASES[0]!
    render(
      <MemoryRouter>
        <TestsSidebar
          cases={PREREQUISITE_CASES} suites={[] as never} scriptByCaseId={{}} selection={null} groupBy="none" sortBy="priority"
          onSelect={onSelect} onGroupByChange={vi.fn()} onSortChange={vi.fn()} onRenameSuite={vi.fn()} onDeleteSuite={vi.fn()}
          reviewsByCaseId={reviewsFor(first.id)}
          onOpenReview={onOpenReview}
        />
      </MemoryRouter>,
    )
    expect(screen.getAllByText('Plan')).toHaveLength(PREREQUISITE_CASES.length)
    expect(screen.queryByText(/●/)).toBeNull()
    const row = screen.getByTitle(first.name).closest('[id^="test-row-"]')! as HTMLElement
    const script = within(row).getByRole('button', { name: 'Script: Script review. Covers test objective 1 out of 4.' })
    // The badge is a button of its own, never inside the row's button.
    expect(script.parentElement!.closest('button')).toBeNull()
    fireEvent.click(script)
    expect(onOpenReview).toHaveBeenCalledWith(first.id, 'script')
    expect(onSelect).not.toHaveBeenCalled()
  })

  it("the row is still picked as one: its button by keyboard, and a click anywhere on it but the badges", async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    const onOpenReview = vi.fn()
    const first = PREREQUISITE_CASES[0]!
    render(
      <MemoryRouter>
        <TestsSidebar
          cases={PREREQUISITE_CASES} suites={[] as never} scriptByCaseId={{}} selection={null} groupBy="none" sortBy="priority"
          onSelect={onSelect} onGroupByChange={vi.fn()} onSortChange={vi.fn()} onRenameSuite={vi.fn()} onDeleteSuite={vi.fn()}
          reviewsByCaseId={reviewsFor(first.id)}
          onOpenReview={onOpenReview}
        />
      </MemoryRouter>,
    )
    // The row's button carries the test's name and says whether it's picked.
    const pick = screen.getByRole('button', { name: first.name })
    expect(pick).toHaveAttribute('aria-pressed', 'false')
    pick.focus()
    await user.keyboard('{Enter}')
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect).toHaveBeenLastCalledWith({ kind: 'test', id: first.id })
    // A click on the row's text picks it too, once.
    await user.click(screen.getByTitle(first.name))
    expect(onSelect).toHaveBeenCalledTimes(2)
    // A press on a badge opens the review and picks nothing.
    const row = screen.getByTitle(first.name).closest('[id^="test-row-"]')! as HTMLElement
    await user.click(within(row).getByRole('button', { name: /^Plan:/ }))
    expect(onOpenReview).toHaveBeenCalledWith(first.id, 'plan')
    expect(onSelect).toHaveBeenCalledTimes(2)
  })
})

describe('ReviewDrawer', () => {
  const base = { testName: 'Apply a discount code', reviewedAt: '2026-11-29T10:00:00Z', current: true }
  async function open(detail: ReviewDetail, which: 'plan' | 'script' = 'script', onClose = vi.fn()) {
    api.get.mockResolvedValueOnce(detail)
    render(<ReviewDrawer open={{ testCaseId: 'tc-1', which }} onClose={onClose} />)
    await waitFor(() => expect(screen.getByRole('heading', { name: detail.testName })).toBeTruthy())
  }

  const written = (over: Partial<ReviewBlock> = {}): ReviewBlock => ({
    testName: 'Apply a discount code', context: {}, rules: ['A check passes on any page.'],
    scores: [
      { id: 'behaviorCorrectness', score: 1, fields: { actionPerformed: 'Adds a mug.', behaviorEvidence: 'Its only check passes on any page.' } },
      { id: 'assertionQuality', score: 1, fields: { strongestAssertion: "expect(page.locator('body')).toBeVisible()" } },
      { id: 'locatorStrategy', score: 4, fields: { locatorEvidence: 'Roles throughout.' } },
      { id: 'flakeResistance', score: 3, fields: { flakeEvidence: 'No fixed waits.' } },
      { id: 'maintainability', score: 3, fields: { maintainabilityEvidence: 'Short steps.' } },
    ],
    ...over,
  })
  const sections = () => screen.getAllByRole('region').map(r => r.getAttribute('aria-label'))

  it('titles a script review plainly, puts no score in its header, and shows every score in its own section with its words', async () => {
    await open({ ...base, kind: 'written', blocks: [written()] })
    expect(screen.getByText('Script review')).toBeTruthy()
    expect(screen.getByText(/^Reviewed .*, when the script was written$/)).toBeTruthy()
    expect(screen.queryByText(/Scored \d out of 4/)).toBeNull()
    expect(screen.queryByText('Sets the badge color')).toBeNull()
    expect(sections()).toEqual(['Covers test objective', 'Strong checks', 'Finds elements reliably', 'Reliable on re-runs', 'Easy to maintain'])
    const covers = screen.getByRole('region', { name: 'Covers test objective' })
    expect(within(covers).getByText('● 1 out of 4')).toBeTruthy()
    for (const label of ['What the test does', 'Whether that proves it works']) expect(within(covers).getByText(label)).toBeTruthy()
    expect(within(screen.getByRole('region', { name: 'Reliable on re-runs' })).getByText('No fixed waits.')).toBeTruthy()
    expect(screen.getByText("What OttoTester's rules found")).toBeTruthy()
    expect(screen.getByText('A check passes on any page.')).toBeTruthy()
  })

  it("keeps each test of a script with several apart, under its own name, with no scores in the header", async () => {
    await open({ ...base, testName: 'Leave requests', kind: 'written', blocks: [written({ testName: 'Filter by status' }), written({ testName: 'Approve a request', rules: [] })] })
    expect(screen.getByRole('heading', { name: 'Filter by status' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Approve a request' })).toBeTruthy()
    expect(screen.getAllByRole('region', { name: 'Covers test objective' })).toHaveLength(2)
    expect(screen.getAllByText('A check passes on any page.')).toHaveLength(1)
    expect(screen.queryByText(/Scored \d out of 4/)).toBeNull()
  })

  it('names no test above the scores of a script with one test', async () => {
    await open({ ...base, kind: 'written', blocks: [written({ testName: 'Only test' })] })
    expect(screen.queryByText('Only test')).toBeNull()
  })

  it("says why a failed repair is red, shows its failure, each score with a rule's reason under the one it marked down, and the lines it changed", async () => {
    await open({
      ...base, kind: 'repair', failedRepair: 'The test still failed after the latest repair.',
      blocks: [{
        testName: 'Apply a discount code',
        context: { failureContext: 'The alert text changed.', postHealFailureDiagnosis: 'Still times out.' },
        scores: [
          { id: 'intentPreservation', score: 2, fields: { intentEvidence: 'Still pays.' } },
          { id: 'patchMinimality', score: 4, fields: { patchEvidence: 'One line.' } },
          { id: 'oraclePreservation', score: 0, fields: { oracleEvidence: 'The repair removed the check.' }, capReason: 'The repair removed a check the plan asks for.' },
          { id: 'repairCorrectness', score: 3, fields: { repairEvidence: 'Changed the line.' } },
        ],
        rules: ['1 check fewer than before the repair.'],
      }],
      diff: { before: 'old', after: 'new' },
    })
    expect(screen.getByText('Script review')).toBeTruthy()
    expect(screen.getByText(/^Reviewed .*, after the latest repair$/)).toBeTruthy()
    expect(screen.getByText('The test still failed after the latest repair. This review shows red whatever its scores.')).toBeTruthy()
    for (const label of ['The failure it repaired', 'Why it still fails']) expect(screen.getByText(label)).toBeTruthy()
    expect(sections()).toEqual(['Covers test objective', 'Makes the smallest needed change', 'Checks not weakened', 'Fixes the real cause'])
    expect(within(screen.getByRole('region', { name: 'Checks not weakened' })).getByText('Marked down by a fixed rule: The repair removed a check the plan asks for.')).toBeTruthy()
    expect(screen.getAllByText(/Marked down by a fixed rule/)).toHaveLength(1)
    expect(screen.getByText('1 check fewer than before the repair.')).toBeTruthy()
    expect(screen.getByTestId('diff').textContent).toBe('Before the repair: old | Now: new')
  })

  it("keeps a failed repair's reason but doesn't say it shows red once its script changed, since its badge is gray", async () => {
    await open({ ...base, current: false, kind: 'repair', failedRepair: 'The latest repair removed or skipped a test.', blocks: [written()] })
    expect(screen.getByText('The latest repair removed or skipped a test.')).toBeTruthy()
    expect(screen.queryByText(/shows red whatever its scores/)).toBeNull()
    expect(screen.getByText(/script has changed since this review/)).toBeTruthy()
  })

  it("shows the plan's scores with their words, a missing one as not scored, and when the steps changed", async () => {
    await open({
      ...base, current: false, kind: 'plan',
      blocks: [{
        testName: 'Apply a discount code', rules: [],
        context: {},
        scores: [
          { id: 'objectiveCompletion', score: null, fields: {} },
          { id: 'oracleQuality', score: 2, fields: { strongestExpect: 'The total shows.', faultCheck: 'No check would fail.' } },
          { id: 'stepExecutability', score: 4, fields: { representativeStep: 'Enter SAVE10.' } },
        ],
      }],
    }, 'plan')
    expect(screen.getByText('Plan review')).toBeTruthy()
    expect(screen.getByText(/^Reviewed .*, when the test was planned$/)).toBeTruthy()
    expect(sections()).toEqual(['Covers test objective', 'Strong checks', 'Steps can run'])
    const objective = within(screen.getByRole('region', { name: 'Covers test objective' }))
    expect(objective.getByText('Not scored for this test')).toBeTruthy()
    expect(objective.queryByText(/out of 4/)).toBeNull()
    for (const label of ['The step that matters', 'Its strongest check', 'The fault check']) expect(screen.getByText(label)).toBeTruthy()
    expect(screen.queryByText(/whole plan/i)).toBeNull()
    expect(screen.queryByText("What OttoTester's rules found")).toBeNull()
    expect(screen.getByText(/steps have changed since this review/)).toBeTruthy()
  })

  it('closes with Escape', async () => {
    const onClose = vi.fn()
    await open({ ...base, kind: 'written', blocks: [written()] }, 'script', onClose)
    await waitForLayerFocus(() => screen.queryByRole('dialog'))
    await closeLayerWithEscape(() => (onClose.mock.calls.length ? null : screen.queryByRole('dialog')))
    expect(onClose).toHaveBeenCalled()
  })
})

describe('the sidebar grouped by suite', () => {
  const [a, b] = PREREQUISITE_CASES
  const suites = [
    { id: 's1', applicationId: 'app', variantId: 'v', name: 'Smoke', testCaseIds: [a!.id, b!.id] },
    { id: 's2', applicationId: 'app', variantId: 'v', name: 'Nightly', testCaseIds: [a!.id] },
  ]
  function renderGrouped() {
    return render(
      <MemoryRouter>
        <TestsSidebar
          cases={[a!, b!]} suites={suites as never} scriptByCaseId={{}} selection={null} groupBy="suite" sortBy="priority"
          onSelect={vi.fn()} onGroupByChange={vi.fn()} onSortChange={vi.fn()} onRenameSuite={vi.fn()} onDeleteSuite={vi.fn()}
          onOpenReview={vi.fn()}
        />
      </MemoryRouter>,
    )
  }

  it('gives each copy of a test in two suites its own description', () => {
    renderGrouped()
    const picks = screen.getAllByRole('button', { name: a!.name })
    expect(picks).toHaveLength(2)
    const ids = picks.map((p) => p.getAttribute('aria-describedby'))
    expect(new Set(ids).size).toBe(2)
    // Each points at the row it sits in.
    for (const p of picks) expect(document.getElementById(p.getAttribute('aria-describedby')!)!.parentElement).toBe(p.parentElement)
  })

  it("a group's chevron shows and hides its tests, and names the list it controls", async () => {
    const user = userEvent.setup()
    renderGrouped()
    const chevron = screen.getByRole('button', { name: 'Collapse Nightly' })
    expect(chevron).toHaveAttribute('aria-expanded', 'true')
    expect(document.getElementById(chevron.getAttribute('aria-controls')!)).toBeTruthy()
    expect(screen.getAllByRole('button', { name: a!.name })).toHaveLength(2)
    await user.click(chevron)
    expect(screen.getByRole('button', { name: 'Expand Nightly' })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getAllByRole('button', { name: a!.name })).toHaveLength(1)
  })
})
