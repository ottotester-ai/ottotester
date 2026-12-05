import * as React from 'react'
import { HelpCircle } from 'lucide-react'
import { cn } from '@/lib/utils'
import { HelpPanel } from './HelpPanel'

interface HelpIconButtonProps {
  slug: string
  className?: string
  label?: string
}

export function HelpIconButton({ slug, className, label = 'Open help' }: HelpIconButtonProps) {
  const [open, setOpen] = React.useState(false)
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={label}
        className={cn(
          'inline-flex items-center justify-center rounded-sm opacity-70 hover:opacity-100',
          'focus:outline-hidden focus:ring-2 focus:ring-ring',
          className,
        )}
      >
        <HelpCircle className="h-4 w-4" />
      </button>
      <HelpPanel slug={slug} open={open} onOpenChange={setOpen} />
    </>
  )
}

interface HelpInlineLinkProps {
  slug: string
  children: React.ReactNode
  className?: string
}

export function HelpInlineLink({ slug, children, className }: HelpInlineLinkProps) {
  const [open, setOpen] = React.useState(false)
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={cn(
          'inline text-primary hover:underline focus:outline-hidden focus:ring-2 focus:ring-ring',
          className,
        )}
      >
        {children}
      </button>
      <HelpPanel slug={slug} open={open} onOpenChange={setOpen} />
    </>
  )
}
