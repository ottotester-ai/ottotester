/**
 * Channel-typed view of the generic Transport contract.
 *
 * `Transport` and `DispatchOutcome` are defined once in
 * `@server/application/outbox/index.js` so every channel
 * (notifications, CI webhooks, future Slack, etc.) shares one
 * shape. This file narrows the generic `Transport<TRow>` to
 * `Transport<NotificationOutboxRow>` so notification transport
 * impls (`inApp.ts`, `email.ts`) get the channel-specific row
 * fields (FK columns, severity, eventType) typed at the seam
 * without each impl re-narrowing.
 */
import type { NotificationOutboxRow } from '@server/db/models/NotificationOutbox.js'
import type { Transport as GenericTransport, DispatchOutcome } from '@server/application/outbox/index.js'

export type { DispatchOutcome }

/** Notification-typed alias of the generic transport contract. */
export type Transport = GenericTransport<NotificationOutboxRow>
