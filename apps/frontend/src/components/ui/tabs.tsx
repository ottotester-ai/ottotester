/**
 * Tabs: a row of tab buttons over one panel at a time.
 *
 * Screen-reader and keyboard behavior follows the WAI-ARIA tabs pattern:
 * the row is a `tablist`, each button a `tab` that says whether it is
 * selected, and the shown content a `tabpanel` named by its tab. Only the
 * selected tab is in the Tab-key order; the arrow keys, Home and End move
 * between tabs and open the one they land on.
 */
import { createContext, useContext, useId, useState, type KeyboardEvent, type ReactNode } from 'react'
import { cn } from '@/lib/utils'

interface TabsContextType {
  value: string
  onChange: (value: string) => void
  /** Prefix for the ids that tie each tab to its panel. */
  baseId: string
}

const TabsContext = createContext<TabsContextType>({ value: '', onChange: () => {}, baseId: '' })

/** An id-safe form of a tab's value: ids and `aria-controls` can't hold spaces. */
const idPart = (value: string) => value.replace(/\s+/g, '-')
const tabId = (baseId: string, value: string) => `${baseId}-tab-${idPart(value)}`
const panelId = (baseId: string, value: string) => `${baseId}-panel-${idPart(value)}`

interface TabsProps {
  defaultValue: string
  value?: string
  onValueChange?: (value: string) => void
  children: ReactNode
  className?: string
}

export function Tabs({ defaultValue, value, onValueChange, children, className }: TabsProps) {
  const [internal, setInternal] = useState(defaultValue)
  const baseId = useId()
  const current = value ?? internal
  const onChange = onValueChange ?? setInternal

  return (
    <TabsContext.Provider value={{ value: current, onChange, baseId }}>
      <div className={className}>{children}</div>
    </TabsContext.Provider>
  )
}

/** Arrow keys, Home and End move focus to another tab and open it. */
function moveBetweenTabs(event: KeyboardEvent<HTMLDivElement>) {
  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)'))
  const from = tabs.indexOf(document.activeElement as HTMLButtonElement)
  if (from === -1) return
  const to =
    event.key === 'ArrowRight' ? (from + 1) % tabs.length
    : event.key === 'ArrowLeft' ? (from - 1 + tabs.length) % tabs.length
    : event.key === 'Home' ? 0
    : event.key === 'End' ? tabs.length - 1
    : -1
  if (to === -1) return
  event.preventDefault()
  tabs[to]!.focus()
  tabs[to]!.click()
}

export function TabsList({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      role="tablist"
      onKeyDown={moveBetweenTabs}
      className={cn(
        'inline-flex h-10 items-center justify-center rounded-md bg-muted p-1 text-muted-foreground',
        className
      )}
    >
      {children}
    </div>
  )
}

export function TabsTrigger({
  value,
  children,
  className,
  'aria-describedby': describedBy,
}: {
  value: string
  children: ReactNode
  className?: string
  /** Set by a `Tooltip wrap` around the tab while its tip shows, so a
   * screen reader reads the tip with the tab. */
  'aria-describedby'?: string
}) {
  const ctx = useContext(TabsContext)
  const selected = ctx.value === value
  return (
    <button
      type="button"
      role="tab"
      id={tabId(ctx.baseId, value)}
      aria-selected={selected}
      aria-controls={panelId(ctx.baseId, value)}
      aria-describedby={describedBy}
      tabIndex={selected ? 0 : -1}
      className={cn(
        'inline-flex items-center justify-center whitespace-nowrap rounded-sm px-3 py-1.5 text-sm font-medium ring-offset-background transition-all',
        'focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
        selected
          ? 'bg-background text-foreground shadow-xs'
          : 'hover:bg-background/50 hover:text-foreground',
        className
      )}
      onClick={() => ctx.onChange(value)}
    >
      {children}
    </button>
  )
}

export function TabsContent({
  value,
  children,
  className,
}: {
  value: string
  children: ReactNode
  className?: string
}) {
  const ctx = useContext(TabsContext)
  if (ctx.value !== value) return null
  return (
    <div
      role="tabpanel"
      id={panelId(ctx.baseId, value)}
      aria-labelledby={tabId(ctx.baseId, value)}
      // Not focusable itself: a focusable panel would take focus on every
      // click inside it, closing anything that stays open only while focus
      // stays put (such as a pinned hint).
      className={cn('mt-2', className)}
    >
      {children}
    </div>
  )
}
