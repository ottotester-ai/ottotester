/**
 * Pure-unit tests for the planner RAG-augmentation config
 * resolvers.
 *
 * The cascade contract — `AppSettings doc > env > built-in
 * default` — is what makes admin tunability work without a server
 * restart. Pinning each tier's precedence per knob so a future
 * resolver refactor can't quietly drop a layer (e.g. forget the
 * env-tier fallback).
 *
 * The hint precedent (`fetchHints.test.ts`) inspired the
 * env-save/restore pattern + the cache-pin test seam
 * (`_setCachedAppSettingsForTests`). Hermetic — a developer with
 * any of these env vars set in their shell won't have the value
 * wiped by this suite.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  resolvePlannerRagAugmentationEnabled,
  resolvePlannerRagSimilarityThreshold,
  resolvePlannerRagHardKCap,
  resolvePlannerRagBackgroundTotalCapChars,
  PLANNER_RAG_DEFAULTS,
} from '../plannerRagConfig.js'
import { _setCachedAppSettingsForTests } from '@server/db/models/AppSettings.js'

const ENV_KEYS = [
  'PLANNER_RAG_AUGMENTATION_ENABLED',
  'PLANNER_RAG_SIMILARITY_THRESHOLD',
  'PLANNER_RAG_HARD_K_CAP',
  'PLANNER_RAG_BACKGROUND_TOTAL_CAP_CHARS',
] as const

const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
  _setCachedAppSettingsForTests(null)
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  _setCachedAppSettingsForTests(null)
})

describe('resolvePlannerRagAugmentationEnabled', () => {
  it('returns the default (true) when nothing is set', () => {
    expect(resolvePlannerRagAugmentationEnabled()).toBe(PLANNER_RAG_DEFAULTS.augmentationEnabled)
    expect(resolvePlannerRagAugmentationEnabled()).toBe(true)
  })

  it('honors the AppSettings doc tier over env', () => {
    process.env.PLANNER_RAG_AUGMENTATION_ENABLED = 'true'
    _setCachedAppSettingsForTests({ plannerRag: { augmentationEnabled: false } })
    expect(resolvePlannerRagAugmentationEnabled()).toBe(false)
  })

  it('honors the env tier when AppSettings tier is unset', () => {
    process.env.PLANNER_RAG_AUGMENTATION_ENABLED = 'false'
    expect(resolvePlannerRagAugmentationEnabled()).toBe(false)
  })

  it('accepts multiple truthy spellings', () => {
    for (const v of ['1', 'true', 'yes', 'on', 'TRUE', 'Yes', 'ON']) {
      process.env.PLANNER_RAG_AUGMENTATION_ENABLED = v
      expect(resolvePlannerRagAugmentationEnabled()).toBe(true)
    }
  })

  it('accepts multiple falsy spellings', () => {
    for (const v of ['0', 'false', 'no', 'off', 'FALSE', 'No', 'OFF']) {
      process.env.PLANNER_RAG_AUGMENTATION_ENABLED = v
      expect(resolvePlannerRagAugmentationEnabled()).toBe(false)
    }
  })

  it('falls back to default on unrecognized spelling', () => {
    process.env.PLANNER_RAG_AUGMENTATION_ENABLED = 'maybe'
    expect(resolvePlannerRagAugmentationEnabled()).toBe(true)
  })
})

describe('resolvePlannerRagSimilarityThreshold', () => {
  it('returns the default 0.55 when nothing is set', () => {
    expect(resolvePlannerRagSimilarityThreshold()).toBe(PLANNER_RAG_DEFAULTS.similarityThreshold)
    expect(resolvePlannerRagSimilarityThreshold()).toBe(0.55)
  })

  it('honors AppSettings over env', () => {
    process.env.PLANNER_RAG_SIMILARITY_THRESHOLD = '0.7'
    _setCachedAppSettingsForTests({ plannerRag: { similarityThreshold: 0.4 } })
    expect(resolvePlannerRagSimilarityThreshold()).toBe(0.4)
  })

  it('honors env when AppSettings is unset', () => {
    process.env.PLANNER_RAG_SIMILARITY_THRESHOLD = '0.7'
    expect(resolvePlannerRagSimilarityThreshold()).toBe(0.7)
  })

  it('falls back to default on out-of-range AppSettings value', () => {
    _setCachedAppSettingsForTests({ plannerRag: { similarityThreshold: 1.5 } })
    expect(resolvePlannerRagSimilarityThreshold()).toBe(0.55)
  })

  it('falls back to default on out-of-range env value', () => {
    process.env.PLANNER_RAG_SIMILARITY_THRESHOLD = '-0.1'
    expect(resolvePlannerRagSimilarityThreshold()).toBe(0.55)
  })

  it('falls back to default on non-numeric env value', () => {
    process.env.PLANNER_RAG_SIMILARITY_THRESHOLD = 'not-a-number'
    expect(resolvePlannerRagSimilarityThreshold()).toBe(0.55)
  })
})

describe('resolvePlannerRagHardKCap', () => {
  it('returns the default 15 when nothing is set', () => {
    expect(resolvePlannerRagHardKCap()).toBe(15)
  })

  it('honors AppSettings over env', () => {
    process.env.PLANNER_RAG_HARD_K_CAP = '20'
    _setCachedAppSettingsForTests({ plannerRag: { hardKCap: 5 } })
    expect(resolvePlannerRagHardKCap()).toBe(5)
  })

  it('falls back to default on non-positive AppSettings value', () => {
    _setCachedAppSettingsForTests({ plannerRag: { hardKCap: 0 } })
    expect(resolvePlannerRagHardKCap()).toBe(15)
  })

  it('falls back to default on non-integer env value (strict parsing)', () => {
    // The resolver once used parseInt, which silently
    // coerced '3.5' to 3. parseStrictPositiveInt rejects any
    // fractional part — a typo falls through to the default
    // rather than producing a coerced value the operator never
    // asked for.
    process.env.PLANNER_RAG_HARD_K_CAP = '3.5'
    expect(resolvePlannerRagHardKCap()).toBe(15)
  })

  it('falls back to default on env value with trailing garbage', () => {
    // parseInt('10abc') = 10; strict parse rejects.
    process.env.PLANNER_RAG_HARD_K_CAP = '10abc'
    expect(resolvePlannerRagHardKCap()).toBe(15)
  })

  it('falls back to default on negative env value', () => {
    process.env.PLANNER_RAG_HARD_K_CAP = '-1'
    expect(resolvePlannerRagHardKCap()).toBe(15)
  })
})

describe('resolvePlannerRagBackgroundTotalCapChars', () => {
  it('returns the default 5000 when nothing is set', () => {
    expect(resolvePlannerRagBackgroundTotalCapChars()).toBe(5000)
  })

  it('honors AppSettings over env', () => {
    process.env.PLANNER_RAG_BACKGROUND_TOTAL_CAP_CHARS = '10000'
    _setCachedAppSettingsForTests({ plannerRag: { backgroundTotalCapChars: 2000 } })
    expect(resolvePlannerRagBackgroundTotalCapChars()).toBe(2000)
  })

  it('falls back to default on non-positive value', () => {
    _setCachedAppSettingsForTests({ plannerRag: { backgroundTotalCapChars: 0 } })
    expect(resolvePlannerRagBackgroundTotalCapChars()).toBe(5000)
  })
})
