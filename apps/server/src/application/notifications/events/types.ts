/**
 * Event renderer contract (ADR 0012).
 *
 * One renderer per event type lives in this directory; the transport
 * looks up the matching renderer at dispatch time and invokes it
 * with the outbox row's payload + FK columns. The renderer's job is
 * "turn data into title / body / deepLinkPath" — nothing else. No
 * I/O, no DB access, no time-of-day branching. Pure function.
 *
 * Title vs body convention:
 *   - `title` is the one-line summary the bell-icon dropdown and
 *     email subject use. Keep under ~60 chars so it doesn't wrap.
 *   - `body` is the supporting line shown beneath the title in the
 *     dropdown and as the email preview. Keep under ~120 chars.
 *   - `deepLinkPath` is the route the bell-dropdown item navigates
 *     to on click. Relative path (e.g. `/workspaces/W/runs/R`) — the
 *     frontend prepends nothing. Omit for events that don't have a
 *     natural detail page yet (rare; almost everything should link).
 *
 * The renderer receives the OUTBOX ROW (which carries FK columns)
 * because deep-link path construction needs IDs that the payload
 * may not carry — e.g. `workspaceId` is stamped on the outbox row
 * from the emit-site context, not necessarily in the payload.
 */
import type { NotificationOutboxRow } from '@server/db/models/NotificationOutbox.js'

export interface RenderedNotification {
  title: string
  body: string
  deepLinkPath?: string
}

export type EventRenderer = (row: NotificationOutboxRow) => RenderedNotification
