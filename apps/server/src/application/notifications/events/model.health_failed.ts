/**
 * Renderer for the `model.health_failed` event. Fires when a
 * configured model target transitions into a failing state during the
 * scheduled health sweep — a rejected key, an unknown model, an
 * over-quota provider, or an embedding dimension mismatch.
 *
 * Platform-tier (superadmin-scoped): the deep link lands on the admin
 * Models health page where the failing row + its plain-language fix
 * message live. No workspace context — these targets are shared across
 * the whole platform.
 */
import type { EventRenderer } from './types.js'

interface ModelHealthFailedPayload {
  /** Operator-readable label, e.g. "Planner" or "Embedding model". */
  displayName?: string
  /** The resolved model spec that failed, e.g. "openai:gpt-5.4-mini". */
  modelId?: string
  /** Plain-language fix hint produced by the verifier's error mapper. */
  fixMessage?: string
}

export const renderModelHealthFailed: EventRenderer = (row) => {
  const p = (row.payload ?? {}) as ModelHealthFailedPayload
  const name = p.displayName ?? 'A configured model'

  const title = `${name} failed its health check`
  const body = p.fixMessage
    ? p.fixMessage
    : p.modelId
      ? `${p.modelId} stopped passing its automatic check.`
      : 'A configured model stopped passing its automatic check.'

  // The Models health page is the single operator surface for model
  // status; the failing row + fix message render there.
  return { title, body, deepLinkPath: '/admin/models/assignment' }
}
