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
import { useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import {
  Tab as AriaTab,
  TabList as AriaTabList,
  TabPanel as AriaTabPanel,
  Tabs as AriaTabs,
  Tooltip as AriaTooltip,
  TooltipTriggerStateContext,
  type Key,
} from 'react-aria-components'
import { cn } from '@/lib/utils'
import { TabRowContext, TabTipContext, tipLook, type TabTip } from './tooltip'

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

export function TabsList({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <TabRowContext.Provider value>
      <AriaTabList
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
}: {
  value: string
  children: ReactNode
  className?: string
  'aria-describedby'?: string
}) {
  // A `Tooltip wrap` around this tab hands its tip here (see tooltip.tsx).
  const tip = useContext(TabTipContext)
  const ref = useRef<HTMLDivElement>(null)
  const tipId = useId()
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  // Esc closes the tip until the pointer and focus have both left the tab.
  const [dismissed, setDismissed] = useState(false)
  if (dismissed && !hovered && !focused) setDismissed(false)
  const shown = tip !== null && tip.content != null && (hovered || focused) && !dismissed
  useEffect(() => {
    if (!shown) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setDismissed(true) }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [shown])

  return (
    <AriaTab
      id={value}
      ref={ref}
      aria-describedby={shown ? tipId : describedBy}
      onHoverChange={setHovered}
      onFocusChange={setFocused}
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
        // React Aria's tooltip reads its open state from this context even
        // when told `isOpen` directly, so it is given here too.
        <TooltipTriggerStateContext.Provider
          value={{ isOpen: shown, open: () => {}, close: () => setDismissed(true), shouldSkipAnimation: false }}
        >
        <AriaTooltip
          triggerRef={ref}
          isOpen={shown}
          placement={tipPlacement(tip)}
          offset={6}
          className={cn(tipLook, tip.className)}
        >
          <span id={tipId}>{tip.content}</span>
        </AriaTooltip>
        </TooltipTriggerStateContext.Provider>
      )}
    </AriaTab>
  )
}

/** Where a tab's tip opens: below or above, lined up with the tab's start,
 * center or end. It moves to the other side when there is no room. */
function tipPlacement(tip: TabTip) {
  return tip.align === 'center' ? tip.side : (`${tip.side} ${tip.align}` as const)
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
