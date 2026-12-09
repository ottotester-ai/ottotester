/**
 * Tabs: a row of tab buttons over one panel at a time. Built on React
 * Aria Components.
 *
 * Screen-reader and keyboard behavior follows the WAI-ARIA tabs pattern:
 * the row is a `tablist`, each button a `tab` that says whether it is
 * selected, and the shown content a `tabpanel` named by its tab. Only the
 * selected tab is in the Tab-key order; the arrow keys, Home and End move
 * between tabs and open the one they land on.
 */
import { Children, createContext, Fragment, isValidElement, useContext, useEffect, useId, useMemo, useRef, type ReactNode, type RefObject } from 'react'
import {
  Tab as AriaTab,
  TabList as AriaTabList,
  TabPanel as AriaTabPanel,
  Tabs as AriaTabs,
  type Key,
} from 'react-aria-components'
import { cn } from '@/lib/utils'
import { TabRowContext, TabTipContext, TipPopup, useTipOpen } from './tooltip'

interface TabsProps {
  defaultValue: string
  value?: string
  onValueChange?: (value: string) => void
  children: ReactNode
  className?: string
}

export function Tabs({ defaultValue, value, onValueChange, children, className }: TabsProps) {
  return (
    <AriaTabs
      defaultSelectedKey={defaultValue}
      selectedKey={value}
      onSelectionChange={(key: Key) => onValueChange?.(String(key))}
      className={className}
    >
      {children}
    </AriaTabs>
  )
}

/** How many tabs a row was given: its element children, through fragments. */
function declaredTabs(children: ReactNode): number {
  let n = 0
  Children.forEach(children, (child) => {
    if (!isValidElement(child)) return
    n += child.type === Fragment ? declaredTabs((child.props as { children?: ReactNode }).children) : 1
  })
  return n
}

/** The row a tab is drawn in, and how many tabs that row was given. */
const RowCheckContext = createContext<{ row: RefObject<HTMLDivElement | null>; declared: number } | null>(null)

/**
 * Says when a tab row draws more tabs than it was given. React Aria builds
 * the row from everything inside `Tabs` that is not in a `TabsContent`, so a
 * dialog with its own tabs placed there hands them to this row. Its own row
 * then draws none, and the page can't be used. Each tab checks its row as it
 * appears, since tabs taken from elsewhere arrive after the row's first pass.
 * It sits in the tab's content, which React Aria draws in the row the tab
 * lands in. Tests fail on it; the dev server says so in the console.
 */
function RowCheck() {
  const check = useContext(RowCheckContext)
  useEffect(() => {
    if (!check || (!import.meta.env.DEV && import.meta.env.MODE !== 'test')) return
    const row = check.row.current
    if (!row) return
    const drawn = [...row.querySelectorAll('[role="tab"]')].filter((tab) => tab.closest('[role="tablist"]') === row).length
    if (drawn <= check.declared) return
    const message = `A tab row was given ${check.declared} tabs but draws ${drawn}. Something inside Tabs but outside a TabsContent (often a dialog with its own tabs) is adding to it. Move it out of Tabs or into a TabsContent.`
    if (import.meta.env.MODE === 'test') throw new Error(message)
    console.error(message)
  }, [check])
  return null
}

export function TabsList({
  children,
  className,
  'aria-label': ariaLabel,
  'data-testid': testId,
}: {
  children: ReactNode
  className?: string
  'aria-label'?: string
  'data-testid'?: string
}) {
  const row = useRef<HTMLDivElement>(null)
  const declared = declaredTabs(children)
  const check = useMemo(() => ({ row, declared }), [declared])
  return (
    <RowCheckContext.Provider value={check}>
    <TabRowContext.Provider value>
      <AriaTabList
        ref={row}
        aria-label={ariaLabel}
        data-testid={testId}
        className={cn(
          'inline-flex h-10 items-center justify-center rounded-md bg-muted p-1 text-muted-foreground',
          className
        )}
      >
        {children}
      </AriaTabList>
    </TabRowContext.Provider>
    </RowCheckContext.Provider>
  )
}

export function TabsTrigger({
  value,
  children,
  className,
  'aria-describedby': describedBy,
  'data-testid': testId,
}: {
  value: string
  children: ReactNode
  className?: string
  'aria-describedby'?: string
  'data-testid'?: string
}) {
  // A `Tooltip wrap` around this tab hands its tip here (see tooltip.tsx).
  const tip = useContext(TabTipContext)
  const ref = useRef<HTMLDivElement>(null)
  const tipId = useId()
  // One open state, as the shared Tooltip keeps: the pointer or focus
  // arriving opens the tip, and the pointer or focus leaving closes it. So
  // a clicked tab's tip closes once the pointer moves on, and only one tab
  // shows its tip at a time.
  const [shown, setOpen] = useTipOpen((open) => open && tip !== null && tip.content != null)

  return (
    <AriaTab
      id={value}
      ref={ref}
      aria-describedby={shown ? tipId : describedBy}
      data-testid={testId}
      onHoverChange={setOpen}
      onFocusChange={setOpen}
      className={({ isSelected }) => cn(
        'inline-flex cursor-default items-center justify-center whitespace-nowrap rounded-sm px-3 py-1.5 text-sm font-medium ring-offset-background transition-all',
        'outline-hidden data-[focus-visible]:ring-2 data-[focus-visible]:ring-ring data-[focus-visible]:ring-offset-2',
        isSelected
          ? 'bg-background text-foreground shadow-xs'
          : 'hover:bg-background/50 hover:text-foreground',
        className
      )}
    >
      <RowCheck />
      {children}
      {tip && (
        // Drawn at the page level, so it is not part of the tab's name.
        <TipPopup
          triggerRef={ref}
          open={shown}
          onClose={() => setOpen(false)}
          id={tipId}
          content={tip.content}
          side={tip.side}
          align={tip.align}
          className={tip.className}
        />
      )}
    </AriaTab>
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
  return (
    // A panel with nothing focusable inside takes focus itself, so a
    // keyboard user can reach it; it shows a ring when it does.
    <AriaTabPanel
      id={value}
      className={cn(
        'mt-2 rounded-sm outline-hidden ring-offset-background',
        'data-[focus-visible]:ring-2 data-[focus-visible]:ring-ring data-[focus-visible]:ring-offset-2',
        className
      )}
    >
      {children}
    </AriaTabPanel>
  )
}
