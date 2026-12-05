/**
 * maskApiKey — produce a safe-to-display preview of a configured API key.
 *
 * The Admin → Models → Assignment page shows each model's API key as a
 * masked preview so an operator can confirm *which* key is configured
 * (e.g. after a rotation: "is this the new key or the old one?") without
 * the full secret ever leaving the server. Only superadmins reach this
 * surface, but the masking still happens server-side and the full value
 * is never sent to the client — the same posture Stripe / AWS take when
 * they render `sk_live_…AB12` in their dashboards.
 *
 * Masking rules (conservative — bias toward revealing too little):
 *   - empty / unset            → `null` (UI renders "not set")
 *   - length < 8               → fully masked (`••••••••`); too short to
 *                                expose any character without leaking a
 *                                meaningful fraction of the secret
 *   - 8 ≤ length < 16          → last 4 only (`…Z9k2`); not long enough
 *                                to also show the head safely
 *   - length ≥ 16              → first 4 + last 4 (`sk-a…Z9k2`)
 *
 * The output never encodes the key's exact length (fixed ellipsis, fixed
 * bullet count) so a reader can't infer it from the preview. Pure +
 * synchronous so it's trivially unit-testable; the env-reading wrapper
 * lives alongside it.
 */

const FULL_MASK = '•'.repeat(8) // ••••••••
const ELLIPSIS = '…' // …

/** Mask a raw key value for display. See module header for the rules. */
export function maskApiKey(raw: string | undefined | null): string | null {
  if (!raw) return null
  const v = raw.trim()
  if (!v) return null
  if (v.length < 8) return FULL_MASK
  if (v.length < 16) return `${ELLIPSIS}${v.slice(-4)}`
  return `${v.slice(0, 4)}${ELLIPSIS}${v.slice(-4)}`
}

export interface ResolvedApiKeyPreview {
  /** Masked preview of the resolved key, or `null` when no var in the
   * chain is set. */
  preview: string | null
  /** The env var the preview was actually read from (the first set +
   * non-empty entry in the chain), or `null` when none is set. The UI
   * shows THIS name next to the preview — never a fixed `chain[0]`,
   * which would mislead when a later fallback var supplies the key
   * (e.g. embedding's `DEFAULT_EMBEDDING_API_KEY → … → OPENAI_API_KEY`). */
  envVar: string | null
}

/** Resolve the first env var in `chain` that is set + non-empty and
 * return its masked preview AND the name it came from. Returns
 * `{ preview: null, envVar: null }` when none of the chain's vars are
 * set (the key isn't configured at all). Reads `process.env` directly:
 * the chain names mirror the resolution order the verifier itself uses,
 * so the preview always reflects the key the next check would send. */
export function resolveApiKeyPreview(chain: readonly string[]): ResolvedApiKeyPreview {
  for (const name of chain) {
    const value = process.env[name]
    if (value && value.trim()) return { preview: maskApiKey(value), envVar: name }
  }
  return { preview: null, envVar: null }
}
