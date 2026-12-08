/**
 * One of a test's two review badges, "Plan" or "Script": OttoTester's
 * review of the test's plan or of its script, colored by the average of
 * its scores (the server's `averageTone`).
 *
 * The shared `Badge` look (`badgeVariants`, on a span, since it sits in a
 * row's line of text) in its status tones (green 3 or 4 out of 4, amber 2,
 * red 0 or 1, gray when there is no current review or no score to
 * average), with the shared `Tooltip`. There is no dot: the color carries
 * the score. The tooltip is titled "Plan review" or "Script review" and
 * lists every score the same way, by the names Analytics uses
 * (`DIMENSION_DEFINITIONS`), each as "N out of 4" or "Not scored for this
 * test". The scores are the summary; the review's words are in the drawer.
 * A failed repair says why it is red. A script with several tests shows
 * only the first test's scores, under its name, and how many tests there
 * are: a file can hold ten or more, and the drawer shows them all. A gray
 * badge with no current review says why it is gray. Pressing one with a
 * review behind it opens that review (`ReviewDrawer`).
 *
 * A `span` with a button's role, not a `button`: in the Tests list it sits
 * inside the row, which is itself a button. Its press doesn't reach the
 * row.
 */
import type { ReactNode } from 'react'
import { Button, Tooltip, badgeVariants } from '@/components/ui'
import { cn } from '@/lib/utils'
import type { ReviewBadgeInfo, ReviewKind, ReviewScore, ReviewTone } from '@/lib/api'
import { getDimensionDefinition } from '@/components/bi/qualityCharts/dimensionDefinitions'

const VARIANT: Record<ReviewTone, 'statusOk' | 'statusWarn' | 'statusBad' | 'statusOff'> = {
  good: 'statusOk',
  fair: 'statusWarn',
  poor: 'statusBad',
  none: 'statusOff',
}

/** What a badge shows while the reviews are being read, or when they
 * couldn't be: gray, with nothing to open. The server words every badge it
 * returns; this is only the gap before or without one. */
export const NO_REVIEW: { plan: ReviewBadgeInfo; script: ReviewBadgeInfo } = {
  plan: { tone: 'none', tip: "No review of this test's plan to show." },
  script: { tone: 'none', tip: "No review of this test's script to show." },
}

/** The review's title, in the tooltip and the drawer. Whether a script
 * review is of the script as written or after a repair is on the drawer's
 * "Reviewed …" line. */
export const REVIEW_TITLE: Record<ReviewKind, string> = {
  plan: 'Plan review',
  written: 'Script review',
  repair: 'Script review',
}

/** What a score the review didn't give reads, wherever it is shown. */
export const NOT_SCORED = 'Not scored for this test'

/** A score's name on screen: the one Analytics uses. */
export function scoreName(id: string): string {
  return getDimensionDefinition(id)?.label ?? id
}

/** A badge with a current review: one the server sent with no `tip`. */
function isCurrent(badge: ReviewBadgeInfo): badge is ReviewBadgeInfo & { kind: ReviewKind } {
  return !!badge.kind && badge.tip === undefined
}

/** The line under a script with several tests' first test. */
function countLine(tests: number): string {
  return `This script has ${tests} tests. Open the review to see them all.`
}

/** The tooltip: a title and every score for a current review; the server's
 * sentence for a badge with none. */
function tipContent(badge: ReviewBadgeInfo): ReactNode {
  if (!isCurrent(badge)) return badge.tip
  const scores = badge.scores ?? []
  return (
    <div className="space-y-1">
      <div className="font-semibold">{REVIEW_TITLE[badge.kind]}</div>
      {badge.failedRepair && <div className="text-xs">{badge.failedRepair}</div>}
      {badge.testName && <div className="text-xs font-semibold pt-1">{badge.testName}</div>}
      {scores.length > 0 && (
        <dl className="grid grid-cols-[1fr_auto] gap-x-3 text-xs">
          {scores.map(s => (
            <div key={s.id} className="contents">
              <dt>{scoreName(s.id)}</dt>
              <dd className={cn('text-right whitespace-nowrap text-muted-foreground', s.score === null && 'italic')}>
                {s.score === null ? NOT_SCORED : `${s.score} out of 4`}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {(badge.tests ?? 0) > 1 && <div className="text-xs pt-1">{countLine(badge.tests!)}</div>}
    </div>
  )
}

/** One score as a screen reader hears it. */
function spokenScore(s: ReviewScore): string {
  return s.score === null ? `${scoreName(s.id)}, ${NOT_SCORED.toLowerCase()}` : `${scoreName(s.id)} ${s.score} out of 4`
}

/** What a screen reader hears: the gray badge's sentence, or what the
 * tooltip shows, in the same order. */
function spokenOf(badge: ReviewBadgeInfo): string {
  if (!isCurrent(badge)) return badge.tip ?? ''
  const scores = (badge.scores ?? []).map(spokenScore).join(', ')
  return [
    `${REVIEW_TITLE[badge.kind]}.`,
    badge.failedRepair,
    scores && `${badge.testName ? `${badge.testName}: ` : ''}${scores}.`,
    (badge.tests ?? 0) > 1 ? countLine(badge.tests!) : undefined,
  ].filter(Boolean).join(' ')
}

export interface ReviewBadgeProps {
  label: 'Plan' | 'Script'
  badge: ReviewBadgeInfo
  /** Opens the review; not offered when there is none behind the badge. */
  onOpen?: () => void
}

export function ReviewBadge({ label, badge, onOpen }: ReviewBadgeProps) {
  const open = badge.kind && onOpen ? onOpen : undefined
  const look = cn(badgeVariants({ variant: VARIANT[badge.tone] }), open && 'cursor-pointer')
  const name = `${label}: ${spokenOf(badge)}`
  return (
    <Tooltip wrap content={tipContent(badge)}>
      {open ? (
        // A real button: Enter and Space open the review, and a press
        // stays with it. Never put it inside another button: a row that
        // can be picked sets it beside its own button.
        <Button variant="bare" type="button" aria-label={name} onPress={open} className={look}>
          {label}
        </Button>
      ) : (
        <span className={look} aria-label={name}>
          {label}
        </span>
      )}
    </Tooltip>
  )
}
