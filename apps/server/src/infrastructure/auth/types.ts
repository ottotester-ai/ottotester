/**
 * Auth module — public types.
 *
 * Pared down to just the credential shape after the 2026-04-23 re-architect
 * (agent-driven selectors, one generic `fill_login_step` tool). Historical
 * provider/runFlow types are gone.
 */

/** Narrowed credential shape used internally by fillLoginStep. Mirrors a
 * subset of ICredential — just the field values the server fills into
 * forms. Not exported to agents; values never leave the server. */
export interface AuthCredential {
  username?: string
  password?: string
  token?: string
  /** Raw TOTP seed (Base32). Server generates the 6-digit code just-in-time
   * at fill moment so the 30s window is fresh. */
  totpSecret?: string
}
