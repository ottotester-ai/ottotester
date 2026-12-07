/**
 * Shape-aware per-run value freshening.
 *
 * When a Test Data Set column is marked "new value each run"
 * (`freshPerRun`), the runtime read replaces the column's static seed
 * with a value made unique per run. The transform is SHAPE-PRESERVING:
 * a username stays a username, an email stays a valid email, a number
 * stays a number — so a freshened value still passes the app's own
 * field validation. This is the whole reason it isn't a blind
 * `seed + "-" + token` suffix: naive suffixing turns `qa@acme.io` into
 * an invalid address and a numeric account id into a non-number, which
 * is exactly the signup / email / account case the feature exists for.
 *
 * `freshenValue` is a PURE function of (seed, type, token). The caller
 * derives `token` deterministically from the run + column + row via
 * `deriveFreshToken`, so the following fall out for free with NO stored
 * per-run state:
 *   - within one pass, the same row and seed give the identical value,
 *     so a Playwright retry on a reusable or pinned row gets the same
 *     value — a create-then-verify retry does not spawn a second entity,
 *   - a heal check pass adds its own name to the token and gets its own
 *     values, so a test it re-runs does not collide with what the first
 *     pass created; the first pass adds no name,
 *   - separate run attempts get different values.
 *
 * A retry on a single-use set can claim another row, and so gets that
 * row's value: the row id is part of the token, and the claim is made
 * per request.
 *
 * The SAME helper powers the "See a sample" preview endpoint, so what
 * the operator previews is exactly what a run produces. A second copy
 * of this logic in the browser would silently drift the first time the
 * strategy changes — hence one module, two callers.
 */
import type { TestDataSetColumnType } from '@server/db/models/TestDataSet.js'

/** The column types the freshener actually transforms. `boolean`/`date`
 * would be no-ops and `file` columns are never freshened at read time,
 * so "new value each run" is only offered and accepted for these — a
 * flag on any other type would sit checked-but-doing-nothing. Single
 * source of truth: the route validates against it and the editor mirrors
 * it (see `FRESHENABLE_TYPES` in TestDataSetEditor). */
export const FRESHENABLE_COLUMN_TYPES = ['string', 'number'] as const

export function isFreshenableType(type: TestDataSetColumnType): boolean {
  return (FRESHENABLE_COLUMN_TYPES as readonly string[]).includes(type)
}

/** Splits a plain `local@domain.tld` seed into its two parts, or null.
 * Deliberately strict: exactly one `@`, no whitespace, a non-empty local
 * part, and a dot inside the domain with something on each side. A seed
 * that isn't cleanly an email falls through to string suffixing. Done by
 * hand, not with a regex, so a long seed takes time in step with its
 * length. */
export function splitEmail(seed: string): [local: string, domain: string] | null {
  if (/\s/.test(seed)) return null
  const at = seed.indexOf('@')
  if (at <= 0 || at !== seed.lastIndexOf('@')) return null
  const domain = seed.slice(at + 1)
  // A dot that isn't the domain's first or last character.
  if (!domain.slice(1, -1).includes('.')) return null
  return [seed.slice(0, at), domain]
}

/** Keep tokens to lowercase alphanumerics so a freshened value never
 * introduces a character the seed's field would reject (spaces, `|`,
 * punctuation from an upstream id). */
function sanitizeToken(token: string): string {
  const clean = token.toLowerCase().replace(/[^a-z0-9]/g, '')
  return clean.length > 0 ? clean : '0'
}

/** Numeric suffix derived from the token, so a `number` column stays a
 * parseable number. base36 token → base10 digits. */
function tokenDigits(token: string): string {
  const n = parseInt(token, 36)
  return Number.isFinite(n) ? String(n) : '0'
}

/**
 * Produce a run-unique, shape-preserving value from `seed`.
 *
 * - `number`  → append token-derived digits to an integer seed (stays
 *               numeric); if the seed isn't a plain integer, use the
 *               digits alone.
 * - `string`  → if the seed is email-shaped, freshen the LOCAL part via
 *               plus-addressing and keep the domain (`qa@acme.io` →
 *               `qa+a1f3@acme.io`), which every standards-compliant
 *               mail provider routes to the same inbox; otherwise
 *               suffix the seed (`testuser123` → `testuser123-a1f3`).
 * - `boolean` / `date` / `file` → freshening isn't meaningful; return
 *               the seed unchanged. (`file` columns never reach here —
 *               the resolver skips them — but we stay total.)
 *
 * Length-limited, strict-regex, phone, and slug fields are NOT
 * guaranteed by this automatic strategy (documented Slice 1 limitation);
 * the operator shapes the seed to leave room, or a future per-column
 * pattern override handles them.
 */
export function freshenValue(
  seed: string,
  type: TestDataSetColumnType,
  token: string,
): string {
  const t = sanitizeToken(token)

  if (type === 'number') {
    const base = seed.trim()
    return /^-?\d+$/.test(base) ? `${base}${tokenDigits(t)}` : tokenDigits(t)
  }

  if (type === 'string') {
    const email = splitEmail(seed)
    if (email) return `${email[0]}+${t}@${email[1]}`
    return seed.length > 0 ? `${seed}-${t}` : `val-${t}`
  }

  // boolean / date / file — no meaningful freshening.
  return seed
}

/**
 * Derive a short, stable token from the run context. Deterministic:
 * same inputs → same token, which is what makes freshening reproducible
 * within a run and across retries without any stored state. Not
 * cryptographic — a compact FNV-1a → base36 slug is all we need, and it
 * keeps the raw runId UUID out of the value (no internal id leaks).
 *
 * Callers pass the run + column + row identity so two flagged columns,
 * two rows, or two runs never collide by construction.
 */
export function deriveFreshToken(parts: string[]): string {
  const str = parts.join('|')
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36).padStart(6, '0').slice(0, 6)
}

/**
 * The values an agent types for a test's "new value each run" fields
 * while it explores the live app to write the test, by field key.
 *
 * Writing explores the real app before it saves a script, so it creates
 * real things too. Typing a field's starting value there collides with
 * whatever an earlier attempt or run left behind, and the test is
 * blocked though its script would get a fresh value at run time. So a
 * flagged field gets its own value here, from the same shape-preserving
 * freshener the run uses, with a token that differs from the run's (the
 * same run executes the script after writing it, and must not collide
 * with what exploration created) and from every other attempt (the
 * caller passes the run id).
 *
 * A test reading a Set the tester picked passes fields whose `value` is
 * that Set's first-row value (`fieldsReadingPickedSet`), so a "new value
 * each run" column there is made unique from the tester's own value.
 *
 * The test's bound Test Data Set column decides when the test has one,
 * so a flag turned on or off by hand is followed; otherwise the planned
 * field's flag does. Only typed-in fields of a type the run freshens get a
 * value. Without a column, `inferType` gives the type provisioning will
 * give it, so a numeric seed is explored as a number, as it will run.
 */
export function explorationValues(
  fields: ReadonlyArray<{ key: string; value?: string; source: string; kind?: string; freshPerRun?: boolean; column?: string }>,
  columns: ReadonlyMap<string, { freshPerRun?: boolean; type: TestDataSetColumnType; sensitive?: boolean }> | null,
  parts: string[],
  inferType: (key: string, value: string) => TestDataSetColumnType = () => 'string',
): Map<string, string> {
  const out = new Map<string, string>()
  for (const f of fields) {
    if (f.source !== 'fill' || f.kind === 'file') continue
    // A field reading a picked Set names its column, which may be named
    // otherwise than the field; any other field's column is its key.
    const column = (f.column ? columns?.get(f.column) : undefined) ?? columns?.get(f.key)
    // A secret value is typed by OttoTester, never shown to the agent.
    if (column?.sensitive) continue
    const fresh = column ? column.freshPerRun === true : f.freshPerRun === true
    if (!fresh) continue
    const type = column?.type ?? inferType(f.key, f.value ?? '')
    if (!isFreshenableType(type)) continue
    out.set(f.key, freshenValue(f.value ?? '', type, deriveFreshToken([...parts, f.key, 'explore'])))
  }
  return out
}

/**
 * A test's planned fields plus one extra entry per exploration value, for
 * the checks that look for a value typed into the script as literal text
 * instead of read from `data.<key>`. An exploration value left in the
 * script is the same slip as a starting value left there, so it is
 * rewritten to `data.<key>`, or refused, the same way. Unchanged when
 * there are no exploration values.
 */
export function withExplorationValues<F extends { key: string; value?: string }>(
  fields: F[] | undefined,
  explore: ReadonlyMap<string, string>,
): F[] | undefined {
  if (!fields || explore.size === 0) return fields
  return [...fields, ...fields.filter(f => explore.has(f.key)).map(f => ({ ...f, value: explore.get(f.key)! }))]
}
