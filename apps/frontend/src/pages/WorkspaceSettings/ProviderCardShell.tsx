/**
 * `ProviderCardShell` — the collapsible provider-card chrome shared by every
 * integration card on Workspace Settings → Integrations (GitHub, Slack, and
 * the issue tracker).
 *
 * Extracted from `Integrations.tsx` (introduced there for the GitHub
 * and Slack cards). The issue-tracker card is the third consumer, so
 * the shell moved to its own module — importing it back from `Integrations.tsx`
 * would create a cycle, since that page imports `IssueTrackerCard`. This is the
 * "promote to a shared primitive when a second use site appears" note the
 * original in-file component carried.
 *
 * The card is a `Disclosure`: the header row (provider name and connection
 * summary) is its button, inside the card's heading, so the whole row opens
 * and closes it; the body (connection details or the empty-state CTA) lives
 * below. The body stays in the page while closed (`keepMounted`), as it did
 * in the `<details>` this was, so a half-filled form survives a collapse.
 *
 * The `open` prop is controlled (the parent drives it from local state) so a
 * default-open heuristic can initialize once and the operator's manual toggle
 * wins after. `onOpenChange` fires on every toggle so the parent stays in sync.
 */
import { ChevronDown } from 'lucide-react'
import type { ReactNode } from 'react'
import { Disclosure, DisclosurePanel, DisclosureTrigger } from '@/components/ui'

export function ProviderCardShell({
  headingId,
  providerName,
  summary,
  open,
  onOpenChange,
  children,
  /** Optional className spaced onto the card. */
  className,
}: {
  headingId: string
  providerName: string
  summary: ReactNode
  open: boolean
  onOpenChange: (next: boolean) => void
  children: ReactNode
  className?: string
}) {
  return (
    <Disclosure
      expanded={open}
      onExpandedChange={onOpenChange}
      className={`group rounded-lg border bg-card ${className ?? ''}`}
      data-testid={`provider-card-${providerName.toLowerCase()}`}
    >
      <h3 id={headingId} className="text-sm font-semibold">
        <DisclosureTrigger className="flex w-full items-center justify-between gap-3 cursor-pointer px-4 py-3 text-left select-none rounded-lg outline-hidden data-[focus-visible]:ring-2 data-[focus-visible]:ring-ring">
          <span className="flex items-center gap-3 min-w-0">
            <span>{providerName}</span>
            <span className="text-xs font-normal">{summary}</span>
          </span>
          <ChevronDown
            className="h-4 w-4 text-muted-foreground transition-transform group-data-[expanded]:rotate-180"
            aria-hidden="true"
          />
        </DisclosureTrigger>
      </h3>
      <DisclosurePanel id={`${headingId}-body`} keepMounted className="border-t px-4 py-3 space-y-4">
        {children}
      </DisclosurePanel>
    </Disclosure>
  )
}
