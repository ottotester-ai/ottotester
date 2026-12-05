import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '@/lib/utils'

/** The shape every soft status shares: a rounded pill, slightly smaller
 * text, kept on one line. `cn` merges it over the base classes below. */
const SOFT_STATUS = 'gap-1 rounded-full text-[11px] whitespace-nowrap'

/**
 * A status pill nobody presses. It offers only soft looks, so a status can't
 * be drawn like a button again: the four status tones, and the six
 * environment tones that color a variant's environment label. The filled
 * and boxed-outline looks were removed once every screen had moved off
 * them. A count or a tag is a `Chip`, not a Badge.
 */
const badgeVariants = cva(
  'inline-flex items-center rounded-md border px-2.5 py-0.5 text-xs font-semibold transition-colors focus:outline-hidden focus:ring-2 focus:ring-ring focus:ring-offset-2',
  {
    variants: {
      variant: {
        production: 'border-transparent bg-green-500/10 text-green-600 dark:text-green-400',
        staging: 'border-transparent bg-yellow-500/10 text-yellow-600 dark:text-yellow-400',
        testing: 'border-transparent bg-orange-500/10 text-orange-600 dark:text-orange-400',
        training: 'border-transparent bg-cyan-500/10 text-cyan-600 dark:text-cyan-400',
        development: 'border-transparent bg-blue-500/10 text-blue-600 dark:text-blue-400',
        custom: 'border-transparent bg-purple-500/10 text-purple-600 dark:text-purple-400',
        // Soft status tones: a status is never a button look. Green is set up
        // and working, gray is not set up yet or nothing to do, amber needs
        // someone to act, red is broken. A working or broken status reads
        // "● Linked" or "● Disconnected", the dot written in its text.
        statusOk: `${SOFT_STATUS} bg-green-100 text-green-800 border-green-300 dark:bg-green-950 dark:text-green-300 dark:border-green-900`,
        statusOff: `${SOFT_STATUS} bg-muted text-muted-foreground border-border`,
        statusWarn: `${SOFT_STATUS} bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-950 dark:text-amber-300 dark:border-amber-900`,
        statusBad: `${SOFT_STATUS} bg-red-100 text-red-800 border-red-300 dark:bg-red-950 dark:text-red-300 dark:border-red-900`,
      },
    },
    // Gray, the neutral status, for a Badge given no variant.
    defaultVariants: {
      variant: 'statusOff',
    },
  }
)

export interface BadgeProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof badgeVariants> {}

function Badge({ className, variant, ...props }: BadgeProps) {
  return (
    <div className={cn(badgeVariants({ variant }), className)} {...props} />
  )
}

export { Badge, badgeVariants }
