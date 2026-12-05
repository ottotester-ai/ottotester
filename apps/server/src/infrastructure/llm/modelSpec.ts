/**
 * `provider:model` spec parsing — extracted from the gate (`index.ts`)
 * so `promptCache.ts` can parse a spec WITHOUT importing the gate.
 * The gate imports `promptCache` (for the cache accessor), and `promptCache`
 * needs `parseModelSpec`; keeping `parseModelSpec` in the gate closed an
 * `index ↔ promptCache` ESM import cycle (fragile — can yield `undefined`
 * exports depending on load order). This leaf module imports nothing from
 * either, so the cycle is gone. The gate re-exports these names for
 * back-compat with existing importers (tokenTracker, pricing, etc.).
 */

/** Providers we route `provider:model` specs to. Adding a new provider
 * means: install `@ai-sdk/<name>` (or third-party provider package),
 * add a singleton in `index.ts`, add the prefix here, and add a `case`
 * to `resolveModel`.
 *
 * Today the supported set is:
 *   - `openai` — `openai:<model>` (e.g. `openai:gpt-4o-mini`)
 *   - `anthropic` — `anthropic:<model>` (e.g. `anthropic:claude-3-5-haiku-20241022`)
 *   - `google` — `google:<model>` (e.g. `google:gemini-2.0-flash`)
 *   - `openrouter` — `openrouter:<provider>/<model>` (e.g.
 *     `openrouter:anthropic/claude-3.5-sonnet`). Note the slash in the
 *     model portion — parser preserves it.
 *   - `ottocloud` — `ottocloud:<model>`, OttoTester's hosted gateway,
 *     authorized by one account credential rather than a
 *     per-supplier model key. See the adapter entry in `modelClients.ts`.
 */
export type SupportedProvider = 'openai' | 'anthropic' | 'google' | 'openrouter' | 'ottocloud'

/**
 * The supplier a model id with no prefix resolves to.
 *
 * Stated once, here, because this parser is what DEFINES the rule and two
 * other modules used to spell it out again: the origin policy, which must
 * agree with the runtime about the same string or refuse a model the
 * request was about to send anyway, and the embedding spec
 * builder, which omits the prefix for exactly this supplier.
 *
 * The rule itself is unchanged and deliberate. It stays because
 * moving it behind the adapter table would change a back-compat promise
 * that predates all of this.
 */
export const BARE_SPEC_PROVIDER: SupportedProvider = 'openai'

export interface ParsedModelSpec {
  provider: SupportedProvider
  model: string
}

const PROVIDER_PREFIXES: Set<SupportedProvider> = new Set([
  'openai',
  'anthropic',
  'google',
  'openrouter',
  'ottocloud',
])

/** Parse a `provider:model` spec into the (provider, model) tuple.
 *
 * Rules:
 *   - Input is trimmed before parsing. Specs frequently come from env
 *     vars (e.g. `AUDITOR_MODEL=anthropic:claude-3-5-haiku` with a
 *     trailing newline in some shells), and untrimmed whitespace would
 *     turn valid configs into hard-to-diagnose "unknown provider"
 *     errors.
 *   - **Empty spec** (whitespace-only) → throw. The caller almost
 *     certainly meant to pass a real value; silently routing through
 *     `defaultModelId()` would hide the bug.
 *   - **Bare model id** (no `:` in the spec) → `{ provider: 'openai',
 *     model: <spec> }`. Backwards-compat for the era before prefixed
 *     specs, when `callLlm({ model: 'gpt-4o' })` was the only call shape.
 *   - **`provider:model`** → split on the **first** colon, so model
 *     ids that themselves contain colons (e.g.
 *     `google:gemini-2.0-flash:latest`) parse correctly. The same
 *     first-colon-only rule also preserves slashes inside model ids —
 *     OpenRouter's spec shape is `openrouter:<provider>/<model>`, and
 *     the slash lands in the `model` portion verbatim.
 *   - **Unknown prefix** → throw with the supported-provider list.
 *     No silent fallback to OpenAI — typos like `'opnai:gpt-4o'`
 *     should fail fast, not run with a wrong model.
 *   - **Missing model id after prefix** (`'openai:'`) → throw.
 *
 * Exported so unit tests can exercise the parser directly. */
export function parseModelSpec(spec: string): ParsedModelSpec {
  const trimmed = spec.trim()
  if (!trimmed) {
    throw new Error('Model spec is empty or whitespace-only')
  }
  const colonIdx = trimmed.indexOf(':')
  if (colonIdx === -1) {
    return { provider: BARE_SPEC_PROVIDER, model: trimmed }
  }
  const provider = trimmed.slice(0, colonIdx) as SupportedProvider
  const model = trimmed.slice(colonIdx + 1)
  if (!PROVIDER_PREFIXES.has(provider)) {
    throw new Error(
      `Unknown provider in model spec '${trimmed}' — supported providers: ${[...PROVIDER_PREFIXES].join(', ')}`,
    )
  }
  if (!model) {
    throw new Error(`Missing model id after provider prefix in '${trimmed}'`)
  }
  return { provider, model }
}

/**
 * One name for a model, whichever supplier sells it: `<maker>:<model>`.
 *
 * Suppliers spell the same model differently. `anthropic:claude-sonnet-4-5`,
 * `openrouter:anthropic/claude-sonnet-4.5` and
 * `ottocloud:anthropic/claude-sonnet-4-5` are one model, and all three give
 * `anthropic:claude-sonnet-4-5`. A supplier that resells other makers' models
 * carries the maker in the model id, before the slash. For any other
 * supplier, the supplier is the maker. Case is ignored, and dots and dashes
 * count as the same, because resellers write versions as `4.5` where the
 * maker writes `4-5`.
 *
 * A name with no fixed model behind it keeps the spec itself as its key,
 * so it never borrows another row's details. That covers a floating `~`
 * name, a reseller id with no `<maker>/<model>` shape (`openrouter:auto`),
 * and one whose "maker" is itself a reseller (`openrouter:openrouter/auto`).
 * The router may pick any model, so claiming one model's capabilities for
 * it would be a guess.
 *
 * Dated and undated names stay apart: a dated snapshot can differ from the
 * alias that floats past it.
 *
 * Suppliers are classified on their lower-case names, so `OpenRouter:` is
 * read as the reseller it is. A router key keeps the spec's own spelling.
 *
 * `supplierResells` is passed in, the same way `toPoolModel` takes it,
 * because the adapter table that knows lives in `modelClients.ts` and this
 * module stays a leaf. Never throws: an unknown prefix is just a supplier
 * that does not resell.
 */
export function modelKeyOf(spec: string, supplierResells: (supplier: string) => boolean): string {
  const trimmed = spec.trim()
  const colon = trimmed.indexOf(':')
  const supplier = colon === -1 ? BARE_SPEC_PROVIDER : trimmed.slice(0, colon)
  const id = colon === -1 ? trimmed : trimmed.slice(colon + 1)
  const ownKey = `${supplier}:${id}`
  if (id.startsWith('~')) return ownKey
  let maker = supplier
  let model = id
  if (supplierResells(supplier.toLowerCase())) {
    const slash = id.indexOf('/')
    if (slash <= 0 || slash === id.length - 1) return ownKey
    maker = id.slice(0, slash)
    model = id.slice(slash + 1)
    if (supplierResells(maker.toLowerCase())) return ownKey
  }
  return `${maker}:${model}`.toLowerCase().replace(/\./g, '-')
}
