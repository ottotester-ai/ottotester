/**
 * The Plan and Script review badges (`ReviewBadge`) and the drawer they
 * open (`ReviewDrawer`): the color each score band takes, the tooltip's
 * words, that pressing a badge in a row opens the review and not the row,
 * and what the drawer shows for the plan, the script as written and a
 * repair.
 */
import userEvent from '@testing-library/user-event'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { ReviewBadge } from '../ReviewBadge'
import { TestsSidebar } from '../TestsSidebar'
import { PREREQUISITE_CASES } from '../../__tests__/prerequisiteCases'
import type { ReviewBlock, ReviewDetail } from '@/lib/api'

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
  it('takes the shared status tone for each band, with the dot in the text', () => {
    const tones = { good: 'bg-green-100', fair: 'bg-amber-100', poor: 'bg-red-100', none: 'bg-muted' } as const
    for (const [tone, cls] of Object.entries(tones)) {
      const { unmount } = render(<ReviewBadge label="Script" badge={{ tone: tone as never, tip: 'x' }} />)
      expect(screen.getByText('● Script').className).toContain(cls)
      unmount()
    }
  })

  it('carries its tooltip, and opens only when there is a review behind it', () => {
    const onOpen = vi.fn()
    const { rerender } = render(<ReviewBadge label="Plan" badge={{ tone: 'none', tip: 'Plan not reviewed yet.' }} onOpen={onOpen} />)
    expect(screen.queryByRole('button', { name: /Plan:/ })).toBeNull()
    rerender(<ReviewBadge label="Plan" badge={{ tone: 'fair', score: 2, kind: 'plan', scores: [{ id: 'oracleQuality', score: 2, setsColour: true }] }} onOpen={onOpen} />)
    fireEvent.click(screen.getByRole('button', { name: 'Plan: Plan review. Strong checks 2 out of 4' }))
    expect(onOpen).toHaveBeenCalledTimes(1)
  })
})

describe("ReviewBadge's tooltip", () => {
  const scores = [
    { id: 'behaviorCorrectness', score: 1, setsColour: true },
    { id: 'assertionQuality', score: 1 }, { id: 'locatorStrategy', score: 4 }, { id: 'flakeResistance', score: 3 }, { id: 'maintainability', score: 3 },
  ]

  /** The open tooltip's box, found by its title. */
  async function tipBox(title: string) {
    return (await screen.findByText(title)).parentElement!
  }
  const rows = (box: HTMLElement) => [...box.querySelectorAll('dt')].map((d, i) => `${d.textContent}: ${box.querySelectorAll('dd')[i]!.textContent}`)

  it('names the script review and lists every score by its Analytics name, the color one in bold, and nothing under them', async () => {
    render(<ReviewBadge label="Script" badge={{ tone: 'poor', score: 1, kind: 'written', scores, blocks: 1 }} />)
    fireEvent.focus(screen.getByText('● Script'))
    const box = await tipBox('Script review, as written')
    expect(rows(box)).toEqual(['Covers test objective: 1 out of 4', 'Strong checks: 1 out of 4', 'Finds elements reliably: 4 out of 4', 'Reliable on re-runs: 3 out of 4', 'Easy to maintain: 3 out of 4'])
    expect([...box.querySelectorAll('dt.font-bold')].map(d => d.textContent)).toEqual(['Covers test objective'])
    // The title and the rows, and no line under them.
    expect([...box.children].map(c => c.tagName)).toEqual(['DIV', 'DL'])
    expect(box.querySelector('p')).toBeNull()
    expect(screen.getByLabelText('Script: Script review, as written. Covers test objective 1 out of 4, Strong checks 1 out of 4, Finds elements reliably 4 out of 4, Reliable on re-runs 3 out of 4, Easy to maintain 3 out of 4')).toBeTruthy()
  })

  it('names the plan review, with a 0 score read as 0 out of 4', async () => {
    render(<ReviewBadge label="Plan" badge={{ tone: 'poor', score: 0, kind: 'plan', scores: [{ id: 'objectiveCompletion', score: 0, setsColour: true }, { id: 'oracleQuality', score: 3 }, { id: 'stepExecutability', score: 4 }] }} />)
    fireEvent.focus(screen.getByText('● Plan'))
    const box = await tipBox('Plan review')
    expect(rows(box)).toEqual(['Covers test objective: 0 out of 4', 'Strong checks: 3 out of 4', 'Steps can run: 4 out of 4'])
    expect(box.querySelector('p')).toBeNull()
    expect(within(box).queryByText(/whole plan/i)).toBeNull()
    expect(screen.getByLabelText('Plan: Plan review. Covers test objective 0 out of 4, Strong checks 3 out of 4, Steps can run 4 out of 4')).toBeTruthy()
  })

  it("names a repair, and how many test blocks a script's scores are the lowest of", async () => {
    render(<ReviewBadge label="Script" badge={{ tone: 'poor', score: 0, kind: 'repair', scores: [{ id: 'intentPreservation', score: 2 }, { id: 'patchMinimality', score: 4 }, { id: 'oraclePreservation', score: 0, setsColour: true }, { id: 'repairCorrectness', score: 3 }], blocks: 3 }} />)
    fireEvent.focus(screen.getByText('● Script'))
    const box = await tipBox('Script review, after the latest repair, the lowest of 3 test blocks')
    expect(rows(box)).toEqual(['Covers test objective: 2 out of 4', 'Makes the smallest needed change: 4 out of 4', 'Checks not weakened: 0 out of 4', 'Fixes the real cause: 3 out of 4'])
    expect(box.querySelector('p')).toBeNull()
    expect(screen.getByLabelText(/^Script: Script review, after the latest repair, the lowest of 3 test blocks\. Covers test objective 2 out of 4/)).toBeTruthy()
  })

  it('shows only the sentence when there is no current review', async () => {
    render(<ReviewBadge label="Plan" badge={{ tone: 'none', kind: 'plan', tip: "Plan changed since OttoTester's review." }} />)
    fireEvent.focus(screen.getByText('● Plan'))
    expect(await screen.findByText("Plan changed since OttoTester's review.")).toBeTruthy()
    expect(screen.queryByText('Plan review')).toBeNull()
  })
})

describe("the badges on a test's row", () => {
  it('shows Plan and Script on every row, and pressing one opens the review, not the test', () => {
    const onSelect = vi.fn()
    const onOpenReview = vi.fn()
    const first = PREREQUISITE_CASES[0]!
    render(
      <MemoryRouter>
        <TestsSidebar
          cases={PREREQUISITE_CASES} suites={[] as never} scriptByCaseId={{}} selection={null} groupBy="none" sortBy="priority"
          onSelect={onSelect} onGroupByChange={vi.fn()} onSortChange={vi.fn()} onRenameSuite={vi.fn()} onDeleteSuite={vi.fn()}
          reviewsByCaseId={{ [first.id]: { plan: { tone: 'good', score: 4, kind: 'plan', scores: [{ id: 'oracleQuality', score: 4, setsColour: true }] }, script: { tone: 'poor', score: 1, kind: 'written', scores: [{ id: 'behaviorCorrectness', score: 1, setsColour: true }] } } }}
          onOpenReview={onOpenReview}
        />
      </MemoryRouter>,
    )
    expect(screen.getAllByText('● Plan')).toHaveLength(PREREQUISITE_CASES.length)
    const row = screen.getByTitle(first.name).closest('[id^="test-row-"]')! as HTMLElement
    const script = within(row).getByRole('button', { name: 'Script: Script review, as written. Covers test objective 1 out of 4' })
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
          reviewsByCaseId={{ [first.id]: { plan: { tone: 'good', score: 4, kind: 'plan', scores: [{ id: 'oracleQuality', score: 4, setsColour: true }] }, script: { tone: 'poor', score: 1, kind: 'written', scores: [{ id: 'behaviorCorrectness', score: 1, setsColour: true }] } } }}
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
  async function open(detail: ReviewDetail, which: 'plan' | 'script' = 'script') {
    api.get.mockResolvedValueOnce(detail)
    render(<ReviewDrawer open={{ testCaseId: 'tc-1', which }} onClose={vi.fn()} />)
    await waitFor(() => expect(screen.getByText(detail.testName)).toBeTruthy())
  }

  const written = (over: Partial<ReviewBlock> = {}): ReviewBlock => ({
    testName: 'Apply a discount code', score: 1, context: {}, rules: ['A check passes on any page.'],
    scores: [
      { id: 'behaviorCorrectness', score: 1, setsColour: true, fields: { actionPerformed: 'Adds a mug.', behaviorEvidence: 'Its only check passes on any page.' } },
      { id: 'assertionQuality', score: 1, fields: { strongestAssertion: "expect(page.locator('body')).toBeVisible()" } },
      { id: 'locatorStrategy', score: 4, fields: { locatorEvidence: 'Roles throughout.' } },
      { id: 'flakeResistance', score: 3, fields: { flakeEvidence: 'No fixed waits.' } },
      { id: 'maintainability', score: 3, fields: { maintainabilityEvidence: 'Short steps.' } },
    ],
    ...over,
  })
  const sections = () => screen.getAllByRole('region').map(r => r.getAttribute('aria-label'))

  it('shows every score of the script as written with its words, the color one marked, and the rules', async () => {
    await open({ ...base, kind: 'written', score: 1, blocks: [written()] })
    expect(screen.getByText("OttoTester's review of the script as written")).toBeTruthy()
    expect(screen.getByText('● Scored 1 out of 4')).toBeTruthy()
    expect(sections()).toEqual(['Covers test objective', 'Strong checks', 'Finds elements reliably', 'Reliable on re-runs', 'Easy to maintain'])
    const covers = screen.getByRole('region', { name: 'Covers test objective' })
    expect(within(covers).getByText('Sets the badge color')).toBeTruthy()
    for (const label of ['What the test does', 'Whether that proves it works']) expect(within(covers).getByText(label)).toBeTruthy()
    expect(within(screen.getByRole('region', { name: 'Strong checks' })).getByText('Its strongest check')).toBeTruthy()
    expect(within(screen.getByRole('region', { name: 'Reliable on re-runs' })).getByText('No fixed waits.')).toBeTruthy()
    expect(screen.getAllByText('Sets the badge color')).toHaveLength(1)
    expect(screen.getByText("What OttoTester's rules found")).toBeTruthy()
    expect(screen.getByText('A check passes on any page.')).toBeTruthy()
  })

  it('keeps each test block apart, under its own name', async () => {
    await open({ ...base, testName: 'The whole script', kind: 'written', score: 1, blocks: [written(), written({ testName: 'Second block', score: 3, rules: [] })] })
    expect(screen.getByText('Second block')).toBeTruthy()
    expect(screen.getAllByRole('region', { name: 'Covers test objective' })).toHaveLength(2)
    expect(screen.getAllByText('A check passes on any page.')).toHaveLength(1)
  })

  it("shows a repair's failure, each score with a rule's reason under the one it marked down, and the lines it changed", async () => {
    await open({
      ...base, kind: 'repair', score: 0,
      blocks: [{
        testName: 'Apply a discount code', score: 0,
        context: { failureContext: 'The alert text changed.', postHealFailureDiagnosis: 'Still times out.' },
        scores: [
          { id: 'intentPreservation', score: 2, fields: { intentEvidence: 'Still pays.' } },
          { id: 'patchMinimality', score: 4, fields: { patchEvidence: 'One line.' } },
          { id: 'oraclePreservation', score: 0, setsColour: true, fields: { oracleEvidence: 'The repair removed the check.' }, capReason: 'The repair removed a check the plan asks for.' },
          { id: 'repairCorrectness', score: 3, fields: { repairEvidence: 'Changed the line.' } },
        ],
        rules: ['1 check fewer than before the repair.'],
      }],
      diff: { before: 'old', after: 'new' },
    })
    expect(screen.getByText("OttoTester's review of the latest repair")).toBeTruthy()
    for (const label of ['The failure it repaired', 'Why it still fails']) expect(screen.getByText(label)).toBeTruthy()
    expect(sections()).toEqual(['Covers test objective', 'Makes the smallest needed change', 'Checks not weakened', 'Fixes the real cause'])
    expect(within(screen.getByRole('region', { name: 'Checks not weakened' })).getByText('Marked down by a fixed rule: The repair removed a check the plan asks for.')).toBeTruthy()
    expect(screen.getAllByText(/Marked down by a fixed rule/)).toHaveLength(1)
    expect(screen.getByText('1 check fewer than before the repair.')).toBeTruthy()
    expect(screen.getByTestId('diff').textContent).toBe('Before the repair: old | Now: new')
  })

  it("shows the plan's three scores with their words, marks the test's objective as setting the color, and when the steps changed", async () => {
    await open({
      ...base, current: false, kind: 'plan', score: 0,
      blocks: [{
        testName: 'Apply a discount code', score: 0, rules: [],
        context: {},
        scores: [
          { id: 'objectiveCompletion', score: 0, setsColour: true, fields: { objectiveEvidence: 'Checks a report nobody asked for.' } },
          { id: 'oracleQuality', score: 2, fields: { strongestExpect: 'The total shows.', faultCheck: 'No check would fail.' } },
          { id: 'stepExecutability', score: 4, fields: { representativeStep: 'Enter SAVE10.' } },
        ],
      }],
    }, 'plan')
    expect(screen.getByText("OttoTester's review of the plan")).toBeTruthy()
    expect(sections()).toEqual(['Covers test objective', 'Strong checks', 'Steps can run'])
    for (const label of ['The step that matters', 'Its strongest check', 'The fault check']) expect(screen.getByText(label)).toBeTruthy()
    const objective = screen.getByRole('region', { name: 'Covers test objective' })
    expect(within(objective).getByText('Sets the badge color')).toBeTruthy()
    expect(within(objective).getByText('Checks a report nobody asked for.')).toBeTruthy()
    expect(screen.getAllByText('Sets the badge color')).toHaveLength(1)
    expect(screen.queryByText(/whole plan/i)).toBeNull()
    const steps = within(screen.getByRole('region', { name: 'Steps can run' }))
    expect(steps.getByText('The step that matters')).toBeTruthy()
    expect(steps.getByText('Enter SAVE10.')).toBeTruthy()
    expect(screen.queryByText('The review saves no words for this score.')).toBeNull()
    expect(screen.queryByText("What OttoTester's rules found")).toBeNull()
    expect(screen.getByText(/steps have changed since this review/)).toBeTruthy()
  })

  it("shows an older plan review's two scores, colored by its checks, with no objective score", async () => {
    await open({
      ...base, kind: 'plan', score: 1,
      blocks: [{
        testName: 'Apply a discount code', score: 1, rules: [],
        context: {},
        scores: [
          { id: 'oracleQuality', score: 1, setsColour: true, fields: { strongestExpect: 'The list is visible.' } },
          // A review whose quoted step was blank.
          { id: 'stepExecutability', score: 3, fields: {} },
        ],
      }],
    }, 'plan')
    expect(sections()).toEqual(['Strong checks', 'Steps can run'])
    expect(within(screen.getByRole('region', { name: 'Steps can run' })).getByText('The review saves no words for this score.')).toBeTruthy()
    expect(within(screen.getByRole('region', { name: 'Strong checks' })).getByText('Sets the badge color')).toBeTruthy()
    expect(screen.queryByText(/whole plan/i)).toBeNull()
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
