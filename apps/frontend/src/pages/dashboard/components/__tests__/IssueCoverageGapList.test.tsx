/**
 * IssueCoverageGapList: the breakdown behind a coverage tile. One
 * component for requirements and defects; the wording comes from a
 * `labels` set.
 *
 *   - Lists uncovered rows only, from both sources: document parts and
 *     imported issues, each naming its source.
 *   - Each row says how many of its proposed tests are scripted, or that
 *     none is proposed yet, and shows the
 *     mockup's state label.
 *   - A part kept after a re-read carries "No longer in the document".
 *   - Clicking a row (part or issue) goes to its proposed tests.
 */
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import type { ReactElement } from 'react'
import { describe, it, expect } from 'vitest'
import { IssueCoverageGapList } from '../IssueCoverageGapList'
import { REQUIREMENTS_GAP_LABELS, DEFECTS_GAP_LABELS, gapRowIdeasQuery } from '@/lib/issueCoverage'
import type {
  IssueCoverageDocumentRow,
  IssueCoverageIssueRow,
  IssueCoverageResult,
  IssueCoverageRow,
} from '@/types'

function issue(over: Partial<IssueCoverageIssueRow> & Pick<IssueCoverageIssueRow, 'externalId' | 'state'>): IssueCoverageIssueRow {
  return {
    source: 'issue',
    connectionId: 'conn-1',
    provider: 'jira',
    displayKey: over.externalId,
    summary: `Summary ${over.externalId}`,
    ideaCount: 0,
    scriptedCount: 0,
    hasFailingTest: false,
    ...over,
  }
}

function part(over: Partial<IssueCoverageDocumentRow> & Pick<IssueCoverageDocumentRow, 'partId' | 'partTitle' | 'state'>): IssueCoverageDocumentRow {
  return {
    source: 'document',
    documentId: 'doc-1',
    documentFilename: 'Checkout-requirements-v3.docx',
    displayKey: 'Checkout-requirements-v3.docx',
    summary: over.partTitle,
    ideaCount: 0,
    scriptedCount: 0,
    hasFailingTest: false,
    ...over,
  }
}

function makeCoverage(byIssue: IssueCoverageRow[], total?: number): IssueCoverageResult {
  const coveredCount = byIssue.filter((i) => i.state === 'covered').length
  return {
    applicationId: 'app-1',
    variantId: 'v-1',
    dimension: 'requirement',
    total: total ?? byIssue.length,
    coveredCount,
    coveredPct: byIssue.length ? Math.round((coveredCount / byIssue.length) * 100) : 0,
    byIssue,
  }
}

const renderIn = (ui: ReactElement) => render(<MemoryRouter>{ui}</MemoryRouter>)
const hrefFor = (row: IssueCoverageRow) => `/tests?${gapRowIdeasQuery(row, 'app-1', 'v-1')}`

describe('IssueCoverageGapList', () => {
  it('lists uncovered parts and issues together, each naming its source, and leaves out covered ones', () => {
    renderIn(
      <IssueCoverageGapList
        coverage={makeCoverage([
          part({ partId: 'p1', partTitle: 'Apply a discount code at checkout', state: 'has-candidate', ideaCount: 4 }),
          issue({ externalId: '10041', displayKey: 'SHOP-41', summary: 'Shopper can save a search', state: 'failing', ideaCount: 3, scriptedCount: 2, hasFailingTest: true }),
          issue({ externalId: '10001', displayKey: 'SHOP-1', state: 'covered' }),
        ])}
        isLoading={false}
        isError={false}
        labels={REQUIREMENTS_GAP_LABELS}
      />,
    )
    expect(screen.getByText('Requirements without a passing test')).toBeInTheDocument()
    expect(screen.getByText('2 of 3 uncovered')).toBeInTheDocument()
    expect(screen.getByText('DOC')).toBeInTheDocument()
    expect(screen.getByText('Checkout-requirements-v3.docx')).toBeInTheDocument()
    expect(screen.getByText('Apply a discount code at checkout')).toBeInTheDocument()
    expect(screen.getByText('0 of 4 proposed tests scripted')).toBeInTheDocument()
    expect(screen.getByText('JIRA')).toBeInTheDocument()
    expect(screen.getByText('SHOP-41')).toBeInTheDocument()
    expect(screen.getByText('2 of 3 proposed tests scripted')).toBeInTheDocument()
    expect(screen.queryByText('SHOP-1')).toBeNull()
  })

  it('labels rows the way the mockup does', () => {
    renderIn(
      <IssueCoverageGapList
        coverage={makeCoverage([
          part({ partId: 'p1', partTitle: 'Nothing yet', state: 'no-test' }),
          part({ partId: 'p2', partTitle: 'Ideas, no script', state: 'has-candidate', ideaCount: 2 }),
          part({ partId: 'p3', partTitle: 'Has a script, none pass', state: 'failing', ideaCount: 3, scriptedCount: 1 }),
          part({ partId: 'p4', partTitle: 'A script fails', state: 'failing', ideaCount: 1, scriptedCount: 1, hasFailingTest: true }),
        ])}
        isLoading={false}
        isError={false}
        labels={REQUIREMENTS_GAP_LABELS}
      />,
    )
    expect(screen.getByText('Not covered')).toBeInTheDocument()
    expect(screen.getByText('No tests proposed yet')).toBeInTheDocument()
    expect(screen.getByText('Not scripted')).toBeInTheDocument()
    expect(screen.getByText('0 of 2 proposed tests scripted')).toBeInTheDocument()
    expect(screen.getByText('Scripted, not passing').className).not.toMatch(/red/)
    expect(screen.getByText('1 of 3 proposed tests scripted')).toBeInTheDocument()
    expect(screen.getByText('Failing').className).toMatch(/red/)
    // One proposed test reads singular.
    expect(screen.getByText('1 of 1 proposed test scripted')).toBeInTheDocument()
  })

  it('marks a part kept after a re-read as no longer in the document, with the date in its hover text', () => {
    renderIn(
      <IssueCoverageGapList
        coverage={makeCoverage([
          part({ partId: 'p1', partTitle: 'Pay with a stored gift card', state: 'no-test', missingFromSourceAt: '2026-10-12T15:00:00Z' }),
        ])}
        isLoading={false}
        isError={false}
        labels={REQUIREMENTS_GAP_LABELS}
      />,
    )
    const marker = screen.getByText('No longer in the document')
    expect(marker).toHaveAttribute('title', "Reading the document again on Oct 12 didn't produce this part. Its tests still count.")
  })

  it('a part row and an issue row each link to their own proposed tests', () => {
    const p = part({ partId: 'p1', partTitle: 'Apply a discount code', state: 'no-test' })
    const i = issue({ externalId: '10041', displayKey: 'SHOP-41', summary: 'Save a search', state: 'no-test' })
    renderIn(
      <IssueCoverageGapList
        coverage={makeCoverage([p, i])}
        isLoading={false}
        isError={false}
        labels={REQUIREMENTS_GAP_LABELS}
        ideasHref={hrefFor}
      />,
    )
    const links = screen.getAllByRole('link')
    const partLink = links.find(a => a.textContent?.includes('Apply a discount code'))!
    const issueLink = links.find(a => a.textContent?.includes('SHOP-41'))!
    const partQuery = new URLSearchParams(partLink.getAttribute('href')!.split('?')[1])
    expect(Object.fromEntries(partQuery)).toEqual({
      appId: 'app-1', variantId: 'v-1', stage: 'proposed', referenceDocId: 'doc-1', partId: 'p1',
    })
    const issueQuery = new URLSearchParams(issueLink.getAttribute('href')!.split('?')[1])
    expect(Object.fromEntries(issueQuery)).toEqual({
      appId: 'app-1', variantId: 'v-1', stage: 'proposed', issueConnectionId: 'conn-1', issueExternalId: '10041',
    })
  })

  it('shows the success line when everything is covered', () => {
    renderIn(
      <IssueCoverageGapList
        coverage={makeCoverage([issue({ externalId: 'A', state: 'covered' }), part({ partId: 'p', partTitle: 'P', state: 'covered' })])}
        isLoading={false}
        isError={false}
        labels={REQUIREMENTS_GAP_LABELS}
      />,
    )
    expect(screen.getByText('Every requirement has a passing test.')).toBeInTheDocument()
    expect(screen.getByText('0 of 2 uncovered')).toBeInTheDocument()
  })

  it('uses the defect labels set (same component)', () => {
    renderIn(
      <IssueCoverageGapList
        coverage={makeCoverage([issue({ externalId: '204', displayKey: 'PROJ-204', state: 'failing', hasFailingTest: true })])}
        isLoading={false}
        isError={false}
        labels={DEFECTS_GAP_LABELS}
      />,
    )
    expect(screen.getByText('Defects without a passing test')).toBeInTheDocument()
    expect(screen.getByText('PROJ-204')).toBeInTheDocument()
  })

  it('renders nothing when there is nothing of this kind', () => {
    const { container } = renderIn(
      <IssueCoverageGapList coverage={makeCoverage([], 0)} isLoading={false} isError={false} labels={REQUIREMENTS_GAP_LABELS} />,
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('renders loading and error states from the labels set', () => {
    const { rerender } = renderIn(
      <IssueCoverageGapList coverage={undefined} isLoading={true} isError={false} labels={REQUIREMENTS_GAP_LABELS} />,
    )
    expect(screen.getByText(/Loading requirements coverage/i)).toBeInTheDocument()
    rerender(
      <MemoryRouter>
        <IssueCoverageGapList coverage={undefined} isLoading={false} isError={true} labels={REQUIREMENTS_GAP_LABELS} />
      </MemoryRouter>,
    )
    expect(screen.getByText(/Couldn't load requirements coverage/i)).toBeInTheDocument()
  })
})
