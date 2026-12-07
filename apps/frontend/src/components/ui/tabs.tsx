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
import { useContext, useId, useRef, type ReactNode } from 'react'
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
  return (
    <TabRowContext.Provider value>
      <AriaTabList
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
