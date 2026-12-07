/**
 * One of a test's two review badges, "● Plan" or "● Script": OttoTester's
 * review of the test's plan or of its script, colored by its score.
 *
 * The shared `Badge` look (`badgeVariants`, on a span, since it sits in a
 * row's line of text) in its status tones (green 3 or 4 out of 4, amber 2,
 * red 0 or 1, gray when there is no current review), with the shared
 * `Tooltip`. The tooltip names the review, lists every score it gave by
 * the names Analytics uses (`DIMENSION_DEFINITIONS`), the one that sets the
 * color in bold, each as "N out of 4". The scores are the summary; the
 * review's words are in the drawer. A gray badge's tooltip says why it is
 * gray. A script reviewed in several test blocks shows the one block its
 * color comes from, and says how many there were. The dot is
 * in the text and there is no number, as the shared badge style asks: the
 * number is in the tooltip and the drawer. Pressing one with a review
 * behind it opens that review (`ReviewDrawer`).
 *
 * A `span` with a button's role, not a `button`: in the Tests list it sits
 * inside the row, which is itself a button. Its press doesn't reach the
 * row.
 */
import type { ReactNode } from 'react'
import { Button, Tooltip, badgeVariants } from '@/components/ui'
import { cn } from '@/lib/utils'
import type { ReviewBadgeInfo, ReviewKind, ReviewTone } from '@/lib/api'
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

const TITLE: Record<ReviewKind, string> = {
  plan: 'Plan review',
  written: 'Script review, as written',
  repair: 'Script review, after the latest repair',
}

/** A score's name on screen: the one Analytics uses. */
export function scoreName(id: string): string {
  return getDimensionDefinition(id)?.label ?? id
}

/** The tooltip's title: which review, and for a script reviewed in
 * several blocks, that these are the lowest block's scores. */
function titleOf(badge: ReviewBadgeInfo & { kind: ReviewKind }): string {
  return badge.blocks && badge.blocks > 1 ? `${TITLE[badge.kind]}, the lowest of ${badge.blocks} test blocks` : TITLE[badge.kind]
}

/** A badge with a current review: one the server sent with no `tip`. */
function isCurrent(badge: ReviewBadgeInfo): badge is ReviewBadgeInfo & { kind: ReviewKind } {
  return !!badge.kind && badge.tip === undefined
}

/** The tooltip: a title and every score for a current review; the server's
 * sentence for a gray badge. */
function tipContent(badge: ReviewBadgeInfo): ReactNode {
  if (!isCurrent(badge)) return badge.tip
  const scores = badge.scores ?? []
  return (
    <div className="space-y-1">
      <div className="font-semibold">{titleOf(badge)}</div>
      {scores.length > 0 ? (
        <dl className="grid grid-cols-[1fr_auto] gap-x-3 text-xs">
          {scores.map(s => (
            <div key={s.id} className="contents">
              <dt className={s.setsColour ? 'font-bold' : undefined}>{scoreName(s.id)}</dt>
              <dd className={cn('text-right whitespace-nowrap', s.setsColour ? 'font-bold' : 'text-muted-foreground')}>{s.score} out of 4</dd>
            </div>
          ))}
        </dl>
      ) : badge.score !== undefined && <div className="text-xs">Scored {badge.score} out of 4</div>}
    </div>
  )
}

/** What a screen reader hears: the gray badge's sentence, or the title and
 * each score. */
function spokenOf(badge: ReviewBadgeInfo): string {
  if (!isCurrent(badge)) return badge.tip ?? ''
  const scores = badge.scores?.length ? badge.scores.map(s => `${scoreName(s.id)} ${s.score} out of 4`) : badge.score !== undefined ? [`Scored ${badge.score} out of 4`] : []
  return [`${titleOf(badge)}.`, scores.join(', ')].filter(Boolean).join(' ')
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
          ● {label}
        </Button>
      ) : (
        <span className={look} aria-label={name}>
          ● {label}
        </span>
      )}
    </Tooltip>
  )
}
