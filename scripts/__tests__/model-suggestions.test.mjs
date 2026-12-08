/**
 * How the setup wizard picks the models it writes.
 *
 * The defect this replaces: a copy of model picks shipped with each release,
 * which nobody kept current, so a fresh install could start on a model that
 * no longer ran. Now an OttoCloud key gets OttoCloud's current picks, checked
 * against the key's own list, and any other key picks from its own list.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { AGENT_MODEL_SETTINGS, numberedProviders } from '../_lib/providers.mjs'
import {
  agentModelsLine,
  agentModelsNotice,
  agentModelsSavedLine,
  LEGACY_MODEL_SETTINGS,
  doneScreenLines,
  applyProvider,
  askOttoCloudPicks,
  checkKey,
  checkSpending,
  gatewayRoot,
  isUsableRate,
  isListedModel,
  isPricedModel,
  listedModelId,
  shippedPricedModels,
  readSetting,
  suggestModel,
  PICKS_FAILED_LINE,
} from '../installer/steps.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

/** The engine's agent names, read from the server so a new agent can't be
 * missed here. */
function engineAgentNames() {
  const src = readFileSync(path.join(REPO_ROOT, 'apps/server/src/db/models/AppSettings.ts'), 'utf8')
  const m = /export const ADMIN_AGENT_NAMES[^=]*=\s*\[([^\]]*)\]/.exec(src)
  assert.ok(m, 'ADMIN_AGENT_NAMES not found')
  return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1])
}

/** The server's own setting name for each agent's model, read from its
 * source, so setup's copy can't drift from what the server reads. */
function engineAgentModelSettings() {
  const src = readFileSync(path.join(REPO_ROOT, 'apps/server/src/application/modelVerification/targets.ts'), 'utf8')
  const m = /const AGENT_ENV_PREFIX[^=]*=\s*\{([^}]*)\}/.exec(src)
  assert.ok(m, 'AGENT_ENV_PREFIX not found')
  return Object.fromEntries([...m[1].matchAll(/(\w+):\s*'([A-Z_]+)'/g)].map((x) => [x[1], `${x[2]}_MODEL`]))
}

/** A suggestion answer without its per-agent part, for the tests about the
 * default alone. */
const withoutAgents = ({ agents, ...rest }) => rest

const openrouter = numberedProviders().find((p) => p.id === 'openrouter')
// An aggregator's listing carries prices, so its priced ids are its listed ids.
const okCheck = (ids, pricedIds = ids) => ({ state: 'ok', count: ids.length, ids, pricedIds })

const ottocloud = numberedProviders().find((p) => p.id === 'ottocloud')
const FALLBACK = ottocloud.fallbackModel
const ROLES = Object.keys(AGENT_MODEL_SETTINGS)

/** OttoCloud's lab-tested picks as its reply carries them: a default and
 * one model of its own for every agent. */
const PICKS = ['default', ...ROLES].map((role) => ({
  supplier: 'ottocloud',
  role,
  model: `ottocloud:vendor/${role}`,
  basis: 'seeded',
  runs: 0,
}))
/** The bare ids those picks name, as a key's list shows them. */
const PICK_IDS = PICKS.map((p) => p.model.slice('ottocloud:'.length))
/** The fallback's bare id, for a key's list that offers it. */
const FALLBACK_ID = numberedProviders().find((p) => p.id === 'ottocloud').fallbackModel.slice('ottocloud:'.length)

describe('the fallback model', () => {
  test('is an OttoCloud model, so it runs on the key setup just saved', () => {
    assert.match(FALLBACK, /^ottocloud:\S+$/)
  })
})

describe('reading a key\'s model list', () => {
  test('takes ids, and Google\'s models/ names', () => {
    assert.equal(listedModelId({ id: 'openai/gpt-5.6-luna' }), 'openai/gpt-5.6-luna')
    assert.equal(listedModelId({ name: 'models/gemini-3.7-flash' }), 'gemini-3.7-flash')
    assert.equal(listedModelId({}), null)
  })

  test('a dated snapshot counts as its undated name, and a longer name does not', () => {
    assert.equal(isListedModel('anthropic:claude-sonnet-5', ['claude-sonnet-5-20260514']), true)
    assert.equal(isListedModel('anthropic:claude-sonnet-5', ['claude-sonnet-5-5']), false)
    assert.equal(isListedModel('openrouter:openai/gpt-5.6-luna', ['openai/gpt-5.6-luna']), true)
  })
})

describe('priced on the install', () => {
  test('an aggregator\'s model counts as priced only when its listing carries a price', () => {
    assert.equal(isPricedModel('openrouter:a/b', { pricedIds: ['a/b'] }), true)
    assert.equal(isPricedModel('openrouter:a/c', { pricedIds: ['a/b'] }), false)
  })

  test('a direct supplier\'s model counts as priced only when the shipped list has it', () => {
    const [onePriced] = [...shippedPricedModels()].filter((m) => m.startsWith('openai:'))
    assert.equal(isPricedModel(onePriced, {}), true)
    assert.equal(isPricedModel('openai:not-a-real-model', {}), false)
  })
})

describe('choosing the model', () => {
  test('any key but OttoCloud picks one model, from usable models only, and no agent gets a line', () => {
    const r = suggestModel({ provider: openrouter, check: okCheck(['other/model', 'unpriced/model'], ['other/model']) })
    assert.deepEqual(r, { needsPick: true, ids: ['other/model'], agents: {} })
  })

  test('an empty list, or one with nothing priced, writes no model', () => {
    assert.deepEqual(suggestModel({ provider: openrouter, check: okCheck([]) }), { noList: true })
    assert.deepEqual(suggestModel({ provider: openrouter, check: okCheck(['a/b'], []) }), { noList: true })
  })

  test('an OttoCloud key with an empty or unpriced list still finishes, with no model', () => {
    for (const check of [okCheck([]), okCheck(['a/b'], [])]) {
      assert.deepEqual(suggestModel({ provider: ottocloud, check, picks: null }), { model: null, agents: {}, picksFailed: true })
      const read = suggestModel({ provider: ottocloud, check, picks: PICKS })
      assert.equal(read.model, null)
      assert.equal(read.noList, undefined)
      for (const role of ROLES) assert.equal(read.agents[role], null, role)
    }
  })

  test('the fallback is checked against the key\'s list like any pick', () => {
    // Listed: a default pick the key can't use falls back to it.
    const withFallback = PICK_IDS.filter((id) => id !== 'vendor/default').concat(FALLBACK_ID)
    assert.equal(suggestModel({ provider: ottocloud, check: okCheck(withFallback), picks: PICKS }).model, FALLBACK)
    assert.equal(suggestModel({ provider: ottocloud, check: okCheck(withFallback), picks: null }).model, FALLBACK)
    // Not listed: no default at all, rather than one the key can't use.
    const without = PICK_IDS.filter((id) => id !== 'vendor/default')
    assert.equal(suggestModel({ provider: ottocloud, check: okCheck(without), picks: PICKS }).model, null)
    assert.equal(suggestModel({ provider: ottocloud, check: okCheck(without), picks: null }).model, null)
    // Listed but not priced counts as not usable.
    assert.equal(suggestModel({ provider: ottocloud, check: okCheck(withFallback, without), picks: PICKS }).model, null)
  })

  test('OttoCloud picks read: the default pick and each agent\'s own pick are saved', () => {
    const r = suggestModel({ provider: ottocloud, check: okCheck(PICK_IDS), picks: PICKS })
    assert.equal(r.model, 'ottocloud:vendor/default')
    for (const role of ROLES) assert.equal(r.agents[role], `ottocloud:vendor/${role}`, role)
    assert.equal(r.needsPick, undefined)
    assert.equal(r.picksFailed, undefined)
  })

  test('OttoCloud picks not read: the fallback model, no agent lines, and the failure is marked', () => {
    const r = suggestModel({ provider: ottocloud, check: okCheck([...PICK_IDS, FALLBACK_ID]), picks: null })
    assert.deepEqual(r, { model: FALLBACK, agents: {}, picksFailed: true })
  })

  test('an account that has not finished paying lists no models, so its picks are taken as they come', () => {
    const r = suggestModel({ provider: ottocloud, check: { state: 'unpaid' }, picks: PICKS })
    assert.equal(r.model, 'ottocloud:vendor/default')
    for (const role of ROLES) assert.equal(r.agents[role], `ottocloud:vendor/${role}`, role)
    assert.deepEqual(suggestModel({ provider: ottocloud, check: { state: 'unpaid' }, picks: null }), {
      model: FALLBACK,
      agents: {},
      picksFailed: true,
    })
  })

  test('a default pick the key can\'t use falls back, and agents keep their usable picks', () => {
    const listed = PICK_IDS.filter((id) => id !== 'vendor/default' && id !== 'vendor/healer').concat(FALLBACK_ID)
    const r = suggestModel({ provider: ottocloud, check: okCheck(listed), picks: PICKS })
    assert.equal(r.model, FALLBACK)
    assert.equal(r.picksFailed, undefined, 'the picks did arrive')
    assert.equal(r.agents.healer, null)
    assert.equal(r.agents.generator, 'ottocloud:vendor/generator')
  })

  test('an agent with no pick of its own gets no line, rather than the default', () => {
    const r = suggestModel({ provider: ottocloud, check: okCheck(PICK_IDS), picks: PICKS.filter((p) => p.role !== 'auditor') })
    assert.equal(r.agents.auditor, null)
    assert.equal(r.model, 'ottocloud:vendor/default')
  })

  test('a community pick comes before the lab-tested one', () => {
    const picks = [...PICKS, { supplier: 'ottocloud', role: 'planner', model: 'ottocloud:vendor/community', basis: 'community', runs: 40 }]
    const r = suggestModel({ provider: ottocloud, check: okCheck([...PICK_IDS, 'vendor/community']), picks })
    assert.equal(r.agents.planner, 'ottocloud:vendor/community')
  })

  test('choosing makes no request of its own', () => {
    const realFetch = globalThis.fetch
    const calls = []
    globalThis.fetch = async (url) => {
      calls.push(String(url))
      throw new Error('no request expected')
    }
    try {
      suggestModel({ provider: openrouter, check: okCheck(['a/b']) })
      suggestModel({ provider: ottocloud, check: okCheck(PICK_IDS), picks: PICKS })
      suggestModel({ provider: ottocloud, check: { state: 'unpaid' }, picks: null })
    } finally {
      globalThis.fetch = realFetch
    }
    assert.deepEqual(calls, [])
  })
})

describe('asking OttoCloud for its picks', () => {
  const reply = (status, body) => async () => ({ ok: status < 400, status, json: async () => body })

  test('asks the key\'s address with the key, and keeps only OttoCloud\'s well-formed picks', async () => {
    let asked
    const other = { supplier: 'openai', role: 'planner', model: 'openai:gpt-x', basis: 'seeded', runs: 0 }
    const picks = await askOttoCloudPicks('occ_k', {
      fetchImpl: async (url, init) => {
        asked = { url: String(url), auth: init.headers.Authorization }
        return { ok: true, status: 200, json: async () => ({ recommendations: [...PICKS, other, { role: 'x' }] }) }
      },
    })
    assert.deepEqual(asked, { url: `${gatewayRoot()}/v1/account/model-recommendations?supplier=ottocloud`, auth: 'Bearer occ_k' })
    assert.deepEqual(picks, PICKS)
  })

  test('an empty list is an answer, not a failure', async () => {
    assert.deepEqual(await askOttoCloudPicks('k', { fetchImpl: reply(200, { recommendations: [] }) }), [])
  })

  test('an error, a refusal, a body that isn\'t a reply, or a dropped connection is no answer', async () => {
    for (const fetchImpl of [
      reply(500, {}),
      reply(402, {}),
      reply(200, { something: 'else' }),
      async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad json') } }),
      async () => { throw new TypeError('fetch failed') },
    ]) {
      assert.equal(await askOttoCloudPicks('k', { fetchImpl }), null)
    }
  })

  test('an answer that stalls while being read is given up on', async () => {
    const stalled = async () => ({ ok: true, status: 200, json: () => new Promise(() => {}) })
    assert.equal(await askOttoCloudPicks('k', { fetchImpl: stalled, timeoutMs: 50 }), null)
  })
})

describe('the write', () => {
  test('the chosen model is what gets written', () => {
    const { text } = applyProvider('', openrouter, { key: 'k', model: 'openrouter:vendor/chosen' })
    assert.equal(readSetting(text, 'DEFAULT_MODEL'), 'openrouter:vendor/chosen')
  })
})

describe('each agent\'s own model', () => {
  const ENV_EXAMPLE = readFileSync(path.join(REPO_ROOT, '.env.example'), 'utf8')
  /** The live lines in `.env` text that set an agent's own model. */
  const liveAgentLines = (text) =>
    text.split(/\r?\n/).filter((l) => Object.values(AGENT_MODEL_SETTINGS).some((name) => l.startsWith(`${name}=`)))

  test('the setting names are the ones the server reads, for every agent it has', () => {
    assert.deepEqual(AGENT_MODEL_SETTINGS, engineAgentModelSettings())
    assert.deepEqual(ROLES.slice().sort(), engineAgentNames().sort())
  })

  test('OttoCloud\'s picks give one line per agent, each its own pick, plus the default', () => {
    const r = suggestModel({ provider: ottocloud, check: okCheck(PICK_IDS), picks: PICKS })
    const { text } = applyProvider(ENV_EXAMPLE, ottocloud, { key: 'k', model: r.model, agents: r.agents })
    assert.equal(readSetting(text, 'DEFAULT_MODEL'), 'ottocloud:vendor/default')
    assert.equal(liveAgentLines(text).length, ROLES.length)
    for (const role of ROLES) assert.equal(readSetting(text, AGENT_MODEL_SETTINGS[role]), `ottocloud:vendor/${role}`, role)
  })

  test('each line lands beside its commented line, and a second write moves nothing', () => {
    const r = suggestModel({ provider: ottocloud, check: okCheck(PICK_IDS), picks: PICKS })
    const once = applyProvider(ENV_EXAMPLE, ottocloud, { key: 'k', model: r.model, agents: r.agents }).text
    const lines = once.split('\n')
    for (const name of Object.values(AGENT_MODEL_SETTINGS)) {
      assert.equal(lines[lines.findIndex((l) => l.startsWith(`${name}=`)) + 1], `# ${name}=`, name)
    }
    const twice = applyProvider(once, ottocloud, { key: 'k', model: r.model, agents: r.agents }).text
    assert.equal(twice, once)
  })

  test('with no model the key can use, no default line is written, and an old one goes', () => {
    const r = suggestModel({ provider: ottocloud, check: okCheck(['a/b']), picks: PICKS })
    assert.equal(r.model, null)
    const before = 'DEFAULT_MODEL=openai:gpt-old\nOPENAI_MODEL=gpt-older\n'
    const { text, written } = applyProvider(before, ottocloud, { key: 'k', model: r.model, agents: r.agents })
    assert.equal(readSetting(text, 'DEFAULT_MODEL'), null)
    // The default's old name, which the server still reads, goes too.
    assert.equal(readSetting(text, 'OPENAI_MODEL'), null)
    assert.ok(!written.includes('DEFAULT_MODEL'))
    // A write with no model given at all leaves the line as it was.
    assert.equal(readSetting(applyProvider(before, ottocloud, { key: 'k' }).text, 'DEFAULT_MODEL'), 'openai:gpt-old')
  })

  test("setup's old names for the default are the server's", () => {
    const src = readFileSync(path.join(REPO_ROOT, 'apps/server/src/infrastructure/llm/supplierSettings.ts'), 'utf8')
    const m = /export const DEFAULT_MODEL_NAMES[^=]*=\s*\{[^}]*legacy:\s*\[([^\]]*)\]/.exec(src)
    assert.ok(m, 'DEFAULT_MODEL_NAMES not found')
    assert.deepEqual(LEGACY_MODEL_SETTINGS, [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]))
  })

  test('a failed read writes the fallback model and no agent line', () => {
    const r = suggestModel({ provider: ottocloud, check: okCheck([...PICK_IDS, FALLBACK_ID]), picks: null })
    const { text } = applyProvider(ENV_EXAMPLE, ottocloud, { key: 'k', model: r.model, agents: r.agents })
    assert.equal(readSetting(text, 'DEFAULT_MODEL'), FALLBACK)
    assert.deepEqual(liveAgentLines(text), [])
  })

  test('a new key replaces every agent line from the old supplier', () => {
    const before = applyProvider(ENV_EXAMPLE, ottocloud, {
      key: 'occ_old',
      model: 'ottocloud:vendor/default',
      agents: Object.fromEntries(ROLES.map((role) => [role, `ottocloud:vendor/${role}`])),
    }).text
    assert.equal(liveAgentLines(before).length, ROLES.length)
    // The person moves to OpenRouter and picks one model.
    const r = suggestModel({ provider: openrouter, check: okCheck(['vendor/picked']) })
    const { text } = applyProvider(before, openrouter, { key: 'k', model: 'openrouter:vendor/picked', agents: r.agents })
    assert.deepEqual(liveAgentLines(text), [])
    assert.equal(readSetting(text, 'DEFAULT_MODEL'), 'openrouter:vendor/picked')
  })

  test('a new key leaves no second copy of an agent line naming the old supplier', () => {
    // The later of two copies is the one that takes effect, so replacing
    // only the first would keep the old supplier.
    const before = [
      'PLANNER_MODEL=openai:gpt-old',
      '# PLANNER_MODEL=',
      'AUDITOR_MODEL=openai:gpt-old',
      'PLANNER_MODEL=openai:gpt-older',
      'AUDITOR_MODEL=openai:gpt-older',
      '',
    ].join('\n')
    const r = suggestModel({ provider: ottocloud, check: okCheck(PICK_IDS), picks: PICKS })
    const { text } = applyProvider(before, ottocloud, { key: 'k', model: r.model, agents: r.agents })
    const planner = liveAgentLines(text).filter((l) => l.startsWith('PLANNER_MODEL='))
    const auditor = liveAgentLines(text).filter((l) => l.startsWith('AUDITOR_MODEL='))
    assert.deepEqual(planner, ['PLANNER_MODEL=ottocloud:vendor/planner'])
    assert.deepEqual(auditor, ['AUDITOR_MODEL=ottocloud:vendor/auditor'])
    assert.doesNotMatch(text, /=openai:/)
  })

  test('a write with no agent models clears the agent lines rather than keeping another supplier\'s', () => {
    const before = 'PLANNER_MODEL=openai:gpt-old\nAUDITOR_MODEL=openai:gpt-old\n'
    const { text } = applyProvider(before, openrouter, { key: 'k', model: 'openrouter:vendor/x' })
    assert.deepEqual(liveAgentLines(text), [])
  })

  test('the wizard sums up the agent models in one line', () => {
    const all = Object.fromEntries(ROLES.map((role) => [role, `ottocloud:${role}`]))
    const some = { ...all, healer: null, auditor: null }
    const none = Object.fromEntries(ROLES.map((role) => [role, null]))
    const line = 'A default model is assigned to each agent. Verify or change any of them under Global Admin > AI Models > Assignments.'
    // The same line whatever the agents got, while a default is usable.
    for (const agents of [all, some, none, {}]) assert.equal(agentModelsLine('ottocloud:d', agents), line)
    // No default the key can use: say so, plainly.
    assert.equal(
      agentModelsLine(null, none),
      "This key can't use any of the suggested models. Before your first run, pick a model for each agent under " +
        'Global Admin > AI Models > Assignments.',
    )
    // No usable default, but every agent has a model of its own: nothing
    // to fix, so the usual line.
    assert.equal(agentModelsLine(null, all), line)
    assert.equal(agentModelsNotice(null, all).warns, false)
    assert.equal(agentModelsNotice(null, some).warns, true)
    assert.equal(
      agentModelsLine(null, some),
      'Some agents have no model this key can use. Before your first run, pick one for each of them under ' +
        'Global Admin > AI Models > Assignments.',
    )
    assert.equal(agentModelsSavedLine(all), 'Saved a model for each agent')
    assert.equal(agentModelsSavedLine(some), 'Saved a model for 7 of 9 agents')
    assert.equal(agentModelsSavedLine({}), undefined)
  })

  test('the final screen tells only an OttoCloud install about suggested models', () => {
    const all = Object.fromEntries(ROLES.map((role) => [role, `ottocloud:${role}`]))
    assert.deepEqual(doneScreenLines({ providerId: 'ottocloud', model: 'ottocloud:d', agents: all }), [
      'A default model is assigned to each agent. Verify or change any of them under Global Admin > AI Models > Assignments.',
    ])
    // A key that can use no model is told so on the last screen.
    assert.match(doneScreenLines({ providerId: 'ottocloud', model: null, agents: {} })[0], /^This key can't use any of the suggested models\./)
    // A kept OttoCloud key saved no model, so nothing is said about one.
    assert.deepEqual(doneScreenLines({ providerId: 'ottocloud' }), [])
    // A failed read gets its own warning line instead of the agents line.
    assert.deepEqual(doneScreenLines({ providerId: 'ottocloud', model: FALLBACK, agents: {}, picksFailed: true }), [])
    assert.equal(
      PICKS_FAILED_LINE,
      "Couldn't get our model suggestions. Before your first run, pick a model for each agent under " +
        'Global Admin > AI Models > Assignments. Press Show recommendations there for our picks.',
    )
    // An install with its own key, with or without suggestions saved, is
    // only told to pick its models, and never about recommendations.
    const only = ['Before your first run, pick a model for each agent under Global Admin > AI Models > Assignments.']
    for (const providerId of ['openai', 'anthropic', 'google', 'openrouter']) {
      assert.deepEqual(doneScreenLines({ providerId, model: `${providerId}:d`, agents: all }), only, providerId)
      assert.deepEqual(doneScreenLines({ providerId }), only, providerId)
    }
  })
})

/** A stand-in for one supplier's HTTP answers, by exact address. */
function routes(map, calls = []) {
  return async (url) => {
    calls.push(url)
    const hit = map[url]
    if (!hit) return { ok: false, status: 404, json: async () => ({}) }
    return { ok: true, status: 200, json: async () => hit }
  }
}

describe('reading a key\'s list the way the server does', () => {
  test('a rate counts only when it is a non-negative number; zero is a real price', () => {
    for (const ok of ['0', '0.000001', '12']) assert.equal(isUsableRate(ok), true, ok)
    for (const bad of ['', ' ', '-1', 'abc', undefined, 3]) assert.equal(isUsableRate(bad), false, String(bad))
  })

  test('OpenRouter: listed means this key\'s own list, priced means a usable public price', async () => {
    const r = await checkKey(openrouter, 'k', {
      fetchImpl: routes({
        'https://openrouter.ai/api/v1/models/user?output_modalities=all': {
          data: [{ id: 'a/allowed' }, { id: 'a/no-price' }],
        },
        'https://openrouter.ai/api/v1/models?output_modalities=all': {
          data: [
            { id: 'a/allowed', pricing: { prompt: '0.000001', completion: '0.000002' } },
            { id: 'a/no-price', pricing: {} },
            { id: 'a/router', pricing: { prompt: '-1', completion: '-1' } },
            { id: 'a/blocked-for-this-key', pricing: { prompt: '0', completion: '0' } },
          ],
        },
      }),
    })
    assert.deepEqual(r.ids, ['a/allowed', 'a/no-price'])
    assert.deepEqual(r.pricedIds, ['a/allowed', 'a/blocked-for-this-key'])
  })

  test('an account that blocks the suggested model never gets it, even though the public catalog lists it', async () => {
    const shippedId = 'vendor/blocked'
    const check = await checkKey(openrouter, 'k', {
      fetchImpl: routes({
        'https://openrouter.ai/api/v1/models/user?output_modalities=all': { data: [{ id: 'other/model' }] },
        'https://openrouter.ai/api/v1/models?output_modalities=all': {
          data: [
            { id: shippedId, pricing: { prompt: '0.000001', completion: '0.000001' } },
            { id: 'other/model', pricing: { prompt: '0.000001', completion: '0.000001' } },
          ],
        },
      }),
    })
    const r = suggestModel({ provider: openrouter, check })
    assert.deepEqual(withoutAgents(r), { needsPick: true, ids: ['other/model'] })
  })

  test('Anthropic: every page is read', async () => {
    const anthropic = numberedProviders().find((p) => p.id === 'anthropic')
    const first = 'https://api.anthropic.com/v1/models?limit=1000'
    const r = await checkKey(anthropic, 'k', {
      fetchImpl: routes({
        [first]: { data: [{ id: 'claude-a' }], has_more: true, last_id: 'claude-a' },
        'https://api.anthropic.com/v1/models?limit=1000&after_id=claude-a': { data: [{ id: 'claude-b' }], has_more: false },
      }),
    })
    assert.equal(r.state, 'ok')
    assert.deepEqual(r.ids, ['claude-a', 'claude-b'])
  })

  test('a list that says there is more but gives no way to read it is not passed off as complete', async () => {
    const anthropic = numberedProviders().find((p) => p.id === 'anthropic')
    const r = await checkKey(anthropic, 'k', {
      fetchImpl: routes({ 'https://api.anthropic.com/v1/models?limit=1000': { data: [{ id: 'claude-a' }], has_more: true } }),
    })
    assert.equal(r.state, 'unreachable')
  })

  test('Google: every page is read, and names lose their models/ prefix', async () => {
    const google = numberedProviders().find((p) => p.id === 'google')
    const first = 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000'
    const r = await checkKey(google, 'k', {
      fetchImpl: routes({
        [first]: { models: [{ name: 'models/gemini-a' }], nextPageToken: 't2' },
        'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&pageToken=t2': { models: [{ name: 'models/gemini-b' }] },
      }),
    })
    assert.deepEqual(r.ids, ['gemini-a', 'gemini-b'])
  })

  test('a list that never ends stops at the page limit and counts as unreachable', async () => {
    const google = numberedProviders().find((p) => p.id === 'google')
    const endless = async () => ({ ok: true, status: 200, json: async () => ({ models: [{ name: 'models/x' }], nextPageToken: 'more' }) })
    const r = await checkKey(google, 'k', { fetchImpl: endless })
    assert.equal(r.state, 'unreachable')
  })

  test('OttoCloud: its own listing supplies the prices', async () => {
    const ottocloud = numberedProviders().find((p) => p.id === 'ottocloud')
    const r = await checkKey(ottocloud, 'k', {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            { id: 'openai/gpt-5-6-luna', pricing: { prompt: '0.0000002', completion: '0.0000012' } },
            { id: 'vendor/unpriced' },
          ],
        }),
      }),
    })
    assert.deepEqual(r.pricedIds, ['openai/gpt-5-6-luna'])
  })
})

describe('an OttoCloud account whose email nobody confirmed', () => {
  const ottocloud = numberedProviders().find((p) => p.id === 'ottocloud')
  const modelsUrl = () => `${gatewayRoot()}/v1/models`
  const spendingUrl = () => `${gatewayRoot()}/v1/account/spending`
  const listing = { data: [{ id: 'openai/gpt-5-6-luna', pricing: { prompt: '0', completion: '0' } }] }

  test('a key that lists models is marked unconfirmed when the spending check says so', async () => {
    const calls = []
    const r = await checkKey(ottocloud, 'k', {
      fetchImpl: routes({
        [modelsUrl()]: listing,
        [spendingUrl()]: { maySpend: false, balanceCents: 0, reason: 'unverified' },
      }, calls),
    })
    assert.equal(r.state, 'ok')
    assert.equal(r.unverified, true)
    assert.deepEqual(calls, [modelsUrl(), spendingUrl()])
  })

  test('a confirmed account, or one refused for another reason, is not', async () => {
    for (const answer of [{ maySpend: true, balanceCents: 500 }, { maySpend: false, balanceCents: 0, reason: 'no_balance' }]) {
      const r = await checkKey(ottocloud, 'k', { fetchImpl: routes({ [modelsUrl()]: listing, [spendingUrl()]: answer }) })
      assert.equal(r.state, 'ok')
      assert.equal(r.unverified, undefined, JSON.stringify(answer))
    }
  })

  test('another supplier gets no spending check', async () => {
    const openai = numberedProviders().find((p) => p.id === 'openai')
    const calls = []
    await checkKey(openai, 'k', { fetchImpl: routes({ 'https://api.openai.com/v1/models': { data: [{ id: 'gpt-x' }] } }, calls) })
    assert.deepEqual(calls, ['https://api.openai.com/v1/models'])
  })

  test('the spending check says nothing on an error, a refusal or an unreadable answer', async () => {
    const answers = [
      async () => { throw new Error('fetch failed') },
      async () => ({ ok: false, status: 401, json: async () => ({}) }),
      async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <') } }),
      async () => ({ ok: true, status: 200, json: async () => ({ reason: 'unverified' }) }),
    ]
    for (const fetchImpl of answers) assert.equal(await checkSpending('k', { fetchImpl }), undefined)
  })

  test('the spending check gives up on an answer that stalls while being read', async () => {
    const stalled = async () => ({ ok: true, status: 200, json: () => new Promise(() => {}) })
    const started = Date.now()
    assert.equal(await checkSpending('k', { fetchImpl: stalled, timeoutMs: 50 }), undefined)
    assert.ok(Date.now() - started < 2_000)
  })
})
