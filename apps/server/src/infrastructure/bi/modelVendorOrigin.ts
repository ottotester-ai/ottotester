/**
 * Where a model's maker is based.
 *
 * Some customers cannot use models built by companies in countries the US
 * designates foreign adversaries. Answering that needs one fact the pricing
 * catalog does not carry: who built the model, and where they are.
 *
 * **The unit is the MAKER, not the serving path.** `openrouter:qwen/qwen3-max`
 * is an Alibaba model however it is routed, and the catalog's Provider column
 * would call it `openrouter`. Those are different questions and this module
 * answers only the first.
 *
 * **Nothing upstream publishes this.** OpenRouter and LiteLLM carry price and
 * capability, nothing about the company. So the map below is maintained here.
 * That is tractable only because it is per MAKER rather than per model: ~64
 * makers for ~668 models, and a company's home country does not change.
 *
 * Layer note: `infrastructure/bi/` beside `curatedModels.ts` and
 * `costCategory.ts` — the other two overlays the pricing route decorates rows
 * with. Deliberately a PURE function over a name pattern: no catalog read, no
 * async, nothing to await. The origin policy is enforced inside the
 * synchronous `resolveAgentConfig`, which cannot await anything, so that
 * constraint is load-bearing rather than stylistic.
 */

import { prefixResellsOtherMakers } from '@server/infrastructure/llm/modelClients.js'
import { BARE_SPEC_PROVIDER } from '@server/infrastructure/llm/modelSpec.js'

/** ISO-ish country keys. Strings rather than an enum because they cross the
 * wire to the frontend, which mirrors these literals by hand. */
export type MakerCountry =
  | 'US' | 'CN' | 'FR' | 'CA' | 'IL' | 'KR' | 'GB' | 'JP' | 'AE'
  | 'RU' | 'CU' | 'IR' | 'KP' | 'VE'
  | 'unknown'

/**
 * Countries the US designates foreign adversaries, per **15 CFR § 791.4**.
 *
 * Six designations, changed only by rulemaking — which is the reason to anchor on a
 * federal definition rather than a list we invent. The China entry covers BOTH
 * the Hong Kong and Macau Special Administrative Regions; a review caught this
 * file's first draft naming only Hong Kong, and an omission encoded here would
 * have propagated into every label downstream.
 *
 * Cuba, Iran, North Korea and Venezuela have no model makers in any catalog we
 * ingest today. They are in the set anyway so it matches the REGULATION rather
 * than today's data — the point of citing a source is that it keeps being true
 * when the data changes. A first draft listed only China and Russia "because
 * the others have no makers", which quietly turned a citation into a guess and
 * left the code disagreeing with both this comment and the operator-facing
 * tooltip.
 */
export const EXCLUDED_COUNTRIES: ReadonlySet<MakerCountry> = new Set<MakerCountry>([
  'CN', // incl. Hong Kong SAR and Macau SAR
  'CU',
  'IR',
  'KP',
  'RU',
  'VE', // the Maduro regime, as § 791.4 phrases it
])

/** Human labels, for the operator-facing tooltip. Kept beside the set so a
 * country added to one cannot be missing from the other. */
export const COUNTRY_LABEL: Readonly<Record<MakerCountry, string>> = {
  US: 'United States',
  CN: 'China',
  FR: 'France',
  CA: 'Canada',
  IL: 'Israel',
  KR: 'South Korea',
  GB: 'United Kingdom',
  JP: 'Japan',
  AE: 'United Arab Emirates',
  RU: 'Russia',
  CU: 'Cuba',
  IR: 'Iran',
  KP: 'North Korea',
  VE: 'Venezuela',
  unknown: 'Unknown',
}

/**
 * Maker slugs that are the same company under a different spelling.
 *
 * Normalized BEFORE lookup, because mapping one spelling and missing the other
 * is a silent hole — an excluded maker walking through under its second name.
 * Every pair here was observed in the live catalog: `mistral` and `mistralai`
 * both appear (54 and 20 rows), `meta` alongside `meta-llama`, `bytedance`
 * alongside `bytedance-seed`, and OpenRouter's `~`-prefixed variants.
 */
const MAKER_ALIASES: Readonly<Record<string, string>> = {
  mistralai: 'mistral',
  'meta-llama': 'meta',
  'bytedance-seed': 'bytedance',
  'stepfun-ai': 'stepfun',
  'z-ai': 'zhipu',
  'nous-research': 'nousresearch',
  'ibm-granite': 'ibm',
  'x-ai': 'xai',
  'aion-labs': 'aionlabs',
  'arcee-ai': 'arcee',
  'nex-agi': 'nexagi',
  'prime-intellect': 'primeintellect',
  'thinking-machines': 'thinkingmachines',
}

/**
 * Where each maker is based.
 *
 * Absent means unknown, and unknown is treated as excluded whenever the policy
 * is on — see {@link isExcludedOrigin}. That default is not pedantry: while
 * compiling this map, `meituan` (a Chinese company) was initially missed and
 * fell into the unknown bucket. Under a fail-open rule it would have passed as
 * though cleared.
 */
const MAKER_COUNTRY: Readonly<Record<string, MakerCountry>> = {
  // United States
  openai: 'US', anthropic: 'US', google: 'US', meta: 'US', microsoft: 'US',
  nvidia: 'US', xai: 'US', amazon: 'US', perplexity: 'US', nousresearch: 'US',
  arcee: 'US', liquid: 'US', inflection: 'US', ibm: 'US', thinkingmachines: 'US',
  openrouter: 'US', allenai: 'US', writer: 'US', essentialai: 'US',
  deepcogito: 'US', primeintellect: 'US', perceptron: 'US', inception: 'US',
  morph: 'US', relace: 'US', scb10x: 'US', agentica: 'US',

  // China — incl. Hong Kong SAR and Macau SAR per 15 CFR 791.4
  qwen: 'CN', deepseek: 'CN', zhipu: 'CN', minimax: 'CN', moonshotai: 'CN',
  tencent: 'CN', bytedance: 'CN', baidu: 'CN', xiaomi: 'CN', kwaipilot: 'CN',
  inclusionai: 'CN', stepfun: 'CN', '01-ai': 'CN', thudm: 'CN', meituan: 'CN',
  alibaba: 'CN', iflytek: 'CN', sensetime: 'CN', opengvlab: 'CN',

  // Allied and other
  mistral: 'FR', cohere: 'CA', ai21: 'IL', upstage: 'KR', rekaai: 'GB',
  stabilityai: 'GB', sakana: 'JP', poolside: 'US', tii: 'AE',
}

/**
 * How a maker's name is written for an operator.
 *
 * The catalog's slugs are product lines and org handles — `qwen` is Alibaba's
 * model family, `z-ai` is Zhipu, `moonshotai` is Moonshot AI. On a screen
 * answering "which country is this from", the COMPANY is the useful name and
 * the screen shows exactly that ("Alibaba · China"). Absent means the
 * slug is already the company's name and is used as-is.
 */
const MAKER_LABEL: Readonly<Record<string, string>> = {
  qwen: 'Alibaba',
  zhipu: 'Zhipu AI',
  moonshotai: 'Moonshot AI',
  minimax: 'MiniMax',
  bytedance: 'ByteDance',
  stepfun: 'StepFun',
  kwaipilot: 'Kuaishou',
  inclusionai: 'Ant Group',
  meituan: 'Meituan',
  thudm: 'Tsinghua KEG',
  '01-ai': '01.AI',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
  meta: 'Meta',
  microsoft: 'Microsoft',
  nvidia: 'NVIDIA',
  xai: 'xAI',
  amazon: 'Amazon',
  mistral: 'Mistral AI',
  cohere: 'Cohere',
  ai21: 'AI21 Labs',
  upstage: 'Upstage',
  rekaai: 'Reka AI',
  stabilityai: 'Stability AI',
  allenai: 'Allen Institute for AI',
  ibm: 'IBM',
  nousresearch: 'Nous Research',
  primeintellect: 'Prime Intellect',
  thinkingmachines: 'Thinking Machines',
  deepseek: 'DeepSeek',
  tencent: 'Tencent',
  baidu: 'Baidu',
  xiaomi: 'Xiaomi',
  perplexity: 'Perplexity',
  sakana: 'Sakana AI',
  tii: 'TII',
}

/** What we know about one model's maker. */
export interface ModelOrigin {
  /** The normalized maker slug, or `null` when the identifier has no
   * recognizable maker at all. */
  maker: string | null
  /** The company as an operator would name it — "Alibaba", not "qwen". Falls
   * back to the slug when the two are the same. `null` alongside `maker`. */
  makerLabel: string | null
  country: MakerCountry
}

/**
 * The maker and country behind a `provider:model` identifier.
 *
 * The catalog holds several identifier shapes and the rule for each is fixed
 * here rather than left to the caller:
 *
 * | Shape                          | Maker                                  |
 * |--------------------------------|----------------------------------------|
 * | `openrouter:<maker>/<model>`   | first path segment after the colon      |
 * | `openrouter:~<maker>/<model>`  | the same, after stripping the `~`       |
 * | `<provider>:<model>`           | the provider segment                    |
 * | bare, no colon at all          | OpenAI — see below                      |
 * | empty, or a leading colon      | none — unknown                          |
 *
 * Splits on the FIRST colon only: model ids can contain colons, and a naive
 * split would truncate them.
 *
 * **A bare spec is OpenAI's, because that is what will actually be called.**
 * `parseModelSpec` — the gate every LLM call goes through — resolves a spec
 * with no provider prefix to `openai`, and the hardcoded resolution floor
 * (`gpt-5.4-mini`) is written that way. Reporting it as *unknown* would have
 * this module disagree with the runtime about the same string: the policy
 * would refuse a model on the grounds that we cannot place its maker, while
 * the request that was about to be sent went to OpenAI in California.
 *
 * Caught by running the boot report against the real stack, where the scanner
 * fell through to that floor and was refused.
 */
/** Whether a spec prefix belongs to a supplier that resells other makers'
 * models. See `prefixResellsOtherMakers`. */
const isReseller = prefixResellsOtherMakers

export function originOf(namePattern: string): ModelOrigin {
  const i = namePattern.indexOf(':')
  // No colon at all. NOT a guess — `parseModelSpec` defines a bare spec as
  // OpenAI's, so that is where the call goes, and the origin has to say the
  // same thing the runtime does.
  if (i < 0) {
    return namePattern.trim() === ''
      ? { maker: null, makerLabel: null, country: 'unknown' }
      : {
        maker: BARE_SPEC_PROVIDER,
        makerLabel: MAKER_LABEL[BARE_SPEC_PROVIDER] ?? BARE_SPEC_PROVIDER,
        country: MAKER_COUNTRY[BARE_SPEC_PROVIDER] ?? 'unknown',
      }
  }
  // A LEADING colon is malformed rather than bare — there is no provider and
  // no default to fall back on.
  if (i === 0) return { maker: null, makerLabel: null, country: 'unknown' }

  const provider = namePattern.slice(0, i).toLowerCase()
  const rest = namePattern.slice(i + 1)

  // A reseller namespaces every model under its maker, so the maker is in
  // the id. A supplier that does not resell IS the maker:
  // `anthropic:claude-opus-5` is Anthropic's. Which is which comes from the
  // adapter table rather than a name comparison. A `~` prefix marks
  // a routing variant of the same maker's model.
  const raw = isReseller(provider)
    ? (rest.split('/')[0] ?? '').replace(/^~/, '').toLowerCase()
    : provider

  if (raw === '') return { maker: null, makerLabel: null, country: 'unknown' }

  const maker = MAKER_ALIASES[raw] ?? raw
  return {
    maker,
    makerLabel: MAKER_LABEL[maker] ?? maker,
    country: MAKER_COUNTRY[maker] ?? 'unknown',
  }
}

/**
 * Should this model be hidden when the origin filter is on?
 *
 * True for an excluded country AND for an unknown one. The map will always
 * trail upstream — new makers appear weekly — so the gap defaults to excluded.
 * A maker nobody has classified is not evidence of safety.
 */
export function isExcludedOrigin(namePattern: string): boolean {
  const { country } = originOf(namePattern)
  return country === 'unknown' || EXCLUDED_COUNTRIES.has(country)
}
