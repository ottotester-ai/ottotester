/**
 * The switch that keeps excluded-country models out of the system.
 *
 * Lives in `infrastructure/` so the pricing repository can ask "is this on?"
 * before writing a catalog row. The rest of the policy — the refusal thrown at
 * agent resolution — stays in `application/agents/`, where it belongs; only
 * the config read moved down, because `infrastructure/` must not import
 * upward. The taxonomy this pairs with (`modelVendorOrigin.ts`) already lives
 * here and is pure, so the two sit together with no new dependency either way.
 *
 * **A plain on/off flag, not a named preset.** The first version of this was
 * `MODEL_MAKER_ORIGIN_POLICY=foreign-adversaries`, which read like a filter
 * selecting the models you WANT rather than the ones you refuse — the name
 * asked a question and the value answered a different one. There is one
 * behavior here, so the setting is one boolean that says what it does. If a
 * second designation list ever exists it gets its own flag, or this becomes an
 * enum whose values are self-describing.
 */

/** The env var carrying the switch. */
export const EXCLUDE_ADVERSARY_MODELS_ENV = 'EXCLUDE_FOREIGN_ADVERSARY_MODELS'

/** Values that mean on. Matches how every other boolean env var in this
 * codebase is read, so an operator who has set one has set them all. */
const TRUTHY = new Set(['1', 'true', 'yes', 'on'])
/** Values that mean off, spelled out rather than treated as "anything else" —
 * see the throw below. */
const FALSY = new Set(['0', 'false', 'no', 'off'])

/**
 * Is the exclusion in force?
 *
 * Unset, empty or whitespace means OFF, which is every deployment by default.
 * A recognized false value is also OFF. Anything else **throws**, so a typo
 * stops the deployment instead of leaving it quietly unenforced — the failure
 * that matters most here is a deploy that looks restricted and is not.
 *
 * Read on every catalog insert, so it stays a plain env read with no caching:
 * caching would make the answer depend on when the process first asked, and
 * the cost is one lookup and a trim.
 */
export function isOriginPolicyActive(): boolean {
  const raw = process.env[EXCLUDE_ADVERSARY_MODELS_ENV]?.trim().toLowerCase()
  if (!raw) return false
  if (TRUTHY.has(raw)) return true
  if (FALSY.has(raw)) return false
  throw new Error(
    `${EXCLUDE_ADVERSARY_MODELS_ENV} is set to '${raw}', which is not a yes or a no. ` +
    `Use true or false (leave it unset to apply no restriction).`,
  )
}
