/**
 * The settings that credential and address a model supplier.
 *
 * **The names are derived, not listed.** A supplier's key lives in
 * `MODEL_API_KEY_<SUPPLIER>` and its address in `MODEL_BASE_URL_<SUPPLIER>`,
 * where the suffix is its id from the adapter table upper-cased. Adding a
 * supplier gives it both settings with no edit here, and nothing anywhere
 * writes a supplier's name into a lookup.
 *
 * **Why the supplier is in the name at all.** The rule in `CLAUDE.md` says
 * a supplier's name belongs in a setting's VALUE, not its name, and
 * `PROVIDER=<name>` is the shape it gives. That works when one supplier is
 * selected. This engine routes per model spec, so a single run can use one
 * supplier for the planner and another for the auditor, and four
 * credentials are live at once. Four variables have to be told apart, and
 * the only thing distinguishing them is whose key they hold. So the
 * generic part is the prefix and the supplier is the index, which keeps
 * what the rule is for: pointing somewhere else costs a setting, not a
 * rewrite.
 *
 * **Every rename keeps its old name working**, and says so once. See
 * {@link readSetting}.
 *
 * Layer: `infrastructure/llm/`, beside the adapter table whose ids it
 * derives from. Read by the client factory, the model-verification screen
 * and the boot gate, none of which could own it without the other two
 * importing sideways.
 */
import { knownSuppliers, OPENAI_DEFAULT_BASE_URL, type SupplierId } from './modelClients.js'
import { accountScope, withoutRetiredDomain } from '@server/infrastructure/accounts/index.js'

/** What one setting is called now, and what it used to be called.
 *
 * `legacy` is ordered most-preferred first. It is a list rather than one
 * name because a setting can have been renamed more than once, and every
 * old name has to keep working until it is actually removed. */
export interface SettingNames {
  canonical: string
  legacy: readonly string[]
}

/** The generic prefix for a supplier's credential. */
const API_KEY_PREFIX = 'MODEL_API_KEY_'
/** The generic prefix for a supplier's address. */
const BASE_URL_PREFIX = 'MODEL_BASE_URL_'

/**
 * What each supplier's settings used to be called.
 *
 * The ONLY place a supplier's name appears in this module, and it is data:
 * a map from the id in the adapter table to the names a deployment may
 * still be using. When the legacy names are finally dropped, this map goes
 * and nothing else changes.
 *
 * Google's key is the odd one. Its old name was `GOOGLE_GENERATIVE_AI_API_KEY`
 * rather than `GOOGLE_API_KEY`, matching the AI SDK package's own lookup
 * and deliberately NOT the broader Google Cloud variable.
 */
const LEGACY_NAMES: Record<SupplierId, { apiKey: readonly string[]; baseUrl: readonly string[] }> = {
  openai: { apiKey: ['OPENAI_API_KEY'], baseUrl: ['OPENAI_BASE_URL'] },
  anthropic: { apiKey: ['ANTHROPIC_API_KEY'], baseUrl: ['ANTHROPIC_BASE_URL'] },
  google: { apiKey: ['GOOGLE_GENERATIVE_AI_API_KEY'], baseUrl: ['GOOGLE_BASE_URL'] },
  openrouter: { apiKey: ['OPENROUTER_API_KEY'], baseUrl: ['OPENROUTER_BASE_URL'] },
  // OttoCloud is new: no legacy names. Its key also authenticates the
  // account service's spending check, which reads the same setting.
  ottocloud: { apiKey: [], baseUrl: [] },
}

/** What a supplier's credential is called, now and before. */
export function apiKeyNames(supplier: SupplierId): SettingNames {
  return {
    canonical: `${API_KEY_PREFIX}${supplier.toUpperCase()}`,
    legacy: LEGACY_NAMES[supplier]?.apiKey ?? [],
  }
}

/**
 * Every setting name that holds a model key, now or before, for every
 * supplier and for embeddings. What a run's Playwright process must never
 * be given, read from the tables above, so a supplier or a renamed key
 * added here is covered there too.
 */
export function modelKeySettingNames(): string[] {
  const names = new Set<string>()
  for (const supplier of Object.keys(LEGACY_NAMES) as SupplierId[]) {
    const { canonical, legacy } = apiKeyNames(supplier)
    names.add(canonical)
    for (const n of legacy) names.add(n)
  }
  names.add(EMBEDDING_API_KEY_NAMES.canonical)
  for (const n of EMBEDDING_API_KEY_NAMES.legacy) names.add(n)
  return [...names]
}

/** What a supplier's address is called, now and before. */
export function baseUrlNames(supplier: SupplierId): SettingNames {
  return {
    canonical: `${BASE_URL_PREFIX}${supplier.toUpperCase()}`,
    legacy: LEGACY_NAMES[supplier]?.baseUrl ?? [],
  }
}

/**
 * The model every agent falls back to, now and before.
 *
 * Not per-supplier, but it belongs to the same migration and needs the
 * same warn-once, and three separate modules used to read this pair
 * directly, each with its own latch.
 */
export const DEFAULT_MODEL_NAMES: SettingNames = {
  canonical: 'DEFAULT_MODEL',
  legacy: ['OPENAI_MODEL'],
}

/**
 * What each embedding setting is called, now and before.
 *
 * These were four hand-rolled warn-once latches, one per variable, each
 * with its own boolean and its own message. `readSetting` owns that
 * pattern now, so this is just the name pairs. The `HINT_` names date from
 * when hints was the only thing that embedded.
 */
export const EMBEDDING_API_KEY_NAMES = {
  canonical: 'DEFAULT_EMBEDDING_API_KEY',
  legacy: ['OPENAI_EMBEDDING_API_KEY'],
} as const
export const EMBEDDING_BASE_URL_NAMES = {
  canonical: 'DEFAULT_EMBEDDING_BASE_URL',
  legacy: ['OPENAI_EMBEDDING_BASE_URL'],
} as const
export const EMBEDDING_MODEL_NAMES = {
  canonical: 'EMBEDDING_MODEL',
  legacy: ['HINT_EMBEDDING_MODEL'],
} as const
export const EMBEDDING_DIMENSIONS_NAMES = {
  canonical: 'EMBEDDING_DIMENSIONS',
  legacy: ['HINT_EMBEDDING_DIMENSIONS'],
} as const

/** Fired-once names, so a process says each superseded setting exactly
 * once however many times it is read. Keyed by the canonical name, so two
 * readers of the same setting share one warning. */
const warned = new Set<string>()

/**
 * Read a setting, preferring its current name.
 *
 * **The current name always wins.** A half-migrated deployment that sets
 * both resolves predictably, rather than by whichever read happens first.
 *
 * **A legacy hit warns once and keeps working.** Nothing stops booting
 * over a rename; that is the whole compatibility promise. The warning
 * names the replacement, because a warning that only says "deprecated"
 * costs the reader a search.
 *
 * Whitespace-only is absence. A `.env` or compose file that propagates an
 * unset variable lands it as `""`, and treating that as a real value
 * routes to a supplier that cannot authenticate.
 */
export function readSetting(names: SettingNames): string | undefined {
  const from = resolvedName(names)
  if (!from) return undefined
  if (from !== names.canonical && !warned.has(names.canonical)) {
    warned.add(names.canonical)
    console.warn(
      `[settings] ${from} is deprecated; rename it to ${names.canonical}. ` +
      `The old name still works but may be removed in a future release.`,
    )
  }
  return process.env[from]?.trim()
}

/**
 * Which of a setting's names is actually supplying its value, or undefined
 * when none is set.
 *
 * One place decides this, so "what do we read" and "is this on an old name"
 * cannot disagree. They did: the boot summary used to count how many
 * warnings it had just fired, which read as zero for any setting something
 * earlier in boot had already read and warned about. The latch is about
 * saying it once; it is not a record of what is configured.
 */
function resolvedName(names: SettingNames): string | undefined {
  if (process.env[names.canonical]?.trim()) return names.canonical
  return names.legacy.find(old => process.env[old]?.trim())
}

/** A supplier's credential, or undefined when nothing is set. A missing
 * key surfaces at the first call with the SDK's own "missing API key"
 * message, which is clearer than anything we would write. */
export function apiKeyFor(supplier: SupplierId): string | undefined {
  return readSetting(apiKeyNames(supplier))
}

/** The setting an operator fills in to give a supplier its key, for a
 * message that says which one to set. */
export function keySettingName(supplier: SupplierId): string {
  return apiKeyNames(supplier).canonical
}

/**
 * The suppliers this install can call: the ones with a credential.
 *
 * `knownSuppliers()` lists every supplier the engine has an adapter for,
 * which is the wrong answer for "what can an admin pick". This narrows it
 * to the ones that are set up, read from the same two settings the client
 * factory reads, so the list can never disagree with what a call would do.
 *
 * OttoCloud also needs its address, because it has no default one (see
 * {@link baseUrlFor}). Under organization scope each organization holds
 * its own account, so the install-level credential is never set and the
 * address alone says the gateway is in use.
 */
export function configuredSuppliers(): SupplierId[] {
  return knownSuppliers().filter(supplier => {
    if (supplier !== 'ottocloud') return Boolean(apiKeyFor(supplier))
    if (!baseUrlFor(supplier)) return false
    return accountScope() === 'organization' || Boolean(apiKeyFor(supplier))
  })
}

/**
 * A supplier's address, or undefined to let its SDK use its own default.
 *
 * **One supplier gets an explicit default and the others must not.** The
 * OpenAI package reads its own base-URL variable when the option is
 * undefined, and its internal `?? default` never fires on an empty string,
 * so an unset-but-propagated `""` produced relative URLs and a fetch that
 * threw. Passing a non-empty value explicitly is the fix, and it predates
 * this module. The other three consult the option only when given, so
 * passing nothing is what lets them use their own production defaults.
 */
export function baseUrlFor(supplier: SupplierId): string | undefined {
  const configured = readSetting(baseUrlNames(supplier))
  // An older install may hold OttoCloud's model address on the domain it
  // used before; that is read as the current one (see withoutRetiredDomain).
  // Every supplier passes through it so no supplier name branches here, and
  // any other address comes back unchanged.
  if (configured) return withoutRetiredDomain(configured)
  // OpenAI gets an explicit default (see this function's docstring for the
  // empty-string trap it avoids). OttoCloud deliberately gets NONE: it has no
  // deployed host yet, so inventing one would point installs at a host nobody
  // owns. Absence means "not configured", and the OttoCloud client fails
  // loudly rather than defaulting to OpenAI's address.
  return supplier === 'openai' ? OPENAI_DEFAULT_BASE_URL : undefined
}

/**
 * Read every derived setting once, so a deployment still on the old names
 * hears about it at boot.
 *
 * Called from the boot sequence. Warning only when a resolver happens to
 * select a legacy value would leave a supplier that is configured but not
 * exercised on a given run silent, and that operator is who the warning is
 * for. Cheap only because the names are derived: enumerating them is a
 * loop over the adapter table.
 *
 * Returns how many settings are on a superseded name. Counted from what is
 * CONFIGURED, not from how many warnings this call happened to fire: an
 * earlier read in the same boot may already have tripped a latch, and the
 * operator still needs the true number.
 */
export function warnOnLegacySettings(): number {
  let onLegacyName = 0
  for (const names of everySettingName()) {
    const from = resolvedName(names)
    if (from && from !== names.canonical) onLegacyName++
    // Reading is what warns, and the latch keeps it to once per setting
    // however many times boot or a later run reads it.
    readSetting(names)
  }
  return onLegacyName
}

/** Every setting this module knows how to name. Derived, so a supplier
 * added to the adapter table is swept without an edit here. */
function everySettingName(): SettingNames[] {
  const all: SettingNames[] = []
  for (const supplier of knownSuppliers()) {
    all.push(apiKeyNames(supplier), baseUrlNames(supplier))
  }
  all.push(DEFAULT_MODEL_NAMES)
  return all
}

/** Test-only. Clears the fired-once names so a case can exercise the
 * warn-exactly-once contract without a process restart. */
export function __resetSettingWarnings(): void {
  warned.clear()
}
