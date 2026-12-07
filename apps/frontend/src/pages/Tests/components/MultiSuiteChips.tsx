/**
 * Multi-suite membership chips for a single test, with an inline
 * "+ add to suite" picker.
 *
 * Each chip is removable (click the ×); the "+" opens a menu (the
 * shared Menu) listing every suite this test is NOT already in.
 * Picking a suite from it adds the test to it. The compact form opens
 * a React Aria popover holding the chips and the same list.
 *
 * **Save semantics:** every toggle (add OR remove) fires an
 * immediate `PUT /test-suites/:id` with the entire updated
 * `testCaseIds` array — that's the only mutation surface the
 * backend exposes today. Matches TestPlan.tsx's "immediate save
 * per chip toggle" pattern (its tags editor at line 256).
 * Last-write-wins is accepted; concurrent edits across two
 * browser tabs could race but the resulting state is still a
 * valid membership set.
 *
 * Loading: brief disable on the button while the request is in
 * flight. Errors surface via the `onError` callback (the parent
 * decides how to display).
 */
import { useMemo, useState } from 'react'
import { Button as AriaButton, Dialog, DialogTrigger, Popover } from 'react-aria-components'
import { ChevronDown, Plus, X } from 'lucide-react'
import { Chip, DialogError, Menu } from '@/components/ui'
import { useTitle } from '@/components/ui/useTitle'
import { testSuitesAPI } from '@/lib/api'
import type { TestSuite } from '@/types'

export interface MultiSuiteChipsProps {
  /** All suites in the current variant scope (so the picker can
   * surface suites this test isn't in yet). */
  allSuites: TestSuite[]
  /** Id of the test case whose memberships we're rendering. */
  testCaseId: string
  /** Called after a successful add/remove so the parent can
   * refetch + re-render. The parent owns the source of truth for
   * suite membership; this component only mutates the server. */
  onChanged: () => void | Promise<void>
  /** Surface server errors (e.g. permission denied, 5xx). The
   * parent renders an inline banner. */
  onError?: (message: string) => void
  /** Compact trigger for the header's row-2 strip: shows the
   * first suite name and a "+N" overflow, opening one popover that
   * holds the removable chips and the add-a-suite list. Same mutations
   * as the inline form; only the presentation differs. */
  compact?: boolean
}

export function MultiSuiteChips({
  allSuites,
  testCaseId,
  onChanged,
  onError,
  compact = false,
}: MultiSuiteChipsProps) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  // A failure shown inside the open pop-up too: the page behind it is hidden
  // from screen readers while it is open, so an error only there is never
  // read out.
  const [popupError, setPopupError] = useState<string | null>(null)
  // React Aria's button drops a title, so the compact chip's hover text is
  // set on it directly.
  const chipTitle = useTitle<HTMLButtonElement>('Suites this test is in')

  const memberOf = useMemo(
    () => allSuites.filter((s) => s.testCaseIds.includes(testCaseId)),
    [allSuites, testCaseId],
  )
  const notMemberOf = useMemo(
    () => allSuites.filter((s) => !s.testCaseIds.includes(testCaseId)),
    [allSuites, testCaseId],
  )

  // Partial-payload updates — only send the field we're changing.
  // The prior `...suite` spread could clobber concurrent header
  // edits (name / description) if a save-on-blur fired between the
  // chip click and the PUT.
  async function addToSuite(suite: TestSuite) {
    if (busy) return
    setBusy(true)
    setPopupError(null)
    try {
      await testSuitesAPI.update(suite.id, {
        testCaseIds: [...suite.testCaseIds, testCaseId],
      })
      await onChanged()
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed to add to suite'
      setPopupError(message)
      onError?.(message)
    } finally {
      setBusy(false)
    }
  }

  async function removeFromSuite(suite: TestSuite) {
    if (busy) return
    setBusy(true)
    setPopupError(null)
    try {
      await testSuitesAPI.update(suite.id, {
        testCaseIds: suite.testCaseIds.filter((id) => id !== testCaseId),
      })
      await onChanged()
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed to remove from suite'
      setPopupError(message)
      onError?.(message)
    } finally {
      setBusy(false)
    }
  }

  if (compact) {
    // A popover, not a menu: it holds the chips, each with its own remove
    // button, beside the list to add. React Aria draws it at the page level
    // next to the chip, so the row-2 strip can scroll without clipping it,
    // and closes it on Escape or a press outside.
    return (
      <DialogTrigger
        isOpen={menuOpen}
        onOpenChange={(open) => {
          setMenuOpen(open)
          if (!open) setPopupError(null)
        }}
      >
        <Chip asChild>
          <AriaButton ref={chipTitle}>
            <span className="text-muted-foreground font-normal">Suites</span>
            {memberOf.length === 0 ? (
              <span className="text-muted-foreground">none</span>
            ) : (
              <>
                {/* Name truncates; the "+N" count keeps its own space so a
                    long first suite name can't hide how many more there are. */}
                <span className="truncate max-w-[9rem]">{memberOf[0].name}</span>
                {memberOf.length > 1 && (
                  <span className="text-muted-foreground shrink-0">+{memberOf.length - 1}</span>
                )}
              </>
            )}
            <ChevronDown className="h-3 w-3 shrink-0" />
          </AriaButton>
        </Chip>
        <Popover placement="bottom end" offset={4} containerPadding={8} className="z-50 w-64 rounded-md border bg-popover shadow-lg p-2 outline-hidden">
          <Dialog aria-label="Suites this test is in" className="outline-hidden">
              <div className="text-[10px] uppercase tracking-wider text-muted-foreground font-semibold mb-1.5">
                In suites
              </div>
              {memberOf.length === 0 ? (
                <div className="text-xs text-muted-foreground italic mb-1">Not in any suite yet</div>
              ) : (
                <div className="flex flex-wrap gap-1.5 mb-1">
                  {memberOf.map((s) => (
                    <Chip key={s.id} asChild className="hover:bg-transparent">
                      <span>
                        {s.name}
                        <button
                          onClick={() => removeFromSuite(s)}
                          disabled={busy}
                          className="hover:text-destructive disabled:opacity-50"
                          aria-label={`Remove from ${s.name}`}
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    </Chip>
                  ))}
                </div>
              )}
              {notMemberOf.length > 0 && (
                <>
                  <div className="border-t my-1.5" />
                  <div className="text-[10px] uppercase tracking-wider text-muted-foreground font-semibold mb-1">
                    Add to a suite
                  </div>
                  <div className="max-h-48 overflow-y-auto">
                    {notMemberOf.map((s) => (
                      <button
                        key={s.id}
                        onClick={() => addToSuite(s)}
                        disabled={busy}
                        className="w-full text-left px-2 py-1.5 text-sm rounded hover:bg-muted/50 disabled:opacity-50 truncate"
                        title={s.name}
                      >
                        {s.name}
                        <span className="ml-2 text-[10px] text-muted-foreground">
                          {s.testCaseIds.length} tests
                        </span>
                      </button>
                    ))}
                  </div>
                </>
              )}
            <DialogError className="mt-2 text-xs">{popupError}</DialogError>
          </Dialog>
        </Popover>
      </DialogTrigger>
    )
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="text-[10px] uppercase tracking-wider text-muted-foreground font-semibold mr-1">
        In suites
      </span>
      {memberOf.length === 0 && (
        <span className="text-xs text-muted-foreground italic">none</span>
      )}
      {memberOf.map((s) => (
        <Chip key={s.id} asChild className="hover:bg-transparent">
          <span>
            {s.name}
            <button
              onClick={() => removeFromSuite(s)}
              disabled={busy}
              className="hover:text-destructive disabled:opacity-50"
              aria-label={`Remove from ${s.name}`}
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        </Chip>
      ))}
      {notMemberOf.length === 0 ? (
        // A menu with no items draws nothing, so the full state draws its
        // disabled button here, with the hover text saying why.
        <button
          type="button"
          disabled
          title="Already in every suite"
          className="inline-flex items-center gap-0.5 px-2 py-0.5 text-xs rounded-full border border-dashed border-border text-muted-foreground disabled:opacity-50"
        >
          <Plus className="h-3 w-3" />
          all suites
        </button>
      ) : (
        <Menu
          ariaLabel="Add to a suite"
          triggerTitle="Add to a suite"
          triggerDisabled={busy}
          trigger={
            <>
              <Plus className="h-3 w-3" />
              add
            </>
          }
          triggerClassName="inline-flex items-center gap-0.5 px-2 py-0.5 text-xs rounded-full border border-dashed border-border text-muted-foreground hover:text-primary hover:border-primary data-[disabled]:opacity-50"
          placement="bottom start"
          menuClassName="w-56 max-h-64 overflow-y-auto"
          items={notMemberOf.map((s) => ({
            key: s.id,
            label: s.name,
            trailing: <span className="text-[10px] text-muted-foreground">{s.testCaseIds.length} tests</span>,
            disabled: busy,
            onClick: () => void addToSuite(s),
          }))}
        />
      )}
    </div>
  )
}
