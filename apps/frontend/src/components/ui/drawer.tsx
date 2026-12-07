/**
 * Drawer — right-side slide-over panel for in-context drill-downs.
 *
 * Sibling to `Dialog`: same React Aria Components parts (`ModalOverlay`,
 * `Modal`, `Dialog`), different shape. Used by the App Integrations tab to
 * drill into a variant's trigger rules and Slack overrides without leaving
 * the app's settings.
 *
 * **Why not extend Dialog?** Dialog is a centered card over the page; a
 * drawer is a tray slid in from the side, with the page it came from still
 * beside it. One component with a `placement` prop would blur the two for
 * every caller, and the shared parts are only a few lines.
 *
 * **Accessibility.** React Aria keeps focus inside the panel, gives it back
 * on close, hides the page behind it from screen readers, and closes only
 * the top one of several open layers on Escape. A click outside closes it.
 * Escape closes by default; the host can opt out with
 * `closeOnEscape={false}` for a form with an unsaved-changes guard.
 *
 * **URL state is the caller's job.** The drawer takes `open` and
 * `onOpenChange`, and calls the handler when the user closes it. The host
 * wires those into `useSearchParams` so the drawer state is bookmarkable.
 * See `AppIntegrationsTab.tsx`.
 */
import * as React from 'react'
import { Dialog as AriaDialog, Modal, ModalOverlay } from 'react-aria-components'
import { X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from './button'
import { PANEL_NO_SCROLL } from './dialog'

// ── Context ─────────────────────────────────────────────────────────────

interface DrawerContextValue {
  open: boolean
  onOpenChange: (open: boolean) => void
  closeOnEscape: boolean
}

const DrawerContext = React.createContext<DrawerContextValue | null>(null)

// ── Root ─────────────────────────────────────────────────────────────────

interface DrawerProps {
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** Close when the user presses ESC. Default true. A future form with
   * unsaved changes can pass `false` and run its own dirty-check before
   * calling the handler. */
  closeOnEscape?: boolean
  children: React.ReactNode
}

function Drawer({ open = false, onOpenChange, closeOnEscape = true, children }: DrawerProps) {
  const value = React.useMemo<DrawerContextValue>(
    () => ({ open, onOpenChange: onOpenChange ?? (() => {}), closeOnEscape }),
    [open, onOpenChange, closeOnEscape],
  )
  return <DrawerContext.Provider value={value}>{children}</DrawerContext.Provider>
}

// ── Content ──────────────────────────────────────────────────────────────

interface DrawerContentProps extends React.HTMLAttributes<HTMLDivElement> {
  children: React.ReactNode
  className?: string
  /** Accessible label for the panel. Should name the drawer's subject
   * (e.g. "Trigger rules for Staging"). Required for a11y; rendered
   * visually inside `DrawerHeader` when present, also wired as
   * `aria-label` on the panel for screen readers. */
  ariaLabel?: string
  /** Classes for the dimmed backdrop behind the drawer. */
  overlayClassName?: string
}

function DrawerContent({ children, className, ariaLabel, overlayClassName, ...rest }: DrawerContentProps) {
  const ctx = React.useContext(DrawerContext)
  if (!ctx) throw new Error('DrawerContent must be used within Drawer')

  return (
    <ModalOverlay
      isOpen={ctx.open}
      onOpenChange={ctx.onOpenChange}
      isDismissable
      isKeyboardDismissDisabled={!ctx.closeOnEscape}
      className={cn('fixed inset-0 z-50 bg-black/40 backdrop-blur-xs animate-in fade-in-0', overlayClassName)}
    >
      <Modal
        className={cn(
          // Right-anchored slide-in. 540px on wide screens, full width on
          // narrow ones so the rules list stays readable.
          'fixed right-0 top-0 bottom-0 z-50 flex flex-col bg-background border-l shadow-xl',
          'w-full sm:w-[540px] max-w-[90vw]',
          'animate-in slide-in-from-right duration-200',
          className,
        )}
        // Only DrawerBody scrolls; see `PANEL_NO_SCROLL` in dialog.tsx.
        style={PANEL_NO_SCROLL}
      >
        <AriaDialog
          aria-label={ariaLabel}
          className="flex min-h-0 flex-1 flex-col outline-hidden"
          {...(rest as React.ComponentProps<typeof AriaDialog>)}
        >
          {children}
        </AriaDialog>
      </Modal>
    </ModalOverlay>
  )
}

// ── Header / Body / Footer (mirrors Dialog's shape) ─────────────────────

interface DrawerHeaderProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Tiny label above the title, all-caps. Mirrors the mockup's
   * "Trigger rules" eyebrow. */
  eyebrow?: string
  /** The visible title. Distinct from the panel's `aria-label` so a
   * screen reader can hear "Trigger rules for Staging" while the eye
   * reads the two-line "Trigger rules" + "Staging" pattern. */
  title?: string
  /** Optional sub-line — the rule-fire description in the mockup. */
  subtitle?: React.ReactNode
}

function DrawerHeader({
  eyebrow,
  title,
  subtitle,
  className,
  children,
  ...props
}: DrawerHeaderProps) {
  const ctx = React.useContext(DrawerContext)
  if (!ctx) throw new Error('DrawerHeader must be used within Drawer')
  return (
    <div
      className={cn(
        'flex items-start gap-3 px-5 py-4 border-b shrink-0',
        className,
      )}
      {...props}
    >
      <div className="flex-1 min-w-0">
        {eyebrow && (
          <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground mb-0.5">
            {eyebrow}
          </p>
        )}
        {title && (
          <h2 className="text-lg font-semibold leading-tight">{title}</h2>
        )}
        {subtitle && (
          <p className="mt-1 text-xs text-muted-foreground">{subtitle}</p>
        )}
        {children}
      </div>
      <Button
        variant="bare"
        type="button"
        onPress={() => ctx.onOpenChange(false)}
        className="rounded-sm p-1 text-muted-foreground hover:text-foreground hover:bg-muted data-[focus-visible]:ring-2 data-[focus-visible]:ring-ring"
        aria-label="Close"
      >
        <X className="h-4 w-4" />
      </Button>
    </div>
  )
}

function DrawerBody({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={cn('flex-1 overflow-y-auto px-5 py-4', className)} {...props} />
  )
}

function DrawerFooter({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        'flex items-center justify-end gap-2 px-5 py-3 border-t shrink-0',
        className,
      )}
      {...props}
    />
  )
}

export { Drawer, DrawerContent, DrawerHeader, DrawerBody, DrawerFooter }
