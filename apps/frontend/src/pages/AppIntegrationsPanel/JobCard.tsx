/**
 * A card in an app's Integrations panel, named for its job: the job's icon
 * on a soft tile, the title, an optional status, and one line saying what
 * the card does. The system a card uses shows inside it, never in its name,
 * so a card keeps its name whichever system backs it.
 *
 * Its own file, beside the panel's other parts, because two places draw it:
 * the panel's CI integration and Notifications cards, and the Issues card,
 * which also stands alone in the Proposed tab's drawer and is imported by
 * the panel, so it can't import from the panel.
 */
import type { ReactNode } from 'react'

export function JobCard({
  headingId,
  icon,
  title,
  job,
  badge,
  children,
}: {
  headingId: string
  /** A lucide icon for the job, about 16px. */
  icon: ReactNode
  title: string
  /** One line: what the card does for this app. */
  job: string
  /** The card's status, a soft `Badge`. None when no status would be true. */
  badge?: ReactNode
  children: ReactNode
}) {
  return (
    <section aria-labelledby={headingId} className="rounded-lg border bg-card p-4">
      <header className="flex items-center gap-3 mb-2">
        <div className="flex items-center justify-center h-8 w-8 shrink-0 rounded-md bg-primary/10 text-primary">
          {icon}
        </div>
        <h3 id={headingId} className="text-sm font-semibold flex-1">
          {title}
        </h3>
        {badge}
      </header>
      <p className="mb-3 text-xs text-muted-foreground">{job}</p>
      {children}
    </section>
  )
}
