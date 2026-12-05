/**
 * AppSettings schema + resolver.
 *
 * Two contracts pinned here:
 *   1. Schema shape — singleton sentinel `_id` defaults to 'app', the
 *      model is exported, timestamps are on. Cheap pure-Mongoose tests
 *      that don't need a live Mongo connection; mirrors the
 *      `testRunCostCents.test.ts` pattern.
 *   2. `getAppSetting` cascade — doc value wins, env var wins when no
 *      doc value, fallback wins when neither. The Mongoose model's
 *      `findOneAndUpdate` is stubbed via `vi.spyOn` on the model
 *      object (which is a regular JS object, not an ESM namespace —
 *      so `spyOn` works fine, unlike the ESM-namespace trap the memory
 *      log calls out). Keeps the suite unit-shaped without a Mongo
 *      connection.
 *
 * The lazy-creation contract (first call upserts, second call returns
 * the same row without duplicates) is intrinsic to Mongo's
 * `findOneAndUpdate({ upsert: true })` semantics — we pin the primitive
 * that gives the singleton its invariant by asserting `getAppSettings`
 * calls `findOneAndUpdate` filtered on the sentinel id with `upsert:
 * true`, and that two sequential calls both return the live document
 * (no parallel insert path).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

import {
  AppSettings,
  APP_SETTINGS_SINGLETON_ID,
  DEFAULT_TRACE_RETENTION_DAYS,
  getAppSettings,
  getAppSetting,
  resolveAgentModelDefault,
  resolveAgentTemperatureDefault,
  resolveTraceRetentionDays,
  resolveInputClassesCap,
  resolveDedupJudgeEnabled,
  INPUT_CLASSES_CAP_MAX,
  _setCachedAppSettingsForTests,
  type IAppSettings,
} from '@server/db/models/AppSettings.js'
import { DEFAULT_MAX_INPUT_CLASSES_PER_FIELD } from '@server/db/models/plannedDataField.js'

describe('AppSettings — schema', () => {
  it('exports the Mongoose model', () => {
    expect(AppSettings).toBeDefined()
    expect(AppSettings.modelName).toBe('AppSettings')
  })

  it('declares the singleton _id with the sentinel default', () => {
    const path = AppSettings.schema.path('_id')
    expect(path).toBeDefined()
    expect(path.instance).toBe('String')
    // Sentinel must be the hardcoded singleton id — any drift means
    // a second row could materialize with a different _id and silently
    // break the "one app config" invariant.
    expect(APP_SETTINGS_SINGLETON_ID).toBe('app')
    // Mongoose keeps the declared default in the path's options; reading
    // it back proves the schema declaration matches the exported
    // constant. (Its types no longer list the older `defaultValue`.)
    expect(path.options.default).toBe(APP_SETTINGS_SINGLETON_ID)
  })

  it('enables Mongoose timestamps', () => {
    expect(AppSettings.schema.path('createdAt')).toBeDefined()
    expect(AppSettings.schema.path('updatedAt')).toBeDefined()
  })

  it('defaults a new document\'s _id to the sentinel when omitted', () => {
    const doc = new AppSettings({})
    expect(doc._id).toBe(APP_SETTINGS_SINGLETON_ID)
  })

  it('accepts the temperature field on per-agent overrides and surfaces it on the doc', () => {
    // The schema-widening adds `temperature` to AgentModelOverride and
    // exposes `analyzer` + `scanner` keys at the agentModels level. A
    // schema-only test pins that both extensions reach the persisted
    // doc shape — without this, a future revert of the Schema or the
    // interface would silently drop these fields.
    const doc = new AppSettings({
      agentModels: {
        planner: { provider: 'openai', model: 'gpt-5.4-mini', temperature: 0.3 },
        analyzer: { provider: 'google', model: 'gemini-2.0-flash' },
        scanner: { temperature: 0 },
      },
    })
    expect(doc.agentModels?.planner?.temperature).toBe(0.3)
    expect(doc.agentModels?.analyzer?.model).toBe('gemini-2.0-flash')
    expect(doc.agentModels?.scanner?.temperature).toBe(0)
  })
})

describe('resolveAgentModelDefault — analyzer + scanner widening', () => {
  beforeEach(() => {
    _setCachedAppSettingsForTests(null)
  })
  afterEach(() => {
    _setCachedAppSettingsForTests(null)
  })

  it('reads analyzer model from the cache', () => {
    _setCachedAppSettingsForTests({
      agentModels: { analyzer: { provider: 'openai', model: 'gpt-4o-mini' } },
    })
    expect(resolveAgentModelDefault('analyzer')).toEqual({
      spec: 'openai:gpt-4o-mini',
      source: 'doc',
    })
  })

  it('reads scanner model from the cache', () => {
    _setCachedAppSettingsForTests({
      agentModels: { scanner: { model: 'gpt-5.4-mini' } },
    })
    expect(resolveAgentModelDefault('scanner')).toEqual({
      spec: 'gpt-5.4-mini',
      source: 'doc',
    })
  })

  it('returns unset when an admin agent has no doc override', () => {
    _setCachedAppSettingsForTests({ agentModels: {} })
    expect(resolveAgentModelDefault('analyzer')).toEqual({ spec: null, source: 'unset' })
    expect(resolveAgentModelDefault('scanner')).toEqual({ spec: null, source: 'unset' })
  })
})

describe('resolveAgentTemperatureDefault — doc-tier read', () => {
  beforeEach(() => {
    _setCachedAppSettingsForTests(null)
  })
  afterEach(() => {
    _setCachedAppSettingsForTests(null)
  })

  it('reads a valid temperature from the cache as doc-source', () => {
    _setCachedAppSettingsForTests({
      agentModels: { planner: { temperature: 0.4 } },
    })
    expect(resolveAgentTemperatureDefault('planner')).toEqual({ value: 0.4, source: 'doc' })
  })

  it('treats temperature = 0 as a valid value (explicit zero, not falsy-coerced)', () => {
    // Scanner's structural use-case wants temperature = 0; the resolver
    // must surface it, not collapse it to "unset".
    _setCachedAppSettingsForTests({
      agentModels: { scanner: { temperature: 0 } },
    })
    expect(resolveAgentTemperatureDefault('scanner')).toEqual({ value: 0, source: 'doc' })
  })

  it('treats temperature = 2 as the upper boundary (still valid)', () => {
    _setCachedAppSettingsForTests({
      agentModels: { planner: { temperature: 2 } },
    })
    expect(resolveAgentTemperatureDefault('planner')).toEqual({ value: 2, source: 'doc' })
  })

  it('returns unset when temperature is missing', () => {
    _setCachedAppSettingsForTests({
      agentModels: { planner: { provider: 'openai', model: 'gpt-4o' } },
    })
    expect(resolveAgentTemperatureDefault('planner')).toEqual({ value: null, source: 'unset' })
  })

  it('defensively rejects out-of-range doc values (treats as unset)', () => {
    // The PUT validator should already block these, but a manual
    // mongosh write could create them. Resolver falls through rather
    // than propagating a poisoned value.
    _setCachedAppSettingsForTests({
      agentModels: { planner: { temperature: -0.5 } },
    })
    expect(resolveAgentTemperatureDefault('planner')).toEqual({ value: null, source: 'unset' })

    _setCachedAppSettingsForTests({
      agentModels: { planner: { temperature: 2.5 } },
    })
    expect(resolveAgentTemperatureDefault('planner')).toEqual({ value: null, source: 'unset' })

    _setCachedAppSettingsForTests({
      agentModels: { planner: { temperature: Number.NaN } },
    })
    expect(resolveAgentTemperatureDefault('planner')).toEqual({ value: null, source: 'unset' })
  })
})

describe('resolveTraceRetentionDays — doc > env > default', () => {
  const ENV_NAME = 'TRACE_RETENTION_DAYS'
  beforeEach(() => {
    _setCachedAppSettingsForTests(null)
    delete process.env[ENV_NAME]
  })
  afterEach(() => {
    _setCachedAppSettingsForTests(null)
    delete process.env[ENV_NAME]
  })

  it('reads a valid pinned doc value', () => {
    _setCachedAppSettingsForTests({ runArtifacts: { traceRetentionDays: 30 } })
    expect(resolveTraceRetentionDays()).toBe(30)
  })

  it('falls through to the env var when the doc is unset', () => {
    process.env[ENV_NAME] = '45'
    expect(resolveTraceRetentionDays()).toBe(45)
  })

  it('returns the built-in default when neither doc nor env is set', () => {
    expect(resolveTraceRetentionDays()).toBe(DEFAULT_TRACE_RETENTION_DAYS)
  })

  it('defensively rejects an out-of-range doc value (falls through)', () => {
    // A manual mongosh write could poison the doc; the PUT validator
    // can't catch that. Resolver falls back rather than propagating it.
    _setCachedAppSettingsForTests({ runArtifacts: { traceRetentionDays: 0 } })
    expect(resolveTraceRetentionDays()).toBe(DEFAULT_TRACE_RETENTION_DAYS)
    _setCachedAppSettingsForTests({ runArtifacts: { traceRetentionDays: 99999 } })
    expect(resolveTraceRetentionDays()).toBe(DEFAULT_TRACE_RETENTION_DAYS)
    _setCachedAppSettingsForTests({ runArtifacts: { traceRetentionDays: 12.5 } })
    expect(resolveTraceRetentionDays()).toBe(DEFAULT_TRACE_RETENTION_DAYS)
  })

  it('ignores a malformed env value', () => {
    process.env[ENV_NAME] = 'not-a-number'
    expect(resolveTraceRetentionDays()).toBe(DEFAULT_TRACE_RETENTION_DAYS)
  })
})

describe('getAppSettings — lazy upsert keyed on singleton id', () => {
  let findOneAndUpdateSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    // Spy on the model's static method. `AppSettings` is a Mongoose
    // model object (regular JS object), so `spyOn` works — this is
    // NOT the ESM-namespace trap that breaks `spyOn` on module
    // exports themselves.
    findOneAndUpdateSpy = vi.spyOn(AppSettings, 'findOneAndUpdate')
      .mockResolvedValue({
        _id: APP_SETTINGS_SINGLETON_ID,
      } as unknown as Awaited<ReturnType<typeof AppSettings.findOneAndUpdate>>)
  })

  afterEach(() => {
    findOneAndUpdateSpy.mockRestore()
  })

  it('calls findOneAndUpdate filtered by the sentinel id with upsert: true', async () => {
    await getAppSettings()
    expect(findOneAndUpdateSpy).toHaveBeenCalledTimes(1)
    const [filter, update, options] = findOneAndUpdateSpy.mock.calls[0]! as [
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
    ]
    expect(filter).toEqual({ _id: APP_SETTINGS_SINGLETON_ID })
    expect(update).toEqual({ $setOnInsert: { _id: APP_SETTINGS_SINGLETON_ID } })
    // upsert + returnDocument: 'after' are what makes the helper "lazy-create and
    // return the live document" — concurrent first-time readers both
    // observe the same row instead of racing into a duplicate-key
    // error.
    expect(options).toMatchObject({ upsert: true, returnDocument: 'after' })
  })

  it('returns the singleton row each call (no duplicate creation paths)', async () => {
    const first = await getAppSettings()
    const second = await getAppSettings()
    expect(first._id).toBe(APP_SETTINGS_SINGLETON_ID)
    expect(second._id).toBe(APP_SETTINGS_SINGLETON_ID)
    // The mock returns the sentinel-id row every time; the real Mongo
    // upsert gives the same guarantee via the unique-key serialization
    // on `_id`. Both calls went through the same upsert primitive.
    expect(findOneAndUpdateSpy).toHaveBeenCalledTimes(2)
  })
})

describe('getAppSetting — cascade (doc > env > fallback)', () => {
  const ENV_NAME = 'APP_SETTINGS_TEST_KEY'
  // Use a stub key. The schema body is empty in Wave 1 (Wave 3 fills
  // it in), so we cast to a string key the resolver treats as a
  // dynamic doc-prop read. The cascade contract is what's being
  // tested, not the type-narrowing — which becomes meaningful once
  // Wave 3 adds real fields to `IAppSettings`.
  const KEY = 'placeholderConfig' as keyof IAppSettings
  let findOneAndUpdateSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    delete process.env[ENV_NAME]
    findOneAndUpdateSpy = vi.spyOn(AppSettings, 'findOneAndUpdate')
  })

  afterEach(() => {
    delete process.env[ENV_NAME]
    findOneAndUpdateSpy.mockRestore()
  })

  /** Set the doc return value for this test. */
  function mockDoc(docValue: unknown) {
    findOneAndUpdateSpy.mockResolvedValue({
      _id: APP_SETTINGS_SINGLETON_ID,
      [KEY as string]: docValue,
    } as unknown as Awaited<ReturnType<typeof AppSettings.findOneAndUpdate>>)
  }

  it('returns the doc value when set, ignoring env and fallback', async () => {
    process.env[ENV_NAME] = 'from-env'
    mockDoc('from-doc')
    const v = await getAppSetting<string>(KEY, ENV_NAME, 'from-fallback')
    expect(v).toBe('from-doc')
  })

  it('falls through to env when doc value is absent', async () => {
    process.env[ENV_NAME] = 'from-env'
    mockDoc(undefined)
    const v = await getAppSetting<string>(KEY, ENV_NAME, 'from-fallback')
    expect(v).toBe('from-env')
  })

  it('falls through to fallback when neither doc nor env is set', async () => {
    mockDoc(undefined)
    const v = await getAppSetting<string>(KEY, ENV_NAME, 'from-fallback')
    expect(v).toBe('from-fallback')
  })

  it('treats null doc value the same as undefined (falls through)', async () => {
    process.env[ENV_NAME] = 'from-env'
    mockDoc(null)
    const v = await getAppSetting<string>(KEY, ENV_NAME, 'from-fallback')
    expect(v).toBe('from-env')
  })

  it('treats empty-string env value as unset (falls through to fallback)', async () => {
    // Same trap shape called out in vitest.setup.ts: a stray
    // `${VAR:-}` interpolation in docker-compose produces an empty
    // string the resolver must not propagate.
    process.env[ENV_NAME] = ''
    mockDoc(undefined)
    const v = await getAppSetting<string>(KEY, ENV_NAME, 'from-fallback')
    expect(v).toBe('from-fallback')
  })

  it('applies the parseEnv callback when supplied (env-string → typed value)', async () => {
    process.env[ENV_NAME] = '42'
    mockDoc(undefined)
    const v = await getAppSetting<number>(KEY, ENV_NAME, 0, (raw) => {
      const n = Number(raw)
      return Number.isFinite(n) ? n : null
    })
    expect(v).toBe(42)
  })

  it('falls through when parseEnv returns null (malformed env)', async () => {
    process.env[ENV_NAME] = 'not-a-number'
    mockDoc(undefined)
    const v = await getAppSetting<number>(KEY, ENV_NAME, 99, (raw) => {
      const n = Number(raw)
      return Number.isFinite(n) ? n : null
    })
    expect(v).toBe(99)
  })

  it('skips the env tier entirely when envName is null', async () => {
    process.env[ENV_NAME] = 'should-be-ignored'
    mockDoc(undefined)
    const v = await getAppSetting<string>(KEY, null, 'from-fallback')
    expect(v).toBe('from-fallback')
  })
})

describe('resolveDedupJudgeEnabled — default ON, doc opt-out', () => {
  beforeEach(() => _setCachedAppSettingsForTests(null))
  afterEach(() => _setCachedAppSettingsForTests(null))

  it('defaults ON when unset (no cache)', () => {
    expect(resolveDedupJudgeEnabled()).toBe(true)
  })

  it('defaults ON when the doc has no judgeEnabled field', () => {
    _setCachedAppSettingsForTests({ testSimilarity: { duplicateThreshold: 0.9 } })
    expect(resolveDedupJudgeEnabled()).toBe(true)
  })

  it('honors an explicit false (the byte-for-byte revert)', () => {
    _setCachedAppSettingsForTests({ testSimilarity: { judgeEnabled: false } })
    expect(resolveDedupJudgeEnabled()).toBe(false)
  })

  it('treats a null (stale data / manual write) as unset → ON, not disabled', () => {
    _setCachedAppSettingsForTests({ testSimilarity: { judgeEnabled: null as unknown as boolean } })
    expect(resolveDedupJudgeEnabled()).toBe(true)
  })

  it('honors an explicit true', () => {
    _setCachedAppSettingsForTests({ testSimilarity: { judgeEnabled: true } })
    expect(resolveDedupJudgeEnabled()).toBe(true)
  })
})

describe('resolveInputClassesCap — doc > env > default', () => {
  const ENV_NAME = 'MAX_INPUT_CLASSES_PER_FIELD'
  beforeEach(() => {
    _setCachedAppSettingsForTests(null)
    delete process.env[ENV_NAME]
  })
  afterEach(() => {
    _setCachedAppSettingsForTests(null)
    delete process.env[ENV_NAME]
  })

  it('prefers the AppSettings doc value', () => {
    _setCachedAppSettingsForTests({ inputVariations: { maxClassesPerField: 8 } })
    expect(resolveInputClassesCap()).toEqual({ value: 8, source: 'doc' })
  })

  it('falls through to the env var when the doc is unset', () => {
    process.env[ENV_NAME] = '4'
    expect(resolveInputClassesCap()).toEqual({ value: 4, source: 'env' })
  })

  it('falls through to the built-in default when neither is set', () => {
    expect(resolveInputClassesCap()).toEqual({
      value: DEFAULT_MAX_INPUT_CLASSES_PER_FIELD,
      source: 'builtIn',
    })
  })

  it('treats an out-of-range or non-integer doc value as unset (defense in depth)', () => {
    _setCachedAppSettingsForTests({ inputVariations: { maxClassesPerField: 0 } })
    expect(resolveInputClassesCap().source).toBe('builtIn')
    _setCachedAppSettingsForTests({ inputVariations: { maxClassesPerField: INPUT_CLASSES_CAP_MAX + 1 } })
    expect(resolveInputClassesCap().source).toBe('builtIn')
    _setCachedAppSettingsForTests({ inputVariations: { maxClassesPerField: 3.5 } })
    expect(resolveInputClassesCap().source).toBe('builtIn')
  })
})
