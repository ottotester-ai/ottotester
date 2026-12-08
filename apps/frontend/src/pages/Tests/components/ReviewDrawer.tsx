/**
 * OttoTester's review behind one of a test's badges, in its own words: the
 * shared `Drawer`, beside the Tests page.
 *
 * It is titled "Plan review" or "Script review", with no score in its
 * header, and says when the review was made: when the test was planned,
 * when the script was written, or after the latest repair. A failed repair
 * says why it is red. Then, for each test block (under the test's name
 * when a script holds several), the words that set the scene, every score
 * in its own section with its own words for it (named as Analytics names
 * them, none singled out, a missing one as "Not scored for this test"), a
 * fixed rule's reason under the score it marked down, and what
 * OttoTester's fixed rules found. A repair also shows the lines it
 * changed, in the existing `DiffPane`, from the code before it as the
 * review saved it to the code now.
 *
 * The labels for each saved field live here, the one place the screen
 * words them. The text under them is the review's.
 */
import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { Button, Drawer, DrawerBody, DrawerContent, DrawerFooter, DrawerHeader, badgeVariants } from '@/components/ui'
import { testReviewsAPI, type ReviewBlock, type ReviewDetail, type ReviewKind } from '@/lib/api'
import { NOT_SCORED, REVIEW_TITLE, scoreName } from './ReviewBadge'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import { formatLocalDateTime } from '@/lib/utils'
import { DiffPane } from './DiffPane'

/** Each saved field's label. A score's own words that need no label of
 * their own read "Review". */
const FIELD_LABEL: Record<string, string> = {
  representativeStep: 'The step that matters',
  failureContext: 'The failure it repaired',
  postHealFailureDiagnosis: 'Why it still fails',
  actionPerformed: 'What the test does',
  behaviorEvidence: 'Whether that proves it works',
  strongestAssertion: 'Its strongest check',
  strongestExpect: 'Its strongest check',
  faultCheck: 'The fault check',
}
const labelOf = (key: string) => FIELD_LABEL[key] ?? 'Review'

const caption = 'text-[11px] font-semibold uppercase tracking-wide text-muted-foreground'

function Fields({ fields }: { fields: Record<string, string> }) {
  return (
    <dl className="space-y-3">
      {Object.entries(fields).map(([key, value]) => (
        <div key={key}>
          <dt className={caption}>{labelOf(key)}</dt>
          <dd className="mt-1 text-sm whitespace-pre-wrap">{value}</dd>
        </div>
      ))}
    </dl>
  )
}

/** One test block: its scene, each score with its words, and the rules. */
function Block({ block }: { block: ReviewBlock }) {
  return (
    <div className="space-y-4">
      {Object.keys(block.context).length > 0 && <Fields fields={block.context} />}
      {block.scores.map(s => (
        <section key={s.id} className="rounded-md border px-3 py-2.5 space-y-2" aria-label={scoreName(s.id)}>
          <h4 className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-semibold">{scoreName(s.id)}</span>
            {s.score !== null && <span className={badgeVariants({ variant: tone(s.score) })}>● {s.score} out of 4</span>}
          </h4>
          {s.score === null && <p className="text-xs text-muted-foreground italic">{NOT_SCORED}</p>}
          {Object.keys(s.fields).length > 0 && <Fields fields={s.fields} />}
          {Object.keys(s.fields).length === 0 && <p className="text-xs text-muted-foreground">The review saves no words for this score.</p>}
          {s.capReason && (
            <p className="text-sm rounded-md border bg-muted/40 px-2.5 py-1.5">Marked down by a fixed rule: {s.capReason}</p>
          )}
        </section>
      ))}
      {block.rules.length > 0 && (
        <div>
          <p className={caption}>What OttoTester's rules found</p>
          <ul className="mt-1 list-disc pl-5 text-sm space-y-0.5">
            {block.rules.map(r => <li key={r}>{r}</li>)}
          </ul>
        </div>
      )}
    </div>
  )
}

const WHEN: Record<ReviewKind, string> = {
  plan: 'when the test was planned',
  written: 'when the script was written',
  repair: 'after the latest repair',
}

function tone(score: number): 'statusOk' | 'statusWarn' | 'statusBad' {
  return score >= 3 ? 'statusOk' : score === 2 ? 'statusWarn' : 'statusBad'
}

export interface ReviewDrawerProps {
  /** The test and which of its badges was pressed, or null when closed. */
  open: { testCaseId: string; which: 'plan' | 'script' } | null
  onClose: () => void
}

export function ReviewDrawer({ open, onClose }: ReviewDrawerProps) {
  const tz = useUserTimezone()
  const [detail, setDetail] = useState<ReviewDetail | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setDetail(null)
    setFailed(false)
    if (!open) return
    let live = true
    testReviewsAPI.get(open.testCaseId, open.which)
      .then(d => { if (live) setDetail(d) })
      .catch(() => { if (live) setFailed(true) })
    return () => { live = false }
  }, [open?.testCaseId, open?.which])

  if (!open) return null
  return (
    <Drawer open onOpenChange={o => !o && onClose()}>
      <DrawerContent ariaLabel="OttoTester's review">
        {detail ? (
          <>
            <DrawerHeader
              eyebrow={REVIEW_TITLE[detail.kind]}
              title={detail.testName}
              subtitle={`Reviewed ${formatLocalDateTime(detail.reviewedAt, tz)}, ${WHEN[detail.kind]}`}
            />
            <DrawerBody className="space-y-5">
              {detail.failedRepair && (
                // An out-of-date review's badge is gray, so only a current
                // one says it shows red; the reason stays either way.
                <p className={detail.current
                  ? 'text-sm rounded-md border px-3 py-2 bg-red-50 text-red-800 border-red-300 dark:bg-red-950 dark:text-red-300 dark:border-red-900'
                  : 'text-sm rounded-md border bg-muted/40 px-3 py-2'}>
                  {detail.failedRepair}{detail.current && ' This review shows red whatever its scores.'}
                </p>
              )}
              {!detail.current && (
                <p className="text-sm rounded-md border bg-muted/40 px-3 py-2">
                  {detail.kind === 'plan'
                    ? "The test's steps have changed since this review, so it no longer describes them."
                    : 'The script has changed since this review, so it no longer describes it.'}
                </p>
              )}
              {detail.blocks.map((block, i) => (
                <section key={i} className="space-y-3">
                  {detail.blocks.length > 1 && <h3 className="text-sm font-semibold">{block.testName}</h3>}
                  <Block block={block} />
                </section>
              ))}
              {detail.diff && (
                <div>
                  <p className={`${caption} mb-1`}>Lines the repair changed</p>
                  <div className="h-72 border rounded-md overflow-hidden">
                    <DiffPane original={detail.diff.before} modified={detail.diff.after} originalLabel="Before the repair" modifiedLabel="Now" />
                  </div>
                </div>
              )}
              <p className="text-xs text-muted-foreground border-t pt-3">
                This is the review as OttoTester saved it. The badge turns gray when the {detail.kind === 'plan' ? "test's steps change" : 'script changes'}, until the next review.
              </p>
            </DrawerBody>
          </>
        ) : (
          <>
            <DrawerHeader eyebrow="OttoTester's review" title={failed ? "Couldn't load the review" : 'Loading…'} />
            <DrawerBody>
              {failed
                ? <p className="text-sm text-muted-foreground">Close this and try again.</p>
                : <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />}
            </DrawerBody>
          </>
        )}
        <DrawerFooter>
          <Button variant="outline" onPress={onClose}>Close</Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  )
}
