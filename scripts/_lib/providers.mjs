/**
 * Where the models can come from, and what each answer needs.
 *
 * **One list, in one file.** The installer asks this question and a
 * settings screen will ask it again later. Two copies would disagree the
 * first time somebody adds a supplier, and the screen that disagrees is
 * the one nobody notices, because it looks fine until a key is pasted
 * into a supplier the engine cannot route to.
 *
 * **Only what the engine can actually reach.** `SupportedProvider` in
 * `infrastructure/llm/modelSpec.ts` names four suppliers and OttoCloud
 * would be the fifth. Offering anything else would be offering an answer
 * that fails on the first run rather than at the prompt.
 *
 * **No dependencies.** This is imported by an installer that runs before
 * `pnpm install`, so it holds data and pure functions and imports only
 * Node's own modules.
 *
 * **One model name here, and only one.** An OttoCloud install starts on
 * the models OttoCloud suggests when setup asks it. An install with its own
 * key picks from its key's list. A model written into a list went stale the
 * day its supplier retired it, and nothing noticed. The exception is
 * OttoCloud's `fallbackModel`, saved when OttoCloud's suggestions can't be
 * read or can't be used; setup says so when the key can't use it either.
 */

/** Production OttoCloud, used unless the installer is told otherwise. Its
 * pages, its account calls and its model gateway all live under it. */
export const OTTOCLOUD_ADDRESS = 'https://cloud.ottotester.ai'

/**
 * OttoCloud's own pages, under the address it is served from (ADR 0037).
 * Built from the address rather than written out, so a tester pointed at
 * another OttoCloud is sent to that one's pages, not production's.
 *
 * - `signup`: where somebody signs up when they have no account at all.
 * - `keys`: the Keys tab of its settings, where the key is shown after
 *   signing up. OttoCloud has no page called Account settings: an address
 *   it does not know only lands on Settings by its catch-all redirect.
 * - `billing`: the Billing tab, where an account that has not finished
 *   paying finishes.
 *
 * The address is required: the caller passes the one the key is checked
 * against, so the links and the check cannot disagree.
 */
export function ottocloudPages(root) {
  return { signup: `${root}/signup`, keys: `${root}/settings/keys`, billing: `${root}/settings/billing` }
}

/**
 * One entry per answer, in the order they are offered.
 *
 * `group` splits the list the way OpenCode's does: the names somebody
 * already recognizes first, everything else under them. It is not a
 * ranking. It exists so the top of the list stays the same length as the
 * product gains suppliers.
 *
 * `needs` says what has to be typed. Every entry takes exactly one
 * pasted secret, which is the whole point of the shape: one question,
 * one paste, one check, one way to fail.
 *
 * `writes` is the setting the secret lands in.
 */
export const PROVIDERS = [
  {
    id: 'ottocloud',
    label: 'OttoCloud',
    group: 'popular',
    recommended: true,
    /** Shown beside the name. Says what you have to bring, in the shape
     * OpenCode uses: "(API key)" for a supplier you already pay, and for
     * the recommended one, what it is instead. */
    note: '(recommended), one subscription, includes lab-tested, cost-effective models',
    /** Named like every other provider's key. The same key covers the
     * account's spending checks, so nothing else is stored (ADR 0033). */
    writes: 'MODEL_API_KEY_OTTOCLOUD',
    /** Where an earlier version kept this key. Removed when the key is
     * written, so a stale secret is not left in `.env`. */
    replaces: ['ACCOUNT_CREDENTIAL'],
    /**
     * Where the models come from, written from the address the key was
     * just checked against.
     *
     * Required, never defaulted, and that is a security property rather
     * than tidiness. The client this supplier uses speaks the OpenAI
     * protocol, and with no address set it falls back to OpenAI's own
     * host. An install that did that would send its prompts to OpenAI
     * and hand the OttoCloud credential to them as a bearer token,
     * which ADR 0033 forbids outright.
     *
     * The installer never has to guess it: the key is proved by calling
     * this address, so an answer that succeeds always has one to write,
     * and an answer that cannot reach a gateway stops before writing
     * anything.
     */
    writesBaseUrl: 'MODEL_BASE_URL_OTTOCLOUD',
    /** Where the account calls go: the same address without `/v1`.
     * Written alongside the model address so an install pointed at
     * another OttoCloud does not keep the shipped default here. */
    writesServiceUrl: 'ACCOUNT_SERVICE_URL',
    /** Where to sign up and where the key is, under its address. */
    pages: ottocloudPages,
    /** Printed before the prompt: what it is, then where the prompts go,
     * since choosing OttoCloud means it runs the models. The sign-up line
     * comes after these. */
    /** The default model setup saves when OttoCloud's suggestions can't be
     * read, or its default suggestion isn't one this key can use. Checked
     * against the key's list like any suggestion (listed and priced). When
     * the key can't use it either, it is still saved, because the server
     * won't start without a default model, and setup's last screen says to
     * pick models. An account that hasn't finished paying lists no models,
     * so there is nothing to check it against. */
    fallbackModel: 'ottocloud:openai/gpt-6-luna',
    help: [
      'One subscription covering lab-tested, cost-effective models for',
      'OttoTester.',
      "Because OttoCloud runs your models, your prompts are passed to the inference provider. OttoCloud doesn't store them.",
    ],
  },
  {
    id: 'openai',
    label: 'OpenAI',
    group: 'popular',
    note: '(API key)',
    writes: 'MODEL_API_KEY_OPENAI',
    help: ['You will need a key from platform.openai.com.'],
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    group: 'popular',
    note: '(API key)',
    writes: 'MODEL_API_KEY_ANTHROPIC',
    help: ['You will need a key from console.anthropic.com.'],
  },
  {
    id: 'google',
    label: 'Google',
    group: 'popular',
    note: '(API key)',
    writes: 'MODEL_API_KEY_GOOGLE',
    help: ['You will need a key from aistudio.google.com.'],
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    group: 'other',
    note: '(API key)',
    writes: 'MODEL_API_KEY_OPENROUTER',
    help: [
      'One key reaching models from many makers. You will need a key from',
      'openrouter.ai.',
    ],
  },
]

/**
 * The line printed before the key prompt for a supplier you sign up to
 * first, or undefined for one that has no pages of its own. One wording
 * for the terminal wizard and the plain setup, so the two cannot send
 * people to different pages. `root` is the supplier's checked address.
 */
export function signupLine(provider, root) {
  const pages = provider.pages?.(root)
  if (!pages) return undefined
  return `Sign up at ${pages.signup}, then copy your key from ${pages.keys}.`
}

/**
 * The setting every answer writes alongside its key.
 *
 * Without it the engine keeps calling whatever `DEFAULT_MODEL` already
 * named, so picking Anthropic wrote an Anthropic key and then went on
 * asking OpenAI for `gpt-5.4-mini`. A key on its own is not model
 * access. The spec shapes are the ones `.env.example` documents.
 */
export const MODEL_SETTING = 'DEFAULT_MODEL'

/**
 * Each agent's own model setting, by the agent's name in the suggestions.
 *
 * Setup writes every agent's suggested model here, not just the one
 * default. The suggestions were picked per agent on purpose: the auditor
 * stays on one long-lived model so its scores compare over time, and the
 * healer and the refiner differ from the model whose work they check. One
 * model for all of them throws that away, and the auditor is the one that
 * cannot be fixed later without splitting its score history in two.
 *
 * The names are the server's (`AGENT_ENV_PREFIX` plus `_MODEL`). Two of
 * them are not the agent's name: the analyzer reads `EXTRACTOR_MODEL` and
 * the proposer `CANDIDATE_PROPOSER_MODEL`. This file runs before `pnpm
 * install` and cannot import the server, so a test holds this copy to the
 * server's map.
 */
export const AGENT_MODEL_SETTINGS = {
  planner: 'PLANNER_MODEL',
  generator: 'GENERATOR_MODEL',
  healer: 'HEALER_MODEL',
  proposer: 'CANDIDATE_PROPOSER_MODEL',
  analyzer: 'EXTRACTOR_MODEL',
  auditor: 'AUDITOR_MODEL',
  scanner: 'SCANNER_MODEL',
  refiner: 'REFINER_MODEL',
  dedupJudge: 'DEDUP_JUDGE_MODEL',
}

/** The heading each group is printed under. The second is "Providers" to
 * match the wizard's grouped menu; the fuller catalog under it is
 * still to come. */
export const GROUP_TITLES = { popular: 'Popular', other: 'Providers' }

/** The list as it is offered, numbered from 1 in display order. The
 * number a person types is this index, so it is derived here rather than
 * assumed by the caller. */
export function numberedProviders() {
  return PROVIDERS.map((p, i) => ({ ...p, choice: String(i + 1) }))
}

/** The provider a typed answer selects, or undefined. Accepts the number
 * or the id, because somebody who knows the answer should not have to
 * count. */
export function selectProvider(answer) {
  const trimmed = String(answer ?? '').trim().toLowerCase()
  if (!trimmed) return undefined
  return numberedProviders().find(
    (p) => p.choice === trimmed || p.id === trimmed,
  )
}
