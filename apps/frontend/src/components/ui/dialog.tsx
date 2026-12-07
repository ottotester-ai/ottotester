/**
 * Dialog — a centered panel over the page. Built on React Aria Components
 * (`ModalOverlay`, `Modal`, `Dialog`), which keep focus inside it, give
 * focus back on close, hide the page behind it from screen readers, and
 * close only the top one of several open dialogs on Escape.
 *
 * The screen holds `open` and hears `onOpenChange(false)` when the dialog
 * asks to close: Escape or its close button. A click outside does not
 * close it, so a stray click can't throw away what someone typed.
 */
import * as React from 'react'
import {
  Dialog as AriaDialog,
  Modal,
  ModalOverlay,
} from 'react-aria-components'
import { X } from 'lucide-react'
import { cn } from '@/lib/utils'

interface DialogContextValue {
  open: boolean
  onOpenChange: (open: boolean) => void
  closeOnEscape: boolean
  /** Ties the panel to its `DialogTitle`, so the dialog is announced by name. */
  titleId: string
}

const DialogContext = React.createContext<DialogContextValue | null>(null)

interface DialogProps {
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** Close when the user presses Escape. Default true. A form with an
   * unsaved-changes guard can pass `false` and run its own check before
   * calling the close handler. */
  closeOnEscape?: boolean
  children: React.ReactNode
}

function Dialog({ open = false, onOpenChange, closeOnEscape = true, children }: DialogProps) {
  const titleId = React.useId()
  return (
    <DialogContext.Provider value={{ open, onOpenChange: onOpenChange ?? (() => {}), closeOnEscape, titleId }}>
      {children}
    </DialogContext.Provider>
  )
}

function DialogTrigger({ children, asChild }: { children: React.ReactNode; asChild?: boolean }) {
  const context = React.useContext(DialogContext)
  if (!context) throw new Error('DialogTrigger must be used within Dialog')

  if (asChild && React.isValidElement(children)) {
    return React.cloneElement(children as React.ReactElement<{ onClick?: () => void }>, {
      onClick: () => context.onOpenChange(true),
    })
  }

  return (
    <button onClick={() => context.onOpenChange(true)}>
      {children}
    </button>
  )
}

/** `closeDisabled` turns off the close button while the dialog is busy,
 * such as during a save that must not be cut short. Pair it with
 * `closeOnEscape={false}` on `Dialog` for the key. */
/** The panel's own overflow, out of reach of a screen's classes. */
export const PANEL_NO_SCROLL: React.CSSProperties = { overflow: 'hidden' }

function DialogContent({ children, className, closeDisabled = false }: { children: React.ReactNode; className?: string; closeDisabled?: boolean }) {
  const context = React.useContext(DialogContext)
  if (!context) throw new Error('DialogContent must be used within Dialog')

  return (
    <ModalOverlay
      isOpen={context.open}
      onOpenChange={context.onOpenChange}
      isDismissable={false}
      isKeyboardDismissDisabled={!context.closeOnEscape}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
    >
      <Modal
        className={cn(
          'relative flex flex-col w-full max-w-lg max-h-[90vh] rounded-lg border bg-background shadow-lg',
          'animate-in fade-in-0 zoom-in-95',
          className
        )}
        // Only DialogBody scrolls, between a header and footer that stay
        // put. The panel itself never does: set inline, so no class a
        // screen passes (`overflow-y-auto`) can add a second scrollbar.
        style={PANEL_NO_SCROLL}
      >
        <AriaDialog
          aria-labelledby={context.titleId}
          // A screen's <form> around the body and footer joins the column,
          // so the body inside it still scrolls and the footer stays put.
          className={cn(
            'relative flex min-h-0 flex-1 flex-col outline-hidden [&>form]:flex [&>form]:min-h-0 [&>form]:flex-1 [&>form]:flex-col',
            // On a short window the header and footer could take all the
            // room and push the buttons out of the clipped panel. There,
            // the whole dialog scrolls as one, and the body doesn't scroll
            // on its own (see `SHORT_WINDOW_BODY`).
            '[@media(max-height:30rem)]:overflow-y-auto',
          )}
        >
          {children}
          <button
            type="button"
            onClick={() => context.onOpenChange(false)}
            disabled={closeDisabled}
            className="absolute right-4 top-4 rounded-sm opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus:outline-hidden focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:pointer-events-none disabled:opacity-30"
          >
            <X className="h-4 w-4" />
            <span className="sr-only">Close</span>
          </button>
        </AriaDialog>
      </Modal>
    </ModalOverlay>
  )
}

function DialogHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn('flex flex-col space-y-1.5 text-center sm:text-left px-6 pt-6 shrink-0', className)}
      {...props}
    />
  )
}

function DialogFooter({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn('flex flex-col-reverse sm:flex-row sm:justify-end sm:space-x-2 px-6 pb-6 pt-4 shrink-0 border-t', className)}
      {...props}
    />
  )
}

/** On a window under 30rem tall the body takes its full height and lets
 * the dialog around it scroll, so there is still one scroll area and the
 * buttons can always be reached. */
const SHORT_WINDOW_BODY = '[@media(max-height:30rem)]:flex-none [@media(max-height:30rem)]:overflow-visible'

function DialogBody({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn('flex-1 overflow-y-auto px-6 py-4', SHORT_WINDOW_BODY, className)}
      {...props}
    />
  )
}

function DialogTitle({ className, ...props }: React.HTMLAttributes<HTMLHeadingElement>) {
  const context = React.useContext(DialogContext)
  return (
    <h2
      id={context?.titleId}
      className={cn('text-lg font-semibold leading-none tracking-tight', className)}
      {...props}
    />
  )
}

function DialogDescription({ className, ...props }: React.HTMLAttributes<HTMLParagraphElement>) {
  return (
    <p
      className={cn('text-sm text-muted-foreground', className)}
      {...props}
    />
  )
}

/** Why the dialog's action failed, shown inside the dialog, which stays
 * open so it can be tried again. The page behind an open dialog is hidden
 * from screen readers, so an error shown there is never read out; this one
 * is, as an alert. Renders nothing while there is no error. */
function DialogError({ children, className }: { children?: React.ReactNode; className?: string }) {
  if (children == null || children === false || children === '') return null
  return (
    <p className={cn('text-sm text-destructive', className)} role="alert">
      {children}
    </p>
  )
}

export {
  Dialog,
  DialogError,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogBody,
  DialogFooter,
  DialogTitle,
  DialogDescription,
}
