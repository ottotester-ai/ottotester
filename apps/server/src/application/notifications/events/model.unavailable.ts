/**
 * Renderer for the `model.unavailable` event. Fires when the daily price
 * and model update leaves an agent's assigned model unusable on this
 * install: its price is gone, its supplier no longer lists it, or the
 * supplier's key stopped working.
 *
 * Separate from `model.health_failed`, which fires when a model stops
 * answering. A model that loses its price, or drops off the supplier's
 * list, still answers, so the health check never sees it, but every run
 * refuses it. This event is what tells an admin before a run does.
 *
 * The wording is the Assignments page's own warning, so the notification
 * and the page say the same thing. Platform-tier (superadmin-scoped): the
 * deep link lands on the Assignments page.
 */
import type { EventRenderer } from './types.js'

export interface ModelUnavailablePayload {
  /** The agent's name as the page shows it, e.g. "Generator". */
  displayName?: string
  /** The assigned model, e.g. "openrouter:z-ai/glm-4.7-flash". */
  modelId?: string
  /** Why, in the page's words, e.g. "OpenRouter has no price for it on
   * this install." */
  reasonText?: string
}

/** The title and body, shared by the in-app and email renderers. */
export function modelUnavailableText(p: ModelUnavailablePayload): { title: string; body: string } {
  const name = p.displayName?.toLowerCase()
  const title = name ? `The ${name}'s model is no longer available` : "An agent's model is no longer available"
  const model = p.modelId ? `${p.modelId}: ` : ''
  const reason = p.reasonText ? `${p.reasonText} ` : ''
  const who = name ? `The ${name}` : 'That agent'
  return { title, body: `${model}${reason}${who} won't run until you pick another model.` }
}

export const renderModelUnavailable: EventRenderer = (row) => {
  const { title, body } = modelUnavailableText((row.payload ?? {}) as ModelUnavailablePayload)
  return { title, body, deepLinkPath: '/admin/models/assignment' }
}
