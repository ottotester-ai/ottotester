/**
 * OttoCloud's model recommendations: the request address and how to read
 * the reply, shared by the server (Show recommendations) and the setup
 * wizard, so both ask the same thing and read the answer the same way.
 *
 * **No imports, and type syntax only.** The setup wizard loads this file
 * with plain Node on a fresh clone, before any package is installed, and
 * Node runs a `.ts` file only when its types can simply be removed. So no
 * enums, no namespaces and no parameter properties here. Signing, the
 * server's address and who may ask stay with the server.
 */

export type RecommendationBasis = 'seeded' | 'community'

/** One entry, in the shape OttoCloud's reply uses. */
export interface ModelRecommendation {
  supplier: string
  /** `default`, or an agent name such as `planner`. */
  role: string
  /** The full spec the engine stores, `<supplier>:<model>`. */
  model: string
  basis: RecommendationBasis
  /** Reported runs behind a community pick; 0 for a seed. */
  runs: number
}

/** Where an install with an OttoCloud key asks, under OttoCloud's address
 * without a version. */
export function keyRecommendationsPath(supplier: string): string {
  return `/v1/account/model-recommendations?supplier=${encodeURIComponent(supplier)}`
}

const ROLE = /^[A-Za-z][A-Za-z0-9]{0,39}$/

/** Keep only well-formed entries for the asked supplier. A malformed entry
 * is dropped rather than failing the whole answer. */
export function cleanRecommendations(raw: unknown, supplier?: string): ModelRecommendation[] {
  if (!Array.isArray(raw)) return []
  const out: ModelRecommendation[] = []
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue
    const e = r as Record<string, unknown>
    if (typeof e.supplier !== 'string' || (supplier !== undefined && e.supplier !== supplier)) continue
    if (typeof e.role !== 'string' || !ROLE.test(e.role)) continue
    if (typeof e.model !== 'string' || !e.model.startsWith(`${e.supplier}:`)) continue
    if (e.basis !== 'seeded' && e.basis !== 'community') continue
    const runs = typeof e.runs === 'number' && Number.isFinite(e.runs) ? Math.max(0, Math.round(e.runs)) : 0
    out.push({ supplier: e.supplier, role: e.role, model: e.model, basis: e.basis, runs })
  }
  return out
}

/** The entries in a reply body, or null when the body is not a reply at
 * all: no `recommendations` list. An empty list is an answer. */
export function recommendationsFromBody(body: unknown, supplier: string): ModelRecommendation[] | null {
  const raw = (body as { recommendations?: unknown } | null)?.recommendations
  return Array.isArray(raw) ? cleanRecommendations(raw, supplier) : null
}

/** Every candidate for one role, best first, before anyone checks whether
 * the install can use it: the community pick for that role, then the
 * lab-tested (seeded) pick, then the supplier's lab-tested `default`. */
export function candidatesFor(role: string, picks: readonly ModelRecommendation[]): ModelRecommendation[] {
  const from = (r: string, basis: RecommendationBasis) => picks.filter((e) => e.role === r && e.basis === basis)
  return [...from(role, 'community'), ...from(role, 'seeded'), ...from('default', 'seeded')]
}
