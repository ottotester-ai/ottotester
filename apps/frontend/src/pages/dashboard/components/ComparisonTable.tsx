/**
 * The per-class test table on the Compare screen.
 *
 * Shows the rows of one diff class: test name, its last-run-wins
 * status in bucket A and bucket B, and a flake marker for either
 * side. The server caps rows per class — when `count` exceeds the
 * rows returned, a footer notes the truncation.
 */
import {
  Badge,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui'
import type {
  ComparisonClass,
  ComparisonTestRow,
  TestExecutionStatus,
} from '@/types'

interface ComparisonTableProps {
  cls: ComparisonClass
  rows: ComparisonTestRow[]
  /** Exact (uncapped) total for this class. */
  count: number
  /** Column header for bucket A — the release value or date window. */
  aLabel: string
  /** Column header for bucket B. */
  bLabel: string
}

/** What each class's table holds, for a screen reader. */
const TABLE_NAME: Record<ComparisonClass, string> = {
  regressions: 'Regressions',
  fixes: 'Fixes',
  stablePass: 'Passing in both',
  stableFail: 'Failing in both',
  added: 'Added tests',
  removed: 'Removed tests',
}

const EMPTY_COPY: Record<ComparisonClass, string> = {
  regressions: 'No regressions — nothing passing in A started failing in B. 🎉',
  fixes: 'No fixes — nothing failing in A recovered in B.',
  stablePass: 'No consistently-passing tests across both buckets.',
  stableFail: 'No consistently-failing tests across both buckets.',
  added: 'No tests are present in B but absent from A.',
  removed: 'No tests are present in A but absent from B.',
}

export function ComparisonTable({
  cls,
  rows,
  count,
  aLabel,
  bLabel,
}: ComparisonTableProps) {
  if (rows.length === 0) {
    return (
      <div className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
        {EMPTY_COPY[cls]}
      </div>
    )
  }

  return (
    <div className="space-y-2">
      <Table aria-label={TABLE_NAME[cls]}>
        <TableHeader>
          <TableRow>
            <TableHead>Test</TableHead>
            <TableHead className="w-32">{aLabel}</TableHead>
            <TableHead className="w-32">{bLabel}</TableHead>
            <TableHead className="w-24">Flake</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.testScriptId}>
              <TableCell className="font-medium">{row.testName}</TableCell>
              <TableCell>
                <StatusBadge status={row.aStatus} />
              </TableCell>
              <TableCell>
                <StatusBadge status={row.bStatus} />
              </TableCell>
              <TableCell>
                <FlakeMarker flakeA={row.flakeA} flakeB={row.flakeB} />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {count > rows.length && (
        <p className="text-xs text-muted-foreground px-1">
          Showing the first {rows.length} of {count} — narrow the comparison
          (e.g. add a suite filter) to see the rest.
        </p>
      )}
    </div>
  )
}

/** Status pill for one bucket's last-run-wins outcome. `null` means
 * the test wasn't present in that bucket (added / removed rows). */
function StatusBadge({ status }: { status: TestExecutionStatus | null }) {
  if (status === null) {
    return <span className="text-muted-foreground">—</span>
  }
  if (status === 'passed') {
    return <Badge variant="statusOk">pass</Badge>
  }
  if (status === 'skipped') {
    return <Badge variant="statusOff">skip</Badge>
  }
  // failed | timedOut | interrupted — all surface as a red status,
  // keeping the specific kind visible for timeouts/interrupts.
  return (
    <Badge variant="statusBad">{status === 'failed' ? 'fail' : status}</Badge>
  )
}

/** Marks which side(s) the test was observed flaking on (saw both a
 * pass and a fail within that bucket's runs). */
function FlakeMarker({
  flakeA,
  flakeB,
}: {
  flakeA: boolean
  flakeB: boolean
}) {
  if (!flakeA && !flakeB) {
    return <span className="text-muted-foreground">—</span>
  }
  return (
    <div className="flex gap-1">
      {flakeA && (
        <Badge variant="statusWarn" className="text-[10px] px-1.5 py-0">
          A
        </Badge>
      )}
      {flakeB && (
        <Badge variant="statusWarn" className="text-[10px] px-1.5 py-0">
          B
        </Badge>
      )}
    </div>
  )
}
