/**
 * Progress — a bar for how far along something is. Built on React Aria
 * Components' `ProgressBar`, so a screen reader hears its name and value.
 *
 * Name it with `aria-label` (what is loading: "Uploading invoice.pdf").
 * `value` runs from 0 to `max`.
 */
import { ProgressBar as AriaProgressBar } from 'react-aria-components'
import { cn } from '@/lib/utils'

interface ProgressProps {
  value?: number
  max?: number
  className?: string
  /** What is loading, for a screen reader. */
  'aria-label': string
  'data-testid'?: string
}

function Progress({ className, value = 0, max = 100, ...rest }: ProgressProps) {
  return (
    <AriaProgressBar
      value={value}
      minValue={0}
      maxValue={max}
      aria-label={rest['aria-label']}
      data-testid={rest['data-testid']}
      className={cn('relative h-2 w-full overflow-hidden rounded-full bg-primary/20', className)}
    >
      {({ percentage }) => (
        <div
          className="h-full bg-primary transition-all duration-300 ease-in-out"
          style={{ width: `${Math.min(100, Math.max(0, percentage ?? 0))}%` }}
        />
      )}
    </AriaProgressBar>
  )
}

export { Progress }
