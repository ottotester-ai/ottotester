/**
 * Settings that name a supplier only in a suffix.
 *
 * Three things are worth pinning here.
 *
 * **The names are derived.** If they were listed, adding a supplier would
 * mean editing this module, which is the thing the slice removes.
 *
 * **The old names keep working, and say so once.** That is the whole
 * compatibility promise: nothing stops booting over a rename, and nobody
 * has to find out from a stack trace.
 *
 * **The base-URL rules survive.** One SDK reads its own base-URL variable
 * and its internal fallback never fires on an empty string, so that
 * supplier needs an explicit default while the other three must be passed
 * nothing at all. A helper that returned a bare string for all four would
 * turn an unset-but-propagated `""` into relative URLs and a fetch that
 * throws. This is the regression the test exists for.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import {
  apiKeyNames,
  baseUrlNames,
  apiKeyFor,
  keySettingName,
  baseUrlFor,
  configuredSuppliers,
  readSetting,
  warnOnLegacySettings,
  __resetSettingWarnings,
  DEFAULT_MODEL_NAMES,
} from '../supplierSettings.js'
import { knownSuppliers, OPENAI_DEFAULT_BASE_URL } from '../modelClients.js'
import { ACCOUNT_KEY_SETTING } from '@server/infrastructure/accounts/index.js'

const saved = { ...process.env }

/** Clear every name this module can read, current and superseded, so each
 * case states its own world rather than inheriting the developer's shell. */
beforeEach(() => {
  __resetSettingWarnings()
  for (const supplier of knownSuppliers()) {
    for (const names of [apiKeyNames(supplier), baseUrlNames(supplier)]) {
      delete process.env[names.canonical]
      for (const old of names.legacy) delete process.env[old]
    }
  }
  delete process.env[DEFAULT_MODEL_NAMES.canonical]
  for (const old of DEFAULT_MODEL_NAMES.legacy) delete process.env[old]
  // Old account settings, cleared so a stray one cannot mask a bug.
  delete process.env.ACCOUNT_ID
  delete process.env.ACCOUNT_CREDENTIAL
  delete process.env.ACCOUNT_SCOPE
})

afterAll(() => {
  process.env = { ...saved }
})

describe('deriving a setting name', () => {
  it('builds the key name from the supplier id', () => {
    expect(apiKeyNames('openai').canonical).toBe('MODEL_API_KEY_OPENAI')
    expect(apiKeyNames('anthropic').canonical).toBe('MODEL_API_KEY_ANTHROPIC')
    expect(baseUrlNames('openrouter').canonical).toBe('MODEL_BASE_URL_OPENROUTER')
  })

  it('gives every supplier in the table both settings', () => {
    // The property that makes adding a supplier free. If a name were
    // listed rather than derived, a new id would come back with an
    // undefined name here.
    for (const supplier of knownSuppliers()) {
      expect(apiKeyNames(supplier).canonical).toContain(supplier.toUpperCase())
      expect(baseUrlNames(supplier).canonical).toContain(supplier.toUpperCase())
    }
  })

  it('has no supplier name in the generic part', () => {
    for (const supplier of knownSuppliers()) {
      const prefix = apiKeyNames(supplier).canonical.replace(supplier.toUpperCase(), '')
      expect(prefix).toBe('MODEL_API_KEY_')
    }
  })
})

describe('reading a setting', () => {
  it('prefers the current name', () => {
    process.env.MODEL_API_KEY_OPENAI = 'new'
    process.env.OPENAI_API_KEY = 'old'

    expect(apiKeyFor('openai')).toBe('new')
  })

  it('falls back to a superseded name so a rename never stops a deployment', () => {
    process.env.OPENAI_API_KEY = 'old'

    expect(apiKeyFor('openai')).toBe('old')
  })

  it('treats whitespace as absence, on either name', () => {
    // A compose file propagating an unset variable lands it as `""`, and
    // treating that as a real key routes to a supplier that cannot
    // authenticate.
    process.env.MODEL_API_KEY_ANTHROPIC = '   '
    process.env.ANTHROPIC_API_KEY = 'real'

    expect(apiKeyFor('anthropic')).toBe('real')
  })

  it('returns undefined when neither name is set', () => {
    expect(apiKeyFor('google')).toBeUndefined()
  })
})

describe('the deprecation notice', () => {
  const warns: string[] = []
  const spy = vi.spyOn(console, 'warn').mockImplementation((m: string) => { warns.push(m) })

  beforeEach(() => { warns.length = 0; spy.mockClear() })

  it('names the replacement, not just the problem', () => {
    process.env.OPENAI_API_KEY = 'old'
    apiKeyFor('openai')

    expect(warns[0]).toContain('OPENAI_API_KEY')
    expect(warns[0]).toContain('MODEL_API_KEY_OPENAI')
  })

  it('fires once however many times the setting is read', () => {
    process.env.OPENAI_API_KEY = 'old'
    apiKeyFor('openai')
    apiKeyFor('openai')
    apiKeyFor('openai')

    expect(warns).toHaveLength(1)
  })

  it('stays quiet for a setting already on its new name', () => {
    process.env.MODEL_API_KEY_OPENAI = 'new'
    apiKeyFor('openai')

    expect(warns).toHaveLength(0)
  })

  it('is shared between readers of the same setting', () => {
    // Six modules each once grew their own latch for this, so the
    // same rename could be announced six times.
    process.env.OPENAI_MODEL = 'gpt-4o'
    readSetting(DEFAULT_MODEL_NAMES)
    readSetting(DEFAULT_MODEL_NAMES)

    expect(warns).toHaveLength(1)
  })

  it('counts each superseded setting separately at boot', () => {
    process.env.OPENAI_API_KEY = 'old'
    process.env.ANTHROPIC_BASE_URL = 'https://proxy/v1'

    expect(warnOnLegacySettings()).toBe(2)
    expect(warns).toHaveLength(2)
  })

  it('counts what is configured, not how many warnings it just fired', () => {
    // The boot gate reads the default model and the default supplier's key
    // before the sweep runs, so those latches are already tripped by the
    // time it is called. Counting fired warnings reported zero for exactly
    // the settings boot had already looked at, which is most of them.
    process.env.OPENAI_MODEL = 'gpt-4o'
    process.env.OPENAI_API_KEY = 'old'
    readSetting(DEFAULT_MODEL_NAMES)
    apiKeyFor('openai')
    expect(warns).toHaveLength(2)

    expect(warnOnLegacySettings()).toBe(2)
    // And it does not say it all again.
    expect(warns).toHaveLength(2)
  })

  it('finds nothing to say when everything is on a current name', () => {
    process.env.MODEL_API_KEY_OPENAI = 'new'

    expect(warnOnLegacySettings()).toBe(0)
  })
})

describe('resolving a base URL', () => {
  it('gives the one SDK that reads its own variable an explicit default', () => {
    // Its internal `?? default` never fires on an empty string, so an
    // unset-but-propagated `""` produced relative URLs and a fetch that
    // threw. Passing a non-empty value explicitly is the fix.
    expect(baseUrlFor('openai')).toBe(OPENAI_DEFAULT_BASE_URL)
  })

  it('gives the others nothing, so their packages use their own defaults', () => {
    expect(baseUrlFor('anthropic')).toBeUndefined()
    expect(baseUrlFor('google')).toBeUndefined()
    expect(baseUrlFor('openrouter')).toBeUndefined()
  })

  it('passes a configured address through for any supplier', () => {
    process.env.MODEL_BASE_URL_GOOGLE = 'https://proxy/v1'

    expect(baseUrlFor('google')).toBe('https://proxy/v1')
  })

  it('still falls back to the default when the configured one is blank', () => {
    process.env.MODEL_BASE_URL_OPENAI = '  '

    expect(baseUrlFor('openai')).toBe(OPENAI_DEFAULT_BASE_URL)
  })
})

describe('OttoCloud', () => {
  // Its key is named like every other supplier's. It has no default
  // address, so an unset one fails loudly rather than letting the
  // OpenAI-compatible client carry the key to OpenAI's host.
  it('reads its key from MODEL_API_KEY_OTTOCLOUD, like any supplier', () => {
    process.env.MODEL_API_KEY_OTTOCLOUD = 'occ_secret'

    expect(apiKeyFor('ottocloud')).toBe('occ_secret')
    expect(keySettingName('ottocloud')).toBe('MODEL_API_KEY_OTTOCLOUD')
  })

  it('no longer reads ACCOUNT_CREDENTIAL', () => {
    process.env.ACCOUNT_CREDENTIAL = 'occ_old_place'

    expect(apiKeyFor('ottocloud')).toBeUndefined()
  })

  it('uses the same setting for the spending check', () => {
    expect(ACCOUNT_KEY_SETTING).toBe(apiKeyNames('ottocloud').canonical)
  })

  it('has no default address — unset means not configured', () => {
    expect(baseUrlFor('ottocloud')).toBeUndefined()
  })

  it('uses MODEL_BASE_URL_OTTOCLOUD when set', () => {
    process.env.MODEL_BASE_URL_OTTOCLOUD = 'https://gw.example/v1'

    expect(baseUrlFor('ottocloud')).toBe('https://gw.example/v1')
  })
})

describe('which suppliers are set up', () => {
  it('lists a supplier with a key and leaves out one without', () => {
    process.env.MODEL_API_KEY_OPENAI = 'sk-test'

    expect(configuredSuppliers()).toEqual(['openai'])
  })

  it('counts a legacy key name as set up', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test'

    expect(configuredSuppliers()).toContain('anthropic')
  })

  it('adds OttoCloud to the others once its key and address are both set', () => {
    process.env.MODEL_API_KEY_OPENAI = 'sk-test'
    process.env.MODEL_API_KEY_OTTOCLOUD = 'occ_secret'
    expect(configuredSuppliers()).toEqual(['openai'])

    process.env.MODEL_BASE_URL_OTTOCLOUD = 'https://gw.example/v1'
    expect(configuredSuppliers()).toEqual(['openai', 'ottocloud'])
  })

  it('counts OttoCloud by its address alone when each organization holds its own account', () => {
    process.env.ACCOUNT_SCOPE = 'organization'
    process.env.MODEL_BASE_URL_OTTOCLOUD = 'https://gw.example/v1'

    expect(configuredSuppliers()).toEqual(['ottocloud'])
  })
})
