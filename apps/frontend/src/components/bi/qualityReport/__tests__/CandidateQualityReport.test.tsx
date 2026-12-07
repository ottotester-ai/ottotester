/**
 * Tests for the Proposal quality detail report's "Not graded" pass: a pass
 * the Auditor replied to but whose scores could not be read. It must read
 * differently from a pass the refiner dropped ("N/A"), keep the Auditor's
 * notes, say what to try next, and never match a score band.
 *
 * The `biAPI` surface and the analytics scope hook are mocked, as in the
 * sibling report tests, so this exercises the component contract only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { CandidatePassBlock, CandidateQualityReportRow, QualityReport } from '@/lib/api'
import { chooseOption, selectButtons } from '@/__tests__/chooseOption'

const candidateQualityReportMock = vi.fn()

vi.mock('@/lib/api', () => ({
  biAPI: {
    candidateQualityReport: (...args: unknown[]) => candidateQualityReportMock(...args),
    reportCsv: vi.fn(),
  },
}))

vi.mock('../../scope', () => ({
  useAnalyticsScopeKey: () => 'test-scope',
}))

const { CandidateQualityReport } = await import('../CandidateQualityReport.js')

const MESSAGE =
  "Not graded: the Auditor's reply could not be read. If this keeps happening, pick a stronger model for the Auditor in Global Admin → AI Models → Assignments."

const evidence = {
  requestSummary: 'Search patent titles for radar',
  fidelityEvidence: 'Maps directly to the title search',
  testabilityEvidence: 'Coherent and runnable',
}

const graded: CandidatePassBlock = {
  notGraded: false,
  cqi: 75,
  band: 'good',
  requirementsFidelity: 3,
  testability: 3,
  producedByModel: 'ottocloud:openai/gpt-6-luna',
  sameGrade: false,
  candidateTestId: 'cand-1',
  evidence,
}

const notGraded: CandidatePassBlock = {
  ...graded,
  notGraded: true,
  cqi: null,
  band: null,
  requirementsFidelity: null,
  testability: null,
}

function row(over: Partial<CandidateQualityReportRow> = {}): CandidateQualityReportRow {
  return {
    proposalId: 'prop-1',
    candidateOrdinal: 3,
    candidateName: 'Search Titles for Radar',
    intent: 'happy-path',
    auditedAt: '2026-11-03T17:13:31.000Z',
    scope: {
      orgId: 'org-1',
      orgName: 'Acme Corp',
      workspaceId: 'ws-1',
      workspaceName: 'Web App',
      applicationId: 'app-1',
      applicationName: 'USPTO Patent Search',
      variantId: 'var-1',
      variantName: 'main',
    },
    model: 'ottocloud:openai/gpt-6-luna',
    band: null,
    proposer: graded,
    refiner: notGraded,
    saved: true,
    notSaved: null,
    sourceTooLong: false,
    ...over,
  }
}

/** A test that was not saved: no after-refiner pass, no id. */
function unsaved(notSaved: CandidateQualityReportRow['notSaved']): Partial<CandidateQualityReportRow> {
  return { refiner: null, model: null, band: 'good', saved: false, notSaved, proposer: { ...graded, candidateTestId: null } }
}

function report(rows: CandidateQualityReportRow[]): QualityReport<CandidateQualityReportRow> {
  return { rows, truncated: false, rowCap: 3000, generatedAt: '2026-11-04T12:00:00.000Z' }
}

function renderReport() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <CandidateQualityReport filter={{}} />
    </QueryClientProvider>,
  )
}

beforeEach(() => candidateQualityReportMock.mockReset())

describe('CandidateQualityReport — a pass whose scores could not be read', () => {
  it('shows a "Not graded" pill with the hover text, not a 0', async () => {
    candidateQualityReportMock.mockResolvedValue(report([row()]))
    renderReport()
    await screen.findByText('Search Titles for Radar')
    const pill = screen.getByText('Not graded')
    expect(pill).toHaveAttribute('title', "The Auditor's reply could not be read.")
    expect(screen.queryByText('0')).not.toBeInTheDocument()
    // The proposer pass is still graded.
    expect(screen.getByText('75')).toBeInTheDocument()
  })

  it('shows the message and keeps the Auditor\'s notes when the row is expanded', async () => {
    candidateQualityReportMock.mockResolvedValue(report([row()]))
    renderReport()
    fireEvent.click(await screen.findByText('Search Titles for Radar'))
    const heading = screen.getByText('After-refiner — Not graded')
    const section = heading.parentElement!
    expect(within(section).getByText(MESSAGE)).toBeInTheDocument()
    expect(within(section).getByText('Coherent and runnable')).toBeInTheDocument()
  })

  it('shows "Not graded" for both passes when neither could be read', async () => {
    candidateQualityReportMock.mockResolvedValue(report([row({ proposer: notGraded })]))
    renderReport()
    await screen.findByText('Search Titles for Radar')
    expect(screen.getAllByText('Not graded')).toHaveLength(2)
  })

  it('still shows "N/A", not "Not graded", for a test that was not saved', async () => {
    candidateQualityReportMock.mockResolvedValue(report([row(unsaved({ by: 'refiner', reason: null }))]))
    renderReport()
    await screen.findByText('Search Titles for Radar')
    expect(screen.getByText('N/A')).toBeInTheDocument()
    expect(screen.queryByText('Not graded')).not.toBeInTheDocument()
  })

  it('keeps a row with no headline band out of every band filter', async () => {
    candidateQualityReportMock.mockResolvedValue(
      report([row(), row({ candidateOrdinal: 1, candidateName: 'Graded test', refiner: graded, band: 'good' })]),
    )
    renderReport()
    await screen.findByText('Search Titles for Radar')
    await chooseOption(selectButtons()[0]!, 'good')
    expect(screen.queryByText('Search Titles for Radar')).not.toBeInTheDocument()
    expect(screen.getByText('Graded test')).toBeInTheDocument()
  })
})

describe('CandidateQualityReport — the Saved column', () => {
  it('says Yes for a saved test', async () => {
    candidateQualityReportMock.mockResolvedValue(report([row({ refiner: graded })]))
    renderReport()
    await screen.findByText('Search Titles for Radar')
    expect(screen.getByText('Saved')).toBeInTheDocument()
    expect(screen.getByText('Yes')).toBeInTheDocument()
  })

  it.each([
    ['refiner', 'Removed by the refiner'],
    ['oneStep', 'Only one step'],
    ['duplicate', 'Same as an existing test'],
    ['partExcluded', "Cleared in the document's list"],
    [null, 'Reason not recorded'],
  ] as const)('says No and names the step when %s removed it', async (by, label) => {
    candidateQualityReportMock.mockResolvedValue(report([row(unsaved({ by, reason: null }))]))
    renderReport()
    await screen.findByText('Search Titles for Radar')
    expect(screen.getByText('No')).toBeInTheDocument()
    expect(screen.getByText(label)).toBeInTheDocument()
  })

  it("puts the refiner's own reason in the details", async () => {
    candidateQualityReportMock.mockResolvedValue(
      report([row(unsaved({ by: 'refiner', reason: "reading the saved file needs the file system" }))]),
    )
    renderReport()
    fireEvent.click(await screen.findByText('Search Titles for Radar'))
    expect(
      screen.getByText(/not saved\. Removed by the refiner: reading the saved file needs the file system/),
    ).toBeInTheDocument()
  })

  it('does not blame the refiner for a test the duplicate check removed', async () => {
    candidateQualityReportMock.mockResolvedValue(report([row(unsaved({ by: 'duplicate', reason: null }))]))
    renderReport()
    fireEvent.click(await screen.findByText('Search Titles for Radar'))
    const line = screen.getByText(/not scored, because this test was not saved/)
    expect(line.textContent).toMatch(/duplicate check matched it/)
    // The line opens with the pass name "After-refiner"; past that, no blame.
    expect(line.textContent!.replace('After-refiner:', '')).not.toMatch(/refiner/i)
  })

  it('says a test from a cleared item was cleared, not a duplicate', async () => {
    candidateQualityReportMock.mockResolvedValue(report([row(unsaved({ by: 'partExcluded', reason: null }))]))
    renderReport()
    fireEvent.click(await screen.findByText('Search Titles for Radar'))
    const line = screen.getByText(/not scored, because this test was not saved/)
    expect(line.textContent).toMatch(/someone cleared the item this test was written for before the read finished/)
    expect(line.textContent).not.toMatch(/duplicate/i)
  })

  it('says the reason was not recorded for an older row', async () => {
    candidateQualityReportMock.mockResolvedValue(report([row(unsaved({ by: null, reason: null }))]))
    renderReport()
    fireEvent.click(await screen.findByText('Search Titles for Radar'))
    expect(screen.getByText(/reason wasn't recorded for tests proposed before this was added/)).toBeInTheDocument()
  })
})

describe('CandidateQualityReport — a test graded once for both passes', () => {
  const LEFT_ALONE = 'The refiner left this test as it was, so it was graded once.'
  const NO_REFINER = 'No refiner read this test, so it was graded once.'
  const shared: CandidatePassBlock = { ...graded, sameGrade: true }
  const noRefiner: CandidatePassBlock = { ...shared, producedByModel: null }
  const pointAtMark = () => {
    const mark = screen.getByRole('button', { name: 'Same as Proposer' })
    fireEvent.mouseEnter(mark)
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
    // At the page level: inside the table it would be cut off.
    expect(screen.getByRole('table').contains(screen.getByRole('tooltip'))).toBe(false)
    return screen.getByRole('tooltip').textContent
  }
  const show = async (over: Partial<CandidateQualityReportRow>) => {
    candidateQualityReportMock.mockResolvedValue(report([row(over)]))
    renderReport()
    await screen.findByText('Search Titles for Radar')
  }

  it('shows the grade in both columns and says the second is the first', async () => {
    await show({ refiner: shared, band: 'good' })
    expect(screen.getAllByText('75')).toHaveLength(2)
    expect(pointAtMark()).toBe(LEFT_ALONE)
    expect(screen.getByText('ottocloud:openai/gpt-6-luna')).toBeInTheDocument()
    expect(screen.queryByText('Refiner not used')).not.toBeInTheDocument()
  })

  it('says so, and names no model, when no refiner read it', async () => {
    await show({ refiner: noRefiner, model: null, band: 'good' })
    expect(pointAtMark()).toBe(NO_REFINER)
    expect(screen.getByText('Refiner not used')).toBeInTheDocument()
    expect(screen.queryByText('—')).not.toBeInTheDocument()
  })

  it.each([[LEFT_ALONE, shared], [NO_REFINER, noRefiner]])('opens to the notes once: %s', async (reason, refiner) => {
    await show({ refiner, model: refiner.producedByModel, band: 'good' })
    fireEvent.click(screen.getByText('Search Titles for Radar'))
    const section = screen.getByText('After-refiner — CQI 75').parentElement!
    expect(within(section).getByText(`Same as Proposer. ${reason}`)).toBeInTheDocument()
    expect(section.querySelector('dl')).toBeNull()
    // Once, under the proposer's grade.
    expect(screen.getAllByText('Coherent and runnable')).toHaveLength(1)
    expect(within(screen.getByText('Proposer — CQI 75').parentElement!).getByText('Coherent and runnable')).toBeInTheDocument()
  })

  it('shares a grade that could not be read', async () => {
    await show({ proposer: notGraded, refiner: { ...notGraded, sameGrade: true } })
    expect(screen.getAllByText('Not graded')).toHaveLength(2)
    expect(screen.getAllByText('Same as Proposer')).toHaveLength(1)
    fireEvent.click(screen.getByText('Search Titles for Radar'))
    // What to do about it is said once, above.
    expect(screen.getAllByText(MESSAGE)).toHaveLength(1)
    expect(screen.getByText(`Same as Proposer. ${LEFT_ALONE}`)).toBeInTheDocument()
  })

  it('names no model either for one whose words were changed with no refiner, and shows both grades', async () => {
    await show({ refiner: { ...graded, producedByModel: null, cqi: 40, band: 'poor' }, model: null, band: 'poor' })
    expect(screen.getByText('Refiner not used')).toBeInTheDocument()
    expect(screen.queryByText('Same as Proposer')).not.toBeInTheDocument()
    expect(screen.getByText('40')).toBeInTheDocument()
  })

  it('leaves every other row as it was', async () => {
    candidateQualityReportMock.mockResolvedValue(report([row({ refiner: graded, band: 'good' }), row({ candidateOrdinal: 1, ...unsaved({ by: 'refiner', reason: null }) })]))
    renderReport()
    await screen.findAllByText('Search Titles for Radar')
    expect(screen.queryByText('Same as Proposer')).not.toBeInTheDocument()
    expect(screen.queryByText('Refiner not used')).not.toBeInTheDocument()
    // A test that wasn't saved has no second grade and no model, as before.
    expect(screen.getByText('N/A')).toBeInTheDocument()
    expect(screen.getByText('—')).toBeInTheDocument()
    fireEvent.click(screen.getAllByText('Search Titles for Radar')[0]!)
    expect(screen.getAllByText('Coherent and runnable')).toHaveLength(2)
  })
})

describe('CandidateQualityReport — a test whose source was too long', () => {
  const WHY = 'Only the beginning was used for this grade.'
  const show = async (over: Partial<CandidateQualityReportRow>) => {
    candidateQualityReportMock.mockResolvedValue(report([row({ refiner: graded, band: 'good', sourceTooLong: true, ...over })]))
    renderReport()
    await screen.findByText('Search Titles for Radar')
    return screen.getByText('Source too long').closest('td')!
  }
  /** The cell under a header. */
  const cellOf = (header: string) => {
    const at = screen.getAllByRole('columnheader').findIndex(h => h.textContent?.startsWith(header))
    return screen.getByText('Search Titles for Radar').closest('tr')!.cells[at]
  }

  it('says so once, under the first grade, and why on hover and in the opened row', async () => {
    expect(await show({})).toBe(cellOf('Proposer'))
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Source too long' }))
    expect(screen.getByRole('tooltip')).toHaveTextContent(WHY)
    // At the page level: inside the table it would be cut off.
    expect(screen.getByRole('table').contains(screen.getByRole('tooltip'))).toBe(false)
    fireEvent.click(screen.getByText('Search Titles for Radar'))
    expect(screen.getByText(`Source too long. ${WHY}`)).toBeInTheDocument()
    // Both grades' notes are still there.
    expect(screen.getAllByText('Coherent and runnable')).toHaveLength(2)
  })

  it('says so under a grade that could not be read', async () => {
    expect(await show({ proposer: notGraded })).toBe(cellOf('Proposer'))
  })

  it('says so on a test that was not saved', async () => {
    expect(await show(unsaved({ by: 'oneStep', reason: null }))).toBe(cellOf('Proposer'))
  })

  it('says so under the after-refiner grade when there is no other', async () => {
    expect(await show({ proposer: null })).toBe(cellOf('After-refiner'))
  })

  it('says nothing about any other test', async () => {
    candidateQualityReportMock.mockResolvedValue(report([row({ refiner: graded, band: 'good' })]))
    renderReport()
    fireEvent.click(await screen.findByText('Search Titles for Radar'))
    expect(screen.queryByText(/Source too long/)).not.toBeInTheDocument()
  })
})
