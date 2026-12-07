/**
 * Bell-icon header control + notifications dropdown (ADR 0012).
 *
 * Click the bell to open a dropdown of recent feed entries; the
 * dropdown lists newest-first with title / body / relative time +
 * a per-row deep-link on click. Closes on outside-click and on
 * navigation.
 *
 * The badge shows unread count, capped visually at "9+" so the
 * pill doesn't grow indefinitely. Hidden when count is 0.
 */
import { useEffect, useState } from 'react'
import { Bell, X } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { Button, buttonVariants, PopoverPanel } from '@/components/ui'
import { useNotifications } from '@/hooks/useNotifications'
import type { NotificationItem } from '@/lib/api'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import { cn, formatDate } from '@/lib/utils'

export function NotificationsBell() {
  const navigate = useNavigate()
  const tz = useUserTimezone()
  const { unreadCount, items, loadingFeed, refreshFeed, markRead, markAllRead, dismiss, clearAll } =
    useNotifications()
  const [open, setOpen] = useState(false)

  // Refresh the feed when the dropdown opens — the unreadCount poll
  // keeps the badge live, but the feed itself only fetches on demand.
  useEffect(() => {
    if (open) void refreshFeed()
  }, [open, refreshFeed])

  const handleItemClick = async (item: NotificationItem) => {
    if (!item.read) {
      // Don't block navigation on the mark-read round-trip — fire
      // and forget; the optimistic update inside the hook makes the
      // UI feel instant.
      void markRead(item._id)
    }
    setOpen(false)
    if (item.deepLinkPath) {
      navigate(item.deepLinkPath)
    }
  }

  const badgeLabel = unreadCount > 9 ? '9+' : String(unreadCount)

  return (
    // A panel, not a menu: each row has its own dismiss button, and the
    // header holds Mark all read and Clear all. React Aria's popover draws
    // it beside the bell, moves focus into it, and closes it on Escape or a
    // press outside, with focus back on the bell.
    <PopoverPanel
      ariaLabel="Notifications"
      open={open}
      onOpenChange={setOpen}
      triggerTitle="Notifications"
      triggerAriaLabel={`Notifications${unreadCount > 0 ? ` (${unreadCount} unread)` : ''}`}
      triggerClassName={cn(buttonVariants({ variant: 'ghost', size: 'icon' }), 'relative')}
      trigger={
        <>
          <Bell className="h-5 w-5" />
          {unreadCount > 0 && (
            <span
              className="absolute -top-0.5 -right-0.5 min-w-[18px] h-[18px] px-1 rounded-full bg-destructive text-destructive-foreground text-[10px] font-semibold flex items-center justify-center pointer-events-none"
              aria-hidden="true"
            >
              {badgeLabel}
            </span>
          )}
        </>
      }
      maxHeight={480}
      className="w-[360px] overflow-y-auto"
    >

        <div className="sticky top-0 bg-popover border-b px-3 py-2 flex items-center justify-between">
          <span className="text-sm font-semibold">Notifications</span>
          <div className="flex items-center gap-3">
            {unreadCount > 0 && (
              <Button
                variant="bare"
                type="button"
                onPress={() => void markAllRead()}
                className="text-xs text-muted-foreground hover:text-foreground transition-colors"
              >
                Mark all read
              </Button>
            )}
            {items.length > 0 && (
              <Button
                variant="bare"
                type="button"
                onPress={() => void clearAll()}
                className="text-xs text-muted-foreground hover:text-foreground transition-colors"
              >
                Clear all
              </Button>
            )}
          </div>
        </div>

        {loadingFeed && items.length === 0 ? (
          <div className="px-3 py-6 text-center text-sm text-muted-foreground">
            Loading…
          </div>
        ) : items.length === 0 ? (
          <div className="px-3 py-6 text-center text-sm text-muted-foreground">
            You're all caught up.
          </div>
        ) : (
          <ul className="divide-y">
            {items.map(item => (
              // Flex row: the clickable content area and the dismiss
              // "×" are siblings — a <button> cannot legally nest
              // inside another <button>.
              <li
                key={item._id}
                className={`flex items-start hover:bg-muted/50 transition-colors ${
                  item.read ? '' : 'bg-primary/5'
                }`}
              >
                <Button
                  variant="bare"
                  type="button"
                  onPress={() => void handleItemClick(item)}
                  className="flex-1 min-w-0 text-left px-3 py-2.5"
                >
                  <div className="flex items-start gap-2">
                    {!item.read && (
                      <span
                        className="mt-1.5 h-2 w-2 rounded-full bg-primary shrink-0"
                        aria-label="Unread"
                      />
                    )}
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-medium truncate">{item.title}</div>
                      <div className="text-xs text-muted-foreground line-clamp-2 mt-0.5">{item.body}</div>
                      <div className="text-[10px] text-muted-foreground mt-1">
                        {formatRelative(item.createdAt, tz)}
                      </div>
                    </div>
                  </div>
                </Button>
                <Button
                  variant="bare"
                  type="button"
                  onPress={() => void dismiss(item._id)}
                  className="shrink-0 px-2 py-2.5 text-muted-foreground hover:text-foreground transition-colors"
                  title="Dismiss"
                  aria-label="Dismiss notification"
                >
                  <X className="h-3.5 w-3.5" />
                </Button>
              </li>
            ))}
          </ul>
        )}
    </PopoverPanel>
  )
}

/** Compact relative time for the dropdown rows. Same family as
 * "5m ago" / "2h ago" / "3d ago". Falls back to absolute date past
 * 30 days when relative loses meaning, in the viewer's zone. */
function formatRelative(iso: string, tz: string): string {
  const now = Date.now()
  const then = new Date(iso).getTime()
  const seconds = Math.max(1, Math.round((now - then) / 1000))
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.round(hours / 24)
  if (days < 30) return `${days}d ago`
  return formatDate(iso, tz)
}
