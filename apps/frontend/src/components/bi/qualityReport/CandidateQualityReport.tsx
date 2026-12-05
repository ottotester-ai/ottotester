/**
 * CQI detail report — one row per candidate, the
 * proposer pass and the after-refiner pass side by side. A thin wrapper
 * over the generic `QualityReportTable`, like the Test / Plan reports: it
 * fetches the report, owns the client-side score-band facet, and supplies
 * the columns + evidence panel.
 *
 * The two-pass grain is what makes CQI different from the other three
 * reports: each row carries a `proposer` block and a `refiner` block, and
 * a candidate that was not saved has no `refiner` block (renders N/A). The
 * Saved column says which step removed it: the refiner, the one-step rule,
 * the duplicate check, or a person clearing its item in the document's list.
 * The Score-band facet keys on the after-refiner band (`row.band`), the
 * headline CQI — matching the server's Model-filter behavior.
 */
import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { ColumnDef } from '@tanstack/react-table'
import {
  biAPI,
  type BiFilter,
  type CandidateQualityReportRow,
  type CandidatePassBlock,
  type CandidateNotSavedBy,
} from '@/lib/api'
import { badgeVariants, Tooltip } from '@/components/ui'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import { formatDate } from '@/lib/utils'
import { useAnalyticsScopeKey } from '../scope'
import { QualityReportTable, type QualityReportFeatures } from './QualityReportTable'
import { CsvExportButton } from './CsvExportButton'
import { ScoreBadge, DimensionCell, ScopeBreadcrumb, ReportFacets, EvidenceSection } from './shared'

/** Hover text on a "Not graded" pill. */
const NOT_GRADED_HOVER = "The Auditor's reply could not be read."

/** Shown above a not-graded pass's evidence. Names the Auditor because that
 * is the agent whose model is picked on the Assignments page. */
const NOT_GRADED_MESSAGE =
  "Not graded: the Auditor's reply could not be read. If this keeps happening, pick a stronger model for the Auditor in Global Admin → AI Models → Assignments."

/** Why an after-refiner pass has the proposer's grade. */
function sameGradeReason(block: CandidatePassBlock): string {
  return block.producedByModel === null
    ? 'No refiner read this test, so it was graded once.'
    : 'The refiner left this test as it was, so it was graded once.'
}

/** Under an after-refiner grade that is the proposer's. The tip opens at the
 * page level, since the table scrolls sideways and would cut it off. */
function SameGradeMark({ block }: { block: CandidatePassBlock }) {
  if (!block.sameGrade) return null
  return (
    <Tooltip content={sameGradeReason(block)} triggerLabel="Same as Proposer" portal>
      <span className="text-[10px] text-muted-foreground">Same as Proposer</span>
    </Tooltip>
  )
}

/** Why a test's grades may miss what its source says. */
const SOURCE_TOO_LONG_REASON = 'Only the beginning was used for this grade.'

/** Under a test's first grade, when it rests on only the start of its source. */
function SourceTooLongMark() {
  return (
    <Tooltip content={SOURCE_TOO_LONG_REASON} triggerLabel="Source too long" portal>
      <span className="text-[10px] text-muted-foreground">Source too long</span>
    </Tooltip>
  )
}

/** One pass's CQI + its two dimension scores, stacked. Renders a muted
 * "N/A" when the pass is absent (a test that was not saved has no
 * after-refiner pass), and a "Not graded" pill when the pass was graded
 * but its scores could not be read. The two must not look alike: "N/A"
 * means the test is gone, "Not graded" blames the Auditor's reply. */
function PassCell({ block, sourceTooLong = false }: { block: CandidatePassBlock | null; sourceTooLong?: boolean }) {
  if (!block) {
    return <span className="text-[11px] text-muted-foreground">N/A</span>
  }
  if (block.notGraded || block.cqi === null || block.band === null) {
    return (
      <div className="flex flex-col items-start gap-1">
        <span className={badgeVariants({ variant: 'statusOff' })} title={NOT_GRADED_HOVER}>
          Not graded
        </span>
        <SameGradeMark block={block} />
        {sourceTooLong && <SourceTooLongMark />}
      </div>
    )
  }
  return (
    <div className="flex flex-col items-start gap-1">
      <ScoreBadge score={block.cqi} band={block.band} />
      <div className="flex items-center gap-1 text-[10px] text-muted-foreground">
        <span>Req</span>
        <DimensionCell value={block.requirementsFidelity} />
        <span>Test</span>
        <DimensionCell value={block.testability} />
      </div>
      <SameGradeMark block={block} />
      {sourceTooLong && <SourceTooLongMark />}
    </div>
  )
}

function PassEvidence({
  title,
  block,
  emptyReason,
}: {
  title: string
  block: CandidatePassBlock | null
  /** Why this pass has no score. Pass-specific: an absent after-refiner
   * pass means the test was not saved; an absent proposer pass
   * is a rare best-effort scoring miss, not a drop — so the two must not
   * share one message. */
  emptyReason: string
}) {
  if (!block) {
    return (
      <div className="mb-2 text-xs text-muted-foreground">
        <span className="font-semibold">{title}:</span> {emptyReason}
      </div>
    )
  }
  const notGraded = block.notGraded || block.cqi === null
  const heading = notGraded ? `${title} — Not graded` : `${title} — CQI ${block.cqi}`
  // A shared grade's notes are the proposer's, shown just above.
  if (block.sameGrade) {
    return <EvidenceSection heading={heading} note={`Same as Proposer. ${sameGradeReason(block)}`} items={[]} />
  }
  return (
    <EvidenceSection
      heading={heading}
      {...(notGraded ? { note: NOT_GRADED_MESSAGE } : {})}
      items={[
        { label: 'Request summary', value: block.evidence.requestSummary },
        { label: 'Requirement fidelity', value: block.evidence.fidelityEvidence },
        { label: 'Testability', value: block.evidence.testabilityEvidence },
      ]}
    />
  )
}

/** What the Saved column says about a test that was not saved.
 * Mirrors the CSV export's labels on the server; keep the two in step. */
const NOT_SAVED_LABEL: Record<CandidateNotSavedBy | 'unknown', string> = {
  refiner: 'Removed by the refiner',
  oneStep: 'Only one step',
  stepCheck: "Couldn't fail",
  duplicate: 'Same as an existing test',
  partExcluded: "Cleared in the document's list",
  unknown: 'Reason not recorded',
}

/** The details line's account of each step. The refiner's own reason, when
 * it gave one, follows its sentence. */
const NOT_SAVED_DETAIL: Record<CandidateNotSavedBy | 'unknown', string> = {
  refiner: 'Removed by the refiner',
  oneStep: "Only one step: a test with a single step can't fail in a useful way. Tests from bug reports are kept even with one step.",
  stepCheck: "Couldn't fail: it was left out because it checked nothing, its last step had no real check, or a check would pass on any page.",
  duplicate: 'Same as an existing test: the duplicate check matched it to a test this app already has, or one its source already proposed.',
  partExcluded: "Cleared in the document's list: someone cleared the item this test was written for before the read finished.",
  unknown: "The reason wasn't recorded for tests proposed before this was added.",
}

/** Yes, or No with the step that removed the test. */
function SavedCell({ row }: { row: CandidateQualityReportRow }) {
  if (row.saved) {
    return (
      <span className={badgeVariants({ variant: 'statusOk' })}>Yes</span>
    )
  }
  return (
    <div className="flex flex-col items-start gap-1">
      <span className={badgeVariants({ variant: 'statusOff' })}>No</span>
      <span className="whitespace-nowrap text-[11px] text-muted-foreground">
        {NOT_SAVED_LABEL[row.notSaved?.by ?? 'unknown']}
      </span>
    </div>
  )
}

/** Why the after-refiner pass has no score. A test is graded after the
 * refiner only when it was saved, so the answer is whatever stopped it
 * being saved, which is not always the refiner. */
function afterRefinerEmptyReason(row: CandidateQualityReportRow): string {
  if (row.saved) return 'not scored.'
  const by = row.notSaved?.by ?? 'unknown'
  const reason = by === 'refiner' && row.notSaved?.reason ? `: ${row.notSaved.reason}` : '.'
  return `not scored, because this test was not saved. ${NOT_SAVED_DETAIL[by]}${by === 'refiner' ? reason : ''}`
}

function renderCandidateExpanded(row: CandidateQualityReportRow) {
  return (
    <div className="flex flex-col">
      {row.sourceTooLong && (
        <p className="mb-3 text-xs text-muted-foreground">Source too long. {SOURCE_TOO_LONG_REASON}</p>
      )}
      <PassEvidence title="Proposer" block={row.proposer} emptyReason="not scored." />
      <PassEvidence
        title="After-refiner"
        block={row.refiner}
        emptyReason={afterRefinerEmptyReason(row)}
      />
    </div>
  )
}

export function CandidateQualityReport({ filter }: { filter: BiFilter }) {
  const scopeKey = useAnalyticsScopeKey()
  const tz = useUserTimezone()
  const query = useQuery({
    queryKey: ['bi', 'candidate-quality-report', scopeKey, filter],
    queryFn: () => biAPI.candidateQualityReport(filter),
  })
  const [band, setBand] = useState('')

  const rows = useMemo(() => query.data?.rows ?? [], [query.data])
  // Model filtering is server-side (the report is fetched already narrowed
  // to the top FilterBar's Model selection, keyed on the after-refiner
  // pass). Only the Score-band facet stays client-side here.
  const filtered = useMemo(() => rows.filter(r => !band || r.band === band), [rows, band])

  const columns = useMemo<ColumnDef<QualityReportFeatures, CandidateQualityReportRow>[]>(
    () => [
      {
        id: 'candidate',
        accessorKey: 'candidateName',
        header: 'Candidate / Scope',
        cell: ({ row }) => (
          <div className="min-w-[220px]">
            <div className="font-semibold">{row.original.candidateName}</div>
            <div className="mt-0.5">
              <ScopeBreadcrumb scope={row.original.scope} />
              <span className="ml-1 font-mono text-[10px] text-muted-foreground">
                · #{row.original.candidateOrdinal}
              </span>
            </div>
          </div>
        ),
      },
      {
        id: 'intent',
        accessorKey: 'intent',
        header: 'Kind',
        cell: ({ row }) => <span className="text-[11px]">{row.original.intent}</span>,
      },
      {
        id: 'proposer',
        accessorFn: r => r.proposer?.cqi ?? -1,
        header: 'Proposer',
        cell: ({ row }) => <PassCell block={row.original.proposer} sourceTooLong={row.original.sourceTooLong} />,
      },
      {
        id: 'refiner',
        accessorFn: r => r.refiner?.cqi ?? -1,
        header: 'After-refiner',
        // Once a test: both grades rest on one text. Here only when there is
        // no proposer grade to say it under.
        cell: ({ row }) => (
          <PassCell block={row.original.refiner} sourceTooLong={row.original.sourceTooLong && !row.original.proposer} />
        ),
      },
      {
        id: 'saved',
        // Saved first, then each step together, unrecorded last.
        accessorFn: r => (r.saved ? 'a' : `b:${r.notSaved?.by ?? 'z'}`),
        header: 'Saved',
        cell: ({ row }) => <SavedCell row={row.original} />,
      },
      {
        id: 'model',
        accessorFn: r => r.model ?? '',
        header: 'Model (after-refiner)',
        cell: ({ row }) =>
          row.original.refiner?.producedByModel === null ? (
            <span className="text-[11px] text-muted-foreground">Refiner not used</span>
          ) : (
            <span className="font-mono text-[11px]">{row.original.model ?? '—'}</span>
          ),
      },
      {
        id: 'auditedAt',
        accessorKey: 'auditedAt',
        header: 'Audited',
        cell: ({ row }) => (
          <span className="whitespace-nowrap text-xs text-muted-foreground">
            {formatDate(row.original.auditedAt, tz)}
          </span>
        ),
      },
    ],
    [tz],
  )

  return (
    <QualityReportTable
      columns={columns}
      data={filtered}
      getRowId={(r, i) => `${r.proposalId}::${r.candidateOrdinal}::${i}`}
      renderExpanded={renderCandidateExpanded}
      isLoading={query.isLoading}
      isError={query.isError}
      errorMessage={query.error instanceof Error ? query.error.message : 'Failed to load report.'}
      truncated={query.data?.truncated ?? false}
      rowCap={query.data?.rowCap ?? 0}
      totalLoaded={rows.length}
      emptyMessage="No scored candidates match these filters."
      toolbar={
        <div className="flex flex-wrap items-end gap-3">
          <ReportFacets band={band} onBandChange={setBand} />
          <CsvExportButton
            fetchCsv={mode => biAPI.reportCsv('candidate-quality', mode, filter, { band })}
            filenameBase="candidate-quality"
            scoresDescription="Identity, both passes' CQI, band and dimension scores, and whether each test was saved. Pivot-friendly."
            fullDescription="Adds the judge's evidence for both passes and the refiner's reason for a test it removed."
          />
        </div>
      }
    />
  )
}
